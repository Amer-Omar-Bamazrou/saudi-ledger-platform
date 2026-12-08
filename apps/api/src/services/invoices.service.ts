/**
 * Invoices service — the draft/approval workflow (M10.4).
 *
 * The single most important correctness property: **the ZATCA hash chain and
 * the AR GL posting are deferred to approval** (`invoiceApprovable().onApprove`),
 * NOT done at create. A draft/submitted invoice carries a null `invoice_hash`,
 * so it consumes no sequence number and a rejected/deleted draft never leaves a
 * gap in the legally-required chain.
 *
 * `create` therefore only computes totals and persists a DRAFT. An approver
 * (admin/accountant) **self-approves on create** — the controller passes
 * `autoApprove` (from the RBAC matrix), so their invoices post + hash + issue
 * immediately in one call, exactly as before M10. A bookkeeper's create stays a
 * draft awaiting approval.
 *
 * The draft→submitted→approved transitions and the on-approve activation are the
 * generic {@link approvalService} + {@link invoiceApprovable} adapter — the same
 * engine journal entries and bills use.
 */
import { DEFAULT_VAT_RATE } from "@workspace/shared";
import { ConflictError, NotFoundError, BadRequestError, BusinessRuleError } from "../lib/errors";
import { pick, assertAmount, assertRate, assertDateString, assertTaxCategoryCode } from "../lib/writeGuards";
import { assertNoteCustomerIsOriginals, assertNoteIsValid, isNoteType, resolveNoteLineTreatments } from "./creditNotes";
import { auditService } from "./audit.service";
import { periodRecordsService } from "./periodRecords.service";
import { postJournalEntry } from "./accounting/glPosting";
import { assertBankAccount } from "./accounting/bankIdentity";
import { assertProductsOwned } from "./accounting/tenantReferences";
import { checkPeriodOpen } from "./accounting/periodLock";
import { approvalService } from "./approval";
import { invoiceApprovable, removeUnissuedInvoice } from "./invoices.approvable";
import { buildInvoiceOut } from "./invoices.presenter";
import { correctionStateOf } from "./invoiceCorrections.service";
import { invoicesRepository, DEFAULT_PAGE, INVOICE_DRAFT_EDITABLE, type InvoiceListFilter } from "../repositories/invoices.repository";
import { paymentsRepository } from "../repositories/payments.repository";
import { paymentsService } from "./payments.service";
import { customersRepository } from "../repositories/customers.repository";
import { round2, moneyInput } from "../lib/money";
import { assertNotReversedOpening, assertNotReservedOpeningNumber } from "./accounting/openingReversed";
import { businessToday, isAdvanceInvoiceType, isAdvanceDocumentType, isAdvanceCreditNoteType, isRecoveryInvoiceType, isVatOnlyDocumentType } from "@workspace/shared";
import { advanceInvoicesService, prepaymentsOf, shapePrepayment, type PreparedPrepayment } from "./advanceInvoices.service";
import { advanceInvoicesRepository } from "../repositories/advanceInvoices.repository";
import { normalizeLineReason } from "./invoiceLineReasons";

/** The refusal a PATCH gets on anything but a draft — sequentially, and when it loses a race to an approval. */
const ONLY_DRAFTS_EDITABLE = "Only draft invoices can be edited. Use a credit note to correct an issued invoice.";

/**
 * MED (audit 2026-08-20): a nonexistent customerId surfaced as a raw 500
 * (FK 23503) — and worse, Postgres runs FK checks OUTSIDE RLS, so another
 * tenant's customer id was ACCEPTED by the database (a cross-tenant reference
 * and an existence oracle). The tenant-scoped lookup closes both at once:
 * under RLS a missing id and another tenant's id are the same fact, and both
 * get the same 422 — semantically invalid input that passed schema validation
 * (status policy, 2026-08-23).
 */
async function assertCustomerExists(customerId: unknown): Promise<void> {
  if (customerId == null) return;
  const [c] = await customersRepository.findById(Number(customerId));
  if (!c) {
    throw new BusinessRuleError(422, {
      error: `Customer ${customerId} does not exist for this organization.`,
      code: "reference_not_found",
      field: "customerId",
    });
  }
}

/** A note (and a 386) never carries a prepayment adjustment — refused by name, not by the DB. */
function assertNoPrepaymentsOnNote(input: unknown): PreparedPrepayment[] {
  if (Array.isArray(input) && input.length > 0) {
    throw new BusinessRuleError(400, { code: "prepayments_on_note", error: "Only a final invoice (a tax invoice) can adjust an advance tax invoice; a credit note, a debit note or an advance tax invoice cannot.", field: "prepayments" });
  }
  return [];
}

function toPrepaymentRow(invoiceId: number, p: PreparedPrepayment) {
  return { invoiceId, advanceInvoiceId: p.advanceInvoiceId, amount: p.amount.toFixed(2), taxableAmount: p.taxableAmount.toFixed(2), taxAmount: p.taxAmount.toFixed(2), taxCategoryCode: p.taxCategoryCode, vatRate: p.vatRate.toFixed(2), allocationId: null };
}

// Seller identity comes from the ACTIVE COMPANY (services/sellerIdentity.ts).
// The former DEFAULT_SELLER_* constants were a ZATCA SANDBOX placeholder,
// duplicated here and in invoices.approvable.ts — see sellerIdentity.ts.

/** Money rounds at the boundary; the SQL sums are float8. */

/** 19B S2c (D9 c): an invoice as a payment record names it — what a payment changes, never the buyer snapshot or bank details. */
const payRecord = (r: { id: number; invoiceNumber: string; status: string; total: string | null; paidAmount: string | null; customerId: number | null } | undefined) =>
  r ? { id: r.id, invoiceNumber: r.invoiceNumber, status: r.status, total: r.total, paidAmount: r.paidAmount, customerId: r.customerId } : null;

export const invoicesService = {
  /**
   * A PAGE of invoices, plus the totals for the whole filtered set.
   *
   * 🔴 The envelope is the point. Returning a bare array made the page's own
   * `reduce` the only available total, which is correct exactly while the list
   * is unbounded and silently wrong the moment it is not — the B-6 trade in
   * reverse. `totals` is computed in SQL over every matching row, so the
   * headline figures do not change when the reader turns the page.
   */
  async list(filter: InvoiceListFilter) {
    const [rows, meta] = await Promise.all([
      invoicesRepository.list(filter),
      invoicesRepository.listMeta(filter),
    ]);
    // AP-2: the page's prepayment rows in one query, so a listed invoice's
    // `prepaidAmount` / `amountDue` are never a confident 0.00 for want of a join.
    const prepaymentRows = await advanceInvoicesRepository.prepaymentsOfInvoices(rows.map((r) => r.inv.id));
    const byInvoice = new Map<number, ReturnType<typeof shapePrepayment>[]>();
    for (const pr of prepaymentRows) (byInvoice.get(pr.row.invoiceId) ?? byInvoice.set(pr.row.invoiceId, []).get(pr.row.invoiceId)!).push(shapePrepayment(pr));
    return {
      items: rows.map((r) => buildInvoiceOut(r.inv, r.cust, undefined, byInvoice.get(r.inv.id) ?? [])),
      page: {
        limit: filter.limit ?? DEFAULT_PAGE,
        offset: filter.offset ?? 0,
        total: meta.total,
      },
      totals: {
        outstanding: round2(meta.outstanding),
        collected: round2(meta.collected),
        overdue: meta.overdue,
      },
    };
  },

  async getById(id: number) {
    const [row] = await invoicesRepository.findWithCustomer(id);
    if (!row) throw new NotFoundError("Not found");
    const items = await invoicesRepository.itemsByInvoice(id);
    // Phase 18: a single read also says whether ZATCA's rejection is recorded, and which invoice corrects it.
    // Phase 18 G2a (A5(a)): a document dated in a FILED VAT period is allowed; its read names the filing (a warning).
    return { ...buildInvoiceOut(row.inv, row.cust, items, await prepaymentsOf(row.inv)), ...(await correctionStateOf(id)), filedVatPeriod: await periodRecordsService.filedVatPeriodOf(row.inv.date) };
  },

  /**
   * Create an invoice as a DRAFT (no hash, no QR, no GL). When `autoApprove` is
   * set (caller may approve — admin/accountant), immediately approve it so it is
   * issued in one call, preserving pre-M10 behavior for approvers.
   */
  async create(body: Record<string, any>, userId: number | null) {
    const { items = [] } = body;

    /**
     * 🔴 AN INVOICE WITH NO LINES IS NOT AN INVOICE.
     *
     * Found 2026-08-28 by sweeping the payload-shape class: `POST /invoices`
     * with `items: []` returned **201**, and because an approver's own invoice
     * is auto-approved it was ISSUED at zero — an ICV consumed, a position taken
     * in the ZATCA hash chain, a QR minted, for SAR 0.00. None of that is
     * recoverable: an issued invoice cannot be deleted, and `PATCH` had no
     * caller to add lines afterwards even if it could.
     *
     * 🔴 The asymmetry is the tell: quotations and purchase orders — which touch
     * NO ledger — already refused this ("A quotation needs at least one line"),
     * while invoices and bills, which do, did not. The guard was written where
     * the consequence was smallest.
     *
     * Enforced HERE, at the write boundary, rather than in the form that
     * happened to be wrong: `Invoices.tsx` hardcoded `items: []` on every
     * create, and a rule that lives in one caller is a rule the next caller
     * does not have (§4).
     */
    if (!Array.isArray(items) || items.length === 0) {
      throw new BusinessRuleError(400, {
        error:
          "An invoice needs at least one line. A zero-line invoice is issued at SAR 0.00 and, " +
          "once issued, cannot be corrected or deleted.",
        code: "invoice_has_no_lines",
        field: "items",
      });
    }
    // 🔴 H1 — ALLOWLIST the header. Totals are computed below; status is forced
    // to "draft"; hash/QR/ICV/ZATCA identity are minted at approval. A client
    // may set only descriptive fields and the note references (validated below).
    // 🔴 G31: the seller's name and VAT number are NOT here — they are the
    // company's, read at issue (sellerIdentity.ts); a body naming them is
    // refused by the controller before it reaches this allowlist.
    const invData = pick<Record<string, unknown>>(body, [
      "invoiceNumber", "date", "dueDate", "customerId", "currency", "discount",
      "notes", "termsAndConditions",
      "documentType", "originalInvoiceId", "noteReason", "idempotencyKey",
      // Phase 18 G1 (decision 8): a debit note's substance and the day the price changed.
      "chargeSubstance", "chargeEventDate",
      // FA-C: the fixed asset this invoice SELLS (its revenue line credits the
      // disposal gain/loss account, and approval derecognises the asset).
      "disposesAssetId",
    ]) as Record<string, any>;
    // 🔴 H2 — item amounts validated: NaN/negative quantities and unit prices,
    // and out-of-range VAT rates, no longer reach the numeric columns (or the
    // GL, for an auto-approving admin). DB CHECK 0049 is the backstop.
    (items as any[]).forEach((it, i) => {
      assertAmount(it.quantity, `item ${i + 1} quantity`, { min: 0, allowZero: true });
      assertAmount(it.unitPrice, `item ${i + 1} unit price`, { min: 0, allowZero: true });
      if (it.discount != null) assertAmount(it.discount, `item ${i + 1} discount`, { min: 0, allowZero: true });
      if (it.vatRate != null) assertRate(it.vatRate, `item ${i + 1} VAT rate`);
      // MED (audit 2026-08-20): the column the VAT return files from took any
      // string. Named 400 here; DB CHECK 0056 is the backstop.
      assertTaxCategoryCode(it.taxCategoryCode, `item ${i + 1} taxCategoryCode`);
    });
    // An omitted date is DATED TODAY — the business calendar day (Asia/Riyadh),
    // decided here at the write boundary so the period check, the number's
    // year prefix and the stored row all agree. (It used to check the period
    // on "today" and then insert NULL into a NOT NULL column: a 500.)
    if (invData.date == null) invData.date = businessToday();
    assertDateString(invData.date, "date");
    if (invData.dueDate != null) assertDateString(invData.dueDate, "dueDate");
    await assertCustomerExists(invData.customerId);
    // 🔴 G04 (2026-10-07): a line's product is this organization's — another
    // tenant's product id used to be written (the key is checked outside RLS)
    // and a missing one was a raw 500. One 422 for both; 0122 beneath.
    await assertProductsOwned(items as Array<{ productId?: unknown }>);
    // ── Audit fix (Tier 1, finding 2): HEADER = Σ ROUNDED LINES, exactly. ──
    // Pre-fix, per-line VAT was stored ROUNDED while the header accumulated the
    // UNROUNDED values and rounded once at the end — so header VAT could differ
    // from the sum of the line VATs by a halala (3 × base 10.03 @15%: lines
    // 1.50+1.50+1.50 = 4.50, header round(4.5135) = 4.51). Two consumers break
    // on that divergence: the UBL assembler mixes the header (TaxTotal) with
    // the lines (TaxSubtotals) in ONE document, violating EN 16931 BR-CO-14 —
    // ZATCA rejects it at submission; and GL posting writes Dr AR (total) vs
    // Cr subtotal + Cr VAT as three INDEPENDENTLY rounded figures against a
    // 0.005 balance tolerance, so a legitimate mixed-rate invoice could throw
    // "GL entry does not balance" (finding 7). Rounding each line FIRST and
    // summing the rounded values makes header = Σ lines by construction.
    let subtotal = 0;
    let vatTotal = 0;
    // 🔴 AR-2: a credit or debit note's lines take the VAT treatment of the invoice it corrects — set here, before
    // each line's VAT is computed from its rate (refused in words when the request names another, or several fit).
    const lineInputs = await resolveNoteLineTreatments(invData.documentType, invData.originalInvoiceId, items as Record<string, unknown>[]);
    const preparedItems = lineInputs.map((it: any, i: number) => {
      const lineTotal = Number(it.quantity) * Number(it.unitPrice);
      const disc = Number(it.discount ?? 0);
      const base = round2(lineTotal - disc);
      const vatRate = Number(it.vatRate ?? DEFAULT_VAT_RATE);
      const vat = round2(base * (vatRate / 100));
      subtotal = round2(subtotal + base);
      vatTotal = round2(vatTotal + vat);
      return {
        ...it,
        quantity: String(it.quantity),
        unitPrice: String(it.unitPrice),
        vatAmount: vat.toFixed(2),
        total: round2(base + vat).toFixed(2),
        // 🔴 M12.8: stamp the ZATCA tax category at CREATE.
        //
        // `tax_category_code` was added in M12.1a and, until now, was written by
        // NOTHING — the column existed, the migration back-filled history, and
        // the write path never set it. So every invoice created through the API
        // carried NULL, and `assembleEInvoiceInput` fails closed on a NULL
        // category. For an onboarded company that meant EVERY invoice was
        // unissuable. Invisible until issuance was actually connected to real
        // ledger rows, because fixtures supply the category by hand.
        //
        // The rule is the migration's, deliberately: a positive VAT rate is
        // unambiguously STANDARD ('S'); a ZERO rate is genuinely ambiguous
        // between zero-rated (Z), exempt (E) and out-of-scope (O) — different
        // tax treatments the amount cannot distinguish. So 0% is left NULL for
        // the caller to state explicitly, and issuance demands an answer rather
        // than guessing a tax fact. An explicit code from the caller always wins.
        taxCategoryCode: it.taxCategoryCode ?? (vatRate > 0 ? "S" : null),
        // 🔴 the reason of a Z/E/O line, from ZATCA's list (invoiceLineReasons.ts)
        ...normalizeLineReason(it, i),
      };
    });
    // Exact by construction: subtotal and vatTotal are sums of 2dp values, so
    // total = subtotal + vat − discount holds to the halala and the GL entry
    // posted at approval balances exactly. (A nonzero header-level discount is
    // NOT posted as a GL line today — pre-existing, unchanged here.)
    const total = round2(subtotal + vatTotal - Number(invData.discount ?? 0));

    // ── C12: the number is allocated SERVER-SIDE ─────────────────────────
    // 🔴 It used to arrive from the browser as `INV-${Date.now().slice(-6)}`,
    // a truncated millisecond clock with no unique constraint behind it — on a
    // value that becomes the ZATCA document's `cbc:ID` and the
    // `BillingReference` a credit note uses to name what it corrects.
    //
    // VAT IR Art. 53(5)(b) requires "a sequential number which uniquely
    // identifies the Tax Invoice". A clock reading is neither.
    //
    // A caller-supplied number is still honoured — a tenant migrating legacy
    // books has its own series, and refusing that would make import
    // impossible — but it is no longer the default, and
    // `UNIQUE (company_id, invoice_number)` now judges every one of them.
    if (!String(invData.invoiceNumber ?? "").trim()) {
      invData.invoiceNumber = await invoicesRepository.allocateInvoiceNumber(invData.date);
    }
    assertNotReservedOpeningNumber(invData.invoiceNumber, "invoiceNumber"); // Policy C: OPEN-<batch>-<n> belongs to migration replacements only

    // A draft dated in a closed period is harmless (no ledger effect), but keep
    // the early guard so drafts aren't entered into closed periods.
    //
    // NOTE (M12.1b): this checks the NOTE's OWN date. A note correcting an
    // invoice from a CLOSED period is legitimate and must not be blocked — the
    // correction posts in the current open period, which is standard practice.
    // The consequence is that the closed period's VAT return does not change;
    // the adjustment lands in the note's period.
    await checkPeriodOpen(invData.date);

    // AP-2: an ADVANCE TAX INVOICE is created FROM a receipt's classified
    // deposit (`POST /payments/{id}/advance-invoices`) and never from
    // nothing — no cash, no 386 (IR Art. 53(1)(a)(2)). This path refuses the
    // type by name rather than letting the DB CHECK answer with a 500.
    if (isAdvanceInvoiceType(invData.documentType)) {
      throw new BusinessRuleError(400, {
        code: "advance_invoice_via_receipt",
        error: "An advance tax invoice is issued from the receipt whose deposit it declares VAT for (POST /payments/{id}/advance-invoices), not created here.",
        field: "documentType",
      });
    }
    // AP-3: likewise the credit note against a 386 is created from the advance
    // it cancels (POST /invoices/{id}/advance-credit-notes) — its amount is
    // bounded by the 386's open balance and its line is derived from the 386's.
    if (isAdvanceCreditNoteType(invData.documentType)) {
      throw new BusinessRuleError(400, {
        code: "advance_credit_note_via_advance",
        error: "A credit note against an advance tax invoice is issued from that advance (POST /invoices/{id}/advance-credit-notes), not created here.",
        field: "documentType",
      });
    }
    // 2026-09-22: the Art. 40(9) recovery invoice is issued from the written-off
    // receivable and the receipt that recovered it (POST /invoices/{id}/bad-debt-recoveries).
    if (isRecoveryInvoiceType(invData.documentType)) {
      throw new BusinessRuleError(400, {
        code: "recovery_invoice_via_recovery",
        error: "A tax invoice under Art. 40(9) is issued from the written-off receivable and the receipt that recovered it (POST /invoices/{id}/bad-debt-recoveries), not created here.",
        field: "documentType",
      });
    }
    // AP-2: the advance tax invoice(s) this FINAL invoice adjusts (a human
    // selection on the document; nothing is auto-applied). Validated now so
    // the enterer is told immediately; approval re-checks under the locks.
    const prepayments: PreparedPrepayment[] = isNoteType(invData.documentType)
      ? assertNoPrepaymentsOnNote((body as { prepayments?: unknown }).prepayments)
      : await advanceInvoicesService.preparePrepayments(invData.customerId != null ? Number(invData.customerId) : null, total, (body as { prepayments?: unknown }).prepayments);

    // Credit/debit notes: validate the reference, the reason and the credit
    // ceiling before anything is written.
    // Decision 8: the substance of an extra charge is a DEBIT note's fact only.
    if (invData.documentType !== "debit_note" && (invData.chargeSubstance != null || invData.chargeEventDate != null)) {
      throw new BusinessRuleError(400, {
        code: "charge_substance_only_on_debit_note",
        error: "Only a debit note states the substance of an extra charge and the date the price changed.",
        field: "chargeSubstance",
      });
    }
    if (isNoteType(invData.documentType)) {
      await assertNoteIsValid({
        documentType: invData.documentType,
        originalInvoiceId: invData.originalInvoiceId,
        customerId: invData.customerId != null ? Number(invData.customerId) : null,
        noteReason: invData.noteReason,
        total,
        lines: preparedItems,
        chargeSubstance: invData.chargeSubstance ?? null,
        chargeEventDate: invData.chargeEventDate ?? null,
        noteDate: invData.date ?? null,
      });
    } else if (invData.originalInvoiceId || invData.noteReason) {
      // The DB CHECK would reject this anyway; a named 400 beats a raw 500.
      throw new BusinessRuleError(400, {
        code: "note_fields_on_invoice",
        error: "Only a credit or debit note may carry an original invoice reference or a note reason.",
      });
    }

    // Persist a DRAFT — deliberately NO invoiceHash/previousHash/qrCode, NO
    // seller identity and NO GL posting here; all are minted only at approval
    // (G31: the seller is read from the company record AT ISSUE, so a draft
    // created before the company corrects its VAT cannot carry the old one).

    // 🔴 IDEMPOTENT CREATE (QA fix, 2026-09-04). A double-click / retry /
    // slow-network resend carries the same `idempotencyKey`. PRE-CHECK by key
    // and return the first invoice — the caller gets the same document, no
    // duplicate draft, and no second ICV is ever minted from it on approval.
    //
    // 🔴 Why a pre-check and not a catch-the-23505: a 23505 ABORTS the
    // transaction (25P02), so a recovery SELECT inside the same request cannot
    // run. The pre-check settles the common case (each double-click is its own
    // request/transaction); `invoices_company_idempotency_unq` remains the
    // backstop for the true concurrent race — the loser errors, but NO
    // duplicate can persist. The wrong thing is inexpressible; the pre-check
    // makes the right thing graceful.
    const idemKey = invData.idempotencyKey ? String(invData.idempotencyKey) : null;
    if (idemKey) {
      const [existing] = await invoicesRepository.findByIdempotencyKey(idemKey);
      if (existing) return buildInvoiceOut(existing, null);
    }

    const [inv] = await invoicesRepository.insert({
      ...invData,
      subtotal: String(subtotal.toFixed(2)),
      vatAmount: String(vatTotal.toFixed(2)),
      total: String(total.toFixed(2)),
      status: "draft",
      createdBy: userId ?? null,
    } as Parameters<typeof invoicesRepository.insert>[0]);

    if (preparedItems.length > 0) {
      await invoicesRepository.insertItems(preparedItems.map((it: any) => ({ ...it, invoiceId: inv.id })));
    }
    if (prepayments.length > 0) await advanceInvoicesRepository.insertPrepayments(prepayments.map((p) => toPrepaymentRow(inv.id, p)));

    await auditService.created("invoice", inv.id, { ...inv, prepayments });

    return buildInvoiceOut(inv, null, undefined, await prepaymentsOf(inv));
  },

  /** Submit a draft invoice into the approval queue (bookkeeper action). */
  submit(id: number, userId: number | null) {
    return approvalService.submit(invoiceApprovable(), id, { userId: userId ?? null });
  },

  /** Send a submitted invoice back to the enterer for correction (approver action). */
  sendBack(id: number, note: string | undefined, userId: number | null) {
    return approvalService.sendBack(invoiceApprovable(), id, { userId: userId ?? null }, note);
  },

  /** Reject (hard-delete) a non-approved invoice (approver action). */
  reject(id: number, userId: number | null) {
    return approvalService.reject(invoiceApprovable(), id, { userId: userId ?? null });
  },

  /** Approve an invoice — issues it (hash chain + QR + AR GL posting). */
  approve(id: number, userId: number | null) {
    return approvalService.approve(invoiceApprovable(), id, { userId: userId ?? null });
  },

  async update(id: number, data: Record<string, unknown>) {
    const [existing] = await invoicesRepository.findById(id);
    if (!existing) throw new NotFoundError("Not found");
    if (existing.status !== "draft") {
      throw new ConflictError(ONLY_DRAFTS_EDITABLE);
    }
    // 🔴 H1 — ALLOWLIST. The raw spread here was the worst finding of the
    // 2026-08-20 audit: a draft PATCHed with {status:"sent", invoiceHash, icv}
    // became an "issued" invoice that never posted to the GL, and because the
    // chain head is ordered by `icv DESC`, a forged high ICV could become the
    // predecessor the next real approval links to. Only descriptive header
    // fields are editable on a draft; status, totals, hash/QR/ICV, ZATCA
    // identity and paid state are minted by approval/pay and NEVER by a client.
    // The list is the repository's: an approval issues only while none of these columns moved (PR B, R1).
    const values = pick<typeof import("@workspace/db").invoicesTable.$inferInsert>(data, [...INVOICE_DRAFT_EDITABLE]);
    if (values.date !== undefined) {
      assertDateString(values.date, "date");
      // 🔴 Owner policy (2026-08-23): an invoice must not be DATED into a
      // closed month — the close means the month's figures (revenue, output
      // VAT) are final, and Saudi VAT files per period, so a backdated
      // document makes a filed return wrong. create refused this and PATCH
      // did not — the same invariant disagreeing across two write paths. The
      // guard honours document.date (the accounting date every report and
      // the VAT return read); issued_at is the ZATCA timestamp, a different
      // fact. Approval re-checks (invoices.approvable), so the ledger was
      // never exposed; this closes the draft-dating asymmetry.
      await checkPeriodOpen(values.date);
    }
    if (values.dueDate != null) assertDateString(values.dueDate, "dueDate");
    await assertCustomerExists(values.customerId);

    /**
     * 🔴 Line replacement (contract batch 3). The edit dialog had sent `items`
     * on every save since M10 and this method never read them: a user edited a
     * draft's lines, got a 200, and the lines were unchanged — the inert-write
     * shape (B-9) on the one document type where the lines ARE the money.
     * Drafts move nothing in any report, so replacing the set is safe; totals
     * are recomputed from the lines the way create does it, and the same
     * "at least one line" rule applies (a zero-line draft would issue at 0.00).
     */
    const items = (data as { items?: unknown }).items;
    let totals: Partial<typeof import("@workspace/db").invoicesTable.$inferInsert> = {};
    let prepared: Record<string, unknown>[] | null = null;
    // AP-2: an advance tax invoice's ONE line is derived from the receipt's
    // amount and the deposit's VAT category — it is not edited; delete the
    // draft and issue another for a different amount. Its customer is the
    // receipt's. A note never carries a prepayment adjustment.
    if (isVatOnlyDocumentType(existing.documentType) && (items !== undefined || values.customerId !== undefined)) {
      throw new BusinessRuleError(409, {
        code: "advance_invoice_line_derived",
        error: isAdvanceInvoiceType(existing.documentType)
          ? "An advance tax invoice's amount and customer come from the receipt it declares VAT for. Delete this draft and issue another for a different amount."
          : isRecoveryInvoiceType(existing.documentType)
            ? "A tax invoice under Art. 40(9) takes its amount and customer from the receipt that recovered the written-off receivable. Delete this draft and issue another for a different amount."
            : "A credit note against an advance tax invoice takes its amount, line and customer from the advance it cancels. Delete this draft and issue another for a different amount.",
        field: items !== undefined ? "items" : "customerId",
      });
    }
    // 🔴 AR-1: a draft NOTE keeps its original's customer — an edit naming another (or none) is refused in words;
    // migration 0179 holds the same rule beneath every writer.
    if (values.customerId !== undefined && isNoteType(existing.documentType) && existing.originalInvoiceId != null) {
      const [original] = await invoicesRepository.findById(existing.originalInvoiceId);
      if (original) assertNoteCustomerIsOriginals(existing.documentType, values.customerId, original);
    }
    const prepaymentsInput = (data as { prepayments?: unknown }).prepayments;
    if (isNoteType(existing.documentType) || isAdvanceInvoiceType(existing.documentType)) assertNoPrepaymentsOnNote(prepaymentsInput);
    if (items !== undefined) {
      if (!Array.isArray(items) || items.length === 0) {
        throw new BusinessRuleError(400, {
          error: "An invoice needs at least one line. A zero-line invoice is issued at SAR 0.00 and, once issued, cannot be corrected or deleted.",
          code: "invoice_has_no_lines",
          field: "items",
        });
      }
      await assertProductsOwned(items as Array<{ productId?: unknown }>); // G04 — the draft edit writes lines too
      let subtotal = 0;
      let vatTotal = 0;
      // 🔴 AR-2: a draft note's edited lines take the VAT treatment of the invoice it corrects, as at create.
      const lineInputs = await resolveNoteLineTreatments(existing.documentType, existing.originalInvoiceId, items as Record<string, unknown>[]);
      prepared = (lineInputs as any[]).map((it, i) => {
        assertAmount(it.quantity, `item ${i + 1} quantity`, { min: 0, allowZero: true });
        assertAmount(it.unitPrice, `item ${i + 1} unit price`, { min: 0, allowZero: true });
        if (it.discount != null) assertAmount(it.discount, `item ${i + 1} discount`, { min: 0, allowZero: true });
        if (it.vatRate != null) assertRate(it.vatRate, `item ${i + 1} VAT rate`);
        assertTaxCategoryCode(it.taxCategoryCode, `item ${i + 1} taxCategoryCode`);
        const base = round2(Number(it.quantity) * Number(it.unitPrice) - Number(it.discount ?? 0));
        const vatRate = Number(it.vatRate ?? DEFAULT_VAT_RATE);
        const vat = round2(base * (vatRate / 100));
        subtotal = round2(subtotal + base);
        vatTotal = round2(vatTotal + vat);
        return {
          ...it,
          quantity: String(it.quantity),
          unitPrice: String(it.unitPrice),
          vatAmount: vat.toFixed(2),
          total: round2(base + vat).toFixed(2),
          taxCategoryCode: it.taxCategoryCode ?? (vatRate > 0 ? "S" : null),
          ...normalizeLineReason(it, i),
        };
      });
      const total = round2(subtotal + vatTotal - Number(existing.discount ?? 0));
      totals = { subtotal: subtotal.toFixed(2), vatAmount: vatTotal.toFixed(2), total: total.toFixed(2) };
      // 🔴 AR-2 (owner D2): an edited credit or debit note is re-validated against its original as at create — its
      // total, and per VAT category — so the edit is refused now rather than at approval.
      if (existing.documentType === "credit_note" || existing.documentType === "debit_note") {
        await assertNoteIsValid({
          documentType: existing.documentType,
          originalInvoiceId: existing.originalInvoiceId,
          customerId: values.customerId !== undefined ? values.customerId : existing.customerId,
          noteReason: existing.noteReason,
          total,
          lines: prepared,
          excludeNoteId: existing.id,
          chargeSubstance: existing.chargeSubstance,
          chargeEventDate: existing.chargeEventDate,
          noteDate: values.date ?? existing.date,
        });
      }
    }

    // 🔴 PR B (R1): the edit applies only while the invoice is still a draft, in the same statement.
    //    The check above ran on a row read without a lock, so an approval could commit between it and
    //    this write; the write then rewrote the issued invoice's totals and (below) its lines. The loser
    //    now gets the refusal it gets sequentially, and nothing of the edit is written.
    const [inv] = await invoicesRepository.updateDraft(id, { ...values, ...totals });
    if (!inv) {
      const [now] = await invoicesRepository.findById(id);
      if (!now) throw new NotFoundError("Not found");
      throw new ConflictError(ONLY_DRAFTS_EDITABLE);
    }
    if (prepared) {
      await invoicesRepository.deleteItems(id);
      await invoicesRepository.insertItems(prepared.map((it) => ({ ...it, invoiceId: id })) as Parameters<typeof invoicesRepository.insertItems>[0]);
    }
    // AP-2: the prepayment selection is replaced whole when sent (like the
    // lines), and re-validated against the NEW customer and total whenever
    // either moved — a selection that no longer fits its invoice is refused,
    // never silently kept.
    if (!isNoteType(existing.documentType) && !isAdvanceInvoiceType(existing.documentType)) {
      const customerChanged = values.customerId !== undefined && (values.customerId ?? null) !== (existing.customerId ?? null);
      const existingRows = await advanceInvoicesRepository.prepaymentsOfInvoice(id);
      if (prepaymentsInput !== undefined || ((customerChanged || prepared) && existingRows.length > 0)) {
        const selection = prepaymentsInput !== undefined ? prepaymentsInput : existingRows.map((r) => ({ advanceInvoiceId: r.row.advanceInvoiceId, amount: Number(r.row.amount) }));
        const next = await advanceInvoicesService.preparePrepayments(inv!.customerId ?? null, Number(inv!.total), selection);
        await advanceInvoicesRepository.deletePrepayments(id);
        if (next.length > 0) await advanceInvoicesRepository.insertPrepayments(next.map((p) => toPrepaymentRow(id, p)));
      }
    }
    await auditService.updated("invoice", id, existing, inv);
    return buildInvoiceOut(inv, null, prepared ? await invoicesRepository.itemsByInvoice(id) : undefined, await prepaymentsOf(inv!));
  },

  /**
   * D-4 (2026-09-17): `pay` is now the single-invoice CONVENIENCE over
   * `paymentsService.receive` — one payment, one allocation, the same
   * posting seam. Its guards are unchanged (a note is not payable; only an
   * issued invoice; not already paid; a positive amount; a bank; never more
   * than the outstanding). An over-payment is recorded through
   * `POST /payments` with an explicit allocation, so the excess lands on
   * the customer's deposit by the caller's decision, never by this path's.
   */
  async pay(
    id: number,
    body: { amount: unknown; paidAt?: string; bankAccountId?: unknown; idempotencyKey?: string | null },
    userId: number | null,
    opts: { source?: "invoice_pay" | "settlement"; sourceTransactionId?: number | null } = {},
  ) {
    const { amount, paidAt } = body;

    const [existing] = await invoicesRepository.findById(id);
    if (!existing) throw new NotFoundError("Not found");

    // 🔴 A NOTE IS NOT PAYABLE (2026-09-15, workflow audit W3 G2). Credit and
    // debit notes are rows in this table with the same statuses, so a note in
    // `sent` passed the status guard below and this function posted Dr CASH /
    // Cr AR against it — the OPPOSITE of the refund a credit note represents —
    // and marked the note "paid". A credit note settles by netting into its
    // original (see `outstanding` below); a refund owed is a separate act this
    // path does not perform. Refused here, at the one writer, so a bypassed
    // UI cannot reach it.
    // 🔴 Phase 18 H-4 — DR-36 (register §11.50; owner accepted the recommendation): a DEBIT note is its own tax
    // document with its own number and amount — a receivable collected directly, like an invoice. Only a credit note
    // (and an advance's credit note) stays refused: it reduces what its original owes and is never paid.
    if (isNoteType(existing.documentType) && existing.documentType !== "debit_note") {
      throw new ConflictError(
        "A credit note cannot be paid. A credit note reduces what its original invoice owes; record the payment against the invoice.",
      );
    }
    // AP-2: an ADVANCE TAX INVOICE declares VAT on cash that has ALREADY
    // arrived (the receipt it names); it has no receivable to settle, and
    // "paying" it would record the same cash twice.
    if (isRecoveryInvoiceType(existing.documentType)) {
      throw new BusinessRuleError(409, {
        code: "recovery_invoice_not_payable",
        error: `${existing.invoiceNumber} is a tax invoice under Art. 40(9) for money already received (receipt RCPT-${existing.recoveryPaymentId}); there is nothing to pay.`,
        field: "id",
      });
    }
    if (isAdvanceInvoiceType(existing.documentType)) {
      throw new BusinessRuleError(409, {
        code: "advance_invoice_not_payable",
        error: `${existing.invoiceNumber} is an advance tax invoice for money already received (receipt RCPT-${existing.advancePaymentId}); there is nothing to pay. It is applied on the customer's final invoice.`,
        field: "id",
      });
    }

    // Only an issued (approved) invoice has a receivable to settle.
    if (existing.status === "draft" || existing.status === "submitted") {
      throw new ConflictError("Invoice must be approved before a payment can be recorded.");
    }
    if (existing.status === "paid") throw new ConflictError("Invoice is already paid.");
    assertNotReversedOpening(existing, `Invoice ${existing.invoiceNumber}`, "paid");

    // Validate up front — a missing/non-numeric amount previously reached the
    // numeric column and surfaced as an unhandled 500.
    const paid = moneyInput(amount);
    if (!Number.isFinite(paid) || paid <= 0) {
      throw new BadRequestError("A positive payment amount is required.");
    }
    // 🔴 D-3 (2026-09-16): WHICH bank did the money move through? Checked at
    // the same boundary as the amount — before any balance arithmetic and
    // before any write — with the one shared rule (accounting/bankIdentity).
    const bankAccountId = await assertBankAccount(body.bankAccountId, { what: "the payment arrived in" });

    // ── M16.3: real partial-payment semantics ─────────────────────────────
    // Payments ACCUMULATE against the outstanding balance (total - paid so
    // far). Pre-M16.3 this overwrote paidAmount and flipped status to "paid"
    // whatever the amount — so a partial payment vanished from AR aging
    // (which skips status='paid') while balance-sheet AR still carried the
    // residual: exactly the aging-vs-balance-sheet drift the M12.1b note
    // warns about. Now a partial keeps the invoice open; "paid" means paid.
    // Overpaying the outstanding balance is refused — same posture as the
    // over-crediting guard on credit notes.
    // Audit Tier 3 (finding 6): the outstanding balance is CREDIT-AWARE —
    // `total − paid − credited`. D-4: `credited` is the cache of credit-note
    // allocations to THIS invoice (a note applied to its original at issue,
    // or to any invoice later), no longer re-derived from note rows.
    const alreadyPaid = Number(existing.paidAmount ?? 0);
    const outstanding = round2(Number(existing.total) - Number(existing.creditedAmount ?? 0) - Number(existing.writtenOffAmount ?? 0) - alreadyPaid);
    if (paid > outstanding + 0.005) {
      throw new ConflictError(
        `Payment of ${paid.toFixed(2)} exceeds the outstanding balance of ${outstanding.toFixed(2)} on this invoice.`,
      );
    }

    const payDate = paidAt ?? businessToday();
    // One payment, one allocation, one entry — through the D-4 writer. The
    // invoice's caches (paid_amount, paid_at, status) move inside it.
    await paymentsService.receive(
      {
        customerId: existing.customerId ?? null,
        amount: paid,
        paidAt: payDate,
        bankAccountId,
        idempotencyKey: body.idempotencyKey ?? null,
        allocations: [{ invoiceId: id, amount: paid }],
        source: opts.source ?? "invoice_pay",
        sourceTransactionId: opts.sourceTransactionId ?? null,
      },
      userId,
    );
    const [inv] = await invoicesRepository.findById(id);

    // 🔴 19B S2c (D9 c): what a payment CHANGED — never the whole row, which carries the buyer's snapshot (address,
    // national ID) and the printed bank details
    await auditService.record({ action: "pay", entityType: "invoice", entityId: id, before: payRecord(existing), after: payRecord(inv) });
    return buildInvoiceOut(inv!, null);
  },

  /**
   * The payment history, newest first. Two sources, one list, each fact in
   * exactly one place: a payment recorded since D-4 is an allocation of a
   * `payments` row (`paymentId` set); anything older is a B4 `invoice_payments`
   * row (`paymentId` null; `backfilled` marks a pre-B4 aggregate).
   */
  async payments(id: number) {
    const [existing] = await invoicesRepository.findById(id);
    if (!existing) throw new NotFoundError("Not found");
    const legacy = (await paymentsRepository.listForInvoice(id)).map((p) => ({
      id: p.id,
      amount: Number(p.amount),
      paidAt: p.paidAt,
      backfilled: p.backfilled,
      paymentId: null as number | null,
    }));
    const current = (await paymentsRepository.allocationsForInvoice(id))
      .filter((r) => r.payment != null)
      .map((r) => ({
        id: r.alloc.id,
        amount: Number(r.alloc.amount),
        paidAt: r.payment!.paidAt,
        backfilled: false,
        paymentId: r.payment!.id,
      }));
    return [...legacy, ...current].sort((a, b) => (a.paidAt === b.paidAt ? b.id - a.id : a.paidAt < b.paidAt ? 1 : -1));
  },

  /**
   * 🔴 Named `deleteDraft`, not `remove`, because that is what it does.
   *
   * The route is `DELETE /<resource>/:id` — correct, it addresses the resource —
   * but the verb implies a delete that mostly is NOT one: an issued invoice
   * cannot be deleted at all, and the refusal ("Issued invoices must be
   * reversed with a credit note") is the normal case rather than the edge. A
   * service method called `remove` invites a caller to believe otherwise. The
   * name now states the precondition the body enforces, so a reader sees it
   * before reaching the guard.
   */
  async deleteDraft(id: number) {
    const ONLY_DRAFTS = "Only draft invoices can be deleted. Issued invoices must be reversed with a credit note.";
    const [existing] = await invoicesRepository.findById(id);
    if (!existing) throw new NotFoundError("Not found");
    if (existing.status !== "draft") {
      throw new ConflictError(ONLY_DRAFTS);
    }
    // G08: conditional — a delete queued behind an approval removes nothing.
    await removeUnissuedInvoice(id, ["draft"], ONLY_DRAFTS);
    await auditService.deleted("invoice", id, existing);
  },
};
