/**
 * 🔴 19B 19.17 — the last English an Arabic reader met on the 19A and 19B screens (owner, 2026-11-29: "Also fix the weekly
 * run key, 'Other browser', and refusals with no Arabic written"):
 *  - a weekly schedule's run read `W2026-11-22` inside an Arabic sentence;
 *  - a session's device could read "Other browser · Other system" (the server's words for a client it does not know);
 *  - a report screen printed the server's English sentence when the refusal carried no Arabic.
 */
import { afterEach, describe, expect, it } from "vitest";
import { clientText, periodKeyText, refusalWords } from "./readerWords";

const withLang = (lang: string | null) => {
  (globalThis as { localStorage?: unknown }).localStorage = { getItem: (k: string) => (k === "ksa_lang" ? lang : null) };
};
const t = (lang: "en" | "ar") => (en: string, ar: string) => (lang === "ar" ? ar : en);
const ARABIC = /[؀-ۿ]/;

describe("periodKeyText — the period a schedule's run is for", () => {
  it("🔴 a week in words, in the reader's language — the Arabic names the week's first day (owner, 2026-12-03, B3); a day and a month as they are", () => {
    expect(periodKeyText("W2026-11-22", t("ar"))).toBe("الأسبوع الذي يبدأ في 2026-11-22");
    expect(periodKeyText("W2026-11-22", t("en"))).toBe("the week from 2026-11-22");
    expect(periodKeyText("2026-11-22", t("ar"))).toBe("2026-11-22");
    expect(periodKeyText("2026-11", t("ar"))).toBe("2026-11");
    expect(periodKeyText("Wnot-a-date", t("ar"))).toBe("Wnot-a-date");
  });
});

describe("clientText — a session's device", () => {
  it("🔴 the server's words for a client it does not know read in Arabic — the system is the operating system (owner, 2026-12-03, B1–B2); a browser's or a system's own name stays", () => {
    expect(clientText("Other browser · Other system", t("ar"))).toBe("متصفح آخر · نظام تشغيل آخر");
    expect(clientText("Chrome · Other system", t("ar"))).toBe("Chrome · نظام تشغيل آخر");
    expect(clientText("Other browser · Windows", t("ar"))).toBe("متصفح آخر · Windows");
    expect(clientText("Other browser · Other system", t("en"))).toBe("Other browser · Other system");
    expect(clientText("Safari · iOS", t("ar"))).toBe("Safari · iOS");
    expect(clientText(null, t("ar"))).toBeNull();
  });
});

describe("refusalWords — a refusal on a report screen", () => {
  afterEach(() => { delete (globalThis as { localStorage?: unknown }).localStorage; });
  const err = (status: number, data: unknown) => Object.assign(new Error("HTTP"), { status, data });

  it("🔴 Arabic reader: the server's Arabic sentence; with none written, the platform's Arabic sentence for that status — never the English", () => {
    withLang("ar");
    expect(refusalWords(err(403, { code: "report_dataset_not_granted", error: "Your role cannot.", errorAr: "دورك لا يسمح." }))).toBe("دورك لا يسمح.");
    const none = refusalWords(err(404, { error: "Delivery not found" }));
    expect(none).toMatch(ARABIC);
    expect(none).not.toContain("Delivery not found");
    withLang("en");
    expect(refusalWords(err(404, { error: "Delivery not found" }))).toBe("Delivery not found");
  });

  it("🔴 19B exit (walk defect 1): a refusal raised by apiFetch (its body on `body`, not `data`) keeps the server's own sentence, with its next step", () => {
    const body = { code: "requires_approval_authority", error: "Your role (viewer) cannot read audit logs. An admin can grant that in User Management.", errorAr: "دورك لا يسمح بهذا الإجراء. يمكن لمسؤول النظام منح الصلاحية من إدارة المستخدمين." };
    const fromApiFetch = Object.assign(new Error("HTTP"), { status: 403, body });
    withLang("ar");
    expect(refusalWords(fromApiFetch)).toBe(body.errorAr);
    withLang("en");
    expect(refusalWords(fromApiFetch)).toBe(body.error);
  });
});
