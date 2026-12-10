/**
 * Invoice approval adapter — plugs invoices into the generic {@link approvalService}
 * (M10.4). Invoices exercise the full state machine (draft → submitted →
 * approved) with send-back, and carry the highest-risk correctness property in
 * all of M10:
 *
 *   ── The ZATCA hash chain is built ONLY at approval ──────────────────────────
 *   A draft/submitted invoice has `invoice_hash = NULL`. {@link getPreviousInvoiceHash}
 *   only ever looks at invoices with a non-null hash, so drafts are invisible to
 *   the chain and consume NO sequence number. A rejected or deleted draft
 *   therefore leaves no gap in the legally-required sequence. The link is minted
 *   inside `onApprove`, atomically with the AR GL posting, within the request's
 *   tenant transaction — so an approval that fails (e.g. locked period) rolls
 *   back the hash assignment too, and the next approval reuses the same
 *   previous-hash. This defers to approval what the pre-M10 create did eagerly.
 *
 * State mapping (spec §9, §10):
 *   draft     → draft      (editable; not in AR/VAT; NOT in the hash chain)
 *   submitted → submitted  (locked, awaiting approval; still not in the books)
 *   sent      → approved   (issued: hashed, QR, AR/revenue/VAT posted)
 *   paid      → approved   (post-approval)
 *   overdue   → approved   (post-approval)
 */
import { randomUUID } from "node:crypto";
import { categoriesRepository } from "../repositories/categories.repository";
import { postJournalEntry } from "./accounting/glPosting";
import { checkPeriodOpen } from "./accounting/periodLock";
import { generateZatcaQr, computeInvoiceHash, LEGACY_GENESIS_HASH } from "./accounting/zatca";
import { invoicesRepository, isUnissued, type UnissuedStatus } from "../repositories/invoices.repository";
import { bankAccountsRepository } from "../repositories/bankAccounts.repository";
import { assertNoCreditNoteAfterBadDebtRelief, assertNoteIsValid, assertNoteOriginalNotRejected, assertNoteTypeForZatca, isNoteType, type NoteType } from "./creditNotes";
import { originalIssuedType } from "./einvoice/noteIssuedType";
import { paymentsRepository, invoiceSettlementRepository } from "../repositories/payments.repository";
import { CUSTOMER_CREDIT_ACCOUNT, CUSTOMER_CREDIT_ACCOUNT_NAME, depositLiabilityAccount } from "./accounting/customerCreditPolicy";
import { round2 } from "../lib/money";
import { requireIssuanceSeller } from "./sellerIdentity";
import { captureIssuedParties, statedBuyerFields } from "./issuedParties";
import { assertCorrectionIssuable, mirrorRejectedInvoiceEntries } from "./invoiceCorrections.service";
import { enqueueEInvoice, zatcaCredentialOf } from "./einvoice/outbox/enqueue";
import { assertBuyerNationalIdForExemptions } from "./einvoice/buyerNationalId";
import { assertBuyerAddressForStandardInvoice } from "./einvoice/buyerAddress";
import { BusinessRuleError, ConflictError } from "../lib/errors";
import { logger } from "../lib/logger";
import { buildInvoiceOut, toNum, type InvoiceOut } from "./invoices.presenter";
import { checkedState, TransitionNotApplied, type Approvable, type ApprovalState } from "./approval";
import type { invoicesTable as InvoicesTable, customersTable } from "@workspace/db";
import { ADVANCE_INVOICE_TYPE, ADVANCE_CREDIT_NOTE_TYPE, RECOVERY_INVOICE_TYPE, INVOICE_IN_BOOKS_STATUSES } from "@workspace/shared";
import { advanceInvoicesRepository } from "../repositories/advanceInvoices.repository";
import { advanceInvoicesService, prepaymentsOf, assertTaxPointPeriodOpen } from "./advanceInvoices.service";
import type { GLLine } from "./accounting/glPosting";
import { assetDisposalService } from "./assets/disposal.service";
import { auditContext } from "../lib/auditContext";
import { assertLineReasons } from "./invoiceLineReasons";

type Invoice = typeof InvoicesTable.$inferSelect;
type Customer = typeof customersTable.$inferSelect;
type InvoiceRow = { inv: Invoice; cust: Customer | null };

/** G08 — the 409 an approval answers when a reject or delete removed the invoice first. */
const REMOVED_WHILE_APPROVING = "This invoice was rejected or deleted while it was being approved — nothing was issued.";

/**
 * 🔴 G08 — remove an invoice only while it is still unissued in one of
 * `statuses`, or refuse with 409. The delete is conditional in the statement,
 * so a reject or delete that queued behind an approval removes nothing once
 * that approval commits. The refusal is the one the same act gets when it
 * comes second sequentially (`refusal`), or, when another act already removed
 * the invoice, says so: never a 2xx for a removal that did not happen.
 */
export async function removeUnissuedInvoice(id: number, statuses: readonly UnissuedStatus[], refusal: string): Promise<void> {
  const [removed] = await invoicesRepository.removeUnissued(id, statuses);
  if (removed) return;
  const [still] = await invoicesRepository.findById(id);
  throw new ConflictError(still ? refusal : "This invoice was already rejected or deleted by another action.");
}

// Seller identity is resolved from the ACTIVE COMPANY via sellerIdentity.ts.
// The former DEFAULT_SELLER_VAT / DEFAULT_SELLER_NAME constants (a ZATCA SANDBOX
// placeholder, duplicated here and in invoices.service.ts) are gone — see that
// module for why there is deliberately no fallback value any more.

/** Human label per document type — used in the GL entry description. */
const DOCUMENT_LABEL: Record<string, string> = {
  invoice: "Customer invoice",
  credit_note: "Credit note",
  debit_note: "Debit note",
  advance_invoice: "Advance tax invoice",
  advance_credit_note: "Credit note against advance",
  recovery_invoice: "Tax invoice (Art. 40(9) recovery)",
};

/**
 * AP-2 — re-validate an ADVANCE TAX INVOICE (386) at APPROVAL, under the
 * receipt's lock, before the ICV is consumed. The draft was checked at
 * create; the state can change while it sits in the queue: the deposit may
 * have been reclassified (A1: only a genuine taxable advance triggers 386),
 * allocated or refunded, or a concurrent 386 may have covered the remainder.
 * Returns the locked receipt.
 */
async function assertAdvanceInvoiceIssuable(inv: Invoice) {
  const [payment] = await paymentsRepository.lockPayment(inv.advancePaymentId!);
  if (!payment) throw new BusinessRuleError(409, { code: "advance_receipt_not_found", error: `The receipt advance tax invoice ${inv.invoiceNumber} declares VAT for no longer exists.` });
  if ((payment.customerId ?? null) !== (inv.customerId ?? null)) {
    throw new BusinessRuleError(409, { code: "advance_receipt_customer_mismatch", error: `Advance tax invoice ${inv.invoiceNumber} names a different customer than receipt ${payment.id}.` });
  }
  const classification = (await paymentsRepository.latestClassifications([payment.id])).get(payment.id) ?? null;
  const [line] = await invoicesRepository.itemsByInvoice(inv.id);
  if (!classification || classification.classification !== "advance" || (line && classification.vatCategory !== line.taxCategoryCode)) {
    throw new BusinessRuleError(409, {
      code: "advance_invoice_requires_advance_classification",
      error:
        `Receipt ${payment.id} is no longer classified as an advance for a taxable supply` +
        (classification?.classification === "advance" ? ` at VAT category ${line?.taxCategoryCode}` : "") +
        ` (current: ${classification?.classification ?? "unknown"}${classification?.vatCategory ? ` · ${classification.vatCategory}` : ""}). ` +
        `Reclassify the deposit, or delete this draft.`,
      field: "id",
      classification: classification?.classification ?? "unknown",
    });
  }
  if (inv.date < payment.paidAt) {
    throw new BusinessRuleError(422, { code: "advance_invoice_before_receipt", error: `Advance tax invoice ${inv.invoiceNumber} is dated ${inv.date}, before the receipt of ${payment.paidAt}: the tax point is the receipt.`, field: "date" });
  }
  const figures = await advanceInvoicesService.figuresFor(payment);
  const total = toNum(inv.total);
  if (total > figures.uninvoiced + 0.005) {
    throw new BusinessRuleError(422, {
      code: "advance_invoice_exceeds_uninvoiced",
      error: `Advance tax invoice ${inv.invoiceNumber} is ${total.toFixed(2)} but only ${figures.uninvoiced.toFixed(2)} of receipt ${payment.id} is still not covered by an advance tax invoice (on account ${figures.unapplied.toFixed(2)}, already invoiced and open ${figures.open.toFixed(2)}).`,
      field: "total",
      uninvoicedAmount: figures.uninvoiced.toFixed(2),
    });
  }
  return payment;
}

/**
 * AP-2 — re-validate a FINAL invoice's PREPAYMENT ADJUSTMENT at approval,
 * under the 386 rows' locks and the receipts' locks: every advance invoice
 * is issued, belongs to this customer and company, and still has the open
 * balance this invoice adjusts; Σ adjusted ≤ this invoice's total (the
 * over-advance default — Guideline §8(g) option 2: limit to the invoice).
 * Returns the rows with their receipts, ready to fold.
 */
async function assertPrepaymentsIssuable(inv: Invoice, total: number) {
  const rows = await advanceInvoicesRepository.prepaymentsOfInvoice(inv.id);
  if (rows.length === 0) return [];
  const locked = await invoiceSettlementRepository.lockInvoices(rows.map((r) => r.row.advanceInvoiceId));
  const byId = new Map(locked.map((a) => [a.id, a]));
  const balances = await advanceInvoicesRepository.openBalances(rows.map((r) => r.row.advanceInvoiceId));
  let sum = 0;
  const out: Array<{ row: (typeof rows)[number]["row"]; advance: Invoice; paymentId: number }> = [];
  for (const { row } of rows) {
    const adv = byId.get(row.advanceInvoiceId);
    const amount = toNum(row.amount);
    if (!adv || adv.documentType !== ADVANCE_INVOICE_TYPE || !(INVOICE_IN_BOOKS_STATUSES as readonly string[]).includes(adv.status)) {
      throw new BusinessRuleError(409, { code: "prepayment_advance_not_issued", error: `Advance tax invoice ${adv?.invoiceNumber ?? row.advanceInvoiceId} is not an issued advance tax invoice; this invoice cannot adjust it.`, field: "prepayments" });
    }
    if ((adv.customerId ?? null) !== (inv.customerId ?? null) || adv.companyId !== inv.companyId) {
      throw new BusinessRuleError(422, { code: "prepayment_party_mismatch", error: `Advance tax invoice ${adv.invoiceNumber} belongs to a different customer or company than invoice ${inv.invoiceNumber}.`, field: "prepayments" });
    }
    const open = balances.get(adv.id)?.open ?? toNum(adv.total);
    if (amount > open + 0.005) {
      throw new BusinessRuleError(409, {
        code: "prepayment_exceeds_open_advance",
        error: `Invoice ${inv.invoiceNumber} adjusts ${amount.toFixed(2)} of advance tax invoice ${adv.invoiceNumber}, but only ${open.toFixed(2)} of it is still open (another invoice adjusted, or a credit note cancelled, the rest).`,
        field: "prepayments",
        openAmount: open.toFixed(2),
      });
    }
    sum = Math.round((sum + amount) * 100) / 100;
    out.push({ row, advance: adv, paymentId: adv.advancePaymentId! });
  }
  if (sum > total + 0.005) {
    throw new BusinessRuleError(422, {
      code: "prepayment_exceeds_invoice",
      error: `The advances adjusted on invoice ${inv.invoiceNumber} total ${sum.toFixed(2)}, more than the invoice's ${total.toFixed(2)}. Adjust at most the invoice total; the remainder stays on the customer's deposit (or issue a credit note against the advance tax invoice).`,
      field: "prepayments",
    });
  }
  for (const paymentId of new Set(out.map((o) => o.paymentId))) await paymentsRepository.lockPayment(paymentId);
  return out;
}

/**
 * The invoice's on-approve action — the ledger-affecting + e-invoice-issuing
 * moment, deferred here from create. Mints the hash-chain link, the ICV/UUID,
 * the QR, and the GL posting. Runs only on a transition into `approved`.
 *
 * Serves invoices AND notes: they are the same row shape and share one chain,
 * one ICV sequence and one approval workflow. Only the GL direction differs.
 */
async function issueInvoice(row: InvoiceRow, from: UnissuedStatus): Promise<InvoiceOut> {
  const inv = row.inv;

  // Approval is when it hits the books — enforce the period lock first. An
  // advance tax invoice is dated at its TAX POINT (the receipt), so a locked
  // receipt month refuses with the Art. 63 explanation, not the generic one.
  if (inv.documentType === ADVANCE_INVOICE_TYPE && inv.advancePaymentId != null) {
    await assertTaxPointPeriodOpen({ id: inv.advancePaymentId, paidAt: inv.date });
  }
  await checkPeriodOpen(inv.date);

  // Re-validate a note at APPROVAL, not only at create (M12.1b). The state can
  // change while it sits in the queue: a concurrent note may have consumed the
  // remaining credit, or the original may have been corrected. `excludeNoteId`
  // stops this note counting against itself on the second pass.
  if (isNoteType(inv.documentType)) {
    // AP-3: a credit note against a 386 is capped by the 386's OPEN balance,
    // which a concurrent final invoice or note can consume — the 386 row is
    // locked first (the same lock the prepayment adjustment takes).
    if (inv.documentType === ADVANCE_CREDIT_NOTE_TYPE) await invoiceSettlementRepository.lockInvoices([inv.originalInvoiceId!]);
    await assertNoteIsValid({
      documentType: inv.documentType,
      originalInvoiceId: inv.originalInvoiceId,
      customerId: inv.customerId,
      noteReason: inv.noteReason,
      total: toNum(inv.total),
      lines: await invoicesRepository.itemsByInvoice(inv.id),
      excludeNoteId: inv.id,
      chargeSubstance: inv.chargeSubstance,
      chargeEventDate: inv.chargeEventDate,
      noteDate: inv.date,
    });
  }

  const subtotal = toNum(inv.subtotal);
  const vatAmount = toNum(inv.vatAmount);
  const total = toNum(inv.total);

  // AP-2: an advance tax invoice is re-checked against its receipt under the
  // receipt's lock; a final invoice's prepayment adjustment against the
  // advance invoices it names under their locks — both BEFORE the ICV is
  // consumed (a refused issuance is recoverable; an ICV gap is not).
  const isAdvance = inv.documentType === ADVANCE_INVOICE_TYPE;
  if (isAdvance) await assertAdvanceInvoiceIssuable(inv);
  // Phase 18 (the PR C correction route): a correction names a rejected invoice of its own customer and date.
  await assertCorrectionIssuable(inv);
  // 🔴 AR-4 (owner, 2026-12-07b Part 3 + 2026-12-08b): a note states the buyer its ORIGINAL captured at issue (D1,
  // 0180) and is of the type its original was issued as (einvoice/noteIssuedType.ts) — never the customer's current
  // data. For a company onboarded to ZATCA, a note whose original's type no record states, or a standard note with no
  // buyer VAT number, is refused here in words, before the ICV. The checks below read the buyer the note will state.
  const noteOriginal = isNoteType(inv.documentType) ? (await invoicesRepository.findById(inv.originalInvoiceId!))[0] ?? null : null;
  const noteType = noteOriginal ? await originalIssuedType(noteOriginal) : null;
  const buyer = statedBuyerFields(row.cust, noteOriginal);
  if (noteOriginal && noteType && (await zatcaCredentialOf(inv.companyId))) {
    assertNoteTypeForZatca(inv.documentType as NoteType, noteOriginal.invoiceNumber, noteType, buyer);
  }
  // 🔴 BR-KSA-49 (2026-11-21): a private education or healthcare line needs the buyer's Saudi national ID — for EVERY
  // company, onboarded to ZATCA or not, and before the ICV: a refusal issues, writes and sends nothing.
  const issuingItems = await invoicesRepository.itemsByInvoice(inv.id);
  // 🔴 each zero-rated, exempt or out-of-scope line names its reason from ZATCA's list (invoiceLineReasons.ts)
  assertLineReasons(issuingItems);
  assertBuyerNationalIdForExemptions(issuingItems, buyer?.nationalId);
  // 🔴 a standard tax invoice names its buyer's address (BR-KSA-63 / BR-KSA-67 / BR-KSA-10; buyerAddress.ts) — before the ICV
  assertBuyerAddressForStandardInvoice(inv.documentType, buyer, noteType?.subtype ?? undefined);
  const prepayments = !isAdvance && !isNoteType(inv.documentType) ? await assertPrepaymentsIssuable(inv, total) : [];

  // The tenant's real ZATCA identity — fails closed if unconfigured, so an
  // invoice can never be issued carrying a placeholder VAT number.
  // M12.1a: resolved from THIS INVOICE'S company, not "the first company in the
  // org" — otherwise a multi-company org stamps the wrong legal entity.
  // 🔴 G31: from the company record ONLY — nothing on the draft is consulted,
  // so neither a client-sent value nor a stale create-time copy can win.
  const { sellerName, sellerVatNumber } = await requireIssuanceSeller(inv.companyId);

  // 🔴 G30: the payment details this invoice will PRINT, captured now, from
  // the company's default bank, locked until this transaction commits. The
  // issued document prints this capture and never reads bank_accounts again,
  // so a later IBAN edit cannot change what an issued invoice tells the
  // customer. Notes and advance tax invoices print no bank details (the money
  // has already moved), so they capture none.
  const bank = inv.documentType === "invoice" ? await bankAccountsRepository.lockDefaultForIssue(inv.companyId) : null;

  // 🔴 T1c (G32): the rest of what this document prints about its parties —
  // the seller's Arabic name, CR, address and logo, and the whole buyer block —
  // captured now from the records themselves. A reprint reads only this capture,
  // and the database checks it against the records at this write (0133).
  // 🔴 AR-4 (D1, 0180): a note's buyer is its original's capture, where the original has one.
  const parties = await captureIssuedParties(inv.companyId, inv.customerId ?? null, noteOriginal);

  // M12.1a: the real issuance instant. `inv.date` is the ACCOUNTING date (what
  // the ledger and reports use); ZATCA needs date+time and the 24-hour
  // simplified-reporting clock runs off this. Previously a fabricated
  // `T00:00:00Z` was fed into the QR.
  const issuedAt = new Date();
  const invoiceDateTime = issuedAt.toISOString().replace(/\.\d{3}Z$/, "Z");

  // ── Hash chain + ICV — the sequence position is consumed HERE, not at create.
  //    Scoped to THIS COMPANY (M12.1a): the chain is per EGS unit, so a
  //    multi-company org must not interleave. Drafts carry a null hash and are
  //    excluded, so they still consume no sequence number.
  //
  //    🔴 SERIALISED per company (M12.1b). Reading the chain head and the ICV
  //    max are both read-then-write; two concurrent approvals under READ
  //    COMMITTED would otherwise read the same head, duplicating the ICV and
  //    FORKING THE CHAIN. The unique index catches the duplicate but cannot
  //    unfork the chain, so the lock is the mechanism and the index the
  //    backstop. Transaction-scoped: released on commit or rollback. ──
  await invoicesRepository.lockCompanySequence(inv.companyId);

  // 🔴 G08: the invoice's own state is RE-READ here, under the company
  //    sequence lock. The approval engine checked it on a row loaded before
  //    any lock, so two approvals of one invoice could both pass, and the lock
  //    then serialised them AFTER the check: the second re-stamped the invoice
  //    with the NEXT ICV, and the first left the sequence (a zero-total invoice
  //    posts no entry, so no key refused it; reproduced, Phase 18 S1-b). Every
  //    issuance in this company holds this lock until it commits, so this read
  //    sees an approval of this invoice that committed first, and a reject or
  //    delete that did. No new lock is taken, so the lock order is unchanged.
  //    A refusal here comes before the ICV, the hash, the update and the
  //    posting: nothing is written. A delete that commits AFTER this read is
  //    caught by the issuing update below, which is conditional on the same
  //    state.
  const [current] = await invoicesRepository.findById(inv.id);
  if (!current) throw new ConflictError(REMOVED_WHILE_APPROVING);
  if (!isUnissued(current)) throw new ConflictError("This invoice is already approved.");
  // 🔴 G08 residuals (PR A): whether it is still in the very state the engine
  //    checked (a submit or send-back that committed first) is decided by the
  //    issuing update below, which is conditional on `from` — before anything
  //    is written.

  // 🔴 G58: a credit note's ceiling is RE-CHECKED here, under the company
  //    sequence lock. The re-validation above runs before any lock and counts
  //    only notes already ISSUED, so two approvals against one invoice could
  //    both pass it before either committed. The lock then serialised them
  //    AFTER the check, and the second over-credited the invoice, its excess
  //    landing in CUSTOMER_CREDITS (reproduced, Phase 18 S1). Every issuance in
  //    this company holds this lock until it commits, so this read sees every
  //    note issued before it. No new lock is taken, so the lock order is
  //    unchanged. A refusal here comes before the ICV, the hash, the update and
  //    the posting: the request rolls back with nothing written.
  if (inv.documentType === "credit_note") {
    await assertNoteIsValid({
      documentType: inv.documentType,
      originalInvoiceId: inv.originalInvoiceId,
      customerId: inv.customerId,
      noteReason: inv.noteReason,
      total: toNum(inv.total),
      lines: issuingItems,
      excludeNoteId: inv.id,
    });
  }
  // 🔴 A03-G01: a note against an invoice ZATCA rejected is refused — re-read here on the original UNDER its row lock, the
  //    lock `recordRejection` takes, so a rejection that commits while this note is being approved is seen and the issue
  //    rolls back whole (no ICV, no entry); and a rejection that comes second sees this note. Taken after the company
  //    sequence lock, the order the credit branch below already uses.
  if (isNoteType(inv.documentType) && inv.originalInvoiceId != null) {
    const [original] = await invoiceSettlementRepository.lockInvoices([inv.originalInvoiceId]);
    if (original) await assertNoteOriginalNotRejected(inv.documentType, original);
  }

  const previousHash =
    (await invoicesRepository.previousInvoiceHash(inv.companyId)) ?? LEGACY_GENESIS_HASH;

  // ICV + UUID are assigned HERE (M12.1b). Before this they were never written
  // at runtime, so every issued invoice carried NULLs and the whole ZATCA
  // Phase-2 pipeline was unreachable from real data — the assembler rejects a
  // row without them. See CLAUDE.md.
  const icv = inv.icv ?? (await invoicesRepository.nextIcv(inv.companyId));
  const zatcaUuid = inv.zatcaUuid ?? randomUUID();
  const invoiceHash = computeInvoiceHash({
    invoiceNumber: inv.invoiceNumber,
    date: inv.date,
    sellerVatNumber,
    total: total.toFixed(2),
    vatAmount: vatAmount.toFixed(2),
    previousHash,
  });
  const qrCode = generateZatcaQr({
    sellerName,
    vatNumber: sellerVatNumber,
    invoiceDateTime,
    totalWithVat: total.toFixed(2),
    vatAmount: vatAmount.toFixed(2),
  });

  let [updated] = await invoicesRepository.markIssued(inv.id, {
    status: "sent",
    invoiceHash,
    previousHash,
    qrCode,
    sellerName,
    sellerVatNumber,
    issuedBankAccountId: bank?.id ?? null,
    issuedBankName: bank?.bankName ?? null,
    issuedBankIban: bank ? bank.iban : null,
    issuedBankAccountName: bank?.name ?? null,
    issuedSeller: parties.seller,
    issuedBuyer: parties.buyer,
    partiesCapturedAt: issuedAt,
    issuedAt,
    icv,
    zatcaUuid,
    reviewNote: null,
  }, [from], inv);
  // G08: a reject, delete, submit or send-back committed between the re-read
  // and this update — or (PR B, R1) a draft edit committed after the invoice
  // was loaded, so the figures above are no longer its figures. The engine
  // answers it from the invoice as it is now.
  if (!updated) throw new TransitionNotApplied();

  // ── ZATCA Phase 2 (M12.8) ─────────────────────────────────────────────────
  // Build, sign and queue the UBL document — STILL INSIDE the sequence lock and
  // the request transaction, so the queued row commits atomically with the
  // ledger effect and the chain head cannot be read by anyone else in between.
  //
  // A company with no active credential is skipped and issuance proceeds
  // unchanged; an onboarded company that cannot produce a document throws and
  // rolls the approval back. See `enqueueEInvoice` for why those differ.
  //
  // 🔴 C5 — FAIL CLOSED, BUT SAY WHY. The rollback is deliberate (an ICV gap
  // is unrecoverable, a refused issuance is not), but until now the failure
  // reached the user as a bare 500 "Internal server error": no field, no
  // company, nothing to act on. The posture is unchanged — the diagnosis is
  // not. `BusinessRuleError` carries a machine-readable code plus the
  // underlying reason, so the person who must fix the data (a missing buyer
  // address, a NULL tax category) can see what to fix, and a KMS outage is
  // distinguishable from bad data.
  let queued: Awaited<ReturnType<typeof enqueueEInvoice>>;
  try {
    queued = await enqueueEInvoice({
      id: inv.id,
      organizationId: inv.organizationId,
      companyId: inv.companyId,
    });
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    logger.error(
      { err, invoiceId: inv.id, companyId: inv.companyId },
      "🔴 issuance BLOCKED: the ZATCA document could not be built or signed — approval rolled back",
    );
    throw new BusinessRuleError(422, {
      code: "einvoice_issuance_blocked",
      error:
        `This invoice could not be issued because its ZATCA e-invoice could not be prepared, ` +
        `so nothing was posted and the invoice remains a draft. Reason: ${reason}`,
      invoiceId: inv.id,
      companyId: inv.companyId,
      // Names the two families a user can act on differently: fix the document,
      // or wait/escalate because signing infrastructure is unavailable.
      likelyCause: /credential|kms|key|sign/i.test(reason)
        ? "signing_unavailable"
        : "invoice_data_incomplete",
    });
  }

  // 🔴 An onboarded company's printed document must carry the PHASE 2 QR.
  // `generateZatcaQr` above emits tags 1–5 (Phase 1); a Phase-2 taxpayer's
  // simplified invoice must show tags 1–9, including the signature and the
  // certificate's public key. Overwriting here keeps ONE QR on the invoice —
  // the compliant one — rather than leaving the printed copy silently a
  // generation behind. Companies that are not onboarded keep the Phase-1 QR.
  if (queued.qrCode) {
    [updated] = await invoicesRepository.update(inv.id, { qrCode: queued.qrCode });
  }

  // 🔴 Phase 18 (the PR C correction route): a correction's issue first mirrors
  // its rejected predecessor's own posted entry in a NEW entry (the frozen one is
  // never touched); with this invoice's own entry below, the sale stands once.
  await mirrorRejectedInvoiceEntries(inv);

  // ── GL ────────────────────────────────────────────────────────────────────
  // A CREDIT note reverses; a DEBIT note does not.
  //
  // 🔴 This is the correctness point of M12.1b. A credit note reduces what the
  // customer owes, so it reverses: Dr Sales + Dr VAT / Cr AR. A DEBIT note is an
  // ADDITIONAL CHARGE (undercharge, price correction upward, extra freight), so
  // it posts in the SAME direction as an invoice. Treating both as "reversed"
  // would understate AR and output VAT.
  //
  // Amounts are stored POSITIVE on both; direction lives in `document_type`.
  if (isAdvance) {
    /**
     * 🔴 AP-2 — E2, the ADVANCE TAX INVOICE's entry (accountant A2, pack §6):
     *
     *   Dr Customer deposits and advances (customer)   [the VAT part]
     *       Cr VAT Payable                              [the VAT part]
     *
     * The receipt already posted Dr Bank / Cr Customer deposits for the
     * GROSS (Batch 1B, unchanged). This entry splits the deposit: what
     * remains on the liability is the NET contract liability (IFRS 15.47, IFRS for SMEs Section 23 —
     * consideration excludes amounts collected for the government), and the
     * VAT is declared. Together the two dated documents equal exactly the
     * accountant's receipt entry (Dr Bank / Cr Deposit / Cr Output VAT).
     * No AR, no revenue: the cash already arrived and nothing was supplied.
     * A zero-rated or exempt advance (VAT 0) is a document with no entry.
     */
    if (vatAmount > 0) {
      const party = { type: "customer" as const, customerId: inv.customerId! };
      await postJournalEntry({ sourceType: "invoice", sourceId: inv.id,
        entryNumber: `GL-${inv.invoiceNumber}`,
        date: inv.date,
        description: `Advance tax invoice ${inv.invoiceNumber} — VAT on advance received (receipt RCPT-${inv.advancePaymentId})`,
        reference: inv.invoiceNumber,
        lines: [
          { systemCode: CUSTOMER_CREDIT_ACCOUNT.deposit, accountName: CUSTOMER_CREDIT_ACCOUNT_NAME.deposit, description: `VAT declared on advance — ${inv.invoiceNumber}`, debitAmount: vatAmount, creditAmount: 0, party },
          { systemCode: "VAT_OUTPUT", accountName: "VAT Payable", description: `VAT on advance tax invoice ${inv.invoiceNumber}`, debitAmount: 0, creditAmount: vatAmount },
        ],
      });
    }
  } else if (inv.documentType === ADVANCE_CREDIT_NOTE_TYPE) {
    /**
     * 🔴 AP-3 — E5, the CREDIT NOTE AGAINST AN ADVANCE TAX INVOICE (pack §6 E5;
     * Guideline §8(g); IR Art. 40(1)(a), 40(5), 54):
     *
     *   Dr VAT Payable                                  [the credited VAT]
     *       Cr Customer deposits and advances (customer) [the credited VAT]
     *
     * The advance is cancelled before its supply. E2 had moved the VAT part of
     * the deposit to VAT Payable; this returns it, so the deposit is the
     * GROSS cash again and the 386's open balance falls by the credited
     * amount — which is exactly what raises the receipt's un-invoiced
     * remainder and unlocks the Batch 1B deposit refund (Dr deposits / Cr
     * bank) for that part. No AR, no revenue, no allocation, no credit
     * balance: the money never left the receipt's deposit. The return files
     * the note's line NEGATIVE in the note's period (documentSign −1). A
     * zero-rated / exempt advance credits a document with no entry.
     */
    const [original] = await invoicesRepository.findById(inv.originalInvoiceId!);
    if (vatAmount > 0) {
      const party = { type: "customer" as const, customerId: inv.customerId! };
      await postJournalEntry({ sourceType: "invoice", sourceId: inv.id,
        entryNumber: `GL-${inv.invoiceNumber}`,
        date: inv.date,
        description: `Credit note ${inv.invoiceNumber} against advance tax invoice ${original?.invoiceNumber ?? inv.originalInvoiceId} — VAT returned to the deposit`,
        reference: inv.invoiceNumber,
        lines: [
          { systemCode: "VAT_OUTPUT", accountName: "VAT Payable", description: `VAT on cancelled advance — ${inv.invoiceNumber}`, debitAmount: vatAmount, creditAmount: 0 },
          { systemCode: CUSTOMER_CREDIT_ACCOUNT.deposit, accountName: CUSTOMER_CREDIT_ACCOUNT_NAME.deposit, description: `Advance ${original?.invoiceNumber ?? ""} credited — VAT back on the deposit`, debitAmount: 0, creditAmount: vatAmount, party },
        ],
      });
    }
  } else if (inv.documentType === RECOVERY_INVOICE_TYPE) {
    /**
     * 🔴 2026-09-22 — THE Art. 40(9) RECOVERY INVOICE (accountant answer 4;
     * badDebt.service.ts carries the authority and the shape):
     *
     *   Dr Bad debts                 the VAT on the amount received
     *       Cr VAT Payable           the same — payable again, in the PAYMENT's period
     *
     * and, when the receivable was written off HERE (its money arrived on
     * account, on the receipt's liability):
     *
     *   Dr <receipt's liability>     the amount received (gross)
     *       Cr Bad debts             the recovery
     *
     * with an allocation receipt → this document for the gross (the receipt's
     * unapplied balance, this document's paid_amount and the GL agree). A
     * migrated receivable is settled by the receipt's own allocation; this
     * document then carries the VAT leg only. No AR, no revenue: the money
     * has been received. Re-checked here under the locks before the ICV
     * is consumed.
     */
    const [recovered] = await invoiceSettlementRepository.lockInvoices([inv.recoversInvoiceId!]);
    const [payment] = await paymentsRepository.lockPayment(inv.recoveryPaymentId!);
    if (!recovered || !payment) throw new BusinessRuleError(409, { code: "recovery_source_missing", error: `The receivable or the receipt this recovery invoice declares no longer exists.` });
    if (!recovered.badDebtReliefSource) throw new BusinessRuleError(409, { code: "recovery_requires_relief", error: `${recovered.invoiceNumber} no longer carries bad-debt relief; the recovery invoice cannot be issued.` });
    await assertTaxPointPeriodOpen({ id: payment.id, paidAt: payment.paidAt });
    const party = { type: "customer" as const, customerId: inv.customerId! };
    const writtenOffHere = toNum(recovered.writtenOffAmount) > 0.005 && recovered.badDebtReliefSource === "recorded";
    // 🔴 Phase 18 G3 (owner decision A1, 2026-10-27): a recovered bad debt is presented as OTHER INCOME by default
    // (a permitted choice under IFRS 9). Where the receivable was written off HERE, the recovery and the VAT payable
    // again both sit on other income, so it reads net of the VAT and bad debts do not move. A migrated receivable's
    // VAT-only leg stays on bad debts (its recovery is not presented in income here — a question for the adviser).
    // No fallback: a chart without the seeded other-income category is refused by name.
    let recoveryAccount: { systemCode: "BAD_DEBT_EXPENSE"; accountName: string } | { accountId: number; accountName: string } = { systemCode: "BAD_DEBT_EXPENSE", accountName: "Bad debts" };
    if (writtenOffHere) {
      const otherIncome = await categoriesRepository.findBySystemCode("OTHER_INCOME");
      if (!otherIncome) throw new BusinessRuleError(422, { code: "other_income_account_missing", error: "This company's chart has no Other Income account (OTHER_INCOME) to present the recovered bad debt in." });
      recoveryAccount = { accountId: otherIncome.id, accountName: otherIncome.name };
    }
    const lines: GLLine[] = [];
    if (vatAmount > 0.005) {
      lines.push({ ...recoveryAccount, description: `VAT payable again on recovery of ${recovered.invoiceNumber} (Art. 40(9))`, debitAmount: vatAmount, creditAmount: 0 });
      lines.push({ systemCode: "VAT_OUTPUT", accountName: "VAT Payable", description: `VAT on ${inv.invoiceNumber} — recovery of ${recovered.invoiceNumber}`, debitAmount: 0, creditAmount: vatAmount });
    }
    if (writtenOffHere) {
      const allocated = round2((await paymentsRepository.allocatedTotals([payment.id])).get(payment.id) ?? 0);
      const refunded = round2(await paymentsRepository.refundedFrom({ paymentId: payment.id }));
      const available = round2(toNum(payment.amount) - allocated - refunded);
      if (total > available + 0.005) throw new BusinessRuleError(409, { code: "recovery_exceeds_receipt", error: `Receipt ${payment.id} has ${available.toFixed(2)} not yet applied; the recovery of ${total.toFixed(2)} cannot be issued from it.`, field: "amount" });
      const [dup] = await paymentsRepository.activeAllocationFor({ paymentId: payment.id }, inv.id);
      if (dup) throw new BusinessRuleError(409, { code: "recovery_receipt_already_allocated", error: `Receipt ${payment.id} is already applied to ${inv.invoiceNumber}.` });
      const liability = depositLiabilityAccount(((await paymentsRepository.latestClassifications([payment.id])).get(payment.id)?.classification as "advance" | "erroneous" | "security_deposit" | "unknown" | undefined) ?? null);
      lines.push({ systemCode: liability.systemCode, accountName: liability.accountName, description: `Receipt RCPT-${payment.id} applied to the recovery of ${recovered.invoiceNumber}`, debitAmount: total, creditAmount: 0, party });
      lines.push({ ...recoveryAccount, description: `Bad debt recovered — ${recovered.invoiceNumber}`, debitAmount: 0, creditAmount: total });
    }
    let je: { id: number } | null = null;
    if (lines.length > 0) {
      je = await postJournalEntry({ sourceType: "invoice", sourceId: inv.id,
        entryNumber: `GL-${inv.invoiceNumber}`,
        date: inv.date,
        description: `Tax invoice ${inv.invoiceNumber} under Art. 40(9): ${total.toFixed(2)} received on ${payment.paidAt} against ${recovered.invoiceNumber} (bad-debt relief ${recovered.badDebtReliefClaimedOn})`,
        reference: inv.invoiceNumber,
        lines,
      });
    }
    if (writtenOffHere) {
      await paymentsRepository.insertAllocation({ paymentId: payment.id, invoiceId: inv.id, amount: total.toFixed(2), journalEntryId: je?.id ?? null, createdBy: null });
      updated = await invoiceSettlementRepository.bumpSettled(inv.id, { paid: total }, inv.date, "paid");
    }
  } else if (total > 0) {
    const isCredit = inv.documentType === "credit_note";
    const label = DOCUMENT_LABEL[inv.documentType] ?? "Invoice";
    const party = inv.customerId != null ? { type: "customer" as const, customerId: inv.customerId } : { type: "none" as const, reason: "simplified/B2C invoice — no identified customer" };

    if (isCredit) {
      /**
       * 🔴 D-4 (2026-09-17): a credit note SETTLES its original up to what the
       * original still owes, and what is left over is a LIABILITY, not a
       * negative receivable (batch-1b decision pack §1.2, Model C):
       *
       *   applied = min(note total, original's outstanding)  → Cr AR(customer)
       *   excess  = note total − applied                    → Cr Customer credit balances(customer)
       *
       * The original is locked for the arithmetic; the applied part is recorded
       * as an allocation (source = this note → original) so `credited_amount`
       * and Σ allocations agree from the first day. The excess needs a
       * customer to be owed to — a simplified/B2C original with no identified
       * customer cannot carry a credit balance, so that case is refused
       * before anything posts (fail closed; the note stays approvable once the
       * customer is identified or the note is sized to the open balance).
       */
      const [original] = await invoiceSettlementRepository.lockInvoices([inv.originalInvoiceId!]);
      if (!original) throw new BusinessRuleError(409, { code: "note_original_not_found", error: `The invoice this credit note corrects no longer exists.` });
      // 🔴 AR-5: re-checked on the original as read UNDER its row lock — the lock the write-off takes — so a write-off
      //    that committed after this note's earlier checks is seen; the issue then rolls back whole (no ICV, no entry).
      assertNoCreditNoteAfterBadDebtRelief(inv.documentType as NoteType, original);
      const originalOutstanding = Math.max(0, round2(toNum(original.total) - toNum(original.paidAmount) - toNum(original.creditedAmount) - toNum(original.writtenOffAmount)));
      const applied = round2(Math.min(total, originalOutstanding));
      const excess = round2(total - applied);
      if (excess > 0 && inv.customerId == null) {
        throw new BusinessRuleError(422, {
          code: "credit_note_excess_unidentified_customer",
          error:
            `Credit note ${inv.invoiceNumber} is ${total.toFixed(2)} but invoice ${original.invoiceNumber} only has ${originalOutstanding.toFixed(2)} outstanding, ` +
            `and the invoice names no customer to owe the remaining ${excess.toFixed(2)} to. Identify the customer, or size the note to the open balance.`,
          field: "total",
        });
      }
      const lines = [
        // Reversed: revenue and output VAT are undone in full — that is the tax document's effect.
        // 🔴 Phase 18 H-3 — DR-37 (register §11.49): a note against an invoice that SOLD A FIXED ASSET mirrors the
        // account the original credited — the disposal gain/loss (IAS 16.68/16.72), never Sales.
        original.disposesAssetId != null
          ? { systemCode: "ASSET_DISPOSAL_GAIN_LOSS" as const, accountName: "Gain (loss) on disposal of fixed assets", description: `${label} ${inv.invoiceNumber} — the asset sale ${original.invoiceNumber}`, debitAmount: subtotal, creditAmount: 0 }
          : { systemCode: "SALES" as const, accountName: "Sales Revenue", description: `${label} ${inv.invoiceNumber}`, debitAmount: subtotal, creditAmount: 0 },
        { systemCode: "VAT_OUTPUT" as const, accountName: "VAT Payable", description: `VAT on ${label.toLowerCase()} ${inv.invoiceNumber}`, debitAmount: vatAmount, creditAmount: 0 },
      ] as Parameters<typeof postJournalEntry>[0]["lines"];
      if (applied > 0) {
        lines.push({ systemCode: "AR", accountName: "Accounts Receivable", description: `${label} ${inv.invoiceNumber} against ${original.invoiceNumber}`, debitAmount: 0, creditAmount: applied, party });
      }
      if (excess > 0) {
        lines.push({ systemCode: CUSTOMER_CREDIT_ACCOUNT.credit_note, accountName: CUSTOMER_CREDIT_ACCOUNT_NAME.credit_note, description: `${label} ${inv.invoiceNumber} — balance owed to the customer`, debitAmount: 0, creditAmount: excess, party });
      }
      const je = await postJournalEntry({ sourceType: "invoice", sourceId: inv.id, entryNumber: `GL-${inv.invoiceNumber}`, date: inv.date, description: `${label} ${inv.invoiceNumber}`, reference: inv.invoiceNumber, lines });
      if (applied > 0) {
        await paymentsRepository.insertAllocation({ creditNoteId: inv.id, invoiceId: original.id, amount: applied.toFixed(2), journalEntryId: je.id, createdBy: null });
        await invoiceSettlementRepository.bumpSettled(original.id, { credited: applied });
      }
    } else if (prepayments.length === 0) {
      /**
       * 🔴 FA-C (2026-09-22): an invoice that SELLS A FIXED ASSET credits the
       * DISPOSAL gain/loss account, never `SALES` — IAS 16.68: the result of
       * a disposal is not revenue — and derecognises the asset on this same
       * entry (one act, one entry). The gain or loss is what the account then
       * holds: proceeds − carrying amount. Record: fixed-assets pack §9, §22.
       */
      const disposalPlan = inv.disposesAssetId != null ? await assetDisposalService.saleInvoicePlan(inv.disposesAssetId, vatAmount) : null;
      if (disposalPlan) await assetDisposalService.runDepreciationToDisposal(inv.disposesAssetId!, inv.date, auditContext.get()?.userId ?? null);
      const fresh = disposalPlan ? await assetDisposalService.saleInvoicePlan(inv.disposesAssetId!, vatAmount) : null;
      // 🔴 Phase 18 H-3 — DR-37 (register §11.49): a DEBIT note against an asset sale re-prices that sale, so it credits
      // the disposal gain/loss the original credited — never Sales.
      const noteOnAssetSale = !fresh && inv.documentType === "debit_note" && inv.originalInvoiceId != null
        ? ((await invoicesRepository.findById(inv.originalInvoiceId))[0] ?? null)
        : null;
      const revenueLine: GLLine = fresh
        ? { accountId: fresh.disposalAccountId, accountName: fresh.disposalAccountName, description: `Proceeds on disposal of ${fresh.asset.assetNumber} (${inv.invoiceNumber})`, debitAmount: 0, creditAmount: subtotal }
        : noteOnAssetSale?.disposesAssetId != null
          ? { systemCode: "ASSET_DISPOSAL_GAIN_LOSS", accountName: "Gain (loss) on disposal of fixed assets", description: `${label} ${inv.invoiceNumber} — the asset sale ${noteOnAssetSale.invoiceNumber}`, debitAmount: 0, creditAmount: subtotal }
          : { systemCode: "SALES", accountName: "Sales Revenue", description: `${label} ${inv.invoiceNumber}`, debitAmount: 0, creditAmount: subtotal };
      const saleLines: GLLine[] = [
        { systemCode: "AR", accountName: "Accounts Receivable", description: `${label} ${inv.invoiceNumber}`, debitAmount: total, creditAmount: 0, party },
        revenueLine,
      ];
      if (vatAmount > 0.005 || !fresh) saleLines.push({ systemCode: "VAT_OUTPUT", accountName: "VAT Payable", description: `VAT on ${label.toLowerCase()} ${inv.invoiceNumber}`, debitAmount: 0, creditAmount: vatAmount });
      if (fresh) saleLines.push(...assetDisposalService.derecognitionLines(fresh));
      const je = await postJournalEntry({ sourceType: "invoice", sourceId: inv.id,
        entryNumber: `GL-${inv.invoiceNumber}`,
        date: inv.date,
        description: `${label} ${inv.invoiceNumber}${fresh ? ` — disposal of ${fresh.asset.assetNumber}` : ""}`,
        reference: inv.invoiceNumber,
        lines: saleLines,
      });
      if (fresh) await assetDisposalService.completeSale(fresh, { id: inv.id, date: inv.date, invoiceNumber: inv.invoiceNumber, subtotal }, je.id, auditContext.get()?.userId ?? null);
    } else {
      /**
       * 🔴 AP-2 — E3, the FINAL invoice that ADJUSTS advance tax invoice(s)
       * (accountant A2, pack §6; XML Standard ¶9.5 — `PrepaidAmount`):
       *
       *   Dr Accounts Receivable (customer)        total − Σ adjusted (gross)   [the amount due, if any]
       *   Dr Customer deposits and advances (cust.) Σ adjusted taxable (KSA-31)  [the net advance released on performance]
       *       Cr Sales Revenue                      subtotal                     [the FULL supply]
       *       Cr VAT Payable                        vat − Σ adjusted VAT (KSA-32) [the VAT not already declared on the 386]
       *
       * ONE entry, dated as the document — the deposit's application is the
       * invoice's own act (A2), which is why it is folded here and not posted
       * as a later allocation (A3 governs those: dated the day of the act).
       * The allocation ROW is still written (receipt → this invoice, for the
       * gross), naming this entry, so the receipt's unapplied remainder, the
       * invoice's paid_amount and the prepayment row agree from the first
       * day; `paymentsService.unallocate` refuses it (the signed document
       * states the adjustment; a credit note corrects it). VAT already
       * declared on the 386 is never declared twice: the net line here and
       * the return's per-category deduction read the same rows.
       */
      const grossAdjusted = round2(prepayments.reduce((s, p) => s + toNum(p.row.amount), 0));
      const taxableAdjusted = round2(prepayments.reduce((s, p) => s + toNum(p.row.taxableAmount), 0));
      const vatAdjusted = round2(prepayments.reduce((s, p) => s + toNum(p.row.taxAmount), 0));
      const amountDue = round2(total - grossAdjusted);
      const vatNet = round2(vatAmount - vatAdjusted);
      const lines: GLLine[] = [];
      if (amountDue > 0.005) lines.push({ systemCode: "AR", accountName: "Accounts Receivable", description: `${label} ${inv.invoiceNumber} — amount due after advance`, debitAmount: amountDue, creditAmount: 0, party });
      if (taxableAdjusted > 0.005) lines.push({ systemCode: CUSTOMER_CREDIT_ACCOUNT.deposit, accountName: CUSTOMER_CREDIT_ACCOUNT_NAME.deposit, description: `Advance applied to ${inv.invoiceNumber} (${prepayments.map((p) => p.advance.invoiceNumber).join(", ")})`, debitAmount: taxableAdjusted, creditAmount: 0, party });
      lines.push({ systemCode: "SALES", accountName: "Sales Revenue", description: `${label} ${inv.invoiceNumber}`, debitAmount: 0, creditAmount: subtotal });
      // A supply that ends up at a lower category than its advance can carry
      // LESS VAT than was declared on the 386: the difference reverses here.
      if (vatNet > 0.005) lines.push({ systemCode: "VAT_OUTPUT", accountName: "VAT Payable", description: `VAT on ${label.toLowerCase()} ${inv.invoiceNumber} net of advance`, debitAmount: 0, creditAmount: vatNet });
      else if (vatNet < -0.005) lines.push({ systemCode: "VAT_OUTPUT", accountName: "VAT Payable", description: `VAT declared on advance in excess of ${inv.invoiceNumber}`, debitAmount: -vatNet, creditAmount: 0 });
      const je = await postJournalEntry({ sourceType: "invoice", sourceId: inv.id,
        entryNumber: `GL-${inv.invoiceNumber}`,
        date: inv.date,
        description: `${label} ${inv.invoiceNumber} — adjusting advance tax invoice(s) ${prepayments.map((p) => p.advance.invoiceNumber).join(", ")}`,
        reference: inv.invoiceNumber,
        lines,
      });
      // One allocation per receipt (one ACTIVE allocation per (source, invoice)); the prepayment rows name it.
      const perReceipt = new Map<number, number>();
      for (const p of prepayments) perReceipt.set(p.paymentId, round2((perReceipt.get(p.paymentId) ?? 0) + toNum(p.row.amount)));
      const allocationByReceipt = new Map<number, number>();
      for (const [paymentId, amount] of perReceipt) {
        const [dup] = await paymentsRepository.activeAllocationFor({ paymentId }, inv.id);
        if (dup) throw new BusinessRuleError(409, { code: "prepayment_receipt_already_allocated", error: `Receipt ${paymentId} is already allocated to invoice ${inv.invoiceNumber} (allocation ${dup.id}); the advance cannot be applied twice.`, field: "prepayments" });
        const alloc = await paymentsRepository.insertAllocation({ paymentId, invoiceId: inv.id, amount: amount.toFixed(2), journalEntryId: je.id, createdBy: null });
        allocationByReceipt.set(paymentId, alloc.id);
      }
      for (const p of prepayments) await advanceInvoicesRepository.setAllocation(p.row.id, allocationByReceipt.get(p.paymentId)!);
      // The caches move as for any cash settlement: paid_amount by the gross
      // applied (the customer's cash), status `paid` when nothing remains.
      updated = await invoiceSettlementRepository.bumpSettled(inv.id, { paid: grossAdjusted }, inv.date, amountDue < 0.01 ? "paid" : undefined);
    }
  }

  return buildInvoiceOut(updated, row.cust, undefined, await prepaymentsOf(updated));
}

/** Build the invoice approval adapter for one request. */
export function invoiceApprovable(): Approvable<InvoiceRow, InvoiceOut> {
  return {
    entityType: "invoice",
    // 🔴 G08 residuals (PR A): every write below applies only from the state the engine checked.
    compareAndSet: true,
    approvalEffect: "issued",

    async load(id) {
      const [row] = await invoicesRepository.findWithCustomer(id);
      return row ?? null;
    },

    // 🔴 R-11a (DR-14): who made the record, for the self-approval flag; its number, for the flag's list.
    maker(row) {
      return row.inv.createdBy ?? null;
    },
    reference(row) {
      return row.inv.invoiceNumber ?? null;
    },
    state(row): ApprovalState {
      if (row.inv.status === "draft") return "draft";
      if (row.inv.status === "submitted") return "submitted";
      return "approved";
    },

    async snapshot(row) {
      const items = await invoicesRepository.itemsByInvoice(row.inv.id);
      return buildInvoiceOut(row.inv, row.cust, items);
    },

    onApprove(row, _actor, from) {
      return issueInvoice(row, checkedState(from));
    },

    // 🔴 G08 residuals (PR A), R2: submit and send-back change the status only
    // while the invoice is still unissued in the state the engine checked. They
    // were keyed on id only, so one queued behind an approval set the ISSUED
    // invoice back to `submitted` or `draft`, where PATCH could then edit it.
    async onSubmit(row) {
      const [updated] = await invoicesRepository.updateUnissued(row.inv.id, ["draft"], { status: "submitted", reviewNote: null });
      if (!updated) throw new TransitionNotApplied();
      return buildInvoiceOut(updated, row.cust);
    },

    async onSendBack(row, _actor, note) {
      const [updated] = await invoicesRepository.updateUnissued(row.inv.id, ["submitted"], {
        status: "draft",
        reviewNote: note?.trim() ? note.trim() : null,
      });
      if (!updated) throw new TransitionNotApplied();
      return buildInvoiceOut(updated, row.cust);
    },

    async hardDelete(row, from) {
      // G08: conditional — a reject queued behind an approval removes nothing.
      // PR A: and only from the state the engine checked.
      const [removed] = await invoicesRepository.removeUnissued(row.inv.id, [checkedState(from)]);
      if (!removed) throw new TransitionNotApplied();
    },
  };
}
