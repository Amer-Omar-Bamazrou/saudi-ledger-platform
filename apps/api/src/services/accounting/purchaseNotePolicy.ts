/**
 * WHAT A PURCHASE-SIDE NOTE MAY BE (Phase 11 Part 2 — B7, 2026-09-22).
 * Record: docs/product/phase-11-deep-accounting-ap-decision-pack.md §13.
 *
 * 🔴 THIS RUNS AT THE BILL WRITE BOUNDARY, not in a "supplier credit notes"
 * service beside it. A note is a `bills` row; every writer of that table —
 * `POST /bills`, a future import, whatever the next path turns out to be —
 * passes through `billsService.create`, so the rule lives where the row is
 * written rather than in one caller that happens to remember it. Per-path
 * enforcement is per-path review, and a new path starts at zero.
 *
 * 🔴 WE RECEIVE THIS DOCUMENT; WE DO NOT ISSUE IT. The VAT Implementing
 * Regulations put the obligation to issue a credit or debit note on "the
 * Taxable Person who has made the supply" — on a purchase our tenant is the
 * CUSTOMER. No ICV is consumed, no QR is minted, no position is taken in the
 * ZATCA hash chain, nothing is queued to the outbox. That is the whole
 * difference from `invoices.document_type`, which looks identical and is not.
 *
 * 🔴 THE PERIOD IS THE SUPPLIER'S. IR Art. 40(6) has the CUSTOMER correct its
 * Input Tax "in the Tax Period in which the Credit Note or Debit Note is
 * issued", so a note carries its OWN date — the supplier's issue date — and
 * the VAT return reads that. It is deliberately NOT defaulted from the
 * original bill: doing so would file the correction in the period of the
 * supply, which is the one thing the article settles.
 */
import { eq, sql } from "drizzle-orm";
import { db, billsTable } from "@workspace/db";
import { BusinessRuleError } from "../../lib/errors.js";
import { round2 } from "../../lib/money.js";
import { isIntegerId } from "../../lib/inputGuards";

export const PURCHASE_DOCUMENT_TYPES = ["bill", "credit_note", "debit_note"] as const;

const refuse = (code: string, error: string, field?: string, status = 422): never => {
  throw new BusinessRuleError(status, { code, error, ...(field ? { field } : {}) });
};

/**
 * 🔴 13B-2 D-3 / D-7 (owner, 2026-12-07): a supplier CREDIT or DEBIT note against a bill that CAPITALISED a fixed asset is
 * REFUSED — by the ORIGINAL bill's `capitalises_asset_id`, which is where the asset is recorded (a note never carries it:
 * the old check read the note's own field, which is null on every note, so the note posted to an EXPENSE account and the
 * asset's cost never moved). Until the accounting treatment is confirmed (the cost, its depreciation, the VAT and the
 * supplier's balance — a question for the accountant, Stage 1c), such a note is refused rather than posted wrongly.
 * The words name no step the product does not have: there is no asset cost adjustment today, and they never suggest
 * scrapping or writing off the asset (that would not record the supplier's note). Wording approved by the owner, 2026-12-07.
 * ONE refusal, read at create (`assertPurchaseNote`) and again at approval (`bills.approvable`).
 */
export function refuseNoteAgainstCapitalisedBill(originalBillNumber: string | null): never {
  // null: the note itself names an asset (no capitalising original to name)
  const opening = originalBillNumber
    ? { en: `Bill ${originalBillNumber} records the purchase of a fixed asset. A supplier's credit or debit note against it cannot be recorded yet`,
        ar: `فاتورة المورد ${originalBillNumber} تخص شراء أصل ثابت. لا يمكن بعدُ تسجيل إشعار دائن أو مدين من المورد مقابلها` }
    : { en: "This note names a fixed asset. A supplier's credit or debit note cannot adjust a fixed asset yet",
        ar: "هذا الإشعار يشير إلى أصل ثابت. لا يمكن بعدُ أن يعدّل إشعار دائن أو مدين من المورد أصلاً ثابتاً" };
  throw new BusinessRuleError(422, {
    code: "note_against_capitalised_bill",
    field: "creditNoteAgainstBillId",
    error:
      `${opening.en}: the change would have to go into the asset's cost and its depreciation, and that is not supported. ` +
      "Nothing was posted, and the bill and the asset are unchanged. Keep the supplier's note on file.",
    errorAr:
      `${opening.ar}، لأن التعديل يجب أن ينعكس على تكلفة الأصل واستهلاكه، وهذا غير مدعوم حالياً. ` +
      "لم يُرحَّل شيء، وبقيت الفاتورة والأصل دون تغيير. احتفظ بإشعار المورد في ملفاتك.",
  });
}

/** How much of one bill has already been credited, by part, by notes that are IN the books (a note never counts itself). */
export async function creditedPartsAgainst(billId: number, excludeNoteId?: number): Promise<{ net: number; vat: number; total: number }> {
  const [row] = await db.execute<{ net: string; vat: string; total: string }>(sql`
    SELECT coalesce(sum(b.subtotal), 0)::text net, coalesce(sum(b.vat_amount), 0)::text vat, coalesce(sum(b.total), 0)::text total
      FROM bills b
     WHERE b.credit_note_against_bill_id = ${billId}
       AND b.document_type = 'credit_note'
       AND b.status NOT IN ('draft', 'submitted')
       ${excludeNoteId ? sql`AND b.id <> ${excludeNoteId}` : sql``}`).then((r) => r.rows);
  return { net: round2(Number(row?.net ?? 0)), vat: round2(Number(row?.vat ?? 0)), total: round2(Number(row?.total ?? 0)) };
}

type BillRow = typeof billsTable.$inferSelect;
type NoteAmounts = { id?: number; subtotal: number; vatAmount: number; total: number };

/**
 * 🔴 AP-1 (owner, 2026-12-07) — A SUPPLIER NOTE POSTS TO THE ACCOUNT ITS ORIGINAL BILL POSTED TO: the expense account the
 * bill's OWN entry (`BILL-<n>`) debited. A note corrects that bill, so it moves the accounts the bill moved, in its own
 * direction; it used to post wherever the note itself or the approval body said, and from the web that was always
 * PURCHASES (a credit note against a Rent bill credited Purchases).
 *
 * Read from the ENTRY, not from `bills.expense_account_id`: an approval body may name another account than the stored
 * one, and nothing writes the resolved account back, so the entry is the record of where the bill's cost went. A bill
 * posts exactly ONE line on an `expense` account (its items carry no account; `resolveExpenseLine` accepts only an expense
 * account; an Art. 50-blocked bill's VAT is added to that same line); its other lines are AP and VAT or advance assets.
 *
 * null for an OPENING payable (Batch 1C): it was posted by the migration's opening journal, which debits no expense
 * account of this company, so the original settles nothing and its notes keep their existing behaviour — an open
 * question for the accountant, not assumed here. An in-system bill whose entry does not show exactly one expense
 * account is REFUSED a note rather than guessed onto Purchases. A capitalising bill never gets here (refused first).
 */
export async function originalExpenseAccount(original: BillRow): Promise<{ accountId: number; accountName: string } | null> {
  if (original.isOpening) return null;
  const { rows } = await db.execute<{ account_id: number; name: string }>(sql`
    SELECT DISTINCT l.account_id, c.name
      FROM journal_entries e
      JOIN journal_entry_lines l ON l.journal_entry_id = e.id
      JOIN categories c ON c.id = l.account_id
     WHERE e.source_type = 'bill' AND e.source_id = ${original.id} AND e.reversal_of IS NULL
       AND e.entry_number = ${`BILL-${original.billNumber}`}
       AND c.type = 'expense'`);
  if (rows.length !== 1) {
    throw new BusinessRuleError(409, {
      code: "note_original_account_unknown",
      field: "creditNoteAgainstBillId",
      error:
        `The expense account bill ${original.billNumber} posted to cannot be read from its entry, so a supplier's note against it ` +
        "cannot be recorded on the same account. Nothing was changed.",
      errorAr:
        `تعذّرت قراءة حساب المصروف الذي رُحِّلت إليه فاتورة المورد ${original.billNumber} من قيدها، لذا لا يمكن تسجيل إشعار من المورد ` +
        "مقابلها على الحساب نفسه. لم يتغيّر شيء.",
    });
  }
  return { accountId: Number(rows[0]!.account_id), accountName: rows[0]!.name };
}

/**
 * AP-1 at the WRITE boundary: the account a credit or debit note CARRIES on its row — its original's — so every reader
 * of the row (the Approvals queue, the VAT default, L4, the evidence verdict) agrees with the entry it will post. Like
 * its supplier, it is inherited rather than chosen; a value sent for a note is not consulted. null for a bill, for an
 * opening payable's note, and for an original `assertPurchaseNote` refuses by name (unknown, not a bill, not approved,
 * capitalised) — those are left to it, so its words are the ones a caller sees.
 */
export async function noteExpenseAccount(documentType: unknown, againstBillId: unknown): Promise<{ accountId: number; accountName: string } | null> {
  const type = String(documentType ?? "bill");
  if (type !== "credit_note" && type !== "debit_note") return null;
  const id = Number(againstBillId);
  if (!isIntegerId(id)) return null;
  const [original] = await db.select().from(billsTable).where(eq(billsTable.id, id)).limit(1);
  if (!original || original.documentType !== "bill" || ["draft", "submitted"].includes(original.status) || original.capitalisesAssetId != null) {
    return null;
  }
  return originalExpenseAccount(original);
}

/**
 * 🔴 THE CREDIT-NOTE LIMIT, BY PART (owner, 2026-12-07; 13B-2 D-1, Stage 1b A04-G01). A supplier credit note may not
 * credit more than the bill CHARGED, less what the notes already in the books have credited — the note itself never
 * counted. It is checked when the note is CREATED, when a draft is EDITED, and again immediately before APPROVAL,
 * under the original bill's row lock (`bills.approvable`), so two drafts that each fit cannot together exceed the bill,
 * and of two concurrent approvals only the one that fits commits. (It used to be checked at create only, counting
 * approved notes only, so two drafts both posted.)
 *
 * Three parts, checked in this order so the refusal says WHICH part was exceeded:
 *   1. the amount BEFORE VAT — the original's own stored amount before VAT (`subtotal`), less the approved notes'.
 *      An OPENING payable stores what was still owed at cut-over as both `subtotal` and `total`, with VAT 0 on the row
 *      (its historical VAT lives in the input-VAT ledger, declared): for it this part is the total, and the VAT part
 *      below is the ledger's declared-history cap. (Total less the declared VAT would mix two bases: the declared VAT
 *      is the original invoice's, the row's total only what was still owed.)
 *   2. the VAT — the input-VAT ledger's own limit (`input_vat_note_refusal`, CI-1), passed in by the caller because the
 *      ledger owns it (at approval the ledger asks it itself, under the same lock);
 *   3. the total — the original rule, kept as the backstop.
 */
export async function assertCreditNoteNetWithinBill(original: BillRow, note: NoteAmounts): Promise<void> {
  const credited = await creditedPartsAgainst(original.id, note.id);
  const netCharged = round2(Number(original.subtotal));
  const netLeft = Math.max(0, round2(netCharged - credited.net));
  if (note.subtotal > netLeft + 0.005) {
    throw new BusinessRuleError(409, {
      code: "credit_exceeds_bill",
      field: "subtotal",
      error:
        `Bill ${original.billNumber} was charged ${netCharged.toFixed(2)} before VAT, and ${netLeft.toFixed(2)} of it is left to ` +
        `credit; this note credits ${note.subtotal.toFixed(2)} before VAT, which is more than what is left. ` +
        `Reduce the note to ${netLeft.toFixed(2)} or less. Nothing was changed.`,
      errorAr:
        `مبلغ فاتورة المورد ${original.billNumber} قبل الضريبة ${netCharged.toFixed(2)}، والمتبقي منه للإشعارات الدائنة ${netLeft.toFixed(2)}؛ ` +
        `أما هذا الإشعار فمبلغه قبل الضريبة ${note.subtotal.toFixed(2)}، وهو أكثر من المتبقي. ` +
        `خفّض مبلغ الإشعار إلى ${netLeft.toFixed(2)} أو أقل. لم يتغيّر شيء.`,
    });
  }
}

/** Part 3, the backstop: the total, as the rule always read it (approved notes only; the note never counts itself). */
export async function assertCreditNoteTotalWithinBill(original: BillRow, note: NoteAmounts): Promise<void> {
  const credited = await creditedPartsAgainst(original.id, note.id);
  const totalLeft = Math.max(0, round2(Number(original.total) - credited.total));
  if (note.total > totalLeft + 0.005) {
    throw new BusinessRuleError(409, {
      code: "credit_exceeds_bill",
      field: "total",
      error:
        `Bill ${original.billNumber} was charged ${Number(original.total).toFixed(2)} in total (with VAT), and ${totalLeft.toFixed(2)} of it is left to ` +
        `credit; this note's total is ${note.total.toFixed(2)}, which is more than what is left. ` +
        `Reduce the note's total to ${totalLeft.toFixed(2)} or less. Nothing was changed.`,
      errorAr:
        `إجمالي فاتورة المورد ${original.billNumber} شاملاً الضريبة ${Number(original.total).toFixed(2)}، والمتبقي منه للإشعارات الدائنة ${totalLeft.toFixed(2)}؛ ` +
        `أما إجمالي هذا الإشعار فهو ${note.total.toFixed(2)}، وهو أكثر من المتبقي. ` +
        `خفّض إجمالي الإشعار إلى ${totalLeft.toFixed(2)} أو أقل. لم يتغيّر شيء.`,
    });
  }
}

/** The three parts in order (create and edit). `checkVat` is the ledger's VAT limit, given by the caller; none at create. */
export async function assertCreditNoteWithinBill(original: BillRow, note: NoteAmounts, checkVat?: () => Promise<void>): Promise<void> {
  await assertCreditNoteNetWithinBill(original, note);
  if (checkVat) await checkVat();
  await assertCreditNoteTotalWithinBill(original, note);
}

/**
 * Check a purchase note against the bill it adjusts, and return the original so
 * the caller can inherit its supplier. A plain bill passes through untouched.
 */
export async function assertPurchaseNote(
  documentType: unknown,
  againstBillId: unknown,
  amounts: { subtotal: number; vatAmount: number; total: number },
  opts: { excludeNoteId?: number } = {},
): Promise<{ vendorId: number | null } | null> {
  const type = String(documentType ?? "bill");
  if (!(PURCHASE_DOCUMENT_TYPES as readonly string[]).includes(type)) {
    refuse("document_type_unknown", "A purchase document is a bill, a credit note or a debit note.", "documentType");
  }
  if (type === "bill") {
    // 🔴 Both halves of the XOR, refused in words here as well as by the CHECK
    // constraint: a bill naming a document it adjusts is a note somebody forgot
    // to type, and the error should say so rather than read as a database fault.
    if (againstBillId != null && againstBillId !== "") {
      refuse("against_bill_on_a_bill", "An ordinary bill adjusts nothing. Set the document type to a credit or debit note, or remove the bill it points at.", "creditNoteAgainstBillId");
    }
    return null;
  }

  const againstId = Number(againstBillId);
  if (!isIntegerId(againstId)) {
    refuse("against_bill_required", "A purchase note adjusts a bill. Name the bill it corrects.", "creditNoteAgainstBillId");
  }
  const [original] = await db.select().from(billsTable).where(eq(billsTable.id, againstId)).limit(1);
  if (!original) refuse("bill_unknown", `Bill ${againstId} does not exist in this company.`, "creditNoteAgainstBillId");
  if (original!.documentType !== "bill") {
    refuse("against_not_a_bill", "A note adjusts a BILL, not another note.", "creditNoteAgainstBillId", 409);
  }
  if (["draft", "submitted"].includes(original!.status)) {
    refuse("bill_not_approved", `Bill ${original!.billNumber} is ${original!.status} and carries no payable to adjust yet.`, "creditNoteAgainstBillId", 409);
  }
  // 13B-2 D-3 / D-7: refused here, before a draft is written, by the ORIGINAL's field (and again at approval)
  if (original!.capitalisesAssetId != null) refuseNoteAgainstCapitalisedBill(original!.billNumber);

  /**
   * 🔴 The ceiling for a CREDIT note is what the bill was CHARGED, less what
   * other notes have already credited — not what it still owes. A bill already
   * PAID can be credited in full: the supplier owes the money back, and the
   * note's balance then sits as a debit in AP until it is applied elsewhere or
   * refunded. What a note may not do is credit more than was ever charged.
   *
   * A DEBIT note has no such ceiling: it is an ADDITIONAL charge, not a
   * reversal, and a supplier may charge more than the original at any time.
   */
  // The limit by part (before VAT, then the total). The VAT part is the ledger's, asked at edit and at approval.
  if (type === "credit_note") await assertCreditNoteWithinBill(original!, { id: opts.excludeNoteId, ...amounts });
  return { vendorId: original!.vendorId };
}
