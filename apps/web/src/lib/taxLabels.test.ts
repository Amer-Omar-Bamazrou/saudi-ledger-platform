/**
 * QA-16 (D-04 family) — legal references in the reader's language.
 *
 * The WHT rate schedule stores its citations in English (migration 0113), and
 * the engines write article numbers with English sub-paragraph letters. In the
 * Arabic UI they read as English. The Arabic is the ORIGINAL text of every
 * regulation cited, so the Arabic screen names the regulation by its official
 * Arabic title and numbers sub-paragraphs as the regulation does. 🔴 A citation
 * not recognised in EVERY part stays verbatim — never half-translated.
 */
import { describe, expect, it } from "vitest";
import { articleRef, legalRef, poolLimitLabel, poolStatusLabel, vatAdjustmentStatusLabel } from "./taxLabels";

const tl = (lang: "en" | "ar") => (en: string, ar: string) => (lang === "ar" ? ar : en);

describe("19B exit (owner, 2026-12-03; review table F2–F3) — a working paper's blocked status, in words", () => {
  it("🔴 the income-tax pool's four states and the VAT adjustments' one, in the owner's words, English beside each", () => {
    const pool = ["regime_not_declared", "not_applicable", "fiscal_year_not_declared", "anchor_not_declared"];
    expect(pool.map((s) => poolStatusLabel(s, tl("ar")))).toEqual(["نسبة الملكية غير مُصرَّح بها", "لا ينطبق (زكاة فقط)", "السنة المالية غير مُحدَّدة", "الرصيد الافتتاحي غير مُصرَّح به"]);
    expect(pool.map((s) => poolStatusLabel(s, tl("en")))).toEqual(["Ownership share not declared", "Not applicable (Zakat only)", "Fiscal year not declared", "Opening position not declared"]);
    expect(vatAdjustmentStatusLabel("tax_period_not_declared", tl("ar"))).toBe("فترة ضريبة القيمة المضافة غير مُصرَّح بها");
    expect(vatAdjustmentStatusLabel("tax_period_not_declared", tl("en"))).toBe("VAT tax period not declared");
  });

  it("a state with no approved words stays as stored, rather than reading as one of these", () => {
    expect(poolStatusLabel("a_state_nobody_labelled", tl("ar"))).toBe("a_state_nobody_labelled");
    expect(vatAdjustmentStatusLabel("a_state_nobody_labelled", tl("ar"))).toBe("a_state_nobody_labelled");
  });
});

/** Every distinct `legal_reference` the 0113 seed writes — the strings the pages actually receive. */
const SEEDED = [
  "Income Tax IR Art. 63(1) (MoF Res. 25/1445H)",
  "Income Tax IR Art. 63(1)–(2) (MoF Res. 25/1445H)",
  "Income Tax IR Art. 63(1), (4) (MoF Res. 25/1445H)",
  "Income Tax IR Art. 63(1), (5) (MoF Res. 25/1445H; Res. 484/1444H)",
  "Income Tax IR Art. 63(1), (6) (MoF Res. 25/1445H)",
  "Income Tax IR Art. 63(1), (3) (MoF Res. 25/1445H)",
  "Income Tax IR Art. 63(1), (7) (MoF Res. 25/1445H)",
];

describe("legalRef — a stored English citation in the reader's language", () => {
  it("English is returned exactly as stored", () => {
    for (const s of SEEDED) expect(legalRef(s, "en")).toBe(s);
  });

  it("🔴 Arabic: every seeded citation is rendered fully — the regulation by its official Arabic title, no Latin letter left", () => {
    for (const s of SEEDED) {
      const ar = legalRef(s, "ar");
      expect(ar, s).toMatch(/^المادة /);
      expect(ar, s).toContain("من اللائحة التنفيذية لنظام ضريبة الدخل");
      expect(ar, s).toContain("قرار وزير المالية رقم 25/1445هـ");
      expect(/[A-Za-z]/.test(ar), `${s} → ${ar}`).toBe(false);
    }
    expect(legalRef("Income Tax IR Art. 63(1), (4) (MoF Res. 25/1445H)", "ar")).toBe("المادة 63(1)، (4) من اللائحة التنفيذية لنظام ضريبة الدخل (قرار وزير المالية رقم 25/1445هـ)");
    expect(legalRef("Income Tax IR Art. 63(1), (5) (MoF Res. 25/1445H; Res. 484/1444H)", "ar")).toBe("المادة 63(1)، (5) من اللائحة التنفيذية لنظام ضريبة الدخل (قرار وزير المالية رقم 25/1445هـ؛ القرار رقم 484/1444هـ)");
    expect(legalRef("Income Tax Law Art. 68", "ar")).toBe("المادة 68 من نظام ضريبة الدخل");
    expect(legalRef("Zakat Regulations Arts 21–28", "ar")).toBe("المواد 21–28 من اللائحة التنفيذية لجباية الزكاة");
  });

  it("🔴 anything not recognised in every part stays VERBATIM — never half-translated", () => {
    for (const s of [
      "OECD Model Art. 12",                                  // a source we do not name
      "Income Tax IR Art. 63(1) (Circular 7/1445H)",         // an amending instrument we do not know
      "Income Tax IR Art. 63(n)",                            // a sub-paragraph letter beyond the table
      "Zakat Regulations Art. 63 — see the guide",           // trailing words
    ]) expect(legalRef(s, "ar")).toBe(s);
    expect(legalRef(null, "ar")).toBe("—");
  });
});

describe("articleRef — the engines' article column", () => {
  it("Arabic letters for sub-paragraphs (abjad order), Arabic commas, the two words translated", () => {
    expect(articleRef("17(d),(h),(i)", "ar")).toBe("17(د)، (ح)، (ط)");
    expect(articleRef("2(a), 6(a)", "ar")).toBe("2(أ)، 6(أ)");
    expect(articleRef("17(g)", "ar")).toBe("17(ز)"); // the page's own STEP_LABEL writes 17(ز) — one numbering
    expect(articleRef("23(2), 25, 29", "ar")).toBe("23(2)، 25، 29");
    expect(articleRef("28 (not applied)", "ar")).toBe("28 (لم يُطبَّق)");
    expect(articleRef("declared", "ar")).toBe("مُقرّ");
    expect(articleRef("ledger", "ar")).toBe("الدفاتر");
    expect(articleRef("—", "ar")).toBe("—");
  });
  it("English unchanged; an unknown word stays verbatim in Arabic", () => {
    expect(articleRef("17(d),(h),(i)", "en")).toBe("17(d),(h),(i)");
    expect(articleRef("see note", "ar")).toBe("see note");
  });
});

describe("poolLimitLabel — keyed by the article CODE, the server's sentence otherwise", () => {
  it("Arabic for the five frame limits; English, or an unknown code, keeps the server's words", () => {
    expect(poolLimitLabel("17(a)", "Land is not depreciable…", "ar")).toMatch(/^الأرض لا تُهلك/);
    expect(poolLimitLabel("17(a)", "Land is not depreciable…", "en")).toBe("Land is not depreciable…");
    expect(poolLimitLabel("17(z)", "Something new.", "ar")).toBe("Something new.");
  });
});
