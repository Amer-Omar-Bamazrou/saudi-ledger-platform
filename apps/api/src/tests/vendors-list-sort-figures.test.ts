/**
 * 🔴 19C #52/#53 / B1 — GET /vendors: `sort`/`dir`, `residency`, and per-supplier `overdueAmount`, `oldestOverdueDays`,
 * `nextDueDate` and `openPoAmount`, on #433's pattern.
 *
 * - The figures are ONE per-supplier position, `vendorPositionsSql()`, read by the rows, the sort, the totals and the
 *   detail. The totals select the suppliers once (an uncorrelated IN) and sum their positions — the old bills × vendors
 *   join applied the filter, and so folded a search, once per bill.
 * - Sorting happens in SQL before LIMIT/OFFSET, ties by name then id.
 * - Overdue is the bill list's OWN rule (`billOverdueSql`, one definition); "left to bill" on a purchase order is each
 *   line's total × the share of its quantity not yet billed, on approved, live orders only.
 * - The controller parses the GENERATED query schema: every bound is enforced (400, both languages), and `is_active` is
 *   read as written.
 *
 * Asserted through the route, on tenants of their own: each supplier's figures (and the detail's); residency, true
 * presence and absence; every sort, both directions, over every page; totals equal to the rows' sums, non-zero and
 * narrower than the unfiltered set's; movement (a bill falling due, a purchase order billed); isolation from another
 * company of the organisation and from another organisation, each shown to see its own; every bound.
 *
 * 🔴 WRITTEN RED FIRST: on the previous code the new parameters were ignored (every query returned every supplier by
 * name), rows carried none of the four figures, and a bad value was answered 200.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PERMISSION_MATRIX } from "@workspace/db";
import { primePermissionCache } from "../lib/rbac";
import { billsService } from "../services/bills.service";
import { vendorsService } from "../services/vendors.service";
import { g04Harness } from "./helpers/g04Harness";

const url = process.env.DATABASE_URL;
const describeDb = !!url && !url.includes("placeholder") ? describe : describe.skip;
const PW = "vendors-sort-password-2026";
const round2 = (n: number) => Math.round(n * 100) / 100;
/** Days from a YYYY-MM-DD day to today (UTC, as CURRENT_DATE on the test database). */
const daysSince = (day: string) => Math.round((Date.parse(new Date().toISOString().slice(0, 10)) - Date.parse(day)) / 86_400_000);

type Page = { items: any[]; page: { total: number; limit: number; offset: number }; totals: { totalBilled: number; totalPaid: number; balance: number } };

describeDb("19C #52/#53 — GET /vendors sort, residency and per-supplier figures: the list-query pattern", () => {
  const h = g04Harness("vst");
  let orgId = "", adminId = 0;
  const v: Record<string, number> = {};

  const ok = (r: { status: number; body: any; text: string }, what: string) => {
    expect(r.status, `${what}: ${r.text}`).toBeLessThan(300);
    return r.body;
  };
  const list = async (query: string, who = "admin"): Promise<Page> => {
    const r = await h.api(who, "GET", `/vendors?${query}`);
    expect(r.status, r.text).toBe(200);
    return r.body as Page;
  };
  const names = (p: Page) => p.items.map((i) => i.name.replace("VST ", ""));
  const bill = async (who: string, vendorId: number, no: string, dueDate: string, price: number) => {
    const created = ok(await h.api(who, "POST", "/bills", {
      supplierDocumentKind: "tax_invoice", vendorReference: `${no}-SUP`, billNumber: no, date: "2026-10-01", dueDate, vendorId,
      items: [{ description: "supplies", quantity: 1, unitPrice: price, vatRate: 15 }],
    }), `bill ${no}`);
    ok(await h.api(who, "POST", `/bills/${created.id}/approve`, {}), `approve ${no}`);
    return Number(created.id);
  };
  const walk = async (query: string, limit: number) => {
    const first = await list(`${query}&limit=${limit}&offset=0`);
    const rows: any[] = [];
    for (let offset = 0; offset < first.page.total; offset += limit) {
      const p = await list(`${query}&limit=${limit}&offset=${offset}`);
      expect([p.page.total, p.totals]).toEqual([first.page.total, first.totals]);
      rows.push(...p.items);
    }
    expect(rows.map((r) => r.id)).toHaveLength(new Set(rows.map((r) => r.id)).size);
    expect(rows).toHaveLength(first.page.total);
    return { rows, first };
  };
  const figures = (i: any) => [i.balance, i.overdueAmount, i.oldestOverdueDays, i.nextDueDate, i.openPoAmount];

  beforeAll(async () => {
    await h.cleanup();
    await h.start();
    primePermissionCache(PERMISSION_MATRIX);
    orgId = await h.mkOrg("org");
    await h.mkCompany(orgId, "Vend Co A", "311111111100003"); // the primary company: the session's scope
    adminId = await h.mkUser("admin", PW, orgId, "admin");
    await h.mkUser("checker", PW, orgId, "accountant");
    for (const who of ["admin", "checker"]) expect(await h.login(who, h.email(who), PW), `login ${who}`).toBe(200);
    v.Alpha = ok(await h.api("admin", "POST", "/vendors", { name: "VST Alpha", residency: "resident" }), "alpha").id;
    v.Beta = ok(await h.api("admin", "POST", "/vendors", { name: "VST Beta", country: "IE", residency: "non_resident", whtDefaultPaymentType: "royalty", foreignTaxId: "IE1234567X" }), "beta").id;
    v.Gamma = ok(await h.api("admin", "POST", "/vendors", { name: "VST Gamma" }), "gamma").id;
    v.Delta = ok(await h.api("admin", "POST", "/vendors", { name: "VST Delta", residency: "resident" }), "delta").id;
    ok(await h.api("admin", "PATCH", `/vendors/${v.Delta}`, { isActive: false }), "deactivate delta");
    // Alpha: two bills past due (1,150 due 15 Oct, 575 due 25 Oct) and one not yet due (230, due 31 Jan 2099)
    await bill("admin", v.Alpha, "VST-A1", "2026-10-15", 1000);
    await bill("admin", v.Alpha, "VST-A2", "2026-10-25", 500);
    await bill("admin", v.Alpha, "VST-A3", "2099-01-31", 200);
    // Beta: one bill not yet due
    await bill("admin", v.Beta, "VST-B1", "2099-03-01", 2000);
    // Gamma: an APPROVED order (1,150 + 230), 4 of its first line's 10 billed → left to bill 6/10 × 1,150 + 230 = 920;
    // and a DRAFT order, which is not an open order
    const po = ok(await h.api("admin", "POST", "/purchase-orders", { date: "2026-10-01", vendorId: v.Gamma, items: [
      { description: "Bolts", quantity: 10, unitPrice: 100, vatRate: 15 }, { description: "Nuts", quantity: 4, unitPrice: 50, vatRate: 15 }] }), "po");
    ok(await h.api("checker", "POST", `/purchase-orders/${po.id}/approve`, {}), "approve po");
    const items = ok(await h.api("admin", "GET", `/purchase-orders/${po.id}`), "po detail").items as { id: number; description: string }[];
    const bolts = items.find((i) => i.description === "Bolts")!.id;
    ok(await h.api("admin", "POST", `/purchase-orders/${po.id}/convert`, { date: "2026-10-02", billNumber: "VST-G-PO1", vendorReference: "VST-G-PO1-SUP", lines: [{ purchaseOrderItemId: bolts, quantity: 4 }] }), "convert 4 bolts");
    ok(await h.api("admin", "POST", "/purchase-orders", { date: "2026-10-01", vendorId: v.Gamma, items: [{ description: "Draft", quantity: 1, unitPrice: 999, vatRate: 15 }] }), "draft po");
  }, 240_000);
  afterAll(async () => { await h.stop(); await h.cleanup(); });

  it("each supplier's figures: what is overdue, the oldest overdue bill's age, the next due date, what is left to bill; the detail says the same", async () => {
    const all = await list("limit=200");
    const by = Object.fromEntries(all.items.map((i) => [i.name.replace("VST ", ""), figures(i)]));
    expect(by).toEqual({
      Alpha: [1955, 1725, daysSince("2026-10-15"), "2099-01-31", 0],
      Beta: [2300, 0, null, "2099-03-01", 0],
      Delta: [0, 0, null, null, 0],
      Gamma: [0, 0, null, null, 920], // the converted bill is a draft: not in the books, not a balance
    });
    expect(figures(ok(await h.api("admin", "GET", `/vendors/${v.Alpha}`), "detail"))).toEqual(by.Alpha);
    expect(figures(ok(await h.api("admin", "GET", `/vendors/${v.Gamma}`), "detail"))).toEqual(by.Gamma);
    // the bill list's own overdue rule says the same thing about Alpha (one definition)
    const overdueBills = (await h.api("admin", "GET", `/bills?status=overdue&vendor_id=${v.Alpha}&limit=200`)).body;
    expect([overdueBills.page.total, overdueBills.totals.outstanding]).toEqual([2, 1725]);
  });

  it("residency: exact rows, with page.total and totals describing the same set", async () => {
    const res = await list("residency=resident");
    expect([names(res), res.page.total, res.totals]).toEqual([["Alpha", "Delta"], 2, { totalBilled: 1955, totalPaid: 0, balance: 1955 }]);
    expect(names(await list("residency=non_resident"))).toEqual(["Beta"]);
    expect(names(await list("residency=unknown"))).toEqual(["Gamma"]);
    expect(names(await list("residency=resident&is_active=true"))).toEqual(["Alpha"]);
    expect(names(await list("is_active=false"))).toEqual(["Delta"]); // read as written
    expect(names(await list("search=alpha&residency=non_resident"))).toEqual([]);
  });

  it("🔴 every sort, both directions, sorted in SQL before the page is cut: walking every page gives the one order", async () => {
    const order = async (query: string) => (await walk(query, 1)).rows.map((r) => r.name.replace("VST ", ""));
    expect(await order("sort=name")).toEqual(["Alpha", "Beta", "Delta", "Gamma"]);
    expect(await order("sort=name&dir=desc")).toEqual(["Gamma", "Delta", "Beta", "Alpha"]);
    expect(await order("sort=balance")).toEqual(["Beta", "Alpha", "Delta", "Gamma"]); // largest first; ties by name
    expect(await order("sort=balance&dir=asc")).toEqual(["Delta", "Gamma", "Alpha", "Beta"]);
    expect(await order("sort=overdue")).toEqual(["Alpha", "Beta", "Delta", "Gamma"]);
    expect(await order("sort=balance&residency=resident")).toEqual(["Alpha", "Delta"]);
  });

  it("🔴 the set-wide totals equal the sum of the rows over EVERY page — the search too — and a filter narrows them", async () => {
    const { rows, first } = await walk("search=vst&sort=balance", 1);
    const sum = (k: string) => round2(rows.reduce((s, r) => s + r[k], 0));
    expect(first.totals).toEqual({ totalBilled: sum("totalBilled"), totalPaid: sum("totalPaid"), balance: sum("balance") });
    expect(first.totals.balance).toBe(4255); // non-zero: Alpha 1,955 + Beta 2,300
    const narrowed = await list("search=alpha");
    expect([narrowed.page.total, narrowed.totals.balance]).toEqual([1, 1955]); // the search narrows the totals once per supplier
  });

  it("movement: a bill falling due moves Beta into overdue; billing the rest of an order empties what is left to bill", async () => {
    await bill("admin", v.Beta, "VST-B2", "2026-11-01", 100); // 115, past due
    const beta = (await list("residency=non_resident")).items[0];
    expect(figures(beta)).toEqual([2415, 115, daysSince("2026-11-01"), "2099-03-01", 0]);
    expect(names(await list("sort=overdue"))).toEqual(["Alpha", "Beta", "Delta", "Gamma"]); // 1,725 before 115
    // Gamma: bill everything not yet billed on the approved order → nothing left to bill
    const po = (await h.api("admin", "GET", `/purchase-orders?vendor_id=${v.Gamma}&status=approved`)).body.items[0];
    ok(await h.api("admin", "POST", `/purchase-orders/${po.id}/convert`, { date: "2026-10-03", billNumber: "VST-G-PO2", vendorReference: "VST-G-PO2-SUP" }), "convert the rest");
    expect((await list("residency=unknown")).items[0].openPoAmount).toBe(0);
  });

  it("🔴 isolation: another company's bills, and another organisation, never count; each sees its own", async () => {
    const companyB = await h.mkCompany(orgId, "Vend Co B", "322222222200003");
    // in company B, Delta is owed 9,000 + VAT, past due — a fact of company B only
    const bBill = await h.inTenant(orgId, companyB, adminId, () => billsService.create({
      supplierDocumentKind: "tax_invoice", vendorReference: "VST-B-SUP", billNumber: "VST-CB-1", date: "2026-10-01", dueDate: "2026-10-10", vendorId: v.Delta,
      items: [{ description: "company B supplies", quantity: 1, unitPrice: 9000, vatRate: 15 }],
    }, adminId));
    await h.inTenant(orgId, companyB, adminId, () => billsService.approve(bBill.id, {}, adminId));
    const org2 = await h.mkOrg("other");
    await h.mkCompany(org2, "Other Org Co", "333333333300003");
    await h.mkUser("other", PW, org2, "admin");
    expect(await h.login("other", h.email("other"), PW)).toBe(200);
    const otherVendor = ok(await h.api("other", "POST", "/vendors", { name: "VST Alpha", residency: "resident" }), "other vendor").id;
    await bill("other", otherVendor, "VST-O1", "2026-10-05", 7000);

    // company A's session: Delta owes nothing here, and the other organisation's supplier is absent
    const a = await list("residency=resident&limit=200");
    expect([names(a), a.totals.balance]).toEqual([["Alpha", "Delta"], 1955]);
    expect(a.items.find((i) => i.id === v.Delta)!.overdueAmount).toBe(0);
    // company B, in its own scope, sees Delta owed by ITS bill (so A's zero is not vacuous)
    const b = await h.inTenant(orgId, companyB, adminId, () => vendorsService.list({ sort: "overdue", limit: 200, offset: 0 }));
    expect([b.items[0].name, b.items[0].overdueAmount, b.totals.balance]).toEqual(["VST Delta", 10350, 10350]);
    // the other organisation sees its own
    const o = await list("limit=200", "other");
    expect([o.items.map((i) => i.id), o.items[0].overdueAmount]).toEqual([[otherVendor], 8050]);
  });

  it("🔴 every bound is enforced (400, both languages); a boolean is read as written", async () => {
    for (const query of [
      "residency=foreign", "residency=", "sort=payable", "sort=next_due", "dir=up", "is_active=0", "is_active=no",
      `search=${"a".repeat(201)}`, "limit=201", "limit=0", "limit=2.5", "offset=-1",
      "sort=name&sort=balance", "residency=resident&residency=unknown",
    ]) {
      const r = await h.api("admin", "GET", `/vendors?${query}`);
      expect([query.slice(0, 40), r.status, typeof r.body?.error, typeof r.body?.errorAr], r.text).toEqual([query.slice(0, 40), 400, "string", "string"]);
      expect(String(r.body.errorAr)).toMatch(/[؀-ۿ]/);
    }
    for (const query of [`search=${"a".repeat(200)}`, "limit=200", "sort=overdue&dir=asc", "residency=unknown", "is_active=true"]) {
      expect([query.slice(0, 40), (await h.api("admin", "GET", `/vendors?${query}`)).status]).toEqual([query.slice(0, 40), 200]);
    }
  });
});
