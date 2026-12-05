/**
 * Two PRODUCT POLICY values the server and the web both apply — ONE definition each (19C B8, 2026-12-05).
 * `tests/b8-shared-rules-one-definition.test.ts` refuses a second declaration, and a bare `0.02` compared against a
 * total, anywhere in the api or the web.
 */

/**
 * Tolerance in SAR for subtotal + VAT ≈ total on a supplier's document: the bill approval refuses past it
 * (`TOTALS_MISMATCH`), purchase evidence notes it, and the web's receipt check, entry preview and scan review warn on
 * the same figure. Before this it was declared twice and written as a bare `0.02` three more times.
 */
export const RECONCILE_TOLERANCE = 0.02;

/**
 * ± calendar days between a statement row's date and a payment's date (bank matching). PRODUCT POLICY, not accounting
 * requirement (batch-1b decision pack §3): no authoritative source states a date tolerance for bank matching, so the
 * window is a stated product value. Changing it is a reviewed decision, not an edit. The rest of the matching policy
 * (exact amount, the reference-token length) stays in `apps/api/src/services/accounting/matchingPolicy.ts`.
 */
export const MATCH_DATE_WINDOW_DAYS = 3;
