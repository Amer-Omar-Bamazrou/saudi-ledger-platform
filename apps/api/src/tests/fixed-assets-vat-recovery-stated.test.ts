/**
 * A FIXED ASSET STATES ITS INPUT-VAT RECOVERY — never a default (owner, 2026-12-14; Stage 1c P-1, A07-G01).
 *
 * VAT IR Art. 50(1)(د) and 50(2): the input VAT on a restricted motor vehicle is not deductible. The recovery % on the
 * asset decides it: a bill that capitalises an asset at 0 % adds the VAT to the cost; at any other value it claims
 * the VAT (capitalisation.service.ts). The create path used to fall back to 100 when the request did not state the
 * recovery, so a restricted vehicle registered without it was bought with its VAT claimed in full.
 *
 * What it proves:
 *   · an asset whose recovery is NOT stated is refused — 422 `asset_vat_recovery_required`, in English and Arabic,
 *     naming the field — with its input VAT stated, with it blank, and with an empty string (which `Number("")` would
 *     have read as 0); and nothing is written;
 *   · a STATED recovery is what is stored (100, and 0 with its Art. 50 reason);
 *   · and it is what moves the books: bought by the same bill, the 100 % asset claims the VAT and the 0 % asset does
 *     not — VAT_INPUT moves by exactly one bill's VAT.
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

describeMaybe("A fixed asset states its input-VAT recovery — never a default (P-1)", () => {
  const SLUG = "fa-recovery-stated";
  const EMAIL = "fa-recovery-stated@test.local";
  let orgId = "", companyId = "", userId = 0, vendorId = 0, catId = 0;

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
  const refusalOf = async (p: Promise<unknown>) => {
    try { await p; } catch (e) { return e as { statusCode?: number; payload?: Record<string, unknown> }; }
    return null;
  };
  const assetCount = async () => Number((await pool.query(`SELECT count(*)::int n FROM fixed_assets WHERE organization_id = $1`, [orgId])).rows[0].n);
  const storedRecovery = async (id: number) => Number((await pool.query(`SELECT vat_initial_recovery_pct::text p FROM fixed_assets WHERE id = $1`, [id])).rows[0].p);
  const gl = async (code: string) =>
    Number((await pool.query(
      `SELECT coalesce(sum(l.debit_amount - l.credit_amount), 0)::text v FROM journal_entry_lines l
         JOIN journal_entries e ON e.id = l.journal_entry_id JOIN categories c ON c.id = l.account_id
        WHERE e.organization_id = $1 AND c.system_code = $2 AND e.status IN ('posted','reversed')`, [orgId, code])).rows[0].v);
  const buyAsset = async (assetId: number, number: string, subtotal: number, vat: number) => {
    const bill = await inTenant(() => billsService.create({ supplierDocumentKind: "tax_invoice", vendorReference: `SUP-${number}`, billNumber: number, date: "2026-05-04", vendorId, subtotal, vatAmount: vat, total: subtotal + vat, capitalisesAssetId: assetId, items: [{ description: "Asset purchase", quantity: 1, unitPrice: subtotal }] }, userId));
    return inTenant(() => billsService.approve(bill.id, {}, userId));
  };
  const base = () => ({ categoryId: catId, acquisitionDate: "2026-05-04", availableForUseDate: "2026-05-04" });

  beforeAll(async () => {
    await cleanup();
    orgId = (await pool.query(`INSERT INTO organizations (name, slug) VALUES ('FA recovery','${SLUG}') RETURNING id`)).rows[0].id;
    companyId = (await pool.query(`INSERT INTO companies (organization_id, name, fiscal_year_start) VALUES ($1,'FA recovery Co',1) RETURNING id`, [orgId])).rows[0].id;
    userId = (await pool.query(`INSERT INTO users (email, name, password_hash, role, is_active) VALUES ('${EMAIL}','FA recovery',' ','admin',true) RETURNING id`)).rows[0].id;
    await pool.query(`INSERT INTO organization_memberships (user_id, organization_id, role, status) VALUES ($1,$2,'admin','active')`, [userId, orgId]);
    vendorId = (await pool.query(`INSERT INTO vendors (organization_id, name, tax_number) VALUES ($1,'Vehicle Dealer','300000000000003') RETURNING id`, [orgId])).rows[0].id;
    catId = (await inTenant(() => assetsService.createCategory({ name: "Vehicles", defaultUsefulLifeMonths: 60, incomeTaxGroup: 3, vatCapitalAssetClass: "movable" }, userId))).id;
  }, 60_000);
  afterAll(cleanup);

  it("🔴 an asset whose recovery % is NOT stated is refused — 422 asset_vat_recovery_required in English and Arabic, naming the field — whatever its input VAT, and nothing is written", async () => {
    const before = await assetCount();
    const cases: [string, Record<string, unknown>][] = [
      ["input VAT stated, recovery absent", { name: "Car A", cost: 100_000, vatInputTaxAmount: 15_000 }],
      ["input VAT blank, recovery absent (the web form's old body)", { name: "Car B", cost: 100_000 }],
      ["recovery null", { name: "Car C", cost: 100_000, vatInitialRecoveryPct: null }],
      ["recovery an empty string, which Number() reads as 0", { name: "Car D", cost: 100_000, vatInitialRecoveryPct: "" }],
    ];
    for (const [label, body] of cases) {
      const err = await refusalOf(inTenant(() => assetsService.create({ ...base(), ...body }, userId)));
      expect(err, `${label}: refused`).not.toBeNull();
      expect(err!.statusCode, label).toBe(422);
      expect(err!.payload?.code, label).toBe("asset_vat_recovery_required");
      expect(err!.payload?.field, label).toBe("vatInitialRecoveryPct");
      expect(String(err!.payload?.error), label).toMatch(/recovery %/);
      expect(String(err!.payload?.error), label).toMatch(/Art\. 50/);
      expect(String(err!.payload?.errorAr), label).toMatch(/نسبة استرداد ضريبة المدخلات/);
      expect(String(err!.payload?.errorAr), label).toMatch(/المادة 50/);
    }
    expect(await assetCount(), "no draft was written").toBe(before);
  }, 60_000);

  it("🔴 a STATED recovery is what is stored, and what moves the books: the same bill claims the VAT at 100 % and capitalises it at 0 %", async () => {
    const deductible = await inTenant(() => assetsService.create({ ...base(), name: "Pickup truck", cost: 80_000, vatInitialRecoveryPct: 100 }, userId));
    const restricted = await inTenant(() => assetsService.create({ ...base(), name: "Staff saloon car", cost: 92_000, vatInitialRecoveryPct: 0, vatNonDeductibleReason: "Restricted motor vehicle — VAT IR Art. 50(1)(d)" }, userId));
    expect([await storedRecovery(deductible.id), await storedRecovery(restricted.id)]).toEqual([100, 0]);

    const vatBefore = await gl("VAT_INPUT");
    const assetsBefore = await gl("FIXED_ASSETS");
    await buyAsset(deductible.id, "BILL-REC-100", 80_000, 12_000);
    await buyAsset(restricted.id, "BILL-REC-0", 80_000, 12_000);
    // the property, not the number: two bills with the same VAT, and VAT_INPUT moves by exactly ONE of them
    expect(await gl("VAT_INPUT") - vatBefore, "only the 100 % asset's VAT is claimed").toBe(12_000);
    expect(await gl("FIXED_ASSETS") - assetsBefore, "the 0 % asset carries its VAT in its cost").toBe(80_000 + 92_000);
  }, 60_000);
});
