/**
 * 🔴 THE FAILED-READ NOTICE — what it says for a read that failed (FAILED-READ-NOTICE-PLAN.md, approved by the owner
 * 2026-12-03 with additions a–d; titles: the review table's group G, G1 as corrected).
 *
 * A page whose READ fails used to draw what it draws for no data — an empty list, a zero, a blank (walk defect 1; the
 * 2026-12-02 sweep counted 193 reads in 95 files that never read their error). Fixing pages one at a time leaves the
 * rest, so failures are surfaced where saves already are: once, from the query cache (`FailedReadNotice`).
 *
 * - Titled by status: 403 a refusal for the reader's role; 404 "not found"; anything else could not be loaded.
 * - 🔴 Addition a — a 404 reads as the FIXED "not found" text only: nothing from the response, so a record of another
 *   organisation and a missing one cannot read differently (foreign ≡ missing; the banner is never an existence oracle).
 * - 🔴 Addition b — a read that already had data keeps it (React Query does) and says it may be out of date.
 * - Excluded: 401 (the sign-in redirect), 429 (announced with its wait), the verification gate (its own screen), and a
 *   read whose page names the element that shows its own refusal: `meta: { refusalShownBy: "<data-testid>" }`. There
 *   is no on/off flag, so a page cannot go silent by accident — the registry test holds every opt-out to a browser test.
 */

declare module "@tanstack/react-query" {
  interface Register {
    queryMeta: { refusalShownBy?: string };
  }
}

export type FailedReadKind = "refused" | "failed" | "not_found" | "stale";

/** The banner's titles, as the owner approved them (G1 corrected; G2–G4 as written). */
export const FAILED_READ_TITLES: Readonly<Record<FailedReadKind, readonly [en: string, ar: string]>> = {
  refused: ["Refused: your role cannot view this information.", "مرفوض: دورك لا يتيح الاطلاع على هذه البيانات."],
  failed: ["This information could not be loaded.", "تعذّر تحميل هذه البيانات."],
  not_found: ["Not found. Check the link, or open the record from its list.", "غير موجود. تحقّق من الرابط أو افتح السجل من قائمته."],
  stale: ["Could not refresh: what is shown may be out of date.", "تعذّر التحديث: قد لا تكون البيانات المعروضة محدَّثة."],
};

/** What the notice needs to know of one cached read (`FailedReadNotice` builds it from the query cache). */
export interface FailedReadQuery {
  key: string;
  status: "pending" | "error" | "success";
  error: unknown;
  /** The read already shows data (a refresh failed), as against a first read that failed. */
  hasData: boolean;
  /** Mounted: some component on the page is reading it now. */
  observed: boolean;
  refusalShownBy?: string;
}

export interface FailedReadLine {
  key: string;
  kind: FailedReadKind;
  /** The server's own sentence in the reader's language — null for a 404, whose line is the fixed title only. */
  words: string | null;
}

const statusOf = (error: unknown): number | undefined => {
  const s = (error as { status?: unknown } | null)?.status;
  return typeof s === "number" ? s : undefined;
};
const codeOf = (error: unknown): unknown => {
  const e = error as { code?: unknown; body?: { code?: unknown }; data?: { code?: unknown } } | null;
  return e?.code ?? e?.body?.code ?? e?.data?.code;
};

/** The kind of line a cached read puts on the notice, or null when the notice leaves it alone. */
export function failedReadKind(q: FailedReadQuery): FailedReadKind | null {
  if (q.status !== "error" || !q.observed || q.refusalShownBy) return null;
  const status = statusOf(q.error);
  if (status === 401 || status === 429) return null;
  if (codeOf(q.error) === "org_not_verified") return null;
  if (q.hasData) return "stale";
  if (status === 403) return "refused";
  if (status === 404) return "not_found";
  return "failed";
}

/**
 * The banner's lines, in the order the reads are cached; identical lines once. `words` reads the server's sentence in
 * the reader's language (`refusalWords`); it is never asked for a 404.
 */
export function failedReadLines(queries: readonly FailedReadQuery[], words: (error: unknown) => string): FailedReadLine[] {
  const out: FailedReadLine[] = [];
  const seen = new Set<string>();
  for (const q of queries) {
    const kind = failedReadKind(q);
    if (kind == null) continue;
    const line = statusOf(q.error) === 404 ? null : words(q.error);
    const key = `${kind}\n${line ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ key, kind, words: line });
  }
  return out;
}
