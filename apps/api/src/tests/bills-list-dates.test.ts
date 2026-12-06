/**
 * 🔴 19C B1 — GET /bills: a date range (for drafts: "drafts dated in the month"), on #433's pattern.
 *
 * - The range is a condition in `billListConditions`, which `list` (the rows) and `listMeta` (`page.total` and the
 *   set-wide `totals`) both read, so the three describe ONE set. It is the bill's own date column: no join, no `IN`.
 * - Sorting (date, then id, newest first) happens in SQL before LIMIT/OFFSET.
 * - The controller parses the GENERATED query schema: every bound the spec declares is enforced (400, both languages),
 *   plus a whole number and a real day.
 *
 * Asserted through the route, on tenants of their own: presence and absence of exact rows (with `status=draft` and
 * without); both ends included; set-wide totals equal to the rows' sums over EVERY page, non-zero, and narrower than the
 * unfiltered set's; movement (a later bill is found, and the totals move by exactly its amount); isolation from another
 * company of the organisation and from another organisation, each shown to see its own; every bound.
 *
 * 🔴 WRITTEN RED FIRST: on the previous code the range was ignored (every query returned every bill), a bad value was
 * answered 200, and `limit=201` was clamped to 200.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PERMISSION_MATRIX } from "@workspace/db";
import { primePermissionCache } from "../lib/rbac";
import { billsService } from "../services/bills.service";
import { g04Harness } from "./helpers/g04Harness";

const url = process.env.DATABASE_URL;
const describeDb = !!url && !url.includes("placeholder") ? describe : describe.skip;
const PW = "bills-dates-password-2026";
const round2 = (n: number) => Math.round(n * 100) / 100;

type Page = { items: any[]; page: { total: number; limit: number; offset: number }; totals: { outstanding: number; paid: number; overdue: number } };

describeDb("19C B1 — GET /bills date range: the list-query pattern", () => {
  const h = g04Harness("bdr");
  let orgId = "", adminId = 0, vendor = 0;
  const bill: Record<string, number> = {};

  const ok = (r: { status: number; body: any; text: string }, what: string) => {
    expect(r.status, `${what}: ${r.text}`).toBeLessThan(300);
    return r.body;
  };
  const list = async (query: string, who = "admin"): Promise<Page> => {
    const r = await h.api(who, "GET", `/bills?${query}`);
    expect(r.status, r.text).toBe(200);
    return r.body as Page;
  };
  const ids = (p: Page) => new Set(p.items.map((i) => i.id));
  const today = new Date().toISOString().slice(0, 10);
  /** What a row owes and whether it is overdue, by the list's own rules: drafts owe nothing in the totals. */
  const owes = (i: any) => (["draft", "submitted"].includes(i.status) ? 0 : i.outstanding ?? 0);
  const isOverdue = (i: any) => !["draft", "submitted", "paid"].includes(i.status) && (i.dueDate || i.date) < today && owes(i) > 0;
  const make = async (who: string, key: string, date: string, dueDate: string, approve: boolean, vendorId = vendor) => {
    const created = ok(await h.api(who, "POST", "/bills", {
      supplierDocumentKind: "tax_invoice", vendorReference: `${key}-SUP`, billNumber: `BDR-${key}`, date, dueDate, vendorId,
      items: [{ description: `${key} supplies`, quantity: 1, unitPrice: 1000, vatRate: 15 }],
    }), `create ${key}`);
    if (approve) ok(await h.api(who, "POST", `/bills/${created.id}/approve`, {}), `approve ${key}`);
    return Number(created.id);
  };

  beforeAll(async () => {
    await h.cleanup();
    await h.start();
    primePermissionCache(PERMISSION_MATRIX);
    orgId = await h.mkOrg("org");
    await h.mkCompany(orgId, "Bills Co A", "311111111100003"); // the primary company: the session's scope
    adminId = await h.mkUser("admin", PW, orgId, "admin");
    expect(await h.login("admin", h.email("admin"), PW)).toBe(200);
    vendor = ok(await h.api("admin", "POST", "/vendors", { name: "BDR Supplier" }), "vendor").id;
    // three drafts across the month, and two received bills (one past its due date)
    bill.d1 = await make("admin", "D1", "2026-10-05", "2099-12-31", false);
    bill.r1 = await make("admin", "R1", "2026-10-10", "2099-12-31", true);
    bill.d2 = await make("admin", "D2", "2026-10-15", "2099-12-31", false);
    bill.r2 = await make("admin", "R2", "2026-10-20", "2026-10-31", true); // overdue
    bill.d3 = await make("admin", "D3", "2026-10-25", "2099-12-31", false);
  }, 180_000);
  afterAll(async () => { await h.stop(); await h.cleanup(); });

  it("presence and absence: drafts dated in a range, any status in a range, both ends included", async () => {
    const drafts = await list("status=draft&date_from=2026-10-10&date_to=2026-10-20");
    expect([ids(drafts), drafts.page.total, drafts.totals]).toEqual([new Set([bill.d2]), 1, { outstanding: 0, paid: 0, overdue: 0 }]);
    expect(ids(await list("status=draft"))).toEqual(new Set([bill.d1, bill.d2, bill.d3]));
    const range = await list("date_from=2026-10-10&date_to=2026-10-20");
    expect([ids(range), range.page.total]).toEqual([new Set([bill.r1, bill.d2, bill.r2]), 3]); // the 10th and the 20th are in
    expect(ids(await list("date_from=2026-10-11&date_to=2026-10-19"))).toEqual(new Set([bill.d2]));
    expect(ids(await list("date_to=2026-10-10"))).toEqual(new Set([bill.d1, bill.r1]));
    expect(ids(await list("status=draft&date_from=2026-10-20"))).toEqual(new Set([bill.d3]));
    const none = await list("date_from=2026-11-01");
    expect([none.items, none.page.total, none.totals]).toEqual([[], 0, { outstanding: 0, paid: 0, overdue: 0 }]);
    // with the derived status too: overdue in the range
    expect(ids(await list("status=overdue&date_from=2026-10-15"))).toEqual(new Set([bill.r2]));
    expect(ids(await list("status=overdue&date_to=2026-10-15"))).toEqual(new Set());
  });

  it("🔴 the set-wide totals equal the sum of the rows over EVERY page, and the range narrows them", async () => {
    const query = "date_from=2026-10-15";
    const first = await list(`${query}&limit=2&offset=0`);
    expect(first.page.total).toBe(3);
    const walked: any[] = [];
    for (let offset = 0; offset < first.page.total; offset += 2) {
      const page = await list(`${query}&limit=2&offset=${offset}`);
      expect(page.page.total).toBe(first.page.total);
      expect(page.totals).toEqual(first.totals);
      walked.push(...page.items);
    }
    expect(walked.map((i) => i.id)).toHaveLength(new Set(walked.map((i) => i.id)).size); // no row twice
    expect(new Set(walked.map((i) => i.id))).toEqual(new Set([bill.d2, bill.r2, bill.d3]));
    const sorted = [...walked].sort((a, b) => (a.date === b.date ? b.id - a.id : a.date < b.date ? 1 : -1));
    expect(walked.map((i) => i.id)).toEqual(sorted.map((i) => i.id));
    // the totals are the rows' sums: non-zero, so a broken zero cannot pass
    const sums = { outstanding: round2(walked.reduce((s, i) => s + owes(i), 0)), paid: 0, overdue: walked.filter(isOverdue).length };
    expect(first.totals).toEqual(sums);
    expect(sums).toEqual({ outstanding: 1150, paid: 0, overdue: 1 }); // R2 only; the drafts owe nothing yet
    // the unfiltered set is different, so the range narrows the totals, not only the rows
    const all = await list("limit=200");
    expect([all.page.total, all.totals]).toEqual([5, { outstanding: 2300, paid: 0, overdue: 1 }]);
  });

  it("movement: a bill dated later in the range is found, and the totals move by exactly its amount", async () => {
    const before = await list("date_from=2026-10-10&date_to=2026-10-20");
    const draftsBefore = await list("status=draft&date_from=2026-10-10&date_to=2026-10-20");
    bill.d4 = await make("admin", "D4", "2026-10-12", "2099-12-31", false);
    bill.r3 = await make("admin", "R3", "2026-10-12", "2099-12-31", true);
    const after = await list("date_from=2026-10-10&date_to=2026-10-20&limit=200");
    expect(after.page.total).toBe(before.page.total + 2);
    expect(round2(after.totals.outstanding - before.totals.outstanding)).toBe(1150); // R3; the draft owes nothing
    expect([ids(after).has(bill.d4), ids(after).has(bill.r3)]).toEqual([true, true]);
    const draftsAfter = await list("status=draft&date_from=2026-10-10&date_to=2026-10-20");
    expect([draftsAfter.page.total, ids(draftsAfter).has(bill.d4), ids(draftsAfter).has(bill.r3)]).toEqual([draftsBefore.page.total + 1, true, false]);
    expect(ids(await list("date_from=2026-10-21"))).toEqual(new Set([bill.d3])); // outside the range: unmoved
  });

  it("🔴 isolation: another company of the organisation, and another organisation, never appear; each sees its own", async () => {
    const companyB = await h.mkCompany(orgId, "Bills Co B", "322222222200003");
    const bBill = await h.inTenant(orgId, companyB, adminId, () => billsService.create({
      supplierDocumentKind: "tax_invoice", vendorReference: "B-SUP", billNumber: "BDR-B", date: "2026-10-15", dueDate: "2099-12-31", vendorId: vendor,
      items: [{ description: "company B supplies", quantity: 1, unitPrice: 9000, vatRate: 15 }],
    } as any, adminId));
    const org2 = await h.mkOrg("other");
    await h.mkCompany(org2, "Other Org Co", "333333333300003");
    await h.mkUser("other", PW, org2, "admin");
    expect(await h.login("other", h.email("other"), PW)).toBe(200);
    const otherVendor = ok(await h.api("other", "POST", "/vendors", { name: "Other Supplier" }), "other vendor").id;
    const otherBill = await make("other", "O1", "2026-10-15", "2099-12-31", false, otherVendor);

    // company A's session: its own rows only
    const a = await list("status=draft&date_from=2026-10-15&date_to=2026-10-15");
    expect([[...ids(a)], a.page.total]).toEqual([[bill.d2], 1]);
    // company B, in its own scope, sees ITS draft under the same range (so A's absence is not vacuous)
    const b = await h.inTenant(orgId, companyB, adminId, () => billsService.list({ status: "draft", dateFrom: "2026-10-15", dateTo: "2026-10-15", limit: 200, offset: 0 }));
    expect([b.items.map((i: any) => i.id), b.page.total]).toEqual([[bBill.id], 1]);
    // the other organisation sees its own, and nothing of ours
    const o = await list("status=draft&date_from=2026-10-15&date_to=2026-10-15", "other");
    expect([o.items.map((i) => i.id), o.page.total]).toEqual([[otherBill], 1]);
  });

  it("🔴 every bound is enforced (400, both languages), and the edges that are allowed pass", async () => {
    for (const query of [
      "status=rejected", "status=nonsense", "vendor_id=0", "vendor_id=1.5", "vendor_id=abc",
      "date_from=2026-02-30", "date_to=2026-13-01", "date_from=15-10-2026", "date_from=",
      "limit=201", "limit=0", "limit=2.5", "offset=-1",
      "status=draft&status=paid", "date_to=2026-10-01&date_to=2026-10-02",
    ]) {
      const r = await h.api("admin", "GET", `/bills?${query}`);
      expect([query, r.status, typeof r.body?.error, typeof r.body?.errorAr], r.text).toEqual([query, 400, "string", "string"]);
      expect(String(r.body.errorAr)).toMatch(/[؀-ۿ]/);
    }
    for (const query of ["limit=200", "status=overdue", "status=approved", "status=received", `vendor_id=${vendor}`, "date_from=2024-02-29"]) {
      expect([query, (await h.api("admin", "GET", `/bills?${query}`)).status]).toEqual([query, 200]);
    }
    // vendor_id still narrows: every bill here is this supplier's, and an id no supplier holds finds none
    expect((await list(`vendor_id=${vendor}&limit=200`)).page.total).toBe(7);
    expect((await list("vendor_id=999999999")).page.total).toBe(0);
  });
});
