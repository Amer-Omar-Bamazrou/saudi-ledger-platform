/**
 * Bill approval adapter — plugs bills into the generic {@link approvalService}
 * (M10.3). Bills exercise the FULL state machine: draft → submitted → approved,
 * with send-back to draft for correction.
 *
 * State mapping (spec §9, §10):
 *   draft     → draft      (editable, not in the books nor the approval queue)
 *   submitted → submitted  (locked, awaiting approval; not in the books)
 *   received  → approved   (posted to the GL: AP / expense / input VAT)
 *   paid      → approved   (post-approval; cannot be re-approved)
 *   overdue   → approved   (post-approval)
 *
 * `onApprove` is the entity's activation: the EXISTING bill post-to-GL path,
 * moved here unchanged — totals reconciliation, ZATCA vendor-VAT validation
 * (both overridable with `force`), the period-lock check (via postJournalEntry),
 * and the Dr Purchases/Input VAT / Cr Accounts Payable entry. Approval is the
 * only thing that makes a bill affect AP/expense/VAT.
 *
 * Built as a per-request factory because approval carries request options
 * (`debitAccount`, `force`); submit/send-back/reject need no options.
 */
import { BusinessRuleError, NotFoundError } from "../lib/errors";
import { round2 } from "../lib/money";
import { auditService } from "./audit.service";
import { postJournalEntry } from "./accounting/glPosting";
import { documentSign } from "../repositories/reports.repository";
import { billsRepository } from "../repositories/bills.repository";
import { assertCreditNoteNetWithinBill, assertCreditNoteTotalWithinBill, originalExpenseAccount, refuseNoteAgainstCapitalisedBill } from "./accounting/purchaseNotePolicy";
import { assetCapitalisationService } from "./assets/capitalisation.service";
import { categoriesRepository } from "../repositories/categories.repository";
import { captureService } from "./capture/capture.service";
import { assertOutOfScopeVatStated, blockedAccount, vatEvidenceService } from "./purchaseEvidence/vatEvidence.service";
import { describeHold, inputVatTreatment, type VatEvidenceVerdict } from "./purchaseEvidence/vatEvidence";
import { payBill } from "./bills.payment";
import { decideWithholding } from "./accounting/wht";
import { businessToday, RECONCILE_TOLERANCE, VAT_NUMBER_RE } from "@workspace/shared";
import { buildBillOut, toNum, type BillOut } from "./bills.presenter";
import { supplierAdvanceInvoicesService } from "./accounting/supplierAdvanceInvoices.service";
import { inputVatLedgerService, treatmentForBucket } from "./accounting/inputVatLedger.service";
import { SUPPLIER_ON_ACCOUNT_ASSET_NAME } from "./accounting/supplierCreditPolicy";
import { checkedState, TransitionNotApplied, type Approvable, type ApprovalActor, type ApprovalState } from "./approval";
import { withSavepoint } from "../lib/savepoint";
import { pgErrorFields } from "../lib/dbRefusals";
import type { billsTable, vendorsTable } from "@workspace/db";
import { isIntegerId } from "../lib/inputGuards";

type Bill = typeof billsTable.$inferSelect;
type Vendor = typeof vendorsTable.$inferSelect;
type BillRow = { bill: Bill; vendor: Vendor | null };

/*
 * 🔴 G08 residuals (PR A) — M1 and M2, the two database refusals a lost race
 * meets BEFORE the conditional status write. Each runs the one write it guards
 * in its own savepoint, so that after the refusal the bill can be read again,
 * and recognises the race by the refusal's code and constraint AND by what the
 * read finds. Not by the refusal's detail: under the app role, row-level
 * security makes Postgres withhold the key values from it (the detail is null),
 * so it cannot say which row it was about. Anything that is not exactly the race
 * is rethrown unchanged. A savepoint is not a lock: the lock order is unchanged.
 */

/**
 * M1 — post the bill's OWN entry. Two approvals of one ordinary bill both reach
 * this insert (nothing serialises them earlier), and the unique entry number
 * refuses the second once the first commits — with the misleading "Another
 * entry was recorded at the same moment". It is the engine's lost race ("This
 * bill is already approved.") only when the refusal is 23505 on
 * `journal_entries_company_number_unq` AND, read again, the bill is now posted:
 * the posting that got there first wrote this bill's own entry under the key
 * that refused this one. A refusal while the bill is still unposted (its number
 * held by some other entry, G17) is rethrown unchanged — pinned by a test.
 */
async function postOwnEntry<T>(bill: Bill, post: () => Promise<T>): Promise<T> {
  const out = await withSavepoint(post);
  if (out.ok) return out.value;
  const f = pgErrorFields(out.error);
  if (f.code === "23505" && f.constraint === "journal_entries_company_number_unq") {
    const [now] = await billsRepository.findById(bill.id);
    if (now != null && now.status !== "draft" && now.status !== "submitted") throw new TransitionNotApplied();
  }
  throw out.error;
}

/**
 * M2 — attach the evidence capture. The bill may have been removed (a reject or
 * delete that committed first) before this approval's first write that
 * references it, which then fails on the capture's foreign key to `bills`. It is
 * the lost race the conditional status write would catch later, met earlier —
 * the engine's "rejected or deleted while it was being approved", instead of a
 * 500 — only when the refusal is 23503 on `captured_documents_bill_id_bills_id_fk`
 * AND, read again, the bill no longer exists.
 */
async function attachCaptureToBill(bill: Bill, captureId: string): Promise<void> {
  const out = await withSavepoint(() => captureService.attachToBill(captureId, bill.id));
  if (out.ok) return;
  const f = pgErrorFields(out.error);
  if (f.code === "23503" && f.constraint === "captured_documents_bill_id_bills_id_fk") {
    const [now] = await billsRepository.findById(bill.id);
    if (!now) throw new TransitionNotApplied();
  }
  throw out.error;
}


/**
 * The expense line's account, resolved against the TENANT'S chart — by id
 * first, by legacy name second — and refused, visibly, when a supplied value
 * matches nothing. Only when NOTHING is supplied does the line take the
 * PURCHASES system account, and then under that account's real name. The
 * stored label is always the resolved account's own name: the label and the
 * account cannot disagree by construction.
 */
async function resolveExpenseLine(
  debitAccountId: unknown,
  debitAccount: unknown,
): Promise<{ accountId: number; accountName: string } | { systemCode: "PURCHASES"; accountName: string }> {
  const refuse = (supplied: string): never => {
    throw new BusinessRuleError(422, {
      error:
        `Expense account ${supplied} is not an expense account in this company's chart of accounts. ` +
        "Choose one of the tenant's expense accounts (GET /categories, type = expense) and post again.",
      code: "expense_account_unresolved",
      field: "debitAccountId",
    });
  };

  if (debitAccountId != null && debitAccountId !== "") {
    const id = Number(debitAccountId);
    const chosen = isIntegerId(id) ? await categoriesRepository.findById(id) : null;
    // RLS scopes findById to the tenant, so another org's id and a missing id
    // are the same absence; a non-expense account is refused the same way.
    if (!chosen || chosen.type !== "expense") return refuse(`#${String(debitAccountId)}`);
    return { accountId: chosen.id, accountName: chosen.name };
  }

  if (typeof debitAccount === "string" && debitAccount.trim()) {
    const name = debitAccount.trim();
    const chosen = await categoriesRepository.findByName(name);
    if (!chosen || chosen.type !== "expense") return refuse(`"${name}"`);
    return { accountId: chosen.id, accountName: chosen.name };
  }

  // Nothing supplied: the one default, under its REAL name.
  const purchases = await categoriesRepository.findBySystemCode("PURCHASES");
  return { systemCode: "PURCHASES" as const, accountName: purchases?.name ?? "Purchases" };
}

/**
 * 🔴 PHASE 13A — a supplier's ADVANCE tax invoice (Z-AP1) is a VAT-only
 * document: its entry IS the claim (Dr Input VAT / Cr Supplier advances). With
 * evidence that does not support the claim there is nothing else to post, so
 * it stays a draft and the refusal names what is missing. Every OTHER purchase
 * document posts whatever its evidence — X1/X5 decide where its VAT goes.
 */
function refuseUnevidenced(verdict: VatEvidenceVerdict): never {
  const notDeductible = verdict.status === "not_deductible";
  throw new BusinessRuleError(422, {
    code: notDeductible ? "input_vat_not_deductible" : "input_vat_evidence_insufficient",
    error:
      "A supplier's advance tax invoice only claims input VAT, and its evidence does not support the claim — so it cannot be posted; it stays a draft. " +
      describeHold(verdict),
    vatEvidenceStatus: verdict.status,
    flags: verdict.flags,
  });
}

export interface BillApproveOptions {
  /** The id of an expense account in the tenant's chart — the resolved form. */
  debitAccountId?: unknown;
  /** Legacy: an account NAME. Matched against the chart; refused if it matches nothing. */
  debitAccount?: unknown;
  /**
   * The captured document this bill came from (A1).
   *
   * 🔴 Attached INSIDE this transaction, which is what makes the link atomic
   * with the posting: if the bill rolls back, so does the capture's claim to be
   * its evidence. Only the INTENT commits here — the bytes move into the
   * immutable archive afterwards, via the promotion job, because object storage
   * is not transactional with Postgres. Same pattern as M12.6's outbox.
   */
  captureId?: string;
  force?: boolean;
}

/**
 * The bill as every read returns it — with its outstanding, its advance
 * deductions and what is left to pay (Z-AP1). One builder for every response
 * this adapter gives, so an approval can never answer `prepaidAmount: 0` for a
 * bill that deducted an advance.
 */
async function fullOut(billId: number): Promise<BillOut> {
  const [r] = await billsRepository.findWithVendor(billId);
  // 🔴 The bill can be gone by now: the approval engine snapshots AFTER its `load`, and a reject that
  // committed in between deleted it (the R3 residual; CI runs 39620756398 and 39662603965 answered 500 with
  // a TypeError here). Answer as the same act answers sequentially once the bill is gone.
  if (!r) throw new NotFoundError("Not found");
  const items = await billsRepository.itemsByBill(billId);
  const prepayments = await supplierAdvanceInvoicesService.prepaymentsOf(billId);
  return buildBillOut(r!.bill, r!.vendor, items, r!.outstanding, r!.prepaid, prepayments);
}

async function snapshot(row: BillRow): Promise<BillOut> {
  return fullOut(row.bill.id);
}

/**
 * The bill's on-approve action: the existing post-to-GL path, unchanged. Runs
 * only on a transition into `approved` (from draft or the submitted queue).
 */
async function postBillToGL(row: BillRow, opts: BillApproveOptions, actor: ApprovalActor, from: "draft" | "submitted"): Promise<BillOut> {
  const { debitAccountId, debitAccount, force = false, captureId } = opts;
  const bill = row.bill;

  const subtotal = toNum(bill.subtotal);
  const vatAmount = toNum(bill.vatAmount);
  const total = toNum(bill.total);

  if (total <= 0) {
    throw new BusinessRuleError(400, { error: "Bill total must be greater than zero to post.", code: "ZERO_TOTAL" });
  }

  // 🔴 WHT-2 (final audit 2026-10-05): an EXPENSE's approval also PAYS it (below), and nothing on the way lets a person
  // declare or preview a withholding. So the canonical decision judges that payment FIRST — before anything is written —
  // and a payment it would withhold on, or could not judge without a declaration, is refused by name: such a supplier
  // is paid from the bill's pay dialog, where the withholding is stated and shown. (Resident, undeclared-residency and
  // supplier-less payments withhold nothing and proceed exactly as before.)
  if (bill.recordedAsExpense) {
    const refuseExpense = (why: string): never => {
      throw new BusinessRuleError(422, {
        code: "expense_wht_requires_bill_payment",
        error: `This expense is paid to a NON-RESIDENT supplier, so its payment is judged for withholding tax — ${why}. An expense cannot declare or show a withholding: record it as a bill and pay it from the bill's pay dialog. Nothing was recorded.`,
        field: "vendorId",
      });
    };
    try {
      const decision = await decideWithholding({
        vendorId: bill.vendorId, paymentDate: bill.expensePaidAt ?? businessToday(), base: total, currency: bill.currency,
        paymentClass: "bill_payment", declared: {},
      });
      if (decision.kind === "withheld") refuseExpense(`the supplier's declared nature would withhold ${(Number(decision.rate) * 100).toFixed(2)} %`);
    } catch (e) {
      if (e instanceof BusinessRuleError && (e.payload as { code?: string } | undefined)?.code === "wht_classification_required") refuseExpense("its nature is not declared, and the rate depends on it");
      throw e;
    }
  }

  // ── totals reconciliation ──
  const computed = Math.round((subtotal + vatAmount) * 100) / 100;
  const diff = Math.abs(computed - total);
  let effectiveTotal = total;
  if (diff > RECONCILE_TOLERANCE) {
    if (!force) {
      throw new BusinessRuleError(400, {
        error: `Totals don't reconcile: ${subtotal} + ${vatAmount} = ${computed} but total is ${total} (difference: ${diff.toFixed(2)} SAR). Correct the amounts or pass force:true to override.`,
        code: "TOTALS_MISMATCH",
        detail: { subtotal, vatAmount, computedTotal: computed, storedTotal: total, diff },
      });
    }
    effectiveTotal = computed;
    console.warn(
      `[FORCE-POST] bill ${bill.id} (${bill.billNumber}) posted with TOTALS_MISMATCH ` +
        `diff=${diff.toFixed(2)} SAR; using computed total ${computed} for GL — ` +
        `userId=${actor.userId ?? "unknown"} at ${new Date().toISOString()}`,
    );
    // 🔴 Phase 18 audit A5 (G27: "audit coverage for every posting and override"): the override is a fact of the
    // approval, recorded in its transaction — the check, the figures it disagreed on, the total the GL used. The
    // actor is the connection's own (T1b). Whether `force` should exist is G13/DR-35 (accountant); this records it.
    await auditService.record({
      action: "force_override", entityType: "bill", entityId: bill.id,
      after: { check: "TOTALS_MISMATCH", billNumber: bill.billNumber, subtotal, vatAmount, computedTotal: computed, storedTotal: total, diff: round2(diff), postedTotal: computed },
    });
  }

  /**
   * 🔴 Z-AP1 (2026-09-24, accountant answer A) — the SUPPLIER'S ADVANCE
   * documents post only their VAT: the advance tax invoice CLAIMS it (Dr Input
   * VAT / Cr Supplier advances), the supplier's credit note against it
   * reverses it (the mirror), each in its own date's period. Neither touches
   * AP or an expense — the advance was paid before either existed.
   * (supplierAdvanceInvoices.service; the same approval path, one writer.)
   */
  if (bill.documentType === "advance_invoice" || bill.documentType === "advance_credit_note") {
    // Phase 13A: the supplier's advance TAX invoice claims input VAT, so its
    // evidence is decided like any other claim (a credit note: not required).
    const { verdict, capture } = await vatEvidenceService.evaluate(bill, row.vendor);
    if (verdict.status !== "evidenced" && verdict.status !== "not_required") refuseUnevidenced(verdict);
    // Phase 13B-3: the advance credit note is an event of the ADVANCE INVOICE it
    // corrects — locked, then asked O-2 / D-6 before anything posts.
    const advance = bill.documentType === "advance_credit_note" && bill.creditNoteAgainstBillId != null
      ? await billsRepository.lockForUpdate(bill.creditNoteAgainstBillId)
      : null;
    if (advance) await inputVatLedgerService.assertNoteAdmissible(bill, advance);
    const entryId = bill.documentType === "advance_invoice"
      ? await supplierAdvanceInvoicesService.approveAdvanceInvoice(bill, from)
      : await supplierAdvanceInvoicesService.approveAdvanceCreditNote(bill, from);
    await inputVatLedgerService.recordPosting({
      bill, treatment: "claimed", vatToClaim: toNum(bill.vatAmount), entryId, original: advance, verdict,
      capture: capture ? { id: capture.id, sha256: capture.sha256 } : null,
      columns: { status: "received", reviewNote: null, ...vatEvidenceService.columns(verdict) },
      userId: actor.userId ?? null,
      expectedStatus: from,
    });
    return fullOut(bill.id);
  }

  // ── vendor ZATCA VAT number format ──
  const vendorVat = row.vendor?.taxNumber?.trim() ?? "";
  if (vendorVat && !VAT_NUMBER_RE.test(vendorVat)) {
    if (!force) {
      throw new BusinessRuleError(400, {
        error: `Vendor VAT number "${vendorVat}" is not in ZATCA format (15 digits, first and last digit '3'). Correct the vendor record or pass force:true to override.`,
        code: "INVALID_VAT_NUMBER",
        detail: { vendorId: row.vendor?.id, vendorVat },
      });
    }
    console.warn(
      `[FORCE-POST] bill ${bill.id} (${bill.billNumber}) posted with INVALID_VAT_NUMBER ` +
        `vatNumber=${vendorVat} — userId=${actor.userId ?? "unknown"} at ${new Date().toISOString()}`,
    );
    // 🔴 Phase 18 audit A5: recorded, as the totals override above.
    await auditService.record({
      action: "force_override", entityType: "bill", entityId: bill.id,
      after: { check: "INVALID_VAT_NUMBER", billNumber: bill.billNumber, vendorId: row.vendor?.id ?? null, vendorVatNumber: vendorVat },
    });
  }

  // ── GL: Dr Purchases/Input VAT / Cr Accounts Payable ──
  //
  // M13: the expense line is the ONE line here whose account the USER chooses.
  // `debitAccount` is free text they supply per bill, so unlike our own posting
  // literals it is legitimate to resolve it BY NAME — the name is their account's
  // name, not one of our hardcoded strings. If it names a real account in their
  // chart we honour it; otherwise the line still classifies correctly as an
  // expense via PURCHASES, keeping their text as the display label.
  //
  // Choosing a specific expense account per bill (a picker over the real chart
  // rather than free text) is a follow-up — it is a UX change, not a
  // classification one, and the classification is what M13 is fixing.
  // 🔴 RESOLVED BY ID, AND NEVER SILENTLY ELSEWHERE (2026-09-15). The old
  // arm took a NAME, matched it against the chart, and on a miss posted to
  // PURCHASES while STORING THE NAME THE USER CHOSE as the line's label — so
  // 11 of the 14 names the picker offered (the default included) posted to
  // Purchases under a label that said otherwise: posts AND hides, the class
  // that made the empty journal date critical. Now: an id resolves against
  // the tenant's own chart (RLS-scoped, so another org's id and a missing id
  // are the same refusal); a legacy name resolves case-insensitively; a supplied
  // value that resolves to NOTHING is refused with the next step named; and
  // the stored label is always the account's REAL name. With nothing supplied
  // the line posts to the PURCHASES system account under its real name — the
  // one default, stated in the contract, no longer wearing another label.
  // The request body wins when it names an account; otherwise the account
  // chosen at ENTRY (bills.expense_account_id) — which is what survives the
  // submit → approve path, where the Approvals queue sends no body.
  // 🔴 FA-B (2026-09-22): a bill may buy a FIXED ASSET. The debit line is then
  // the asset CATEGORY's cost account instead of an expense account, and the
  // asset is capitalised on THIS entry inside THIS transaction — one writer for
  // one effect (fixed-assets pack §3 A1, §21). Non-deductible input VAT (a
  // restricted motor vehicle, Art. 50) is CAPITALISED into the cost rather than
  // deducted, which is why the plan decides the VAT line rather than the bill.
  /**
   * 🔴 B7 (2026-09-22) — THE PURCHASE-SIDE NOTE POSTS THROUGH THIS PATH,
   * MIRRORED, rather than through a second posting path of its own. One writer
   * per effect: a supplier credit note moves exactly the accounts a bill moves,
   * in the opposite direction.
   *
   *   bill / debit note   Dr expense  Dr input VAT   Cr AP
   *   credit note         Cr expense  Cr input VAT   Dr AP
   *
   * The sign is `documentSign()` — the ONE definition the AR side, the VAT
   * return and the ageings already use — never a local rule, and a DEBIT note
   * is +1 because it is an additional charge, not a reversal.
   *
   * 🔴 Amounts stay POSITIVE in storage and the direction lives in the type:
   * a stored negative is the failure mode this codebase already documented
   * (a negative `vat_amount` computes a rate of 0 and files a note in the
   * zero-rated box).
   */
  const sign = documentSign(bill.documentType);
  const isNote = bill.documentType === "credit_note";

  /**
   * 🔴 A note against a CAPITALISED bill is refused rather than posted
   * approximately. Reversing part of an asset's cost changes a depreciation
   * schedule whose posted rows are FROZEN, and no path corrects an asset's cost
   * today (fixed-assets pack §21); posting would put the register and the GL out
   * of agreement in the exact place `/assets/report` exists to surface.
   * 🔴 13B-2 D-3 / D-7 (owner, 2026-12-07): the ORIGINAL bill decides — it is the
   * row that carries `capitalises_asset_id` — for a CREDIT and a DEBIT note
   * alike. This used to read the note's own field, null on every note, so the
   * refusal never fired. Checked here, before anything is posted, as well as at
   * create (`assertPurchaseNote`), so a draft written before the rule, or edited
   * since, is refused too. A note naming an asset itself stays refused.
   */
  const adjustsABill = (bill.documentType === "credit_note" || bill.documentType === "debit_note");
  const against = adjustsABill && bill.creditNoteAgainstBillId != null
    ? (await billsRepository.findById(bill.creditNoteAgainstBillId))[0] ?? null
    : null;
  if (against?.capitalisesAssetId != null) refuseNoteAgainstCapitalisedBill(against.billNumber);
  if (adjustsABill && bill.capitalisesAssetId != null) refuseNoteAgainstCapitalisedBill(null);
  /**
   * 🔴 AP-1 (owner, 2026-12-07): a note's expense line is its ORIGINAL's account — the one the bill's own entry debited
   * (`originalExpenseAccount`) — never the note's row, the body's `debitAccountId` / `debitAccount` or the PURCHASES
   * default, which are not consulted for it. The row records it in the posting update below, so a draft written before
   * this rule cannot keep another account. null (an opening payable's note): its existing resolution, unchanged.
   */
  const noteAccount = against ? await originalExpenseAccount(against) : null;

  const plan = bill.capitalisesAssetId != null
    ? await assetCapitalisationService.billCapitalisationPlan(bill.capitalisesAssetId, subtotal, vatAmount)
    : null;
  const debitLine = plan
    ? { accountId: plan.costAccountId, accountName: plan.costAccountName, description: `Asset ${plan.asset.assetNumber} — ${plan.asset.name}` }
    : noteAccount
      ? { ...noteAccount, description: `Bill ${bill.billNumber}` }
      : { ...(await resolveExpenseLine(debitAccountId ?? bill.expenseAccountId ?? undefined, debitAccount)), description: `Bill ${bill.billNumber}` };
  // 🔴 L4: VAT on the account this approval ACTUALLY resolves (the body may name another) needs a stated supply.
  if (!plan) {
    await assertOutOfScopeVatStated({
      documentType: bill.documentType, expenseAccountId: "accountId" in debitLine ? debitLine.accountId : null,
      capitalisesAssetId: null, vatAmount, commercialSupplyReason: bill.commercialSupplyReason,
    });
  }
  let debitAmount = plan ? plan.capitalised : subtotal;
  /**
   * 🔴 Z-AP1 — a FINAL bill that deducts the supplier's advance tax
   * invoice(s). Its lines are the FULL supply; the advance invoice already
   * CLAIMED its VAT, so this entry claims only the rest (VAT − Σ prepaid tax),
   * credits AP only with what is still owed (total − Σ prepaid), and releases
   * the net advance from the asset (Cr Supplier advances Σ prepaid taxable).
   * THE SAME INPUT VAT IS NEVER CLAIMED TWICE. Re-checked under every advance
   * payment's lock before anything posts.
   */
  const prepaid = isNote ? null : await supplierAdvanceInvoicesService.lockAndCheckFinalBill(bill);
  /**
   * 🔴 Art. 40(6): on a purchase note the CUSTOMER corrects its INPUT tax "in
   * the Tax Period in which the Credit Note or Debit Note is issued" — the
   * note's own `date`, which is the SUPPLIER'S issue date. The VAT return
   * filters on that date, so the correction lands in the right period by
   * construction; nothing re-dates into the original bill's period.
   */
  const vatToClaim = round2(vatAmount - (prepaid?.tax ?? 0));
  /**
   * 🔴 Phase 13A — the evidence verdict, AUTHORITATIVELY, on the entry as it
   * will post: the account actually resolved (the body may override the
   * bill's own), the advance VAT already claimed, the fixed-asset treatment,
   * and the document linked as evidence. Decided before anything posts.
   */
  const expenseAccountId = !plan && "accountId" in debitLine ? debitLine.accountId : null;
  const { verdict: evidence, capture: evidenceCapture } = await vatEvidenceService.evaluate(bill, row.vendor, {
    expenseAccountId,
    captureId: captureId ?? null,
    prepaidTax: prepaid?.tax ?? 0,
    capitalisesVat: plan?.capitaliseVat ?? false,
  });
  /**
   * 🔴 WHERE THE VAT GOES (accountant X1/X3/X5) — `inputVatTreatment`, the one
   * mapping. The document posts in every case; what the evidence decides is
   * the ACCOUNT:
   *
   *   claimed            Dr VAT_INPUT              (the return claims it, this date)
   *   awaiting_evidence  Dr VAT_AWAITING_EVIDENCE  (an asset; no return claim until
   *                                                 the evidence entry moves it)
   *   not_deductible     Dr the expense / asset    (Art. 50, 0 % recovery: cost)
   *
   * A supplier CREDIT note follows the original it corrects (X3), mirrored:
   * against held VAT it reduces the held amount — never VAT_INPUT, never the
   * return — so the later claim is the NET; against blocked VAT it reduces
   * the cost. The original's row is locked, so a note and the evidence entry
   * cannot interleave on the same held balance.
   */
  const original = isNote && bill.creditNoteAgainstBillId != null
    ? await billsRepository.lockForUpdate(bill.creditNoteAgainstBillId)
    : null;
  /**
   * 🔴 Owner 2026-12-07 (13B-2 D-1, Stage 1b A04-G01): the credit-note LIMIT, re-checked here — after the original's row
   * is locked (AP-3's pattern), before anything posts — against the notes already in the books, this one never counted.
   * Two drafts that each fit cannot both post; of two concurrent approvals, the second waits on this lock and then sees
   * the first. The amount before VAT here; the VAT is the ledger's (`assertNoteAdmissible`, below); the total after it.
   */
  if (original) await assertCreditNoteNetWithinBill(original, { id: bill.id, subtotal: toNum(bill.subtotal), vatAmount: toNum(bill.vatAmount), total: toNum(bill.total) });
  let treatment = inputVatTreatment(evidence, original ? { state: original.inputVatState } : null);
  /**
   * 🔴 PHASE 13B-3 — O-2 AND D-6, BEFORE ANYTHING POSTS. A supplier credit note
   * is an event of its ORIGINAL (B-1); the ledger decides whether it can be
   * recorded: never dated before the original, never more VAT than the
   * original charged less its other notes (CI-1, IR Art. 54(1) — this replaces
   * the held-only cap, which it contains), and only from the original's single
   * VAT position — every undecided case refused by name (CN-1…CN-8).
   *
   * 🔴 PHASE 13B S1 — AND THE LEDGER DECIDES THE TREATMENT. The note's input-VAT
   * effect is read from the bucket the ledger returns, never from the
   * original's cache column. For an OPENING payable that column says nothing
   * about the history (empty, or `claimed` by 0106's convention), so it is not
   * even consulted: a declared DEDUCTED history reduces input VAT in full; never
   * deducted, Art. 50 blocked or fully reversed reduces it by 0 (the note's VAT
   * reduces the cost). For an in-system original the ledger and the cache must
   * agree — a disagreement is refused, never resolved in favour of either.
   */
  let noteBucket: Awaited<ReturnType<typeof inputVatLedgerService.assertNoteAdmissible>> = null;
  if (original) {
    noteBucket = await inputVatLedgerService.assertNoteAdmissible(bill, original);
    if (original.isOpening) {
      treatment = noteBucket ? treatmentForBucket(noteBucket) : "not_deductible";
    } else {
      const expected = { claimed: "CLAIMED", awaiting_evidence: "HELD", not_deductible: "BLOCKED" }[treatment];
      if (noteBucket && noteBucket !== expected) {
        throw new BusinessRuleError(409, {
          code: "input_vat_ledger_divergence",
          error: `${original.billNumber}'s input VAT reads ${original.inputVatState ?? "unstated"} on the bill but ${noteBucket} in the VAT ledger. Nothing was posted; this needs investigating before the note can be recorded.`,
        });
      }
    }
  }
  // the total, after the ledger's VAT limit (so a refusal names the part that was exceeded), still under the lock
  if (original) await assertCreditNoteTotalWithinBill(original, { id: bill.id, subtotal: toNum(bill.subtotal), vatAmount: toNum(bill.vatAmount), total: toNum(bill.total) });
  /**
   * Art. 50 VAT that a supplier's advance tax invoice already CLAIMED (Z-AP1)
   * cannot be made non-deductible by moving the rest into cost: the claim is on
   * the advance invoice's own return. Refused, naming the next step, rather
   * than posted half-claimed.
   */
  if (!isNote && (prepaid?.tax ?? 0) > 0 && !plan && (await blockedAccount(expenseAccountId))) {
    throw new BusinessRuleError(422, {
      code: "blocked_vat_claimed_on_advance",
      error: "This bill is on an expense account whose input VAT is blocked (VAT IR Art. 50), but it deducts a supplier advance tax invoice that already claimed VAT. Correct the advance invoice with the supplier's credit note first, or choose the right expense account.",
      field: "debitAccountId",
    });
  }
  const vatAccount = treatment === "claimed"
    ? { systemCode: "VAT_INPUT" as const, accountName: "Input VAT Receivable" }
    : treatment === "awaiting_evidence"
      // The held VAT is the ORIGINAL's: a note reducing it names the original's supplier, so the holding account reconciles by vendor.
      ? (() => {
          const heldVendorId = original?.vendorId ?? bill.vendorId;
          return { systemCode: "VAT_AWAITING_EVIDENCE" as const, accountName: "Input VAT awaiting evidence", ...(heldVendorId != null ? { party: { type: "vendor" as const, vendorId: heldVendorId } } : {}) };
        })()
      : null;
  const vatLine = !vatAccount || (plan && plan.capitaliseVat) || vatToClaim <= 0
    ? []
    : [{
        ...vatAccount,
        description: `VAT on ${bill.billNumber}`,
        ...(sign > 0 ? { debitAmount: vatToClaim, creditAmount: 0 } : { debitAmount: 0, creditAmount: vatToClaim }),
      }];
  // X5: blocked VAT is part of the expense line's cost (the fixed-asset plan already capitalises its own).
  if (treatment === "not_deductible" && !plan && vatToClaim > 0) debitAmount = round2(debitAmount + vatToClaim);

  const apAmount = round2(effectiveTotal - (prepaid?.amount ?? 0));
  const advanceLine = prepaid && prepaid.taxable > 0
    ? [{ systemCode: "SUPPLIER_ADVANCES" as const, accountName: SUPPLIER_ON_ACCOUNT_ASSET_NAME.SUPPLIER_ADVANCES!, description: `Advance deducted on ${bill.billNumber}`, debitAmount: 0, creditAmount: prepaid.taxable, party: { type: "vendor" as const, vendorId: bill.vendorId! } }]
    : [];

  /** Put an amount on the side this document type calls for — the whole sign rule, in one place. */
  const side = (amount: number, naturalDebit: boolean) =>
    (naturalDebit ? sign > 0 : sign < 0)
      ? { debitAmount: amount, creditAmount: 0 }
      : { debitAmount: 0, creditAmount: amount };

  const entryNumber = isNote ? `BILLCN-${bill.billNumber}` : `BILL-${bill.billNumber}`;
  const je = await postOwnEntry(bill, () => postJournalEntry({ sourceType: "bill", sourceId: bill.id,
    entryNumber,
    date: bill.date,
    description: `${isNote ? "Supplier credit note" : "Vendor bill"} ${bill.billNumber}${row.vendor?.name ? ` – ${row.vendor.name}` : ""}${plan ? ` (capitalised: ${plan.asset.assetNumber})` : ""}`,
    reference: bill.billNumber ?? undefined,
    lines: [
      { ...debitLine, ...side(debitAmount, true) },
      ...vatLine,
      ...advanceLine,
      ...(apAmount > 0 ? [{ systemCode: "AP" as const, accountName: "Accounts Payable", description: `${isNote ? "Credit note" : "Bill"} ${bill.billNumber}`, ...side(apAmount, false), party: bill.vendorId != null ? { type: "vendor" as const, vendorId: bill.vendorId } : { type: "none" as const, reason: "bill with no vendor record" } }] : []),
    ],
  }));
  // Z-AP1: the advance now settles the bill — one folded allocation per advance payment, naming THIS entry.
  if (prepaid) await supplierAdvanceInvoicesService.finaliseFinalBill(bill.id, prepaid, je.id, actor.userId ?? null);

  // In the same transaction: the draft becomes an asset in service with its
  // stored schedule. If this throws, the bill does not post.
  if (plan) await assetCapitalisationService.capitaliseOnEntry(plan.asset.id, je.id, { kind: "bill", billId: bill.id, reference: bill.billNumber }, actor.userId ?? null);

  // 🔴 A1: bind the capture to the bill INSIDE this transaction, before the
  // status flips. A capture that cannot be attached (already used, discarded)
  // fails the whole approval rather than silently posting a bill whose evidence
  // is unaccounted for — the document is what supports the input-VAT deduction.
  // Phase 13A: the document linked to the DRAFT as its evidence is promoted
  // the same way — it becomes immutable evidence of the posted bill.
  const evidenceId = captureId ?? evidenceCapture?.id ?? null;
  if (evidenceId) await attachCaptureToBill(bill, evidenceId);

  // 🔴 PHASE 13B-3 — WHERE ITS VAT SITS, through the ONE writer: approved &
  // posted, any prior review note cleared, the verdict it posted on — and in
  // the SAME update the cache the trigger `bills_vat_evidence_gate` checks
  // against that verdict; then the events (recognition + one advance_deducted
  // per advance; a credit note's reduction on its original, which also lowers
  // the original's held amount — X3, its later claim is the net). At commit
  // `bills_input_vat_cache_consistency` refuses any disagreement.
  await inputVatLedgerService.recordPosting({
    bill, treatment, vatToClaim, entryId: je.id, original, noteBucket,
    prepayments: prepaid?.prepared.map((p) => ({ advanceBillId: p.advanceBillId, taxAmount: p.taxAmount })) ?? [],
    verdict: evidence,
    capture: evidenceCapture ? { id: evidenceCapture.id, sha256: evidenceCapture.sha256 } : null,
    columns: { status: "received", reviewNote: null, ...vatEvidenceService.columns(evidence), ...(noteAccount ? { expenseAccountId: noteAccount.accountId } : {}) },
    userId: actor.userId ?? null,
    expectedStatus: from,
  });

  /**
   * 🔴 PHASE 13C — AN EXPENSE IS PAID AS PART OF RECORDING IT. Its approval
   * pays what it owes through THE bill-payment path (`payBill` — the same
   * function the Pay button runs: the bill's row lock, `billPosition`'s
   * outstanding, the named bank, the period lock, the dated payment row and
   * its entry), from the bank and on the date the expense states. In this
   * transaction: if the payment cannot post (a closed month, an inactive
   * bank), the approval rolls back with it and nothing is left half-recorded.
   */
  if (bill.recordedAsExpense) {
    const owed = await billsRepository.outstandingOf(bill.id);
    if (owed >= 0.01) {
      await payBill(bill.id, { amount: owed, paidAt: bill.expensePaidAt ?? undefined, bankAccountId: bill.expensePaidFromBankAccountId }, actor.userId ?? null);
    }
  }
  return fullOut(bill.id);
}

/** Build the bill approval adapter for one request. */
export function billApprovable(opts: BillApproveOptions = {}): Approvable<BillRow, BillOut> {
  return {
    entityType: "bill",
    // 🔴 G08 residuals (PR A): every write below applies only from the state the engine checked.
    compareAndSet: true,

    async load(id) {
      const [row] = await billsRepository.findWithVendor(id);
      return row ?? null;
    },

    // 🔴 R-11a (DR-14): who made the record, for the self-approval flag; its number, for the flag's list.
    maker(row) {
      return row.bill.createdBy ?? null;
    },
    reference(row) {
      return row.bill.billNumber ?? null;
    },
    state(row): ApprovalState {
      if (row.bill.status === "draft") return "draft";
      if (row.bill.status === "submitted") return "submitted";
      return "approved";
    },

    snapshot,

    // 🔴 G08 residuals (PR A): the status write that posts the bill is
    // conditional on `from` (inside `recordPosting`), and keeps its place after
    // the entry: bills lock a supplier payment or an original bill BEFORE their
    // own row, so claiming the row first would reverse that order.
    onApprove(row, actor, from) {
      return postBillToGL(row, opts, actor, checkedState(from));
    },

    async onSubmit(row) {
      // draft → submitted: enters the approver's queue, clears any prior note.
      const [moved] = await billsRepository.updateIfStatus(row.bill.id, "draft", { status: "submitted", reviewNote: null });
      if (!moved) throw new TransitionNotApplied();
      return fullOut(row.bill.id);
    },

    async onSendBack(row, _actor, note) {
      // submitted → draft: returned for correction, note shown to the enterer.
      const [moved] = await billsRepository.updateIfStatus(row.bill.id, "submitted", {
        status: "draft",
        reviewNote: note?.trim() ? note.trim() : null,
      });
      if (!moved) throw new TransitionNotApplied();
      return fullOut(row.bill.id);
    },

    // 🔴 G08 residuals (PR A): a reject queued behind an approval deleted the
    // POSTED bill and left its entry. It now removes only from `from`.
    async hardDelete(row, from) {
      const [removed] = await billsRepository.removeIfStatus(row.bill.id, checkedState(from));
      if (!removed) throw new TransitionNotApplied();
    },
  };
}
