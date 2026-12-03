/**
 * 🔴 19B 19.17 — A REPORT ROUTE'S REFUSAL CARRIES ITS ARABIC (owner, 2026-11-29: "fix … refusals with no Arabic
 * written"). The report routes' own "not found" and bad-parameter refusals were English only; an Arabic reader of the
 * builder, a delivered copy or the schedules saw the platform's generic Arabic sentence followed by the English one
 * ("التفاصيل (بالإنجليزية): …", middleware/errorBodies.ts). Each now carries its OWN `errorAr`; the English is unchanged.
 * The frame: the refusals the 19A and 19B screens can receive — the report routes (saved reports, schedules, delivered
 * copies, the data and fixed-report exports) and 19A's two-step reset, sessions and security events. A source sweep of
 * those files holds it: a refusal raised there without Arabic fails by name. HTTP parts are DB-backed.
 */
process.env.PORT ??= "3251";
process.env.SESSION_SECRET ??= "s7-report-refusals-ar-0000000000001";
process.env.CORS_ALLOWED_ORIGINS ??= "http://localhost:5173";

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PERMISSION_MATRIX } from "@workspace/db";
import { primePermissionCache } from "../lib/rbac";
import { g04Harness } from "./helpers/g04Harness";

const url = process.env.DATABASE_URL;
const describeDb = !!url && !url.includes("placeholder") ? describe : describe.skip;
const PW = "s7-report-refusals-ar-password-26";
const h = g04Harness("s7rar");
const ARABIC = /[؀-ۿ]/;
const WINDOW = "date_from=2026-10-01&date_to=2026-10-31";

describeDb("19B 19.17 — a report route's refusal carries its Arabic", () => {
  beforeAll(async () => {
    await h.cleanup();
    await h.start();
    primePermissionCache(PERMISSION_MATRIX);
    const orgId = await h.mkOrg("org");
    await h.mkCompany(orgId, "S7 Refusals Co", "319898989899031");
    await h.mkUser("accountant", PW, orgId, "accountant");
    expect(await h.login("accountant", h.email("accountant"), PW)).toBe(200);
  }, 180_000);
  afterAll(async () => { primePermissionCache(PERMISSION_MATRIX); await h.stop(); await h.cleanup(); });

  const cases: [string, string, string, unknown, number, string][] = [
    ["a saved report that is not there", "GET", "/report-definitions/999999", undefined, 404, "Report not found"],
    ["a saved report changed that is not there", "PUT", "/report-definitions/999999", { name: "x", dataset: "journal_lines", columns: ["date"], period: { kind: "this_month" }, filters: {}, sort: null }, 404, "Report not found"],
    ["a schedule of a saved report that is not there", "POST", "/report-schedules", { definitionId: 999999, cadence: "daily" }, 404, "Report not found"],
    ["a schedule ended that is not there", "DELETE", "/report-schedules/999999", undefined, 404, "Schedule not found"],
    ["a delivered copy that is not there", "GET", "/report-deliveries/999999", undefined, 404, "Delivery not found"],
    ["a report data file in an unknown language", "GET", `/reports/datasets/journal_lines/export?${WINDOW}&lang=fr`, undefined, 400, "lang must be 'en' or 'ar'."],
    ["a fixed report file in an unknown format", "GET", `/reports/export/trial-balance?${WINDOW}&format=docx`, undefined, 400, "format must be 'csv' or 'pdf'."],
    ["a fixed report file in an unknown language", "GET", `/reports/export/trial-balance?${WINDOW}&lang=fr`, undefined, 400, "lang must be 'en' or 'ar'."],
  ];
  // 🔴 owner, 2026-12-03 (ARABIC-WORDING-FOR-REVIEW.txt group C): the approved words, exactly — C1, C2 and C5 changed,
  // C4 and C12 approved as written
  const APPROVED_AR: Record<string, string> = {
    "Report not found": "لم يُعثر على هذا التقرير المحفوظ. ربما أُزيل أو أنه غير مشترك مع دورك.",
    "Schedule not found": "لم يُعثر على هذه الجدولة. ربما أُوقفت أو أنها ليست لك.",
    "Delivery not found": "لم يُعثر على هذه النسخة من التقرير.",
    "lang must be 'en' or 'ar'.": "يجب أن تكون لغة الملف العربية (ar) أو الإنجليزية (en).",
    "format must be 'csv' or 'pdf'.": "يجب أن تكون صيغة الملف CSV أو PDF.",
  };
  for (const [what, method, path, body, status, english] of cases) {
    it(`🔴 ${what}: ${status}, its English unchanged and an Arabic sentence of its own beside it — the owner's words`, async () => {
      const r = await h.api("accountant", method, path, body);
      expect([r.status, r.body?.error]).toEqual([status, english]);
      expect(r.body?.errorAr, r.text).toMatch(ARABIC);
      expect(r.body?.errorAr, r.text).toBe(APPROVED_AR[english]);
      // its OWN Arabic: not the generic sentence with the English appended
      expect(r.body?.errorAr, r.text).not.toContain("بالإنجليزية");
      expect(r.body?.errorAr, r.text).not.toContain(english);
    });
  }
});

describe("19B 19.17 — the frame: no refusal without its own Arabic in the code behind the 19A and 19B screens", () => {
  const FILES = [
    "services/reporting/reportDefinitions.service.ts", "services/reporting/reportSchedules.service.ts", "services/reporting/reportDeliveries.service.ts",
    "services/reporting/reportDatasets.service.ts", "services/reporting/reportExport.service.ts", "controllers/reports.controller.ts",
    "routes/reportDefinitions.ts", "routes/reportSchedules.ts",
    "services/mfa.service.ts", "services/sessions.service.ts", "services/securityAudit.service.ts", "services/securitySettings.service.ts",
  ];
  it("🔴 every NotFoundError, BadRequestError and ForbiddenError raised there carries an Arabic sentence of its own", () => {
    const missing: string[] = [];
    let seen = 0;
    for (const rel of FILES) {
      const lines = readFileSync(join(__dirname, "..", rel), "utf8").split(/\r?\n/);
      lines.forEach((l, i) => {
        if (!/new (NotFound|BadRequest|Forbidden)Error\(/.test(l)) return;
        seen += 1;
        // the call itself, to the line that closes it (a sentence may wrap) — never a neighbour's Arabic
        let end = i;
        while (end < i + 4 && !/\);\s*(\/\/.*)?$|\)\s*;?\s*$/.test(lines[end]!.replace(/^.*new (NotFound|BadRequest|Forbidden)Error\(/, ""))) end += 1;
        const call = lines.slice(i, end + 1).join(" ").replace(/^.*?new (NotFound|BadRequest|Forbidden)Error\(/, "");
        // Arabic in the call, or a named constant (`…_AR`) that this file defines with Arabic
        const named = /\b([A-Z][A-Z0-9_]*_AR)\b/.exec(call)?.[1];
        const definedArabic = named != null && lines.some((x) => new RegExp(`const ${named} = .*[\\u0600-\\u06FF]`).test(x));
        if (!ARABIC.test(call) && !definedArabic) missing.push(`${rel}:${i + 1}`);
      });
    }
    expect(seen).toBeGreaterThan(15);
    expect(missing).toEqual([]);
  });

  it("🔴 owner, 2026-12-03 (review table group C): each approved refusal is in the code verbatim, and the four it replaced are gone", () => {
    const src = FILES.map((rel) => readFileSync(join(__dirname, "..", rel), "utf8")).join("\n");
    const approved: [string, string][] = [
      ["C1", "\"يجب أن تكون لغة الملف العربية (ar) أو الإنجليزية (en).\""],
      ["C2", "\"يجب أن تكون صيغة الملف CSV أو PDF.\""],
      ["C3", "\"أدخل البريد الإلكتروني للمستخدم.\""],
      ["C4", "\"لم يُعثر على هذا التقرير المحفوظ. ربما أُزيل أو أنه غير مشترك مع دورك.\""],
      ["C5", "\"لم يُعثر على هذه النسخة من التقرير.\""],
      ["C6", "`يجب أن يكون ${name} عدداً صحيحاً موجباً.`"],
      ["C7", "\"اختر الموازنة المراد تصديرها (budget_id).\""],
      ["C8", "\"اختر شهر الإقرار (YYYY-MM) لتصدير إقرار ضريبة الاستقطاع.\""],
      ["C9", "\"اختر الاحتساب الضريبي المراد تصديره (computation_id).\""],
      ["C10", "\"لا يوجد إصدار من هذا الاحتساب لتصديره.\""],
      ["C11", "`لا يمكن تصدير «${report}». التقارير القابلة للتصدير: "],
      ["C12", "\"لم يُعثر على هذه الجدولة. ربما أُوقفت أو أنها ليست لك.\""],
      ["C13", "\"يجب أن تكون مسؤولاً في هذه المنشأة لعرض أحداثها الأمنية.\""],
    ];
    for (const [line, words] of approved) expect([line, src.includes(words)]).toEqual([line, true]);
    for (const old of ["يجب أن تكون لغة الملف en أو ar.", "يجب أن تكون صيغة الملف csv أو pdf.", "\"لم يُعثر على هذه النسخة.\"", "لا توجد نسخة من هذا الاحتساب لتصديرها."]) {
      expect([old, src.includes(old)]).toEqual([old, false]);
    }
  });
});
