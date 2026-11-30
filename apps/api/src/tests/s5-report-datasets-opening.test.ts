/**
 * 🔴 19B report datasets, GAP A (owner, 2026-11-30) — OPENING ITEMS CAN BE SEPARATED FROM A PERIOD'S FIGURES.
 *
 *  - Sales and purchase documents: the existing `isOpening` column is filterable (`is_opening`) and groupable.
 *  - Journal lines: `isOpening` is the entry's own marker — its `source` is one of the ONE shared set
 *    (`JOURNAL_OPENING_SOURCES`: the opening journal, its reversal, and an item-level correction — owner, 2026-11-30:
 *    a correction of a migrated amount is opening whatever its date). `sourceType` is groupable.
 *  - Default unchanged: with no filter the opening rows are in, so no figure moves unless the reader filters.
 *
 * Basis: ERPNext trial_balance.py:425 and 754–755 move is_opening entries to the opening column; gross_profit.py:1147
 * excludes them; sales_register.py:505 includes them. ERPNext journal_entry.py:149–156 flags an entry correcting
 * opening balances as opening whatever its date.
 *
 * Seeded through the product's own paths: a committed migration (an opening invoice of 100,000, an opening bill of
 * 5,000, the opening journal), one ordinary invoice and one ordinary bill in the same window; then the opening
 * receivable corrected 100,000 → 90,000 in a live month (Batch 1C pack §17.2: Dr retained earnings / Cr AR).
 * DB-backed; skips on the placeholder.
 */
process.env.PORT ??= "3244";
process.env.SESSION_SECRET ??= "s5-report-datasets-opening-0001";
process.env.CORS_ALLOWED_ORIGINS ??= "http://localhost:5173";

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as dbModule from "@workspace/db";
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
const PW = "s5-report-datasets-opening-pw-2026";
const h = g04Harness("s5op");
const WINDOW = "date_from=2026-01-01&date_to=2026-08-31";
const CORRECTION_DATE = "2026-08-10";
const r2 = (n: number) => Math.round(n * 100) / 100;
type Row = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const sum = (rows: Row[], key: string, pred: (r: Row) => boolean = () => true) => r2(rows.filter(pred).reduce((s, r) => s + Number(r[key] ?? 0), 0));
/** The one shared set, read from the package — undefined until it exists (the red run). */
const OPENING_SOURCES = (dbModule as Record<string, unknown>).JOURNAL_OPENING_SOURCES as readonly string[] | undefined;

describeDb("19B GAP A — opening items separable in the report datasets; a migration correction is opening whatever its date", () => {
  let orgId = "", companyId = "", adminId = 0, bankId = 0, batchId = 0, arItemId = 0, arAccountId = 0;
  let ordinaryInvoice = "", ordinaryBill = "", openingInvoice = "", openingBill = "";

  const ok = (r: { status: number; text: string; body: any }, status = 200) => { expect(r.status, r.text).toBe(status); return r.body; }; // eslint-disable-line @typescript-eslint/no-explicit-any
  const run = async (dataset: string, extra = "") => ok(await h.api("admin", "GET", `/reports/datasets/${dataset}/rows?${WINDOW}&limit=500${extra}`));
  const inTenant = <T,>(fn: () => Promise<T>) => h.inTenant(orgId, companyId, adminId, fn);
  /** Debit and credit of every line of this company's migration entries (opening, reversal, correction), by kind. */
  const migrationLines = async () => (await pool.query(
    `SELECT e.source, e.entry_number, sum(l.debit_amount)::numeric::float8 AS debit, sum(l.credit_amount)::numeric::float8 AS credit
       FROM journal_entries e JOIN journal_entry_lines l ON l.journal_entry_id = e.id
      WHERE e.organization_id = $1 AND e.migration_batch_id IS NOT NULL GROUP BY 1, 2 ORDER BY 2`, [orgId])).rows as { source: string; entry_number: string; debit: number; credit: number }[];

  beforeAll(async () => {
    await h.cleanup();
    await h.start();
    primePermissionCache(PERMISSION_MATRIX);
    orgId = await h.mkOrg("org");
    companyId = await h.mkCompany(orgId, "S5 Opening Co", "310777777777773");
    adminId = await h.mkUser("admin", PW, orgId, "admin");
    expect(await h.login("admin", h.email("admin"), PW)).toBe(200);
    bankId = ok(await h.api("admin", "POST", "/bank-accounts", { name: "S5op Main", bankName: "SNB", currency: "SAR" }), 201).id;

    // the migration: bank 1,000 · AR 100,000 · AP 5,000 · capital 96,000 (cutover 2026-07-01 → opening date 2026-06-30)
    batchId = (await inTenant(() => migrationService.createBatch({ sourceSystem: "PreviousERP", cutoverDate: "2026-07-01" }, adminId))).id;
    await inTenant(() => migrationService.importChart(batchId, { rows: [
      { sourceCode: "1100", sourceName: "Bank", sourceType: "asset", openingDebit: 1000, sourceRole: "bank", evidenceNote: "stmt" },
      { sourceCode: "1200", sourceName: "Debtors", sourceType: "asset", openingDebit: 100000, sourceRole: "receivable" },
      { sourceCode: "2100", sourceName: "Creditors", sourceType: "liability", openingCredit: 5000, sourceRole: "payable" },
      { sourceCode: "3100", sourceName: "Capital", sourceType: "equity", openingCredit: 96000 },
    ] }, adminId));
    const chart = await inTenant(() => migrationService.getChart(batchId));
    const row = (code: string) => chart.rows.find((r) => r.sourceCode === code)!;
    await inTenant(() => migrationService.decideChartRow(batchId, row("1100").id, { decision: "map_to_bank", targetBankAccountId: bankId }, adminId));
    await inTenant(() => migrationService.decideChartRow(batchId, row("1200").id, { decision: "map_to_system", targetSystemCode: "AR" }, adminId));
    await inTenant(() => migrationService.decideChartRow(batchId, row("2100").id, { decision: "map_to_system", targetSystemCode: "AP" }, adminId));
    await inTenant(() => migrationService.decideChartRow(batchId, row("3100").id, { decision: "create" }, adminId));
    await inTenant(() => migrationStagingService.importParties(batchId, { rows: [
      { partyType: "customer", sourceId: "C1", name: "Opening Customer Co.", taxNumber: "311987654321003", address: "4321 Prince Sultan Street, Al Rawdah", city: "Jeddah" },
      { partyType: "vendor", sourceId: "V1", name: "Opening Supplier Co." },
    ] }, adminId));
    await inTenant(() => migrationStagingService.importOpenItems(batchId, { rows: [
      { itemType: "ar", sourceId: "S1", partySourceId: "C1", documentNumber: "OLD-1001", issueDate: "2026-05-10", dueDate: "2026-06-09", originalAmount: 100000, outstandingAmount: 100000 },
      { itemType: "ap", sourceId: "P1", partySourceId: "V1", documentNumber: "OLD-B-77", issueDate: "2026-06-01", dueDate: "2026-06-30", originalAmount: 5000, outstandingAmount: 5000 },
    ] }, adminId));
    const v = await inTenant(() => migrationValidationService.validate(batchId, adminId));
    expect(v.ok, JSON.stringify(v.checks.filter((c) => c.status === "fail"))).toBe(true);
    await inTenant(() => migrationCommitService.commit(batchId, adminId));
    const staged = await inTenant(() => migrationStagingService.getOpenItems(batchId));
    arItemId = staged.rows.find((r) => r.sourceId === "S1")!.id;
    openingInvoice = (await pool.query(`SELECT invoice_number FROM invoices WHERE organization_id = $1 AND is_opening`, [orgId])).rows[0].invoice_number;
    openingBill = (await pool.query(`SELECT bill_number FROM bills WHERE organization_id = $1 AND is_opening`, [orgId])).rows[0].bill_number;
    arAccountId = (await pool.query(`SELECT id FROM categories WHERE organization_id = $1 AND system_code = 'AR' AND is_posting`, [orgId])).rows[0].id;

    // one ordinary invoice and one ordinary bill, after the cutover, inside the same window
    const customerId = ok(await h.api("admin", "POST", "/customers", { name: "S5op walk-in" }), 201).id;
    const vendorId = ok(await h.api("admin", "POST", "/vendors", { name: "S5op Supplier", taxNumber: "300000000000003" }), 201).id;
    const inv = ok(await h.api("admin", "POST", "/invoices", { date: "2026-07-15", dueDate: "2026-08-14", customerId, items: [{ description: "S5op service", quantity: 1, unitPrice: 2000, vatRate: 15 }] }), 201);
    ok(await h.api("admin", "POST", `/invoices/${inv.id}/submit`));
    ordinaryInvoice = ok(await h.api("admin", "POST", `/invoices/${inv.id}/approve`)).invoiceNumber ?? inv.invoiceNumber;
    const bill = ok(await h.api("admin", "POST", "/bills", { date: "2026-07-16", vendorId, vendorReference: "S5OP-1", supplierDocumentKind: "tax_invoice", subtotal: 800, vatAmount: 120, total: 920, items: [] }), 201);
    ordinaryBill = ok(await h.api("admin", "POST", `/bills/${bill.id}/post`, {})).billNumber ?? bill.billNumber;
  }, 180_000);
  afterAll(async () => { primePermissionCache(PERMISSION_MATRIX); await h.stop(); await h.cleanup(); });

  it("🔴 one definition: JOURNAL_OPENING_SOURCES is a named part of what the database CHECK admits, and every reader of it imports it (no copy left)", async () => {
    expect(OPENING_SOURCES, "packages/db exports JOURNAL_OPENING_SOURCES").toBeDefined();
    const ALL = (dbModule as Record<string, unknown>).JOURNAL_ENTRY_SOURCES as readonly string[] | undefined;
    const def = (await pool.query(`SELECT pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE conname = 'journal_entries_source_chk'`)).rows[0].d as string;
    const inCheck = [...def.matchAll(/'([a-z_]+)'::text/g)].map((m) => m[1]).sort();
    expect(inCheck).toContain("opening"); // the probe sees the CHECK's values (a known-present case)
    // every value the column admits is listed — so a new one forces the question "is it opening?" in packages/db
    expect([...(ALL ?? [])].sort()).toEqual(inCheck);
    // the opening set is inside it, and the one value outside it is the input-VAT ledger's own entry (Phase 13B-1)
    expect((OPENING_SOURCES ?? []).every((s) => inCheck.includes(s))).toBe(true);
    expect(inCheck.filter((s) => !(OPENING_SOURCES ?? []).includes(s))).toEqual(["input_vat_event"]);
    const src = (p: string) => readFileSync(join(__dirname, "..", p), "utf8");
    for (const reader of ["repositories/tax.repository.ts", "services/journalEntries.service.ts", "repositories/reportDatasets.repository.ts"]) {
      const text = src(reader);
      // through the constant or one of its two helpers (packages/db isOpeningJournalEntry; repositories/openingEntry.ts)
      expect([reader, /JOURNAL_OPENING_SOURCES|isOpeningJournalEntry\(|isOpeningEntrySql\(|openingSourceSql\(/.test(text)]).toEqual([reader, true]);
      // the set is never spelled out again: no quoted 'opening_reversal' beside a quoted 'opening_correction'
      expect([reader, /["']opening_reversal["'][\s\S]{0,200}["']opening_correction["']|["']opening_correction["'][\s\S]{0,200}["']opening_reversal["']/.test(text)]).toEqual([reader, false]);
    }
  });

  it("🔴 sales documents: is_opening=false drops the opening invoice and keeps the ordinary one; the total moves by exactly the opening rows' signed amounts; grouped, the two subtotals sum to the grand total", async () => {
    const all = await run("sales_documents");
    const opening = all.rows.filter((r: Row) => r.isOpening === true);
    expect(opening.map((r: Row) => [r.documentNumber, r.signedTotal])).toEqual([[openingInvoice, 100000]]);
    const off = await run("sales_documents", "&is_opening=false");
    expect(off.rows.map((r: Row) => r.documentNumber)).toEqual([ordinaryInvoice]);
    expect(off.rows.every((r: Row) => r.isOpening === false)).toBe(true);
    for (const k of ["signedSubtotal", "signedVat", "signedTotal"]) {
      expect([k, r2(sum(all.rows, k) - sum(off.rows, k))]).toEqual([k, sum(opening, k)]);
    }
    expect(sum(off.rows, "signedTotal")).toBe(2300);
    const on = await run("sales_documents", "&is_opening=true");
    expect(on.rows.map((r: Row) => r.documentNumber)).toEqual([openingInvoice]);

    const g = await run("sales_documents", "&group=isOpening");
    expect(g.groupedBy).toBe("isOpening");
    expect(g.groups.map((x: Row) => [x.key, x.count])).toEqual([["false", 1], ["true", 1]]);
    for (const k of ["signedSubtotal", "signedVat", "signedTotal"]) {
      const t = (x: Row) => x.totals.find((y: Row) => y.column === k)?.total ?? 0;
      expect([k, r2(g.groups.reduce((s: number, x: Row) => s + t(x), 0))]).toEqual([k, t(g.grandTotal)]);
      expect([k, t(g.grandTotal)]).toEqual([k, sum(all.rows, k)]); // the default is unchanged: opening rows are in
    }
  });

  it("🔴 purchase documents: the same — the opening bill out under is_opening=false, the totals (outstanding included) move by exactly its amounts; grouped subtotals sum to the grand total", async () => {
    const all = await run("purchase_documents");
    const opening = all.rows.filter((r: Row) => r.isOpening === true);
    expect(opening.map((r: Row) => [r.documentNumber, r.signedTotal, r.outstanding])).toEqual([[openingBill, 5000, 5000]]);
    const off = await run("purchase_documents", "&is_opening=false");
    expect(off.rows.map((r: Row) => r.documentNumber)).toEqual([ordinaryBill]);
    for (const k of ["signedSubtotal", "signedVat", "signedTotal", "outstanding"]) {
      expect([k, r2(sum(all.rows, k) - sum(off.rows, k))]).toEqual([k, sum(opening, k)]);
    }
    const g = await run("purchase_documents", "&group=isOpening");
    expect(g.groups.map((x: Row) => [x.key, x.count])).toEqual([["false", 1], ["true", 1]]);
    for (const k of ["signedTotal", "outstanding"]) {
      const t = (x: Row) => x.totals.find((y: Row) => y.column === k)?.total ?? 0;
      expect([k, r2(g.groups.reduce((s: number, x: Row) => s + t(x), 0))]).toEqual([k, t(g.grandTotal)]);
    }
  });

  it("🔴 journal lines: isOpening marks the opening journal's lines; is_opening=false drops them and the debit and credit totals move by exactly the opening journal's; grouped by isOpening the two subtotals sum to the whole; sourceType groups", async () => {
    const mig = await migrationLines();
    expect(mig.map((m) => m.source)).toEqual(["opening"]);
    const all = await run("journal_lines");
    const marked = all.rows.filter((r: Row) => r.isOpening === true);
    expect(new Set(marked.map((r: Row) => r.entryNumber))).toEqual(new Set([mig[0]!.entry_number]));
    const off = await run("journal_lines", "&is_opening=false");
    expect(off.rows.some((r: Row) => r.entryNumber === mig[0]!.entry_number)).toBe(false);
    expect(off.rows.length).toBeGreaterThan(0); // the ordinary documents' lines stay
    expect([r2(sum(all.rows, "debit") - sum(off.rows, "debit")), r2(sum(all.rows, "credit") - sum(off.rows, "credit"))]).toEqual([mig[0]!.debit, mig[0]!.credit]);
    expect(mig[0]!.debit).toBe(101000);

    const g = await run("journal_lines", "&group=isOpening");
    expect(g.grandTotal).toBeNull(); // journal lines never have one: debits equal credits across entries
    expect(g.groups.map((x: Row) => x.key)).toEqual(["false", "true"]);
    for (const k of ["debit", "credit"]) {
      const t = (x: Row) => x.totals.find((y: Row) => y.column === k)?.total ?? 0;
      expect([k, r2(g.groups.reduce((s: number, x: Row) => s + t(x), 0))]).toEqual([k, sum(all.rows, k)]);
    }
    const bySource = await run("journal_lines", "&group=sourceType");
    expect(bySource.groups.map((x: Row) => x.key)).toEqual(expect.arrayContaining(["bill", "invoice", "migration_opening"]));
  });

  it("🔴 the 90,000 case: a correction dated in a live month is flagged opening; isOpening=true shows 90,000 in documents AND journal lines; isOpening=false drops the correction and the totals move by exactly its amounts", async () => {
    const offBefore = await run("journal_lines", "&is_opening=false");
    const allBefore = await run("journal_lines");
    const out = await inTenant(() => migrationCorrectionService.correctOpenItem(arItemId, { correctOutstanding: 90000, reason: "Customer's statement agreed at 90,000", date: CORRECTION_DATE }, adminId));
    expect(out.delta).toBe(-10000);

    // the two derivations the owner allowed select the same entries here: migration batch id ≡ the shared source set
    const mig = await migrationLines();
    expect(mig.map((m) => m.source).sort()).toEqual(["opening", "opening_correction"]);
    const bySet = (await pool.query(`SELECT id FROM journal_entries WHERE organization_id = $1 AND source = ANY($2::text[]) ORDER BY id`, [orgId, [...(OPENING_SOURCES ?? ["__none__"])]])).rows.map((r) => r.id);
    const byBatch = (await pool.query(`SELECT id FROM journal_entries WHERE organization_id = $1 AND migration_batch_id IS NOT NULL ORDER BY id`, [orgId])).rows.map((r) => r.id);
    expect(byBatch.length).toBe(2);
    expect(bySet).toEqual(byBatch);
    const correction = mig.find((m) => m.source === "opening_correction")!;
    expect([correction.debit, correction.credit]).toEqual([10000, 10000]);

    // documents: the replacement (90,000, the original's date) is the opening receivable; the original is reversed and out
    const docs = await run("sales_documents", "&is_opening=true");
    expect(docs.rows.map((r: Row) => r.signedTotal)).toEqual([90000]);
    // journal lines: opening AR is the opening journal's 100,000 less the correction's 10,000
    const lines = await run("journal_lines", `&is_opening=true&account_id=${arAccountId}`);
    expect(r2(sum(lines.rows, "debit") - sum(lines.rows, "credit"))).toBe(90000);
    expect(r2(sum(lines.rows, "debit") - sum(lines.rows, "credit"))).toBe(sum(docs.rows, "signedTotal"));

    // the correction is dated in a live month, and flagged opening
    const corrLines = (await run("journal_lines")).rows.filter((r: Row) => r.entryNumber === correction.entry_number);
    expect(corrLines.length).toBe(2);
    expect(corrLines.every((r: Row) => r.date === CORRECTION_DATE && r.isOpening === true && r.sourceType === "opening_correction")).toBe(true);

    // isOpening=false: the correction is absent, the filtered totals did not move, the unfiltered moved by exactly its amounts
    const offAfter = await run("journal_lines", "&is_opening=false");
    const allAfter = await run("journal_lines");
    expect(offAfter.rows.some((r: Row) => r.entryNumber === correction.entry_number)).toBe(false);
    expect([sum(offAfter.rows, "debit"), sum(offAfter.rows, "credit")]).toEqual([sum(offBefore.rows, "debit"), sum(offBefore.rows, "credit")]);
    expect([r2(sum(allAfter.rows, "debit") - sum(allBefore.rows, "debit")), r2(sum(allAfter.rows, "credit") - sum(allBefore.rows, "credit"))]).toEqual([correction.debit, correction.credit]);
    expect([r2(sum(allAfter.rows, "debit") - sum(offAfter.rows, "debit")), r2(sum(allAfter.rows, "credit") - sum(offAfter.rows, "credit"))])
      .toEqual([r2(mig.reduce((s, m) => s + m.debit, 0)), r2(mig.reduce((s, m) => s + m.credit, 0))]);
  });

  it("🔴 a malformed is_opening is refused by name, never read as false; the column is named in the reader's language", async () => {
    const bad = await h.api("admin", "GET", `/reports/datasets/sales_documents/rows?${WINDOW}&is_opening=maybe`);
    expect([bad.status, bad.body.code]).toEqual([400, "report_bad_filter"]);
    expect(bad.body.errorAr).toBeTruthy();
    const list = ok(await h.api("admin", "GET", "/reports/datasets"));
    for (const name of ["sales_documents", "purchase_documents", "journal_lines"]) {
      const ds = list.items.find((i: Row) => i.name === name);
      const col = ds.columns.find((c: Row) => c.key === "isOpening");
      expect([name, col?.label, col?.labelAr, col?.filterable]).toEqual([name, "Opening balance", "رصيد افتتاحي", true]);
      expect([name, ds.filters.some((f: Row) => f.param === "is_opening" && f.column === "isOpening")]).toEqual([name, true]);
      expect([name, ds.groupBy.includes("isOpening")]).toEqual([name, true]);
    }
    expect(list.items.find((i: Row) => i.name === "journal_lines").groupBy).toContain("sourceType");
  });
});
