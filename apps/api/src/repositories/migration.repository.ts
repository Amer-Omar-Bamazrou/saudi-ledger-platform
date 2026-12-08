/**
 * Batch 1C — the migration's reads and writes. Every query runs inside the
 * tenant transaction (RLS scopes the organisation); the company arm is stated
 * on every batch read as well (N1: the query layer says what RLS says).
 *
 * Immutability after commit is a DATABASE trigger (migration 0077); this
 * repository never tries to be the guard.
 */
import {
  db,
  migrationBatchesTable,
  migrationChartRowsTable,
  migrationPartiesTable,
  migrationOpenItemsTable,
  migrationAdvancesTable,
  migrationAssetsTable,
  categoriesTable,
  bankAccountsTable,
  customersTable,
  vendorsTable,
  invoicesTable,
  billsTable,
  companiesTable,
  journalEntriesTable,
  journalEntryLinesTable,
  paymentsTable,
  periodLocksTable,
  migrationDepositReversalsTable,
} from "@workspace/db";
import { JE_IN_BOOKS } from "./reports.repository";
import { and, asc, desc, eq, sql, count, inArray, isNull } from "drizzle-orm";
import { companyScoped } from "./companyScope";
import { billLiveAppliedSql } from "./billPosition";

export const migrationRepository = {
  // ── batches ──
  insertBatch(values: typeof migrationBatchesTable.$inferInsert) {
    return db.insert(migrationBatchesTable).values(values).returning();
  },
  findBatch(id: number) {
    return db.select().from(migrationBatchesTable).where(and(eq(migrationBatchesTable.id, id), companyScoped(migrationBatchesTable.companyId))).limit(1);
  },
  listBatches() {
    return db.select().from(migrationBatchesTable).where(companyScoped(migrationBatchesTable.companyId)).orderBy(desc(migrationBatchesTable.id));
  },
  findBatchByIdempotencyKey(key: string) {
    return db.select().from(migrationBatchesTable).where(and(eq(migrationBatchesTable.idempotencyKey, key), companyScoped(migrationBatchesTable.companyId))).limit(1);
  },
  /** Policy C: the company's most recent REVERSED batch — the predecessor a new batch replaces. */
  findLatestReversedBatch() {
    return db.select().from(migrationBatchesTable).where(and(eq(migrationBatchesTable.status, "reversed"), companyScoped(migrationBatchesTable.companyId))).orderBy(desc(migrationBatchesTable.reversedAt), desc(migrationBatchesTable.id)).limit(1);
  },
  findLiveBatch() {
    return db.select().from(migrationBatchesTable).where(and(eq(migrationBatchesTable.status, "committed"), companyScoped(migrationBatchesTable.companyId))).limit(1);
  },
  updateBatch(id: number, values: Partial<typeof migrationBatchesTable.$inferInsert>) {
    return db.update(migrationBatchesTable).set({ ...values, updatedAt: new Date() }).where(eq(migrationBatchesTable.id, id)).returning();
  },
  async counts(batchId: number) {
    const [c] = await db.select({ n: count() }).from(migrationChartRowsTable).where(eq(migrationChartRowsTable.batchId, batchId));
    const [u] = await db.select({ n: count() }).from(migrationChartRowsTable).where(and(eq(migrationChartRowsTable.batchId, batchId), sql`${migrationChartRowsTable.decision} IS NULL`));
    const [p] = await db.select({ n: count() }).from(migrationPartiesTable).where(eq(migrationPartiesTable.batchId, batchId));
    const [o] = await db.select({ n: count() }).from(migrationOpenItemsTable).where(eq(migrationOpenItemsTable.batchId, batchId));
    const [a] = await db.select({ n: count() }).from(migrationAdvancesTable).where(eq(migrationAdvancesTable.batchId, batchId));
    return { chartRows: Number(c?.n ?? 0), chartRowsUnmapped: Number(u?.n ?? 0), parties: Number(p?.n ?? 0), openItems: Number(o?.n ?? 0), advances: Number(a?.n ?? 0) };
  },

  // ── chart rows ──
  chartRows(batchId: number) {
    return db.select().from(migrationChartRowsTable).where(eq(migrationChartRowsTable.batchId, batchId)).orderBy(asc(migrationChartRowsTable.sourceCode), asc(migrationChartRowsTable.id));
  },
  findChartRow(batchId: number, rowId: number) {
    return db.select().from(migrationChartRowsTable).where(and(eq(migrationChartRowsTable.batchId, batchId), eq(migrationChartRowsTable.id, rowId))).limit(1);
  },
  deleteChartRows(batchId: number) {
    return db.delete(migrationChartRowsTable).where(eq(migrationChartRowsTable.batchId, batchId));
  },
  insertChartRows(values: (typeof migrationChartRowsTable.$inferInsert)[]) {
    if (values.length === 0) return Promise.resolve([]);
    return db.insert(migrationChartRowsTable).values(values).returning();
  },
  updateChartRow(rowId: number, values: Partial<typeof migrationChartRowsTable.$inferInsert>) {
    return db.update(migrationChartRowsTable).set(values).where(eq(migrationChartRowsTable.id, rowId)).returning();
  },

  // ── parties / open items / advances (Phase 2) ──
  parties(batchId: number) {
    return db.select().from(migrationPartiesTable).where(eq(migrationPartiesTable.batchId, batchId)).orderBy(asc(migrationPartiesTable.partyType), asc(migrationPartiesTable.sourceId), asc(migrationPartiesTable.id));
  },
  findParty(batchId: number, rowId: number) {
    return db.select().from(migrationPartiesTable).where(and(eq(migrationPartiesTable.batchId, batchId), eq(migrationPartiesTable.id, rowId))).limit(1);
  },
  deleteParties(batchId: number) {
    return db.delete(migrationPartiesTable).where(eq(migrationPartiesTable.batchId, batchId));
  },
  insertParties(values: (typeof migrationPartiesTable.$inferInsert)[]) {
    if (values.length === 0) return Promise.resolve([]);
    return db.insert(migrationPartiesTable).values(values).returning();
  },
  updateParty(rowId: number, values: Partial<typeof migrationPartiesTable.$inferInsert>) {
    return db.update(migrationPartiesTable).set(values).where(eq(migrationPartiesTable.id, rowId)).returning();
  },
  openItems(batchId: number) {
    return db.select().from(migrationOpenItemsTable).where(eq(migrationOpenItemsTable.batchId, batchId)).orderBy(asc(migrationOpenItemsTable.itemType), asc(migrationOpenItemsTable.partySourceId), asc(migrationOpenItemsTable.issueDate), asc(migrationOpenItemsTable.id));
  },
  deleteOpenItems(batchId: number) {
    return db.delete(migrationOpenItemsTable).where(eq(migrationOpenItemsTable.batchId, batchId));
  },
  insertOpenItems(values: (typeof migrationOpenItemsTable.$inferInsert)[]) {
    if (values.length === 0) return Promise.resolve([]);
    return db.insert(migrationOpenItemsTable).values(values).returning();
  },
  advances(batchId: number) {
    return db.select().from(migrationAdvancesTable).where(eq(migrationAdvancesTable.batchId, batchId)).orderBy(asc(migrationAdvancesTable.partySourceId), asc(migrationAdvancesTable.receivedAt), asc(migrationAdvancesTable.id));
  },
  deleteAdvances(batchId: number) {
    return db.delete(migrationAdvancesTable).where(eq(migrationAdvancesTable.batchId, batchId));
  },
  insertAdvances(values: (typeof migrationAdvancesTable.$inferInsert)[]) {
    if (values.length === 0) return Promise.resolve([]);
    return db.insert(migrationAdvancesTable).values(values).returning();
  },
  // ── FA-D: the migrated fixed assets (fixed-assets pack §10, §23) ──
  migrationAssets(batchId: number) {
    return db.select().from(migrationAssetsTable).where(eq(migrationAssetsTable.batchId, batchId)).orderBy(asc(migrationAssetsTable.sourceId), asc(migrationAssetsTable.id));
  },
  deleteMigrationAssets(batchId: number) {
    return db.delete(migrationAssetsTable).where(eq(migrationAssetsTable.batchId, batchId));
  },
  insertMigrationAssets(values: (typeof migrationAssetsTable.$inferInsert)[]) {
    if (values.length === 0) return Promise.resolve([]);
    return db.insert(migrationAssetsTable).values(values).returning();
  },
  updateMigrationAsset(id: number, values: Partial<typeof migrationAssetsTable.$inferInsert>) {
    return db.update(migrationAssetsTable).set(values).where(eq(migrationAssetsTable.id, id)).returning();
  },

  // ── the existing records a party may be (RLS-scoped: this organisation only) ──
  customersByIds(ids: number[]) {
    if (ids.length === 0) return Promise.resolve([] as (typeof customersTable.$inferSelect)[]);
    return db.select().from(customersTable).where(inArray(customersTable.id, ids));
  },
  vendorsByIds(ids: number[]) {
    if (ids.length === 0) return Promise.resolve([] as (typeof vendorsTable.$inferSelect)[]);
    return db.select().from(vendorsTable).where(inArray(vendorsTable.id, ids));
  },
  /** Likely duplicates: the same VAT number, or the same name (case-insensitive, trimmed). */
  customerCandidates(taxNumbers: string[], names: string[]) {
    if (taxNumbers.length === 0 && names.length === 0) return Promise.resolve([] as (typeof customersTable.$inferSelect)[]);
    const byTax = taxNumbers.length ? inArray(customersTable.taxNumber, taxNumbers) : sql`false`;
    const byName = names.length ? inArray(sql`lower(trim(${customersTable.name}))`, names) : sql`false`;
    return db.select().from(customersTable).where(sql`(${byTax}) OR (${byName})`);
  },
  vendorCandidates(taxNumbers: string[], names: string[]) {
    if (taxNumbers.length === 0 && names.length === 0) return Promise.resolve([] as (typeof vendorsTable.$inferSelect)[]);
    const byTax = taxNumbers.length ? inArray(vendorsTable.taxNumber, taxNumbers) : sql`false`;
    const byName = names.length ? inArray(sql`lower(trim(${vendorsTable.name}))`, names) : sql`false`;
    return db.select().from(vendorsTable).where(sql`(${byTax}) OR (${byName})`);
  },
  /** Document numbers already taken in this company — an opening item keeps its original number and must not collide. */
  async takenInvoiceNumbers(numbers: string[]) {
    if (numbers.length === 0) return new Set<string>();
    const rows = await db.select({ n: invoicesTable.invoiceNumber }).from(invoicesTable).where(and(companyScoped(invoicesTable.companyId), inArray(invoicesTable.invoiceNumber, numbers)));
    return new Set(rows.map((r) => r.n));
  },
  async takenBillNumbers(numbers: string[]) {
    if (numbers.length === 0) return new Set<string>();
    const rows = await db.select({ n: billsTable.billNumber }).from(billsTable).where(and(companyScoped(billsTable.companyId), inArray(billsTable.billNumber, numbers)));
    return new Set(rows.map((r) => r.n));
  },
  bankAccountsByIds(ids: number[]) {
    if (ids.length === 0) return Promise.resolve([] as (typeof bankAccountsTable.$inferSelect)[]);
    return db.select().from(bankAccountsTable).where(inArray(bankAccountsTable.id, ids));
  },
  bankLeaves(bankIds: number[]) {
    if (bankIds.length === 0) return Promise.resolve([] as (typeof categoriesTable.$inferSelect)[]);
    return db.select().from(categoriesTable).where(inArray(categoriesTable.bankAccountId, bankIds));
  },
  categoriesByIds(ids: number[]) {
    if (ids.length === 0) return Promise.resolve([] as (typeof categoriesTable.$inferSelect)[]);
    return db.select().from(categoriesTable).where(inArray(categoriesTable.id, ids));
  },
  systemCategories(codes: string[]) {
    if (codes.length === 0) return Promise.resolve([] as (typeof categoriesTable.$inferSelect)[]);
    return db.select().from(categoriesTable).where(inArray(categoriesTable.systemCode, codes));
  },
  /** The batch's company — its fiscal-year declaration decides what the P&L rows may say (A2). */
  company(companyId: string) {
    return db.select().from(companiesTable).where(eq(companiesTable.id, companyId)).limit(1);
  },

  // ── Phase 3: commit, reconciliation read-backs, reversal ──
  /** The batch row, locked: two commits (or a commit and a reversal) of one batch serialise here. */
  findBatchForUpdate(id: number) {
    return db.select().from(migrationBatchesTable).where(and(eq(migrationBatchesTable.id, id), companyScoped(migrationBatchesTable.companyId))).for("update").limit(1);
  },
  updateOpenItem(rowId: number, values: Partial<typeof migrationOpenItemsTable.$inferInsert>) {
    return db.update(migrationOpenItemsTable).set(values).where(eq(migrationOpenItemsTable.id, rowId)).returning();
  },
  /** AR-2 (owner D3, 2026-12-08): the VAT category and rate the migration RECORDED for one open item, or null when it recorded none. */
  async openItemHistoricalVat(itemId: number): Promise<{ category: string | null; rate: number | null } | null> {
    const [row] = await db.select({ historicalVat: migrationOpenItemsTable.historicalVat }).from(migrationOpenItemsTable).where(eq(migrationOpenItemsTable.id, itemId));
    const hv = (row?.historicalVat ?? null) as { category?: string | null; rate?: number | string | null } | null;
    return hv ? { category: hv.category ?? null, rate: hv.rate == null ? null : Number(hv.rate) } : null;
  },
  updateAdvance(rowId: number, values: Partial<typeof migrationAdvancesTable.$inferInsert>) {
    return db.update(migrationAdvancesTable).set(values).where(eq(migrationAdvancesTable.id, rowId)).returning();
  },
  customersBySourceIdentity(sourceSystem: string, sourceIds: string[]) {
    if (sourceIds.length === 0) return Promise.resolve([] as (typeof customersTable.$inferSelect)[]);
    return db.select().from(customersTable).where(and(eq(customersTable.sourceSystem, sourceSystem), inArray(customersTable.sourceId, sourceIds)));
  },
  vendorsBySourceIdentity(sourceSystem: string, sourceIds: string[]) {
    if (sourceIds.length === 0) return Promise.resolve([] as (typeof vendorsTable.$inferSelect)[]);
    return db.select().from(vendorsTable).where(and(eq(vendorsTable.sourceSystem, sourceSystem), inArray(vendorsTable.sourceId, sourceIds)));
  },
  categoriesByAccountCodes(codes: string[]) {
    if (codes.length === 0) return Promise.resolve([] as (typeof categoriesTable.$inferSelect)[]);
    return db.select().from(categoriesTable).where(inArray(categoriesTable.accountCode, codes));
  },
  insertInvoice(values: typeof invoicesTable.$inferInsert) {
    return db.insert(invoicesTable).values(values).returning();
  },
  insertBill(values: typeof billsTable.$inferInsert) {
    return db.insert(billsTable).values(values).returning();
  },
  insertPayment(values: typeof paymentsTable.$inferInsert) {
    return db.insert(paymentsTable).values(values).returning();
  },
  updateBankAccount(id: number, values: Partial<typeof bankAccountsTable.$inferInsert>) {
    return db.update(bankAccountsTable).set(values).where(eq(bankAccountsTable.id, id)).returning();
  },
  updateCategory(id: number, values: Partial<typeof categoriesTable.$inferInsert>) {
    return db.update(categoriesTable).set(values).where(eq(categoriesTable.id, id)).returning();
  },
  journalEntry(id: number) {
    return db.select().from(journalEntriesTable).where(and(eq(journalEntriesTable.id, id), companyScoped(journalEntriesTable.companyId))).limit(1);
  },
  journalLines(journalEntryId: number) {
    return db.select().from(journalEntryLinesTable).where(eq(journalEntryLinesTable.journalEntryId, journalEntryId)).orderBy(asc(journalEntryLinesTable.id));
  },
  /** Q3: every balance an opening journal carried, by account — inventory, provisions and the rest included (the reversal's lineage). */
  async openingBalances(journalEntryId: number) {
    const { rows } = await db.execute<{ account_id: number; account_name: string; account_type: string; system_code: string | null; debit: string; credit: string }>(sql`
      SELECT l.account_id, c.name AS account_name, c.type AS account_type, c.system_code,
             sum(l.debit_amount)::text AS debit, sum(l.credit_amount)::text AS credit
        FROM journal_entry_lines l JOIN categories c ON c.id = l.account_id
       WHERE l.journal_entry_id = ${journalEntryId}
       GROUP BY l.account_id, c.name, c.type, c.system_code
       ORDER BY c.type, c.name`);
    return rows;
  },
  markJournalReversed(id: number) {
    return db.update(journalEntriesTable).set({ status: "reversed" }).where(eq(journalEntriesTable.id, id)).returning();
  },
  /**
   * In-books journal lines of this company dated on or before `date` — the
   * ledger must be EMPTY before an opening position is posted on it. A
   * reversed migration's own pair (opening + its mirror, netting to zero) is
   * not history: it is excluded so a corrected re-run can post.
   */
  async inBooksLinesUpTo(date: string) {
    const [row] = await db
      .select({ n: count(), debit: sql<string>`coalesce(sum(${journalEntryLinesTable.debitAmount}::numeric), 0)::text`, credit: sql<string>`coalesce(sum(${journalEntryLinesTable.creditAmount}::numeric), 0)::text` })
      .from(journalEntryLinesTable)
      .innerJoin(journalEntriesTable, eq(journalEntriesTable.id, journalEntryLinesTable.journalEntryId))
      .where(and(inArray(journalEntriesTable.status, [...JE_IN_BOOKS]), companyScoped(journalEntriesTable.companyId), sql`${journalEntriesTable.date} <= ${date}`, sql`${journalEntriesTable.source} IS DISTINCT FROM 'opening' AND ${journalEntriesTable.source} IS DISTINCT FROM 'opening_reversal'`));
    return { lines: Number(row?.n ?? 0), debit: Number(row?.debit ?? 0), credit: Number(row?.credit ?? 0) };
  },
  /** Ledger read-back: balance per account (Dr - Cr) over in-books entries dated on or before `date`. */
  async ledgerBalancesUpTo(date: string) {
    const rows = await db
      .select({
        accountId: journalEntryLinesTable.accountId,
        systemCode: categoriesTable.systemCode,
        type: categoriesTable.type,
        bankAccountId: categoriesTable.bankAccountId,
        balance: sql<string>`sum(${journalEntryLinesTable.debitAmount}::numeric - ${journalEntryLinesTable.creditAmount}::numeric)::text`,
      })
      .from(journalEntryLinesTable)
      .innerJoin(journalEntriesTable, eq(journalEntriesTable.id, journalEntryLinesTable.journalEntryId))
      .innerJoin(categoriesTable, eq(categoriesTable.id, journalEntryLinesTable.accountId))
      .where(and(inArray(journalEntriesTable.status, [...JE_IN_BOOKS]), companyScoped(journalEntriesTable.companyId), sql`${journalEntriesTable.date} <= ${date}`))
      .groupBy(journalEntryLinesTable.accountId, categoriesTable.systemCode, categoriesTable.type, categoriesTable.bankAccountId);
    return rows.map((r) => ({ accountId: r.accountId!, systemCode: r.systemCode, type: r.type, bankAccountId: r.bankAccountId, balance: Number(r.balance) }));
  },
  /** Ledger read-back per PARTY on one system account (AR / AP / CUSTOMER_DEPOSITS), in-books, dated on or before `date`. */
  async ledgerPartyBalancesUpTo(systemCode: string, date: string) {
    const rows = await db
      .select({
        customerId: journalEntryLinesTable.customerId,
        vendorId: journalEntryLinesTable.vendorId,
        balance: sql<string>`sum(${journalEntryLinesTable.debitAmount}::numeric - ${journalEntryLinesTable.creditAmount}::numeric)::text`,
      })
      .from(journalEntryLinesTable)
      .innerJoin(journalEntriesTable, eq(journalEntriesTable.id, journalEntryLinesTable.journalEntryId))
      .innerJoin(categoriesTable, eq(categoriesTable.id, journalEntryLinesTable.accountId))
      .where(and(inArray(journalEntriesTable.status, [...JE_IN_BOOKS]), companyScoped(journalEntriesTable.companyId), eq(categoriesTable.systemCode, systemCode), sql`${journalEntriesTable.date} <= ${date}`))
      .groupBy(journalEntryLinesTable.customerId, journalEntryLinesTable.vendorId);
    return rows.map((r) => ({ customerId: r.customerId, vendorId: r.vendorId, balance: Number(r.balance) }));
  },
  /** The opening subledger rows this batch created, as the ledger's own tables hold them. */
  openingInvoices(batchId: number) {
    return db
      .select({ inv: invoicesTable, itemId: migrationOpenItemsTable.id })
      .from(invoicesTable)
      .innerJoin(migrationOpenItemsTable, eq(migrationOpenItemsTable.id, invoicesTable.migrationOpenItemId))
      .where(and(eq(migrationOpenItemsTable.batchId, batchId), companyScoped(invoicesTable.companyId)))
      .orderBy(asc(invoicesTable.id));
  },
  openingBills(batchId: number) {
    return db
      .select({ bill: billsTable, itemId: migrationOpenItemsTable.id })
      .from(billsTable)
      .innerJoin(migrationOpenItemsTable, eq(migrationOpenItemsTable.id, billsTable.migrationOpenItemId))
      .where(and(eq(migrationOpenItemsTable.batchId, batchId), companyScoped(billsTable.companyId)))
      .orderBy(asc(billsTable.id));
  },
  openingPayments(batchId: number) {
    return db
      .select({ pay: paymentsTable, advanceId: migrationAdvancesTable.id })
      .from(paymentsTable)
      .innerJoin(migrationAdvancesTable, eq(migrationAdvancesTable.id, paymentsTable.migrationAdvanceId))
      .where(and(eq(migrationAdvancesTable.batchId, batchId), companyScoped(paymentsTable.companyId)))
      .orderBy(asc(paymentsTable.id));
  },
  /** What has touched the opening subledger rows since commit: the reversal refuses while any of it exists. */
  async touchesSinceCommit(invoiceIds: number[], billIds: number[], paymentIds: number[]) {
    const out: string[] = [];
    const list = (ids: number[]) => sql.join(ids.map((x) => sql`${x}`), sql`, `);
    if (invoiceIds.length > 0) {
      const inv = await db.execute(sql`
        SELECT i.invoice_number AS n,
               (SELECT count(*) FROM payment_allocations a WHERE a.invoice_id = i.id) AS allocs,
               (SELECT count(*) FROM invoices c WHERE c.original_invoice_id = i.id) AS notes,
               coalesce(i.paid_amount::numeric, 0) AS paid, coalesce(i.credited_amount::numeric, 0) + coalesce(i.written_off_amount::numeric, 0) AS credited
          FROM invoices i WHERE i.id IN (${list(invoiceIds)})`);
      for (const r of inv.rows as { n: string; allocs: string; notes: string; paid: string; credited: string }[]) {
        if (Number(r.allocs) > 0 || Number(r.notes) > 0 || Number(r.paid) > 0 || Number(r.credited) > 0) out.push(`invoice ${r.n} (allocations ${r.allocs}, credit notes ${r.notes}, paid ${r.paid}, credited ${r.credited})`);
      }
    }
    if (billIds.length > 0) {
      /*
       * 🔴 Phase 11 Part 2: money reaches a bill through the AP subledger as
       * well as through paid_amount, and a supplier note can be written
       * against it. Checking paid_amount alone let a batch be reversed from
       * under an opening bill an advance had settled or a note had corrected.
       * Mirrors the invoice half above: ANY allocation (live or reversed — a
       * correction is still a touch) and ANY note, plus the legacy counter.
       * billPosition's applied figure is read too, so the message names what
       * is live.
       *
       * 🔴 Phase 17: an OPEN payment plan (planned or approved) is a pending
       * act on the bill — reversing the bill from under it would leave a
       * plan to pay history. It is named here so it is cancelled first.
       */
      const b = await db.execute(sql`
        SELECT b.bill_number AS n,
               (SELECT count(*) FROM supplier_payment_allocations a WHERE a.bill_id = b.id) AS allocs,
               (SELECT count(*) FROM bills c WHERE c.credit_note_against_bill_id = b.id) AS notes,
               (SELECT count(*) FROM scheduled_payments sp WHERE sp.bill_id = b.id AND sp.status IN ('planned', 'approved')) AS plans,
               coalesce(b.paid_amount::numeric, 0) AS paid,
               ${billLiveAppliedSql("b")} AS applied
          FROM bills b WHERE b.id IN (${list(billIds)})`);
      for (const r of b.rows as { n: string; allocs: string; notes: string; plans: string; paid: string; applied: string }[]) {
        if (Number(r.allocs) > 0 || Number(r.notes) > 0 || Number(r.paid) > 0) out.push(`bill ${r.n} (allocations ${r.allocs}, supplier notes ${r.notes}, paid ${r.paid}, applied ${r.applied})`);
        if (Number(r.plans) > 0) out.push(`bill ${r.n} has ${r.plans} open payment plan(s) — cancel them in Treasury first`);
      }
    }
    if (paymentIds.length > 0) {
      const p = await db.execute(sql`
        SELECT p.id, p.reference,
               (SELECT count(*) FROM payment_allocations a WHERE a.payment_id = p.id) AS allocs,
               (SELECT count(*) FROM customer_refunds f WHERE f.payment_id = p.id) AS refunds
          FROM payments p WHERE p.id IN (${list(paymentIds)})`);
      for (const r of p.rows as { id: number; reference: string | null; allocs: string; refunds: string }[]) {
        if (Number(r.allocs) > 0 || Number(r.refunds) > 0) out.push(`deposit #${r.id}${r.reference ? ` (${r.reference})` : ""} (allocations ${r.allocs}, refunds ${r.refunds})`);
      }
    }
    return out;
  },
  // ── Policy C (pack §16.12.1): the reversal MARKS; nothing here deletes. ──
  /** Mark opening invoices reversed by `batchId` — once; the DB trigger refuses any other writer, any other batch, any non-opening row. */
  /**
   * 2026-09-22: per staging item, its LIVE ledger row (not reversed) and how
   * many corrections it has had (reversed rows carrying a correction entry).
   */
  async liveRowsOfItems(itemIds: number[]): Promise<Map<number, { id: number; number: string; total: number; corrections: number; identityRecorded: boolean; einvoicingStatus: string | null; sourceUuid: string | null }>> {
    const out = new Map<number, { id: number; number: string; total: number; corrections: number; identityRecorded: boolean; einvoicingStatus: string | null; sourceUuid: string | null }>();
    if (itemIds.length === 0) return out;
    const list = sql.join(itemIds.map((x) => sql`${x}`), sql`, `);
    const rows = await db.execute<{ item_id: number; id: number; number: string; total: string; corrections: string; status: string | null; uuid: string | null }>(sql`
      SELECT x.item_id, x.id, x.number, x.total, x.corrections, x.status, x.uuid FROM (
        SELECT i.migration_open_item_id AS item_id, i.id, i.invoice_number AS number, i.total::text AS total,
               (SELECT count(*)::text FROM invoices r WHERE r.migration_open_item_id = i.migration_open_item_id AND r.opening_correction_journal_entry_id IS NOT NULL) AS corrections,
               i.opening_einvoicing_status AS status, i.opening_source_uuid AS uuid
          FROM invoices i WHERE i.migration_open_item_id IN (${list}) AND i.reversed_at IS NULL
        UNION ALL
        SELECT b.migration_open_item_id, b.id, b.bill_number, b.total::text,
               (SELECT count(*)::text FROM bills r WHERE r.migration_open_item_id = b.migration_open_item_id AND r.opening_correction_journal_entry_id IS NOT NULL),
               NULL, NULL
          FROM bills b WHERE b.migration_open_item_id IN (${list}) AND b.reversed_at IS NULL
      ) x`);
    for (const r of rows.rows) out.set(r.item_id, { id: r.id, number: r.number, total: Number(r.total), corrections: Number(r.corrections), identityRecorded: r.status != null, einvoicingStatus: r.status ?? null, sourceUuid: r.uuid ?? null });
    return out;
  },

  markInvoicesReversed(ids: number[], batchId: number, at: Date) {
    if (ids.length === 0) return Promise.resolve([]);
    return db.update(invoicesTable).set({ reversedAt: at, reversedByMigrationBatchId: batchId }).where(and(inArray(invoicesTable.id, ids), isNull(invoicesTable.reversedAt))).returning({ id: invoicesTable.id });
  },
  markBillsReversed(ids: number[], batchId: number, at: Date) {
    if (ids.length === 0) return Promise.resolve([]);
    return db.update(billsTable).set({ reversedAt: at, reversedByMigrationBatchId: batchId }).where(and(inArray(billsTable.id, ids), isNull(billsTable.reversedAt))).returning({ id: billsTable.id });
  },
  /** The superseding record that reverses a migrated deposit (payments are append-only). */
  insertDepositReversals(values: (typeof migrationDepositReversalsTable.$inferInsert)[]) {
    if (values.length === 0) return Promise.resolve([]);
    return db.insert(migrationDepositReversalsTable).values(values).returning({ id: migrationDepositReversalsTable.id, paymentId: migrationDepositReversalsTable.paymentId });
  },
  depositReversals(batchId: number) {
    return db.select().from(migrationDepositReversalsTable).where(eq(migrationDepositReversalsTable.batchId, batchId)).orderBy(asc(migrationDepositReversalsTable.id));
  },
  /** R7: the e-invoice / line rows an opening item must NOT have. */
  async einvoiceTraces(invoiceIds: number[]) {
    if (invoiceIds.length === 0) return { einvoiceDocuments: 0, lineItems: 0 };
    const ids = sql.join(invoiceIds.map((x) => sql`${x}`), sql`, `);
    const d = await db.execute(sql`SELECT count(*)::int AS n FROM einvoice_documents WHERE invoice_id IN (${ids})`);
    const l = await db.execute(sql`SELECT count(*)::int AS n FROM invoice_items WHERE invoice_id IN (${ids})`);
    return { einvoiceDocuments: Number((d.rows[0] as { n: number })?.n ?? 0), lineItems: Number((l.rows[0] as { n: number })?.n ?? 0) };
  },
  periodLock(id: number) {
    return db.select().from(periodLocksTable).where(eq(periodLocksTable.id, id)).limit(1);
  },
  /** The month's CLOSED lock (T1e: a reopened row is kept, and is not a closed month). */
  periodLockByPeriod(period: string) {
    return db.select().from(periodLocksTable).where(and(eq(periodLocksTable.period, period), companyScoped(periodLocksTable.companyId), isNull(periodLocksTable.reopenedAt))).limit(1);
  },

  // ── lookups the mapping validates against (all RLS-scoped) ──
  findCategory(id: number) {
    return db.select().from(categoriesTable).where(eq(categoriesTable.id, id)).limit(1);
  },
  findSystemCategory(code: string) {
    return db.select().from(categoriesTable).where(eq(categoriesTable.systemCode, code)).limit(1);
  },
  findBankAccount(id: number) {
    return db.select().from(bankAccountsTable).where(eq(bankAccountsTable.id, id)).limit(1);
  },
  bankLeaf(bankAccountId: number) {
    return db.select().from(categoriesTable).where(eq(categoriesTable.bankAccountId, bankAccountId)).limit(1);
  },
};
