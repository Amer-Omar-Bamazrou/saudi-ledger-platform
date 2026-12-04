/**
 * 🔴 THE FAILED-READ NOTICE (FAILED-READ-NOTICE-PLAN.md, approved 2026-12-03 with additions a–d; titles: review table
 * group G, G1 as corrected) — what it says for each failed read, and which it leaves to the page.
 *
 * A page whose read fails used to draw what it draws for no data (walk defect 1; 193 unhandled reads in 95 files). The
 * notice is derived from the query cache: every MOUNTED read in an error state, titled by its status, with the server's
 * own sentence beneath — except a 404, which reads as the fixed "not found" text only (foreign ≡ missing: nothing from
 * the response, so the two cannot differ). A read that already had data says the data may be out of date. Excluded:
 * 401 (the sign-in redirect), 429 (announced with its wait), the verification gate, and a read whose page names the
 * element showing its own refusal (`meta.refusalShownBy`).
 */
import { describe, expect, it } from "vitest";
import { FAILED_READ_TITLES, failedReadKind, failedReadLines, type FailedReadQuery } from "./failedRead";

const err = (status: number | undefined, body: unknown = { error: "Your role cannot read this.", errorAr: "دورك لا يسمح بقراءة هذا." }) =>
  Object.assign(new Error("HTTP"), status === undefined ? {} : { status, body });
const q = (over: Partial<FailedReadQuery>): FailedReadQuery => ({ key: "k", status: "error", error: err(403), hasData: false, observed: true, ...over });

describe("the failed-read notice — its titles (owner, 2026-12-03, review table group G)", () => {
  it("🔴 the four titles, as approved: G1 as corrected, G2–G4 as written, English beside each", () => {
    expect(FAILED_READ_TITLES).toEqual({
      refused: ["Refused: your role cannot view this information.", "مرفوض: دورك لا يتيح الاطلاع على هذه البيانات."],
      failed: ["This information could not be loaded.", "تعذّر تحميل هذه البيانات."],
      not_found: ["Not found. Check the link, or open the record from its list.", "غير موجود. تحقّق من الرابط أو افتح السجل من قائمته."],
      stale: ["Could not refresh: what is shown may be out of date.", "تعذّر التحديث: قد لا تكون البيانات المعروضة محدَّثة."],
    });
  });
});

describe("failedReadKind — which failed read the notice speaks for, and how", () => {
  it("🔴 titled by status: 403 a refusal, 404 not found, anything else (a 5xx, no connection) could not be loaded", () => {
    expect(failedReadKind(q({ error: err(403) }))).toBe("refused");
    expect(failedReadKind(q({ error: err(404) }))).toBe("not_found");
    expect(failedReadKind(q({ error: err(500) }))).toBe("failed");
    expect(failedReadKind(q({ error: err(409) }))).toBe("failed");
    expect(failedReadKind(q({ error: new TypeError("Failed to fetch") }))).toBe("failed");
    // the generated client carries the body on `data`, not `body`
    expect(failedReadKind(q({ error: Object.assign(new Error("HTTP"), { status: 403, data: { error: "x" } }) }))).toBe("refused");
  });

  it("🔴 addition b: a read that already shows data says the data may be out of date — whatever the status", () => {
    for (const s of [403, 404, 500]) expect([s, failedReadKind(q({ error: err(s), hasData: true }))]).toEqual([s, "stale"]);
  });

  it("🔴 left out: 401 (the sign-in redirect), 429 (announced with its wait), the verification gate, an opt-out, an unmounted or healthy read", () => {
    expect(failedReadKind(q({ error: err(401) }))).toBeNull();
    expect(failedReadKind(q({ error: err(429, { error: "Too many requests.", retryAfterSeconds: 30 }) }))).toBeNull();
    expect(failedReadKind(q({ error: Object.assign(new Error("HTTP"), { status: 403, code: "org_not_verified", body: { code: "org_not_verified" } }) }))).toBeNull();
    expect(failedReadKind(q({ error: Object.assign(new Error("HTTP"), { status: 403, data: { code: "org_not_verified" } }) }))).toBeNull();
    expect(failedReadKind(q({ refusalShownBy: "audit-trail-refusal" }))).toBeNull();
    expect(failedReadKind(q({ observed: false }))).toBeNull();
    expect(failedReadKind(q({ status: "success", error: null }))).toBeNull();
    expect(failedReadKind(q({ status: "pending", error: null }))).toBeNull();
  });
});

describe("failedReadLines — what the banner prints", () => {
  const words = (e: unknown) => ((e as { body?: { error?: string } }).body?.error ?? "no body");

  it("🔴 addition a: a 404 prints the fixed title only — nothing from the response, so a foreign record and a missing one cannot differ", () => {
    const foreign = failedReadLines([q({ key: "a", error: err(404, { error: "Vendor not found (foreign)" }) })], words);
    const missing = failedReadLines([q({ key: "b", error: err(404, { error: "Vendor 999 does not exist" }) })], words);
    expect(foreign).toEqual([{ key: "not_found\n", kind: "not_found", words: null }]);
    expect(missing).toEqual(foreign);
    // and when the data stays (a refresh that met a 404), no server words either
    expect(failedReadLines([q({ error: err(404, { error: "x" }), hasData: true })], words)).toEqual([{ key: "stale\n", kind: "stale", words: null }]);
  });

  it("🔴 a refusal, a failure and a stale read carry the server's own sentence; identical lines are shown once, different ones each", () => {
    const lines = failedReadLines([
      q({ key: "1", error: err(403, { error: "Your role cannot." }) }),
      q({ key: "2", error: err(403, { error: "Your role cannot." }) }),
      q({ key: "3", error: err(500, { error: "Something failed." }) }),
      q({ key: "4", error: err(500, { error: "Something failed." }), hasData: true }),
      q({ key: "5", error: err(404) }),
      q({ key: "6", error: err(404) }),
    ], words);
    expect(lines.map((l) => [l.kind, l.words])).toEqual([
      ["refused", "Your role cannot."],
      ["failed", "Something failed."],
      ["stale", "Something failed."],
      ["not_found", null],
    ]);
  });

  it("nothing failed, nothing printed", () => {
    expect(failedReadLines([q({ status: "success", error: null })], words)).toEqual([]);
  });
});
