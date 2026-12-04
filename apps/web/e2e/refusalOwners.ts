/**
 * 🔴 THE FAILED-READ NOTICE'S OPT-OUTS, AS DATA (FAILED-READ-NOTICE-PLAN.md, "The tests that hold it").
 *
 * A read may keep its failure off the global notice ONLY by naming the element that shows its own refusal:
 * `meta: { refusalShownBy: "<data-testid>" }`. Every such name in `apps/web/src` is listed here with the page that shows
 * it and the endpoint whose refusal it shows, and every entry here is in the source — `src/lib/refusalOwners.test.ts`
 * holds both directions. `e2e/failed-read-notice.spec.ts` refuses each endpoint and checks the named element says the
 * server's sentence while the global notice stays away.
 *
 * `act` is what the page needs before it reads: nothing (the read starts on open), "run" (the builder's Run button),
 * "open-copy" (a delivered copy opened from its list), "approve-invoice" (the issue dialog opened from the approvals
 * queue) or "pay-wht-bill" (a non-resident supplier's bill opened for payment). A `{name}` in `page` or `endpoint` is a
 * record the spec creates first (`customerId`, `vendorId`, `submittedInvoiceId`, `whtBillId`).
 *
 * 19C item 3 (owner, 2026-12-04) added the reads whose own line says MORE than the notice: a part of a page whose other
 * parts loaded (a customer's payments, the Users page's security events, each of the two session lists), a next step
 * (a supplier statement's "Clear the dates"), or a dialog, where the notice sits behind the overlay (the issue
 * dialog, the withholding-tax preview).
 */
export interface RefusalOwner {
  testid: string;
  /** "own": the element says the page's own fixed sentence (a saved report that is not found), not the server's. */
  says?: "own";
  page: string;
  /** A Playwright route glob for the read the element owns. */
  endpoint: string;
  act?: "run" | "open-copy" | "approve-invoice" | "pay-wht-bill";
}

export const REFUSAL_OWNERS: readonly RefusalOwner[] = [
  { testid: "audit-trail-refusal", page: "/audit-trail", endpoint: "**/api/audit-logs**" },
  { testid: "journal-lines-refusal", page: "/reports/journal-lines", endpoint: "**/api/reports/datasets/journal_lines/rows**" },
  { testid: "sales-documents-refusal", page: "/reports/sales-documents", endpoint: "**/api/reports/datasets/sales_documents/rows**" },
  { testid: "purchase-documents-refusal", page: "/reports/purchase-documents", endpoint: "**/api/reports/datasets/purchase_documents/rows**" },
  { testid: "cash-movements-refusal", page: "/reports/cash-movements", endpoint: "**/api/reports/datasets/cash_movements/rows**" },
  { testid: "vat-lines-refusal", page: "/reports/vat-lines", endpoint: "**/api/reports/datasets/vat_lines/rows**" },
  { testid: "builder-refusal", page: "/reports/builder", endpoint: "**/api/reports/datasets/*/rows**", act: "run" },
  { testid: "builder-not-found", page: "/reports/builder?id=987654321", endpoint: "**/api/report-definitions/987654321", says: "own" },
  { testid: "delivery-refusal", page: "/reports/deliveries", endpoint: "**/api/report-deliveries/987654321", act: "open-copy" },
  // 19C item 3
  { testid: "customer-payments-error", page: "/customers/{customerId}", endpoint: "**/api/payments?customer_id={customerId}**" },
  { testid: "security-events-error", page: "/users", endpoint: "**/api/orgs/*/security-events**", says: "own" },
  { testid: "my-sessions-error", page: "/security/sessions", endpoint: "**/api/auth/sessions", says: "own" },
  { testid: "member-sessions-error", page: "/security/sessions", endpoint: "**/api/auth/sessions/members", says: "own" },
  { testid: "statement-error", page: "/supplier-statements/{vendorId}", endpoint: "**/api/supplier-statements/{vendorId}**" },
  { testid: "issue-confirm-read-error", page: "/approvals", endpoint: "**/api/invoices/{submittedInvoiceId}", act: "approve-invoice", says: "own" },
  { testid: "wht-preview-error", page: "/bills", endpoint: "**/api/tax/wht/preview**", act: "pay-wht-bill" },
];
