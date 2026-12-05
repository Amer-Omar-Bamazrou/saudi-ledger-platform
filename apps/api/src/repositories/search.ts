/**
 * 🔴 THE SEARCH SEAM (19C D-A, owner-approved product decision, 2026-12-05) — every free-text list search in the API goes
 * through `searchMatches`, and nothing else in `src/repositories` writes `ILIKE` (`tests/search-seam.test.ts`).
 *
 * The rule itself is `@workspace/shared` `search.ts`: the fold table, `normaliseSearchText` and `searchPattern`. The SQL
 * twin here is `translate(<column>, SEARCH_FOLD_FROM, SEARCH_FOLD_TO)`, built from the SAME two strings, so it cannot
 * drift by construction; a test pins it equal to the TypeScript fold over Postgres anyway.
 *
 * Only the comparison is folded: the column is folded inside the predicate, never written back, and the user's term is
 * folded before it becomes the pattern. Rows come back with their stored spelling.
 *
 * An inline expression, deliberately: no `CREATE FUNCTION` and no index (either is a migration, asked for first).
 */
import { sql, type AnyColumn, type SQL } from "drizzle-orm";
import { SEARCH_FOLD_FROM, SEARCH_FOLD_TO, searchPattern } from "@workspace/shared";

/** The SQL twin of `normaliseSearchText`. */
export function foldedSql(expr: SQL | AnyColumn): SQL {
  return sql`translate(${expr}, ${SEARCH_FOLD_FROM}::text, ${SEARCH_FOLD_TO}::text)`;
}

/**
 * The one search predicate: true when ANY of the columns, folded, contains the folded term (Latin case ignored by
 * ILIKE; `\` `%` `_` in the term literal). `undefined` when the term is blank after folding — the caller adds no filter.
 */
export function searchMatches(q: string | null | undefined, ...columns: (SQL | AnyColumn)[]): SQL | undefined {
  const pattern = searchPattern(q);
  if (!pattern) return undefined;
  return sql`(${sql.join(columns.map((c) => sql`${foldedSql(c)} ILIKE ${pattern}`), sql` OR `)})`;
}
