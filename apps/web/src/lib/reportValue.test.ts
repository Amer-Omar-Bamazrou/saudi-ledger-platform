/**
 * 🔴 19B 19.17 — a stored value on a report screen, in the reader's language (owner, 2026-11-29). The words are the
 * response's: a coded column's `values`, a name column's `nameAr`. A value with no Arabic is shown as stored.
 */
import { describe, expect, it } from "vitest";
import type { ReportDatasetColumn } from "@workspace/api-client-react";
import { askedColumns, cellClass, groupText, shownColumns, valueText } from "./reportValue";

const col = (key: string, extra: Partial<ReportDatasetColumn> = {}): ReportDatasetColumn =>
  ({ key, label: key, labelAr: key, kind: "text", class: "standard", level: "read", filterable: false, sortable: false, ...extra }) as ReportDatasetColumn;
const status = col("status", { values: [{ value: "posted", label: "Posted", labelAr: "مرحّل" }] });
const account = col("accountName", { nameAr: "accountNameAr" });

describe("valueText", () => {
  it("a coded value by its words in the reader's language (19B exit, walk defect 16: English too); a name by the row's Arabic name in Arabic; otherwise as stored", () => {
    expect(valueText(status, { status: "posted" }, "ar")).toBe("مرحّل");
    expect(valueText(status, { status: "posted" }, "en")).toBe("Posted");
    expect(valueText(status, { status: "nobody_labelled_me" }, "ar")).toBe("nobody_labelled_me");
    expect(valueText(account, { accountName: "Cash", accountNameAr: "النقد" }, "ar")).toBe("النقد");
    expect(valueText(account, { accountName: "Cash", accountNameAr: null }, "ar")).toBe("Cash");
    expect(valueText(account, { accountName: "Cash", accountNameAr: "النقد" }, "en")).toBe("Cash");
    expect(valueText(status, { status: null }, "ar")).toBeNull();
  });
});

describe("groupText", () => {
  it("a coded key by its label and the name beside a key in Arabic; a name grouped by itself by its Arabic name", () => {
    expect(groupText(col("documentType", { values: [{ value: "invoice", label: "Invoice", labelAr: "فاتورة" }] }), { key: "invoice", label: null }, "ar")).toEqual({ key: "فاتورة", label: null });
    // 19B exit (walk defect 16): in English a coded group key reads as its English words
    expect(groupText(col("documentType", { values: [{ value: "invoice", label: "Invoice", labelAr: "فاتورة" }] }), { key: "invoice", label: null }, "en")).toEqual({ key: "Invoice", label: null });
    expect(groupText(col("accountId"), { key: "7", label: "Cash", labelAr: "النقد" }, "ar")).toEqual({ key: "7", label: "النقد" });
    expect(groupText(col("accountId"), { key: "7", label: "Cash", labelAr: "النقد" }, "en")).toEqual({ key: "7", label: "Cash" });
    expect(groupText(col("categoryName", { nameAr: "categoryNameAr" }), { key: "Office rent", label: null, labelAr: "إيجار المكتب" }, "ar")).toEqual({ key: "إيجار المكتب", label: null });
    expect(groupText(col("accountId"), { key: null, label: null }, "ar")).toEqual({ key: null, label: null });
  });

  it("🔴 19B GAP A — a yes/no column's group is named yes/no in the reader's language, never true/false", () => {
    const opening = col("isOpening", { kind: "bool" });
    expect(groupText(opening, { key: "true", label: null }, "en")).toEqual({ key: "yes", label: null });
    expect(groupText(opening, { key: "false", label: null }, "en")).toEqual({ key: "no", label: null });
    expect(groupText(opening, { key: "true", label: null }, "ar")).toEqual({ key: "نعم", label: null });
    expect(groupText(opening, { key: "false", label: null }, "ar")).toEqual({ key: "لا", label: null });
    // a text column whose value happens to read "true" is shown as stored
    expect(groupText(col("reference"), { key: "true", label: null }, "en")).toEqual({ key: "true", label: null });
  });
});

describe("shownColumns", () => {
  it("never a companion, and never a column that another shown column names in Arabic", () => {
    const keys = shownColumns([account, col("accountNameAr"), col("cName", { nameAr: "cNameAr" }), col("cNameAr", { companionOf: "cName" }), status]).map((c) => c.key);
    expect(keys).toEqual(["accountName", "cName", "status"]);
    // where the reader chose the columns, a chosen Arabic-name column stays; only a companion goes
    expect(askedColumns([account, col("accountNameAr"), col("cNameAr", { companionOf: "cName" })]).map((c) => c.key)).toEqual(["accountName", "accountNameAr"]);
  });
});

describe("cellClass — a report cell is never broken mid-value (19B exit, walk defect 15)", () => {
  it("🔴 a date, an amount, a count, and any value with no space in it stay on one line; words may wrap", () => {
    const nowrap = (c: ReportDatasetColumn, shown: unknown) => cellClass(c, shown).split(" ").includes("whitespace-nowrap");
    expect(nowrap(col("date", { kind: "date" }), "2026-11-27")).toBe(true);
    expect(nowrap(col("debit", { kind: "money" }), "1,150.00")).toBe(true);
    expect(nowrap(col("lineNo", { kind: "int" }), "3")).toBe(true);
    expect(nowrap(col("entryNumber"), "GL-INV-2026-000001")).toBe(true);
    expect(nowrap(col("reference"), "INV-2026-000001")).toBe(true);
    expect(nowrap(col("description"), "Customer invoice for consulting")).toBe(false);
    expect(nowrap(col("accountName"), "الذمم المدينة")).toBe(false);
  });
  it("an amount keeps its figures' font", () => {
    expect(cellClass(col("debit", { kind: "money" }), "1,150.00").split(" ")).toContain("font-mono");
    expect(cellClass(col("description"), "x y").split(" ")).not.toContain("font-mono");
  });
});
