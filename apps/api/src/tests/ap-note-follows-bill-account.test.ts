/**
 * 🔴 AP-1 (owner, 2026-12-07) — a supplier CREDIT or DEBIT note posts its expense line to the account its ORIGINAL bill
 * posted to: the expense account the bill's own entry (`BILL-<n>`) debited. Not the note's own field, not the approval
 * body, not the PURCHASES default. A note is a correction OF that bill, so it moves the accounts the bill moved, in its
 * own direction (the code's stated rule, `bills.approvable.ts`: "a supplier credit note moves exactly the accounts a
 * bill moves, in the opposite direction").
 *
 * Before: the note's line was resolved from the note's own account or the approval body, and from the web neither is
 * sent, so every note posted to PURCHASES. A credit note against a Rent bill credited Purchases (Rent overstated,
 * Purchases understated); against an Art. 50-blocked bill its VAT, which is cost, reduced Purchases; a debit note
 * debited Purchases.
 *
 * The original's account is read from what it POSTED, because the approval body can override the bill's stored column
 * and nothing writes the resolved account back. A note carries the same account on its row (create, edit, approval), so
 * every reader of the row agrees with the entry. A note against a fixed-asset bill stays refused (13B-2 D-3/D-7).
 *
 * Asserted on real rows written by the product's own paths; notes as the web's Supplier notes page sends them (header
 * only, no account, approved with an empty body), unless a case is about what a caller may send.
 *
 * 🔴 WRITTEN RED FIRST: on the previous code every note line below posted to PURCHASES (or to the account the caller
 * named), and the note rows kept the caller's account.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { beginTenantConnection, pool } from "@workspace/db";
import { auditContext } from "../lib/auditContext";
import { billsService } from "../services/bills.service";
import { assetsService } from "../services/assets.service";
import { purgeInputVatLedger } from "./helpers/purgeInputVatLedger";
import { releasePostedJournalsForTeardown } from "./helpers/journalFixtures";
import { deleterFor } from "./helpers/replica";

const url = process.env.DATABASE_URL;
const REAL_DB = !!url && !url.includes("placeholder");
const describeMaybe = REAL_DB ? describe : describe.skip;

describeMaybe("AP-1 — a supplier note posts to the account its bill posted to", () => {
  const SLUG = "ap-nfa";
  const EMAIL = "ap-nfa@test.local";
  let orgId = "", companyId = "", userId = 0, vendorId = 0;
  const acct: Record<"PURCHASES" | "RENT_UTILITIES" | "OFFICE_SUPPLIES" | "FOOD_MEALS", number> =
    { PURCHASES: 0, RENT_UTILITIES: 0, OFFICE_SUPPLIES: 0, FOOD_MEALS: 0 };

  const inTenant = async <T,>(fn: () => Promise<T>): Promise<T> => {
    const conn = await beginTenantConnection({ organizationId: orgId, companyId, role: "authenticated", actorUserId: userId });
    try {
      const out = await conn.run(() => auditContext.run({ userId, organizationId: orgId, ipAddress: null }, fn));
      await conn.commit();
      return out;
    } catch (err) { await conn.rollback(); throw err; }
  };
  const cleanup = async () => {
    await purgeInputVatLedger(`SELECT id FROM organizations WHERE slug IN ('${SLUG}')`);
    await releasePostedJournalsForTeardown(`organization_id IN (SELECT id FROM organizations WHERE slug = '${SLUG}')`);
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const org = `(SELECT id FROM organizations WHERE slug = '${SLUG}')`;
      for (const t of ["asset_events", "asset_depreciation_schedule", "bill_items", "bills", "fixed_assets", "asset_categories", "journal_entry_lines", "journal_entries", "period_locks", "audit_logs", "organization_memberships", "vendors", "bank_accounts", "categories", "companies"]) {
        await deleterFor(client, t).query(`DELETE FROM ${t} WHERE organization_id IN ${org}`);
      }
      await client.query(`DELETE FROM organizations WHERE slug = '${SLUG}'`);
      await client.query(`DELETE FROM users WHERE email = '${EMAIL}'`);
      await client.query("COMMIT");
    } catch (err) { await client.query("ROLLBACK"); throw err; } finally { client.release(); }
  };

  /** An approved bill on `account`, entered through the product's own path (one line, its header what the line makes). */
  const bill = async (number: string, account: number, net: number, opts: { approveOn?: number } = {}) => {
    const b = await inTenant(() => billsService.create({
      supplierDocumentKind: "tax_invoice", vendorReference: `${number}-SUP`, billNumber: number, date: "2026-03-10", vendorId,
      expenseAccountId: account, items: [{ description: `${number} line`, quantity: 1, unitPrice: net, vatRate: 15 }],
    }, userId) as Promise<{ id: number }>);
    await inTenant(() => billsService.approve(b.id, opts.approveOn != null ? { debitAccountId: opts.approveOn } : {}, userId));
    return b.id;
  };
  /** A draft note as the web's Supplier notes page sends it (header only, no account), plus whatever a case adds. */
  const note = (type: "credit_note" | "debit_note", against: number, number: string, net: number, vat: number, extra: Record<string, unknown> = {}) =>
    inTenant(() => billsService.create({
      documentType: type, creditNoteAgainstBillId: against, billNumber: number, date: "2026-03-20",
      subtotal: net, vatAmount: vat, total: Math.round((net + vat) * 100) / 100, ...extra,
    }, userId) as Promise<{ id: number }>);
  const approve = (id: number, body: Record<string, unknown> = {}) => inTenant(() => billsService.approve(id, body, userId));
  /** An entry's lines, in order: [account system code, debit, credit]. */
  const lines = async (entryNumber: string) => (await pool.query(
    `SELECT coalesce(c.system_code, c.name) a, l.debit_amount::text d, l.credit_amount::text c FROM journal_entry_lines l
       JOIN journal_entries e ON e.id = l.journal_entry_id JOIN categories c ON c.id = l.account_id
      WHERE e.organization_id = $1 AND e.entry_number = $2 ORDER BY l.id`, [orgId, entryNumber])).rows.map((r) => [r.a, r.d, r.c]);
  /** An account's balance (debit − credit) over every entry in the books. */
  const balance = async (code: keyof typeof acct) => Number((await pool.query(
    `SELECT coalesce(sum(l.debit_amount - l.credit_amount), 0)::text b FROM journal_entry_lines l
       JOIN journal_entries e ON e.id = l.journal_entry_id
      WHERE e.organization_id = $1 AND e.status IN ('posted', 'reversed') AND l.account_id = $2`, [orgId, acct[code]])).rows[0].b);
  const storedAccount = async (id: number) => (await pool.query(`SELECT expense_account_id FROM bills WHERE id = $1`, [id])).rows[0].expense_account_id as number | null;
  const balances = async () => ({
    PURCHASES: await balance("PURCHASES"), RENT_UTILITIES: await balance("RENT_UTILITIES"),
    OFFICE_SUPPLIES: await balance("OFFICE_SUPPLIES"), FOOD_MEALS: await balance("FOOD_MEALS"),
  });
  const moved = (a: Record<string, number>, b: Record<string, number>) =>
    Object.fromEntries(Object.keys(a).map((k) => [k, Math.round((b[k]! - a[k]!) * 100) / 100]));

  beforeAll(async () => {
    await cleanup();
    orgId = (await pool.query(`INSERT INTO organizations (name, slug) VALUES ('AP NFA','${SLUG}') RETURNING id`)).rows[0].id;
    companyId = (await pool.query(`INSERT INTO companies (organization_id, name, fiscal_year_start) VALUES ($1,'AP NFA Co',1) RETURNING id`, [orgId])).rows[0].id;
    userId = (await pool.query(`INSERT INTO users (email, name, password_hash, role, is_active) VALUES ('${EMAIL}','AP NFA',' ','admin',true) RETURNING id`)).rows[0].id;
    await pool.query(`INSERT INTO organization_memberships (user_id, organization_id, role, status) VALUES ($1,$2,'admin','active')`, [userId, orgId]);
    vendorId = (await pool.query(`INSERT INTO vendors (organization_id, name, tax_number) VALUES ($1,'Landlord & Co','300000000000003') RETURNING id`, [orgId])).rows[0].id;
    for (const code of Object.keys(acct) as Array<keyof typeof acct>) {
      acct[code] = (await pool.query(`SELECT id FROM categories WHERE organization_id = $1 AND system_code = $2`, [orgId, code])).rows[0].id;
    }
    // the fixtures are what the cases need: Rent and Office are ordinary, Food & Meals is Art. 50-blocked
    expect((await pool.query(`SELECT system_code, input_vat_blocked FROM categories WHERE id = ANY($1) ORDER BY system_code`, [Object.values(acct)])).rows)
      .toEqual([{ system_code: "FOOD_MEALS", input_vat_blocked: true }, { system_code: "OFFICE_SUPPLIES", input_vat_blocked: false },
        { system_code: "PURCHASES", input_vat_blocked: false }, { system_code: "RENT_UTILITIES", input_vat_blocked: false }]);
  }, 120_000);
  afterAll(cleanup);

  it("🔴 a credit note and a debit note against a Rent bill post to Rent — Purchases never moves", async () => {
    const b = await bill("NFA-B1", acct.RENT_UTILITIES, 1_000); // Dr Rent 1,000 / Dr VAT 150 / Cr AP 1,150
    expect((await lines("BILL-NFA-B1"))[0]).toEqual(["RENT_UTILITIES", "1000.00", "0.00"]);
    const before = await balances();
    const cn = await note("credit_note", b, "NFA-CN1", 200, 30);
    const dn = await note("debit_note", b, "NFA-DN1", 100, 15);
    expect([await storedAccount(cn.id), await storedAccount(dn.id)], "each note carries its bill's account on its row").toEqual([acct.RENT_UTILITIES, acct.RENT_UTILITIES]);
    await approve(cn.id);
    await approve(dn.id);
    expect((await lines("BILLCN-NFA-CN1"))[0], "the credit note credits the bill's account").toEqual(["RENT_UTILITIES", "0.00", "200.00"]);
    expect((await lines("BILL-NFA-DN1"))[0], "the debit note debits the bill's account").toEqual(["RENT_UTILITIES", "100.00", "0.00"]);
    expect(moved(before, await balances()), "Rent moves by −200 + 100; nothing else does")
      .toEqual({ PURCHASES: 0, RENT_UTILITIES: -100, OFFICE_SUPPLIES: 0, FOOD_MEALS: 0 });
  });

  it("🔴 the note follows what the bill POSTED to, not the bill's stored column (an approval naming another account)", async () => {
    // entered on Purchases, approved onto Rent: the entry debited Rent, the row still reads Purchases
    const b = await bill("NFA-B2", acct.PURCHASES, 500, { approveOn: acct.RENT_UTILITIES });
    expect((await lines("BILL-NFA-B2"))[0]).toEqual(["RENT_UTILITIES", "500.00", "0.00"]);
    expect(await storedAccount(b)).toBe(acct.PURCHASES);
    const before = await balances();
    const cn = await note("credit_note", b, "NFA-CN2", 100, 15);
    await approve(cn.id);
    expect((await lines("BILLCN-NFA-CN2"))[0]).toEqual(["RENT_UTILITIES", "0.00", "100.00"]);
    expect(await storedAccount(cn.id)).toBe(acct.RENT_UTILITIES);
    expect(moved(before, await balances())).toEqual({ PURCHASES: 0, RENT_UTILITIES: -100, OFFICE_SUPPLIES: 0, FOOD_MEALS: 0 });
  });

  it("🔴 a caller naming another account for a note — at create, on edit, at approval — does not move it off its bill's", async () => {
    const b = await bill("NFA-B3", acct.RENT_UTILITIES, 1_000);
    const before = await balances();
    const cn = await note("credit_note", b, "NFA-CN3", 300, 45, { expenseAccountId: acct.OFFICE_SUPPLIES });
    expect(await storedAccount(cn.id), "create").toBe(acct.RENT_UTILITIES);
    await inTenant(() => billsService.update(cn.id, { expenseAccountId: acct.OFFICE_SUPPLIES }, userId));
    expect(await storedAccount(cn.id), "edit").toBe(acct.RENT_UTILITIES);
    await approve(cn.id, { debitAccountId: acct.OFFICE_SUPPLIES });
    expect((await lines("BILLCN-NFA-CN3"))[0], "approval").toEqual(["RENT_UTILITIES", "0.00", "300.00"]);
    expect(moved(before, await balances())).toEqual({ PURCHASES: 0, RENT_UTILITIES: -300, OFFICE_SUPPLIES: 0, FOOD_MEALS: 0 });
  });

  it("🔴 a draft written before this rule (its row on another account) posts to its bill's account, and its row records it", async () => {
    const b = await bill("NFA-B4", acct.RENT_UTILITIES, 1_000);
    const cn = await note("credit_note", b, "NFA-CN4", 100, 15);
    await pool.query(`UPDATE bills SET expense_account_id = $1 WHERE id = $2 AND status = 'draft'`, [acct.OFFICE_SUPPLIES, cn.id]); // as the old create stored it
    const before = await balances();
    await approve(cn.id);
    expect((await lines("BILLCN-NFA-CN4"))[0]).toEqual(["RENT_UTILITIES", "0.00", "100.00"]);
    expect(await storedAccount(cn.id), "the row and the entry agree").toBe(acct.RENT_UTILITIES);
    expect(moved(before, await balances())).toEqual({ PURCHASES: 0, RENT_UTILITIES: -100, OFFICE_SUPPLIES: 0, FOOD_MEALS: 0 });
  });

  it("🔴 an Art. 50-blocked bill (Food & Meals): a credit note's VAT, which is cost, reduces Food & Meals — never Purchases, never input VAT", async () => {
    const b = await bill("NFA-B5", acct.FOOD_MEALS, 1_000); // X5: Dr Food & Meals 1,150 / Cr AP 1,150
    expect(await lines("BILL-NFA-B5")).toEqual([["FOOD_MEALS", "1150.00", "0.00"], ["AP", "0.00", "1150.00"]]);
    const before = await balances();
    const cn = await note("credit_note", b, "NFA-CN5", 100, 15);
    await approve(cn.id);
    expect(await lines("BILLCN-NFA-CN5"), "Cr Food & Meals net + VAT / Dr AP — the X5 blocked posting, mirrored")
      .toEqual([["FOOD_MEALS", "0.00", "115.00"], ["AP", "115.00", "0.00"]]);
    expect(moved(before, await balances())).toEqual({ PURCHASES: 0, RENT_UTILITIES: 0, OFFICE_SUPPLIES: 0, FOOD_MEALS: -115 });
  });

  it("🔴 an in-system bill whose entry does not show its expense account is REFUSED a note — never guessed onto Purchases", async () => {
    const b = await bill("NFA-B6", acct.RENT_UTILITIES, 1_000);
    // A state no writer produces, made here: the bill's own entry renamed away (triggers off, as a teardown would), so
    // no `BILL-<n>` entry shows where its cost went. The note must be refused, not resolved to a default.
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL session_replication_role = replica");
      await client.query(`UPDATE journal_entries SET entry_number = 'NFA-B6-RENAMED' WHERE organization_id = $1 AND entry_number = 'BILL-NFA-B6'`, [orgId]);
      await client.query("COMMIT");
    } catch (err) { await client.query("ROLLBACK"); throw err; } finally { client.release(); }
    const before = await balances();
    let err: { statusCode?: number; payload?: Record<string, unknown> } | undefined;
    try { await note("credit_note", b, "NFA-CN6", 100, 15); } catch (e) { err = e as typeof err; }
    expect([err?.statusCode, err?.payload?.code, err?.payload?.field]).toEqual([409, "note_original_account_unknown", "creditNoteAgainstBillId"]);
    expect(String(err?.payload?.error)).toContain("NFA-B6");
    expect(String(err?.payload?.errorAr)).toMatch(/[؀-ۿ]/);
    expect((await pool.query(`SELECT count(*)::int n FROM bills WHERE organization_id = $1 AND bill_number = 'NFA-CN6'`, [orgId])).rows[0].n, "no draft written").toBe(0);
    expect(moved(before, await balances())).toEqual({ PURCHASES: 0, RENT_UTILITIES: 0, OFFICE_SUPPLIES: 0, FOOD_MEALS: 0 });
  });

  it("🔴 a fixed-asset bill: a credit or debit note against it stays REFUSED, and posts nothing", async () => {
    const cat = await inTenant(() => assetsService.createCategory({ name: "Computers", defaultUsefulLifeMonths: 48, incomeTaxGroup: 3, vatCapitalAssetClass: "movable" }, userId));
    const asset = await inTenant(() => assetsService.create({ vatInitialRecoveryPct: 100, name: "Laptop fleet", categoryId: cat.id, acquisitionDate: "2026-03-10", availableForUseDate: "2026-03-15", cost: 10_000, residualValue: 1_000, vatInputTaxAmount: 1_500 }, userId));
    const cap = await inTenant(() => billsService.create({ supplierDocumentKind: "tax_invoice", vendorReference: "NFA-CAP-1", billNumber: "NFA-CAP", date: "2026-03-10", vendorId, subtotal: 10_000, vatAmount: 1_500, total: 11_500, capitalisesAssetId: asset.id } as never, userId) as Promise<{ id: number }>);
    await inTenant(() => billsService.approve(cap.id, {}, userId));
    const before = await balances();
    for (const [type, n] of [["credit_note", "NFA-CAP-CN"], ["debit_note", "NFA-CAP-DN"]] as const) {
      let err: { statusCode?: number; payload?: Record<string, unknown> } | undefined;
      try { await note(type, cap.id, n, 1_000, 150); } catch (e) { err = e as typeof err; }
      expect([err?.statusCode, err?.payload?.code], type).toEqual([422, "note_against_capitalised_bill"]);
      expect((await pool.query(`SELECT count(*)::int n FROM bills WHERE organization_id = $1 AND bill_number = $2`, [orgId, n])).rows[0].n).toBe(0);
    }
    expect(moved(before, await balances())).toEqual({ PURCHASES: 0, RENT_UTILITIES: 0, OFFICE_SUPPLIES: 0, FOOD_MEALS: 0 });
  });
});
