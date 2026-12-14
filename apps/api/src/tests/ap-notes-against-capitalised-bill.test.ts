/**
 * 🔴 13B-2 D-3 / D-7 (owner, 2026-12-07) — a supplier CREDIT or DEBIT note against a bill that CAPITALISED a fixed asset
 * is REFUSED, by the ORIGINAL bill's field, at create and at approval, and posts nothing.
 *
 * Before: the approval guard read the NOTE's own `capitalises_asset_id`, which is null on every note, so a credit note
 * against such a bill posted Cr an EXPENSE account (Dr AP) and the asset's cost never moved; a debit note was neither
 * refused nor capitalised. Until the accounting treatment is confirmed, these notes are refused rather than posted wrongly.
 *
 * Asserted on real rows written by the product's own paths:
 * - a credit note and a debit note against the capitalising bill are refused at CREATE (no row written), in both
 *   languages, naming no step the product does not have;
 * - a draft that already points at it (written before the rule, or edited since) is refused at APPROVAL, and posts
 *   nothing: no journal entry, the asset's cost and status unchanged, the bill's position unchanged, the draft still a draft;
 * - movement: a credit note and a debit note against an ORDINARY bill still post exactly as before.
 *
 * 🔴 WRITTEN RED FIRST: on the previous code every note here was accepted at create, and the drafts approved and posted.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { beginTenantConnection, pool } from "@workspace/db";
import { auditContext } from "../lib/auditContext";
import { assetsService } from "../services/assets.service";
import { billsService } from "../services/bills.service";
import { purgeInputVatLedger } from "./helpers/purgeInputVatLedger";
import { releasePostedJournalsForTeardown } from "./helpers/journalFixtures";
import { deleterFor } from "./helpers/replica";

const url = process.env.DATABASE_URL;
const REAL_DB = !!url && !url.includes("placeholder");
const describeMaybe = REAL_DB ? describe : describe.skip;

describeMaybe("13B-2 D-3/D-7 — supplier notes against a bill that capitalised a fixed asset", () => {
  const SLUG = "ap-ncap";
  const EMAIL = "ap-ncap@test.local";
  let orgId = "", companyId = "", userId = 0, vendorId = 0, assetId = 0, capBill = 0, plainBill = 0;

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
  /** The owner-approved words (2026-12-07): the opening sentence names the original, and no workaround is suggested. */
  const expectApprovedWords = (r: { error: string; errorAr: string }) => {
    expect(r.error).toContain("Bill NCAP-B1 records the purchase of a fixed asset. A supplier's credit or debit note against it cannot be recorded yet");
    expect(r.errorAr).toContain("فاتورة المورد NCAP-B1 تخص شراء أصل ثابت. لا يمكن بعدُ تسجيل إشعار دائن أو مدين من المورد مقابلها");
    expect(r.error.toLowerCase()).not.toMatch(/cost adjustment|scrap|write off|write-off|written off|dispos/);
    expect(r.errorAr).not.toMatch(/شطب|استبعاد/);
  };
  const refusal = async (p: Promise<unknown>) => {
    let err: { statusCode?: number; payload?: Record<string, unknown> } | undefined;
    try { await p; } catch (e) { err = e as typeof err; }
    expect(err, "expected a refusal").toBeTruthy();
    return { status: err!.statusCode, code: err!.payload?.code, error: String(err!.payload?.error ?? ""), errorAr: String(err!.payload?.errorAr ?? "") };
  };
  /** Everything a note must not move: journal entries, the asset, the capitalising bill's position, the notes on file. */
  const state = async () => ({
    entries: Number((await pool.query(`SELECT count(*)::int n FROM journal_entries WHERE organization_id = $1`, [orgId])).rows[0].n),
    asset: (await pool.query(`SELECT status, cost::text, residual_value::text, (SELECT count(*)::int FROM asset_depreciation_schedule s WHERE s.asset_id = a.id AND s.journal_entry_id IS NOT NULL) AS posted FROM fixed_assets a WHERE id = $1`, [assetId])).rows[0],
    capBill: await inTenant(async () => { const b = await billsService.getById(capBill); return [b.status, b.outstanding, Number(b.total)]; }),
    notes: Number((await pool.query(`SELECT count(*)::int n FROM bills WHERE organization_id = $1 AND credit_note_against_bill_id = $2`, [orgId, capBill])).rows[0].n),
  });
  const note = (documentType: "credit_note" | "debit_note", against: number, number: string, amount = 100) =>
    inTenant(() => billsService.create({
      supplierDocumentKind: "tax_invoice", documentType, creditNoteAgainstBillId: against, vendorReference: `${number}-SUP`, billNumber: number,
      date: "2026-03-20", vendorId, items: [{ description: `${documentType} line`, quantity: 1, unitPrice: amount, vatRate: 15 }],
    }, userId) as Promise<{ id: number }>);
  /** A note's entry: a credit note posts as BILLCN-<number>, a debit note (an additional charge) as BILL-<number>. */
  const lines = async (number: string) =>
    (await pool.query(
      `SELECT c.system_code, l.debit_amount::text d, l.credit_amount::text c FROM journal_entry_lines l
         JOIN journal_entries e ON e.id = l.journal_entry_id JOIN categories c ON c.id = l.account_id
        WHERE e.organization_id = $1 AND e.entry_number = ANY($2::text[]) ORDER BY l.id`, [orgId, [`BILL-${number}`, `BILLCN-${number}`]])).rows.map((r) => [r.system_code, r.d, r.c]);

  beforeAll(async () => {
    await cleanup();
    orgId = (await pool.query(`INSERT INTO organizations (name, slug) VALUES ('AP NCAP','${SLUG}') RETURNING id`)).rows[0].id;
    companyId = (await pool.query(`INSERT INTO companies (organization_id, name, fiscal_year_start) VALUES ($1,'AP NCAP Co',1) RETURNING id`, [orgId])).rows[0].id;
    userId = (await pool.query(`INSERT INTO users (email, name, password_hash, role, is_active) VALUES ('${EMAIL}','AP NCAP',' ','admin',true) RETURNING id`)).rows[0].id;
    await pool.query(`INSERT INTO organization_memberships (user_id, organization_id, role, status) VALUES ($1,$2,'admin','active')`, [userId, orgId]);
    vendorId = (await pool.query(`INSERT INTO vendors (organization_id, name, tax_number) VALUES ($1,'Equipment Supplier','300000000000003') RETURNING id`, [orgId])).rows[0].id;
    const cat = await inTenant(() => assetsService.createCategory({ name: "Computers", defaultUsefulLifeMonths: 48, incomeTaxGroup: 3, vatCapitalAssetClass: "movable" }, userId));
    const asset = await inTenant(() => assetsService.create({ vatInitialRecoveryPct: 100, name: "Laptop fleet", categoryId: cat.id, acquisitionDate: "2026-03-10", availableForUseDate: "2026-03-15", cost: 10_000, residualValue: 1_000, vatInputTaxAmount: 1_500 }, userId));
    assetId = asset.id;
    // the capitalising bill and an ordinary bill, entered and approved through the product's own paths
    const cap = await inTenant(() => billsService.create({ supplierDocumentKind: "tax_invoice", vendorReference: "NCAP-INV-1", billNumber: "NCAP-B1", date: "2026-03-10", vendorId, subtotal: 10_000, vatAmount: 1_500, total: 11_500, capitalisesAssetId: assetId } as never, userId) as Promise<{ id: number }>);
    await inTenant(() => billsService.approve(cap.id, {}, userId));
    capBill = cap.id;
    const plain = await inTenant(() => billsService.create({ supplierDocumentKind: "tax_invoice", vendorReference: "NCAP-INV-2", billNumber: "NCAP-B2", date: "2026-03-10", vendorId, items: [{ description: "Stationery", quantity: 1, unitPrice: 1_000, vatRate: 15 }] }, userId) as Promise<{ id: number }>);
    await inTenant(() => billsService.approve(plain.id, {}, userId));
    plainBill = plain.id;
    expect((await pool.query(`SELECT capitalises_asset_id FROM bills WHERE id = $1`, [capBill])).rows[0].capitalises_asset_id).toBe(assetId);
  }, 120_000);
  afterAll(cleanup);

  it("🔴 a credit note and a debit note against the capitalising bill are refused at CREATE, in both languages; nothing is written", async () => {
    const before = await state();
    for (const [type, number] of [["credit_note", "NCAP-CN-1"], ["debit_note", "NCAP-DN-1"]] as const) {
      const r = await refusal(note(type, capBill, number));
      expect([type, r.status, r.code]).toEqual([type, 422, "note_against_capitalised_bill"]);
      expect(r.error).toContain("NCAP-B1");
      expect(r.errorAr).toMatch(/[؀-ۿ]/);
      expect(r.errorAr).toContain("NCAP-B1");
      // the words name no step the product does not have
      expect(r.error.toLowerCase()).not.toContain("cost adjustment");
      expectApprovedWords(r);
    }
    expect(await state()).toEqual(before);
  });

  it("🔴 a DRAFT that already points at it is refused at APPROVAL — credit and debit alike — and posts nothing", async () => {
    // drafts against the ordinary bill, then pointed at the capitalising one: what a draft written before the rule, or
    // edited since, looks like
    const cn = await note("credit_note", plainBill, "NCAP-CN-2");
    const dn = await note("debit_note", plainBill, "NCAP-DN-2");
    await pool.query(`UPDATE bills SET credit_note_against_bill_id = $1 WHERE id = ANY($2::int[])`, [capBill, [cn.id, dn.id]]);
    const before = await state();
    for (const [id, type] of [[cn.id, "credit_note"], [dn.id, "debit_note"]] as const) {
      const r = await refusal(inTenant(() => billsService.approve(id, {}, userId)));
      expect([type, r.status, r.code]).toEqual([type, 422, "note_against_capitalised_bill"]);
      expect(r.errorAr).toMatch(/[؀-ۿ]/);
      expectApprovedWords(r);
      expect((await pool.query(`SELECT status FROM bills WHERE id = $1`, [id])).rows[0].status, `${type} stays a draft`).toBe("draft");
    }
    expect(await state(), "no journal, the asset and the capitalising bill unchanged").toEqual(before);
    expect(await lines("NCAP-CN-2")).toEqual([]);
    expect(await lines("NCAP-DN-2")).toEqual([]);
  });

  it("movement: a credit note and a debit note against an ORDINARY bill still post as before", async () => {
    const cn = await note("credit_note", plainBill, "NCAP-CN-3");
    await inTenant(() => billsService.approve(cn.id, {}, userId));
    const dn = await note("debit_note", plainBill, "NCAP-DN-3", 50);
    await inTenant(() => billsService.approve(dn.id, {}, userId));
    const cnLines = await lines("NCAP-CN-3");
    const dnLines = await lines("NCAP-DN-3");
    // credit note: Dr AP / Cr the expense line and the input VAT; debit note: the bill's direction
    expect(cnLines.find((l) => l[0] === "AP")).toEqual(["AP", "115.00", "0.00"]);
    expect(dnLines.find((l) => l[0] === "AP")).toEqual(["AP", "0.00", "57.50"]);
    expect(cnLines.length).toBeGreaterThanOrEqual(2);
    expect(dnLines.length).toBeGreaterThanOrEqual(2);
  });
});
