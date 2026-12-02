/**
 * 🔴 19B 19.17 — A STORED VALUE IN THE READER'S LANGUAGE, on a report screen (the data screens, the builder, an opened
 * delivered copy, the subtotals). The words come from the response — each column's `values` (a coded value's Arabic
 * label) and `nameAr` (the column of the row holding the value's Arabic name) — so the screen defines none of its own.
 * A value with no Arabic is shown as stored. The files use the server's `displayValue`, from the same definition.
 */
import type { ReportDatasetColumn } from "@workspace/api-client-react";

type Lang = "en" | "ar";

/** The text of a cell's value (null for no value). A yes/no and an amount are the caller's. */
export function valueText(c: ReportDatasetColumn, row: Record<string, unknown>, lang: Lang): string | null {
  const v = row[c.key];
  if (v == null || v === "") return null;
  // 19B exit (walk defect 16): in English a coded value by its English words (the response's), never its code
  if (lang !== "ar") {
    const words = c.values?.find((x) => x.value === String(v))?.label;
    if (words) return words;
  }
  if (lang === "ar") {
    const label = c.values?.find((x) => x.value === String(v))?.labelAr;
    if (label) return label;
    const name = c.nameAr ? row[c.nameAr] : null;
    if (name != null && name !== "") return String(name);
  }
  return String(v);
}

/** A group's key and the name beside it, in the reader's language. */
export function groupText(by: ReportDatasetColumn | undefined, g: { key: string | null; label?: string | null; labelAr?: string | null }, lang: Lang): { key: string | null; label: string | null } {
  if (g.key == null) return { key: null, label: null };
  // 19B GAP A: a yes/no column's group in the words its cells use, never "true"/"false"
  if (by?.kind === "bool") return { key: g.key === "true" ? (lang === "ar" ? "نعم" : "yes") : lang === "ar" ? "لا" : "no", label: null };
  if (lang !== "ar") return { key: by?.values?.find((x) => x.value === g.key)?.label ?? g.key, label: g.label ?? null };
  // a name grouped by itself (an account's name): its Arabic name in its place
  if (by?.nameAr) return { key: g.labelAr ?? g.key, label: null };
  return { key: by?.values?.find((x) => x.value === g.key)?.labelAr ?? g.key, label: g.labelAr ?? g.label ?? null };
}

/** The columns a report shows where the reader chose them (the builder, a delivered copy): never a companion. */
export const askedColumns = (columns: readonly ReportDatasetColumn[]): ReportDatasetColumn[] => columns.filter((c) => !c.companionOf);

/**
 * The columns a screen shows where the reader chose none (the data screens): never a companion (carried for another column's Arabic name), and never a column that is
 * another shown column's Arabic name — that column already shows it to an Arabic reader.
 */
export function shownColumns(columns: readonly ReportDatasetColumn[]): ReportDatasetColumn[] {
  const named = new Set(columns.map((c) => c.nameAr).filter((k): k is string => !!k));
  return columns.filter((c) => !c.companionOf && !named.has(c.key));
}

/**
 * 🔴 19B exit (walk defect 15) — a report cell's class. A date, an amount, a count, and any value with no space in it (a
 * document number, an ISO date) is drawn on one line: narrow columns broke them at their hyphens ("2026-11-" / "27",
 * "INV-2026-" / "000001"). Words may still wrap. The table scrolls inside its frame when it is wider (ScrollFrame).
 */
export function cellClass(c: { kind?: string }, shown: unknown): string {
  const token = typeof shown === "string" && shown !== "" && !/\s/.test(shown);
  const oneLine = c.kind === "date" || c.kind === "money" || c.kind === "int" || token;
  return ["py-2 pe-3", c.kind === "money" ? "font-mono" : "", oneLine ? "whitespace-nowrap" : ""].filter(Boolean).join(" ");
}
