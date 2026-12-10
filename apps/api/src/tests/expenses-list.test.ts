/**
 * 🔴 19C B1 (batch 3, expenses) — GET /expenses: `vendor_id`, `expense_account_id`, `input_vat_state`, a date range,
 * and `heldVat` in the set-wide totals, on #433's pattern.
 *
 * - Every filter is a condition of the ONE set the rows, `page.total` and the totals read (`expenseConditions`).
 * - `heldVat` is the held-VAT list's own definition (`heldVatAmountSql`): a posted expense's held amount
 *   (`inputVat.pending`), and a draft's VAT while its evidence is awaited. It is asserted equal to the held-VAT list's
 *   own total over the same bills, and to the rows' own fields summed over every page.
 * - `input_vat_state` is each row's `inputVat.state`: a draft has none yet and matches none of the three.
 * - The controller parses the GENERATED query schema: every bound is enforced (400, both languages).
 *
 * Asserted through the route, on tenants of their own: each expense's state and figures; every filter's exact rows,
 * present and absent; the input-VAT states as a partition of the posted expenses; the date range; totals equal to the
 * rows' sums over every page, non-zero and narrowed by a filter; movement (evidence claiming held VAT, a held draft
 * approved); isolation from another company of the organisation and from another organisation, each shown to see its
 * own; every bound.
 *
 * 🔴 WRITTEN RED FIRST: on the previous code the four new parameters were ignored, the totals carried no `heldVat`,
 * and a bad value was answered 200.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PERMISSION_MATRIX, pool } from "@workspace/db";
import { primePermissionCache } from "../lib/rbac";
import { billsService } from "../services/bills.service";
import { bankAccountsService } from "../services/bankAccounts.service";
import { expensesService } from "../services/expenses.service";
import { g04Harness } from "./helpers/g04Harness";

const url = process.env.DATABASE_URL;
const describeDb = !!url && !url.includes("placeholder") ? describe : describe.skip;
const PW = "expenses-list-password-2026";
const round2 = (n: number) => Math.round(n * 100) / 100;

type Totals = { postedAmount: number; postedVat: number; unposted: number; heldVat: number };
type Page = { items: any[]; page: { total: number; limit: number; offset: number }; totals: Totals };
const ZERO: Totals = { postedAmount: 0, postedVat: 0, unposted: 0, heldVat: 0 };

describeDb("19C B1 — GET /expenses: vendor, expense account, input-VAT state and date filters; held VAT in the totals", () => {
  const h = g04Harness("exl");
  let orgId = "", adminId = 0, bank = 0, plainBill = 0;
  const v: Record<string, number> = {};
  const acct: Record<string, number> = {};
  /** expense key → id; the keys name what each expense is for */
  const e: Record<string, number> = {};
  const key = (id: number) => Object.keys(e).find((k) => e[k] === id) ?? `?${id}`;

  const ok = (res: { status: number; body: any; text: string }, what: string) => {
    expect(res.status, `${what}: ${res.text}`).toBeLessThan(300);
    return res.body;
  };
  const list = async (query: string, who = "admin"): Promise<Page> => {
    const res = await h.api(who, "GET", `/expenses?${query}`);
    expect(res.status, res.text).toBe(200);
    return res.body as Page;
  };
  const keys = (p: Page) => p.items.map((i) => key(i.id)).sort();
  const unposted = (i: any) => i.status === "draft" || i.status === "submitted";
  /** What each row says about itself: the figures the totals must sum. */
  const figures = (i: any) => [i.status, Number(i.total), Number(i.vatAmount), i.inputVat.state, Number(i.inputVat.pending), i.vatEvidence.status];
  /** The held-VAT rule, read off each row's own fields: a posted expense's pending; a held draft's VAT. */
  const heldOf = (i: any) =>
    unposted(i)
      ? (i.vatEvidence.status === "awaiting_evidence" || (i.vatEvidence.status === "not_evaluated" && Number(i.vatAmount) > 0) ? Number(i.vatAmount) : 0)
      : (i.inputVat.state === "awaiting_evidence" ? Number(i.inputVat.pending) : 0);
  const sums = (rows: any[]): Totals => ({
    postedAmount: round2(rows.filter((i) => !unposted(i)).reduce((s, i) => s + Number(i.total), 0)),
    postedVat: round2(rows.filter((i) => !unposted(i)).reduce((s, i) => s + Number(i.vatAmount), 0)),
    unposted: rows.filter(unposted).length,
    heldVat: round2(rows.reduce((s, i) => s + heldOf(i), 0)),
  });
  const walk = async (query: string, limit: number) => {
    const first = await list(`${query}&limit=${limit}&offset=0`);
    const rows: any[] = [];
    for (let offset = 0; offset < first.page.total; offset += limit) {
      const p = await list(`${query}&limit=${limit}&offset=${offset}`);
      expect([p.page.total, p.totals]).toEqual([first.page.total, first.totals]);
      rows.push(...p.items);
    }
    expect(rows.map((x) => x.id)).toHaveLength(new Set(rows.map((x) => x.id)).size);
    expect(rows).toHaveLength(first.page.total);
    return { rows, first };
  };
  const record = async (what: string, o: { vendor: number; account: number | null; date: string; kind: string; price: number; expense?: boolean }) => {
    const body: Record<string, unknown> = {
      supplierDocumentKind: o.kind, vendorReference: `EXL-${what}`, billNumber: `EXL-${what}`, date: o.date, dueDate: o.date, vendorId: o.vendor,
      items: [{ description: what, quantity: 1, unitPrice: o.price, vatRate: 15 }],
      ...(o.account != null ? { expenseAccountId: o.account } : {}),
      ...(o.expense === false ? {} : { recordedAsExpense: true, expensePaidFromBankAccountId: bank, expensePaidAt: o.date }),
    };
    return Number(ok(await h.api("admin", "POST", "/bills", body), what).id);
  };
  const approve = async (id: number, what: string) => ok(await h.api("admin", "POST", `/bills/${id}/approve`, {}), `approve ${what}`);

  beforeAll(async () => {
    await h.cleanup();
    await h.start();
    primePermissionCache(PERMISSION_MATRIX);
    orgId = await h.mkOrg("org");
    await h.mkCompany(orgId, "Exp List Co A", "311111111100003"); // the primary company: the session's scope
    adminId = await h.mkUser("admin", PW, orgId, "admin");
    expect(await h.login("admin", h.email("admin"), PW)).toBe(200);
    bank = ok(await h.api("admin", "POST", "/bank-accounts", { name: "EXL Bank", bankName: "SNB", currency: "SAR", isDefault: true }), "bank").id;
    v.Alpha = ok(await h.api("admin", "POST", "/vendors", { name: "EXL Alpha Trading", nameAr: "شركة ألفا للتوريد", taxNumber: "300000000000003" }), "alpha").id;
    v.Beta = ok(await h.api("admin", "POST", "/vendors", { name: "EXL Beta Supplies", taxNumber: "300000000100003" }), "beta").id;
    for (const [k, code] of [["rent", "RENT_UTILITIES"], ["supplies", "OFFICE_SUPPLIES"], ["meals", "FOOD_MEALS"]] as const) {
      acct[k] = (await pool.query(`SELECT id FROM categories WHERE organization_id = $1 AND system_code = $2`, [orgId, code])).rows[0].id;
    }

    // claimed: a tax invoice, posted and paid → its input VAT claimed; nothing held
    e.claimed = await record("claimed", { vendor: v.Alpha, account: acct.rent, date: "2026-10-05", kind: "tax_invoice", price: 1000 }); // 1,150
    await approve(e.claimed, "claimed");
    // held: no tax invoice, posted and paid → its 30 VAT held for evidence
    e.held = await record("held", { vendor: v.Alpha, account: acct.supplies, date: "2026-10-12", kind: "no_tax_invoice", price: 200 }); // 230
    await approve(e.held, "held");
    // meals: an Art. 50 blocked account → its VAT is cost, never input VAT
    e.meals = await record("meals", { vendor: v.Beta, account: acct.meals, date: "2026-10-20", kind: "tax_invoice", price: 100 }); // 115
    await approve(e.meals, "meals");
    // noAccount: names no expense account → matches no account filter; claimed
    e.noAccount = await record("noAccount", { vendor: v.Beta, account: null, date: "2026-10-28", kind: "tax_invoice", price: 50 }); // 57.50
    await approve(e.noAccount, "noAccount");
    // draftHeld: a draft with no tax invoice → no input-VAT state yet; its 60 VAT counts as held
    e.draftHeld = await record("draftHeld", { vendor: v.Beta, account: acct.supplies, date: "2026-11-02", kind: "no_tax_invoice", price: 400 }); // 460
    // draftOk: a draft with a tax invoice → no state, nothing held
    e.draftOk = await record("draftOk", { vendor: v.Alpha, account: acct.rent, date: "2026-11-10", kind: "tax_invoice", price: 300 }); // 345
    // 🔴 PLANTED: an ordinary bill (not an expense), same supplier, account and month → never a row, a count or a total
    plainBill = await record("plain", { vendor: v.Alpha, account: acct.rent, date: "2026-10-07", kind: "tax_invoice", price: 5000, expense: false });
    await approve(plainBill, "plain");
  }, 240_000);
  afterAll(async () => { await h.stop(); await h.cleanup(); });

  const EXPECTED: Record<string, unknown[]> = {
    claimed: ["paid", 1150, 150, "claimed", 0, "evidenced"],
    held: ["paid", 230, 30, "awaiting_evidence", 30, "awaiting_evidence"],
    meals: ["paid", 115, 15, "not_deductible", 0, "not_deductible"],
    noAccount: ["paid", 57.5, 7.5, "claimed", 0, "evidenced"],
    draftHeld: ["draft", 460, 60, null, 0, "awaiting_evidence"],
    draftOk: ["draft", 345, 45, null, 0, "evidenced"],
  };
  const ALL: Totals = { postedAmount: 1552.5, postedVat: 202.5, unposted: 2, heldVat: 90 };

  it("each expense's state and figures; the ordinary bill is in no row, count or total; heldVat is the held-VAT list's own figure", async () => {
    const all = await list("limit=200");
    expect(Object.fromEntries(all.items.map((i) => [key(i.id), figures(i)]))).toEqual(EXPECTED);
    expect(all.page).toEqual({ limit: 200, offset: 0, total: 6 });
    expect(all.items.map((i) => i.id)).not.toContain(plainBill);
    expect(all.totals).toEqual(ALL);
    expect(all.totals).toEqual(sums(all.items));
    // 🔴 one definition read twice: every held bill of this company is an expense, so the held-VAT list's own total is
    // the expense list's heldVat (non-zero, from a posted AND a draft expense)
    const heldList = ok(await h.api("admin", "GET", "/bills/vat-evidence?limit=200"), "held list");
    expect([heldList.items.map((i: any) => key(i.id)).sort(), heldList.totals.heldVat]).toEqual([["draftHeld", "held"], 90]);
  });

  it("vendor_id and expense_account_id: exact rows, and the totals narrow with them", async () => {
    const alpha = await list(`vendor_id=${v.Alpha}&limit=200`);
    expect([keys(alpha), alpha.page.total, alpha.totals]).toEqual([["claimed", "draftOk", "held"], 3, { postedAmount: 1380, postedVat: 180, unposted: 1, heldVat: 30 }]);
    const beta = await list(`vendor_id=${v.Beta}&limit=200`);
    expect([keys(beta), beta.totals]).toEqual([["draftHeld", "meals", "noAccount"], { postedAmount: 172.5, postedVat: 22.5, unposted: 1, heldVat: 60 }]);
    const parts: Record<string, string[]> = {};
    for (const k of ["rent", "supplies", "meals"]) {
      const p = await list(`expense_account_id=${acct[k]}&limit=200`);
      expect(p.items.every((i) => i.expenseAccountId === acct[k]), k).toBe(true);
      expect([k, p.page.total, p.totals]).toEqual([k, p.items.length, sums(p.items)]);
      parts[k] = keys(p);
    }
    expect(parts).toEqual({ rent: ["claimed", "draftOk"], supplies: ["draftHeld", "held"], meals: ["meals"] });
    // the one naming no account is in none of them
    expect(Object.values(parts).flat()).not.toContain("noAccount");
    expect((await list(`expense_account_id=${acct.supplies}&limit=200`)).totals.heldVat).toBe(90);
    // the filters compose with each other and with the existing ones
    expect(keys(await list(`vendor_id=${v.Beta}&status=unposted&limit=200`))).toEqual(["draftHeld"]);
    expect(keys(await list(`vendor_id=${v.Alpha}&expense_account_id=${acct.supplies}&limit=200`))).toEqual(["held"]);
    expect(keys(await list(`vendor_id=${v.Alpha}&q=EXL-draftOk&limit=200`))).toEqual(["draftOk"]);
  });

  it("🔴 input_vat_state partitions the POSTED expenses; every row carries the state it was filtered by; a draft has none", async () => {
    const parts: Record<string, string[]> = {};
    for (const state of ["claimed", "awaiting_evidence", "not_deductible"]) {
      const p = await list(`input_vat_state=${state}&limit=200`);
      expect(p.items.every((i) => i.inputVat.state === state), state).toBe(true);
      expect([state, p.page.total, p.totals]).toEqual([state, p.items.length, sums(p.items)]);
      parts[state] = keys(p);
    }
    expect(parts).toEqual({ claimed: ["claimed", "noAccount"], awaiting_evidence: ["held"], not_deductible: ["meals"] });
    expect(Object.values(parts).flat().sort()).toEqual(keys(await list("status=posted&limit=200")));
    // the drafts are in none of the three: no state yet
    expect(Object.values(parts).flat()).not.toContain("draftHeld");
    expect(Object.values(parts).flat()).not.toContain("draftOk");
    expect((await list("input_vat_state=awaiting_evidence&limit=200")).totals).toEqual({ postedAmount: 230, postedVat: 30, unposted: 0, heldVat: 30 });
  });

  it("a date range is inclusive at both ends, on the expense date, and narrows the totals", async () => {
    const p = await list("date_from=2026-10-12&date_to=2026-10-28&limit=200");
    expect([keys(p), p.totals]).toEqual([["held", "meals", "noAccount"], { postedAmount: 402.5, postedVat: 52.5, unposted: 0, heldVat: 30 }]);
    expect(keys(await list("date_to=2026-10-05&limit=200"))).toEqual(["claimed"]);
    expect(keys(await list("date_from=2026-11-10&limit=200"))).toEqual(["draftOk"]);
    expect(keys(await list("date_from=2026-11-02&date_to=2026-11-02&limit=200"))).toEqual(["draftHeld"]);
    const none = await list("date_from=2027-01-01&limit=200");
    expect([none.items, none.page.total, none.totals]).toEqual([[], 0, ZERO]);
  });

  it("🔴 the set-wide totals equal the sum of the rows over EVERY page, and are non-zero", async () => {
    for (const query of ["", `vendor_id=${v.Beta}`, `expense_account_id=${acct.supplies}`, "input_vat_state=claimed", "date_from=2026-10-12"]) {
      const { rows, first } = await walk(query, 1);
      expect(first.totals, query).toEqual(sums(rows));
      expect(first.totals.postedAmount + first.totals.heldVat, query).toBeGreaterThan(0);
    }
    // a page is never the set: page 1 of 3 holds one expense and the totals still hold all three
    const p = await list(`vendor_id=${v.Alpha}&limit=1`);
    expect([p.items.length, p.page.total, p.totals.postedAmount, p.totals.heldVat]).toEqual([1, 3, 1380, 30]);
  });

  it("movement: evidence claims the held VAT and moves the expense to claimed; approving the held draft keeps its VAT held", async () => {
    ok(await h.api("admin", "POST", `/bills/${e.held}/evidence`, { supplierDocumentKind: "tax_invoice", evidenceDate: "2026-10-25" }), "evidence");
    const after = await list("limit=200");
    expect(after.totals).toEqual({ ...ALL, heldVat: 60 });
    expect(keys(await list("input_vat_state=awaiting_evidence&limit=200"))).toEqual([]);
    expect(keys(await list("input_vat_state=claimed&limit=200"))).toEqual(["claimed", "held", "noAccount"]);

    // a held draft posted: its 60 is now the posted expense's pending — still held, now posted
    const posted = await approve(e.draftHeld, "draftHeld");
    expect([posted.status, posted.inputVat.state, posted.inputVat.pending]).toEqual(["paid", "awaiting_evidence", 60]);
    const now = await list("limit=200");
    expect(now.totals).toEqual({ postedAmount: 2012.5, postedVat: 262.5, unposted: 1, heldVat: 60 });
    expect(now.totals).toEqual(sums(now.items));
    expect(keys(await list("input_vat_state=awaiting_evidence&limit=200"))).toEqual(["draftHeld"]);
    expect(keys(await list("status=unposted&limit=200"))).toEqual(["draftOk"]);
  });

  it("🔴 isolation: another company's expenses, and another organisation's, never count; each sees its own", async () => {
    const companyB = await h.mkCompany(orgId, "Exp List Co B", "322222222200003");
    const bBank = (await h.inTenant(orgId, companyB, adminId, () => bankAccountsService.create({ name: "EXL B Bank", bankName: "SNB", currency: "SAR", isDefault: true }))) as { id: number };
    const bExpense = (await h.inTenant(orgId, companyB, adminId, () => billsService.create({
      date: "2026-10-12", vendorId: v.Alpha, vendorReference: "EXL-B-1", supplierDocumentKind: "no_tax_invoice", subtotal: 800, vatAmount: 120, total: 920, items: [],
      recordedAsExpense: true, expensePaidFromBankAccountId: bBank.id, expensePaidAt: "2026-10-12",
    } as never, adminId))) as { id: number };
    const org2 = await h.mkOrg("other");
    await h.mkCompany(org2, "Other Org Co", "333333333300003");
    await h.mkUser("other", PW, org2, "admin");
    expect(await h.login("other", h.email("other"), PW)).toBe(200);
    const otherBank = ok(await h.api("other", "POST", "/bank-accounts", { name: "Other Bank", bankName: "SNB", currency: "SAR", isDefault: true }), "other bank").id;
    const otherVendor = ok(await h.api("other", "POST", "/vendors", { name: "EXL Alpha Trading", taxNumber: "300000000000003" }), "other vendor").id;
    const otherExpense = ok(await h.api("other", "POST", "/bills", {
      supplierDocumentKind: "no_tax_invoice", vendorReference: "EXL-O-1", billNumber: "EXL-O-1", date: "2026-10-12", dueDate: "2026-10-12", vendorId: otherVendor,
      items: [{ description: "other", quantity: 1, unitPrice: 600, vatRate: 15 }], recordedAsExpense: true, expensePaidFromBankAccountId: otherBank, expensePaidAt: "2026-10-12",
    }), "other expense").id;

    // company A's session: neither appears, in the rows, the counts or the totals — under the filters that would admit them
    for (const q of ["", `vendor_id=${v.Alpha}`, "date_from=2026-10-12&date_to=2026-10-12", "status=unposted"]) {
      const a = await list(`${q}&limit=200`);
      expect([q, a.items.map((i) => i.id).includes(bExpense.id), a.items.map((i) => i.id).includes(otherExpense)]).toEqual([q, false, false]);
      expect(a.totals, q).toEqual(sums(a.items));
    }
    expect((await list("limit=200")).page.total).toBe(6);
    // company B, in its own scope, sees its own draft and its held VAT (so A's absence is not vacuous)
    const b = await h.inTenant(orgId, companyB, adminId, () => expensesService.list({ limit: 200, offset: 0 }));
    expect([b.items.map((i: { id: number }) => i.id), b.page.total, b.totals]).toEqual([[bExpense.id], 1, { postedAmount: 0, postedVat: 0, unposted: 1, heldVat: 120 }]);
    // the other organisation sees its own
    const o = await list("limit=200", "other");
    expect([o.items.map((i) => i.id), o.page.total, o.totals]).toEqual([[otherExpense], 1, { postedAmount: 0, postedVat: 0, unposted: 1, heldVat: 90 }]);
  });

  it("🔴 every bound is enforced (400, both languages)", async () => {
    for (const query of [
      "vendor_id=0", "vendor_id=1.5", "vendor_id=abc", "expense_account_id=0", "expense_account_id=-3",
      "input_vat_state=held", "input_vat_state=", "status=open", "date_from=2026-02-30", "date_from=2026-1-01",
      "date_to=yesterday", "limit=201", "limit=0", "limit=2.5", "offset=-1", `q=${"x".repeat(201)}`,
      "input_vat_state=claimed&input_vat_state=not_deductible", `vendor_id=${v.Alpha}&vendor_id=${v.Beta}`,
    ]) {
      const res = await h.api("admin", "GET", `/expenses?${query}`);
      expect([query, res.status, typeof res.body?.error, typeof res.body?.errorAr], res.text).toEqual([query, 400, "string", "string"]);
      expect(String(res.body.errorAr)).toMatch(/[؀-ۿ]/);
    }
    for (const query of [
      "limit=200", "input_vat_state=not_deductible", `expense_account_id=${acct.rent}`, "date_from=2026-02-28&date_to=2026-12-31",
      `vendor_id=${v.Beta}&offset=1`, "status=posted", `q=${"x".repeat(200)}`,
    ]) {
      expect([query, (await h.api("admin", "GET", `/expenses?${query}`)).status]).toEqual([query, 200]);
    }
  });
});
