/**
 * 🔴 19C B1 (batch 3, payments) — GET /payments and GET /payments/refunds: the envelope with `page.total`, a date
 * range, set-wide totals, `allocation_state` and `classification`, on #433's pattern.
 *
 * - Where a receipt's money is, and what its deposit is, are ONE SQL definition (`paymentPositionsSql()`), read by the
 *   rows' `allocationState`, both filters, `page.total` and the totals. The detail of a receipt read alone applies the
 *   same rule to the same three figures; the two are asserted equal on every receipt seeded here.
 * - The refunds page on their own (`limit`/`offset` of their own) and carry their own count and total.
 * - Both controllers parse the GENERATED query schema: every bound is enforced (400, both languages).
 *
 * Asserted through the route, on tenants of their own: each receipt's figures and state (and the detail's); every
 * state and classification's exact rows, as partitions; the date range; totals equal to the rows' sums over every
 * page, non-zero and narrowed by a filter; a corrected allocation counting for nothing; movement (allocating part of a
 * deposit, reclassifying one); the refunds' own paging; isolation from another company of the organisation and from
 * another organisation, each shown to see its own; every bound.
 *
 * 🔴 WRITTEN RED FIRST: on the previous code both lists answered a bare array, the new parameters were ignored, rows
 * carried no `allocationState`, and a bad value was answered 200.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PERMISSION_MATRIX, pool } from "@workspace/db";
import { primePermissionCache } from "../lib/rbac";
import { paymentsService } from "../services/payments.service";
import { bankAccountsService } from "../services/bankAccounts.service";
import { fixtureQuery } from "./helpers/journalFixtures";
import { g04Harness } from "./helpers/g04Harness";

const url = process.env.DATABASE_URL;
const describeDb = !!url && !url.includes("placeholder") ? describe : describe.skip;
const PW = "payments-list-password-2026";
const round2 = (n: number) => Math.round(n * 100) / 100;

type Totals = { amount: number; allocatedAmount: number; refundedAmount: number; unappliedAmount: number };
type Page<T = Totals> = { items: any[]; page: { total: number; limit: number; offset: number }; totals: T };

describeDb("19C B1 — GET /payments envelope, dates, allocation state, classification; GET /payments/refunds envelope", () => {
  const h = g04Harness("pyl");
  let orgId = "", companyA = "", adminId = 0, bank = 0, reversedOpening = 0;
  const c: Record<string, number> = {};
  /** receipt key → id; the keys name what each receipt is for */
  const r: Record<string, number> = {};
  const inv: Record<string, number> = {};
  const key = (id: number) => Object.keys(r).find((k) => r[k] === id) ?? `?${id}`;

  const ok = (res: { status: number; body: any; text: string }, what: string) => {
    expect(res.status, `${what}: ${res.text}`).toBeLessThan(300);
    return res.body;
  };
  const list = async (query: string, who = "admin"): Promise<Page> => {
    const res = await h.api(who, "GET", `/payments?${query}`);
    expect(res.status, res.text).toBe(200);
    return res.body as Page;
  };
  const refunds = async (query: string): Promise<Page<{ amount: number }>> => {
    const res = await h.api("admin", "GET", `/payments/refunds?${query}`);
    expect(res.status, res.text).toBe(200);
    return res.body as Page<{ amount: number }>;
  };
  const keys = (p: Page) => p.items.map((i) => key(i.id)).sort();
  const figures = (i: any) => [i.amount, i.allocatedAmount, i.refundedAmount, i.unappliedAmount, i.allocationState];
  const invoice = async (customer: number | null, number: string, price: number) => {
    const id = ok(await h.api("admin", "POST", "/invoices", { invoiceNumber: number, date: "2026-10-01", dueDate: "2099-12-31", customerId: customer, items: [{ description: "work", quantity: 1, unitPrice: price, vatRate: 15 }] }), number).id;
    ok(await h.api("admin", "POST", `/invoices/${id}/approve`), `approve ${number}`);
    return Number(id);
  };
  const receive = async (what: string, body: Record<string, unknown>) =>
    ok(await h.api("admin", "POST", "/payments", { bankAccountId: bank, ...body }), what);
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
  const sums = (rows: any[]): Totals => ({
    amount: round2(rows.reduce((s, x) => s + x.amount, 0)),
    allocatedAmount: round2(rows.reduce((s, x) => s + x.allocatedAmount, 0)),
    refundedAmount: round2(rows.reduce((s, x) => s + x.refundedAmount, 0)),
    unappliedAmount: round2(rows.reduce((s, x) => s + x.unappliedAmount, 0)),
  });

  beforeAll(async () => {
    await h.cleanup();
    await h.start();
    primePermissionCache(PERMISSION_MATRIX);
    orgId = await h.mkOrg("org");
    companyA = await h.mkCompany(orgId, "Pay List Co A", "311111111100003"); // the primary company: the session's scope
    adminId = await h.mkUser("admin", PW, orgId, "admin");
    expect(await h.login("admin", h.email("admin"), PW)).toBe(200);
    bank = ok(await h.api("admin", "POST", "/bank-accounts", { name: "PYL Bank", bankName: "SNB", currency: "SAR", isDefault: true }), "bank").id;
    c.Alpha = ok(await h.api("admin", "POST", "/customers", { name: "PYL Alpha" }), "alpha").id;
    c.Beta = ok(await h.api("admin", "POST", "/customers", { name: "PYL Beta" }), "beta").id;
    inv.A1 = await invoice(c.Alpha, "PYL-A1", 1000); // 1,150
    inv.A2 = await invoice(c.Alpha, "PYL-A2", 500); // 575
    inv.A3 = await invoice(c.Alpha, "PYL-A3", 100); // 115
    inv.W1 = await invoice(null, "PYL-W1", 200); // 230, a simplified (B2C) invoice naming no customer
    inv.B1 = await invoice(c.Beta, "PYL-B1", 400); // 460

    // full: 1,150 settling A1 → fully allocated; nothing held, nothing classified → no classification
    r.full = (await receive("full", { customerId: c.Alpha, amount: 1150, paidAt: "2026-10-05", allocations: [{ invoiceId: inv.A1, amount: 1150 }] })).id;
    // partly: 1,000, 575 to A2 → 425 held; nobody has said what it is → unknown
    r.partly = (await receive("partly", { customerId: c.Alpha, amount: 1000, paidAt: "2026-10-10", allocations: [{ invoiceId: inv.A2, amount: 575 }] })).id;
    // corrected: 115 to A3, the allocation then corrected → allocated 0 (a reversed allocation counts for nothing)
    const corrected = await receive("corrected", { customerId: c.Alpha, amount: 115, paidAt: "2026-10-20", allocations: [{ invoiceId: inv.A3, amount: 115 }] });
    r.corrected = corrected.id;
    ok(await h.api("admin", "POST", `/payments/allocations/${corrected.allocations[0].id}/unallocate`, { reason: "allocated to the wrong invoice" }), "unallocate");
    // advance: 2,000 on account, classified an advance
    r.advance = (await receive("advance", { customerId: c.Beta, amount: 2000, paidAt: "2026-11-01" })).id;
    ok(await h.api("admin", "POST", `/payments/${r.advance}/classify`, { classification: "advance", vatCategory: "S" }), "classify advance");
    // refunded: 300 paid by mistake, all refunded → nothing held, nothing allocated; still shows its classification
    r.refunded = (await receive("refunded", { customerId: c.Beta, amount: 300, paidAt: "2026-11-05" })).id;
    ok(await h.api("admin", "POST", `/payments/${r.refunded}/classify`, { classification: "erroneous" }), "classify erroneous");
    ok(await h.api("admin", "POST", "/payments/refunds", { customerId: c.Beta, origin: "deposit", paymentId: r.refunded, amount: 300, bankAccountId: bank, reason: "paid twice", refundedAt: "2026-11-06" }), "refund 300");
    // security: 400 held as security, 100 of it refunded → 300 on account
    r.security = (await receive("security", { customerId: c.Beta, amount: 400, paidAt: "2026-11-10" })).id;
    ok(await h.api("admin", "POST", `/payments/${r.security}/classify`, { classification: "security_deposit" }), "classify security");
    ok(await h.api("admin", "POST", "/payments/refunds", { customerId: c.Beta, origin: "deposit", paymentId: r.security, amount: 100, bankAccountId: bank, reason: "part returned", refundedAt: "2026-11-12" }), "refund 100");
    // anonymous: 230 naming no customer, settling the B2C invoice W1 in full (the product refuses a no-customer receipt
    // held on account, and lets it settle only an invoice naming no customer) → fully allocated; no classification
    r.anonymous = (await receive("anonymous", { amount: 230, paidAt: "2026-11-15", allocations: [{ invoiceId: inv.W1, amount: 230 }] })).id;
    // migrated: an opening deposit of 700 (the AP-1 suite's fixture: a committed batch's advance) → classified "migrated"
    const batch = (await pool.query(
      `INSERT INTO migration_batches (organization_id, company_id, source_system, cutover_date, opening_date, status) VALUES ($1,$2,'OldERP','2026-01-01','2025-12-31','draft') RETURNING id`, [orgId, companyA])).rows[0].id;
    const fixtureEntry = async (no: string) => {
      const id = (await fixtureQuery(pool, `INSERT INTO journal_entries (organization_id, company_id, entry_number, date, description, status, source_type) VALUES ($1,$2,$3,'2025-12-31','opening','draft', 'test_fixture') RETURNING id`, [orgId, companyA, no])).rows[0].id;
      await pool.query(`UPDATE journal_entries SET status = 'posted' WHERE id = $1`, [id]);
      return id;
    };
    const openingDeposit = async (sourceId: string, amount: number) => {
      const adv = (await pool.query(
        `INSERT INTO migration_advances (organization_id, company_id, batch_id, source_system, source_id, party_source_id, bank_source_code, amount, received_at, vat_position)
         VALUES ($1,$2,$3,'OldERP',$4,'C-1','BANK1',$5,'2025-11-20','unknown') RETURNING id`, [orgId, companyA, batch, sourceId, amount])).rows[0].id;
      const id = (await pool.query(
        `INSERT INTO payments (organization_id, company_id, direction, party_type, customer_id, bank_account_id, amount, paid_at, source, journal_entry_id, migration_advance_id)
         VALUES ($1,$2,'in','customer',$3,$4,$5,'2025-12-31','opening',$6,$7) RETURNING id`, [orgId, companyA, c.Alpha, bank, amount, await fixtureEntry(`MIG-${sourceId}`), adv])).rows[0].id as number;
      // the commit records the payment it resolved the advance to (the deposit-reversal trigger reads it)
      await pool.query(`UPDATE migration_advances SET resolved_payment_id = $1 WHERE id = $2`, [id, adv]);
      return id;
    };
    r.migrated = await openingDeposit("PYL-1", 700);
    // 🔴 PLANTED: a second opening deposit of 900, then reversed (Policy C) → history, never a row, a count or a total
    reversedOpening = await openingDeposit("PYL-2", 900);
    await pool.query(`UPDATE migration_batches SET status = 'committed' WHERE id = $1`, [batch]);
    await pool.query(
      `INSERT INTO migration_deposit_reversals (organization_id, company_id, payment_id, batch_id, reversal_journal_entry_id, reason) VALUES ($1,$2,$3,$4,$5,'planted reversal')`,
      [orgId, companyA, reversedOpening, batch, await fixtureEntry("MIG-PYL-2-REV")]);
  }, 240_000);
  afterAll(async () => { await h.stop(); await h.cleanup(); });

  const EXPECTED: Record<string, unknown[]> = {
    full: [1150, 1150, 0, 0, "fully_allocated"],
    partly: [1000, 575, 0, 425, "partly_allocated"],
    corrected: [115, 0, 0, 115, "on_account"],
    advance: [2000, 0, 0, 2000, "on_account"],
    refunded: [300, 0, 300, 0, "refunded"],
    security: [400, 0, 100, 300, "on_account"],
    anonymous: [230, 230, 0, 0, "fully_allocated"],
    migrated: [700, 0, 0, 700, "on_account"],
  };

  it("the envelope: each receipt's figures and allocation state, newest first; the detail says the same", async () => {
    const all = await list("limit=200");
    expect(all.page).toEqual({ limit: 200, offset: 0, total: 8 });
    // 🔴 Policy C: the reversed opening deposit (900) is in none of the rows, the count or the totals — under any filter
    // that would otherwise admit it — and is still readable by id
    expect(all.items.map((i) => i.id)).not.toContain(reversedOpening);
    for (const q of ["classification=migrated", "allocation_state=on_account", "date_to=2025-12-31", `customer_id=${c.Alpha}`]) {
      const p = await list(`${q}&limit=200`);
      expect([q, p.items.map((i) => i.id).includes(reversedOpening), p.totals.amount === sums(p.items).amount]).toEqual([q, false, true]);
    }
    expect(ok(await h.api("admin", "GET", `/payments/${reversedOpening}`), "reversed by id").amount).toBe(900);
    expect(Object.fromEntries(all.items.map((i) => [key(i.id), figures(i)]))).toEqual(EXPECTED);
    // newest first, by receipt date
    expect(all.items.map((i) => key(i.id))).toEqual(["anonymous", "security", "refunded", "advance", "corrected", "partly", "full", "migrated"]);
    // 🔴 the detail (the rule applied to one receipt) says what the list (the SQL) says, on every receipt
    for (const [k, id] of Object.entries(r)) {
      expect([k, ...figures(ok(await h.api("admin", "GET", `/payments/${id}`), `detail ${k}`))]).toEqual([k, ...EXPECTED[k]!]);
    }
    expect(all.totals).toEqual({ amount: 5895, allocatedAmount: 1955, refundedAmount: 400, unappliedAmount: 3540 });
  });

  it("🔴 allocation_state partitions the receipts; every row carries the state it was filtered by", async () => {
    const parts: Record<string, string[]> = {};
    for (const state of ["fully_allocated", "partly_allocated", "on_account", "refunded"]) {
      const p = await list(`allocation_state=${state}&limit=200`);
      expect(p.items.every((i) => i.allocationState === state), state).toBe(true);
      expect(p.page.total).toBe(p.items.length);
      expect(p.totals).toEqual(sums(p.items));
      parts[state] = keys(p);
    }
    expect(parts).toEqual({
      fully_allocated: ["anonymous", "full"], partly_allocated: ["partly"], refunded: ["refunded"],
      on_account: ["advance", "corrected", "migrated", "security"],
    });
    expect(Object.values(parts).flat().sort()).toEqual(Object.keys(r).sort());
  });

  it("🔴 classification: exact rows for each value; a receipt with no customer, or nothing held and nothing said, has none", async () => {
    const parts: Record<string, string[]> = {};
    for (const cls of ["advance", "erroneous", "security_deposit", "unknown", "migrated"]) {
      const p = await list(`classification=${cls}&limit=200`);
      expect(p.page.total).toBe(p.items.length);
      expect(p.totals).toEqual(sums(p.items));
      parts[cls] = keys(p);
    }
    expect(parts).toEqual({
      advance: ["advance"], erroneous: ["refunded"], security_deposit: ["security"], unknown: ["corrected", "partly"], migrated: ["migrated"],
    });
    // the two that match none: the anonymous receipt, and the fully allocated one nobody classified
    const none = Object.keys(r).filter((k) => !Object.values(parts).flat().includes(k)).sort();
    expect(none).toEqual(["anonymous", "full"]);
    // as each row says: the shown classification (none for those two) is the one it was filtered by
    const all = await list("limit=200");
    for (const i of all.items.filter((x) => none.includes(key(x.id)))) expect([key(i.id), i.classification]).toEqual([key(i.id), null]);
    // the filters compose: Beta's deposits still on account
    expect(keys(await list(`customer_id=${c.Beta}&allocation_state=on_account&limit=200`))).toEqual(["advance", "security"]);
  });

  it("a date range is inclusive at both ends, on the receipt date, and narrows the totals", async () => {
    const p = await list("date_from=2026-10-10&date_to=2026-11-05&limit=200");
    expect(keys(p)).toEqual(["advance", "corrected", "partly", "refunded"]);
    expect(p.totals).toEqual({ amount: 3415, allocatedAmount: 575, refundedAmount: 300, unappliedAmount: 2540 });
    expect(keys(await list("date_to=2025-12-31&limit=200"))).toEqual(["migrated"]);
    expect(keys(await list("date_from=2026-11-15&limit=200"))).toEqual(["anonymous"]);
    const none = await list("date_from=2027-01-01&limit=200");
    expect([none.items, none.page.total, none.totals]).toEqual([[], 0, { amount: 0, allocatedAmount: 0, refundedAmount: 0, unappliedAmount: 0 }]);
  });

  it("🔴 the set-wide totals equal the sum of the rows over EVERY page, and are non-zero", async () => {
    for (const query of ["", `customer_id=${c.Alpha}`, "allocation_state=on_account", "classification=unknown&date_from=2026-10-01"]) {
      const { rows, first } = await walk(query, 1);
      expect(first.totals, query).toEqual(sums(rows));
      expect(first.totals.amount, query).toBeGreaterThan(0);
    }
    // a page is never the set: page 1 of 3 holds one receipt and the totals still hold all three
    const p = await list(`customer_id=${c.Beta}&limit=1`);
    expect([p.items.length, p.page.total, p.totals.amount]).toEqual([1, 3, 2700]);
  });

  it("refunds: their own envelope and paging, newest first, totals over the set", async () => {
    const all = await refunds("limit=200");
    expect([all.page.total, all.totals, all.items.map((i) => [i.paymentId, i.amount])]).toEqual([2, { amount: 400 }, [[r.security, 100], [r.refunded, 300]]]);
    const p1 = await refunds("limit=1&offset=0");
    const p2 = await refunds("limit=1&offset=1");
    expect([p1.items[0].amount, p2.items[0].amount, p1.page.total, p2.page.total, p1.totals, p2.totals]).toEqual([100, 300, 2, 2, { amount: 400 }, { amount: 400 }]);
    expect((await refunds("limit=1&offset=2")).items).toEqual([]);
    expect((await refunds(`customer_id=${c.Alpha}`)).page.total).toBe(0);
    expect((await refunds(`customer_id=${c.Beta}`)).totals).toEqual({ amount: 400 });
  });

  it("movement: allocating part of a deposit moves it to partly allocated; reclassifying moves it between classifications", async () => {
    const before = (await list("limit=200")).totals;
    ok(await h.api("admin", "POST", `/payments/${r.advance}/allocate`, { allocations: [{ invoiceId: inv.B1, amount: 460 }] }), "allocate 460");
    const after = await list("limit=200");
    expect(after.totals).toEqual({ ...before, allocatedAmount: before.allocatedAmount + 460, unappliedAmount: before.unappliedAmount - 460 });
    expect(keys(await list("allocation_state=partly_allocated&limit=200"))).toEqual(["advance", "partly"]);
    expect(keys(await list("allocation_state=on_account&limit=200"))).not.toContain("advance");
    expect(figures(ok(await h.api("admin", "GET", `/payments/${r.advance}`), "detail"))).toEqual([2000, 460, 0, 1540, "partly_allocated"]);

    ok(await h.api("admin", "POST", `/payments/${r.partly}/classify`, { classification: "erroneous" }), "reclassify partly");
    expect(keys(await list("classification=unknown&limit=200"))).toEqual(["corrected"]);
    expect(keys(await list("classification=erroneous&limit=200"))).toEqual(["partly", "refunded"]);
  });

  it("🔴 isolation: another company's receipts and refunds, and another organisation's, never count; each sees its own", async () => {
    const companyB = await h.mkCompany(orgId, "Pay List Co B", "322222222200003");
    const bBank = await h.inTenant(orgId, companyB, adminId, () => bankAccountsService.create({ name: "PYL B Bank", bankName: "SNB", currency: "SAR", isDefault: true }));
    const bReceipt = await h.inTenant(orgId, companyB, adminId, () => paymentsService.receive({ customerId: c.Alpha, amount: 9000, paidAt: "2026-10-12", bankAccountId: (bBank as { id: number }).id }, adminId));
    await h.inTenant(orgId, companyB, adminId, () => paymentsService.refund({ customerId: c.Alpha, origin: "deposit", paymentId: bReceipt.id, amount: 50, bankAccountId: (bBank as { id: number }).id, reason: "company B refund" }, adminId));
    const org2 = await h.mkOrg("other");
    await h.mkCompany(org2, "Other Org Co", "333333333300003");
    await h.mkUser("other", PW, org2, "admin");
    expect(await h.login("other", h.email("other"), PW)).toBe(200);
    const otherBank = ok(await h.api("other", "POST", "/bank-accounts", { name: "Other Bank", bankName: "SNB", currency: "SAR", isDefault: true }), "other bank").id;
    const otherCustomer = ok(await h.api("other", "POST", "/customers", { name: "PYL Alpha" }), "other customer").id;
    const otherReceipt = ok(await h.api("other", "POST", "/payments", { customerId: otherCustomer, amount: 7000, paidAt: "2026-10-12", bankAccountId: otherBank }), "other receipt").id;
    ok(await h.api("other", "POST", "/payments/refunds", { customerId: otherCustomer, origin: "deposit", paymentId: otherReceipt, amount: 70, bankAccountId: otherBank, reason: "other refund" }), "other refund");

    // company A's session: neither appears, in the rows, the counts or the totals
    const a = await list("limit=200");
    expect(a.items.map((i) => i.id)).not.toContain(bReceipt.id);
    expect(a.items.map((i) => i.id)).not.toContain(otherReceipt);
    expect([a.page.total, a.totals.amount]).toEqual([8, 5895]);
    const ar = await refunds("limit=200");
    expect([ar.page.total, ar.totals.amount]).toEqual([2, 400]);
    // company B, in its own scope, sees its own receipt and refund (so A's absence is not vacuous)
    const b = await h.inTenant(orgId, companyB, adminId, () => paymentsService.list({ limit: 200 }));
    expect([b.items.map((i) => i.id), b.page.total, b.totals]).toEqual([[bReceipt.id], 1, { amount: 9000, allocatedAmount: 0, refundedAmount: 50, unappliedAmount: 8950 }]);
    const bRefunds = await h.inTenant(orgId, companyB, adminId, () => paymentsService.listRefunds({ limit: 200 }));
    expect([bRefunds.page.total, bRefunds.totals]).toEqual([1, { amount: 50 }]);
    // the other organisation sees its own
    const o = await list("limit=200", "other");
    expect([o.items.map((i) => i.id), o.page.total, o.totals.amount, o.totals.refundedAmount]).toEqual([[otherReceipt], 1, 7000, 70]);
  });

  it("🔴 every bound is enforced (400, both languages)", async () => {
    for (const [path, query] of [
      ["/payments", "allocation_state=settled"], ["/payments", "allocation_state="], ["/payments", "classification=deposit"],
      ["/payments", "classification="], ["/payments", "customer_id=0"], ["/payments", "customer_id=1.5"], ["/payments", "customer_id=abc"],
      ["/payments", "date_from=2026-02-30"], ["/payments", "date_from=2026-1-01"], ["/payments", "date_to=yesterday"],
      ["/payments", "limit=201"], ["/payments", "limit=0"], ["/payments", "limit=2.5"], ["/payments", "offset=-1"],
      ["/payments", "allocation_state=on_account&allocation_state=refunded"],
      ["/payments/refunds", "customer_id=0"], ["/payments/refunds", "customer_id=1.5"], ["/payments/refunds", "limit=201"],
      ["/payments/refunds", "limit=0"], ["/payments/refunds", "offset=-1"],
    ] as const) {
      const res = await h.api("admin", "GET", `${path}?${query}`);
      expect([path, query, res.status, typeof res.body?.error, typeof res.body?.errorAr], res.text).toEqual([path, query, 400, "string", "string"]);
      expect(String(res.body.errorAr)).toMatch(/[؀-ۿ]/);
    }
    for (const [path, query] of [
      ["/payments", "limit=200"], ["/payments", "allocation_state=refunded"], ["/payments", "classification=migrated"],
      ["/payments", "date_from=2026-02-28&date_to=2026-12-31"], ["/payments", `customer_id=${c.Alpha}`],
      ["/payments/refunds", "limit=200"], ["/payments/refunds", `customer_id=${c.Beta}&offset=1`],
    ] as const) {
      expect([path, query, (await h.api("admin", "GET", `${path}?${query}`)).status]).toEqual([path, query, 200]);
    }
  });
});
