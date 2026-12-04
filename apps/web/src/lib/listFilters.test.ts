/**
 * 🔴 19C (owner, 2026-12-04, items 2a and 2b) — what a list page SENDS for each filter chip. A quotation's and a
 * purchase order's terminal act lives on `outcome`, not `status`: "Declined" is `outcome=declined` (status never holds
 * it), and "Approved" is `status=approved&outcome=live` (the live ones only). The client path is driven in
 * `e2e/list-outcome-filters.spec.ts`; this pins the one function both pages read.
 */
import { describe, expect, it } from "vitest";
import { INVOICE_FILTERS, PURCHASE_ORDER_FILTERS, QUOTATION_FILTERS, listQuery } from "./listFilters";

const params = (q: string) => Object.fromEntries(new URLSearchParams(q));

describe("listQuery — the query a filter chip sends", () => {
  it("🔴 quotations: Declined asks for the outcome, Approved for the live approved ones", () => {
    expect(params(listQuery(QUOTATION_FILTERS, "declined"))).toEqual({ outcome: "declined" });
    expect(params(listQuery(QUOTATION_FILTERS, "approved"))).toEqual({ status: "approved", outcome: "live" });
  });

  it("🔴 purchase orders: Approved asks for the live approved ones", () => {
    expect(params(listQuery(PURCHASE_ORDER_FILTERS, "approved"))).toEqual({ status: "approved", outcome: "live" });
  });

  it("every other chip still sends status=<chip>, and 'all' sends nothing", () => {
    expect(listQuery(QUOTATION_FILTERS, "all")).toBe("");
    expect(params(listQuery(QUOTATION_FILTERS, "draft"))).toEqual({ status: "draft" });
    expect(params(listQuery(QUOTATION_FILTERS, "expired"))).toEqual({ status: "expired" });
    expect(params(listQuery(PURCHASE_ORDER_FILTERS, "converted"))).toEqual({ status: "converted" });
    expect(params(listQuery(INVOICE_FILTERS, "overdue"))).toEqual({ status: "overdue" });
  });

  it("ends with '&' so the page appends its paging", () => {
    expect(listQuery(QUOTATION_FILTERS, "declined").endsWith("&")).toBe(true);
  });
});
