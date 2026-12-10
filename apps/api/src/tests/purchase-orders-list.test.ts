/**
 * 🔴 19C B1 (batch 3, #42/#48/#49) — GET /purchase-orders: `search`, a date range, `billing_state` and `expired`
 * filters, per-row `billedAmount` / `leftToBill` / `billCount`, and set-wide `totals`, on #433's pattern.
 *
 * - The figures are ONE per-order position, `purchaseOrderPositionsSql()`, read by the rows, the `billing_state`
 *   filter, the totals, the detail and the approval snapshot — and summed by the supplier's `openPoAmount`, so "Left
 *   to bill (incl. VAT)" (the owner's definition, 2026-12-07) has one expression: on approved, live orders, each line's
 *   total × the share of its quantity not yet billed; 0 on any other order.
 * - The list's billing state is the position's (the filter's own expression); the detail's comes from its lines. The
 *   two are asserted equal on every order seeded here, over-billed included.
 * - The supplier's names are matched through an uncorrelated IN (the invoices list's customer search), so the rows,
 *   `page.total` and `totals` describe one set.
 * - The controller parses the GENERATED query schema: every bound is enforced (400, both languages), and `expired` is
 *   read as written.
 *
 * Asserted through the route, on tenants of their own: each order's figures (and the detail's, and the supplier's sum);
 * every filter's exact rows, present and absent; the billing-state and expiry partitions; totals equal to the rows'
 * sums over every page, non-zero and narrowed by a filter; movement (billing the rest of an order, cancelling one);
 * isolation from another company of the organisation and from another organisation, each shown to see its own; every
 * bound.
 *
 * 🔴 WRITTEN RED FIRST: on the previous code the new parameters were ignored (every query returned every order), rows
 * carried none of the three figures, `totals` was `{}`, and a bad value was answered 200.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PERMISSION_MATRIX } from "@workspace/db";
import { primePermissionCache } from "../lib/rbac";
import { purchaseOrdersService } from "../services/purchaseOrders.service";
import { g04Harness } from "./helpers/g04Harness";

const url = process.env.DATABASE_URL;
const describeDb = !!url && !url.includes("placeholder") ? describe : describe.skip;
const PW = "po-list-password-2026";
const round2 = (n: number) => Math.round(n * 100) / 100;

type Totals = { total: number; billedAmount: number; leftToBill: number };
type Page = { items: any[]; page: { total: number; limit: number; offset: number }; totals: Totals };

describeDb("19C B1 — GET /purchase-orders search, dates, billing state, expiry and per-order figures", () => {
  const h = g04Harness("pol");
  let orgId = "", adminId = 0;
  const v: Record<string, number> = {};
  /** order key → id; the keys name what each order is for */
  const o: Record<string, number> = {};
  const key = (id: number) => Object.keys(o).find((k) => o[k] === id) ?? `?${id}`;

  const ok = (r: { status: number; body: any; text: string }, what: string) => {
    expect(r.status, `${what}: ${r.text}`).toBeLessThan(300);
    return r.body;
  };
  const list = async (query: string, who = "admin"): Promise<Page> => {
    const r = await h.api(who, "GET", `/purchase-orders?${query}`);
    expect(r.status, r.text).toBe(200);
    return r.body as Page;
  };
  /** the page's orders by key, sorted (the list's own order is by date, asserted where it matters) */
  const keys = (p: Page) => p.items.map((i) => key(i.id)).sort();
  const figures = (i: any) => [i.billingState, i.billedAmount, i.leftToBill, i.billCount, i.expired];
  const order = async (vendorId: number, date: string, items: { description: string; quantity: number; unitPrice: number }[], validUntil?: string) =>
    Number(ok(await h.api("admin", "POST", "/purchase-orders", {
      date, vendorId, ...(validUntil ? { validUntil } : {}), items: items.map((i) => ({ ...i, vatRate: 15 })),
    }), `order ${date}`).id);
  const approve = async (id: number) => ok(await h.api("checker", "POST", `/purchase-orders/${id}/approve`, {}), `approve ${id}`);
  const itemId = async (id: number, description: string) =>
    (ok(await h.api("admin", "GET", `/purchase-orders/${id}`), "detail").items as { id: number; description: string }[])
      .find((i) => i.description === description)!.id;
  const convert = async (id: number, no: string, lines: { purchaseOrderItemId: number; quantity: number }[], extra: Record<string, unknown> = {}) =>
    ok(await h.api("admin", "POST", `/purchase-orders/${id}/convert`, { date: "2026-11-25", billNumber: no, vendorReference: `${no}-SUP`, lines, ...extra }), `convert ${no}`);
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
  const sums = (rows: any[]): Totals => ({
    total: round2(rows.reduce((s, r) => s + r.total, 0)),
    billedAmount: round2(rows.reduce((s, r) => s + r.billedAmount, 0)),
    leftToBill: round2(rows.reduce((s, r) => s + r.leftToBill, 0)),
  });

  beforeAll(async () => {
    await h.cleanup();
    await h.start();
    primePermissionCache(PERMISSION_MATRIX);
    orgId = await h.mkOrg("org");
    await h.mkCompany(orgId, "PO List Co A", "311111111100003"); // the primary company: the session's scope
    adminId = await h.mkUser("admin", PW, orgId, "admin");
    await h.mkUser("checker", PW, orgId, "accountant");
    for (const who of ["admin", "checker"]) expect(await h.login(who, h.email(who), PW), `login ${who}`).toBe(200);
    v.Alpha = ok(await h.api("admin", "POST", "/vendors", { name: "POL Alpha Trading", nameAr: "شركة ألفا للتوريد" }), "alpha").id;
    v.Beta = ok(await h.api("admin", "POST", "/vendors", { name: "POL Beta Supplies" }), "beta").id;

    // partial: 10 bolts (1,150 with VAT) + 4 nuts (230); 4 bolts billed → billed 460, left 690 + 230 = 920; lapsed
    o.partial = await order(v.Alpha, "2026-10-01", [{ description: "Bolts", quantity: 10, unitPrice: 100 }, { description: "Nuts", quantity: 4, unitPrice: 50 }], "2026-10-31");
    await approve(o.partial);
    await convert(o.partial, "POL-B1", [{ purchaseOrderItemId: await itemId(o.partial, "Bolts"), quantity: 4 }]);
    // full: 2 tins of paint (1,150), all billed → billed 1,150, left 0; valid far ahead
    o.full = await order(v.Alpha, "2026-10-15", [{ description: "Paint", quantity: 2, unitPrice: 500 }], "2099-12-31");
    await approve(o.full);
    await convert(o.full, "POL-B2", [{ purchaseOrderItemId: await itemId(o.full, "Paint"), quantity: 2 }]);
    // over-billed (an explicit override): 11 of 10 washers (115) → billed 126.50, left 0, FULLY billed
    o.over = await order(v.Alpha, "2026-11-01", [{ description: "Washers", quantity: 10, unitPrice: 10 }]);
    await approve(o.over);
    await convert(o.over, "POL-B3", [{ purchaseOrderItemId: await itemId(o.over, "Washers"), quantity: 11 }], { allowOverBilling: true });
    // open: 3 cables (690), approved and not billed → left 690; no valid-until day
    o.open = await order(v.Beta, "2026-11-05", [{ description: "Cable", quantity: 3, unitPrice: 200 }]);
    await approve(o.open);
    // draft: never approved → not an open commitment, left 0
    o.draft = await order(v.Beta, "2026-11-20", [{ description: "Wire", quantity: 1, unitPrice: 100 }]);
    // cancelled: approved, then withdrawn → not live, left 0; lapsed
    o.cancelled = await order(v.Beta, "2026-09-01", [{ description: "Tape", quantity: 5, unitPrice: 20 }], "2026-09-30");
    await approve(o.cancelled);
    ok(await h.api("admin", "POST", `/purchase-orders/${o.cancelled}/cancel`, {}), "cancel");
  }, 240_000);
  afterAll(async () => { await h.stop(); await h.cleanup(); });

  it("each order's billed amount, left to bill and bill count; the detail says the same; the supplier sums the same rows", async () => {
    const all = await list("limit=200");
    expect(all.page.total).toBe(6);
    const by = Object.fromEntries(all.items.map((i) => [key(i.id), figures(i)]));
    expect(by).toEqual({
      partial: ["partially_billed", 460, 920, 1, true],
      full: ["fully_billed", 1150, 0, 1, false],
      over: ["fully_billed", 126.5, 0, 1, false],
      open: ["open", 0, 690, 0, false],
      draft: ["open", 0, 0, 0, false],
      cancelled: ["open", 0, 0, 0, true],
    });
    // 🔴 the detail (its state derived from its LINES) says what the list (its state from the position SQL) says
    for (const [k, id] of Object.entries(o)) {
      expect([k, ...figures(ok(await h.api("admin", "GET", `/purchase-orders/${id}`), `detail ${k}`))]).toEqual([k, ...by[k]]);
    }
    // 🔴 one definition read twice: each supplier's openPoAmount is the sum of its orders' leftToBill (non-zero)
    const vendors = (await h.api("admin", "GET", "/vendors?search=POL&limit=200")).body.items as { id: number; openPoAmount: number }[];
    const open = Object.fromEntries(vendors.map((x) => [x.id, x.openPoAmount]));
    const leftBy = (vendorId: number) => round2(all.items.filter((i) => i.vendorId === vendorId).reduce((s, i) => s + i.leftToBill, 0));
    expect([open[v.Alpha], open[v.Beta]]).toEqual([leftBy(v.Alpha), leftBy(v.Beta)]);
    expect([open[v.Alpha], open[v.Beta]]).toEqual([920, 690]);
  });

  it("search: the order number and the supplier's name or Arabic name (folded); exact rows, page.total and totals", async () => {
    const number = (await list("limit=200")).items.find((i) => i.id === o.open)!.orderNumber as string;
    expect(keys(await list(`search=${encodeURIComponent(number)}`))).toEqual(["open"]);
    const alpha = await list("search=alpha");
    expect([keys(alpha), alpha.page.total, alpha.totals]).toEqual([["full", "over", "partial"], 3, { total: 2645, billedAmount: 1736.5, leftToBill: 920 }]);
    expect(keys(await list(`search=${encodeURIComponent("ألفا")}`))).toEqual(["full", "over", "partial"]);
    expect(keys(await list(`search=${encodeURIComponent("الفا")}`))).toEqual(["full", "over", "partial"]); // alef with hamza folded
    expect(keys(await list("search=beta"))).toEqual(["cancelled", "draft", "open"]);
    expect(keys(await list(`search=${encodeURIComponent("%")}`))).toEqual([]); // a literal %, not a wildcard
    const none = await list("search=gamma");
    expect([none.items, none.page.total, none.totals]).toEqual([[], 0, { total: 0, billedAmount: 0, leftToBill: 0 }]);
  });

  it("a date range is inclusive at both ends, on the order date, and narrows the totals", async () => {
    const oct = await list("date_from=2026-10-01&date_to=2026-10-31");
    expect([keys(oct), oct.totals]).toEqual([["full", "partial"], { total: 2530, billedAmount: 1610, leftToBill: 920 }]);
    expect(keys(await list("date_from=2026-11-01"))).toEqual(["draft", "open", "over"]);
    expect(keys(await list("date_to=2026-09-30"))).toEqual(["cancelled"]);
    expect(keys(await list("date_from=2026-10-02&date_to=2026-10-14"))).toEqual([]);
    // newest first, as before
    expect((await list("date_from=2026-10-01&date_to=2026-11-30")).items.map((i) => key(i.id))).toEqual(["draft", "open", "over", "full", "partial"]);
  });

  it("🔴 billing_state partitions the orders; every row carries the state it was filtered by", async () => {
    const parts: Record<string, string[]> = {};
    for (const state of ["open", "partially_billed", "fully_billed"]) {
      const p = await list(`billing_state=${state}&limit=200`);
      expect(p.items.map((i) => i.billingState).every((s) => s === state), state).toBe(true);
      parts[state] = keys(p);
    }
    expect(parts).toEqual({ open: ["cancelled", "draft", "open"], partially_billed: ["partial"], fully_billed: ["full", "over"] });
    expect(Object.values(parts).flat().sort()).toEqual(Object.keys(o).sort());
    const open = await list("billing_state=open");
    expect(open.totals).toEqual({ total: 920, billedAmount: 0, leftToBill: 690 }); // narrowed: 690 + 115 + 115
    expect(keys(await list("billing_state=fully_billed&search=alpha&date_from=2026-11-01"))).toEqual(["over"]);
  });

  it("🔴 expired partitions the orders as each row's `expired` says; read as written", async () => {
    const lapsed = await list("expired=true");
    const current = await list("expired=false");
    expect([keys(lapsed), keys(current)]).toEqual([["cancelled", "partial"], ["draft", "full", "open", "over"]]);
    expect(lapsed.items.every((i) => i.expired === true) && current.items.every((i) => i.expired === false)).toBe(true);
    expect(keys(await list("expired=true&status=approved&outcome=live"))).toEqual(["partial"]); // lapsed and still open
  });

  it("the existing filters still work through the parsed query: converted, approved and live, a supplier", async () => {
    expect(keys(await list("status=converted"))).toEqual(["full", "over", "partial"]);
    expect(keys(await list("status=approved&outcome=live"))).toEqual(["full", "open", "over", "partial"]);
    expect(keys(await list("outcome=cancelled"))).toEqual(["cancelled"]);
    expect(keys(await list("status=draft"))).toEqual(["draft"]);
    expect(keys(await list(`vendor_id=${v.Beta}`))).toEqual(["cancelled", "draft", "open"]);
  });

  it("🔴 the set-wide totals equal the sum of the rows over EVERY page — the search too — and are non-zero", async () => {
    const all = await walk("search=pol", 1);
    expect(all.first.totals).toEqual(sums(all.rows));
    expect(all.first.totals).toEqual({ total: 3565, billedAmount: 1736.5, leftToBill: 1610 });
    const filtered = await walk("billing_state=fully_billed", 1);
    expect(filtered.first.totals).toEqual(sums(filtered.rows));
    expect(filtered.first.totals).toEqual({ total: 1265, billedAmount: 1276.5, leftToBill: 0 });
  });

  it("movement: billing the rest of an order empties what is left to bill; cancelling an open one withdraws it", async () => {
    const before = await list("limit=200");
    await convert(o.partial, "POL-B4", [
      { purchaseOrderItemId: await itemId(o.partial, "Bolts"), quantity: 6 },
      { purchaseOrderItemId: await itemId(o.partial, "Nuts"), quantity: 4 },
    ]);
    const after = await list("limit=200");
    expect(figures(after.items.find((i) => i.id === o.partial))).toEqual(["fully_billed", 1380, 0, 2, true]);
    expect([before.totals.leftToBill, after.totals.leftToBill]).toEqual([1610, 690]);
    expect([before.totals.billedAmount, after.totals.billedAmount]).toEqual([1736.5, 2656.5]);
    expect(keys(await list("billing_state=partially_billed"))).toEqual([]);
    expect(keys(await list("billing_state=fully_billed"))).toEqual(["full", "over", "partial"]);
    // cancelling the open order: approved but no longer live → nothing left to bill, here and on the supplier
    ok(await h.api("admin", "POST", `/purchase-orders/${o.open}/cancel`, {}), "cancel open");
    const cancelled = await list("limit=200");
    expect([cancelled.items.find((i) => i.id === o.open)!.leftToBill, cancelled.totals.leftToBill]).toEqual([0, 0]);
    const beta = (await h.api("admin", "GET", `/vendors/${v.Beta}`)).body;
    expect(beta.openPoAmount).toBe(0);
  });

  it("🔴 isolation: another company's orders, and another organisation's, never count; each sees its own", async () => {
    const companyB = await h.mkCompany(orgId, "PO List Co B", "322222222200003");
    // in company B, an order for Alpha (the same supplier, organisation-wide) worth 9,000 + VAT
    const bOrder = await h.inTenant(orgId, companyB, adminId, () => purchaseOrdersService.create({
      date: "2026-10-10", vendorId: v.Alpha, items: [{ description: "company B steel", quantity: 1, unitPrice: 9000, vatRate: 15 }],
    }, adminId));
    const org2 = await h.mkOrg("other");
    await h.mkCompany(org2, "Other Org Co", "333333333300003");
    await h.mkUser("other", PW, org2, "admin");
    expect(await h.login("other", h.email("other"), PW)).toBe(200);
    const otherVendor = ok(await h.api("other", "POST", "/vendors", { name: "POL Alpha Trading" }), "other vendor").id;
    const otherOrder = ok(await h.api("other", "POST", "/purchase-orders", {
      date: "2026-10-05", vendorId: otherVendor, items: [{ description: "other", quantity: 1, unitPrice: 7000, vatRate: 15 }],
    }), "other order").id;

    // company A's session: neither appears, under the search that matches both
    const a = await list("search=alpha&limit=200");
    expect([keys(a), a.totals.total]).toEqual([["full", "over", "partial"], 2645]);
    expect(a.items.some((i) => i.id === bOrder.id || i.id === otherOrder)).toBe(false);
    // company B, in its own scope, sees its order (so A's absence is not vacuous)
    const b = await h.inTenant(orgId, companyB, adminId, () => purchaseOrdersService.list({ search: "alpha", limit: 200, offset: 0 }));
    expect([b.items.map((i) => i.id), b.totals.total]).toEqual([[bOrder.id], 10350]);
    // the other organisation sees its own
    const other = await list("search=alpha&limit=200", "other");
    expect([other.items.map((i) => i.id), other.totals.total]).toEqual([[otherOrder], 8050]);
  });

  it("🔴 every bound is enforced (400, both languages); a boolean is read as written", async () => {
    for (const query of [
      "billing_state=billed", "billing_state=", "expired=0", "expired=no", "expired=TRUE", "status=bogus", "status=",
      "outcome=open", "vendor_id=0", "vendor_id=1.5", "date_from=2026-02-30", "date_from=2026-1-01", "date_to=yesterday",
      `search=${"a".repeat(201)}`, "limit=201", "limit=0", "limit=2.5", "offset=-1",
      "billing_state=open&billing_state=fully_billed", "expired=true&expired=false",
    ]) {
      const r = await h.api("admin", "GET", `/purchase-orders?${query}`);
      expect([query.slice(0, 40), r.status, typeof r.body?.error, typeof r.body?.errorAr], r.text).toEqual([query.slice(0, 40), 400, "string", "string"]);
      expect(String(r.body.errorAr)).toMatch(/[؀-ۿ]/);
    }
    for (const query of [`search=${"a".repeat(200)}`, "limit=200", "status=converted", "expired=false", "billing_state=open", "date_from=2026-02-28&date_to=2026-12-31", `vendor_id=${v.Alpha}`]) {
      expect([query.slice(0, 40), (await h.api("admin", "GET", `/purchase-orders?${query}`)).status]).toEqual([query.slice(0, 40), 200]);
    }
  });
});
