/**
 * 🔴 19B exit (owner, 2026-12-03; review table E11) — the day buckets of an ageing, in words, for the screens that
 * showed "1–30 يوم": a supplier's ageing (VendorDetail) and the migration's open items (OpenItemsSection). ONE
 * definition for both, so the two cannot drift apart again. The Arabic takes the accusative after the number, as the
 * owner approved ("1–30 يوماً · 31–60 يوماً · 61–90 يوماً · أكثر من 90 يوماً").
 */
type T = (en: string, ar: string) => string;

export type AgeingDaysBucket = "1-30" | "31-60" | "61-90" | "90+";

export const ageingDaysLabel = (bucket: AgeingDaysBucket, t: T): string =>
  ({
    "1-30": t("1–30 days", "1–30 يوماً"),
    "31-60": t("31–60 days", "31–60 يوماً"),
    "61-90": t("61–90 days", "61–90 يوماً"),
    "90+": t("90+ days", "أكثر من 90 يوماً"),
  })[bucket];
