/**
 * 🔴 AN OPENING ENTRY, AS SQL — the one shared set (`JOURNAL_OPENING_SOURCES`, packages/db) turned into a predicate,
 * so no reader spells the set out again (19B report datasets, owner 2026-11-30). True for the migration's opening
 * journal, its whole-batch reversal and an item-level correction of a migrated amount; false — never NULL — for every
 * ordinary entry, whose `source` is NULL.
 */
import { JOURNAL_OPENING_SOURCES, journalEntriesTable } from "@workspace/db";
import { sql, type SQL } from "drizzle-orm";
import type { AnyColumn } from "drizzle-orm";

/** `<source column> IN (the set)`, never NULL. `column` is a Drizzle column, or `sql.raw("e.source")` for an aliased raw query. */
export const openingSourceSql = (column: AnyColumn | SQL): SQL<boolean> =>
  sql<boolean>`coalesce(${column} in (${sql.join(JOURNAL_OPENING_SOURCES.map((s) => sql`${s}`), sql`, `)}), false)`;

/** The predicate over `journal_entries.source`. */
export const isOpeningEntrySql = (): SQL<boolean> => openingSourceSql(journalEntriesTable.source);
