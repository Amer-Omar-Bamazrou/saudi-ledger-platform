/**
 * 🔴 19C #1 / B1 — GET /invoices `q`: THE PATTERN every later B1 list follows.
 *
 * - The filter is a condition in `invoiceListConditions`, which `list` (the rows), `listMeta` (`page.total` and the
 *   set-wide `totals`) both read, so the three describe ONE set. The customer's names are matched through an
 *   uncorrelated IN over customers, because `listMeta` reads invoices without the join `list` has.
 * - Sorting happens in SQL before LIMIT/OFFSET: walking the pages yields the whole set once, in order.
 * - The search is the one rule (D-A, `repositories/search.ts`): the invoice number, the customer's name and Arabic name.
 *
 * Asserted through the route, on tenants of their own:
 * - presence and absence (exact rows), and movement (a later invoice is found, and the totals move by its amount);
 * - a set-wide total equal to the sum of the rows over EVERY page (count, outstanding, collected, overdue), non-zero,
 *   and different from the unfiltered set's (so the filter really narrows the totals);
 * - isolation: another company of the same organisation and another organisation, each holding an invoice the term
 *   matches, never appear; each sees its own (so the absence is not vacuous);
 * - an invoice number typed with Arabic-Indic digits is found, and is answered with its stored spelling;
 * - the spec's bound on `q` is enforced.
 *
 * 🔴 WRITTEN RED FIRST: on the previous code `q` was ignored, so every search returned the whole list.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { pool, PERMISSION_MATRIX } from "@workspace/db";
import { primePermissionCache } from "../lib/rbac";
import { invoicesService } from "../services/invoices.service";
import { createApproved } from "./helpers/createApproved";
import { g04Harness } from "./helpers/g04Harness";

const url = process.env.DATABASE_URL;
const describeDb = !!url && !url.includes("placeholder") ? describe : describe.skip;
const PW = "invoices-q-password-2026";
const round2 = (n: number) => Math.round(n * 100) / 100;

describeDb("19C #1 — GET /invoices q: the list-query pattern", () => {
  const h = g04Harness("invq");
  let orgId = "", companyA = "", companyB = "", adminId = 0;
  const cust: Record<string, number> = {};
  const inv: Record<string, number> = {};
  let bank = 0;

  const ok = (r: { status: number; body: any; text: string }, what: string) => {
    expect(r.status, `${what}: ${r.text}`).toBeLessThan(300);
    return r.body;
  };
  const list = async (who: string, query: string) => {
    const r = await h.api(who, "GET", `/invoices?${query}`);
    expect(r.status, r.text).toBe(200);
    return r.body as { items: any[]; page: { total: number; limit: number; offset: number }; totals: { outstanding: number; collected: number; overdue: number } };
  };
  const q = (term: string, extra = "limit=200") => list("admin", `q=${encodeURIComponent(term)}&${extra}`);
  const numbers = (b: { items: any[] }) => b.items.map((i) => i.invoiceNumber);
  /** What a row owes, by the list's own formula: an issued invoice's total − paid − credited; nothing for a draft. */
  const owes = (i: any) => (["draft", "submitted"].includes(i.status) ? 0 : i.total - (i.paidAmount ?? 0) - (i.creditedAmount ?? 0));
  const collected = (i: any) => (["draft", "submitted"].includes(i.status) ? 0 : i.paidAmount ?? 0);
  const isOverdue = (i: any) => !["draft", "submitted", "rejected", "paid"].includes(i.status) && (i.dueDate ?? i.date) < new Date().toISOString().slice(0, 10) && owes(i) > 0;

  beforeAll(async () => {
    await h.cleanup();
    await h.start();
    primePermissionCache(PERMISSION_MATRIX);
    orgId = await h.mkOrg("org");
    companyA = await h.mkCompany(orgId, "Q Co A", "311111111100003"); // the primary company: the session's scope
    adminId = await h.mkUser("admin", PW, orgId, "admin");
    expect(await h.login("admin", h.email("admin"), PW)).toBe(200);
    cust.nour = ok(await h.api("admin", "POST", "/customers", { name: "مؤسسة النور", nameAr: "النور للتجارة" }), "nour").id;
    cust.alpha = ok(await h.api("admin", "POST", "/customers", { name: "Alpha Co", nameAr: "ألفا" }), "alpha").id;
    cust.bahr = ok(await h.api("admin", "POST", "/customers", { name: "شركة البحر" }), "bahr").id;
    bank = ok(await h.api("admin", "POST", "/bank-accounts", { name: "Q Bank", bankName: "SNB", currency: "SAR", isDefault: true }), "bank").id;
    const make = async (key: string, number: string, customer: number, date: string, dueDate: string, price: number, approve = true) => {
      inv[key] = ok(await h.api("admin", "POST", "/invoices", { invoiceNumber: number, date, dueDate, customerId: customer, items: [{ description: `${key} work`, quantity: 1, unitPrice: price, vatRate: 15 }] }), key).id;
      if (approve) ok(await h.api("admin", "POST", `/invoices/${inv[key]}/approve`), `approve ${key}`);
    };
    await make("i1", "INV-0042", cust.alpha, "2026-10-20", "2026-11-01", 1000);
    await make("i2", "INV-0043", cust.nour, "2026-10-21", "2099-12-31", 2000);
    await make("i3", "INV-0044", cust.nour, "2026-10-22", "2026-11-15", 500);
    await make("i4", "INV-0100", cust.bahr, "2026-10-23", "2099-12-31", 300);
    await make("i5", "INV-0045", cust.nour, "2026-10-24", "2099-12-31", 100, false); // a draft: listed, owes nothing yet
    await make("i6", "INV-0046", cust.nour, "2026-10-25", "2099-12-31", 700);
    ok(await h.api("admin", "POST", `/invoices/${inv.i3}/pay`, { amount: 200, bankAccountId: bank, paidAt: "2026-11-20" }), "pay i3");
  }, 180_000);
  afterAll(async () => { await h.stop(); await h.cleanup(); });

  it("presence and absence: the invoice number (Arabic-Indic digits too) and the customer's names, exactly", async () => {
    expect(numbers(await q("INV-٠٠٤٢"))).toEqual(["INV-0042"]);
    expect(numbers(await q("٠٠٤٢"))).toEqual(["INV-0042"]);
    expect(numbers(await q("inv-0100"))).toEqual(["INV-0100"]);
    expect(numbers(await q("alpha"))).toEqual(["INV-0042"]);
    expect(numbers(await q("الفا"))).toEqual(["INV-0042"]); // the Arabic name «ألفا», folded
    expect(new Set(numbers(await q("مؤسسه")))).toEqual(new Set(["INV-0043", "INV-0044", "INV-0045", "INV-0046"]));
    expect(new Set(numbers(await q("للتجاره")))).toEqual(new Set(["INV-0043", "INV-0044", "INV-0045", "INV-0046"]));
    const none = await q("زهرة");
    expect([none.items, none.page.total, none.totals]).toEqual([[], 0, { outstanding: 0, collected: 0, overdue: 0 }]);
    expect(numbers(await q("%"))).toEqual([]); // literal: no number or name holds a %
    const blank = await q("   ");
    expect(blank.page.total).toBe(6); // a blank term filters nothing
  });

  it("🔴 the set-wide totals equal the sum of the rows over EVERY page, and the filter narrows them", async () => {
    const term = "النور";
    const first = await q(term, "limit=2&offset=0");
    const walked: any[] = [];
    for (let offset = 0; offset < first.page.total; offset += 2) {
      const page = await q(term, `limit=2&offset=${offset}`);
      expect(page.page.total).toBe(first.page.total);
      expect(page.totals).toEqual(first.totals);
      walked.push(...page.items);
    }
    expect(walked.map((i) => i.id)).toHaveLength(new Set(walked.map((i) => i.id)).size); // no row twice
    expect(walked).toHaveLength(first.page.total);
    expect(first.page.total).toBe(4);
    // Sorted in SQL before LIMIT/OFFSET: the pages, joined, are the one ordering (date desc, id desc).
    const sorted = [...walked].sort((a, b) => (a.date === b.date ? b.id - a.id : a.date < b.date ? 1 : -1));
    expect(walked.map((i) => i.id)).toEqual(sorted.map((i) => i.id));
    // The totals are the rows' sums: non-zero, so a broken zero cannot pass.
    const sums = {
      outstanding: round2(walked.reduce((s, i) => s + owes(i), 0)),
      collected: round2(walked.reduce((s, i) => s + collected(i), 0)),
      overdue: walked.filter(isOverdue).length,
    };
    expect(first.totals).toEqual(sums);
    expect(sums).toEqual({ outstanding: 3480, collected: 200, overdue: 1 }); // 2300 + (575 − 200) + 0 + 805; INV-0044 overdue
    // The unfiltered set is different, so the filter narrows the totals, not only the rows.
    const all = await list("admin", "limit=200");
    expect(all.page.total).toBe(6);
    expect(all.totals).toEqual({ outstanding: 4975, collected: 200, overdue: 2 }); // + INV-0042 1150 (overdue) + INV-0100 345
  });

  it("movement: an invoice issued later is found by the same term, and the totals move by exactly its amount", async () => {
    const before = await q("النور");
    const id = ok(await h.api("admin", "POST", "/invoices", { invoiceNumber: "INV-0047", date: "2026-10-26", dueDate: "2099-12-31", customerId: cust.nour, items: [{ description: "later", quantity: 1, unitPrice: 1000, vatRate: 15 }] }), "later").id;
    ok(await h.api("admin", "POST", `/invoices/${id}/approve`), "approve later");
    const after = await q("النور");
    expect(after.page.total).toBe(before.page.total + 1);
    expect(round2(after.totals.outstanding - before.totals.outstanding)).toBe(1150);
    expect(numbers(after)).toContain("INV-0047");
    expect(numbers(await q("بحر"))).toEqual(["INV-0100"]); // another customer's set did not move
  });

  it("🔴 isolation: another company of the organisation, and another organisation, never appear; each sees its own", async () => {
    companyB = await h.mkCompany(orgId, "Q Co B", "322222222200003");
    const bInvoice = await h.inTenant(orgId, companyB, adminId, () => createApproved(invoicesService, {
      invoiceNumber: "INV-0042", date: "2026-10-20", dueDate: "2026-11-01", customerId: cust.nour,
      items: [{ description: "company B work", quantity: 1, unitPrice: 9000, vatRate: 15 }],
    }, adminId));
    const org2 = await h.mkOrg("other");
    await h.mkCompany(org2, "Other Org Co", "333333333300003");
    await h.mkUser("other", PW, org2, "admin");
    expect(await h.login("other", h.email("other"), PW)).toBe(200);
    const otherCust = ok(await h.api("other", "POST", "/customers", { name: "مؤسسة النور", nameAr: "النور للتجارة" }), "other customer").id;
    const otherInv = ok(await h.api("other", "POST", "/invoices", { invoiceNumber: "INV-0042", date: "2026-10-20", dueDate: "2026-11-01", customerId: otherCust, items: [{ description: "other org work", quantity: 1, unitPrice: 7000, vatRate: 15 }] }), "other invoice").id;
    ok(await h.api("other", "POST", `/invoices/${otherInv}/approve`), "approve other");

    // Company A's session: its own rows only, totals unchanged by B's 10,350 or the other organisation's 8,050.
    const a = await q("٠٠٤٢");
    expect(a.items.map((i) => i.id)).toEqual([inv.i1]);
    expect(a.totals.outstanding).toBe(1150);
    expect((await q("النور")).items.map((i) => i.id)).not.toContain(bInvoice.id);
    // Company B, in its own scope, sees ITS invoice under the same term (so A's absence is not vacuous).
    const b = await h.inTenant(orgId, companyB, adminId, () => invoicesService.list({ q: "٠٠٤٢", limit: 200, offset: 0 }));
    expect(b.items.map((i: any) => i.id)).toEqual([bInvoice.id]);
    expect(b.totals.outstanding).toBe(10350);
    // The other organisation sees its own, and nothing of ours.
    const o = await list("other", `q=${encodeURIComponent("النور")}&limit=200`);
    expect(o.items.map((i) => i.id)).toEqual([otherInv]);
    expect(o.totals.outstanding).toBe(8050);
  });

  it("🔴 the stored invoice number is unchanged and answered as stored; the bound on q is enforced", async () => {
    const r = await q("INV-٠٠٤٢");
    expect(r.items[0].invoiceNumber).toBe("INV-0042");
    const { rows } = await pool.query(`SELECT invoice_number FROM invoices WHERE id = $1`, [inv.i1]);
    expect(Buffer.from(rows[0].invoice_number, "utf8").equals(Buffer.from("INV-0042", "utf8"))).toBe(true);
    const long = await h.api("admin", "GET", `/invoices?q=${"a".repeat(201)}`);
    expect([long.status, typeof long.body.errorAr]).toEqual([400, "string"]);
    expect((await h.api("admin", "GET", `/invoices?q=${"a".repeat(200)}`)).status).toBe(200);
    expect((await h.api("admin", "GET", "/invoices?q=a&q=b")).status).toBe(400);
  });
});
