/**
 * 🔴 19C B1 — a list's query, parsed with its GENERATED schema (`@workspace/api-zod`), so every bound the spec declares
 * (an enum, a pattern, a page of 1–200) is the bound the server enforces. A declared constraint nobody parses is
 * decorative (CLAUDE.md §3).
 *
 * Two bounds the spec cannot make orval enforce are checked here, once for every list:
 * - an integer parameter is a WHOLE number: orval's `coerce.number()` carries `min`/`max` but no `int()`, so `limit=1.5`
 *   would reach SQL as `LIMIT 1.5` (a 500);
 * - a date parameter is a REAL day: the pattern admits `2026-02-30`, which names no day; `isCalendarDate` is the one
 *   definition.
 *
 * - a boolean parameter is `true` or `false` as WRITTEN: orval's `coerce.boolean()` reads any non-empty string,
 *   "false" included, as true. The raw text is checked and read here instead.
 *
 * Anything else — an unknown enum value, a repeated parameter, a bad date — is a 400 in both languages, never a silent
 * "no filter".
 */
import { isCalendarDate } from "@workspace/shared";
import { BadRequestError } from "./errors";

/** A generated query schema, by the one method used (the api package does not depend on zod itself). */
type QuerySchema<T> = {
  safeParse(input: unknown): { success: true; data: T } | { success: false; error: { issues: { path: PropertyKey[]; message: string }[] } };
};

export function parseListQuery<T extends object>(
  schema: QuerySchema<T>,
  query: unknown,
  opts: { list: string; listAr: string; integers?: readonly (keyof T & string)[]; dates?: readonly (keyof T & string)[]; booleans?: readonly (keyof T & string)[] },
): T {
  const raw = (query ?? {}) as Record<string, unknown>;
  const notABoolean = (opts.booleans ?? []).find((k) => raw[k] !== undefined && raw[k] !== "true" && raw[k] !== "false");
  const parsed = schema.safeParse(query);
  let why: string | null = null;
  if (notABoolean) {
    why = `${notABoolean} must be true or false`;
  } else if (!parsed.success) {
    why = parsed.error.issues.map((i) => `${i.path.map(String).join(".") || "query"}: ${i.message}`).join("; ");
  } else {
    const q = parsed.data;
    const notWhole = (opts.integers ?? []).find((k) => q[k] !== undefined && !Number.isInteger(q[k]));
    const notADay = (opts.dates ?? []).find((k) => q[k] !== undefined && !isCalendarDate(q[k]));
    if (notWhole) why = `${notWhole} must be a whole number`;
    else if (notADay) why = `${notADay}: ${String(q[notADay])} is not a real day (YYYY-MM-DD)`;
  }
  if (why !== null || !parsed.success) {
    throw new BadRequestError(
      `The ${opts.list} query is not valid (${why}).`,
      `معايير ${opts.listAr} غير صالحة: يجب أن تكون القيم من القيم المعروفة، والتاريخ يومًا حقيقيًا بصيغة YYYY-MM-DD، وأرقام الصفحة أعدادًا صحيحة ضمن حدودها.`,
    );
  }
  // the booleans as written, never as the generated coercion read them
  const data = { ...parsed.data } as Record<string, unknown>;
  for (const k of opts.booleans ?? []) if (raw[k] !== undefined) data[k] = raw[k] === "true";
  return data as T;
}
