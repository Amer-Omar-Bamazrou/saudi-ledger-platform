/**
 * 🔴 A CORRECTION OF A MIGRATED AMOUNT IS REFUSED ONCE A MONTH IT REACHES IS CLOSED (owner, 2026-12-01; Batch 1C pack
 * §17.7).
 *
 * A correction carries the item's documents back to the original's date (§17.2: the original is marked reversed, the
 * replacement carries its date), so it changes what every month from the opening onwards shows. It is refused when:
 *  - any month from the opening month to the correction's month is closed by a lock that is NOT this batch's own
 *    (the commit's opening-month lock is the migration's, identified by `migrationBatchOf`) →
 *    409 `opening_correction_period_closed`;
 *  - any of those months — the opening month included — falls in a fiscal year whose statements are authorised for
 *    issue (DR-30) → 409 `opening_correction_statements_authorised`.
 * Both name the next step: a dated journal in the current open period (as §17.2.4 does for a partly-settled item).
 *
 * Basis: our period-lock rule (a closed period's figures never change); ERPNext refuses opening entries once a Period
 * Closing Voucher exists (accounts/services/gl_validator.py:123–134).
 *
 * Each case is its own tenant, migrated through the product's own paths. DB-backed; skips on the placeholder.
 * With FINDING_DUMP_DIR set, the open-months case writes the ageing and the GL at a date before the correction
 * (recorded in §17.7, not asserted: record only).
 */
process.env.PORT ??= "3249";
process.env.SESSION_SECRET ??= "batch-1c-opening-correction-cp-01";
process.env.CORS_ALLOWED_ORIGINS ??= "http://localhost:5173";

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { pool, PERMISSION_MATRIX } from "@workspace/db";
import { primePermissionCache } from "../lib/rbac";
import { g04Harness } from "./helpers/g04Harness";
import { migrationService } from "../services/migration.service";
import { migrationStagingService } from "../services/migrationStaging.service";
import { migrationValidationService } from "../services/migrationValidation.service";
import { migrationCommitService } from "../services/migrationCommit.service";
import { migrationCorrectionService } from "../services/migrationCorrection.service";

const url = process.env.DATABASE_URL;
const describeDb = !!url && !url.includes("placeholder") ? describe : describe.skip;
const PW = "batch-1c-opening-correction-cp-pw";
const h = g04Harness("b1coc");
type J = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
interface Tenant { key: string; orgId: string; companyId: string; adminId: number; itemId: number; arId: number }

describeDb("Batch 1C §17.7 — a correction of a migrated amount is refused once a month it reaches is closed or its year's statements are authorised", () => {
  const t: Record<string, Tenant> = {};
  const inTenant = <T,>(x: Tenant, fn: () => Promise<T>) => h.inTenant(x.orgId, x.companyId, x.adminId, fn);

  /** A company migrated with one receivable of 100,000 (issued 2025-05-10); the opening date is the day before `cutover`. */
  async function migrated(key: string, vat: string, cutover: string): Promise<Tenant> {
    const orgId = await h.mkOrg(key);
    const companyId = await h.mkCompany(orgId, `B1C ${key} Co`, vat);
    await pool.query(`UPDATE companies SET fiscal_calendar = 'gregorian' WHERE id = $1`, [companyId]);
    const adminId = await h.mkUser(key, PW, orgId, "admin");
    expect(await h.login(key, h.email(key), PW)).toBe(200);
    const x: Tenant = { key, orgId, companyId, adminId, itemId: 0, arId: 0 };
    const bankId = (await h.api(key, "POST", "/bank-accounts", { name: `B1C ${key}`, bankName: "SNB", currency: "SAR" })).body.id;
    const batchId = (await inTenant(x, () => migrationService.createBatch({ sourceSystem: "PreviousERP", cutoverDate: cutover }, adminId))).id;
    await inTenant(x, () => migrationService.importChart(batchId, { rows: [
      { sourceCode: "1100", sourceName: "Bank", sourceType: "asset", openingDebit: 1000, sourceRole: "bank", evidenceNote: "stmt" },
      { sourceCode: "1200", sourceName: "Debtors", sourceType: "asset", openingDebit: 100000, sourceRole: "receivable" },
      { sourceCode: "3100", sourceName: "Capital", sourceType: "equity", openingCredit: 101000 },
    ] }, adminId));
    const chart = await inTenant(x, () => migrationService.getChart(batchId));
    const c = (code: string) => chart.rows.find((r) => r.sourceCode === code)!;
    await inTenant(x, () => migrationService.decideChartRow(batchId, c("1100").id, { decision: "map_to_bank", targetBankAccountId: bankId }, adminId));
    await inTenant(x, () => migrationService.decideChartRow(batchId, c("1200").id, { decision: "map_to_system", targetSystemCode: "AR" }, adminId));
    await inTenant(x, () => migrationService.decideChartRow(batchId, c("3100").id, { decision: "create" }, adminId));
    await inTenant(x, () => migrationStagingService.importParties(batchId, { rows: [{ partyType: "customer", sourceId: "C1", name: `B1C ${key} Customer`, taxNumber: "311987654321003", address: "4321 Prince Sultan Street", city: "Jeddah" }] }, adminId));
    await inTenant(x, () => migrationStagingService.importOpenItems(batchId, { rows: [{ itemType: "ar", sourceId: "S1", partySourceId: "C1", documentNumber: "OLD-1001", issueDate: "2025-05-10", dueDate: "2025-06-09", originalAmount: 100000, outstandingAmount: 100000 }] }, adminId));
    const v = await inTenant(x, () => migrationValidationService.validate(batchId, adminId));
    expect(v.ok, JSON.stringify(v.checks.filter((y) => y.status === "fail"))).toBe(true);
    await inTenant(x, () => migrationCommitService.commit(batchId, adminId));
    x.itemId = (await inTenant(x, () => migrationStagingService.getOpenItems(batchId))).rows[0]!.id;
    x.arId = (await pool.query(`SELECT id FROM categories WHERE organization_id = $1 AND system_code = 'AR' AND is_posting`, [orgId])).rows[0].id;
    return x;
  }
  const lock = async (x: Tenant, period: string) => expect((await h.api(x.key, "POST", "/period-locks", { period })).status).toBe(201);
  const authorise = async (x: Tenant, fiscalYearEnd: string, authorisedOn: string) =>
    expect((await h.api(x.key, "POST", "/statement-authorisations", { fiscalYearEnd, authorisedOn, authorisedBy: "Board of directors" })).status).toBe(201);
  const correct = async (x: Tenant, date: string) => {
    try {
      const r = await inTenant(x, () => migrationCorrectionService.correctOpenItem(x.itemId, { correctOutstanding: 90000, reason: "Customer's statement agreed at 90,000", date }, x.adminId));
      return { ok: true as const, delta: r.delta, status: 200, code: null as string | null, error: "", errorAr: "" };
    } catch (e: any) { // eslint-disable-line @typescript-eslint/no-explicit-any
      return { ok: false as const, delta: 0, status: e.statusCode ?? e.status, code: e.payload?.code ?? null, error: String(e.payload?.error ?? e.message), errorAr: String(e.payload?.errorAr ?? "") };
    }
  };
  const ageing = async (x: Tenant, asOf: string) => (await h.api(x.key, "GET", `/reports/ar-aging?as_of=${asOf}`)).body.total as number;
  const glAr = async (x: Tenant, asOf: string) => Number((await pool.query(
    `SELECT coalesce(sum(l.debit_amount - l.credit_amount), 0)::text v FROM journal_entry_lines l JOIN journal_entries e ON e.id = l.journal_entry_id
      WHERE e.organization_id = $1 AND l.account_id = $2 AND e.status IN ('posted','reversed') AND e.date <= $3`, [x.orgId, x.arId, asOf])).rows[0].v);
  /** Nothing of a correction exists: no opening_correction entry, the original live, no replacement. */
  const untouched = async (x: Tenant) => {
    const entries = (await pool.query(`SELECT count(*)::int n FROM journal_entries WHERE organization_id = $1 AND source = 'opening_correction'`, [x.orgId])).rows[0].n;
    const docs = (await pool.query(`SELECT invoice_number, total::float8 AS total, reversed_at IS NOT NULL AS reversed FROM invoices WHERE organization_id = $1 ORDER BY id`, [x.orgId])).rows;
    return { entries, docs };
  };
  const NEXT_STEP = /dated journal in the current open period/;
  const NEXT_STEP_AR = /بقيد يومية مؤرخ في الفترة المفتوحة الحالية/;

  beforeAll(async () => {
    await h.cleanup();
    await h.start();
    primePermissionCache(PERMISSION_MATRIX);
    t.open = await migrated("open", "310444444444413", "2025-07-01");
    t.userLock = await migrated("userlock", "310444444444423", "2025-07-01");
    t.authOpening = await migrated("authopen", "310444444444433", "2026-01-01");
    t.yearClosed = await migrated("yearclosed", "310444444444443", "2025-07-01");
  }, 300_000);
  afterAll(async () => { primePermissionCache(PERMISSION_MATRIX); await h.stop(); await h.cleanup(); });

  it("🔴 only the migration's own lock on the opening month: the correction still works", async () => {
    const x = t.open!;
    // the commit locked the opening month (2025-06) in the migration's name; nothing else is closed
    const locks = (await pool.query(`SELECT period FROM period_locks WHERE organization_id = $1 AND reopened_at IS NULL ORDER BY period`, [x.orgId])).rows.map((r) => r.period);
    expect(locks).toEqual(["2025-06"]);
    const r = await correct(x, "2025-09-10");
    expect([r.ok, r.delta]).toEqual([true, -10000]);
    // §17.7, recorded (not asserted): the ageing at a date BEFORE the correction, beside the GL at that date
    const dump = process.env.FINDING_DUMP_DIR;
    if (dump) {
      mkdirSync(dump, { recursive: true });
      writeFileSync(join(dump, "open-months-ageing-vs-gl.json"), JSON.stringify({
        correctionDate: "2025-09-10",
        asOf_2025_08_31: { ageing: await ageing(x, "2025-08-31"), glAR: await glAr(x, "2025-08-31") },
        asOf_2025_09_30: { ageing: await ageing(x, "2025-09-30"), glAR: await glAr(x, "2025-09-30") },
      }, null, 2));
    }
  });

  it("🔴 a month after the opening month closed by a user: refused by name, the next step named in both languages; the ageing at that month's end unchanged; nothing written", async () => {
    const x = t.userLock!;
    await lock(x, "2025-08");
    const before = await ageing(x, "2025-08-31");
    const r = await correct(x, "2025-09-10");
    expect([r.ok, r.status, r.code]).toEqual([false, 409, "opening_correction_period_closed"]);
    expect(r.error).toMatch(/2025-08/);
    expect(r.error).toMatch(NEXT_STEP);
    expect(r.errorAr).toMatch(NEXT_STEP_AR);
    expect(before).toBe(100000);
    expect(await ageing(x, "2025-08-31")).toBe(100000);
    expect(await untouched(x)).toEqual({ entries: 0, docs: [{ invoice_number: "OLD-1001", total: 100000, reversed: false }] });
  });

  it("🔴 the opening month's fiscal year authorised for issue: refused by name — even though that month is closed only by the migration's own lock", async () => {
    const x = t.authOpening!;
    // opening date 2025-12-31: only the opening month (2025-12) is in FY2025; the correction is in FY2026
    await authorise(x, "2025-12-31", "2026-03-15");
    const r = await correct(x, "2026-02-10");
    expect([r.ok, r.status, r.code]).toEqual([false, 409, "opening_correction_statements_authorised"]);
    expect(r.error).toMatch(/2025-12/);
    expect(r.error).toMatch(NEXT_STEP);
    expect(r.errorAr).toMatch(NEXT_STEP_AR);
    expect((await untouched(x)).entries).toBe(0);
  });

  it("🔴 the closed year (every 2025 month locked, statements authorised), corrected in 2026: refused; the ageing at 2025-12-31 stays 100,000 and agrees with the GL", async () => {
    const x = t.yearClosed!;
    for (let m = 1; m <= 12; m++) if (m !== 6) await lock(x, `2025-${String(m).padStart(2, "0")}`); // 2025-06: the migration's own lock
    await authorise(x, "2025-12-31", "2026-03-15");
    const r = await correct(x, "2026-02-10");
    // both apply; the authorisation is named first — it is the one no admin can lift (DR-30: an authorised year never reopens)
    expect([r.ok, r.status, r.code]).toEqual([false, 409, "opening_correction_statements_authorised"]);
    expect(r.error).toMatch(NEXT_STEP);
    expect(await ageing(x, "2025-12-31")).toBe(100000);
    expect(await glAr(x, "2025-12-31")).toBe(100000);
    expect(await untouched(x)).toEqual({ entries: 0, docs: [{ invoice_number: "OLD-1001", total: 100000, reversed: false }] });
  });
});
