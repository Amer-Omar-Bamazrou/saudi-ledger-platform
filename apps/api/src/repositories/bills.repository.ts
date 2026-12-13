/** Bills repository — tenant-scoped via RLS. */
import { db, billsTable, billItemsTable, vendorsTable, billPaymentsTable, bankAccountsTable } from "@workspace/db";
import { and, desc, eq, gte, inArray, lte, sql } from "drizzle-orm";
import { billNotReversed } from "./openingReversal";
import { billIsPayableSql, billOutstandingSql, billOverdueSql } from "./billPosition";
import { capturedDocumentsRepository } from "./capturedDocuments.repository";
import { searchMatches } from "./search";

/** 19C B1 — the Expenses list's filter (rows, page.total and totals read the same conditions). */
export interface ExpenseListConditions {
  /** `unposted` (draft/submitted) · `posted` · undefined = all. */
  status?: string;
  q?: string;
  vendorId?: number;
  expenseAccountId?: number;
  /** A FILTER on the stored state. Not named `inputVatState`: that key is how a write to the cache column reads (the
   *  one-writer sweep, `phase13b3-vat-event-writer.test.ts`). */
  inputVatStateIs?: "claimed" | "awaiting_evidence" | "not_deductible";
  dateFrom?: string;
  dateTo?: string;
}

/**
 * 🔴 PHASE 11 PART 2 — what a bill still owes comes from `billPosition`, the
 * one definition: a credit note owes nothing, and money applied through the AP
 * subledger counts as well as `paid_amount`. Every figure below reads it; none
 * restates `total − paid_amount`.
 */
const OUTSTANDING = billOutstandingSql("bills");
/** Z-AP1: Σ the supplier advance deductions on a final bill (its prepayment rows). */
const PREPAID = sql<string>`coalesce((SELECT sum(bp.amount) FROM bill_prepayments bp WHERE bp.bill_id = ${billsTable}."id"), 0)::text`; // qualified: a bare "id" would bind to bp.id

type BillRow = typeof billsTable.$inferSelect;

/**
 * 🔴 PR B (bill half) — the columns a DRAFT EDIT may write. The one list: the
 * PATCH allowlist (`billsService.update`) picks exactly these, and an approval
 * posts only while the bill still carries, in each of them, the value it loaded
 * (`unchangedSince`). A column added here is guarded on both sides at once. A
 * PATCH writes no bill line, so the header is the whole of what it can change
 * under an approval.
 */
export const BILL_DRAFT_EDITABLE = [
  "billNumber", "vendorReference", "date", "dueDate", "vendorId", "currency",
  "notes", "reviewNote", "subtotal", "vatAmount", "total", "expenseAccountId", "capitalisesAssetId",
  "supplierDocumentKind", "recordedAsExpense", "expensePaidFromBankAccountId", "expensePaidAt",
  // L4: the commercial supply stated for VAT on an out-of-scope account — an approval posts only while it is unchanged.
  "commercialSupplyReason",
] as const satisfies readonly (keyof BillRow)[];

/**
 * The row still carries `loaded`'s value in every draft-editable column —
 * `IS NOT DISTINCT FROM`, so a NULL compares equal to a NULL. Every one of these
 * columns is text, integer, numeric or boolean, so the comparison is exact.
 */
const unchangedSince = (loaded: BillRow) =>
  and(...BILL_DRAFT_EDITABLE.map((k) => sql`${billsTable[k]} IS NOT DISTINCT FROM ${loaded[k]}`));

export interface BillListFilter {
  status?: string;
  vendorId?: number;
  /** Derived, not stored — see `OVERDUE`. `status` is ignored when this is set. */
  overdue?: boolean;
  /** 19C B1: an inclusive range on the bill date, real `YYYY-MM-DD` days (the controller refuses anything else). */
  dateFrom?: string;
  dateTo?: string;
  limit?: number;
  offset?: number;
}

/** The default page. Stated once so the API, the UI and the tests agree. */
export const DEFAULT_PAGE = 50;

/**
 * 🔴 OVERDUE IS DERIVED FROM DATES — the bills half of the same rule.
 *
 * `bills.status` carried an `'overdue'` value nothing wrote. The Bills page
 * counted it with `bills.filter(b => b.status === "overdue").length`, which was
 * wrong twice over: the value never appears, AND the count was taken over the
 * fetched PAGE rather than the filtered set. It rendered 0 either way, so
 * neither defect was visible.
 *
 * Same rule as invoices, including the `COALESCE(due_date, date)` fallback, so
 * AP aging and this figure answer the same question.
 */
// 19C B1: the rule now lives in `billPosition.ts` (`billOverdueSql`), read here and by every supplier's position.
const OVERDUE = billOverdueSql("bills");

/** One predicate for the rows AND the totals — so they cannot describe different sets. */
function billListConditions(filter: BillListFilter) {
  // Policy C: a reversed opening bill is excluded from the live list and its totals (openingReversal.ts).
  const conditions: unknown[] = [billNotReversed()];
  if (filter.overdue) conditions.push(OVERDUE);
  else if (filter.status) conditions.push(eq(billsTable.status, filter.status));
  if (filter.vendorId) conditions.push(eq(billsTable.vendorId, filter.vendorId));
  // 19C B1: the bill's own date column (`YYYY-MM-DD` text, so the comparison is a date comparison); no join needed
  if (filter.dateFrom) conditions.push(gte(billsTable.date, filter.dateFrom));
  if (filter.dateTo) conditions.push(lte(billsTable.date, filter.dateTo));
  return and(...(conditions as Parameters<typeof and>));
}

export const billsRepository = {
  /** A PAGE. See the note on `invoicesRepository.list` for why offset, not cursor. */
  list(filter: BillListFilter) {
    return db
      .select({ bill: billsTable, vendor: vendorsTable, outstanding: sql<string>`${OUTSTANDING}`, prepaid: PREPAID })
      .from(billsTable)
      .leftJoin(vendorsTable, eq(billsTable.vendorId, vendorsTable.id))
      .where(billListConditions(filter))
      .orderBy(desc(billsTable.date), desc(billsTable.id))
      .limit(filter.limit ?? DEFAULT_PAGE)
      .offset(filter.offset ?? 0);
  },

  /** Totals in SQL over the WHOLE filtered set — never over the page. */
  async listMeta(filter: BillListFilter) {
    const [row] = await db
      .select({
        total: sql<number>`count(*)::int`,
        // A credit note owes nothing and is never "paid" — see billPosition.
        outstanding: sql<number>`COALESCE(SUM(
          CASE WHEN ${billsTable.status} NOT IN ('draft','submitted','rejected')
               THEN greatest(${OUTSTANDING}, 0) ELSE 0 END), 0)::float8`,
        paid: sql<number>`COALESCE(SUM(
          CASE WHEN ${billsTable.status} = 'paid' AND ${billIsPayableSql("bills")} THEN ${billsTable.total} ELSE 0 END), 0)::float8`,
        // In SQL over the whole filtered set — the page-local `.filter().length`
        // it replaces was a count of one page wearing a total's label.
        overdue: sql<number>`COUNT(*) FILTER (WHERE ${OVERDUE})::int`,
      })
      .from(billsTable)
      .where(billListConditions(filter));
    return {
      total: Number(row?.total ?? 0),
      outstanding: Number(row?.outstanding ?? 0),
      paid: Number(row?.paid ?? 0),
      overdue: Number(row?.overdue ?? 0),
    };
  },

  findWithVendor(id: number) {
    return db
      .select({ bill: billsTable, vendor: vendorsTable, outstanding: sql<string>`${OUTSTANDING}`, prepaid: PREPAID })
      .from(billsTable)
      .leftJoin(vendorsTable, eq(billsTable.vendorId, vendorsTable.id))
      .where(eq(billsTable.id, id))
      .limit(1);
  },

  findById(id: number) {
    return db.select().from(billsTable).where(eq(billsTable.id, id)).limit(1);
  },

  /**
   * What one document still owes — `billPosition`'s definition, read in SQL.
   *
   * 🔴 `lock: true` takes the bill row FOR UPDATE inside the request's
   * transaction. Every path that applies money to a bill — the legacy pay
   * path and the AP subledger — reads this under the lock, so two concurrent
   * writers serialise on the bill and the second reads the balance the first
   * left, instead of both reading the same balance and over-settling it.
   */
  async outstandingOf(id: number, opts: { lock?: boolean } = {}): Promise<number> {
    const { rows } = await db.execute<{ v: string }>(sql`
      SELECT ${billOutstandingSql("b")}::text AS v FROM bills b WHERE b.id = ${id}
      ${opts.lock ? sql`FOR UPDATE OF b` : sql``}`);
    return Math.round(Number(rows[0]?.v ?? 0) * 100) / 100;
  },

  /**
   * Open bills a bank debit could pay (M16.3 reconciliation). "Open" mirrors
   * AP aging: approved (bills have no hash — `status` past the draft/submitted
   * queue IS the approval marker), not fully paid, outstanding >= 0.01.
   */
  openForSettlement() {
    return db
      .select({ bill: billsTable, vendor: vendorsTable, outstanding: sql<string>`${OUTSTANDING}`, prepaid: PREPAID })
      .from(billsTable)
      .leftJoin(vendorsTable, eq(billsTable.vendorId, vendorsTable.id))
      .where(
        and(
          sql`${billsTable.status} NOT IN ('draft','submitted','paid')`,
          billNotReversed(), // Policy C: a reversed opening bill is never offered for settlement
          // A credit note is not something a bank debit pays; a bill already
          // settled through the AP subledger is not open.
          billIsPayableSql("bills"),
          sql`${OUTSTANDING} >= 0.01`,
        ),
      )
      .orderBy(desc(billsTable.date), desc(billsTable.id));
  },

  itemsByBill(id: number) {
    return db.select().from(billItemsTable).where(eq(billItemsTable.billId, id));
  },

  insert(values: typeof billsTable.$inferInsert) {
    return db.insert(billsTable).values(values).returning();
  },

  insertItems(values: (typeof billItemsTable.$inferInsert)[]) {
    return db.insert(billItemsTable).values(values);
  },

  update(id: number, values: Partial<typeof billsTable.$inferInsert>) {
    return db.update(billsTable).set(values).where(eq(billsTable.id, id)).returning();
  },

  /**
   * 🔴 G08 residuals (PR A) — applied only while the bill is still in `status`
   * (compare-and-set). Returns no row when another request moved, posted or
   * removed it first.
   */
  updateIfStatus(id: number, status: string, values: Partial<typeof billsTable.$inferInsert>) {
    return db.update(billsTable).set(values).where(and(eq(billsTable.id, id), eq(billsTable.status, status))).returning();
  },

  /**
   * 🔴 PR B (bill half) — THE APPROVAL'S posting write: applied only while the
   * bill is still in `status` (PR A) AND carries the editable values the
   * approval loaded (`loaded`, required). The entry is computed from `loaded`;
   * a PATCH that committed after the load used to leave a posted bill whose
   * stored total disagreed with its own entry (reproduced on main). Returns no
   * row when anything moved the bill first.
   */
  updateIfStatusAsLoaded(id: number, status: string, loaded: BillRow, values: Partial<typeof billsTable.$inferInsert>) {
    return db.update(billsTable).set(values).where(and(eq(billsTable.id, id), eq(billsTable.status, status), unchangedSince(loaded))).returning();
  },

  /**
   * 🔴 PR B (bill half) — a draft edit, applied only while the bill is still a
   * DRAFT, in the same statement. It wrote keyed on id alone after a status
   * check on a row read without a lock, so a PATCH that queued behind an
   * approval rewrote the posted bill's figures (reproduced on main). Returns no
   * row when an approval (or anything else) moved the draft first.
   */
  updateDraft(id: number, values: Partial<typeof billsTable.$inferInsert>) {
    // 🔴 Phase 18 audit A30: an edit naming no header field (an empty body; an invoice's prepayments alone) has nothing
    // to SET, and an empty UPDATE throws "No values to set" — a 500. Lock and read the bill under the SAME draft-only
    // condition instead: the caller gets the row (still a draft) or nothing (no longer one), exactly as from the update.
    if (Object.keys(values).length === 0) {
      return db.select().from(billsTable).where(and(eq(billsTable.id, id), eq(billsTable.status, "draft"))).for("update");
    }
    return db.update(billsTable).set(values).where(and(eq(billsTable.id, id), eq(billsTable.status, "draft"))).returning();
  },

  /**
   * Q1 (pack §14.1): a bill payment a WHT correction REVERSED leaves the legacy
   * counter — `paid_amount` stays "Σ live bill payments", so `billPosition` reads
   * the bill as owing it again with no change to the one definition. The second
   * writer of the counter, beside the pay path; one statement, under the bill's
   * row lock the caller already holds. Refuses (no row) rather than go negative.
   */
  async reverseBillPayment(id: number, amount: number) {
    const { rows } = await db.execute<{ id: number }>(sql`
      UPDATE bills SET paid_amount = (coalesce(paid_amount::numeric, 0) - ${amount}::numeric)
       WHERE id = ${id} AND coalesce(paid_amount::numeric, 0) - ${amount}::numeric >= 0 RETURNING id`);
    return rows.length === 1;
  },

  /**
   * 🔴 Phase 13A — the bill row, locked FOR UPDATE. Every write to a posted
   * document's held input VAT (a credit note reducing it, the evidence entry
   * claiming it) takes this lock first, so the two serialise and the second
   * reads the balance the first left.
   */
  async lockForUpdate(id: number) {
    const { rows } = await db.execute<{ id: number }>(sql`SELECT id FROM bills WHERE id = ${id} FOR UPDATE`);
    if (rows.length === 0) return null;
    const [row] = await db.select().from(billsTable).where(eq(billsTable.id, id)).limit(1);
    return row ?? null;
  },

  /**
   * Phase 13A (X3) — the posted supplier credit notes whose VAT reduced THIS
   * bill's held VAT: they follow it into the claim, in the same period.
   */
  /** The latest date among the posted credit notes still following this bill's held VAT, or null. */
  async latestHeldNoteDate(originalId: number): Promise<string | null> {
    const [row] = await db
      .select({ d: sql<string | null>`max(${billsTable.date})` })
      .from(billsTable)
      .where(and(
        eq(billsTable.creditNoteAgainstBillId, originalId),
        eq(billsTable.documentType, "credit_note"),
        eq(billsTable.inputVatState, "awaiting_evidence"),
        sql`${billsTable.status} NOT IN ('draft','submitted')`,
      ));
    return row?.d ?? null;
  },

  /**
   * Phase 18 G1 (decision 6) — the figures of every POSTED supplier credit note
   * against this bill: a note that takes back VAT charged above the rate is
   * the supplier's correction that releases it.
   */
  postedCreditNoteFigures(originalId: number) {
    return db
      .select({ subtotal: billsTable.subtotal, vatAmount: billsTable.vatAmount })
      .from(billsTable)
      .where(and(
        eq(billsTable.creditNoteAgainstBillId, originalId),
        eq(billsTable.documentType, "credit_note"),
        sql`${billsTable.status} NOT IN ('draft','submitted')`,
      ));
  },

  claimNotesFollowing(originalId: number, claimedOn: string, entryId: number | null) {
    return db
      .update(billsTable)
      .set({ inputVatState: "claimed", inputVatClaimedOn: claimedOn, inputVatClaimEntryId: entryId })
      .where(and(
        eq(billsTable.creditNoteAgainstBillId, originalId),
        eq(billsTable.documentType, "credit_note"),
        eq(billsTable.inputVatState, "awaiting_evidence"),
        sql`${billsTable.status} NOT IN ('draft','submitted')`,
      ))
      .returning({ id: billsTable.id });
  },

  /** Phase 13A: every UNPOSTED bill of a supplier — re-decided when the supplier's VAT number changes. */
  async unpostedIdsForVendor(vendorId: number): Promise<number[]> {
    const rows = await db
      .select({ id: billsTable.id })
      .from(billsTable)
      .where(and(eq(billsTable.vendorId, vendorId), sql`${billsTable.status} IN ('draft','submitted')`));
    return rows.map((r) => r.id);
  },

  /**
   * 🔴 Phase 13A — THE DOCUMENTS HELD FOR VAT EVIDENCE: purchase documents
   * whose input VAT is NOT claimed because the evidence does not support it
   * yet. This list is where held VAT is found and released, so it is a real
   * list: filterable by reason, searchable, paged, with set-wide counts (never
   * a count of the page).
   *
   * Held (accountant X1, 2026-09-27) =
   *   · POSTED with its VAT in VAT_AWAITING_EVIDENCE (`input_vat_state`), or
   *   · a DRAFT whose verdict is awaiting evidence (it will post into the
   *     holding account), or a draft older than Phase 13 carrying VAT.
   * NOT held: Art. 50 blocked VAT and a 0 %-recovery asset — their VAT is part
   * of the cost (X5), a final treatment with nothing to wait for. The one
   * membership predicate below serves the list, its counts and its reasons.
   * Company scope explicit (N1).
   */
  heldSql(alias: string) {
    const c = (col: string) => sql.raw(`${alias}.${col}`);
    return sql`(${c("company_id")}::text = current_setting('app.current_company_id', true)
      AND ((${c("status")} NOT IN ('draft','submitted') AND ${c("input_vat_state")} = 'awaiting_evidence')
        OR (${c("status")} IN ('draft','submitted')
            AND (${c("vat_evidence_status")} = 'awaiting_evidence'
              OR (${c("vat_evidence_status")} = 'not_evaluated' AND ${c("vat_amount")} > 0)))))`;
  },

  /**
   * 🔴 19C B1 — ONE definition of the VAT a bill holds back from Input VAT: a posted bill's held amount
   * (`input_vat_pending`), a draft's VAT while its evidence is awaited or not yet evaluated (`heldSql`); 0 otherwise.
   * Summed by the held-VAT list's totals and by the Expenses list's `heldVat`.
   */
  heldVatAmountSql(alias: string) {
    const c = (col: string) => sql.raw(`${alias}.${col}`);
    return sql`(CASE WHEN ${this.heldSql(alias)}
      THEN (CASE WHEN ${c("status")} NOT IN ('draft','submitted') THEN ${c("input_vat_pending")} ELSE ${c("vat_amount")} END)
      ELSE 0 END)`;
  },

  heldConditions(filter: { reason?: string; q?: string }) {
    const conds = [this.heldSql('"bills"')];
    if (filter.reason) {
      conds.push(filter.reason === "not_evaluated"
        ? sql`${billsTable.vatEvidenceStatus} = 'not_evaluated'`
        : sql`${billsTable.vatEvidenceFlags} @> ${JSON.stringify([{ code: filter.reason }])}::jsonb`);
    }
    const match = searchMatches(filter.q, billsTable.billNumber, billsTable.vendorReference, vendorsTable.name, vendorsTable.nameAr);
    if (match) conds.push(match);
    return and(...conds);
  },

  heldForEvidence(filter: { reason?: string; q?: string; limit: number; offset: number }) {
    return db
      .select({ bill: billsTable, vendor: vendorsTable })
      .from(billsTable)
      .leftJoin(vendorsTable, eq(billsTable.vendorId, vendorsTable.id))
      .where(this.heldConditions(filter))
      .orderBy(billsTable.date, billsTable.id)
      .limit(filter.limit)
      .offset(filter.offset);
  },

  /**
   * Set-wide figures for the held list — over every matching row, never the
   * page. Held VAT is what is actually not claimed: a posted document's HELD
   * amount (net of credit notes and of advance VAT already claimed), a
   * draft's VAT.
   */
  async heldMeta(filter: { reason?: string; q?: string }) {
    const posted = sql`${billsTable.status} NOT IN ('draft','submitted')`;
    const [row] = await db
      .select({
        total: sql<number>`count(*)::int`,
        heldVat: sql<number>`coalesce(sum(${this.heldVatAmountSql('"bills"')}), 0)::float8`,
        postedHeld: sql<number>`count(*) FILTER (WHERE ${posted})::int`,
        awaiting: sql<number>`count(*) FILTER (WHERE NOT (${posted}) AND ${billsTable.vatEvidenceStatus} = 'awaiting_evidence')::int`,
        notEvaluated: sql<number>`count(*) FILTER (WHERE NOT (${posted}) AND ${billsTable.vatEvidenceStatus} = 'not_evaluated')::int`,
      })
      .from(billsTable)
      .leftJoin(vendorsTable, eq(billsTable.vendorId, vendorsTable.id))
      .where(this.heldConditions(filter));
    // Every reason, counted over the whole held set (not narrowed by the chosen reason, so each chip shows its own count).
    const { rows } = await db.execute<{ code: string; n: number }>(sql`
      SELECT f->>'code' AS code, count(*)::int AS n
        FROM bills b, jsonb_array_elements(coalesce(b.vat_evidence_flags, '[]'::jsonb)) f
       WHERE ${this.heldSql("b")}
         AND f->>'severity' = 'blocking'
       GROUP BY 1 ORDER BY 2 DESC, 1`);
    return {
      total: Number(row?.total ?? 0),
      heldVat: Math.round(Number(row?.heldVat ?? 0) * 100) / 100,
      byStatus: { postedHeld: Number(row?.postedHeld ?? 0), awaitingEvidence: Number(row?.awaiting ?? 0), notEvaluated: Number(row?.notEvaluated ?? 0) },
      byReason: rows.map((r) => ({ code: r.code, count: Number(r.n) })),
    };
  },

  /**
   * 🔴 Phase 13C — EXPENSES are bills recorded as paid-at-recording. No
   * second table and no second source of truth: this reads the bills, what
   * they still owe (`billPosition`), and their payments.
   */
  /** 19C B1: every filter is a condition of the ONE set the rows, `page.total` and the totals read. */
  expenseConditions(filter: ExpenseListConditions) {
    const conds = [
      sql`${billsTable.companyId}::text = current_setting('app.current_company_id', true)`,
      eq(billsTable.recordedAsExpense, true),
    ];
    if (filter.status === "unposted") conds.push(sql`${billsTable.status} IN ('draft','submitted')`);
    else if (filter.status === "posted") conds.push(sql`${billsTable.status} NOT IN ('draft','submitted')`);
    if (filter.vendorId != null) conds.push(eq(billsTable.vendorId, filter.vendorId));
    if (filter.expenseAccountId != null) conds.push(eq(billsTable.expenseAccountId, filter.expenseAccountId));
    // each row's `inputVat.state`: a draft has none yet, so it matches no state
    if (filter.inputVatStateIs) conds.push(eq(billsTable.inputVatState, filter.inputVatStateIs));
    if (filter.dateFrom) conds.push(gte(billsTable.date, filter.dateFrom));
    if (filter.dateTo) conds.push(lte(billsTable.date, filter.dateTo));
    const match = searchMatches(filter.q, billsTable.billNumber, billsTable.vendorReference, vendorsTable.name, vendorsTable.nameAr);
    if (match) conds.push(match);
    return and(...conds);
  },

  expenses(filter: ExpenseListConditions & { limit: number; offset: number }) {
    return db
      .select({
        bill: billsTable, vendor: vendorsTable, outstanding: sql<string>`${OUTSTANDING}`,
        bankName: bankAccountsTable.name,
        expenseAccountName: sql<string | null>`(SELECT c.name FROM categories c WHERE c.id = ${billsTable}."expense_account_id")`,
      })
      .from(billsTable)
      .leftJoin(vendorsTable, eq(billsTable.vendorId, vendorsTable.id))
      .leftJoin(bankAccountsTable, eq(billsTable.expensePaidFromBankAccountId, bankAccountsTable.id))
      .where(this.expenseConditions(filter))
      .orderBy(desc(billsTable.date), desc(billsTable.id))
      .limit(filter.limit)
      .offset(filter.offset);
  },

  async expensesMeta(filter: ExpenseListConditions) {
    const [row] = await db
      .select({
        total: sql<number>`count(*)::int`,
        amount: sql<number>`coalesce(sum(${billsTable.total}) FILTER (WHERE ${billsTable.status} NOT IN ('draft','submitted')), 0)::float8`,
        vat: sql<number>`coalesce(sum(${billsTable.vatAmount}) FILTER (WHERE ${billsTable.status} NOT IN ('draft','submitted')), 0)::float8`,
        unposted: sql<number>`count(*) FILTER (WHERE ${billsTable.status} IN ('draft','submitted'))::int`,
        // 19C B1: the held-VAT list's own definition, over the filtered expenses
        heldVat: sql<number>`coalesce(sum(${this.heldVatAmountSql('"bills"')}), 0)::float8`,
      })
      .from(billsTable)
      .leftJoin(vendorsTable, eq(billsTable.vendorId, vendorsTable.id))
      .where(this.expenseConditions(filter));
    return {
      total: Number(row?.total ?? 0),
      postedAmount: Math.round(Number(row?.amount ?? 0) * 100) / 100,
      postedVat: Math.round(Number(row?.vat ?? 0) * 100) / 100,
      unposted: Number(row?.unposted ?? 0),
      heldVat: Math.round(Number(row?.heldVat ?? 0) * 100) / 100,
    };
  },

  /** The payments of a page of bills, in ONE read (never one query per row). */
  paymentsForBills(ids: number[]) {
    if (ids.length === 0) return Promise.resolve([] as (typeof billPaymentsTable.$inferSelect)[]);
    return db.select().from(billPaymentsTable).where(inArray(billPaymentsTable.billId, ids)).orderBy(desc(billPaymentsTable.id));
  },

  /**
   * Delete a DRAFT. 🔴 Phase 13A: a staged capture linked to the draft as its
   * evidence is unlinked first — the FK would otherwise refuse the delete —
   * and becomes an ordinary abandoned capture the purge job removes.
   */
  async remove(id: number) {
    await capturedDocumentsRepository.unlinkStagedFromBill(id);
    return db.delete(billsTable).where(eq(billsTable.id, id));
  },

  /**
   * 🔴 G08 residuals (PR A) — `remove`, applied only while the bill is still in
   * `status` (compare-and-set). Returns the removed id, or nothing when another
   * request moved, posted or removed the bill first; the unlink before it then
   * rolls back with the refused request.
   */
  async removeIfStatus(id: number, status: string) {
    await capturedDocumentsRepository.unlinkStagedFromBill(id);
    return db.delete(billsTable).where(and(eq(billsTable.id, id), eq(billsTable.status, status))).returning({ id: billsTable.id });
  },
};
