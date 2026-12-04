/**
 * 🔴 19B exit (owner, 2026-12-03; review table F4) — a ZATCA certificate's status reads in words, in both languages:
 * the four stored values, each with the owner's approved Arabic (pending_csr as corrected). An unknown value stays as
 * stored rather than reading as one of these.
 */
import { describe, expect, it } from "vitest";
import { certificateStatusLabel } from "./zatcaLabels";

const t = (lang: "en" | "ar") => (en: string, ar: string) => (lang === "ar" ? ar : en);

describe("certificateStatusLabel — a ZATCA certificate's status", () => {
  it("🔴 the four stored values, in the owner's words (F4; pending_csr corrected), English beside each", () => {
    expect(["pending_csr", "active", "superseded", "revoked"].map((s) => certificateStatusLabel(s, t("ar"))))
      .toEqual(["بانتظار طلب توقيع الشهادة", "نشطة", "استُبدلت بشهادة أحدث", "مُلغاة"]);
    expect(["pending_csr", "active", "superseded", "revoked"].map((s) => certificateStatusLabel(s, t("en"))))
      .toEqual(["Awaiting the certificate signing request", "Active", "Replaced by a newer certificate", "Revoked"]);
  });

  it("🔴 not_onboarded — a company with no certificate yet — reads in the owner's words (19C item 2d)", () => {
    expect(certificateStatusLabel("not_onboarded", t("en"))).toBe("Not onboarded yet");
    expect(certificateStatusLabel("not_onboarded", t("ar"))).toBe("لم يتم التسجيل بعد");
  });

  it("a value with no approved words stays as stored, in both languages", () => {
    expect(certificateStatusLabel("a_status_nobody_labelled", t("ar"))).toBe("a_status_nobody_labelled");
    expect(certificateStatusLabel("a_status_nobody_labelled", t("en"))).toBe("a_status_nobody_labelled");
  });
});
