/**
 * 🔴 19C #22/#24 / B1 — GET /customers: `sort`/`dir`, `overdue`, `has_credit`/`has_deposit`, and an `overdue` field,
 * on #433's pattern.
 *
 * - Every filter is a condition in `customerListConditions`; a condition on the customer's POSITION is an uncorrelated
 *   `IN` over `customerPositionsSql()`, so the rows, `page.total` and `totals` read ONE set.
 * - Sorting happens in SQL before LIMIT/OFFSET (the ids are ordered over the whole filtered set, then cut), ties by name
 *   then id: walking the pages yields the set once, in order.
 * - `overdue` is the part of `receivable` past due, by the invoice list's OWN rule (`invoiceOverdueSql`, one definition).
 * - The controller parses the GENERATED query schema: every bound is enforced (400, both languages), and a boolean is
 *   read as written — `is_active=false` means false (the generated coercion would read it as true).
 *
 * Asserted through the route, on tenants of their own: each row's figures; presence and absence of exact rows for each
 * filter, true and false; every sort, both directions, over every page; set-wide totals equal to the rows' sums,
 * non-zero and narrower than the unfiltered set's; movement; isolation from another company of the organisation and
 * from another organisation, each shown to see its own; every bound.
 *
 * 🔴 WRITTEN RED FIRST: on the previous code the new parameters were ignored (every query returned every customer by
 * name), rows carried no `overdue`, and a bad value was answered 200.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { pool, PERMISSION_MATRIX } from "@workspace/db";
import { primePermissionCache } from "../lib/rbac";
import { invoicesService } from "../services/invoices.service";
import { customersService } from "../services/customers.service";
import { createApproved } from "./helpers/createApproved";
import { g04Harness } from "./helpers/g04Harness";

const url = process.env.DATABASE_URL;
const describeDb = !!url && !url.includes("placeholder") ? describe : describe.skip;
const PW = "customers-sort-password-2026";
const round2 = (n: number) => Math.round(n * 100) / 100;

type Page = { items: any[]; page: { total: number; limit: number; offset: number }; totals: Record<string, number> };

describeDb("19C #22/#24 — GET /customers sort, overdue, has_credit/has_deposit: the list-query pattern", () => {
  const h = g04Harness("cst");
  let orgId = "", adminId = 0, bank = 0;
  const c: Record<string, number> = {};

  const ok = (r: { status: number; body: any; text: string }, what: string) => {
    expect(r.status, `${what}: ${r.text}`).toBeLessThan(300);
    return r.body;
  };
  const list = async (query: string, who = "admin"): Promise<Page> => {
    const r = await h.api(who, "GET", `/customers?${query}`);
    expect(r.status, r.text).toBe(200);
    return r.body as Page;
  };
  const names = (p: Page) => p.items.map((i) => i.name);
  const invoice = async (who: string, customer: number, number: string, date: string, dueDate: string, price: number) => {
    const id = ok(await h.api(who, "POST", "/invoices", { invoiceNumber: number, date, dueDate, customerId: customer, items: [{ description: "work", quantity: 1, unitPrice: price, vatRate: 15 }] }), number).id;
    ok(await h.api(who, "POST", `/invoices/${id}/approve`), `approve ${number}`);
    return Number(id);
  };
  /** Walk every page of a query with `limit`: the rows, in order, with page.total and totals checked constant. */
  const walk = async (query: string, limit: number) => {
    const first = await list(`${query}&limit=${limit}&offset=0`);
    const rows: any[] = [];
    for (let offset = 0; offset < first.page.total; offset += limit) {
      const p = await list(`${query}&limit=${limit}&offset=${offset}`);
      expect([p.page.total, p.totals]).toEqual([first.page.total, first.totals]);
      rows.push(...p.items);
    }
    expect(rows.map((r) => r.id)).toHaveLength(new Set(rows.map((r) => r.id)).size); // no row twice
    expect(rows).toHaveLength(first.page.total);
    return { rows, first };
  };

  beforeAll(async () => {
    await h.cleanup();
    await h.start();
    primePermissionCache(PERMISSION_MATRIX);
    orgId = await h.mkOrg("org");
    await h.mkCompany(orgId, "Cust Co A", "311111111100003"); // the primary company: the session's scope
    adminId = await h.mkUser("admin", PW, orgId, "admin");
    expect(await h.login("admin", h.email("admin"), PW)).toBe(200);
    bank = ok(await h.api("admin", "POST", "/bank-accounts", { name: "Cust Bank", bankName: "SNB", currency: "SAR", isDefault: true }), "bank").id;
    for (const name of ["Alpha", "Beta", "Delta", "Epsilon", "Gamma"]) c[name] = ok(await h.api("admin", "POST", "/customers", { name: `CST ${name}` }), name).id;
    // Alpha: 1,150 past due and 575 not yet due → receivable 1,725, overdue 1,150
    await invoice("admin", c.Alpha, "CST-A1", "2026-10-01", "2026-10-31", 1000);
    await invoice("admin", c.Alpha, "CST-A2", "2026-10-02", "2099-12-31", 500);
    // Beta: 2,300 not yet due
    await invoice("admin", c.Beta, "CST-B1", "2026-10-03", "2099-12-31", 2000);
    // Gamma: a receipt of 500 allocated to nothing → a deposit
    ok(await h.api("admin", "POST", "/payments", { customerId: c.Gamma, amount: 500, paidAt: "2026-10-16", bankAccountId: bank, classification: "unknown" }), "gamma receipt");
    // Delta: an invoice paid in full, then a credit note left unapplied → a credit of 11.50
    const d1 = await invoice("admin", c.Delta, "CST-D1", "2026-10-04", "2099-12-31", 100);
    ok(await h.api("admin", "POST", `/invoices/${d1}/pay`, { amount: 115, bankAccountId: bank, paidAt: "2026-10-05" }), "pay d1");
    const cn = ok(await h.api("admin", "POST", "/invoices", { invoiceNumber: "CST-CN1", date: "2026-10-06", customerId: c.Delta, documentType: "credit_note", originalInvoiceId: d1, noteReason: "Price correction", items: [{ description: "A", quantity: 1, unitPrice: 10, vatRate: 15 }] }), "cn");
    ok(await h.api("admin", "POST", `/invoices/${cn.id}/approve`, {}), "approve cn");
    // Epsilon: nothing at all, and inactive (so is_active=false has a row to find)
    ok(await h.api("admin", "PATCH", `/customers/${c.Epsilon}`, { isActive: false }), "deactivate epsilon");
  }, 240_000);
  afterAll(async () => { await h.stop(); await h.cleanup(); });

  it("each row carries `overdue` — an amount, the part of the receivable past due — beside its position; so does the detail", async () => {
    const all = await list("limit=200");
    const by = Object.fromEntries(all.items.map((i) => [i.name, [i.receivable, i.overdue, i.creditBalance, i.depositBalance]]));
    expect(by).toEqual({
      "CST Alpha": [1725, 1150, 0, 0], "CST Beta": [2300, 0, 0, 0], "CST Delta": [0, 0, 11.5, 0], "CST Epsilon": [0, 0, 0, 0], "CST Gamma": [0, 0, 0, 500],
    });
    expect(all.totals).toMatchObject({ receivable: 4025, overdue: 1150, creditBalance: 11.5, depositBalance: 500 });
    expect(ok(await h.api("admin", "GET", `/customers/${c.Alpha}`), "detail").overdue).toBe(1150);
    // the invoice list's own overdue rule says the same thing about Alpha (one definition)
    const inv = (await h.api("admin", "GET", `/invoices?status=overdue&customer_id=${c.Alpha}`)).body;
    expect([inv.items.map((i: any) => i.invoiceNumber), inv.totals.overdue]).toEqual([["CST-A1"], 1]);
  });

  it("filters, true and false: exact rows, with page.total and totals describing the same set", async () => {
    const od = await list("overdue=true");
    expect([names(od), od.page.total]).toEqual([["CST Alpha"], 1]);
    expect(od.totals).toMatchObject({ receivable: 1725, overdue: 1150, creditBalance: 0, depositBalance: 0 });
    expect(names(await list("overdue=false"))).toEqual(["CST Beta", "CST Delta", "CST Epsilon", "CST Gamma"]);
    const cr = await list("has_credit=true");
    expect([names(cr), cr.totals.creditBalance]).toEqual([["CST Delta"], 11.5]);
    expect(names(await list("has_credit=false"))).toEqual(["CST Alpha", "CST Beta", "CST Epsilon", "CST Gamma"]);
    const dp = await list("has_deposit=true");
    expect([names(dp), dp.totals.depositBalance]).toEqual([["CST Gamma"], 500]);
    expect(names(await list("has_deposit=false"))).toEqual(["CST Alpha", "CST Beta", "CST Delta", "CST Epsilon"]);
    // they combine with each other, the search and is_active — read as written
    expect(names(await list("overdue=false&has_deposit=true"))).toEqual(["CST Gamma"]);
    expect(names(await list("search=alpha&overdue=true"))).toEqual(["CST Alpha"]);
    expect(names(await list("search=alpha&overdue=false"))).toEqual([]);
    expect(names(await list("is_active=false"))).toEqual(["CST Epsilon"]);
    expect(names(await list("is_active=true"))).toEqual(["CST Alpha", "CST Beta", "CST Delta", "CST Gamma"]);
  });

  it("🔴 every sort, both directions, sorted in SQL before the page is cut: walking every page gives the one order", async () => {
    const order = async (query: string) => (await walk(query, 2)).rows.map((r) => r.name.replace("CST ", ""));
    expect(await order("sort=name")).toEqual(["Alpha", "Beta", "Delta", "Epsilon", "Gamma"]);
    expect(await order("sort=name&dir=desc")).toEqual(["Gamma", "Epsilon", "Delta", "Beta", "Alpha"]);
    // a figure sorts largest first unless asked; ties by name
    expect(await order("sort=receivable")).toEqual(["Beta", "Alpha", "Delta", "Epsilon", "Gamma"]);
    expect(await order("sort=receivable&dir=asc")).toEqual(["Delta", "Epsilon", "Gamma", "Alpha", "Beta"]);
    expect(await order("sort=overdue")).toEqual(["Alpha", "Beta", "Delta", "Epsilon", "Gamma"]);
    expect(await order("sort=deposit")).toEqual(["Gamma", "Alpha", "Beta", "Delta", "Epsilon"]);
    expect(await order("sort=credit")).toEqual(["Delta", "Alpha", "Beta", "Epsilon", "Gamma"]);
    expect(await order("sort=receivable&overdue=false")).toEqual(["Beta", "Delta", "Epsilon", "Gamma"]);
  });

  it("🔴 the set-wide totals equal the sum of the rows over EVERY page, and a filter narrows them", async () => {
    const { rows, first } = await walk("overdue=false&sort=receivable", 1);
    const sum = (k: string) => round2(rows.reduce((s, r) => s + r[k], 0));
    const sums = { receivable: sum("receivable"), overdue: sum("overdue"), creditBalance: sum("creditBalance"), depositBalance: sum("depositBalance") };
    expect(first.totals).toMatchObject(sums);
    expect(sums).toEqual({ receivable: 2300, overdue: 0, creditBalance: 11.5, depositBalance: 500 }); // non-zero
    expect(first.totals.netPosition).toBe(round2(2300 - 11.5 - 500));
    const all = await list("limit=200");
    expect(all.totals.receivable).toBe(4025); // the filter narrowed the totals, not only the rows
  });

  it("movement: an invoice falling due moves its customer into `overdue`, and the figures move by exactly its amount", async () => {
    const before = await list("overdue=true");
    await invoice("admin", c.Beta, "CST-B2", "2026-10-07", "2026-11-01", 100); // 115, past due
    const after = await list("overdue=true");
    expect(names(after)).toEqual(["CST Alpha", "CST Beta"]);
    expect(round2(after.totals.overdue - before.totals.overdue)).toBe(115);
    expect(after.items.find((i) => i.name === "CST Beta")!.overdue).toBe(115);
    expect(names(await list("overdue=true&sort=overdue"))).toEqual(["CST Alpha", "CST Beta"]); // 1,150 before 115
    expect(names(await list("has_deposit=true"))).toEqual(["CST Gamma"]); // another filter's set did not move
  });

  it("🔴 isolation: another company's documents, and another organisation, never count; each sees its own", async () => {
    const companyB = await h.mkCompany(orgId, "Cust Co B", "322222222200003");
    // in company B, Delta owes 9,000 past due — a fact of company B only
    await h.inTenant(orgId, companyB, adminId, () => createApproved(invoicesService, {
      invoiceNumber: "CST-B-1", date: "2026-10-01", dueDate: "2026-10-15", customerId: c.Delta,
      items: [{ description: "company B work", quantity: 1, unitPrice: 9000, vatRate: 15 }],
    }, adminId));
    const org2 = await h.mkOrg("other");
    await h.mkCompany(org2, "Other Org Co", "333333333300003");
    await h.mkUser("other", PW, org2, "admin");
    expect(await h.login("other", h.email("other"), PW)).toBe(200);
    const otherCust = ok(await h.api("other", "POST", "/customers", { name: "CST Alpha" }), "other customer").id;
    await invoice("other", otherCust, "CST-O1", "2026-10-01", "2026-10-20", 7000);

    // company A's session: Delta is not overdue here, and nothing of the other organisation appears
    const a = await list("overdue=true&limit=200");
    expect(names(a)).toEqual(["CST Alpha", "CST Beta"]);
    expect(a.totals.overdue).toBe(1265);
    expect((await list("limit=200")).items.map((i) => i.id)).not.toContain(otherCust);
    // company B, in its own scope, sees Delta overdue by ITS invoice (so A's absence is not vacuous)
    const b = await h.inTenant(orgId, companyB, adminId, () => customersService.list({ overdue: true, limit: 200, offset: 0 }));
    expect([b.items.map((i: any) => i.name), b.totals.overdue]).toEqual([["CST Delta"], 10350]);
    // the other organisation sees its own
    const o = await list("overdue=true&limit=200", "other");
    expect([o.items.map((i) => i.id), o.totals.overdue]).toEqual([[otherCust], 8050]);
  });

  it("🔴 every bound is enforced (400, both languages); a boolean is read as written", async () => {
    for (const query of [
      "overdue=yes", "overdue=1", "has_credit=TRUE", "has_deposit=", "is_active=maybe",
      "sort=balance", "sort=", "dir=up", `search=${"a".repeat(201)}`,
      "limit=201", "limit=0", "limit=1.5", "offset=-1",
      "sort=name&sort=receivable", "overdue=true&overdue=false",
    ]) {
      const r = await h.api("admin", "GET", `/customers?${query}`);
      expect([query.slice(0, 40), r.status, typeof r.body?.error, typeof r.body?.errorAr], r.text).toEqual([query.slice(0, 40), 400, "string", "string"]);
      expect(String(r.body.errorAr)).toMatch(/[؀-ۿ]/);
    }
    for (const query of [`search=${"a".repeat(200)}`, "limit=200", "dir=asc", "sort=credit&dir=desc", "has_credit=false"]) {
      expect([query.slice(0, 40), (await h.api("admin", "GET", `/customers?${query}`)).status]).toEqual([query.slice(0, 40), 200]);
    }
    // the stored names are unchanged by any of it
    const { rows } = await pool.query(`SELECT name FROM customers WHERE id = $1`, [c.Alpha]);
    expect(rows[0].name).toBe("CST Alpha");
  });
});
