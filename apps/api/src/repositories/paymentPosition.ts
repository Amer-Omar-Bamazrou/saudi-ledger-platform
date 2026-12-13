/**
 * 🔴 19C B1 (batch 3, payments) — THE ONE DEFINITION of where a receipt's money is, as SQL: read by the payment list's
 * rows (their `allocationState`), its `allocation_state` and `classification` filters, its `page.total` and its set-wide
 * totals. One row per receipt of the session's company that the caller's payment conditions admit:
 *   amount, allocated (Σ ACTIVE allocations — no reversal names them), refunded (Σ refunds out of the receipt),
 *   unapplied (= amount − allocated − refunded: the deposit still held), paid_at;
 *   allocation_state     — the receipt badge's own rule (it read the same three figures in the browser; it now reads
 *                          this field): partly_allocated | on_account | refunded | fully_allocated (`ALLOCATION_STATES`);
 *   classification_state — what the deposit is, as the receipt's row shows it (the page prints it only while some of
 *                          the receipt is held on account or once a classification was recorded): migrated for an
 *                          opening deposit; otherwise the current classification of a receipt with a customer
 *                          (advance | erroneous | security_deposit, or unknown when nobody has said). NULL for a receipt
 *                          with no customer, and for one with nothing held and no classification — it is not a deposit.
 *
 * 🔴 ONE GROUPED PASS, NEVER A JOIN TO AN AGGREGATE. The receipts, their active allocations, their refunds and their
 * classifications are one UNION ALL grouped by receipt, so each table is read once whatever plan is chosen. The
 * alternatives fail at volume: under the RLS predicates the planner estimates a handful of receipts, and a join from
 * the receipts to an aggregate is then re-read once per receipt (the purchase-order list's first version: 49 s at
 * 10,000 orders); and the per-receipt index lookup that fixed that list is not available here, because
 * `payment_allocations` has no index on `payment_id` (an index is a migration — D-D's proposal, not built here).
 */
import { sql, type SQL } from "drizzle-orm";
import { paymentNotReversedSql } from "./openingReversal";

/** Half a halala: a figure at or below it is nothing. The browser badge's tolerance, moved here. */
export const MONEY_EPSILON = 0.005;

export const ALLOCATION_STATES = ["fully_allocated", "partly_allocated", "on_account", "refunded"] as const;
export type AllocationState = (typeof ALLOCATION_STATES)[number];

export const CLASSIFICATION_STATES = ["advance", "erroneous", "security_deposit", "unknown", "migrated"] as const;
export type ClassificationState = (typeof CLASSIFICATION_STATES)[number];

/** The rule, for a receipt read one at a time (its detail); the SQL below is its twin for a set. */
export function allocationStateOf(allocated: number, refunded: number, unapplied: number): AllocationState {
  if (unapplied > MONEY_EPSILON && allocated > MONEY_EPSILON) return "partly_allocated";
  if (unapplied > MONEY_EPSILON) return "on_account";
  if (refunded > MONEY_EPSILON && allocated <= MONEY_EPSILON) return "refunded";
  return "fully_allocated";
}

/**
 * The receipts admitted by `paymentsWhere` (conditions on the unaliased `payments` table — the list's own predicate),
 * each with its position. The session's company is stated in the SQL as well as by RLS (N1). 🔴 Policy C is part of the
 * definition, not left to callers: a reversed opening deposit is history, never a position (openingReversal.ts).
 */
export function paymentPositionsSql(paymentsWhere?: SQL): SQL {
  const eps = sql`${MONEY_EPSILON}::numeric`;
  return sql`
    SELECT pos.*,
           CASE WHEN pos.unapplied > ${eps} AND pos.allocated > ${eps} THEN 'partly_allocated'
                WHEN pos.unapplied > ${eps} THEN 'on_account'
                WHEN pos.refunded > ${eps} AND pos.allocated <= ${eps} THEN 'refunded'
                ELSE 'fully_allocated' END AS allocation_state,
           CASE WHEN pos.class_basis = 'none' THEN NULL
                WHEN pos.unapplied <= ${eps} AND pos.latest_classification IS NULL THEN NULL
                WHEN pos.class_basis = 'opening' THEN 'migrated'
                ELSE COALESCE(pos.latest_classification, 'unknown') END AS classification_state
      FROM (
        SELECT g.*, g.amount - g.allocated - g.refunded AS unapplied
          FROM (
            SELECT u.payment_id,
                   MAX(u.paid_at) AS paid_at,
                   SUM(u.amount) AS amount,
                   SUM(u.allocated) AS allocated,
                   SUM(u.refunded) AS refunded,
                   (array_agg(u.classification ORDER BY u.classification_id DESC) FILTER (WHERE u.classification_id IS NOT NULL))[1] AS latest_classification,
                   MAX(u.class_basis) AS class_basis,
                   bool_or(u.is_receipt) AS is_receipt
              FROM (
                SELECT payments.id AS payment_id, payments.paid_at::text AS paid_at, payments.amount::numeric AS amount,
                       0::numeric AS allocated, 0::numeric AS refunded, NULL::text AS classification, NULL::int AS classification_id,
                       CASE WHEN payments.direction <> 'in' OR payments.customer_id IS NULL THEN 'none'
                            WHEN payments.source = 'opening' THEN 'opening' ELSE 'customer' END AS class_basis,
                       true AS is_receipt
                  FROM payments
                 WHERE payments.company_id::text = current_setting('app.current_company_id', true)
                   AND ${paymentNotReversedSql("payments")}
                   ${paymentsWhere ? sql`AND ${paymentsWhere}` : sql``}
                UNION ALL
                SELECT a.payment_id, NULL, 0, a.amount::numeric, 0, NULL, NULL, NULL, false
                  FROM payment_allocations a
                 WHERE a.payment_id IS NOT NULL
                   AND NOT EXISTS (SELECT 1 FROM payment_allocation_reversals r WHERE r.allocation_id = a.id)
                UNION ALL
                SELECT f.payment_id, NULL, 0, 0, f.amount::numeric, NULL, NULL, NULL, false
                  FROM customer_refunds f
                 WHERE f.payment_id IS NOT NULL
                UNION ALL
                SELECT c.payment_id, NULL, 0, 0, 0, c.classification, c.id, NULL, false
                  FROM payment_classifications c
              ) u
             GROUP BY u.payment_id
          ) g
         WHERE g.is_receipt
      ) pos`;
}

export type PaymentPosition = {
  paymentId: number;
  amount: number;
  allocated: number;
  refunded: number;
  unapplied: number;
  allocationState: AllocationState;
  classificationState: ClassificationState | null;
};

export function toPaymentPosition(r: Record<string, unknown>): PaymentPosition {
  return {
    paymentId: Number(r.payment_id),
    amount: Number(r.amount),
    allocated: Number(r.allocated),
    refunded: Number(r.refunded),
    unapplied: Number(r.unapplied),
    allocationState: String(r.allocation_state) as AllocationState,
    classificationState: r.classification_state == null ? null : (String(r.classification_state) as ClassificationState),
  };
}
