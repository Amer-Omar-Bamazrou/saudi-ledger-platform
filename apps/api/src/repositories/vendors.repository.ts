/** Vendors repository — all vendor/AP data access (tenant-scoped via RLS). */
import { db, vendorsTable } from "@workspace/db";
import { and, eq, inArray, sql, type SQL } from "drizzle-orm";
import { searchMatches } from "./search";
import { DEFAULT_PAGE } from "../lib/httpParams";
import { billIsPayableSql, billLivePaidBySubledgerSql, billOpenNotYetDueSql, billOutstandingSql, billOverdueSql, billSignSql } from "./billPosition";
import { billNotReversedSql } from "./openingReversal";

/**
 * 🔴 PHASE 11 PART 2 — what a vendor was billed and paid, from `billPosition`.
 *
 *   totalBilled = Σ signed totals — a CREDIT note reduces it (it is the
 *                 supplier crediting us, not a charge);
 *   totalPaid   = Σ over bills/debit notes of money that settled them: the
 *                 legacy `paid_amount` AND live AP-subledger allocations from
 *                 a PAYMENT (an advance applied is money paid earlier);
 *   balance     = totalBilled − totalPaid — what AP carries for the vendor in
 *                 the GL.
 *
 * A credit note's APPLICATION is deliberately not in totalPaid: its effect is
 * already in totalBilled as the note's negative total, and counting the
 * application too would reduce the balance twice for one note.
 */
/**
 * 🔴 19C B1 (#52/#53): ONE per-supplier position, as SQL, read by the list (its sort and its rows' figures), its totals and
 * the detail — it replaces `vendorBalances`, which the list matched in memory against every supplier's balance. (Why it
 * exists at all: the Vendors page once showed "Total AP" 0.00 because the list returned the vendor row with no balance
 * column — the customer defect on the payable half. The sign case — a credit note — comes from `billPosition`.)
 * One row per supplier (zeros where it has nothing):
 *   total_billed, total_paid, balance (= billed − paid), bill_count — as above, over bills in the books;
 *   overdue_amount      — Σ what its bills past due still owe (`billOverdueSql`, the bill list's own rule);
 *   oldest_overdue_days — days since the due date of the oldest of them (null when none is overdue);
 *   next_due_date       — the nearest due date among its open bills not yet due (null when none);
 *   open_po_amount      — Σ over its APPROVED, LIVE purchase orders of what is left to bill: each line's total (VAT
 *                         included, at the order's price) × the share of its quantity not yet billed. The one definition
 *                         of "left to bill" (batch 3's purchase-order list reads it too).
 */
/**
 * The session's company, stated in the SQL (not left to RLS's company arm alone): a supplier is organisation-wide, its
 * bills and orders are one company's (N1). The same condition the bank-reconciliation repositories use.
 */
const inCompany = (alias: string): SQL => sql.raw(`${alias}.company_id::text = current_setting('app.current_company_id', true)`);

export function vendorPositionsSql(): SQL {
  return sql`
    WITH b AS (
      SELECT bl.vendor_id,
             COALESCE(SUM(${billSignSql("bl")} * bl.total::numeric), 0) AS total_billed,
             COALESCE(SUM(CASE WHEN ${billIsPayableSql("bl")}
               THEN COALESCE(bl.paid_amount::numeric, 0) + ${billLivePaidBySubledgerSql("bl")} ELSE 0 END), 0) AS total_paid,
             COUNT(*)::int AS bill_count,
             COALESCE(SUM(CASE WHEN ${billOverdueSql("bl")} THEN ${billOutstandingSql("bl")} ELSE 0 END), 0) AS overdue_amount,
             MIN(CASE WHEN ${billOverdueSql("bl")} THEN COALESCE(NULLIF(bl.due_date, ''), bl.date)::date END) AS oldest_overdue_due,
             MIN(CASE WHEN ${billOpenNotYetDueSql("bl")} THEN COALESCE(NULLIF(bl.due_date, ''), bl.date)::date END) AS next_due_date
        FROM bills bl
       WHERE bl.status NOT IN ('draft', 'submitted') AND ${billNotReversedSql("bl")} AND bl.vendor_id IS NOT NULL AND ${inCompany("bl")}
       GROUP BY bl.vendor_id),
    billed_qty AS (
      SELECT ci.purchase_order_item_id, SUM(ci.quantity::numeric) AS qty
        FROM purchase_order_conversion_items ci
       GROUP BY ci.purchase_order_item_id),
    po AS (
      SELECT o.vendor_id,
             COALESCE(SUM(round(i.total::numeric * GREATEST(i.quantity::numeric - COALESCE(q.qty, 0), 0) / NULLIF(i.quantity::numeric, 0), 2)), 0) AS open_po_amount
        FROM purchase_orders o
        JOIN purchase_order_items i ON i.purchase_order_id = o.id
        LEFT JOIN billed_qty q ON q.purchase_order_item_id = i.id
       WHERE o.status = 'approved' AND o.outcome IS NULL AND o.vendor_id IS NOT NULL AND ${inCompany("o")}
       GROUP BY o.vendor_id)
    SELECT vendors.id AS vendor_id,
           COALESCE(b.total_billed, 0) AS total_billed,
           COALESCE(b.total_paid, 0) AS total_paid,
           COALESCE(b.total_billed, 0) - COALESCE(b.total_paid, 0) AS balance,
           COALESCE(b.bill_count, 0) AS bill_count,
           COALESCE(b.overdue_amount, 0) AS overdue_amount,
           (CURRENT_DATE - b.oldest_overdue_due) AS oldest_overdue_days,
           b.next_due_date::text AS next_due_date,
           COALESCE(po.open_po_amount, 0) AS open_po_amount
      FROM vendors
      LEFT JOIN b ON b.vendor_id = vendors.id
      LEFT JOIN po ON po.vendor_id = vendors.id`;
}

export type VendorPositionRow = {
  vendorId: number; totalBilled: number; totalPaid: number; balance: number; billCount: number;
  overdueAmount: number; oldestOverdueDays: number | null; nextDueDate: string | null; openPoAmount: number;
};

/** 19C B1 (#53): what the list may be sorted by. */
export const VENDOR_SORTS = ["name", "balance", "overdue"] as const;
export type VendorSort = (typeof VENDOR_SORTS)[number];
/** The SQL each sort key orders by (a fixed map: no user text ever reaches ORDER BY). */
const SORT_BY: Record<VendorSort, SQL> = { name: sql`vendors.name`, balance: sql`pos.balance`, overdue: sql`pos.overdue_amount` };

export interface VendorListFilter {
  search?: string;
  isActive?: boolean;
  /** 19B S2b: the treaty-relief and contract pickers offer non-residents only. */
  residency?: "resident" | "non_resident" | "unknown";
  sort?: VendorSort;
  /** Omitted: ascending for the name, descending (the largest first) for a figure. */
  dir?: "asc" | "desc";
  limit?: number;
  offset?: number;
}

/** One predicate for the rows AND the count — so they cannot describe different sets. */
function vendorListConditions(filter: VendorListFilter) {
  const conditions = [];
  const match = searchMatches(filter.search, vendorsTable.name, vendorsTable.nameAr);
  if (match) conditions.push(match);
  if (filter.isActive !== undefined) conditions.push(eq(vendorsTable.isActive, filter.isActive));
  if (filter.residency !== undefined) conditions.push(eq(vendorsTable.residency, filter.residency));
  return conditions.length > 0 ? and(...conditions) : undefined;
}

/**
 * 🔴 Drafts and submitted bills are NOT in the books, so they are not in a
 * vendor's balance either — the customer twin of this rule was fixed in M12.1b
 * and the vendor side was left as it was, so a draft bill has been inflating
 * every vendor balance ever since. "Green fixes the case, not the class" (§3),
 * found by building the two sides in one pass.
 */
// (the rule is `vendorPositionsSql()`'s `WHERE bl.status NOT IN ('draft', 'submitted')`)

export const vendorsRepository = {
  /**
   * A PAGE, sorted in SQL BEFORE the page is cut (19C B1 #53): the ids are ordered by the chosen key over the whole
   * filtered set — the name, or a figure of the supplier's position (`vendorPositionsSql()`, joined once) — then cut,
   * then the rows are read in that order. Ties fall back to the name, then the id, so every page is stable.
   */
  async list(filter: VendorListFilter) {
    const key = filter.sort ?? "name";
    const dir = sql.raw((filter.dir ?? (key === "name" ? "asc" : "desc")) === "asc" ? "ASC" : "DESC");
    const where = vendorListConditions(filter);
    const { rows } = await db.execute<{ id: number }>(sql`
      SELECT vendors.id
        FROM vendors
        JOIN (${vendorPositionsSql()}) pos ON pos.vendor_id = vendors.id
       ${where ? sql`WHERE ${where}` : sql``}
       ORDER BY ${SORT_BY[key]} ${dir}, vendors.name ASC, vendors.id ASC
       LIMIT ${filter.limit ?? DEFAULT_PAGE} OFFSET ${filter.offset ?? 0}`);
    const ids = rows.map((r) => Number(r.id));
    if (ids.length === 0) return [];
    const found = await db.select().from(vendorsTable).where(inArray(vendorsTable.id, ids));
    const byId = new Map(found.map((v) => [v.id, v]));
    return ids.flatMap((id) => (byId.has(id) ? [byId.get(id)!] : []));
  },

  /** The positions of these suppliers (the page's, or one for the detail) — the same SQL the list sorts by. */
  async positionsFor(ids: number[]): Promise<VendorPositionRow[]> {
    if (ids.length === 0) return [];
    const { rows } = await db.execute<Record<string, string | number | null>>(sql`
      SELECT * FROM (${vendorPositionsSql()}) pos WHERE pos.vendor_id IN (${sql.join(ids.map((id) => sql`${id}`), sql`, `)})`);
    return rows.map((r) => ({
      vendorId: Number(r.vendor_id), totalBilled: Number(r.total_billed), totalPaid: Number(r.total_paid),
      balance: Number(r.balance), billCount: Number(r.bill_count), overdueAmount: Number(r.overdue_amount),
      oldestOverdueDays: r.oldest_overdue_days == null ? null : Number(r.oldest_overdue_days),
      nextDueDate: r.next_due_date == null ? null : String(r.next_due_date), openPoAmount: Number(r.open_po_amount),
    }));
  },

  /** Rows matching the filter — not rows on this page. */
  /**
   * 🔴 19B S2b (v4 D9 (a)): a PICKER's rows — id, name, Arabic name and VAT number only, never a contact, identity or
   * bank field, for every role. The list's own predicate and order, so the picker offers the set the list would.
   */
  picker(filter: VendorListFilter) {
    return db
      .select({ id: vendorsTable.id, name: vendorsTable.name, nameAr: vendorsTable.nameAr, taxNumber: vendorsTable.taxNumber })
      .from(vendorsTable)
      .where(vendorListConditions(filter))
      .orderBy(vendorsTable.name)
      .limit(filter.limit ?? DEFAULT_PAGE)
      .offset(filter.offset ?? 0);
  },

  async listCount(filter: VendorListFilter) {
    const [row] = await db
      .select({ total: sql<number>`count(*)::int` })
      .from(vendorsTable)
      .where(vendorListConditions(filter));
    return Number(row?.total ?? 0);
  },

  /**
   * 🔴 Total AP across every vendor MATCHING THE FILTER — never across the page.
   * Same predicate as the rows, so the headline and the table cannot describe
   * different sets (B-6).
   */
  async listTotals(filter: VendorListFilter) {
    // 19C B1: the filter selects SUPPLIERS once (an uncorrelated IN), and their positions are summed — the old bills ×
    // vendors join applied the filter, and so folded a search, once per BILL.
    const where = vendorListConditions(filter);
    const { rows } = await db.execute<{ total_billed: number; total_paid: number }>(sql`
      SELECT COALESCE(SUM(pos.total_billed), 0)::float8 AS total_billed, COALESCE(SUM(pos.total_paid), 0)::float8 AS total_paid
        FROM (${vendorPositionsSql()}) pos
       WHERE pos.vendor_id IN (SELECT vendors.id FROM vendors ${where ? sql`WHERE ${where}` : sql``})`);
    const totalBilled = Number(rows[0]?.total_billed ?? 0);
    const totalPaid = Number(rows[0]?.total_paid ?? 0);
    return { totalBilled, totalPaid, balance: totalBilled - totalPaid };
  },

  findById(id: number) {
    return db.select().from(vendorsTable).where(eq(vendorsTable.id, id)).limit(1);
  },

  findByTaxNumber(taxNumber: string) {
    return db.select().from(vendorsTable).where(eq(vendorsTable.taxNumber, taxNumber)).limit(1);
  },

  /** Up to 5 suppliers whose name or Arabic name contains the token (the search seam's rule); none for a blank token. */
  async searchByNameToken(token: string) {
    const match = searchMatches(token, vendorsTable.name, vendorsTable.nameAr);
    if (!match) return [];
    return db.select().from(vendorsTable).where(match).limit(5);
  },

  insert(values: typeof vendorsTable.$inferInsert) {
    return db.insert(vendorsTable).values(values).returning();
  },

  update(id: number, values: Partial<typeof vendorsTable.$inferInsert>) {
    return db.update(vendorsTable).set(values).where(eq(vendorsTable.id, id)).returning();
  },

  remove(id: number) {
    return db.delete(vendorsTable).where(eq(vendorsTable.id, id));
  },
};
