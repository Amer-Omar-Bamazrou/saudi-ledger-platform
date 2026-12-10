/**
 * 🔴 19C B1 (batch 3) — THE ONE DEFINITION of a purchase order's billing figures, as SQL. Read by the purchase-order
 * list (its rows, its `billing_state` filter, its set-wide totals), the order's detail, and the supplier's position
 * (`vendorPositionsSql()` sums `left_to_bill` into `open_po_amount`). It is not restated anywhere: a second
 * expression of "left to bill" would be the two-definitions defect (CLAUDE.md §3).
 *
 * One row per purchase order of the session's company:
 *   ordered_qty   — Σ its lines' quantities;
 *   billed_qty    — Σ the quantities billed against its lines (the conversion rows; derived, never stored);
 *   billed_amount — Σ per line round(line total × billed quantity ÷ ordered quantity, 2): what has been billed, at the
 *                   ORDER's prices, VAT included. What the supplier actually charged is on the bills and the detail's
 *                   price variances;
 *   left_to_bill  — 🔴 "Left to bill (incl. VAT)", the OWNER'S DEFINITION of 2026-12-07 (a product/accounting
 *                   presentation decision, not a Saudi regulatory rule): on an APPROVED, LIVE order, Σ per line
 *                   round(line total × the quantity not yet billed ÷ ordered quantity, 2) — quantity-based, at the
 *                   order's price, VAT included proportionally; 0 on any other order (a draft, one awaiting approval, a
 *                   cancelled or closed one);
 *   bill_count    — the bills recorded against it (one conversion each);
 *   billing_state — open | partially_billed | fully_billed, from the two quantities (below).
 *
 * 🔴 PER ORDER, BY INDEX (LATERAL) — never one aggregate over every line joined back to the orders. The first version
 * grouped every line of the company in a subquery and joined it to the orders; with the RLS predicates the planner
 * expected a few dozen orders, chose a nested loop, and re-read the whole aggregate once per order: 0.6 s at 1,000
 * orders, 49 s at 10,000 (measured 2026-12-10, `2026-12-10-b1-po-list/timing/`). Each order now reads only its own lines
 * (`purchase_order_items_org_order_idx`), its own conversions (`purchase_order_conversions_order_idx`) and their lines
 * (`purchase_order_conversion_items_conversion_idx`), so the cost grows with the orders asked for, whatever the plan.
 * A line's billed quantity is read through its conversion's order — the detail's `billedQuantities` rule.
 */
import { sql, type SQL } from "drizzle-orm";

/**
 * Half of the smallest quantity a line can hold (`numeric(15,3)`). The presenter's `billingState()` (the order's
 * detail, from its lines) and `billing_state` here (the list's rows and filter) compare with this ONE constant;
 * `tests/purchase-orders-list.test.ts` asserts the two agree on every order it seeds.
 */
export const QUANTITY_EPSILON = 0.0005;

/**
 * The session's company, stated in the SQL (not left to RLS's company arm alone): a purchase order is one company's (N1).
 * The condition the supplier position used for its orders before it read this module.
 */
const inCompany = (alias: string): SQL => sql.raw(`${alias}.company_id::text = current_setting('app.current_company_id', true)`);

export function purchaseOrderPositionsSql(): SQL {
  return sql`
    SELECT o.id AS purchase_order_id,
           o.vendor_id,
           COALESCE(l.ordered_qty, 0) AS ordered_qty,
           COALESCE(l.billed_qty, 0) AS billed_qty,
           COALESCE(l.billed_amount, 0) AS billed_amount,
           CASE WHEN o.status = 'approved' AND o.outcome IS NULL THEN COALESCE(l.left_to_bill, 0) ELSE 0 END AS left_to_bill,
           COALESCE(c.bill_count, 0) AS bill_count,
           CASE WHEN COALESCE(l.billed_qty, 0) <= ${QUANTITY_EPSILON}::numeric THEN 'open'
                WHEN l.billed_qty >= l.ordered_qty - ${QUANTITY_EPSILON}::numeric THEN 'fully_billed'
                ELSE 'partially_billed' END AS billing_state
      FROM purchase_orders o
      LEFT JOIN LATERAL (
        SELECT SUM(i.quantity::numeric) AS ordered_qty,
               SUM(COALESCE(q.qty, 0)) AS billed_qty,
               SUM(round(i.total::numeric * COALESCE(q.qty, 0) / NULLIF(i.quantity::numeric, 0), 2)) AS billed_amount,
               SUM(round(i.total::numeric * GREATEST(i.quantity::numeric - COALESCE(q.qty, 0), 0) / NULLIF(i.quantity::numeric, 0), 2)) AS left_to_bill
          FROM purchase_order_items i
          LEFT JOIN (
            SELECT ci.purchase_order_item_id, SUM(ci.quantity::numeric) AS qty
              FROM purchase_order_conversions pc
              JOIN purchase_order_conversion_items ci ON ci.conversion_id = pc.id
             WHERE pc.purchase_order_id = o.id
             GROUP BY ci.purchase_order_item_id) q ON q.purchase_order_item_id = i.id
         WHERE i.organization_id = o.organization_id AND i.purchase_order_id = o.id) l ON true
      LEFT JOIN LATERAL (
        SELECT COUNT(*)::int AS bill_count
          FROM purchase_order_conversions pc
         WHERE pc.purchase_order_id = o.id) c ON true
     WHERE ${inCompany("o")}`;
}

/**
 * 19C B1 — the PO list's set-wide totals, over the orders `where` admits (the list's own conditions, never the page):
 * each is the sum of the rows' field of the same name — the order's own `total`, and the two position figures above.
 * Kept beside the positions: like them, it reads purchase-order rows only (no invoice, bill or payment row).
 */
export function purchaseOrderListTotalsSql(where: SQL | undefined): SQL {
  return sql`
    SELECT COALESCE(SUM(purchase_orders.total::numeric), 0) AS total,
           COALESCE(SUM(pos.billed_amount), 0) AS billed_amount,
           COALESCE(SUM(pos.left_to_bill), 0) AS left_to_bill
      FROM purchase_orders
      JOIN (${purchaseOrderPositionsSql()}) pos ON pos.purchase_order_id = purchase_orders.id
     ${where ? sql`WHERE ${where}` : sql``}`;
}

export type PurchaseOrderListTotals = { total: number; billedAmount: number; leftToBill: number };

export function toPurchaseOrderListTotals(r: Record<string, unknown> | undefined): PurchaseOrderListTotals {
  return { total: Number(r?.total ?? 0), billedAmount: Number(r?.billed_amount ?? 0), leftToBill: Number(r?.left_to_bill ?? 0) };
}

export type PurchaseOrderBillingState = "open" | "partially_billed" | "fully_billed";

export type PurchaseOrderPosition = {
  purchaseOrderId: number;
  orderedQuantity: number;
  billedQuantity: number;
  billedAmount: number;
  leftToBill: number;
  billCount: number;
  billingState: PurchaseOrderBillingState;
};

/** A row of `purchaseOrderPositionsSql()`, read as numbers. */
export function toPurchaseOrderPosition(r: Record<string, unknown>): PurchaseOrderPosition {
  return {
    purchaseOrderId: Number(r.purchase_order_id),
    orderedQuantity: Number(r.ordered_qty),
    billedQuantity: Number(r.billed_qty),
    billedAmount: Number(r.billed_amount),
    leftToBill: Number(r.left_to_bill),
    billCount: Number(r.bill_count),
    billingState: String(r.billing_state) as PurchaseOrderBillingState,
  };
}
