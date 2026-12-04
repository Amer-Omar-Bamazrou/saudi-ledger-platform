/**
 * 🔴 19B follow-up (owner, 2026-12-04; review table group H) — the approved words, pinned where they are written, and the
 * old ones swept from the whole web and API source:
 *  a. «إعفاء» never names the bad-debt relief — VAT IR Art. 40(7) REDUCES THE OUTPUT TAX after the debt is written off
 *     («يجوز له أن يخفض ضريبة مخرجاته»); «إعفاء الديون» reads as forgiving the debt. Long form «تخفيض ضريبة المخرجات عن
 *     الديون المعدومة», short form «تخفيض ضريبة دين معدوم».
 *  b. «وعاء» never names the Art. 17 pool — the Income Tax Law's groups are «مجموعات», and «الوعاء الضريبي» is its word for
 *     the tax BASE (Art. 6). The pool is «مجموعات الأصول», as the page's title.
 *  c. a certificate's days left is a label and its count, in the reader's language.
 *  d. the operator panel's certificate status is F4's approved words (`certificateStatusLabel`).
 *  e. the pool page's intro names the Zakat regulations by their official title.
 * The sweep cannot pass vacuously: every replaced text must be caught by one of its patterns.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = join(__dirname, "../../../..");

/** [file, the text before, the text after] — the record of every change (the PR's evidence file lists the same). */
const SITES: [string, string, string][] = [
  // a. bad-debt relief
  ["apps/api/src/services/payments.service.ts", "استُرد بعد إعفاء الديون المعدومة؛", "استُرد بعد تخفيض ضريبة المخرجات عن الديون المعدومة؛"],
  ["apps/web/src/components/invoices/BadDebtDialogs.tsx", "شُطب الدين — وطُلب إعفاء الضريبة", "شُطب الدين — وطُلب تخفيض ضريبة دين معدوم"],
  ["apps/web/src/components/invoices/BadDebtDialogs.tsx", "شطب وطلب الإعفاء", "شطب وطلب تخفيض ضريبة دين معدوم"],
  ["apps/web/src/components/invoices/BadDebtDialogs.tsx", "تاريخ طلب الإعفاء", "تاريخ طلب تخفيض ضريبة دين معدوم"],
  ["apps/web/src/lib/migrationImport.ts", "نعم — تمت المطالبة بالإعفاء", "نعم — تمت المطالبة بتخفيض ضريبة دين معدوم"],
  ["apps/web/src/lib/migrationImport.ts", "\"تاريخ المطالبة بالإعفاء\"", "\"تاريخ المطالبة بتخفيض ضريبة دين معدوم\""],
  ["apps/web/src/lib/migrationImport.ts", "فقط مع المطالبة بالإعفاء = نعم.", "فقط مع المطالبة بتخفيض ضريبة دين معدوم = نعم."],
  ["apps/web/src/lib/migrationImport.ts", "مبلغ ضريبة الإعفاء", "مبلغ تخفيض ضريبة دين معدوم"],
  ["apps/web/src/lib/migrationImport.ts", "ضريبة المخرجات التي أعفاها النظام السابق", "ضريبة المخرجات التي خفّضها النظام السابق"],
  // b. the Art. 17 pool
  ["apps/web/src/nav/tree.ts", "\"وعاء ضريبة الدخل\"", "\"مجموعات الأصول لضريبة الدخل\""],
  ["apps/web/src/pages/IncomeTaxPool.tsx", "الأصول بطريقة الوعاء لكل مجموعة", "الأصول ضمن مجموعات الأصول، لكل مجموعة"],
  ["apps/web/src/pages/IncomeTaxPool.tsx", "وليس هذا وعاءً فارغًا", "وليست هذه مجموعات أصول فارغة"],
  ["apps/web/src/pages/IncomeTaxPool.tsx", "المادة 18 إلى الوعاء", "المادة 18 إلى مجموعات الأصول"],
  ["apps/web/src/pages/IncomeTaxPool.tsx", "ويُضاف الفائض إلى الوعاء", "ويُضاف الفائض إلى مجموعات الأصول"],
  ["apps/web/src/pages/IncomeTaxPool.tsx", "تاريخ وعاء، فأقرّ بأصفار", "تاريخ في مجموعات الأصول، فأقرّ بأصفار"],
  ["apps/web/src/lib/taxLabels.ts", "تعذّر احتساب وعاء الإهلاك وفق المادة 17 لهذه السنة — عالجه في صفحة وعاء ضريبة الدخل.", "تعذّر احتساب استهلاك مجموعات الأصول وفق المادة 17 لهذه السنة — عالجه في صفحة مجموعات الأصول لضريبة الدخل."],
  ["apps/web/src/lib/taxLabels.ts", "لا أرقام لوعاء المادة 17", "لا أرقام لمجموعات الأصول وفق المادة 17"],
  ["apps/web/src/lib/taxLabels.ts", "فيدخل السحب الوعاء بصفر", "فيدخل السحب مجموعات الأصول بصفر"],
  ["apps/web/src/pages/IncomeTax.tsx", "\"وعاء الإهلاك وفق المادة 17\"", "\"استهلاك مجموعات الأصول وفق المادة 17\""],
  ["apps/web/src/pages/TaxComputationDetail.tsx", "\"وعاء ضريبة الدخل\"", "\"مجموعات الأصول لضريبة الدخل\""],
  ["apps/web/src/pages/TaxComputationDetail.tsx", "\"وعاء المادة 17\"", "\"مجموعات الأصول وفق المادة 17\""],
  ["apps/web/src/pages/CompanySettings.tsx", "ورقة عمل وعاء ضريبة الدخل", "ورقة عمل مجموعات الأصول لضريبة الدخل"],
  ["apps/web/src/pages/FixedAssetReport.tsx", "انظر وعاء المادة 17.", "انظر مجموعات الأصول وفق المادة 17."],
  ["apps/web/src/pages/IncomeTax.tsx", "يحل وعاء المادة 17 محل الإهلاك الدفتري؛", "يحل استهلاك مجموعات الأصول وفق المادة 17 محل الإهلاك الدفتري؛"],
  // c. days left
  ["apps/web/src/pages/ZatcaOnboarding.tsx", "`${days} days left`", "t(`Days left: ${days}`, `الأيام المتبقية: ${days}`)"],
  ["apps/web/src/pages/OperatorZatcaPanel.tsx", "t(`${c.daysRemaining} days left`, `${c.daysRemaining} يوماً`)", "t(`Days left: ${c.daysRemaining}`, `الأيام المتبقية: ${c.daysRemaining}`)"],
  // d. the operator panel's certificate status
  ["apps/web/src/pages/OperatorZatcaPanel.tsx", "{c.credentialStatus}", "certificateStatusLabel(c.credentialStatus, t)"],
  // e. the pool page's intro
  ["apps/web/src/pages/IncomeTaxPool.tsx", "(لائحة الزكاة المادتان 48(1)(ب) و63(2))", "(المادتان 48(1)(ب) و63(2) من اللائحة التنفيذية لجباية الزكاة)"],
];

/**
 * [file, the text before, the words group H approved] for a line a LATER owner instruction removed: 19C item 3
 * (2026-12-04) took out the pool page's own "could not be loaded" line, because the failed-read notice says it once
 * (`failedReadOneMessage.test.ts` holds the removal and the slot that replaced it). The old form must stay gone; the
 * approved words left with the line.
 */
const REMOVED_LATER: [string, string, string][] = [
  ["apps/web/src/pages/IncomeTaxPool.tsx", "تعذر تحميل الوعاء.", "تعذر تحميل مجموعات الأصول."],
];

/** The old forms, wherever they might be written again. */
const FORBIDDEN: RegExp[] = [
  /إعفاء الديون/, /بالإعفاء/, /إعفاء الضريبة/, /طلب الإعفاء/, /ضريبة الإعفاء/, /أعفاها/,
  /وعاء ضريبة الدخل/, /وعاء الإهلاك/, /وعاء المادة 17/, /لوعاء المادة/, /إلى الوعاء/, /تحميل الوعاء/, /وعاءً فارغ/, /الوعاء بصفر/, /بطريقة الوعاء/, /تاريخ وعاء/,
  /\} days left/, /\{c\.credentialStatus\}/, /لائحة الزكاة المادتان/,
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

describe("19B group H (owner, 2026-12-04) — the approved words", () => {
  it("🔴 every change, at its site: the new words are there and the old ones are gone", () => {
    for (const [file, before, after] of SITES) {
      const text = readFileSync(join(ROOT, file), "utf8");
      expect([file, after, text.includes(after)]).toEqual([file, after, true]);
      expect([file, before, text.includes(before)]).toEqual([file, before, false]);
    }
    for (const [file, before, approved] of REMOVED_LATER) {
      const text = readFileSync(join(ROOT, file), "utf8");
      expect([file, before, text.includes(before)]).toEqual([file, before, false]);
      expect([file, approved, text.includes(approved)]).toEqual([file, approved, false]);
      expect([file, "FailedReadSlot", text.includes("<FailedReadSlot />")]).toEqual([file, "FailedReadSlot", true]);
    }
  });

  it("🔴 the sweep: no web or API source writes an old form again — and it can see every text it replaced", () => {
    // the planted half: each replaced text is caught by a pattern, so an empty result is not an unread instrument
    for (const [, before] of [...SITES, ...REMOVED_LATER]) expect([before, FORBIDDEN.some((re) => re.test(before))]).toEqual([before, true]);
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
});
