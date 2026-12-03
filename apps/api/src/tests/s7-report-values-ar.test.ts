/**
 * 🔴 19B 19.17 — STORED VALUES IN THE READER'S LANGUAGE, on every report surface: the run (builder and data screens),
 * a delivered copy, and the CSV and PDF files.
 *
 * Owner, 2026-11-29: "Show statuses, document types and account names in the reader's language wherever a report, a
 * delivered copy or an export shows them, using only the Arabic names and labels the platform already has; list any
 * term with no approved Arabic for my review, never invent one."
 *
 *  - ONE definition, on the dataset's column (`valuesAr`, `nameAr`): the server serves it with the column, the files use
 *    it, the screens read it from the response. A stored value with no Arabic stays as stored, and is LISTED.
 *  - 🔴 NEVER INVENTED: every Arabic label a column carries is found verbatim in the web's own source.
 *  - 🔴 THE LIST IS COMPLETE over the closed value sets: each value is either labelled or on the review list, never both.
 *  - An account's Arabic name comes from the account itself. A run that shows the account's name also carries its
 *    Arabic name (a companion of the same class), so the screen and a stored copy can show it.
 * DB-backed parts skip on the placeholder.
 */
process.env.PORT ??= "3249";
process.env.SESSION_SECRET ??= "s7-report-values-ar-00000000000001";
process.env.CORS_ALLOWED_ORIGINS ??= "http://localhost:5173";

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { JOURNAL_SOURCE_TYPES, pool, PERMISSION_MATRIX } from "@workspace/db";
import { DOCUMENT_TYPES } from "@workspace/shared";
import { primePermissionCache } from "../lib/rbac";
import { TEXT_ORIGINS } from "../lib/fieldClasses/conditions";
import { CASH_MOVEMENTS, DATASETS, JOURNAL_LINES, OWNER_APPROVED, PURCHASE_DOCUMENTS, SALES_DOCUMENTS, UNTRANSLATED_FOR_REVIEW, VAT_LINES, columnClass, type DatasetDef } from "../lib/reports/datasets";
import { decide, NO_USE } from "../lib/reports/decide";
import { groupRows } from "../lib/reports/grouping";
import { buildDatasetDocument } from "../services/reporting/reportDatasets.service";
import { g04Harness } from "./helpers/g04Harness";

const all = () => true;
const allowed = (ds: DatasetDef, show: string[]) => {
  const d = decide(all, ds, "run", { ...NO_USE, show });
  if (!d.allowed) throw new Error("refused");
  return d;
};
const cells = (ds: DatasetDef, show: string[], rows: Record<string, unknown>[], lang: "en" | "ar", group: string | null = null) =>
  buildDatasetDocument(ds, allowed(ds, show), group, rows, { from: "2026-10-01", to: "2026-10-31" }, lang).tables[0]!.rows.map((r) => r.cells);

describe("19B 19.17 — stored values in the reader's language (pure)", () => {
  it("🔴 a file shows a document's type and status in the reader's words, Arabic or English (19B exit, walk defect 16); a value with no words stays as stored", () => {
    const rows = [{ documentNumber: "INV-1", documentType: "invoice", status: "sent" }, { documentNumber: "CN-1", documentType: "credit_note", status: "paid" }, { documentNumber: "X", documentType: "invoice", status: "a_status_nobody_labelled" }];
    expect(cells(SALES_DOCUMENTS, ["documentNumber", "documentType", "status"], rows, "ar")).toEqual([["INV-1", "فاتورة", "صادرة"], ["CN-1", "إشعار دائن", "مدفوعة"], ["X", "فاتورة", "a_status_nobody_labelled"]]);
    expect(cells(SALES_DOCUMENTS, ["documentNumber", "documentType", "status"], rows, "en")).toEqual([["INV-1", "Invoice", "Sent"], ["CN-1", "Credit note", "Paid"], ["X", "Invoice", "a_status_nobody_labelled"]]);
    expect(cells(JOURNAL_LINES, ["status", "sourceType"], [{ status: "posted", sourceType: "bank_transaction", textOrigin: "bank_line" }], "en")).toEqual([["Posted", "Bank statement line"]]);
    expect(cells(CASH_MOVEMENTS, ["type", "kind", "reviewStatus"], [{ type: "debit", kind: "operating", reviewStatus: "accepted" }], "en")).toEqual([["Debit", "Income or expense", "Accepted"]]);
    expect(cells(PURCHASE_DOCUMENTS, ["documentType", "status", "inputVat"], [{ documentType: "bill", status: "received", inputVat: "awaiting_evidence" }], "ar")).toEqual([["فاتورة مورد", "مستلمة", "الضريبة محتجزة — بانتظار الإثبات"]]);
    expect(cells(VAT_LINES, ["side", "taxCategory", "documentType"], [{ side: "purchases", taxCategory: "Z", documentType: "bill" }], "ar")).toEqual([["المشتريات", "خاضع لنسبة الصفر", "فاتورة مورد"]]);
    expect(cells(CASH_MOVEMENTS, ["type", "kind", "reviewStatus"], [{ type: "debit", kind: "transfer", reviewStatus: "pending_review" }], "ar")).toEqual([["مدين", "تحويل", "بانتظار المراجعة"]]);
    expect(cells(JOURNAL_LINES, ["status", "sourceType"], [{ status: "posted", sourceType: "customer_payment", textOrigin: "document" }], "ar")).toEqual([["مرحّل", "سند قبض من عميل"]]);
  });

  it("🔴 an account's name in Arabic is the account's own Arabic name — on journal lines and on cash movements; with none recorded, the stored name", () => {
    expect(cells(JOURNAL_LINES, ["accountCode", "accountName"], [{ accountCode: "1100", accountName: "Accounts receivable", accountNameAr: "الذمم المدينة" }, { accountCode: "9", accountName: "Only English", accountNameAr: null }], "ar"))
      .toEqual([["1100", "الذمم المدينة"], ["9", "Only English"]]);
    expect(cells(JOURNAL_LINES, ["accountName"], [{ accountName: "Accounts receivable", accountNameAr: "الذمم المدينة" }], "en")).toEqual([["Accounts receivable"]]);
    expect(cells(CASH_MOVEMENTS, ["categoryName"], [{ categoryName: "Office rent", categoryNameAr: "إيجار المكتب" }], "ar")).toEqual([["إيجار المكتب"]]);
    // the companion is read, never printed as a column of its own
    const doc = buildDatasetDocument(JOURNAL_LINES, allowed(JOURNAL_LINES, ["accountName"]), null, [], {}, "ar");
    expect(doc.tables[0]!.columns.map((c) => c.label.en)).toEqual(["Account"]);
  });

  it("🔴 a grouped file names each group in Arabic: a coded key by its label, an account by its Arabic name", () => {
    const byType = cells(SALES_DOCUMENTS, ["documentType", "signedTotal"], [{ documentType: "invoice", signedTotal: 10 }, { documentType: "credit_note", signedTotal: -4 }], "ar", "documentType");
    expect(byType.filter((r) => String(r[0]).startsWith("المجموع الفرعي")).map((r) => r[0])).toEqual(["المجموع الفرعي: إشعار دائن (1)", "المجموع الفرعي: فاتورة (1)"]);
    const byAccount = cells(JOURNAL_LINES, ["accountId", "debit"], [{ accountId: 7, accountName: "Cash", accountNameAr: "النقد", debit: 5 }], "ar", "accountId");
    expect(byAccount.find((r) => String(r[0]).startsWith("المجموع الفرعي"))?.[0]).toBe("المجموع الفرعي: 7 — النقد (1)");
    const g = groupRows(CASH_MOVEMENTS, "categoryName", allowed(CASH_MOVEMENTS, ["categoryName", "signedAmount"]).columns, [{ categoryName: "Office rent", categoryNameAr: "إيجار المكتب", signedAmount: -3 }]);
    expect([g.groups[0]!.key, g.groups[0]!.labelAr]).toEqual(["Office rent", "إيجار المكتب"]);
    const j = groupRows(JOURNAL_LINES, "accountId", allowed(JOURNAL_LINES, ["accountId", "debit"]).columns, [{ accountId: 7, accountName: "Cash", accountNameAr: "النقد", debit: 5 }]);
    expect([j.groups[0]!.label, j.groups[0]!.labelAr]).toEqual(["Cash", "النقد"]);
  });

  it("🔴 a run showing an account's name also carries its Arabic name, marked as that column's companion and of the same class; not when it is shown already", () => {
    const d = allowed(JOURNAL_LINES, ["date", "accountName"]);
    expect(d.columns.map((c) => [c.column.key, c.companionOf ?? null])).toEqual([["date", null], ["accountName", null], ["accountNameAr", "accountName"]]);
    expect(allowed(JOURNAL_LINES, ["accountName", "accountNameAr"]).columns.map((c) => [c.column.key, c.companionOf ?? null])).toEqual([["accountName", null], ["accountNameAr", null]]);
    expect(allowed(CASH_MOVEMENTS, ["categoryName"]).columns.map((c) => [c.column.key, c.companionOf ?? null])).toEqual([["categoryName", null], ["categoryNameAr", "categoryName"]]);
    for (const ds of Object.values(DATASETS)) for (const c of ds.columns) {
      if (!c.nameAr) continue;
      expect([ds.name, c.key, columnClass(ds, c.nameAr)]).toEqual([ds.name, c.key, columnClass(ds, c.key)]);
    }
  });

  // a value whose words are the owner's own approved wording (2026-12-03, review table group A) — the other way a label
  // may exist; every other label must be one the web already shows
  const approved = new Set(OWNER_APPROVED.map((a) => `${a.dataset}.${a.column}.${a.value}`));

  it("🔴 never invented: every Arabic label a column carries is found, verbatim, in the web's own source — or is the owner's approved wording", () => {
    const root = join(__dirname, "../../../web/src");
    const files: string[] = [];
    const walk = (dir: string) => { for (const n of readdirSync(dir)) { const p = join(dir, n); if (statSync(p).isDirectory()) { if (n !== "generated") walk(p); } else if (/\.(ts|tsx)$/.test(n) && !/\.test\./.test(n)) files.push(p); } };
    walk(root);
    expect(files.length).toBeGreaterThan(100);
    const web = files.map((f) => readFileSync(f, "utf8")).join("\n");
    let n = 0;
    for (const ds of Object.values(DATASETS)) for (const c of ds.columns) for (const [value, ar] of Object.entries(c.valuesAr ?? {})) {
      n += 1;
      const ok = web.includes(`"${ar}"`) || approved.has(`${ds.name}.${c.key}.${value}`);
      expect([ds.name, c.key, value, ar, ok]).toEqual([ds.name, c.key, value, ar, true]);
    }
    expect(n).toBeGreaterThan(60);
  });

  it("🔴 19B exit (walk defect 16): English words for exactly the values that have Arabic, each found verbatim in the web's own source — or following the owner's approved Arabic", () => {
    const root = join(__dirname, "../../../web/src");
    const files: string[] = [];
    const walk = (dir: string) => { for (const n of readdirSync(dir)) { const p = join(dir, n); if (statSync(p).isDirectory()) { if (n !== "generated") walk(p); } else if (/\.(ts|tsx)$/.test(n) && !/\.test\./.test(n)) files.push(p); } };
    walk(root);
    const web = files.map((f) => readFileSync(f, "utf8")).join("\n");
    let n = 0;
    for (const ds of Object.values(DATASETS)) for (const c of ds.columns) {
      expect([ds.name, c.key, Object.keys(c.valuesEn ?? {}).sort()]).toEqual([ds.name, c.key, Object.keys(c.valuesAr ?? {}).sort()]);
      for (const [value, en] of Object.entries(c.valuesEn ?? {})) {
        n += 1;
        const ok = web.includes(`"${en}"`) || approved.has(`${ds.name}.${c.key}.${value}`);
        expect([ds.name, c.key, value, en, ok]).toEqual([ds.name, c.key, value, en, true]);
      }
    }
    expect(n).toBeGreaterThan(60);
  });

  it("🔴 19B exit (owner, 2026-12-03): the thirteen approved values read the owner's words — in a file, in Arabic and in English — and only they pass as approved", () => {
    // the review table's group A, the words as approved (A1, A2 and A13 as the owner corrected them); English follows
    const expected: Record<string, [DatasetDef, string, string, string, string]> = {
      A1: [JOURNAL_LINES, "textOrigin", "document", "من المنصة", "From the platform"],
      A2: [JOURNAL_LINES, "textOrigin", "bank_line", "من كشف البنك", "From the bank statement"],
      A3: [JOURNAL_LINES, "textOrigin", "unknown", "غير معروف", "Unknown"],
      A4: [CASH_MOVEMENTS, "kind", "operating", "إيراد أو مصروف", "Income or expense"],
      A5: [CASH_MOVEMENTS, "kind", "matched", "مطابَقة لسجل آخر", "Matched to another record"],
      A6: [CASH_MOVEMENTS, "reviewStatus", "accepted", "مقبولة", "Accepted"],
      A7: [VAT_LINES, "source", "invoice_line", "بند فاتورة", "Invoice line"],
      A8: [VAT_LINES, "source", "invoice_header", "إجمالي فاتورة بلا بنود", "Invoice total, no lines"],
      A9: [VAT_LINES, "source", "advance_adjustment", "دفعة مقدمة مطبّقة على الفاتورة", "Advance applied to the invoice"],
      A10: [VAT_LINES, "source", "bill_line", "بند فاتورة مورد", "Supplier bill line"],
      A11: [VAT_LINES, "source", "bill_header", "إجمالي فاتورة مورد بلا بنود", "Supplier bill total, no lines"],
      A12: [VAT_LINES, "source", "supplier_advance_adjustment", "دفعة مقدمة لمورد مطبّقة على الفاتورة", "Supplier advance applied to the bill"],
      A13: [VAT_LINES, "source", "bad_debt_relief", "تخفيض ضريبة المخرجات عن دين معدوم", "Output tax reduced for a bad debt"],
    };
    expect(OWNER_APPROVED.map((a) => a.review)).toEqual(Object.keys(expected));
    for (const a of OWNER_APPROVED) {
      const [ds, key, value, ar, en] = expected[a.review]!;
      expect([a.review, a.dataset, a.column, a.value]).toEqual([a.review, ds.name, key, value]);
      // the words a file prints — the run, a delivered copy and the screens read the same column definition
      expect([a.review, cells(ds, [key], [{ [key]: value }], "ar")]).toEqual([a.review, [[ar]]]);
      expect([a.review, cells(ds, [key], [{ [key]: value }], "en")]).toEqual([a.review, [[en]]]);
    }
    // the old word for A13 (it reads as forgiving the debt) is nowhere in the report labels
    expect(JSON.stringify(Object.values(DATASETS))).not.toContain("إعفاء");
    // D1–D2 (approved as written): a supplier's advance documents keep the sales side's labels
    expect(cells(PURCHASE_DOCUMENTS, ["documentType"], [{ documentType: "advance_invoice" }, { documentType: "advance_credit_note" }], "ar"))
      .toEqual([["فاتورة ضريبية عن دفعة مقدمة"], ["إشعار دائن — دفعة مقدمة"]]);
  });

  it("🔴 the review list is complete over the closed value sets: each value is labelled or listed, never both", () => {
    const closed: [DatasetDef, string, readonly string[]][] = [
      [JOURNAL_LINES, "status", ["posted", "reversed"]],
      [JOURNAL_LINES, "sourceType", JOURNAL_SOURCE_TYPES],
      [JOURNAL_LINES, "textOrigin", TEXT_ORIGINS],
      [SALES_DOCUMENTS, "documentType", DOCUMENT_TYPES],
      [PURCHASE_DOCUMENTS, "documentType", ["bill", "credit_note", "debit_note", "advance_invoice", "advance_credit_note"]],
      [PURCHASE_DOCUMENTS, "inputVat", ["claimed", "awaiting_evidence", "not_deductible"]],
      [CASH_MOVEMENTS, "kind", ["operating", "transfer", "settlement", "matched"]],
      [CASH_MOVEMENTS, "type", ["debit", "credit"]],
      [CASH_MOVEMENTS, "reviewStatus", ["pending_review", "accepted"]],
      [VAT_LINES, "side", ["sales", "purchases"]],
      [VAT_LINES, "source", ["invoice_line", "invoice_header", "advance_adjustment", "bill_line", "bill_header", "supplier_advance_adjustment", "bad_debt_relief"]],
      [VAT_LINES, "taxCategory", ["S", "Z", "E", "O"]],
      [VAT_LINES, "documentType", [...new Set([...DOCUMENT_TYPES, "bill"])]],
    ];
    const listed = new Set(UNTRANSLATED_FOR_REVIEW.map((u) => `${u.dataset}.${u.column}.${u.value}`));
    for (const [ds, key, values] of closed) {
      const labels = ds.columns.find((c) => c.key === key)!.valuesAr ?? {};
      for (const v of values) {
        const id = `${ds.name}.${key}.${v}`;
        expect([id, v in labels !== listed.has(id)]).toEqual([id, true]);
      }
    }
    // and the list names only values of those sets
    const known = new Set(closed.flatMap(([ds, key, values]) => values.map((v) => `${ds.name}.${key}.${v}`)));
    for (const id of listed) expect([id, known.has(id)]).toEqual([id, true]);
    // 🔴 since the owner's approval (2026-12-03) the list is EMPTY: every value of every closed set has words. The check
    // above is not vacuous — it ran over every value — and the approved values are values of those sets
    expect(listed.size).toBe(0);
    expect(closed.reduce((n, [, , values]) => n + values.length, 0)).toBeGreaterThan(70);
    for (const a of OWNER_APPROVED) expect([a.review, known.has(`${a.dataset}.${a.column}.${a.value}`)]).toEqual([a.review, true]);
  });
});

const url = process.env.DATABASE_URL;
const describeDb = !!url && !url.includes("placeholder") ? describe : describe.skip;
const PW = "s7-report-values-ar-password-2026";
const h = g04Harness("s7var");
const WINDOW = "date_from=2026-10-01&date_to=2026-10-31";
const ROLES = ["admin", "accountant", "viewer"] as const;

describeDb("19B 19.17 — stored values in the reader's language (over HTTP)", () => {
  let orgId = "";
  const ids: Record<string, number> = {};
  let ar = { name: "", nameAr: "" };
  const ok = (r: { status: number; text: string; body: any }, status = 200) => { expect(r.status, r.text).toBe(status); return r.body; };

  beforeAll(async () => {
    await h.cleanup();
    await h.start();
    primePermissionCache(PERMISSION_MATRIX);
    orgId = await h.mkOrg("org");
    await h.mkCompany(orgId, "S7 Values Co", "319898989899023");
    for (const role of ROLES) ids[role] = await h.mkUser(role, PW, orgId, role);
    for (const role of ROLES) expect(await h.login(role, h.email(role), PW)).toBe(200);
    const customer = ok(await h.api("admin", "POST", "/customers", { name: "S7VAR Customer" }), 201);
    const inv = ok(await h.api("admin", "POST", "/invoices", { date: "2026-10-05", dueDate: "2026-10-31", customerId: customer.id, items: [{ description: "S7VAR", quantity: 1, unitPrice: 100, vatRate: 15 }] }), 201);
    ok(await h.api("admin", "POST", `/invoices/${inv.id}/submit`));
    ok(await h.api("admin", "POST", `/invoices/${inv.id}/approve`));
    const a = (await pool.query(`SELECT name, name_ar FROM categories WHERE organization_id = $1 AND system_code = 'AR' AND is_posting`, [orgId])).rows[0];
    ar = { name: a.name, nameAr: a.name_ar };
    expect(ar.nameAr).toMatch(/[؀-ۿ]/);
    expect(ar.nameAr).not.toBe(ar.name);
  }, 180_000);
  afterAll(async () => { primePermissionCache(PERMISSION_MATRIX); await h.stop(); await h.cleanup(); });

  it("🔴 a run serves each column's Arabic labels and the account's Arabic name (the companion), and records only what was asked for", async () => {
    const r = await h.api("accountant", "GET", `/reports/datasets/journal_lines/rows?${WINDOW}&columns=date,accountName,status,sourceType`);
    const body = ok(r);
    const col = (k: string) => body.columns.find((c: any) => c.key === k);
    expect(col("accountNameAr")).toMatchObject({ companionOf: "accountName" });
    expect(col("accountName")).toMatchObject({ nameAr: "accountNameAr", companionOf: null });
    expect(col("status").values).toEqual(expect.arrayContaining([{ value: "posted", label: "Posted", labelAr: "مرحّل" }]));
    expect(col("sourceType").values).toEqual(expect.arrayContaining([{ value: "invoice", label: "Invoice", labelAr: "فاتورة" }]));
    const rows = body.rows as Record<string, unknown>[];
    const arRow = rows.find((x) => x.accountName === ar.name);
    expect(arRow, JSON.stringify(rows)).toBeTruthy();
    expect(arRow!.accountNameAr).toBe(ar.nameAr);
    const entry = (await pool.query(`SELECT after_state FROM audit_logs WHERE organization_id = $1 AND request_id = $2`, [orgId, r.headers["x-request-id"]])).rows[0];
    expect(entry.after_state.columns).toEqual(["date", "accountName", "status", "sourceType"]);
  });

  it("🔴 the CSV in Arabic carries the account's Arabic name, the status and the source in Arabic, and no companion column; in English, their English words (19B exit, walk defect 16)", async () => {
    const q = `${WINDOW}&columns=accountName,status,sourceType`;
    const arCsv = await h.api("accountant", "GET", `/reports/datasets/journal_lines/export?${q}&lang=ar`);
    expect(arCsv.status, arCsv.text).toBe(200);
    const arLines = arCsv.text.replace(/^﻿/, "").split(/\r?\n/).filter(Boolean);
    expect(arLines.some((l) => l.includes(ar.nameAr) && l.includes("مرحّل") && l.includes("فاتورة")), arCsv.text).toBe(true);
    expect(arCsv.text).not.toContain(`,${ar.name},`);
    const header = arLines.find((l) => l.includes("الحساب"))!;
    expect(header.split(",").length, header).toBe(3);
    const enCsv = await h.api("accountant", "GET", `/reports/datasets/journal_lines/export?${q}&lang=en`);
    expect(enCsv.status).toBe(200);
    expect(enCsv.text.split(/\r?\n/).some((l) => l.includes(ar.name) && l.includes("Posted") && l.includes("Invoice")), enCsv.text).toBe(true);
    expect(enCsv.text.split(/\r?\n/).some((l) => l.split(",").includes("posted") || l.split(",").includes("invoice")), enCsv.text).toBe(false);
    expect(enCsv.text).not.toContain(ar.nameAr);
  });

  it("🔴 a delivered copy carries the labels and the companion, so the copy reads in Arabic as the run does", async () => {
    const def = ok(await h.api("accountant", "POST", "/report-definitions", {
      name: "S7VAR lines", dataset: "journal_lines", columns: ["date", "accountName", "status"], period: { kind: "fixed", from: "2026-10-01", to: "2026-10-31" }, filters: {}, sort: null, groupBy: "accountId",
    }), 201);
    ok(await h.api("accountant", "POST", "/report-schedules", { definitionId: def.id, cadence: "daily", recipientUserIds: [ids.viewer] }), 201);
    const { reportSchedulesJob } = await import("../services/reporting/reportSchedules.job");
    expect((await reportSchedulesJob.runOnce(new Date("2026-11-02T09:00:00Z"), orgId)).delivered).toBe(1);
    const copy = (ok(await h.api("viewer", "GET", "/report-deliveries")).items as { id: number }[])[0]!;
    const opened = ok(await h.api("viewer", "GET", `/report-deliveries/${copy.id}`));
    const col = (k: string) => opened.columns.find((c: any) => c.key === k);
    expect(col("accountNameAr")).toMatchObject({ companionOf: "accountName" });
    expect(col("status").values).toEqual(expect.arrayContaining([{ value: "posted", label: "Posted", labelAr: "مرحّل" }]));
    const rows = opened.rows.journal_lines as Record<string, unknown>[];
    expect(rows.find((x) => x.accountName === ar.name)?.accountNameAr).toBe(ar.nameAr);
    expect(opened.groups.find((g: any) => g.label === ar.name)?.labelAr).toBe(ar.nameAr);
  });

  it("🔴 cash movements: the account's Arabic name is served with its name, and the CSV in Arabic shows it", async () => {
    const bankId = ok(await h.api("admin", "POST", "/bank-accounts", { name: "S7VAR Ops", bankName: "SNB", currency: "SAR" }), 201).id;
    const rent = (await pool.query(`SELECT id, name, name_ar FROM categories WHERE organization_id = $1 AND system_code = 'RENT_UTILITIES' AND is_posting`, [orgId])).rows[0];
    expect(rent.name_ar).toMatch(/[؀-ۿ]/);
    ok(await h.api("admin", "POST", "/transactions", { date: "2026-10-10", description: "S7VAR RENT", amount: 115, vatAmount: 15, currency: "SAR", type: "debit", categoryId: rent.id, bankAccountId: bankId }), 201);
    const run = ok(await h.api("accountant", "GET", `/reports/datasets/cash_movements/rows?${WINDOW}&columns=date,categoryName,type`));
    expect(run.columns.find((c: any) => c.key === "categoryNameAr")).toMatchObject({ companionOf: "categoryName" });
    expect((run.rows as Record<string, unknown>[]).find((r) => r.categoryName === rent.name)?.categoryNameAr).toBe(rent.name_ar);
    const csv = await h.api("accountant", "GET", `/reports/datasets/cash_movements/export?${WINDOW}&columns=date,categoryName,type&lang=ar`);
    expect(csv.status, csv.text).toBe(200);
    expect(csv.text.split(/\r?\n/).some((l) => l.includes(rent.name_ar) && l.includes("مدين")), csv.text).toBe(true);
    expect(csv.text).not.toContain(rent.name);
  });

  it("🔴 a copy stored BEFORE the labels existed opens with them: the words are the dataset's, served at the open", async () => {
    const { reportSchedulesJob } = await import("../services/reporting/reportSchedules.job");
    const { contentSha256 } = await import("../lib/reports/deliveryContent");
    expect((await reportSchedulesJob.runOnce(new Date("2026-11-03T09:00:00Z"), orgId)).delivered).toBe(1);
    const row = (await pool.query(`SELECT id, content FROM report_deliveries WHERE organization_id = $1 ORDER BY id DESC LIMIT 1`, [orgId])).rows[0];
    // the copy as it was stored before 19.17 (a FIXTURE written as the owner): no words, no companion
    const old = JSON.parse(JSON.stringify(row.content));
    old.columns = old.columns.filter((c: any) => !c.companionOf).map(({ values: _v, nameAr: _n, companionOf: _c, ...c }: any) => c);
    expect(JSON.stringify(old.columns)).not.toContain("مرحّل");
    await pool.query(`UPDATE report_deliveries SET content = $2::jsonb, content_sha256 = $3 WHERE id = $1`, [row.id, JSON.stringify(old), contentSha256(old)]);
    const opened = ok(await h.api("viewer", "GET", `/report-deliveries/${row.id}`));
    const col = (k: string) => opened.columns.find((c: any) => c.key === k);
    expect(col("status").values).toEqual(expect.arrayContaining([{ value: "posted", label: "Posted", labelAr: "مرحّل" }]));
    expect(col("accountName").nameAr).toBe("accountNameAr");
    expect(col("accountNameAr")).toBeUndefined();
  });
});
