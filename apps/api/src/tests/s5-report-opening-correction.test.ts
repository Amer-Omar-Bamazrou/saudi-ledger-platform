/**
 * 🔴 A CORRECTION OF A MIGRATED AMOUNT IS OPENING in the trial balance, the general ledger and the statement of changes
 * in equity (owner, 2026-11-30) — the one shared opening set (`JOURNAL_OPENING_SOURCES`) read by the reports' own seam.
 *
 * Basis: the accountant's answer (5) — the other side of a migrated-amount correction is OPENING retained earnings
 * (Batch 1C pack §17); IAS 8.42/8.46 (a prior-period error is corrected by restating opening balances); ERPNext
 * trial_balance.py:425 (an opening entry is reported in the opening column). Amends D14-03's last sentence.
 *
 *  - DATE-BOUNDED: the correction counts only in a report whose window contains or follows its date; a report ending
 *    before it is unchanged. (ERPNext includes opening entries regardless of date — general_ledger.py:305–323,
 *    trial_balance.py:323–325 — which would move closed months; not copied.)
 *  - The statement of changes in equity shows it on its OWN line, "Correction of migrated opening balances" (IAS
 *    1.106(b)), never merged into the opening figure and never a withdrawal.
 *  - It has no income, expense or cash line, so the P&L trend, budget vs actual and cash flow do not move.
 *
 * The 90,000 case: a committed migration (receivable 100,000, cut-over 2026-07-01), ordinary activity in July, then the
 * receivable corrected 100,000 → 90,000 on 2026-08-10 (Dr retained earnings / Cr AR 10,000). DB-backed.
 * With A2_REPORT_DUMP_DIR set, the P&L trend, budget vs actual and cash flow responses are written there (evidence that
 * they are byte-identical across code versions, not only across the correction).
 */
process.env.PORT ??= "3245";
process.env.SESSION_SECRET ??= "s5-report-opening-correction-001";
process.env.CORS_ALLOWED_ORIGINS ??= "http://localhost:5173";

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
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
const PW = "s5-report-opening-correction-pw-26";
const h = g04Harness("s5oc");
const CORRECTION_DATE = "2026-08-10";
const W1 = "date_from=2026-07-01&date_to=2026-08-31"; // contains the correction
const W0 = "date_from=2026-07-01&date_to=2026-07-31"; // ends before it
const W2 = "date_from=2026-09-01&date_to=2026-09-30"; // follows it
type J = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

describeDb("A correction of a migrated amount is opening in the TB, the GL and the equity statement — date-bounded, on its own equity line", () => {
  let orgId = "", companyId = "", adminId = 0, arItemId = 0, arId = 0, reId = 0, budgetId = 0;
  const before: J = {};
  const after: J = {};

  const ok = (r: { status: number; text: string; body: any }, status = 200) => { expect(r.status, r.text).toBe(status); return r.body; }; // eslint-disable-line @typescript-eslint/no-explicit-any
  const get = async (path: string) => ok(await h.api("admin", "GET", path));
  const inTenant = <T,>(fn: () => Promise<T>) => h.inTenant(orgId, companyId, adminId, fn);
  const row = (tb: J, id: number) => tb.accounts.find((a: J) => a.accountId === id) as J;
  const line = (soce: J, key: string) => soce.breakdown.find((b: J) => b.key === key) as J | undefined;
  async function capture(into: J) {
    into.tb1 = await get(`/reports/trial-balance?${W1}`);
    into.tb0 = await get(`/reports/trial-balance?${W0}`);
    into.tb2 = await get(`/reports/trial-balance?${W2}`);
    into.tbAll = await get(`/reports/trial-balance?date_to=2026-08-31`);
    into.gl1 = await get(`/reports/general-ledger?account_id=${arId}&${W1}`);
    into.soce1 = await get(`/reports/owner-equity?${W1}`);
    into.soce0 = await get(`/reports/owner-equity?${W0}`);
    into.bs = await get(`/reports/balance-sheet?as_of=2026-08-31`);
    into.trend = await get(`/analytics/pnl-trend?from=2026-06&to=2026-09`);
    into.budget = await get(`/budgets/${budgetId}/vs-actual`);
    into.cash = await get(`/reports/cash-flow?${W1}`);
  }

  beforeAll(async () => {
    await h.cleanup();
    await h.start();
    primePermissionCache(PERMISSION_MATRIX);
    orgId = await h.mkOrg("org");
    companyId = await h.mkCompany(orgId, "S5 Correction Co", "310888888888883");
    await pool.query(`UPDATE companies SET fiscal_calendar = 'gregorian' WHERE id = $1`, [companyId]);
    adminId = await h.mkUser("admin", PW, orgId, "admin");
    expect(await h.login("admin", h.email("admin"), PW)).toBe(200);
    const bankId = ok(await h.api("admin", "POST", "/bank-accounts", { name: "S5oc Main", bankName: "SNB", currency: "SAR" }), 201).id;

    const batchId = (await inTenant(() => migrationService.createBatch({ sourceSystem: "PreviousERP", cutoverDate: "2026-07-01" }, adminId))).id;
    await inTenant(() => migrationService.importChart(batchId, { rows: [
      { sourceCode: "1100", sourceName: "Bank", sourceType: "asset", openingDebit: 1000, sourceRole: "bank", evidenceNote: "stmt" },
      { sourceCode: "1200", sourceName: "Debtors", sourceType: "asset", openingDebit: 100000, sourceRole: "receivable" },
      { sourceCode: "3100", sourceName: "Capital", sourceType: "equity", openingCredit: 101000 },
    ] }, adminId));
    const chart = await inTenant(() => migrationService.getChart(batchId));
    const c = (code: string) => chart.rows.find((r) => r.sourceCode === code)!;
    await inTenant(() => migrationService.decideChartRow(batchId, c("1100").id, { decision: "map_to_bank", targetBankAccountId: bankId }, adminId));
    await inTenant(() => migrationService.decideChartRow(batchId, c("1200").id, { decision: "map_to_system", targetSystemCode: "AR" }, adminId));
    await inTenant(() => migrationService.decideChartRow(batchId, c("3100").id, { decision: "create" }, adminId));
    await inTenant(() => migrationStagingService.importParties(batchId, { rows: [
      { partyType: "customer", sourceId: "C1", name: "Opening Customer Co.", taxNumber: "311987654321003", address: "4321 Prince Sultan Street, Al Rawdah", city: "Jeddah" },
    ] }, adminId));
    await inTenant(() => migrationStagingService.importOpenItems(batchId, { rows: [
      { itemType: "ar", sourceId: "S1", partySourceId: "C1", documentNumber: "OLD-1001", issueDate: "2026-05-10", dueDate: "2026-06-09", originalAmount: 100000, outstandingAmount: 100000 },
    ] }, adminId));
    const v = await inTenant(() => migrationValidationService.validate(batchId, adminId));
    expect(v.ok, JSON.stringify(v.checks.filter((x) => x.status === "fail"))).toBe(true);
    await inTenant(() => migrationCommitService.commit(batchId, adminId));
    arItemId = (await inTenant(() => migrationStagingService.getOpenItems(batchId))).rows.find((r) => r.sourceId === "S1")!.id;
    const sys = async (code: string) => (await pool.query(`SELECT id FROM categories WHERE organization_id = $1 AND system_code = $2 AND is_posting`, [orgId, code])).rows[0].id as number;
    arId = await sys("AR");
    reId = await sys("RETAINED_EARNINGS");

    // ordinary July activity: an invoice (income + AR) and a part payment into the bank (a cash flow)
    const customerId = ok(await h.api("admin", "POST", "/customers", { name: "S5oc walk-in" }), 201).id;
    const inv = ok(await h.api("admin", "POST", "/invoices", { date: "2026-07-15", dueDate: "2026-08-14", customerId, items: [{ description: "S5oc service", quantity: 1, unitPrice: 2000, vatRate: 15 }] }), 201);
    ok(await h.api("admin", "POST", `/invoices/${inv.id}/submit`));
    ok(await h.api("admin", "POST", `/invoices/${inv.id}/approve`));
    ok(await h.api("admin", "POST", `/invoices/${inv.id}/pay`, { amount: 1000, paidAt: "2026-07-20", bankAccountId: bankId }));
    const income = (await pool.query(
      `SELECT DISTINCT l.account_id FROM journal_entry_lines l JOIN categories c ON c.id = l.account_id
        WHERE l.organization_id = $1 AND c.type IN ('income', 'revenue') LIMIT 1`, [orgId])).rows[0].account_id as number;
    const budget = ok(await h.api("admin", "POST", "/budgets", { name: "S5oc budget", fiscalYearLabel: 2026 }), 201);
    budgetId = budget.id;
    ok(await h.api("admin", "PUT", `/budgets/${budgetId}/versions/${budget.version.id}/lines`, { lines: [{ accountId: income, periods: Array(12).fill(1000) }] }));

    await capture(before);
    const out = await inTenant(() => migrationCorrectionService.correctOpenItem(arItemId, { correctOutstanding: 90000, reason: "Customer's statement agreed at 90,000", date: CORRECTION_DATE }, adminId));
    expect(out.delta).toBe(-10000);
    await capture(after);
    const dump = process.env.A2_REPORT_DUMP_DIR;
    if (dump) {
      mkdirSync(dump, { recursive: true });
      for (const k of ["trend", "budget", "cash"]) writeFileSync(join(dump, `${k}.json`), JSON.stringify(after[k], null, 2));
    }
  }, 240_000);
  afterAll(async () => { primePermissionCache(PERMISSION_MATRIX); await h.stop(); await h.cleanup(); });

  it("🔴 TB, window containing the correction: opening AR 90,000, the correction absent from period movement, closing identical", () => {
    const [arB, arA] = [row(before.tb1, arId), row(after.tb1, arId)];
    expect(arA.openingBalance).toBe(90000);
    // the correction is not period movement: AR's period columns are what they were without it
    expect([arA.debit, arA.credit]).toEqual([arB.debit, arB.credit]);
    // closing is the account's balance, whatever column the correction sits in (opening 100,000 − 10,000 + July)
    expect(arA.closingBalance).toBe(arB.closingBalance - 10000);
    expect(arA.closingBalance).toBe(arA.openingBalance + arA.debit - arA.credit);
    // retained earnings: the correction's other side, opening too (debit-positive)
    const reA = row(after.tb1, reId);
    expect([reA.openingBalance, reA.debit, reA.credit, reA.closingBalance]).toEqual([10000, 0, 0, 10000]);
    expect(after.tb1.balanced).toBe(true);
    // all history up to the window's end: the cut-over position and its correction are opening (no date_from)
    expect(row(after.tbAll, arId).openingBalance).toBe(90000);
  });

  it("🔴 TB, window ending before the correction: unchanged (opening 100,000); a window after it: the correction is already in the opening", () => {
    expect(after.tb0).toEqual(before.tb0);
    expect(row(after.tb0, arId).openingBalance).toBe(100000);
    expect(row(after.tb2, arId).openingBalance).toBe(row(before.tb2, arId).openingBalance - 10000);
  });

  it("🔴 GL, the receivable over the window: the correction is in the opening balance, not a row of the period", () => {
    expect(after.gl1.openingBalance).toBe(90000);
    const numbers = (gl: J) => (gl.movements as J[]).map((m) => String(m.entryNumber));
    expect(numbers(after.gl1).some((n) => n.startsWith("OPEN-CORR"))).toBe(false);
    // the period's own rows are still there (the July invoice and its payment), and unchanged by the correction
    expect(numbers(after.gl1).length).toBeGreaterThan(0);
    expect(numbers(after.gl1)).toEqual(numbers(before.gl1));
    expect(after.gl1.closingBalance).toBe(before.gl1.closingBalance - 10000);
  });

  it("🔴 equity statement: the correction on its own line (−10,000), never merged into the opening nor a withdrawal; closing ties to the balance sheet", () => {
    const corr = line(after.soce1, "openingCorrections");
    // the breakdown's contract is the key and an English fallback; the page translates by key (OwnerEquity.tsx)
    expect(corr && [corr.label, corr.amount]).toEqual(["Correction of migrated opening balances", -10000]);
    expect(after.soce1.openingCorrections).toBe(-10000);
    // the opening is the position as migrated; the correction is not a withdrawal of the window
    expect(after.soce1.openingEquity).toBe(before.soce1.openingEquity);
    expect(after.soce1.withdrawals).toBe(before.soce1.withdrawals);
    expect(after.soce1.contributions).toBe(before.soce1.contributions);
    expect(after.soce1.closingEquity).toBe(before.soce1.closingEquity - 10000);
    expect(after.soce1.closingEquity).toBe(after.bs.equity.total);
    // the line is in the breakdown's order: after the opening, before the result
    expect(after.soce1.breakdown.map((b: J) => b.key)).toEqual(["openingEquity", "openingCorrections", "netIncome", "contributions", "withdrawals", "closingEquity"]);
    // a window ending before it carries no such line (an empty block is not printed)
    expect(line(after.soce0, "openingCorrections")).toBeUndefined();
    expect(after.soce0).toEqual(before.soce0);
  });

  it("🔴 the P&L trend, budget vs actual and cash flow do not move (the correction has no income, expense or cash line)", () => {
    for (const k of ["trend", "budget", "cash"]) expect([k, JSON.stringify(after[k])]).toEqual([k, JSON.stringify(before[k])]);
    // …and they are not empty: each holds the July activity, so "did not move" is not a comparison of nothing
    expect(JSON.stringify(after.trend)).toContain("2026-07");
    expect(after.cash.operating.total).toBe(1000); // the July receipt
    expect(JSON.stringify(after.budget)).toContain("1000");
  });

  it("🔴 one shared set: the reports' seam reads JOURNAL_OPENING_SOURCES through its helper, and spells no copy of it", () => {
    const text = readFileSync(join(__dirname, "..", "repositories", "reports.repository.ts"), "utf8");
    expect(/isOpeningEntrySql\(/.test(text)).toBe(true);
    expect(/["']opening_reversal["']/.test(text)).toBe(false);
  });
});
