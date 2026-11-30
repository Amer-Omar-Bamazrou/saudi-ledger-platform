/**
 * 🔴 19B report datasets, GAP C (owner, 2026-11-30) — CASH MOVEMENTS: which lines count in the income, expense and
 * VAT figures can be filtered and grouped, and the grand total says what it is.
 *
 *  - `countsInAggregates` (the reports' own gate, `taxVisible`: accepted AND operating) is filterable
 *    (`counts_in_aggregates=true|false`) and groupable.
 *  - The grand total is labelled "Bank movement, including lines not yet reviewed" — unfiltered it is every bank line,
 *    reviewed or not, transfers included, so it is NOT an income, expense or VAT figure.
 *
 * Seeded: one accepted operating line (−115), one line not yet reviewed (+230), one transfer (−1,000).
 * DB-backed; skips on the placeholder.
 */
process.env.PORT ??= "3247";
process.env.SESSION_SECRET ??= "s5-report-datasets-cash-counts-1";
process.env.CORS_ALLOWED_ORIGINS ??= "http://localhost:5173";

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { pool, PERMISSION_MATRIX } from "@workspace/db";
import { primePermissionCache } from "../lib/rbac";
import { g04Harness } from "./helpers/g04Harness";

const url = process.env.DATABASE_URL;
const describeDb = !!url && !url.includes("placeholder") ? describe : describe.skip;
const PW = "s5-report-datasets-cash-cnt-pw-26";
const h = g04Harness("s5cc");
const WINDOW = "date_from=2026-10-01&date_to=2026-10-31";
const LABEL = "Bank movement, including lines not yet reviewed";
const LABEL_AR = "حركة البنك، بما فيها البنود غير المراجعة";
type Row = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

describeDb("19B GAP C — cash movements: filter and group by whether a line counts; the grand total named for what it is", () => {
  let orgId = "";

  const ok = (r: { status: number; text: string; body: any }, status = 200) => { expect(r.status, r.text).toBe(status); return r.body; }; // eslint-disable-line @typescript-eslint/no-explicit-any
  const run = async (extra = "") => ok(await h.api("admin", "GET", `/reports/datasets/cash_movements/rows?${WINDOW}&limit=500${extra}`));
  const grand = (g: Row) => g.grandTotal.totals.find((t: Row) => t.column === "signedAmount")?.total as number;

  beforeAll(async () => {
    await h.cleanup();
    await h.start();
    primePermissionCache(PERMISSION_MATRIX);
    orgId = await h.mkOrg("org");
    await h.mkCompany(orgId, "S5 Cash Counts Co", "310666666666663");
    await h.mkUser("admin", PW, orgId, "admin");
    expect(await h.login("admin", h.email("admin"), PW)).toBe(200);
    const bankId = ok(await h.api("admin", "POST", "/bank-accounts", { name: "S5cc Ops", bankName: "SNB", currency: "SAR" }), 201).id;
    const rent = (await pool.query(`SELECT id FROM categories WHERE organization_id = $1 AND system_code = 'RENT_UTILITIES' AND is_posting`, [orgId])).rows[0].id;
    // an accepted operating line, through the product's own path
    ok(await h.api("admin", "POST", "/transactions", { date: "2026-10-10", description: "S5CC BANK RENT", amount: 115, vatAmount: 15, currency: "SAR", type: "debit", categoryId: rent, bankAccountId: bankId }), 201);
    // a line not yet reviewed, and a transfer (as an import leaves them)
    for (const [desc, amount, type, kind, review] of [["S5CC UNREVIEWED RECEIPT", "230.00", "credit", "operating", "pending_review"], ["S5CC ATM WITHDRAWAL", "1000.00", "debit", "transfer", "accepted"]]) {
      await pool.query(
        `INSERT INTO transactions (organization_id, company_id, date, description, amount, type, kind, review_status, bank_account_id)
         SELECT $1, c.id, '2026-10-12', $2, $3, $4, $5, $6, $7 FROM companies c WHERE c.organization_id = $1`,
        [orgId, desc, amount, type, kind, review, bankId],
      );
    }
  }, 180_000);
  afterAll(async () => { primePermissionCache(PERMISSION_MATRIX); await h.stop(); await h.cleanup(); });

  it("🔴 counts_in_aggregates=true: the accepted operating line only — its total is that line's", async () => {
    const d = await run("&counts_in_aggregates=true");
    expect(d.rows.map((r: Row) => [r.description, r.signedAmount, r.countsInAggregates])).toEqual([["S5CC BANK RENT", -115, true]]);
    const g = await run("&counts_in_aggregates=true&group=type");
    expect(grand(g)).toBe(-115);
  });

  it("🔴 unfiltered: every bank line, reviewed or not, transfers included — the total is all three", async () => {
    const d = await run();
    expect(d.rows.map((r: Row) => r.description).sort()).toEqual(["S5CC ATM WITHDRAWAL", "S5CC BANK RENT", "S5CC UNREVIEWED RECEIPT"]);
    const g = await run("&group=type");
    expect(grand(g)).toBe(-115 + 230 - 1000);
    // counts_in_aggregates=false: the other two
    const off = await run("&counts_in_aggregates=false");
    expect(off.rows.map((r: Row) => r.description).sort()).toEqual(["S5CC ATM WITHDRAWAL", "S5CC UNREVIEWED RECEIPT"]);
  });

  it("🔴 grouped by countsInAggregates: the two subtotals sum to the grand total; a malformed value is refused", async () => {
    const g = await run("&group=countsInAggregates");
    expect(g.groups.map((x: Row) => [x.key, x.count])).toEqual([["false", 2], ["true", 1]]);
    const t = (x: Row) => x.totals.find((y: Row) => y.column === "signedAmount")?.total ?? 0;
    expect([t(g.groups[0]), t(g.groups[1]), grand(g)]).toEqual([230 - 1000, -115, -885]);
    const bad = await h.api("admin", "GET", `/reports/datasets/cash_movements/rows?${WINDOW}&counts_in_aggregates=yes`);
    expect([bad.status, bad.body.code]).toEqual([400, "report_bad_filter"]);
  });

  it("🔴 the grand total's label, in English and Arabic: in the dataset list, and in the files", async () => {
    const list = ok(await h.api("admin", "GET", "/reports/datasets"));
    const ds = list.items.find((i: Row) => i.name === "cash_movements");
    expect([ds.grandTotalLabel, ds.grandTotalLabelAr]).toEqual([LABEL, LABEL_AR]);
    const col = ds.columns.find((c: Row) => c.key === "countsInAggregates");
    expect([col.kind, col.filterable]).toEqual(["bool", true]);
    expect(ds.groupBy).toContain("countsInAggregates");
    expect(ds.filters.some((f: Row) => f.param === "counts_in_aggregates" && f.column === "countsInAggregates")).toBe(true);
    // a dataset without its own label keeps the plain one
    expect(list.items.find((i: Row) => i.name === "sales_documents").grandTotalLabel).toBeNull();
    for (const [lang, label] of [["en", LABEL], ["ar", LABEL_AR]] as const) {
      const f = await h.api("admin", "GET", `/reports/datasets/cash_movements/export?${WINDOW}&group=type&lang=${lang}`);
      expect([lang, f.status]).toEqual([lang, 200]);
      expect([lang, f.text.includes(`${label} (3)`)]).toEqual([lang, true]);
    }
  });
});
