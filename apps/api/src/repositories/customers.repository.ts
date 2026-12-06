/**
 * Customers repository — all customer/AR data access. Queries run on the
 * request's tenant-scoped connection (RLS-enforced), so no explicit org filter
 * is added here (that is the established M4 enforcement mechanism).
 */
import { db, customersTable } from "@workspace/db";
import { and, eq, inArray, not, sql, type SQL } from "drizzle-orm";
import { DEFAULT_PAGE } from "../lib/httpParams";
import { round2 } from "../lib/money";
import { searchMatches } from "./search";
import { customerStatementRepository, customerPositionsSql, type CustomerPositionRow } from "./customerStatement.repository";

/** 19C B1 (#24): what the list may be sorted by — each a column of the customer or of its position. */
export const CUSTOMER_SORTS = ["name", "receivable", "overdue", "credit", "deposit"] as const;
export type CustomerSort = (typeof CUSTOMER_SORTS)[number];

export interface CustomerListFilter {
  search?: string;
  isActive?: boolean;
  /** 19C B1 (#24): true — only customers with an amount past due; false — only those without. */
  overdue?: boolean;
  /** 19C B1 (#24): true — only customers holding a credit (a credit-note balance); false — only those without. */
  hasCredit?: boolean;
  /** 19C B1 (#24): true — only customers holding a deposit (unallocated receipts); false — only those without. */
  hasDeposit?: boolean;
  sort?: CustomerSort;
  /** Omitted: ascending for the name, descending (the largest first) for an amount. */
  dir?: "asc" | "desc";
  limit?: number;
  offset?: number;
}

/**
 * 19C B1: a condition on the customer's POSITION, as an uncorrelated `IN` over `customerPositionsSql()` — so the
 * rows, the count and the totals (`positions({ restrictTo })`) read the same set without each needing the join.
 */
const positionIs = (predicate: SQL) =>
  sql`${customersTable.id} IN (SELECT p.customer_id FROM (${customerPositionsSql()}) p WHERE ${predicate})`;
const positionFilter = (wanted: boolean | undefined, predicate: SQL) =>
  wanted === undefined ? undefined : wanted ? positionIs(predicate) : not(positionIs(predicate));

/** One predicate for the rows, the count AND the totals — so they cannot describe different sets. */
function customerListConditions(filter: CustomerListFilter) {
  const conditions = [];
  const match = searchMatches(filter.search, customersTable.name, customersTable.nameAr);
  if (match) conditions.push(match);
  if (filter.isActive !== undefined) conditions.push(eq(customersTable.isActive, filter.isActive));
  for (const c of [
    positionFilter(filter.overdue, sql`p.overdue > 0`),
    positionFilter(filter.hasCredit, sql`p.credit_balance > 0`),
    positionFilter(filter.hasDeposit, sql`p.deposit_balance > 0`),
  ]) if (c) conditions.push(c);
  return conditions.length > 0 ? and(...conditions) : undefined;
}

/** The SQL each sort key orders by (a fixed map: no user text ever reaches ORDER BY). */
const SORT_BY: Record<CustomerSort, SQL> = {
  name: sql`customers.name`,
  receivable: sql`coalesce(pos.receivable, 0)`,
  overdue: sql`coalesce(pos.overdue, 0)`,
  credit: sql`coalesce(pos.credit_balance, 0)`,
  deposit: sql`coalesce(pos.deposit_balance, 0)`,
};

// Drafts and submitted invoices are NOT in the books, so they are not in a
// customer's balance either: `customerStatementRepository`'s IN_BOOKS mirrors
// `INVOICE_NOT_IN_BOOKS` in the reports repository; the two stay in lockstep.

/** The derived net, beside its three components — never stored, never a fourth definition. */
function withNet(r: CustomerPositionRow) {
  return { ...r, netPosition: round2(r.receivable - r.creditBalance - r.depositBalance) };
}

function sumPositions(rows: CustomerPositionRow[]) {
  const t = rows.reduce(
    (acc, r) => ({
      totalBilled: acc.totalBilled + r.totalBilled,
      totalPaid: acc.totalPaid + r.totalPaid,
      receivable: acc.receivable + r.receivable,
      creditBalance: acc.creditBalance + r.creditBalance,
      depositBalance: acc.depositBalance + r.depositBalance,
      overdue: acc.overdue + r.overdue,
    }),
    { totalBilled: 0, totalPaid: 0, receivable: 0, creditBalance: 0, depositBalance: 0, overdue: 0 },
  );
  const netPosition = round2(t.receivable - t.creditBalance - t.depositBalance);
  return {
    totalBilled: round2(t.totalBilled),
    totalPaid: round2(t.totalPaid),
    receivable: round2(t.receivable),
    creditBalance: round2(t.creditBalance),
    depositBalance: round2(t.depositBalance),
    netPosition,
    balance: netPosition,
    overdue: round2(t.overdue),
  };
}

export const customersRepository = {
  /**
   * A PAGE, sorted in SQL BEFORE the page is cut (19C B1): the ids are ordered by the chosen key over the whole filtered
   * set — the customer's name, or a figure of its position (`customerPositionsSql()`, joined once) — then cut, then the
   * rows are read in that order. Ties fall back to the name, then the id, so every page is stable.
   */
  async list(filter: CustomerListFilter) {
    const key = filter.sort ?? "name";
    const dir = sql.raw((filter.dir ?? (key === "name" ? "asc" : "desc")) === "asc" ? "ASC" : "DESC");
    const where = customerListConditions(filter);
    const { rows } = await db.execute<{ id: number }>(sql`
      SELECT customers.id
        FROM customers
        LEFT JOIN (${customerPositionsSql()}) pos ON pos.customer_id = customers.id
       ${where ? sql`WHERE ${where}` : sql``}
       ORDER BY ${SORT_BY[key]} ${dir}, customers.name ASC, customers.id ASC
       LIMIT ${filter.limit ?? DEFAULT_PAGE} OFFSET ${filter.offset ?? 0}`);
    const ids = rows.map((r) => Number(r.id));
    if (ids.length === 0) return [];
    const found = await db.select().from(customersTable).where(inArray(customersTable.id, ids));
    const byId = new Map(found.map((c) => [c.id, c]));
    return ids.flatMap((id) => (byId.has(id) ? [byId.get(id)!] : []));
  },

  /** The positions of these customers only (the page's), with the derived net — the list's rows read this. */
  async positionsFor(ids: number[]) {
    if (ids.length === 0) return [];
    const rows = await customerStatementRepository.positions({ restrictTo: inArray(customersTable.id, ids) as SQL });
    return rows.map(withNet);
  },

  /** Rows matching the filter — not rows on this page. */
  /**
   * 🔴 19B S2b (v4 D9 (a)): a PICKER's rows — id, name, Arabic name and VAT number only, never a contact, identity or
   * bank field, for every role. The list's own predicate and order, so the picker offers the set the list would.
   */
  picker(filter: CustomerListFilter) {
    return db
      .select({ id: customersTable.id, name: customersTable.name, nameAr: customersTable.nameAr, taxNumber: customersTable.taxNumber })
      .from(customersTable)
      .where(customerListConditions(filter))
      .orderBy(customersTable.name)
      .limit(filter.limit ?? DEFAULT_PAGE)
      .offset(filter.offset ?? 0);
  },

  async listCount(filter: CustomerListFilter) {
    const [row] = await db
      .select({ total: sql<number>`count(*)::int` })
      .from(customersTable)
      .where(customerListConditions(filter));
    return Number(row?.total ?? 0);
  },

  /**
   * 🔴 Totals across every customer MATCHING THE FILTER — never across the
   * page. The same predicate as the rows, so the headline and the table can
   * never describe different sets (B-6). Phase E: the position components
   * come from `customerStatementRepository.positions` (one definition), and
   * `balance` is the NET position — receivable − credit − deposit — which is
   * what "what do our customers owe us, net" legitimately means; the three
   * components are beside it so a liability is never read as negative AR.
   */
  async listTotals(filter: CustomerListFilter) {
    const rows = await customerStatementRepository.positions({ restrictTo: customerListConditions(filter) });
    return sumPositions(rows);
  },

  findById(id: number) {
    return db.select().from(customersTable).where(eq(customersTable.id, id)).limit(1);
  },

  /**
   * 🔴 A customer's position, in SQL — ONE definition of what a customer owes
   * and of what we owe them.
   *
   * The Customers page has always shown "Total AR" and "Total Billed", and both
   * were always **0.00**: `list` returns the customer row, which has no balance
   * column, so the page's `c.balance ?? 0` summed a field the API never sent.
   * The confident zero, in the shape §3 names — a missing producer yields an
   * ANSWER rather than a gap, so nobody reports it.
   *
   * Phase E (2026-09-17): the old figure was Σ sign·total − Σ sign·paid, which
   * read an unapplied credit note or an over-payment as a NEGATIVE receivable.
   * Under D-4 those are liabilities with their own accounts, so the reader now
   * returns three non-negative components (`receivable`, `creditBalance`,
   * `depositBalance`) and derives `netPosition`; `balance` IS `netPosition`,
   * kept under its old name for every existing reader of "net exposure".
   * The definition lives in `customerStatementRepository.positions` so this
   * page, the detail, the statement and the ageing report cannot disagree.
   *
   * Omit `customerId` for every customer (one grouped query, not N+1).
   */
  async customerBalances(customerId?: number) {
    const rows = await customerStatementRepository.positions(customerId !== undefined ? { customerId } : {});
    return rows.map(withNet);
  },

  insert(values: typeof customersTable.$inferInsert) {
    return db.insert(customersTable).values(values).returning();
  },

  update(id: number, values: Partial<typeof customersTable.$inferInsert>) {
    return db.update(customersTable).set(values).where(eq(customersTable.id, id)).returning();
  },

  remove(id: number) {
    return db.delete(customersTable).where(eq(customersTable.id, id));
  },
};
