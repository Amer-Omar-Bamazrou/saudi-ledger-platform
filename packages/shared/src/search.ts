/**
 * 🔴 THE SEARCH RULE (19C D-A, owner-approved product decision, 2026-12-05) — ONE definition, read by every list search
 * on the server (the SQL twin is built from the same two strings) and by any search the web runs itself.
 *
 * - Fold: أ / إ / آ → ا;  ة → ه;  ى → ي;  the Arabic-Indic digits ٠–٩ → 0–9.
 * - Remove: the diacritics U+064B–U+0652 (fathatan … sukun) and the tatweel U+0640.
 * - Escape `\`, `%` and `_` in the user's text: they are literal, never wildcards.
 * - Trim. A term that is blank after folding filters nothing.
 * - Latin case folding is ILIKE's.
 *
 * Only the COMPARISON and the user's term are folded. A stored name, an original invoice number or a document is never
 * modified; results carry the original spelling. Accepted trade-off: «علي» also finds «على».
 *
 * No Saudi regulation prescribes this rule; it is the owner's product decision.
 */
import { ARABIC_INDIC_DIGITS } from "./digits";

/**
 * The fold table, as Postgres `translate(text, from, to)` reads it: the i-th character of FROM becomes the i-th
 * character of TO, and every character of FROM past the end of TO is DELETED. So FROM = the folded characters, then the
 * removed ones; TO = their replacements only.
 */
export const SEARCH_FOLD_FROM =
  "أإآ" + // أ إ آ
  "ة" + // ة
  "ى" + // ى
  ARABIC_INDIC_DIGITS + // ٠–٩
  "ًٌٍَُِّْ" + // the diacritics, fathatan … sukun
  "ـ"; // the tatweel

export const SEARCH_FOLD_TO =
  "ااا" + // ا ا ا
  "ه" + // ه
  "ي" + // ي
  "0123456789";

const FOLD = new Map<string, string>();
for (let i = 0; i < SEARCH_FOLD_FROM.length; i++) FOLD.set(SEARCH_FOLD_FROM[i]!, SEARCH_FOLD_TO[i] ?? "");

/** The fold alone, character by character — exactly what `translate(s, SEARCH_FOLD_FROM, SEARCH_FOLD_TO)` returns. */
export function normaliseSearchText(s: string): string {
  let out = "";
  for (const ch of s) out += FOLD.has(ch) ? FOLD.get(ch)! : ch;
  return out;
}

/**
 * The user's term as an ILIKE pattern against a FOLDED column: folded, trimmed, `\` `%` `_` escaped (ILIKE's default
 * escape is the backslash), wrapped in `%…%`. Null when the term is blank after folding, so the caller adds no filter.
 */
export function searchPattern(q: string | null | undefined): string | null {
  const folded = normaliseSearchText(q ?? "").trim();
  return folded ? `%${folded.replace(/[\\%_]/g, (c) => `\\${c}`)}%` : null;
}
