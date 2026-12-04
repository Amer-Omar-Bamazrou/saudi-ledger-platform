/**
 * 🔴 19C small fixes (owner, 2026-12-04, items 2e and 2f) — the approved words, pinned where they are written, and the
 * old ones swept from the whole web and API source:
 *  e1. the Zakat regulations are named by their official title, «اللائحة التنفيذية لجباية الزكاة», in the F5 form the
 *      owner set («المادة … من اللائحة التنفيذية لجباية الزكاة») — never the short «لائحة الزكاة».
 *  e2. «استرداد» never names the bad-debt RELIEF (VAT IR Art. 40(7) reduces the output tax): the approved words are
 *      «تخفيض ضريبة المخرجات عن دين معدوم». «استرداد» stays where it names the consideration recovered AFTER relief
 *      (Art. 40(9): the recovery tax invoice), which this sweep leaves alone.
 *  f.  the Company Settings hint says that shares owned directly or indirectly count (Income Tax Law Art. 2(a)).
 * The sweep cannot pass vacuously: every replaced text must be caught by one of its patterns.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = join(__dirname, "../../../..");

/** [file, the text before, the text after] — the record of every change (the PR's evidence file lists the same). */
const SITES: [string, string, string][] = [
  // e1. the Zakat regulations' official title
  ["apps/web/src/pages/CompanySettings.tsx", "(نظام ضريبة الدخل المادة 2؛ لائحة الزكاة المادة 6(1))", "(نظام ضريبة الدخل المادة 2؛ المادة 6(1) من اللائحة التنفيذية لجباية الزكاة)"],
  ["apps/web/src/pages/FixedAssetReport.tsx", "(لائحة الزكاة المواد 48(1)(ب) و49 و63(2))", "(المواد 48(1)(ب) و49 و63(2) من اللائحة التنفيذية لجباية الزكاة)"],
  ["apps/web/src/pages/TaxComputationDetail.tsx", "\"مثلًا: لائحة الزكاة المادة 62\"", "\"مثلًا: المادة 62 من اللائحة التنفيذية لجباية الزكاة\""],
  // e2. the bad-debt relief is a reduction, not a recovery
  ["apps/web/src/components/invoices/BadDebtDialogs.tsx", "\"الضريبة المستردة (الخانة 7)\"", "\"مبلغ تخفيض ضريبة المخرجات عن دين معدوم (الخانة 7)\""],
  ["apps/web/src/components/invoices/BadDebtDialogs.tsx", "المبلغ المستلم بعد استرداد الضريبة يُفصح عنه", "المبلغ المستلم بعد تخفيض ضريبة المخرجات عن دين معدوم يُفصح عنه"],
  ["apps/api/src/services/badDebt.service.ts", "لا يُسترد إلا ما صُرّح به من ضريبة", "لا يُطلب تخفيض ضريبة المخرجات عن دين معدوم إلا لضريبة صُرّح بها"],
  ["apps/api/src/services/badDebt.service.ts", "ثم اطلب الاسترداد.", "ثم اطلب التخفيض."],
  ["apps/api/src/services/badDebt.service.ts", "لا يجوز استرداد ضريبة الديون المعدومة", "لا يجوز تخفيض ضريبة المخرجات عن دين معدوم"],
  // f. indirect holdings count
  ["apps/web/src/pages/CompanySettings.tsx", "Zakat Regulations Art. 6(1)). 100% Saudi", "Zakat Regulations Art. 6(1)). Shares owned directly or indirectly count (Income Tax Law Art. 2(a)). 100% Saudi"],
  ["apps/web/src/pages/CompanySettings.tsx", "لجباية الزكاة). والمملوكة بالكامل", "لجباية الزكاة). وتُحتسب الحصص المملوكة بشكل مباشر أو غير مباشر (نظام ضريبة الدخل، المادة 2(أ)). والمملوكة بالكامل"],
];

/** The old forms, wherever they might be written again. */
const FORBIDDEN: RegExp[] = [
  /(?<!ال)لائحة الزكاة/,
  /الضريبة المستردة \(الخانة 7\)/, /بعد استرداد الضريبة/, /لا يُسترد إلا ما صُرّح/, /ثم اطلب الاسترداد/, /استرداد ضريبة الديون المعدومة/,
  /Art\. 6\(1\)\)\. 100% Saudi/, /لجباية الزكاة\)\. والمملوكة بالكامل/,
];

function sources(dir: string, out: string[] = []): string[] {
  for (const n of readdirSync(dir)) {
    const p = join(dir, n);
    if (statSync(p).isDirectory()) { if (n !== "generated" && n !== "tests" && n !== "node_modules") sources(p, out); }
    else if (/\.(ts|tsx)$/.test(n) && !/\.test\./.test(n)) out.push(p);
  }
  return out;
}
/** A comment may name an old word to explain why it is gone; only code and copy are swept. */
const codeLines = (text: string) => text.split(/\r?\n/).filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l));

describe("19C small fixes (owner, 2026-12-04, items 2e and 2f) — the approved words", () => {
  it("🔴 every change, at its site: the new words are there and the old ones are gone", () => {
    for (const [file, before, after] of SITES) {
      const text = readFileSync(join(ROOT, file), "utf8");
      expect([file, after, text.includes(after)]).toEqual([file, after, true]);
      expect([file, before, text.includes(before)]).toEqual([file, before, false]);
    }
  });

  it("🔴 the sweep: no web or API source writes an old form again — and it can see every text it replaced", () => {
    // the planted half: each replaced text is caught by a pattern, so an empty result is not an unread instrument
    for (const [, before] of SITES) expect([before, FORBIDDEN.some((re) => re.test(before))]).toEqual([before, true]);
    const files = [...sources(join(ROOT, "apps/web/src")), ...sources(join(ROOT, "apps/api/src"))];
    expect(files.length).toBeGreaterThan(500);
    const hits: string[] = [];
    for (const f of files) {
      codeLines(readFileSync(f, "utf8")).forEach((line) => {
        for (const re of FORBIDDEN) if (re.test(line)) hits.push(`${f.slice(ROOT.length + 1)}: ${re}`);
      });
    }
    expect(hits).toEqual([]);
  });

  it("the recovery AFTER relief (Art. 40(9)) keeps «استرداد» — the sweep did not take the other meaning with it", () => {
    const dialogs = readFileSync(join(ROOT, "apps/web/src/components/invoices/BadDebtDialogs.tsx"), "utf8");
    for (const kept of ["مسودة فاتورة الاسترداد", "الإفصاح عن استرداد — فاتورة ضريبية (المادة 40(9))"]) {
      expect([kept, dialogs.includes(kept)]).toEqual([kept, true]);
    }
  });
});
