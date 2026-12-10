/** Purchase orders repository (M21.3) — tenant-scoped via RLS. */
import {
  db,
  purchaseOrdersTable,
  purchaseOrderItemsTable,
  purchaseOrderConversionsTable,
  purchaseOrderConversionItemsTable,
  billsTable,
  vendorsTable,
} from "@workspace/db";
import { and, desc, eq, gte, inArray, lte, or, sql } from "drizzle-orm";
import { DEFAULT_PAGE } from "../lib/httpParams";
import { searchPattern } from "@workspace/shared";
import { searchMatches } from "./search";
import {
  purchaseOrderPositionsSql,
  toPurchaseOrderPosition,
  type PurchaseOrderBillingState,
  type PurchaseOrderPosition,
} from "./purchaseOrderPosition";

export interface PurchaseOrderListFilter {
  status?: string;
  vendorId?: number;
  outcome?: "live" | "cancelled" | "closed";
  /** Derived from the conversion rows, never stored — see `CONVERTED`. */
  converted?: boolean;
  /** 19C B1: the order number, and the supplier's name and Arabic name (the one search rule). */
  search?: string;
  /** 19C B1: inclusive bounds on the order date. */
  dateFrom?: string;
  dateTo?: string;
  /** 19C B1: each row's `billingState`, from `purchaseOrderPositionsSql()` — the same expression the row reads. */
  billingState?: PurchaseOrderBillingState;
  /** 19C B1: each row's `expired` — its valid-until day is before `today`. */
  expired?: boolean;
  /** The business day `expired` is measured against; the service passes the one the rows' `expired` uses. */
  today?: string;
  limit?: number;
  offset?: number;
}

/**
 * "Has been billed, in whole or in part" — the purchase-order twin of the
 * quotation `CONVERTED` predicate, and derived for the same reason: the
 * conversion axis is deliberately not a column, because one status string
 * cannot say "approved AND partially billed".
 */
const CONVERTED = sql`EXISTS (
  SELECT 1 FROM purchase_order_conversions pc
  WHERE pc.purchase_order_id = ${purchaseOrdersTable.id}
)`;

/**
 * The presenter's `expired` (`!!validUntil && validUntil < today`), as SQL: an empty valid-until is no day, and the
 * comparison is bytewise (`COLLATE "C"`), as the presenter's string comparison is.
 */
const expiredSql = (today: string) =>
  sql`(${purchaseOrdersTable.validUntil} IS NOT NULL AND ${purchaseOrdersTable.validUntil} <> '' AND ${purchaseOrdersTable.validUntil} COLLATE "C" < ${today} COLLATE "C")`;

/**
 * One predicate for the rows, the count AND the totals — so they cannot describe different sets (19C B1, #433's
 * pattern). A condition that reads another table is an uncorrelated IN, never a join: `list` joins the supplier and
 * the totals join the positions, and a condition needing either join would make one of them describe another set.
 */
function purchaseOrderListConditions(filter: PurchaseOrderListFilter) {
  const conditions = [];
  if (filter.converted) conditions.push(CONVERTED);
  if (filter.status) conditions.push(eq(purchaseOrdersTable.status, filter.status));
  if (filter.vendorId) conditions.push(eq(purchaseOrdersTable.vendorId, filter.vendorId));
  if (filter.outcome === "live") conditions.push(sql`${purchaseOrdersTable.outcome} IS NULL`);
  else if (filter.outcome) conditions.push(eq(purchaseOrdersTable.outcome, filter.outcome));
  if (filter.dateFrom) conditions.push(gte(purchaseOrdersTable.date, filter.dateFrom));
  if (filter.dateTo) conditions.push(lte(purchaseOrdersTable.date, filter.dateTo));
  // the supplier's names through an uncorrelated IN over suppliers — the invoices list's customer search, on the
  // purchase side
  if (searchPattern(filter.search)) {
    const vendorIds = db.select({ id: vendorsTable.id }).from(vendorsTable)
      .where(searchMatches(filter.search, vendorsTable.name, vendorsTable.nameAr));
    conditions.push(or(searchMatches(filter.search, purchaseOrdersTable.orderNumber), inArray(purchaseOrdersTable.vendorId, vendorIds)));
  }
  if (filter.billingState) {
    conditions.push(sql`${purchaseOrdersTable.id} IN (
      SELECT pos.purchase_order_id FROM (${purchaseOrderPositionsSql()}) pos WHERE pos.billing_state = ${filter.billingState})`);
  }
  if (filter.expired !== undefined) {
    if (!filter.today) throw new Error("purchaseOrderListConditions: `expired` needs the day it is measured against");
    conditions.push(filter.expired ? expiredSql(filter.today) : sql`NOT ${expiredSql(filter.today)}`);
  }
  return conditions.length > 0 ? and(...conditions) : undefined;
}

export const purchaseOrdersRepository = {
  list(filter: PurchaseOrderListFilter) {
    return db
      .select({ po: purchaseOrdersTable, vendor: vendorsTable })
      .from(purchaseOrdersTable)
      .leftJoin(vendorsTable, eq(purchaseOrdersTable.vendorId, vendorsTable.id))
      .where(purchaseOrderListConditions(filter))
      .orderBy(desc(purchaseOrdersTable.date), desc(purchaseOrdersTable.id))
      .limit(filter.limit ?? DEFAULT_PAGE)
      .offset(filter.offset ?? 0);
  },

  /** Rows matching the filter — not rows on this page. */
  async listCount(filter: PurchaseOrderListFilter) {
    const [row] = await db
      .select({ total: sql<number>`count(*)::int` })
      .from(purchaseOrdersTable)
      .where(purchaseOrderListConditions(filter));
    return Number(row?.total ?? 0);
  },

  /**
   * 19C B1 — the set-wide totals: over every order matching the filter, never the page. Each is the sum of the rows'
   * field of the same name, from the same position SQL the rows read.
   */
  async listTotals(filter: PurchaseOrderListFilter): Promise<{ total: number; billedAmount: number; leftToBill: number }> {
    const where = purchaseOrderListConditions(filter);
    const { rows } = await db.execute<{ total: string; billed_amount: string; left_to_bill: string }>(sql`
      SELECT COALESCE(SUM(purchase_orders.total::numeric), 0) AS total,
             COALESCE(SUM(pos.billed_amount), 0) AS billed_amount,
             COALESCE(SUM(pos.left_to_bill), 0) AS left_to_bill
        FROM purchase_orders
        JOIN (${purchaseOrderPositionsSql()}) pos ON pos.purchase_order_id = purchase_orders.id
       ${where ? sql`WHERE ${where}` : sql``}`);
    const r = rows[0];
    return { total: Number(r?.total ?? 0), billedAmount: Number(r?.billed_amount ?? 0), leftToBill: Number(r?.left_to_bill ?? 0) };
  },

  /** 19C B1 — the positions of these orders (a page's, or one for the detail and the approval snapshot). */
  async positionsFor(ids: number[]): Promise<Map<number, PurchaseOrderPosition>> {
    if (ids.length === 0) return new Map();
    const { rows } = await db.execute<Record<string, unknown>>(sql`
      SELECT * FROM (${purchaseOrderPositionsSql()}) pos
       WHERE pos.purchase_order_id IN (${sql.join(ids.map((id) => sql`${id}`), sql`, `)})`);
    return new Map(rows.map((r) => {
      const p = toPurchaseOrderPosition(r);
      return [p.purchaseOrderId, p];
    }));
  },

  findWithVendor(id: number) {
    return db
      .select({ po: purchaseOrdersTable, vendor: vendorsTable })
      .from(purchaseOrdersTable)
      .leftJoin(vendorsTable, eq(purchaseOrdersTable.vendorId, vendorsTable.id))
      .where(eq(purchaseOrdersTable.id, id))
      .limit(1);
  },

  findById(id: number) {
    return db.select().from(purchaseOrdersTable).where(eq(purchaseOrdersTable.id, id)).limit(1);
  },

  itemsByOrder(id: number) {
    return db
      .select()
      .from(purchaseOrderItemsTable)
      .where(eq(purchaseOrderItemsTable.purchaseOrderId, id))
      .orderBy(purchaseOrderItemsTable.id);
  },

  /** `PO-{YYYY}-{NNNN}`. The unique index is the guarantee; this is the allocator. */
  async nextNumber(date: string): Promise<string> {
    const year = date.slice(0, 4);
    const [row] = await db
      .select({
        maxSeq: sql<number>`COALESCE(MAX(NULLIF(regexp_replace(${purchaseOrdersTable.orderNumber}, '^.*-', ''), '')::int), 0)`,
      })
      .from(purchaseOrdersTable)
      .where(
        and(
          sql`${purchaseOrdersTable.companyId} = (nullif(current_setting('app.current_company_id', true), ''))::uuid`,
          sql`${purchaseOrdersTable.orderNumber} ~ ${`^PO-${year}-[0-9]+$`}`,
        ),
      );
    return `PO-${year}-${String(Number(row?.maxSeq ?? 0) + 1).padStart(4, "0")}`;
  },

  /**
   * Allocate a bill number for a converted PO.
   *
   * 🔴 Note the difference from the invoice side: a bill number is normally
   * the SUPPLIER'S reference, and `bills.vendor_reference` exists for exactly
   * that. This allocates our own internal `BILL-{YYYY}-{NNNN}` only when the
   * caller supplies nothing, so a supplier's own number always wins.
   */
  async nextBillNumber(date: string): Promise<string> {
    const year = date.slice(0, 4);
    const [row] = await db
      .select({
        maxSeq: sql<number>`COALESCE(MAX(NULLIF(regexp_replace(${billsTable.billNumber}, '^.*-', ''), '')::int), 0)`,
      })
      .from(billsTable)
      .where(
        and(
          sql`${billsTable.companyId} = (nullif(current_setting('app.current_company_id', true), ''))::uuid`,
          sql`${billsTable.billNumber} ~ ${`^BILL-${year}-[0-9]+$`}`,
        ),
      );
    return `BILL-${year}-${String(Number(row?.maxSeq ?? 0) + 1).padStart(4, "0")}`;
  },

  /**
   * BILLED quantity per line, derived by SUM. Never a stored column — see the
   * schema header. Note the name: billed, not received. We have no goods
   * receipt and cannot claim to know what arrived.
   */
  async billedQuantities(purchaseOrderId: number): Promise<Map<number, number>> {
    const rows = await db
      .select({
        purchaseOrderItemId: purchaseOrderConversionItemsTable.purchaseOrderItemId,
        qty: sql<string>`SUM(${purchaseOrderConversionItemsTable.quantity})`,
      })
      .from(purchaseOrderConversionItemsTable)
      .innerJoin(
        purchaseOrderConversionsTable,
        eq(purchaseOrderConversionItemsTable.conversionId, purchaseOrderConversionsTable.id),
      )
      .where(eq(purchaseOrderConversionsTable.purchaseOrderId, purchaseOrderId))
      .groupBy(purchaseOrderConversionItemsTable.purchaseOrderItemId);
    return new Map(rows.map((r) => [r.purchaseOrderItemId, Number(r.qty)]));
  },

  /**
   * Every billed line with the price the supplier actually charged — the raw
   * material for the price-variance view. Returned per EVENT rather than
   * aggregated, because "they billed 10 at 100 then 5 at 120" is the fact a
   * buyer wants, and an average would hide it.
   */
  billedLines(purchaseOrderId: number) {
    return db
      .select({
        conversionId: purchaseOrderConversionItemsTable.conversionId,
        purchaseOrderItemId: purchaseOrderConversionItemsTable.purchaseOrderItemId,
        quantity: purchaseOrderConversionItemsTable.quantity,
        unitPrice: purchaseOrderConversionItemsTable.unitPrice,
        billedOn: purchaseOrderConversionsTable.billedOn,
      })
      .from(purchaseOrderConversionItemsTable)
      .innerJoin(
        purchaseOrderConversionsTable,
        eq(purchaseOrderConversionItemsTable.conversionId, purchaseOrderConversionsTable.id),
      )
      .where(eq(purchaseOrderConversionsTable.purchaseOrderId, purchaseOrderId));
  },

  conversions(purchaseOrderId: number) {
    return db
      .select({ conv: purchaseOrderConversionsTable, bill: billsTable })
      .from(purchaseOrderConversionsTable)
      .leftJoin(billsTable, eq(purchaseOrderConversionsTable.billId, billsTable.id))
      .where(eq(purchaseOrderConversionsTable.purchaseOrderId, purchaseOrderId))
      .orderBy(purchaseOrderConversionsTable.billedOn, purchaseOrderConversionsTable.id);
  },

  async hasConversions(purchaseOrderId: number): Promise<boolean> {
    const [row] = await db
      .select({ n: sql<number>`COUNT(*)::int` })
      .from(purchaseOrderConversionsTable)
      .where(eq(purchaseOrderConversionsTable.purchaseOrderId, purchaseOrderId));
    return Number(row?.n ?? 0) > 0;
  },

  insert(values: typeof purchaseOrdersTable.$inferInsert) {
    return db.insert(purchaseOrdersTable).values(values).returning();
  },

  insertItems(values: (typeof purchaseOrderItemsTable.$inferInsert)[]) {
    if (values.length === 0) return Promise.resolve([]);
    return db.insert(purchaseOrderItemsTable).values(values).returning();
  },

  update(id: number, values: Partial<typeof purchaseOrdersTable.$inferInsert>) {
    return db.update(purchaseOrdersTable).set(values).where(eq(purchaseOrdersTable.id, id)).returning();
  },

  /**
   * 🔴 Phase 18 (2.4) — an approval transition applied only while the order is
   * still in `status`, the state the engine checked (compare-and-set). Returns
   * no row when another request moved, approved or removed it first.
   */
  updateIfStatus(id: number, status: string, values: Partial<typeof purchaseOrdersTable.$inferInsert>) {
    return db.update(purchaseOrdersTable).set(values).where(and(eq(purchaseOrdersTable.id, id), eq(purchaseOrdersTable.status, status))).returning();
  },

  /**
   * 🔴 Phase 18 (2.4) — an edit, applied only while the order is still
   * editable: not in the approver's queue and with no outcome. Returns no row
   * when a submit (or an outcome) committed after the edit's own check.
   */
  updateEditable(id: number, values: Partial<typeof purchaseOrdersTable.$inferInsert>) {
    return db.update(purchaseOrdersTable).set(values)
      // H-17 (DR-17; register §11.71): an APPROVED order is not written either — at the write, so a race cannot edit it
      .where(and(eq(purchaseOrdersTable.id, id), sql`${purchaseOrdersTable.status} NOT IN ('submitted', 'approved')`, sql`${purchaseOrdersTable.outcome} IS NULL`)).returning();
  },

  /** 🔴 Phase 18 (2.4) — the order's row lock, taken before a removal decides anything. */
  async lockForUpdate(id: number) {
    const { rows } = await db.execute<{ id: number }>(sql`SELECT id FROM purchase_orders WHERE id = ${id} FOR UPDATE`);
    return rows.length > 0;
  },

  /** 🔴 Phase 18 (2.4) — removed only while still in `status` (its lines cascade on the FK). */
  removeIfStatus(id: number, status: string) {
    return db.delete(purchaseOrdersTable).where(and(eq(purchaseOrdersTable.id, id), eq(purchaseOrdersTable.status, status))).returning({ id: purchaseOrdersTable.id });
  },

  updateItem(id: number, values: Partial<typeof purchaseOrderItemsTable.$inferInsert>) {
    return db.update(purchaseOrderItemsTable).set(values).where(eq(purchaseOrderItemsTable.id, id)).returning();
  },

  /** Targeted delete — ids must stay stable so conversion rows keep pointing at the right line. */
  deleteItemsByIds(ids: number[]) {
    if (ids.length === 0) return Promise.resolve([]);
    return db.delete(purchaseOrderItemsTable).where(inArray(purchaseOrderItemsTable.id, ids)).returning();
  },

  deleteItems(purchaseOrderId: number) {
    return db.delete(purchaseOrderItemsTable).where(eq(purchaseOrderItemsTable.purchaseOrderId, purchaseOrderId));
  },

  delete(id: number) {
    return db.delete(purchaseOrdersTable).where(eq(purchaseOrdersTable.id, id));
  },

  insertConversion(values: typeof purchaseOrderConversionsTable.$inferInsert) {
    return db.insert(purchaseOrderConversionsTable).values(values).returning();
  },

  insertConversionItems(values: (typeof purchaseOrderConversionItemsTable.$inferInsert)[]) {
    return db.insert(purchaseOrderConversionItemsTable).values(values).returning();
  },
};
