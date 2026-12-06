/**
 * 🔴 19C #4 / B1 — GET /journal-entries `source` and a date range, on #433's pattern.
 *
 * - Every filter is a condition in `jeConditions`, which `list` (the rows) and `listMeta` (`page.total`) both read, so the
 *   two describe ONE set. One table, so no join and no `IN`. (No money total, by design: an entry's debits equal its
 *   credits, so a cross-entry sum would mean nothing — the page carries a count.)
 * - Sorting (date, then id, newest first) happens in SQL before LIMIT/OFFSET: walking the pages yields the set once, in
 *   order.
 * - `source` is the entry's `source_type` (T1d), the tag EVERY entry carries; each row now says it (`sourceType`).
 * - The controller parses the GENERATED query schema: every bound the spec declares is enforced (400, both languages),
 *   plus the two it cannot say (a real day, a whole page number).
 *
 * Asserted through the route, on tenants of their own: presence and absence of exact rows; the range's ends included;
 * movement; every page walked; isolation from another company of the organisation and from another organisation, each
 * shown to see its own; every bound; and the spec's `source` enum equal to `JOURNAL_SOURCE_TYPES` and to the database
 * CHECK (one list, three places, held together here).
 *
 * 🔴 WRITTEN RED FIRST: on the previous code `source` and the dates were ignored (every query returned the whole list),
 * a bad value was answered 200, `limit=201` was clamped to 200, and rows carried no `sourceType`.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { pool, PERMISSION_MATRIX, JOURNAL_SOURCE_TYPES } from "@workspace/db";
import { ListJournalEntriesQueryParams } from "@workspace/api-zod";
import { primePermissionCache } from "../lib/rbac";
import { journalEntriesService } from "../services/journalEntries.service";
import { g04Harness } from "./helpers/g04Harness";

const url = process.env.DATABASE_URL;
const describeDb = !!url && !url.includes("placeholder") ? describe : describe.skip;
const PW = "je-source-dates-password-2026";

type Page = { items: any[]; page: { total: number; limit: number; offset: number } };

describeDb("19C #4 — GET /journal-entries source and date range: the list-query pattern", () => {
  const h = g04Harness("jesd");
  let orgId = "", companyA = "", adminId = 0;
  let office = 0, income = 0, customer = 0, bank = 0;
  const je: Record<string, number> = {};

  const ok = (r: { status: number; body: any; text: string }, what: string) => {
    expect(r.status, `${what}: ${r.text}`).toBeLessThan(300);
    return r.body;
  };
  const list = async (query: string, who = "admin"): Promise<Page> => {
    const r = await h.api(who, "GET", `/journal-entries?${query}`);
    expect(r.status, r.text).toBe(200);
    return r.body as Page;
  };
  const ids = (p: Page) => new Set(p.items.map((i) => i.id));
  const account = async (code: string) =>
    Number((await pool.query(`SELECT id FROM categories WHERE organization_id = $1 AND system_code = $2 AND is_posting`, [orgId, code])).rows[0].id);
  const entryOf = async (sourceType: string, sourceId: number) => {
    const { rows } = await pool.query(`SELECT id FROM journal_entries WHERE organization_id = $1 AND source_type = $2 AND source_id = $3`, [orgId, sourceType, sourceId]);
    expect(rows, `${sourceType} ${sourceId}: exactly one entry`).toHaveLength(1);
    return Number(rows[0].id);
  };
  const manual = async (who: string, date: string, amount: number, approveAs: string | null) => {
    const created = ok(await h.api(who, "POST", "/journal-entries", { date, description: `JE source ${date}`, lines: [
      { accountId: office, accountName: "Office", debitAmount: amount, creditAmount: 0 },
      { accountId: income, accountName: "Income", debitAmount: 0, creditAmount: amount }] }), `manual ${date}`);
    if (approveAs) ok(await h.api(approveAs, "POST", `/journal-entries/${created.id}/approve`, {}), `approve ${date}`);
    return Number(created.id);
  };

  beforeAll(async () => {
    await h.cleanup();
    await h.start();
    primePermissionCache(PERMISSION_MATRIX);
    orgId = await h.mkOrg("org");
    companyA = await h.mkCompany(orgId, "JE Co A", "311111111100003"); // the primary company: the session's scope
    adminId = await h.mkUser("admin", PW, orgId, "admin");
    await h.mkUser("checker", PW, orgId, "accountant");
    for (const who of ["admin", "checker"]) expect(await h.login(who, h.email(who), PW), `login ${who}`).toBe(200);
    office = await account("OFFICE_SUPPLIES");
    income = await account("SALES");
    customer = ok(await h.api("admin", "POST", "/customers", { name: "JE Source Customer" }), "customer").id;
    bank = ok(await h.api("admin", "POST", "/bank-accounts", { name: "JE Bank", bankName: "SNB", currency: "SAR", isDefault: true }), "bank").id;
    // three manual entries (two posted, one draft), two invoices' entries, one receipt's entry
    je.m1 = await manual("admin", "2026-10-05", 100, "checker");
    je.m2 = await manual("admin", "2026-10-15", 200, "checker");
    je.m3 = await manual("admin", "2026-10-25", 300, null);
    const invoice = async (number: string, date: string) => {
      const id = ok(await h.api("admin", "POST", "/invoices", { invoiceNumber: number, date, dueDate: "2099-12-31", customerId: customer, items: [{ description: "work", quantity: 1, unitPrice: 1000, vatRate: 15 }] }), number).id;
      ok(await h.api("admin", "POST", `/invoices/${id}/approve`), `approve ${number}`);
      return Number(id);
    };
    const i1 = await invoice("JE-INV-1", "2026-10-10");
    const i2 = await invoice("JE-INV-2", "2026-10-20");
    ok(await h.api("admin", "POST", `/invoices/${i1}/pay`, { amount: 1150, bankAccountId: bank, paidAt: "2026-10-22" }), "pay i1");
    je.i1 = await entryOf("invoice", i1);
    je.i2 = await entryOf("invoice", i2);
    const { rows } = await pool.query(`SELECT id FROM journal_entries WHERE organization_id = $1 AND source_type = 'customer_payment'`, [orgId]);
    expect(rows, "the receipt wrote one entry").toHaveLength(1);
    je.p = Number(rows[0].id);
  }, 180_000);
  afterAll(async () => { await h.stop(); await h.cleanup(); });

  it("presence and absence: `source` returns exactly that source's entries, and each row says its source", async () => {
    const all = await list("limit=200");
    expect(ids(all)).toEqual(new Set([je.m1, je.m2, je.m3, je.i1, je.i2, je.p]));
    expect(all.page.total).toBe(6);
    const man = await list("source=manual&limit=200");
    expect(ids(man)).toEqual(new Set([je.m1, je.m2, je.m3]));
    expect([man.page.total, man.items.every((i) => i.sourceType === "manual")]).toEqual([3, true]);
    const inv = await list("source=invoice&limit=200");
    expect([ids(inv), inv.page.total]).toEqual([new Set([je.i1, je.i2]), 2]);
    expect(inv.items.map((i) => i.sourceType)).toEqual(["invoice", "invoice"]);
    expect(ids(await list("source=customer_payment"))).toEqual(new Set([je.p]));
    // a real tag no entry here carries: nothing, counted as nothing
    const none = await list("source=bill");
    expect([none.items, none.page.total]).toEqual([[], 0]);
    // the unfiltered rows say their sources too, and the detail does
    expect(Object.fromEntries(all.items.map((i) => [i.id, i.sourceType]))).toEqual({
      [je.m1]: "manual", [je.m2]: "manual", [je.m3]: "manual", [je.i1]: "invoice", [je.i2]: "invoice", [je.p]: "customer_payment",
    });
    expect(ok(await h.api("admin", "GET", `/journal-entries/${je.p}`), "detail").sourceType).toBe("customer_payment");
    // conditions combine: one set, read by the rows and the count alike
    const posted = await list("source=manual&status=posted");
    expect([ids(posted), posted.page.total]).toEqual([new Set([je.m1, je.m2]), 2]);
    const later = await list("source=manual&date_from=2026-10-10");
    expect([ids(later), later.page.total]).toEqual([new Set([je.m2, je.m3]), 2]);
  });

  it("the date range: both ends included, either end alone, and a range that holds nothing", async () => {
    const r = await list("date_from=2026-10-10&date_to=2026-10-20");
    expect([ids(r), r.page.total]).toEqual([new Set([je.i1, je.m2, je.i2]), 3]); // the 10th and the 20th are in
    expect(ids(await list("date_from=2026-10-11&date_to=2026-10-19"))).toEqual(new Set([je.m2]));
    expect(ids(await list("date_to=2026-10-10"))).toEqual(new Set([je.m1, je.i1]));
    expect(ids(await list("date_from=2026-10-22"))).toEqual(new Set([je.p, je.m3]));
    const empty = await list("date_from=2026-11-01");
    expect([empty.items, empty.page.total]).toEqual([[], 0]);
  });

  it("🔴 walking EVERY page: no row twice, the pages joined are the one ordering, and page.total is the set's size", async () => {
    const query = "date_from=2026-10-10";
    const first = await list(`${query}&limit=2&offset=0`);
    expect(first.page.total).toBe(5);
    const walked: any[] = [];
    for (let offset = 0; offset < first.page.total; offset += 2) {
      const page = await list(`${query}&limit=2&offset=${offset}`);
      expect(page.page.total).toBe(first.page.total);
      expect(page.items.length).toBeLessThanOrEqual(2);
      walked.push(...page.items);
    }
    expect(walked.map((i) => i.id)).toHaveLength(new Set(walked.map((i) => i.id)).size);
    expect(new Set(walked.map((i) => i.id))).toEqual(new Set([je.i1, je.m2, je.i2, je.p, je.m3]));
    // sorted in SQL before LIMIT/OFFSET: date desc, then id desc
    const sorted = [...walked].sort((a, b) => (a.date === b.date ? b.id - a.id : a.date < b.date ? 1 : -1));
    expect(walked.map((i) => i.id)).toEqual(sorted.map((i) => i.id));
    expect(walked.map((i) => i.date)).toEqual(["2026-10-25", "2026-10-22", "2026-10-20", "2026-10-15", "2026-10-10"]);
    // narrower than the unfiltered set
    expect((await list("limit=1")).page.total).toBe(6);
  });

  it("movement: an entry written later is found by the same filters, and only by them", async () => {
    const beforeManual = (await list("source=manual")).page.total;
    const beforeRange = (await list("date_from=2026-10-10&date_to=2026-10-20")).page.total;
    const beforeInvoice = (await list("source=invoice")).page.total;
    const m4 = await manual("admin", "2026-10-12", 50, null);
    const afterManual = await list("source=manual&limit=200");
    expect([afterManual.page.total, ids(afterManual).has(m4)]).toEqual([beforeManual + 1, true]);
    const afterRange = await list("date_from=2026-10-10&date_to=2026-10-20&limit=200");
    expect([afterRange.page.total, ids(afterRange).has(m4)]).toEqual([beforeRange + 1, true]);
    expect((await list("source=invoice")).page.total).toBe(beforeInvoice); // another source's set did not move
    expect(ids(await list("date_from=2026-10-21&limit=200")).has(m4)).toBe(false);
    je.m4 = m4;
  });

  it("🔴 isolation: another company of the organisation, and another organisation, never appear; each sees its own", async () => {
    const companyB = await h.mkCompany(orgId, "JE Co B", "322222222200003");
    const bEntry = await h.inTenant(orgId, companyB, adminId, () => journalEntriesService.create({ date: "2026-10-15", description: "company B manual", lines: [
      { accountId: office, accountName: "Office", debitAmount: 70, creditAmount: 0 },
      { accountId: income, accountName: "Income", debitAmount: 0, creditAmount: 70 }] }, adminId));
    const org2 = await h.mkOrg("other");
    await h.mkCompany(org2, "Other Org Co", "333333333300003");
    await h.mkUser("other", PW, org2, "admin");
    expect(await h.login("other", h.email("other"), PW)).toBe(200);
    const otherOffice = Number((await pool.query(`SELECT id FROM categories WHERE organization_id = $1 AND system_code = 'OFFICE_SUPPLIES' AND is_posting`, [org2])).rows[0].id);
    const otherIncome = Number((await pool.query(`SELECT id FROM categories WHERE organization_id = $1 AND system_code = 'SALES' AND is_posting`, [org2])).rows[0].id);
    const otherEntry = ok(await h.api("other", "POST", "/journal-entries", { date: "2026-10-15", description: "other org manual", lines: [
      { accountId: otherOffice, accountName: "Office", debitAmount: 80, creditAmount: 0 },
      { accountId: otherIncome, accountName: "Income", debitAmount: 0, creditAmount: 80 }] }), "other entry").id;

    // company A's session: its own entries only, under every filter
    const a = await list("source=manual&date_from=2026-10-15&date_to=2026-10-15&limit=200");
    expect([ids(a), a.page.total]).toEqual([new Set([je.m2]), 1]);
    const aAll = await list("source=manual&limit=200");
    expect(ids(aAll).has(bEntry.id) || ids(aAll).has(otherEntry)).toBe(false);
    // company B, in its own scope, sees ITS entry under the same filters (so A's absence is not vacuous)
    const b = await h.inTenant(orgId, companyB, adminId, () => journalEntriesService.list({ sourceType: "manual", dateFrom: "2026-10-15", dateTo: "2026-10-15", limit: 200, offset: 0 }));
    expect([b.items.map((i: any) => i.id), b.page.total]).toEqual([[bEntry.id], 1]);
    // the other organisation sees its own, and nothing of ours
    const o = await list("source=manual&limit=200", "other");
    expect([o.items.map((i) => i.id), o.page.total]).toEqual([[otherEntry], 1]);
  });

  it("🔴 every bound is enforced (400, both languages), and the edges that are allowed pass", async () => {
    for (const query of [
      "source=nonsense", "status=submitted", "status=nonsense",
      "date_from=2026-02-30", "date_to=2026-13-01", "date_from=15-10-2026", "date_from=2026-10-1", "date_from=",
      "limit=201", "limit=0", "limit=1.5", "offset=-1", "offset=0.5", "limit=abc",
      "source=manual&source=invoice", "date_from=2026-10-01&date_from=2026-10-02", "status=posted&status=draft",
    ]) {
      const r = await h.api("admin", "GET", `/journal-entries?${query}`);
      expect([query, r.status, typeof r.body?.error, typeof r.body?.errorAr], r.text).toEqual([query, 400, "string", "string"]);
      expect(String(r.body.errorAr)).toMatch(/[؀-ۿ]/);
    }
    for (const query of ["limit=200", "limit=1", "offset=0", "date_from=2026-02-28&date_to=2024-02-29", "status=reversed", "source=legacy_unclassified"]) {
      expect([query, (await h.api("admin", "GET", `/journal-entries?${query}`)).status]).toEqual([query, 200]);
    }
  });

  it("🔴 `source` is ONE list: the spec's enum = JOURNAL_SOURCE_TYPES = the database CHECK", async () => {
    const shape = ListJournalEntriesQueryParams.shape.source;
    const specValues = new Set<string>((shape as any).unwrap().options);
    expect(specValues).toEqual(new Set(JOURNAL_SOURCE_TYPES));
    const { rows } = await pool.query(`SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'journal_entries_source_type_chk'`);
    expect(rows, "the CHECK exists").toHaveLength(1);
    const checkValues = new Set([...String(rows[0].def).matchAll(/'([a-z_]+)'::text/g)].map((m) => m[1]));
    expect(checkValues).toEqual(new Set(JOURNAL_SOURCE_TYPES));
  });
});
