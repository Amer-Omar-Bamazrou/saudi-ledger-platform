/**
 * B4 — the dated payment record (invoice_payments / bill_payments).
 *
 * Written ONLY by the pay paths (`invoicesService.pay` / `billsService.pay`),
 * in the same tenant transaction as the running-total update — a record
 * beside the posting, never a second posting path. Append-only at the DB
 * grants (no UPDATE/DELETE for the app role).
 *
 * 🔴 `backfilled` rows are AGGREGATES of pre-B4 payments (the split and
 * earlier dates were never recorded). Consumers that would be wrong on
 * aggregates — DSO, collection-speed, instalment analytics — must filter
 * `backfilled = false`.
 */
import { db, invoicePaymentsTable, billPaymentsTable, paymentsTable, paymentAllocationsTable, paymentAllocationReversalsTable, customerRefundsTable, invoicesTable, migrationDepositReversalsTable, paymentClassificationsTable } from "@workspace/db";
import { and, desc, eq, gte, inArray, isNotNull, isNull, lte, sql, type SQL } from "drizzle-orm";
import { paymentNotReversedSql } from "./openingReversal";
import { companyScoped } from "./companyScope";
import { paymentPositionsSql, toPaymentPosition, type AllocationState, type ClassificationState, type PaymentPosition } from "./paymentPosition";

/** 19C B1 — the payment list's filter: every field is a condition of the ONE set the rows, page.total and totals read. */
export interface PaymentListFilter {
  customerId?: number;
  /** inclusive bounds on the receipt date */
  dateFrom?: string;
  dateTo?: string;
  /** each row's `allocationState` — `paymentPositionsSql()`, the expression the row reads */
  allocationState?: AllocationState;
  /** what the deposit is, as the row shows it — `paymentPositionsSql()`'s `classification_state` */
  classification?: ClassificationState;
  limit: number;
  offset: number;
}

/**
 * The conditions on the receipt's own columns. (Policy C — a reversed opening deposit is never a row nor a number — is
 * part of `paymentPositionsSql()` itself, which every read of the list goes through.)
 */
function paymentListConditions(filter: Pick<PaymentListFilter, "customerId" | "dateFrom" | "dateTo">): SQL {
  const conditions: SQL[] = [sql`true`];
  if (filter.customerId != null) conditions.push(eq(paymentsTable.customerId, filter.customerId));
  if (filter.dateFrom) conditions.push(gte(paymentsTable.paidAt, filter.dateFrom));
  if (filter.dateTo) conditions.push(lte(paymentsTable.paidAt, filter.dateTo));
  return and(...conditions)!;
}

/** The conditions on the receipt's position (the derived columns of `paymentPositionsSql()`, aliased `p`). */
function paymentPositionConditions(filter: Pick<PaymentListFilter, "allocationState" | "classification">): SQL {
  const conditions: SQL[] = [sql`true`];
  if (filter.allocationState) conditions.push(sql`p.allocation_state = ${filter.allocationState}`);
  if (filter.classification) conditions.push(sql`p.classification_state = ${filter.classification}`);
  return sql.join(conditions, sql` AND `);
}

/** 19C B1 — the refund list's filter (one predicate for its rows, page.total and totals). */
function refundListConditions(filter: { customerId?: number }): SQL | undefined {
  return filter.customerId != null ? eq(customerRefundsTable.customerId, filter.customerId) : undefined;
}

export const paymentsRepository = {
  // N3: both return the inserted row — its id is what suffixes the payment's
  // GL entry number so instalments never mint the same document twice.
  // (Worded without naming the column: the blind-repository check greps this
  // file, and a comment must not read as a filter.)
  // D-3: the bank the money moved through is part of the record — the
  // evidence that makes this payment's bank identity deterministic later.
  async recordInvoicePayment(invoiceId: number, amount: number, paidAt: string, bankAccountId: number) {
    const [row] = await db.insert(invoicePaymentsTable).values({ invoiceId, amount: String(amount), paidAt, bankAccountId }).returning();
    return row;
  },

  async recordBillPayment(billId: number, amount: number, paidAt: string, bankAccountId: number, idempotency?: { key: string; fingerprint: string }) {
    const [row] = await db
      .insert(billPaymentsTable)
      .values({ billId, amount: String(amount), paidAt, bankAccountId, idempotencyKey: idempotency?.key ?? null, requestFingerprint: idempotency?.fingerprint ?? null })
      .returning();
    return row;
  },

  /** G36-KEY: THIS company's bill payment recorded under `key` (the key is unique per company, 0124). */
  findBillPaymentByIdempotencyKey(key: string) {
    return db
      .select()
      .from(billPaymentsTable)
      .where(and(eq(billPaymentsTable.idempotencyKey, key), companyScoped(billPaymentsTable.companyId)))
      .limit(1);
  },

  /** Phase 12B — the entry a bill payment posted; written once, by the pay path. */
  async setBillPaymentEntry(billPaymentId: number, journalEntryId: number) {
    await db.update(billPaymentsTable).set({ journalEntryId }).where(eq(billPaymentsTable.id, billPaymentId));
  },

  /** The bill's most recent payment — within one request, the one just recorded (the bill row is locked by the pay path). */
  async latestBillPayment(billId: number) {
    return db.select().from(billPaymentsTable).where(eq(billPaymentsTable.billId, billId)).orderBy(desc(billPaymentsTable.id)).limit(1);
  },

  async listForInvoice(invoiceId: number) {
    return db
      .select()
      .from(invoicePaymentsTable)
      .where(eq(invoicePaymentsTable.invoiceId, invoiceId))
      .orderBy(desc(invoicePaymentsTable.paidAt), desc(invoicePaymentsTable.id));
  },

  async listForBill(billId: number) {
    return db
      .select()
      .from(billPaymentsTable)
      .where(eq(billPaymentsTable.billId, billId))
      .orderBy(desc(billPaymentsTable.paidAt), desc(billPaymentsTable.id));
  },

  // ── D-4 (2026-09-17): the payment entity and its allocations ────────────
  // `payments` / `payment_allocations` are append-only for the app role (no
  // UPDATE/DELETE grant); a payment's journal entry is numbered from the
  // payment's id, so the id is drawn from the sequence BEFORE the entry is
  // posted and the row is inserted with that id afterwards — one payment,
  // one entry, no update.

  async nextPaymentId(): Promise<number> {
    const r = await db.execute<{ id: string }>(sql`SELECT nextval('payments_id_seq') AS id`);
    return Number(r.rows[0]!.id);
  },

  async nextAllocationId(): Promise<number> {
    const r = await db.execute<{ id: string }>(sql`SELECT nextval('payment_allocations_id_seq') AS id`);
    return Number(r.rows[0]!.id);
  },

  async insertPayment(values: typeof paymentsTable.$inferInsert) {
    const [row] = await db.insert(paymentsTable).values(values).returning();
    return row!;
  },

  async insertAllocation(values: typeof paymentAllocationsTable.$inferInsert) {
    const [row] = await db.insert(paymentAllocationsTable).values(values).returning();
    return row!;
  },

  findPaymentById(id: number) {
    return db.select().from(paymentsTable).where(eq(paymentsTable.id, id)).limit(1);
  },

  /**
   * The payment row, serialised for the rest of this transaction — allocation
   * arithmetic reads it under the lock. A transaction-scoped ADVISORY lock,
   * not `FOR UPDATE`: the app role has no UPDATE privilege on `payments`
   * (append-only), and Postgres requires it for a row lock. Two concurrent
   * allocations of one payment therefore queue here and the second sees the
   * first's rows when it reads the allocated total.
   */
  async lockPayment(id: number) {
    await db.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${"payment:" + id}, 0))`);
    return db.select().from(paymentsTable).where(eq(paymentsTable.id, id)).limit(1);
  },

  findPaymentByIdempotencyKey(key: string) {
    return db.select().from(paymentsTable).where(eq(paymentsTable.idempotencyKey, key)).limit(1);
  },

  /**
   * 🔴 R-8 (G37/G40; lib/idempotency): a request's allocation under its key — scoped to the COMPANY and to the
   * OPERATION (a receipt's allocation or a credit note's application share this table; the same key on each is
   * two different requests).
   */
  findAllocationByIdempotencyKey(key: string, operation: "payment" | "credit_note") {
    return db
      .select()
      .from(paymentAllocationsTable)
      .where(
        and(
          eq(paymentAllocationsTable.idempotencyKey, key),
          companyScoped(paymentAllocationsTable.companyId),
          operation === "payment" ? isNotNull(paymentAllocationsTable.paymentId) : isNotNull(paymentAllocationsTable.creditNoteId),
        ),
      )
      .limit(1);
  },

  /** Policy C: the superseding record that reversed a migrated deposit, if any (repositories/openingReversal.ts is the read-side predicate). */
  findDepositReversal(paymentId: number) {
    return db.select().from(migrationDepositReversalsTable).where(eq(migrationDepositReversalsTable.paymentId, paymentId)).limit(1);
  },

  /**
   * 🔴 19C B1 — ONE PAGE of receipts, newest first, each with its position: the set is `paymentPositionsSql()` over the
   * list's conditions, narrowed by the derived filters, sorted in SQL before the page is cut.
   */
  async listPaymentPage(filter: PaymentListFilter): Promise<{ payment: typeof paymentsTable.$inferSelect; position: PaymentPosition }[]> {
    const { rows } = await db.execute<Record<string, unknown>>(sql`
      SELECT p.* FROM (${paymentPositionsSql(paymentListConditions(filter))}) p
       WHERE ${paymentPositionConditions(filter)}
       ORDER BY p.paid_at DESC, p.payment_id DESC
       LIMIT ${filter.limit} OFFSET ${filter.offset}`);
    const positions = rows.map(toPaymentPosition);
    if (positions.length === 0) return [];
    const found = await db.select().from(paymentsTable).where(inArray(paymentsTable.id, positions.map((p) => p.paymentId)));
    const byId = new Map(found.map((p) => [p.id, p]));
    return positions.flatMap((position) => (byId.has(position.paymentId) ? [{ payment: byId.get(position.paymentId)!, position }] : []));
  },

  /** 19C B1 — the filtered set's count and totals (never the page's): the same SQL and conditions as the page. */
  async paymentListSummary(filter: Omit<PaymentListFilter, "limit" | "offset">) {
    const { rows } = await db.execute<Record<string, string>>(sql`
      SELECT COUNT(*)::int AS total,
             COALESCE(SUM(p.amount), 0) AS amount, COALESCE(SUM(p.allocated), 0) AS allocated,
             COALESCE(SUM(p.refunded), 0) AS refunded, COALESCE(SUM(p.unapplied), 0) AS unapplied
        FROM (${paymentPositionsSql(paymentListConditions(filter))}) p
       WHERE ${paymentPositionConditions(filter)}`);
    const r = rows[0]!;
    return {
      total: Number(r.total),
      totals: { amount: Number(r.amount), allocatedAmount: Number(r.allocated), refundedAmount: Number(r.refunded), unappliedAmount: Number(r.unapplied) },
    };
  },

  // Phase A: an allocation is ACTIVE until a reversal row names it. Readers
  // carry the reversal beside the allocation (history stays visible) and sum
  // only the active ones.

  allocationsOfPayment(paymentId: number) {
    return db
      .select({ alloc: paymentAllocationsTable, reversal: paymentAllocationReversalsTable })
      .from(paymentAllocationsTable)
      .leftJoin(paymentAllocationReversalsTable, eq(paymentAllocationReversalsTable.allocationId, paymentAllocationsTable.id))
      .where(eq(paymentAllocationsTable.paymentId, paymentId))
      .orderBy(paymentAllocationsTable.id);
  },

  allocationsOfCreditNote(creditNoteId: number) {
    return db
      .select({ alloc: paymentAllocationsTable, reversal: paymentAllocationReversalsTable })
      .from(paymentAllocationsTable)
      .leftJoin(paymentAllocationReversalsTable, eq(paymentAllocationReversalsTable.allocationId, paymentAllocationsTable.id))
      .where(eq(paymentAllocationsTable.creditNoteId, creditNoteId))
      .orderBy(paymentAllocationsTable.id);
  },

  /** Every ACTIVE allocation that settled one invoice, with the payment behind it when there is one. */
  allocationsForInvoice(invoiceId: number) {
    return db
      .select({ alloc: paymentAllocationsTable, payment: paymentsTable })
      .from(paymentAllocationsTable)
      .leftJoin(paymentsTable, eq(paymentsTable.id, paymentAllocationsTable.paymentId))
      .leftJoin(paymentAllocationReversalsTable, eq(paymentAllocationReversalsTable.allocationId, paymentAllocationsTable.id))
      .where(and(eq(paymentAllocationsTable.invoiceId, invoiceId), isNull(paymentAllocationReversalsTable.id)))
      .orderBy(paymentAllocationsTable.id);
  },

  /** One allocation with its reversal (if any) — the unallocation path's read. */
  findAllocation(id: number) {
    return db
      .select({ alloc: paymentAllocationsTable, reversal: paymentAllocationReversalsTable })
      .from(paymentAllocationsTable)
      .leftJoin(paymentAllocationReversalsTable, eq(paymentAllocationReversalsTable.allocationId, paymentAllocationsTable.id))
      .where(eq(paymentAllocationsTable.id, id))
      .limit(1);
  },

  /** An ACTIVE allocation already linking this source to this invoice, if any (one active per pair — enforced under the source lock). */
  activeAllocationFor(source: { paymentId?: number; creditNoteId?: number }, invoiceId: number) {
    return db
      .select({ id: paymentAllocationsTable.id })
      .from(paymentAllocationsTable)
      .leftJoin(paymentAllocationReversalsTable, eq(paymentAllocationReversalsTable.allocationId, paymentAllocationsTable.id))
      .where(
        and(
          source.paymentId != null ? eq(paymentAllocationsTable.paymentId, source.paymentId) : eq(paymentAllocationsTable.creditNoteId, source.creditNoteId!),
          eq(paymentAllocationsTable.invoiceId, invoiceId),
          isNull(paymentAllocationReversalsTable.id),
        ),
      )
      .limit(1);
  },

  async insertReversal(values: typeof paymentAllocationReversalsTable.$inferInsert) {
    const [row] = await db.insert(paymentAllocationReversalsTable).values(values).returning();
    return row!;
  },

  async nextReversalId(): Promise<number> {
    const r = await db.execute<{ id: string }>(sql`SELECT nextval('payment_allocation_reversals_id_seq') AS id`);
    return Number(r.rows[0]!.id);
  },

  findReversalByIdempotencyKey(key: string) {
    return db.select().from(paymentAllocationReversalsTable).where(eq(paymentAllocationReversalsTable.idempotencyKey, key)).limit(1);
  },

  /** Σ ACTIVE allocations per payment — the unapplied remainder is `amount − this − refunds`. */
  async allocatedTotals(paymentIds: number[]): Promise<Map<number, number>> {
    if (paymentIds.length === 0) return new Map();
    const rows = await db
      .select({ paymentId: paymentAllocationsTable.paymentId, total: sql<string>`sum(${paymentAllocationsTable.amount})` })
      .from(paymentAllocationsTable)
      .leftJoin(paymentAllocationReversalsTable, eq(paymentAllocationReversalsTable.allocationId, paymentAllocationsTable.id))
      .where(and(isNotNull(paymentAllocationsTable.paymentId), inArray(paymentAllocationsTable.paymentId, paymentIds), isNull(paymentAllocationReversalsTable.id)))
      .groupBy(paymentAllocationsTable.paymentId);
    return new Map(rows.map((r) => [r.paymentId as number, Number(r.total)]));
  },

  // ── Phase C: refunds ────────────────────────────────────────────────────
  async nextRefundId(): Promise<number> {
    const r = await db.execute<{ id: string }>(sql`SELECT nextval('customer_refunds_id_seq') AS id`);
    return Number(r.rows[0]!.id);
  },

  async insertRefund(values: typeof customerRefundsTable.$inferInsert) {
    const [row] = await db.insert(customerRefundsTable).values(values).returning();
    return row!;
  },

  findRefundById(id: number) {
    return db.select().from(customerRefundsTable).where(eq(customerRefundsTable.id, id)).limit(1);
  },

  /** 🔴 R-8: a refund under its key, company-scoped. */
  findRefundByIdempotencyKey(key: string) {
    return db
      .select()
      .from(customerRefundsTable)
      .where(and(eq(customerRefundsTable.idempotencyKey, key), companyScoped(customerRefundsTable.companyId)))
      .limit(1);
  },

  listRefunds(filter: { customerId?: number; limit: number; offset: number }) {
    return db
      .select()
      .from(customerRefundsTable)
      .where(refundListConditions(filter))
      .orderBy(desc(customerRefundsTable.refundedAt), desc(customerRefundsTable.id))
      .limit(filter.limit)
      .offset(filter.offset);
  },

  /** 19C B1 — the refunds' count and total over the filtered set (the rows' own predicate). */
  async refundListSummary(filter: { customerId?: number }) {
    const [row] = await db
      .select({ total: sql<number>`count(*)::int`, amount: sql<string>`coalesce(sum(${customerRefundsTable.amount}), 0)` })
      .from(customerRefundsTable)
      .where(refundListConditions(filter));
    return { total: Number(row?.total ?? 0), totals: { amount: Number(row?.amount ?? 0) } };
  },

  /** Σ refunded out of one receipt's deposit, or out of one credit note's balance. */
  async refundedFrom(source: { paymentId?: number; creditNoteId?: number }): Promise<number> {
    const rows = await db
      .select({ total: sql<string>`coalesce(sum(${customerRefundsTable.amount}), 0)` })
      .from(customerRefundsTable)
      .where(source.paymentId != null ? eq(customerRefundsTable.paymentId, source.paymentId) : eq(customerRefundsTable.creditNoteId, source.creditNoteId!));
    return Number(rows[0]?.total ?? 0);
  },

  // ── AP-1 (2026-09-20): deposit classification — a dated statement, latest current ──
  async insertClassification(values: typeof paymentClassificationsTable.$inferInsert) {
    const [row] = await db.insert(paymentClassificationsTable).values(values).returning();
    return row!;
  },

  findClassificationByIdempotencyKey(key: string) {
    return db.select().from(paymentClassificationsTable).where(eq(paymentClassificationsTable.idempotencyKey, key)).limit(1);
  },

  /** The CURRENT classification of each payment — the newest row per payment (one grouped query, never N+1). */
  async latestClassifications(paymentIds: number[]): Promise<Map<number, typeof paymentClassificationsTable.$inferSelect>> {
    if (paymentIds.length === 0) return new Map();
    const rows = await db
      .selectDistinctOn([paymentClassificationsTable.paymentId])
      .from(paymentClassificationsTable)
      .where(inArray(paymentClassificationsTable.paymentId, paymentIds))
      .orderBy(paymentClassificationsTable.paymentId, desc(paymentClassificationsTable.id));
    return new Map(rows.map((r) => [r.paymentId, r]));
  },

  /** Every classification row of one payment, oldest first — the history the detail card shows. */
  classificationHistory(paymentId: number) {
    return db.select().from(paymentClassificationsTable).where(eq(paymentClassificationsTable.paymentId, paymentId)).orderBy(paymentClassificationsTable.id);
  },

  /**
   * Σ allocations FOLDED into the receipt's own entry (journal_entry_id NULL,
   * made at receipt) — a receipt whose whole amount was allocated on arrival
   * was never a deposit and has nothing to classify.
   */
  async allocatedAtReceipt(paymentId: number): Promise<number> {
    const rows = await db
      .select({ total: sql<string>`coalesce(sum(${paymentAllocationsTable.amount}), 0)` })
      .from(paymentAllocationsTable)
      .where(and(eq(paymentAllocationsTable.paymentId, paymentId), isNull(paymentAllocationsTable.journalEntryId)));
    return Number(rows[0]?.total ?? 0);
  },

  /**
   * AP-1 — the deposits held: every LIVE receipt (direction in, a customer,
   * not a reversed opening deposit) received on or before `asOf` whose
   * unapplied remainder (amount − ACTIVE allocations − deposit refunds) is
   * still positive NOW, with its current classification and, for a migrated
   * deposit, the VAT position the migration recorded. One query, company-
   * scoped in the query layer as well as by RLS (N1). The service turns the
   * rows into review states; this reads facts only.
   */
  async depositsHeld(filter: { asOf: string; customerId?: number }) {
    const custFilter = filter.customerId != null ? sql`AND p.customer_id = ${filter.customerId}` : sql``;
    const r = await db.execute<{
      payment_id: number; customer_id: number; customer_name: string; customer_name_ar: string | null; paid_at: string; amount: string;
      unapplied: string; reference: string | null; source: string; classification: string | null; vat_category: string | null;
      classified_at: string | null; migration_vat_position: string | null;
    }>(sql`
      WITH allocs AS (
        SELECT a.payment_id, sum(a.amount::numeric) AS allocated
          FROM payment_allocations a
          LEFT JOIN payment_allocation_reversals r ON r.allocation_id = a.id
         WHERE a.payment_id IS NOT NULL AND r.id IS NULL
         GROUP BY a.payment_id),
      refunds AS (
        SELECT f.payment_id, sum(f.amount::numeric) AS refunded
          FROM customer_refunds f WHERE f.origin = 'deposit' GROUP BY f.payment_id),
      latest AS (
        SELECT DISTINCT ON (c.payment_id) c.payment_id, c.classification, c.vat_category, c.created_at
          FROM payment_classifications c ORDER BY c.payment_id, c.id DESC)
      SELECT p.id AS payment_id, p.customer_id, cu.name AS customer_name, cu.name_ar AS customer_name_ar, p.paid_at::text AS paid_at,
             p.amount::text AS amount,
             (p.amount::numeric - coalesce(al.allocated, 0) - coalesce(rf.refunded, 0))::text AS unapplied,
             p.reference, p.source, l.classification, l.vat_category, l.created_at::text AS classified_at,
             ma.vat_position AS migration_vat_position
        FROM payments p
        JOIN customers cu ON cu.id = p.customer_id
        LEFT JOIN allocs al ON al.payment_id = p.id
        LEFT JOIN refunds rf ON rf.payment_id = p.id
        LEFT JOIN latest l ON l.payment_id = p.id
        LEFT JOIN migration_advances ma ON ma.id = p.migration_advance_id
       WHERE p.direction = 'in' AND p.customer_id IS NOT NULL
         AND p.company_id::text = current_setting('app.current_company_id', true)
         AND ${paymentNotReversedSql("p")}
         AND p.paid_at <= ${filter.asOf}::date
         AND (p.amount::numeric - coalesce(al.allocated, 0) - coalesce(rf.refunded, 0)) > 0.005
         ${custFilter}
       ORDER BY p.paid_at, p.id`);
    return r.rows;
  },
};

/** Kept beside the payments repository so the two caches have one writer set. */
export const invoiceSettlementRepository = {
  /** The invoices, locked FOR UPDATE — every outstanding-balance check and cache write happens under this lock. */
  lockInvoices(ids: number[]) {
    if (ids.length === 0) return Promise.resolve([] as (typeof invoicesTable.$inferSelect)[]);
    return db.select().from(invoicesTable).where(inArray(invoicesTable.id, ids)).for("update");
  },

  /** paid_amount / credited_amount are CACHES of Σ allocations, written only here and asserted equal by the invariants test. */
  async bumpSettled(invoiceId: number, delta: { paid?: number; credited?: number }, paidAt?: string, status?: string) {
    const [row] = await db
      .update(invoicesTable)
      .set({
        ...(delta.paid ? { paidAmount: sql`coalesce(${invoicesTable.paidAmount}, 0) + ${delta.paid.toFixed(2)}::numeric` } : {}),
        ...(delta.credited ? { creditedAmount: sql`${invoicesTable.creditedAmount} + ${delta.credited.toFixed(2)}::numeric` } : {}),
        ...(paidAt ? { paidAt } : {}),
        ...(status ? { status } : {}),
      })
      .where(eq(invoicesTable.id, invoiceId))
      .returning();
    return row!;
  },
};
