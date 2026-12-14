/**
 * Credit / debit note validation (M12.1b).
 *
 * Kept separate from `invoices.service.ts` because these are the rules that make
 * a note a *note* rather than an invoice, and they are the ones a reviewer will
 * want to read in one place. The note itself is an ordinary `invoices` row —
 * same table, same approval workflow, same ZATCA chain.
 */
import { BusinessRuleError, NotFoundError } from "../lib/errors";
import { isIntegerId } from "../lib/inputGuards";
import { invoicesRepository } from "../repositories/invoices.repository";
import { assertNotReversedOpening, isReversedOpening } from "./accounting/openingReversed";
import { INVOICE_IN_BOOKS_STATUSES, ADVANCE_CREDIT_NOTE_TYPE, isAdvanceInvoiceType, isRecoveryInvoiceType } from "@workspace/shared";
import { advanceInvoicesRepository } from "../repositories/advanceInvoices.repository";
import { migrationCorrectionService } from "./migrationCorrection.service";
import { migrationRepository } from "../repositories/migration.repository";
import { round2 } from "../lib/money";
import { CHARGE_SUBSTANCES } from "@workspace/shared";
import type { OriginalIssuedType } from "./einvoice/noteIssuedType";
import { badDebtReliefClause, hasBadDebtRelief, type BadDebtReliefFacts } from "./badDebtRelief";
import { correctionOf, rejectionOf } from "./invoiceCorrections.service";
import { einvoiceDocumentsRepository } from "../repositories/einvoiceDocuments.repository";

/**
 * AP-3: `advance_credit_note` is a note (ZATCA 381 with a billing reference
 * and a reason — BR-KSA-56, BR-KSA-17) whose ORIGINAL is an advance tax
 * invoice (386). It is its own type so no reader that sums `credit_note` as a
 * customer credit balance can mistake it (`@workspace/shared` documentTypes).
 */
export const NOTE_TYPES = ["credit_note", "debit_note", ADVANCE_CREDIT_NOTE_TYPE] as const;
export type NoteType = (typeof NOTE_TYPES)[number];

export function isNoteType(documentType: string | null | undefined): documentType is NoteType {
  return documentType === "credit_note" || documentType === "debit_note" || documentType === ADVANCE_CREDIT_NOTE_TYPE;
}

const LABEL: Record<NoteType, string> = {
  credit_note: "credit note",
  debit_note: "debit note",
  advance_credit_note: "credit note against an advance tax invoice",
};

/** States in which the ORIGINAL is a real, issued document a note can correct —
 *  the one definition in @workspace/shared (Issue 1). `overdue` was in this
 *  list once and is not a status any writer produces. */
const ISSUED_STATUSES: readonly string[] = INVOICE_IN_BOOKS_STATUSES;

const money = (v: unknown): number => Number(v ?? 0);
const fmt = (n: number): string => n.toFixed(2);

/** Decision 8 (`@workspace/shared` debitNoteCharge): what a debit note's extra charge IS — refused by name unless a price change. */
function assertChargeSubstance(substance: string | null | undefined): void {
  if (substance == null || substance === "") {
    throw new BusinessRuleError(400, {
      code: "debit_note_substance_required",
      error: "State what the extra charge IS: a change to the price of the original supply, a new supply, compensation for damage or loss, or a late-payment fee. There is no default.",
      field: "chargeSubstance",
    });
  }
  if (!(CHARGE_SUBSTANCES as readonly string[]).includes(substance)) {
    throw new BusinessRuleError(400, { code: "charge_substance_invalid", error: `chargeSubstance must be one of: ${CHARGE_SUBSTANCES.join(", ")}.`, field: "chargeSubstance" });
  }
  if (substance === "new_supply") {
    throw new BusinessRuleError(422, {
      code: "extra_charge_is_new_supply",
      error: "A distinct new supply is not a debit note: issue a new tax invoice for it.",
      field: "chargeSubstance",
    });
  }
  if (substance === "compensation") {
    throw new BusinessRuleError(422, {
      code: "extra_charge_is_compensation",
      error: "Compensation for damage or loss is not consideration for a supply, so it takes no VAT document (committee decision IR-2024-192725). Record it outside the VAT documents.",
      field: "chargeSubstance",
    });
  }
  if (substance === "late_payment_fee") {
    throw new BusinessRuleError(422, {
      code: "late_payment_fee_needs_substance",
      error: "A late-payment fee has no default treatment: classify it by what it is — a change to the price of the original supply, a new supply, or compensation.",
      field: "chargeSubstance",
    });
  }
}

const LABEL_AR: Record<NoteType, string> = {
  credit_note: "الإشعار الدائن",
  debit_note: "الإشعار المدين",
  advance_credit_note: "الإشعار الدائن عن فاتورة الدفعة المقدمة",
};

/**
 * 🔴 AR-1 (owner, 2026-12-07) — a note names the customer of the invoice it corrects. A note corrects ONE sale: its
 * amount settles that invoice and belongs on that customer's account, and its tax document names that buyer. An
 * original issued with no customer is corrected only by a note with none. Held again beneath every writer by the
 * database (migration 0179, `invoices_note_references_check`); this is the refusal in words. Runs wherever
 * `assertNoteIsValid` runs — create and both approval passes — and at a draft note's edit (`invoices.service`).
 */
export function assertNoteCustomerIsOriginals(
  documentType: NoteType,
  customerId: number | null | undefined,
  original: { invoiceNumber: string; customerId: number | null },
): void {
  if ((customerId ?? null) === (original.customerId ?? null)) return;
  const label = LABEL[documentType];
  const labelAr = LABEL_AR[documentType];
  const n = original.invoiceNumber;
  throw new BusinessRuleError(422, {
    code: "note_customer_not_original",
    field: "customerId",
    error: original.customerId == null
      ? `Invoice ${n} was issued without a named customer, so a ${label} against it names no customer either. Remove the customer. Nothing was changed.`
      : `A ${label} against invoice ${n} must name the customer that invoice was issued to: it corrects that sale, so its amount settles that invoice and belongs on that customer's account. Choose the invoice's customer. Nothing was changed.`,
    errorAr: original.customerId == null
      ? `صدرت الفاتورة ${n} دون تحديد عميل، لذا لا يُحدَّد عميل في ${labelAr} المقابل لها أيضًا. أزل العميل. لم يتغيّر شيء.`
      : `يجب أن يُصدَر ${labelAr} المقابل للفاتورة ${n} للعميل نفسه الذي صدرت له الفاتورة، لأنه يصحّح عملية البيع تلك: يُسوّى مبلغه على تلك الفاتورة ويُقيَّد في حساب ذلك العميل. اختر عميل الفاتورة. لم يتغيّر شيء.`,
  });
}

/**
 * 🔴 AR-5 (owner, 2026-12-07b) — no credit note against an invoice with recorded bad-debt relief or a write-off
 * (badDebtRelief.ts). Run by `assertNoteIsValid` (create, a draft's line edit, approval) AND again at the issue, on the
 * original read under the row lock the write-off itself takes (`invoices.approvable.ts`), so a write-off that commits
 * while the note is being approved is seen and the issue rolls back whole. A DEBIT note is not refused (AR-5b, an open
 * question). No treatment is assumed; the invoice and its relief stay as they are.
 */
export function assertNoCreditNoteAfterBadDebtRelief(documentType: NoteType, original: BadDebtReliefFacts & { invoiceNumber: string }): void {
  if (documentType === "debit_note" || !hasBadDebtRelief(original)) return;
  const c = badDebtReliefClause(original);
  throw new BusinessRuleError(409, {
    code: "note_original_bad_debt_relieved",
    field: "originalInvoiceId",
    error:
      `A ${LABEL[documentType]} cannot be issued against invoice ${original.invoiceNumber}: ${c.en}. A credit note would reduce the revenue and the output VAT ` +
      `of a debt whose VAT was already relieved, and the platform does not support this case yet, until its accounting treatment is confirmed. ` +
      `Nothing was changed: the invoice and its relief records stay as they are.`,
    errorAr:
      `لا يمكن إصدار ${LABEL_AR[documentType]} مقابل الفاتورة ${original.invoiceNumber}: ${c.ar}. فالإشعار الدائن يخفّض الإيراد وضريبة المخرجات ` +
      `لدَين سبق تخفيض ضريبته، ولا تدعم المنصة هذه الحالة بعد إلى أن تُحسم معالجتها المحاسبية. لم يتغيّر شيء: تبقى الفاتورة وسجلات تخفيض ضريبتها كما هي.`,
  });
}

/**
 * 🔴 A03-G01 (owner, 2026-12-10) — no credit or debit note against an invoice ZATCA rejected. ZATCA does not treat a
 * rejected invoice as a valid document; it is corrected by a NEW invoice with its own counter value and hash (E-Invoicing
 * Detailed Guideline v2, May 2023: the "Rejected" response, and the FAQ on a rejected standard invoice) — here the PR C
 * correction route (invoiceCorrections.service.ts). Once that invoice is issued this one leaves the books, so a note
 * against it would adjust a sale they no longer hold. "Rejected" is the RECORDED rejection, the pay path's one
 * definition (`assertNotRejected`). Run by `assertNoteIsValid` (create, a draft's edit, both approval passes) AND at the
 * issue on the original read under its row lock, the lock `recordRejection` takes (`invoices.approvable.ts`).
 *
 * With no rejection recorded, the original's e-invoice is checked next (`assertOriginalEinvoiceResolved`, owner
 * 2026-12-10): ZATCA's own response may already be a rejection, or its result may be in needs review.
 */
export async function assertNoteOriginalNotRejected(documentType: NoteType, original: { id: number; invoiceNumber: string }): Promise<void> {
  if (!(await rejectionOf(original.id))) {
    await assertOriginalEinvoiceResolved(documentType, original);
    return;
  }
  const correction = await correctionOf(original.id);
  const n = original.invoiceNumber;
  throw new BusinessRuleError(409, {
    code: "note_original_rejected",
    field: "originalInvoiceId",
    error:
      `A ${LABEL[documentType]} cannot be issued against invoice ${n}: ZATCA rejected it. A rejected invoice is not considered a valid document; it is corrected ` +
      `only by a new invoice that replaces it, never by a note, and once that invoice is issued this one leaves the books, so a note against it ` +
      `would adjust a sale the books no longer hold. ` +
      (correction
        ? `Its correcting invoice is ${correction.invoiceNumber}; a note, if one is still needed, is issued against that invoice once it is issued. `
        : `Create its correcting invoice from invoice ${n}; a note, if one is still needed, is issued against that invoice once it is issued. `) +
      `Nothing was changed.`,
    errorAr:
      `لا يمكن إصدار ${LABEL_AR[documentType]} مقابل الفاتورة ${n}: فقد رفضتها هيئة الزكاة والضريبة والجمارك. والفاتورة المرفوضة لا تُعتبر مستندًا صحيحًا، فلا تُصحَّح إلا ` +
      `بفاتورة جديدة تحلّ محلها، لا بإشعار؛ وعند إصدار تلك الفاتورة تخرج هذه من الدفاتر، فيعدّل الإشعار المقابل لها بيعًا لم يعد في الدفاتر. ` +
      (correction
        ? `وفاتورة التصحيح الخاصة بها هي ${correction.invoiceNumber}؛ وإن بقيت حاجة إلى إشعار فيُصدَر مقابل تلك الفاتورة بعد إصدارها. `
        : `أنشئ فاتورة التصحيح من الفاتورة ${n}؛ وإن بقيت حاجة إلى إشعار فيُصدَر مقابل تلك الفاتورة بعد إصدارها. `) +
      `لم يتغيّر شيء.`,
  });
}

/** The persisted states of an e-invoice document whose ZATCA result is not resolved: its terminal rejection, and needs review. */
const UNRESOLVED_EINVOICE = new Set(["rejected", "needs_review"]);

/**
 * ZATCA's own word that it did not accept a document, read from what the document STORES — never a displayed or derived
 * status: the terminal `rejected`, or the response the outbox worker kept — an HTTP 400 (E-Invoicing Detailed Guideline
 * v2, May 2023, Arabic p.54: 400 = «فشل (مرفوض)»; English p.53) or a clearance / reporting status of NOT_CLEARED /
 * NOT_REPORTED.
 */
function zatcaResponseIsRejection(doc: { status: string; zatcaStatus: string | null; lastError: unknown }): boolean {
  if (doc.status === "rejected") return true;
  if (doc.zatcaStatus === "NOT_CLEARED" || doc.zatcaStatus === "NOT_REPORTED") return true;
  const stored: unknown[] = Array.isArray(doc.lastError) ? doc.lastError : [];
  return stored.some((e) => {
    if (e == null || typeof e !== "object") return false;
    const r = e as { httpStatus?: unknown; body?: { clearanceStatus?: unknown; reportingStatus?: unknown } | null };
    return r.httpStatus === 400 || r.body?.clearanceStatus === "NOT_CLEARED" || r.body?.reportingStatus === "NOT_REPORTED";
  });
}

/**
 * 🔴 A03-G01, follow-up (owner decision 2026-12-10) — a note is ALSO refused while ZATCA's own response on its original
 * says it was not accepted (rejected), before anyone records the rejection — SAUDI REGULATORY: a rejected document is not
 * a valid one (Detailed Guideline v2, Arabic: p.56 «مرفوض»; p.54 the 400 response), and a rejected invoice is corrected by
 * a new invoice only (FAQ 24, p.64) — and while the original's ZATCA result is in needs review (INTERNAL CONTROL). The
 * refusal tells the user to resolve the e-invoice first. The document is read FOR SHARE (`zatcaResultOfInvoice`): at
 * approval under the original's row lock, #450's lock, so a response being written is waited for and seen.
 */
async function assertOriginalEinvoiceResolved(documentType: NoteType, original: { id: number; invoiceNumber: string }): Promise<void> {
  const doc = await einvoiceDocumentsRepository.zatcaResultOfInvoice(original.id);
  if (!doc || !UNRESOLVED_EINVOICE.has(doc.status)) return;
  const n = original.invoiceNumber;
  if (zatcaResponseIsRejection(doc)) {
    throw new BusinessRuleError(409, {
      code: "note_original_zatca_rejected",
      field: "originalInvoiceId",
      error:
        `A ${LABEL[documentType]} cannot be issued against invoice ${n}: ZATCA's response to its e-invoice says it was not accepted (rejected), so it is not considered a valid document. ` +
        `Resolve the e-invoice first: a rejected invoice is corrected by a new invoice, never by a note — record the rejection on invoice ${n}, then create its correcting invoice; ` +
        `a note, if one is still needed, is issued against that invoice once it is issued. Nothing was changed.`,
      errorAr:
        `لا يمكن إصدار ${LABEL_AR[documentType]} مقابل الفاتورة ${n}: فردّ هيئة الزكاة والضريبة والجمارك على فاتورتها الإلكترونية يفيد بأنها لم تُقبل (مرفوضة)، فلا تُعتبر مستندًا صحيحًا. ` +
        `عالج الفاتورة الإلكترونية أولًا: فالفاتورة المرفوضة لا تُصحَّح إلا بفاتورة جديدة، لا بإشعار؛ سجّل رفضها من الفاتورة ${n} ثم أنشئ فاتورة التصحيح، ` +
        `وإن بقيت حاجة إلى إشعار فيُصدَر مقابل تلك الفاتورة بعد إصدارها. لم يتغيّر شيء.`,
    });
  }
  throw new BusinessRuleError(409, {
    code: "note_original_zatca_needs_review",
    field: "originalInvoiceId",
    error:
      `A ${LABEL[documentType]} cannot be issued against invoice ${n} yet: its e-invoice is in needs review — its submission to ZATCA did not end in an acceptance, ` +
      `and its result must be checked before anything is issued against it. Resolve the e-invoice first: check ZATCA's result for invoice ${n}; ` +
      `if ZATCA rejected it, record the rejection and correct it with a new invoice. Nothing was changed.`,
    errorAr:
      `لا يمكن إصدار ${LABEL_AR[documentType]} مقابل الفاتورة ${n} الآن: ففاتورتها الإلكترونية بانتظار المراجعة؛ إذ لم ينتهِ إرسالها إلى هيئة الزكاة والضريبة والجمارك بالقبول، ` +
      `ويجب التحقق من نتيجتها قبل إصدار أي شيء مقابلها. عالج الفاتورة الإلكترونية أولًا: تحقّق من نتيجة الفاتورة ${n} لدى الهيئة؛ ` +
      `فإن كانت الهيئة قد رفضتها فسجّل الرفض وصحّحها بفاتورة جديدة. لم يتغيّر شيء.`,
  });
}

/**
 * 🔴 AR-4 (owner decisions 2026-12-08b) — for a company ONBOARDED to ZATCA, a note is of the type its original was
 * issued as (einvoice/noteIssuedType.ts), so that type must be on record, and a standard note must state its buyer's
 * VAT number. Refused here, in words, at approval and before the ICV, so nothing is issued: D2 — an opening original
 * issued before e-invoicing states no type (open question AR-4-Q1); and, for an opening original (which has no buyer
 * capture, so the note states the customer as recorded now), a standard original whose customer has no VAT number
 * recorded. A company without a credential builds no ZATCA document and is not refused.
 */
export function assertNoteTypeForZatca(
  documentType: NoteType,
  originalNumber: string,
  type: OriginalIssuedType,
  buyer: { name?: string | null; taxNumber?: string | null } | null,
): void {
  const label = LABEL[documentType];
  const labelAr = LABEL_AR[documentType];
  const n = originalNumber;
  if (type.subtype == null) {
    throw new BusinessRuleError(422, {
      code: "note_original_type_unknown",
      reason: type.record,
      error: type.record === "pre_einvoicing"
        ? `This ${label} cannot be issued: invoice ${n} is an opening item migrated from the previous system, which issued it before e-invoicing, and no record states whether it was a standard or a simplified tax invoice. A note sent to ZATCA must be of the same type as the invoice it corrects. Nothing was issued.`
        : `This ${label} cannot be issued: no record states whether invoice ${n} was issued as a standard or a simplified tax invoice (it has no e-invoice document and no buyer details saved at its issue). A note sent to ZATCA must be of the same type as the invoice it corrects. Nothing was issued.`,
      errorAr: type.record === "pre_einvoicing"
        ? `لا يمكن إصدار ${labelAr}: الفاتورة ${n} بند افتتاحي نُقل من النظام السابق الذي أصدرها قبل الفوترة الإلكترونية، ولا يوجد سجل يبيّن هل كانت فاتورة ضريبية أم فاتورة ضريبية مبسطة. يجب أن يكون الإشعار المرسل إلى هيئة الزكاة والضريبة والجمارك من نوع الفاتورة التي يصححها. لم يُصدر شيء.`
        : `لا يمكن إصدار ${labelAr}: لا يوجد سجل يبيّن هل صدرت الفاتورة ${n} فاتورةً ضريبية أم فاتورة ضريبية مبسطة (ليس لها مستند فوترة إلكترونية ولا بيانات مشترٍ محفوظة عند إصدارها). يجب أن يكون الإشعار المرسل إلى هيئة الزكاة والضريبة والجمارك من نوع الفاتورة التي يصححها. لم يُصدر شيء.`,
    });
  }
  if (type.subtype === "standard" && !buyer?.taxNumber?.trim()) {
    const who = buyer?.name ?? "";
    throw new BusinessRuleError(422, {
      code: "note_standard_buyer_vat_missing",
      field: "customerId",
      error: `This ${label} cannot be issued: invoice ${n} was a standard tax invoice, so the note must state the buyer's VAT number, and the customer ${who} has none recorded. Add the customer's VAT number, then approve again. Nothing was issued.`,
      errorAr: `لا يمكن إصدار ${labelAr}: كانت الفاتورة ${n} فاتورة ضريبية، فيجب أن يذكر الإشعار الرقم الضريبي للمشتري، ولا يوجد رقم ضريبي مسجّل للعميل ${who}. أضف الرقم الضريبي للعميل ثم أعد الاعتماد. لم يُصدر شيء.`,
    });
  }
}

function assertChargeEventDate(eventDate: string | null | undefined, original: { date: string; invoiceNumber: string }, noteDate: string | null | undefined): void {
  if (!eventDate) {
    throw new BusinessRuleError(400, { code: "charge_event_date_required", error: "Enter the date the price changed: the Art. 54(6) deadline runs from it.", field: "chargeEventDate" });
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(eventDate)) {
    throw new BusinessRuleError(400, { code: "invalid_date", error: "chargeEventDate must be YYYY-MM-DD.", field: "chargeEventDate" });
  }
  if (eventDate < original.date) {
    throw new BusinessRuleError(422, {
      code: "charge_event_date_before_original",
      error: `The price of invoice ${original.invoiceNumber} cannot have changed on ${eventDate}, before the invoice itself (${original.date}).`,
      field: "chargeEventDate",
    });
  }
  if (noteDate && eventDate > noteDate) {
    throw new BusinessRuleError(422, {
      code: "charge_event_date_after_note",
      error: `The price change (${eventDate}) cannot come after the debit note recording it (${noteDate}).`,
      field: "chargeEventDate",
    });
  }
}

/**
 * Validate a note against its original.
 *
 * Runs at CREATE (so the enterer is told immediately) and again at APPROVAL —
 * the second pass matters because the state can change in between: a concurrent
 * note may consume the remaining credit while this one sits in the queue.
 */
export async function assertNoteIsValid(input: {
  documentType: NoteType;
  originalInvoiceId: number | null | undefined;
  /** AR-1 — the customer the NOTE names (required: every caller states it, so none can forget the check). */
  customerId: number | null | undefined;
  noteReason: string | null | undefined;
  total: number;
  /** AR-2 — the note's lines (the prepared request lines at create/edit, the stored lines at approval). Required. */
  lines: ReadonlyArray<NoteLineFacts>;
  /** Set when re-checking an existing note, so it does not count against itself. */
  excludeNoteId?: number;
  /** Decision 8 — a DEBIT note's substance, the day the price changed, and the note's own date. */
  chargeSubstance?: string | null;
  chargeEventDate?: string | null;
  noteDate?: string | null;
}): Promise<void> {
  const label = LABEL[input.documentType];

  if (!input.originalInvoiceId) {
    throw new BusinessRuleError(400, {
      code: "note_original_required",
      error: `A ${label} must reference the invoice it corrects.`,
    });
  }

  // BR-KSA-17 requires the reason (KSA-10) on every note. Enforced here so it is
  // a 400 at entry rather than a ZATCA rejection at submission.
  if (!input.noteReason?.trim()) {
    throw new BusinessRuleError(400, {
      code: "note_reason_required",
      error:
        `A ${label} must state why it is being issued (ZATCA rule BR-KSA-17). ` +
        `For example: "Goods returned" or "Price correction".`,
    });
  }

  const [original] = await invoicesRepository.findById(input.originalInvoiceId);
  if (!original) {
    throw new NotFoundError(`The invoice this ${label} refers to does not exist.`);
  }

  // A note against a draft is meaningless: the original is not in the books, has
  // no hash and no ICV, so there is nothing to correct. Edit the draft instead.
  if (!ISSUED_STATUSES.includes(original.status)) {
    throw new BusinessRuleError(409, {
      code: "note_original_not_issued",
      error:
        `Invoice ${original.invoiceNumber} has not been issued yet (status: ${original.status}), ` +
        `so it cannot be corrected by a ${label}. Edit the draft instead.`,
    });
  }

  assertNotReversedOpening(original, `Invoice ${original.invoiceNumber}`, `corrected by a ${label}`);

  // 2026-09-22 (accountant answer 3; Batch 1C pack §17): a credit note against
  // an invoice the PREVIOUS solution issued is issued HERE, electronically,
  // through Fatoora — never a manual route — naming the original's own
  // number (BT-25, Art. 54(4)). It is gated on the original's e-invoicing
  // identity being STATED (cleared / reported with the UUID, or
  // pre_einvoicing); an unstated identity refuses by name, so nothing is
  // minted against a document nobody has described. A reversed original
  // (Policy C history) is refused earlier, at the write boundary every
  // opening-row act shares (openingReversed.ts → opening_item_reversed).
  if (original.isOpening) {
    const eligibility = await migrationCorrectionService.noteEligibility(original);
    if (!eligibility.eligible) {
      throw new BusinessRuleError(409, { code: eligibility.code, error: eligibility.error, field: "originalInvoiceId" });
    }
  }

  if (isNoteType(original.documentType)) {
    throw new BusinessRuleError(409, {
      code: "note_original_is_note",
      error: `A ${label} must reference an invoice, not another note.`,
    });
  }

  // ── Phase 18 G3 (owner decision 3, 2026-10-27): a RECOVERY is never corrected by an ordinary note ──
  // An Art. 40(9) recovery invoice carries no receivable (the debt was written off) and folds the receipt
  // into its own issue entry, so an ordinary note would credit or charge a sale that is not there. Its
  // correction adjusts the allocation, the receivable and the VAT together — a controlled workflow that
  // is a design item, never automated. The G59 refusal (unapplying its receipt) stands beside this one.
  if (isRecoveryInvoiceType(original.documentType)) {
    throw new BusinessRuleError(409, {
      code: "note_original_is_recovery_invoice",
      error:
        `${original.invoiceNumber} is a tax invoice for a recovered bad debt (VAT Art. 40(9)). It is never corrected with an ordinary ${label}: ` +
        `a recovery's correction adjusts its receipt, the receivable and the VAT together, and that controlled correction is not available yet. ` +
        `Record the facts and take advice; nothing was created.`,
      field: "originalInvoiceId",
    });
  }

  // ── 🔴 AR-5 (owner, 2026-12-07b): no credit note after bad-debt relief or a write-off ──
  assertNoCreditNoteAfterBadDebtRelief(input.documentType, original);

  // ── 🔴 A03-G01 (owner, 2026-12-10): no note against an invoice ZATCA rejected — its correcting invoice replaces it ──
  await assertNoteOriginalNotRejected(input.documentType, original);

  // ── AP-3: the two doors are kept apart by TYPE ─────────────────────────
  // An ordinary credit/debit note against an ADVANCE TAX INVOICE is refused:
  // its entry would post Dr Sales / Dr VAT / Cr AR against a document that
  // carried neither (and its excess would become a Model C credit balance
  // over cash that is still the receipt's deposit). The controlled path is
  // `advance_credit_note` (advanceInvoicesService.creditAdvance), whose entry
  // is E5 — Dr VAT Payable / Cr Customer deposits — and which unlocks the
  // Batch 1B deposit refund for exactly the credited part.
  if (input.documentType !== ADVANCE_CREDIT_NOTE_TYPE && isAdvanceInvoiceType(original.documentType)) {
    throw new BusinessRuleError(409, {
      code: "note_original_is_advance_invoice",
      error:
        `${original.invoiceNumber} is an advance tax invoice. It is cancelled with a credit note against the advance (POST /invoices/${original.id}/advance-credit-notes), ` +
        `which returns the advance's VAT to the deposit and lets the receipt be refunded — not with an ordinary ${label}.`,
      field: "originalInvoiceId",
    });
  }

  assertNoteCustomerIsOriginals(input.documentType, input.customerId, original);

  if (input.documentType === ADVANCE_CREDIT_NOTE_TYPE) {
    if (!isAdvanceInvoiceType(original.documentType)) {
      throw new BusinessRuleError(409, {
        code: "advance_credit_note_original_not_advance",
        error: `${original.invoiceNumber} is not an advance tax invoice; a ${label} can only reference an advance tax invoice (type 386). Use an ordinary credit note.`,
        field: "originalInvoiceId",
      });
    }
    // The cap is the 386's OPEN part — issued total − adjusted by issued final
    // invoices − already credited. An adjusted part was settled by a final
    // invoice and is corrected by a note on THAT invoice, never here.
    const bal = (await advanceInvoicesRepository.openBalances([original.id], input.excludeNoteId)).get(original.id) ?? { adjusted: 0, credited: 0, open: money(original.total) };
    if (input.total > bal.open + 0.005) {
      throw new BusinessRuleError(409, {
        code: "advance_credit_note_exceeds_open",
        error:
          `This credit note is ${fmt(input.total)} but only ${fmt(bal.open)} of advance tax invoice ${original.invoiceNumber} is still open ` +
          `(issued ${fmt(money(original.total))}, applied on final invoices ${fmt(bal.adjusted)}, already credited ${fmt(bal.credited)}). ` +
          `An applied part is corrected by a credit note on the final invoice that applied it.`,
        openAmount: fmt(bal.open),
        adjustedAmount: fmt(bal.adjusted),
        creditedAmount: fmt(bal.credited),
        field: "total",
      });
    }
    return;
  }

  // ── Decision 8: what a debit note's extra charge IS, and when the price changed ──
  // After every refusal about the ORIGINAL, so those keep their order and meaning.
  if (input.documentType === "debit_note") {
    assertChargeSubstance(input.chargeSubstance);
    assertChargeEventDate(input.chargeEventDate, original, input.noteDate);
  }

  // ── AR-2: every line's VAT treatment is one the original has (re-read at approval, so a draft written before the
  // rule is refused before anything is issued) ──
  await assertNoteLinesOnOriginal(original, input.lines, input.documentType);

  // ── Over-crediting guard ────────────────────────────────────────────────
  // Only credit notes are capped: they give value back, so crediting more than
  // was invoiced is a real tax exposure. A DEBIT note adds charges and has no
  // equivalent ceiling.
  if (input.documentType === "credit_note") {
    const existing = await invoicesRepository.notesAgainst(original.id, "credit_note");
    const alreadyCredited = existing
      .filter((n) => n.id !== input.excludeNoteId)
      .reduce((sum, n) => sum + money(n.total), 0);

    const originalTotal = money(original.total);
    const remaining = originalTotal - alreadyCredited;

    if (input.total > remaining + 0.005) {
      throw new BusinessRuleError(409, {
        code: "note_over_credit",
        error:
          `This credit note is ${fmt(input.total)} but only ${fmt(remaining)} remains creditable ` +
          `against invoice ${original.invoiceNumber} (invoice total ${fmt(originalTotal)}, ` +
          `already credited ${fmt(alreadyCredited)}).`,
        errorAr:
          `قيمة هذا الإشعار الدائن ${fmt(input.total)} لكن المتبقي القابل للإشعار على الفاتورة ${original.invoiceNumber} هو ${fmt(remaining)} فقط ` +
          `(إجمالي الفاتورة ${fmt(originalTotal)}، والمُشعَر به سابقًا ${fmt(alreadyCredited)}).`,
        originalTotal: fmt(originalTotal),
        alreadyCredited: fmt(alreadyCredited),
        remaining: fmt(remaining),
      });
    }
    // ── AR-2 (owner D2): and within each VAT category — the total above can hold while one category is over ──
    await assertCreditWithinEachCategory(original, input.lines, input.excludeNoteId);
  }
}

// ── AR-2 (owner, 2026-12-07; decisions D1–D3, 2026-12-08): a note's VAT treatment is the ORIGINAL's ────────────────
// VAT Implementing Regulations Art. 40(3): the adjustment is to the output tax OF THAT SUPPLY, recomputed on the changed
// consideration; Art. 54(1) (the Arabic): a credit note corrects the tax CHARGED in the invoice. So a note line takes
// the category, rate and exemption reason of the invoice it corrects — never the request's. Capping a credit note PER
// CATEGORY (its amount before VAT as well as its VAT) is the owner's decision D2, not a text of the Regulations; the
// words of that refusal therefore cite no article. Evidence and sources: the AR-2 PR record.

export type VatCategory = "S" | "Z" | "E" | "O";

/** One VAT treatment of the ORIGINAL — what a note line may take. `rate` null: a migration record that stated none. */
export interface NoteTreatment {
  category: VatCategory;
  rate: number | null;
  reasonCode: string | null;
  reasonText: string | null;
}

/** A note line as the checks read it: the prepared request line at create/edit, the stored line at approval. */
export interface NoteLineFacts {
  taxCategoryCode?: string | null;
  vatRate?: unknown;
  taxExemptionReasonCode?: string | null;
  vatAmount?: unknown;
  total?: unknown;
}

export const CATEGORY_WORDS: Record<VatCategory, { en: string; ar: string }> = {
  S: { en: "standard-rated", ar: "خاضع للنسبة الأساسية" },
  Z: { en: "zero-rated", ar: "خاضع لنسبة الصفر" },
  E: { en: "exempt", ar: "معفى من الضريبة" },
  O: { en: "out of scope", ar: "خارج النطاق" },
};

type Invoice = NonNullable<Awaited<ReturnType<typeof invoicesRepository.findById>>[number]>;

const textOf = (v: unknown): string | null => (v == null || String(v).trim() === "" ? null : String(v).trim());
const rateOf = (v: unknown): number | null => (v == null || v === "" || !Number.isFinite(Number(v)) ? null : round2(Number(v)));
const fmtRate = (r: number): string => (Number.isInteger(r) ? String(r) : r.toFixed(2));

/** The category a line is FILED under — the VAT return's own reading (reports.service): no recorded category files as S when the line carries VAT, else Z. */
export function filedCategory(code: string | null | undefined, vat: number): VatCategory {
  const c = textOf(code)?.toUpperCase();
  return c === "S" || c === "Z" || c === "E" || c === "O" ? c : vat > 0 ? "S" : "Z";
}

function describe(t: { category: VatCategory | null; rate: number | null; reasonCode: string | null }, lang: "en" | "ar"): string {
  return [t.category ? CATEGORY_WORDS[t.category][lang] : null, t.rate != null ? `${fmtRate(t.rate)}%` : null, t.reasonCode ? `(${t.reasonCode})` : null]
    .filter(Boolean)
    .join(" ");
}

/**
 * The original's treatments. An invoice with lines: their distinct (category as filed, rate, reason). An OPENING
 * invoice (no lines): the VAT the migration RECORDED (owner D3) — or null when it recorded no category, and the note
 * then states its own under today's rule (open question AR-2-Q1).
 */
async function originalTreatments(original: Invoice): Promise<NoteTreatment[] | null> {
  const items = await invoicesRepository.itemsByInvoice(original.id);
  if (items.length > 0) {
    const out = new Map<string, NoteTreatment>();
    for (const it of items) {
      const t: NoteTreatment = {
        category: filedCategory(it.taxCategoryCode, money(it.vatAmount)),
        rate: round2(money(it.vatRate)),
        reasonCode: textOf(it.taxExemptionReasonCode),
        reasonText: textOf(it.taxExemptionReasonText),
      };
      const key = `${t.category}|${t.rate}|${t.reasonCode ?? ""}`;
      if (!out.has(key)) out.set(key, t);
    }
    return [...out.values()];
  }
  if (!original.isOpening || original.migrationOpenItemId == null) return null;
  const hist = await migrationRepository.openItemHistoricalVat(original.migrationOpenItemId);
  const rate = hist?.rate != null && Number.isFinite(hist.rate) ? round2(hist.rate) : null;
  const recorded = textOf(hist?.category)?.toUpperCase() ?? null;
  const category = (recorded ?? (rate != null && rate > 0 ? "S" : null)) as VatCategory | null;
  if (!category) return null;
  return [{ category, rate: rate ?? (category === "S" ? null : 0), reasonCode: null, reasonText: null }];
}

/** The one treatment a line takes: refused when none fits (a treatment the original does not have) or several do (D1). */
function matchTreatment(
  original: Invoice,
  treatments: readonly NoteTreatment[],
  line: { taxCategoryCode?: unknown; vatRate?: unknown; taxExemptionReasonCode?: unknown },
  index: number,
  documentType: NoteType,
): NoteTreatment {
  const cat = (textOf(line.taxCategoryCode)?.toUpperCase() ?? null) as VatCategory | null;
  const rate = rateOf(line.vatRate);
  const reason = textOf(line.taxExemptionReasonCode);
  const fits = treatments.filter(
    (t) =>
      (cat == null || t.category === cat) &&
      (rate == null || t.rate == null || t.rate === rate) &&
      (reason == null || t.reasonCode == null || t.reasonCode === reason) &&
      // a record that stated a category but no rate: a standard-rated line has a positive rate, any other none
      (t.rate != null || rate == null || (t.category === "S") === rate > 0),
  );
  if (fits.length === 1) return fits[0]!;
  const n = original.invoiceNumber;
  const lineNo = index + 1;
  if (fits.length === 0) {
    const asked = { category: cat, rate, reasonCode: reason };
    const source = original.isOpening ? ", as the migration recorded it" : "";
    const sourceAr = original.isOpening ? "، كما سجّلها ترحيل البيانات" : "";
    throw new BusinessRuleError(422, {
      code: "note_line_treatment_not_on_original",
      field: "items",
      line: lineNo,
      error:
        `Line ${lineNo} (${describe(asked, "en") || "no VAT treatment stated"}) is not a VAT treatment of invoice ${n}. A ${LABEL[documentType]} takes the VAT treatment ` +
        `of the invoice it corrects — here${source}: ${treatments.map((t) => describe(t, "en")).join("; ")}. Use one of these. Nothing was changed.`,
      errorAr:
        `البند ${lineNo} («${describe(asked, "ar") || "دون معاملة ضريبية"}») ليس من المعاملات الضريبية للفاتورة ${n}. يأخذ ${LABEL_AR[documentType]} المعاملة الضريبية ` +
        `للفاتورة التي يصحّحها، وهي هنا${sourceAr}: ${treatments.map((t) => describe(t, "ar")).join("؛ ")}. استخدم إحداها. لم يتغيّر شيء.`,
      treatments: treatments.map((t) => ({ category: t.category, rate: t.rate, reasonCode: t.reasonCode })),
    });
  }
  throw new BusinessRuleError(422, {
    code: "note_line_treatment_ambiguous",
    field: "items",
    line: lineNo,
    error:
      `Line ${lineNo}: invoice ${n} has lines in more than one VAT treatment this line could correct (${fits.map((t) => describe(t, "en")).join("; ")}), ` +
      `and the line's rate does not tell them apart. The Credit & debit notes page cannot name the category yet, so this note cannot be issued ` +
      `from the page for now. Nothing was changed.`,
    errorAr:
      `البند ${lineNo}: تتضمن الفاتورة ${n} بنودًا بأكثر من معاملة ضريبية يمكن أن يصحّحها هذا البند (${fits.map((t) => describe(t, "ar")).join("؛ ")})، ` +
      `ولا تميّز نسبة الضريبة في البند بينها. ولا تتيح صفحة الإشعارات بعدُ تحديد الفئة التي يصحّحها البند، لذا لا يمكن إصدار هذا الإشعار من الصفحة ` +
      `حاليًا. لم يتغيّر شيء.`,
    treatments: fits.map((t) => ({ category: t.category, rate: t.rate, reasonCode: t.reasonCode })),
    // Owner M2 (2026-12-10): the API field that names the category is structured, never in the sentence.
    detail: { field: "taxCategoryCode" },
  });
}

/**
 * 🔴 AR-2 — set each REQUEST line's category, rate and exemption reason from the invoice the note corrects, BEFORE its
 * VAT is computed from the rate (create, and a draft note's line edit). Refuses a line naming a treatment the invoice
 * does not have, and one the invoice's treatments leave ambiguous (D1). Returns the lines as they are when the note's
 * original cannot be corrected by an ordinary note at all — `assertNoteIsValid` then refuses that by name — or records
 * no VAT treatment (an opening invoice with nothing recorded: today's rule, AR-2-Q1).
 */
export async function resolveNoteLineTreatments<T extends Record<string, unknown>>(documentType: unknown, originalInvoiceId: unknown, items: readonly T[]): Promise<T[]> {
  if (documentType !== "credit_note" && documentType !== "debit_note") return [...items];
  const id = Number(originalInvoiceId);
  if (!isIntegerId(id)) return [...items];
  const [original] = await invoicesRepository.findById(id);
  if (
    !original ||
    !ISSUED_STATUSES.includes(original.status) ||
    isNoteType(original.documentType) ||
    isRecoveryInvoiceType(original.documentType) ||
    isAdvanceInvoiceType(original.documentType) ||
    // an opening invoice a note cannot correct yet (reversed, or its e-invoicing identity unstated): its own refusal comes first
    (original.isOpening && (isReversedOpening(original) || !(await migrationCorrectionService.noteEligibility(original)).eligible))
  ) {
    return [...items];
  }
  const treatments = await originalTreatments(original);
  if (!treatments) return [...items];
  return items.map((it, i) => {
    const t = matchTreatment(original, treatments, it, i, documentType);
    return {
      ...it,
      taxCategoryCode: t.category,
      vatRate: t.rate ?? it.vatRate,
      taxExemptionReasonCode: t.reasonCode ?? textOf(it.taxExemptionReasonCode),
      taxExemptionReasonText: t.reasonCode ? t.reasonText : (it.taxExemptionReasonText ?? null),
    } as T;
  });
}

/** AR-2 — every line of the note (as it will be issued) carries a treatment of the original. */
async function assertNoteLinesOnOriginal(original: Invoice, lines: ReadonlyArray<NoteLineFacts>, documentType: NoteType): Promise<void> {
  const treatments = await originalTreatments(original);
  if (!treatments) return;
  lines.forEach((l, i) => matchTreatment(original, treatments, l, i, documentType));
}

function byCategory(lines: ReadonlyArray<NoteLineFacts>): Map<VatCategory, { net: number; vat: number }> {
  const out = new Map<VatCategory, { net: number; vat: number }>();
  for (const l of lines) {
    const vat = money(l.vatAmount);
    const net = round2(money(l.total) - vat);
    const c = filedCategory(l.taxCategoryCode ?? null, vat);
    const cur = out.get(c) ?? { net: 0, vat: 0 };
    out.set(c, { net: round2(cur.net + net), vat: round2(cur.vat + vat) });
  }
  return out;
}

/**
 * 🔴 AR-2 (owner D2, 2026-12-08) — a credit note takes back, in each VAT category, no more than the invoice charged in
 * it less the credit notes already ISSUED against it (the same set the total cap counts; re-read at approval under the
 * issuance lock). An opening invoice records no composition, so only its total cap applies (AR-2-Q1).
 */
async function assertCreditWithinEachCategory(original: Invoice, lines: ReadonlyArray<NoteLineFacts>, excludeNoteId: number | undefined): Promise<void> {
  const originalItems = await invoicesRepository.itemsByInvoice(original.id);
  if (originalItems.length === 0) return;
  const charged = byCategory(originalItems);
  const earlier = (await invoicesRepository.notesAgainst(original.id, "credit_note")).filter((n) => n.id !== excludeNoteId);
  const credited = byCategory((await Promise.all(earlier.map((n) => invoicesRepository.itemsByInvoice(n.id)))).flat());
  for (const [c, note] of byCategory(lines)) {
    const ch = charged.get(c) ?? { net: 0, vat: 0 };
    const cr = credited.get(c) ?? { net: 0, vat: 0 };
    const left = { net: Math.max(0, round2(ch.net - cr.net)), vat: Math.max(0, round2(ch.vat - cr.vat)) };
    if (note.net > left.net + 0.005 || note.vat > left.vat + 0.005) {
      const w = CATEGORY_WORDS[c];
      throw new BusinessRuleError(409, {
        code: "note_over_credit_category",
        field: "items",
        category: c,
        error:
          `This credit note reduces ${fmt(note.net)} before VAT and ${fmt(note.vat)} VAT in the ${w.en} category, but invoice ${original.invoiceNumber} charged ` +
          `${fmt(ch.net)} before VAT and ${fmt(ch.vat)} VAT in it, of which ${fmt(left.net)} and ${fmt(left.vat)} VAT are left to credit. A credit note cannot ` +
          `reduce more than the invoice charged in the same category. Nothing was changed.`,
        errorAr:
          `يخفّض هذا الإشعار الدائن ${fmt(note.net)} قبل الضريبة وضريبةً قدرها ${fmt(note.vat)} في فئة «${w.ar}»، بينما حمّلت الفاتورة ${original.invoiceNumber} ` +
          `في هذه الفئة ${fmt(ch.net)} قبل الضريبة وضريبةً قدرها ${fmt(ch.vat)}، والمتبقي منها للإشعارات الدائنة ${fmt(left.net)} قبل الضريبة وضريبةً ` +
          `قدرها ${fmt(left.vat)}. ولا يخفّض الإشعار الدائن أكثر مما حمّلته الفاتورة في الفئة نفسها. لم يتغيّر شيء.`,
        chargedNet: fmt(ch.net),
        chargedVat: fmt(ch.vat),
        leftNet: fmt(left.net),
        leftVat: fmt(left.vat),
      });
    }
  }
}
