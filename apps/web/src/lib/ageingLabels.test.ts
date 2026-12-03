/**
 * 🔴 19B exit (owner, 2026-12-03; review table E11) — an ageing's day buckets read the owner's words, in both languages,
 * and the two screens that show them (a supplier's ageing, the migration's open items) take them from this one place.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ageingDaysLabel, type AgeingDaysBucket } from "./ageingLabels";

const t = (lang: "en" | "ar") => (en: string, ar: string) => (lang === "ar" ? ar : en);
const BUCKETS: AgeingDaysBucket[] = ["1-30", "31-60", "61-90", "90+"];

describe("ageingDaysLabel — an ageing's day buckets", () => {
  it("🔴 the owner's words: the accusative after the number (E11); English unchanged", () => {
    expect(BUCKETS.map((b) => ageingDaysLabel(b, t("ar")))).toEqual(["1–30 يوماً", "31–60 يوماً", "61–90 يوماً", "أكثر من 90 يوماً"]);
    expect(BUCKETS.map((b) => ageingDaysLabel(b, t("en")))).toEqual(["1–30 days", "31–60 days", "61–90 days", "90+ days"]);
  });

  it("🔴 both screens take the words from here — neither writes its own day bucket in Arabic", () => {
    for (const file of ["../pages/VendorDetail.tsx", "../components/migration/OpenItemsSection.tsx"]) {
      const src = readFileSync(join(__dirname, file), "utf8");
      expect([file, src.includes("ageingDaysLabel(")]).toEqual([file, true]);
      expect([file, /\d+ يوم/.test(src)]).toEqual([file, false]);
    }
  });
});
