/** Transactions repository — tenant-scoped via RLS. */
import { db, transactionsTable, categoriesTable } from "@workspace/db";
import { and, desc, eq, inArray, isNotNull, not, or, sql } from "drizzle-orm";
import { searchMatches } from "./search";
import { OPEN_TRANSFER_LEG } from "./bankReconciliation.repository";

export interface TransactionFilter {
  categoryId?: number | null;
  isManuallyOverridden?: boolean | null;
  type?: string | null;
  search?: string | null;
  limit?: number | null;
  offset?: number | null;
}

function whereFor(f: TransactionFilter) {
  const conditions = [];
  if (f.categoryId != null) conditions.push(eq(transactionsTable.categoryId, f.categoryId));
  if (f.isManuallyOverridden != null)
    conditions.push(eq(transactionsTable.isManuallyOverridden, f.isManuallyOverridden));
  if (f.type != null) conditions.push(eq(transactionsTable.type, f.type));
  const match = searchMatches(f.search, transactionsTable.description);
  if (match) conditions.push(match);
  return conditions.length > 0 ? and(...conditions) : undefined;
}

/** No source in `bank_line_reconciliation` answers this line (Phase 12B — the one definition). */
// A hashed subplan over the view (evaluated once), not a probe per row: at volume the per-row form took seconds.
const NOT_RECONCILED = () => sql`${transactionsTable}."id" NOT IN (SELECT r.transaction_id FROM bank_line_reconciliation r WHERE r.transaction_id IS NOT NULL)`;

export const transactionsRepository = {
  list(f: TransactionFilter) {
    return db
      .select({ tx: transactionsTable, cat: categoriesTable })
      .from(transactionsTable)
      .leftJoin(categoriesTable, eq(transactionsTable.categoryId, categoriesTable.id))
      .where(whereFor(f))
      .orderBy(desc(transactionsTable.date), desc(transactionsTable.id))
      .limit(f.limit ?? 50)
      .offset(f.offset ?? 0);
  },

  count(f: TransactionFilter) {
    return db.select({ count: sql<number>`count(*)::int` }).from(transactionsTable).where(whereFor(f));
  },

  findWithCategory(id: number) {
    return db
      .select({ tx: transactionsTable, cat: categoriesTable })
      .from(transactionsTable)
      .leftJoin(categoriesTable, eq(transactionsTable.categoryId, categoriesTable.id))
      .where(eq(transactionsTable.id, id))
      .limit(1);
  },

  insert(values: typeof transactionsTable.$inferInsert) {
    return db.insert(transactionsTable).values(values).returning();
  },

  /**
   * Does an IDENTICAL row already exist? (M15 duplicate guard.)
   *
   * The key is (date, description, amount, type) — deliberately INCLUDING the
   * full description. Statement lines carry references ("TRANSFER TO ALMARAI -
   * INV 88231" vs "… INV 88240"), so two genuine same-amount-same-payee
   * payments differ in description and BOTH survive. What this catches is the
   * same statement uploaded twice, where every field is byte-identical — which
   * previously doubled every tax figure silently.
   *
   * Two genuinely identical rows (same day, same wording, same amount, no
   * reference) WILL be collapsed, and that is the accepted trade: the response
   * reports every skip, so the rarer case is visible and re-enterable by hand,
   * while the common failure (a re-upload) stops corrupting VAT and Zakat.
   */
  /**
   * Accept rows into the books.
   *
   * 🔴 THE BLIND-ACCEPT GUARD lives HERE, server-side, not in the UI. A single
   * "Accept all" that sweeps in rows nobody read manufactures a human's
   * recorded acceptance of things no human looked at — worse than no gate,
   * because it creates false assurance.
   *
   * So bulk mode (`ids` omitted) accepts ONLY rows that are safe to accept in
   * bulk: categorized, with confidence at or above the auto-assign threshold
   * (or manually categorized/overridden). Uncategorized and low-confidence rows
   * are NEVER swept in — accepting those requires naming them (`ids`), which is
   * what makes the acceptance deliberate. The UI separates them visually; this
   * makes the separation binding rather than cosmetic.
   */
  /**
   * 🔴 Phase 12B: a line the ledger already answers — wholly or in part, by a
   * receipt match, a reconciliation link, a Review settlement — is NEVER
   * accepted: acceptance posts the line's own entry, and that would move the
   * same money a second time (the defect the 12B audit found: a matched line
   * stayed pending and could be accepted).
   */
  async acceptPending(opts: { ids?: number[]; minConfidence: number; transferWindowDays: number }): Promise<{ accepted: number; acceptedIds: number[] }> {
    // 🔴 Phase 12C: nor is the open leg of a RECORDED transfer — it is
    // reconciled to the transfer; accepting it would post the cash twice.
    const notTransferLeg = not(OPEN_TRANSFER_LEG(sql`${transactionsTable}."id"`, opts.transferWindowDays));
    if (opts.ids && opts.ids.length > 0) {
      const r = await db
        .update(transactionsTable)
        .set({ reviewStatus: "accepted" })
        .where(and(eq(transactionsTable.reviewStatus, "pending_review"), inArray(transactionsTable.id, opts.ids), NOT_RECONCILED(), notTransferLeg))
        .returning({ id: transactionsTable.id });
      return { accepted: r.length, acceptedIds: r.map((x) => x.id) };
    }
    const r = await db
      .update(transactionsTable)
      .set({ reviewStatus: "accepted" })
      .where(
        and(
          eq(transactionsTable.reviewStatus, "pending_review"),
          NOT_RECONCILED(),
          notTransferLeg,
          // M16.2: a TRANSFER carries no category by design — the kind IS the
          // classification — so a confident transfer is bulk-safe alongside
          // categorized rows. Everything else still needs a category.
          or(isNotNull(transactionsTable.categoryId), eq(transactionsTable.kind, "transfer")),
          or(
            eq(transactionsTable.isManuallyOverridden, true),
            sql`${transactionsTable.confidenceScore}::numeric >= ${String(opts.minConfidence)}`,
          ),
        ),
      )
      .returning({ id: transactionsTable.id });
    return { accepted: r.length, acceptedIds: r.map((x) => x.id) };
  },

  /**
   * Put an accepted-but-refused row BACK into the holding area (2026-09-16).
   * Called inside the same tenant transaction as `acceptPending` when the
   * posting seam refuses the row (a closed month): the acceptance and the
   * refusal must not disagree, and a row that did not post is not accepted.
   * Guarded on `journal_entry_id IS NULL` so it can never un-accept a row
   * that DID post.
   */
  async revertAcceptance(id: number): Promise<void> {
    await db
      .update(transactionsTable)
      .set({ reviewStatus: "pending_review" })
      .where(and(eq(transactionsTable.id, id), eq(transactionsTable.reviewStatus, "accepted"), sql`${transactionsTable.journalEntryId} IS NULL`));
  },

  /**
   * 🔴 COUNTS OVER THE FULL SET, computed in SQL — never `array.length`.
   *
   * `pendingReview` below is CAPPED (200) because it feeds a review screen that
   * renders rows. Counting its result was the defect: `unreviewedCount` in the
   * Finance Hub saturated at 200, so a tenant with 5,000 unreviewed rows was
   * told 200 — a wrong number presented as the answer to "are my books
   * current?". `needsAttentionCount` was worse: it filtered WITHIN the capped
   * page, so it was not even a proportional sample, just "of the 200 most
   * recent".
   *
   * 🔴 The property that made it survive: it is invisible on any dataset small
   * enough to develop against. The dev org has 45 transactions. It appears the
   * month a real tenant gets busy — see CLAUDE.md §3.
   *
   * `needsAttention` mirrors the predicate in `transactions.service`
   * (uncategorised non-transfer, OR low confidence and not manually
   * overridden). Two expressions of one rule is the drift hazard the repo
   * names elsewhere; they are kept adjacent deliberately, and the service test
   * pins that they agree.
   */
  async pendingReviewCounts(autoAssignConfidence: number): Promise<{ total: number; needsAttention: number }> {
    const [row] = await db
      .select({
        total: sql<number>`count(*)::int`,
        needsAttention: sql<number>`count(*) FILTER (WHERE
          (${transactionsTable.categoryId} IS NULL AND ${transactionsTable.kind} <> 'transfer')
          OR (${transactionsTable.confidenceScore} IS NOT NULL
              AND ${transactionsTable.confidenceScore} < ${autoAssignConfidence}
              AND ${transactionsTable.isManuallyOverridden} = false)
        )::int`,
      })
      .from(transactionsTable)
      .where(eq(transactionsTable.reviewStatus, "pending_review"));
    return { total: Number(row?.total ?? 0), needsAttention: Number(row?.needsAttention ?? 0) };
  },

  /** Pending rows, most recent first — the review surface's data. */
  pendingReview(limit = 200) {
    return db
      .select({ tx: transactionsTable, cat: categoriesTable })
      .from(transactionsTable)
      .leftJoin(categoriesTable, eq(transactionsTable.categoryId, categoriesTable.id))
      .where(eq(transactionsTable.reviewStatus, "pending_review"))
      .orderBy(desc(transactionsTable.date), desc(transactionsTable.id))
      .limit(limit);
  },

  /**
   * 🔴 G38 (Phase 18): one statement import at a time per bank account, until
   * the caller's transaction ends. `countIdentical` below reads what the bank
   * already holds with no lock, so two uploads of one file at once both read
   * "none" and both import every line; holding this first makes the second
   * read what the first committed.
   */
  async lockBankImport(bankAccountId: number): Promise<void> {
    await db.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`bank-import:${bankAccountId}`}))`);
  },

  /**
   * 🔴 HOW MANY identical rows this account already holds — not WHETHER it holds
   * one.
   *
   * ── Why a COUNT and not a boolean ──────────────────────────────────────────
   * This used to be `existsIdentical`, and existence is the wrong question. The
   * key (date, description, amount, type, account) is not an identity: a real
   * statement repeats lines all the time — two taxi fares, two identical fees,
   * two identical transfers on one day. An existence test cannot tell
   * "you re-uploaded the same statement" from "your business genuinely paid
   * that twice", so it answered both with "skip", and the second real charge
   * never reached the books. Expenses and their input VAT were understated by
   * exactly the repeated amount, quietly.
   *
   * MULTIPLICITY answers both: import as many copies as the file carries MINUS
   * as many as the account already holds. A re-upload imports nothing; a
   * genuinely repeated line imports every copy.
   *
   * 🔴 Invisible to every fixture we own, because they all use unique amounts —
   * see `tests/scale-and-collision.test.ts`.
   *
   * M16.2 — scoped to the ACCOUNT (null-safe): the same salary paid from two
   * accounts is two real transactions; the duplicate case is a statement
   * re-uploaded against its own account. `IS NOT DISTINCT FROM` keeps pre-M16.2
   * (accountless) uploads deduplicating against each other.
   */
  async countIdentical(v: {
    date: string;
    description: string;
    amount: string;
    type: string;
    bankAccountId: number | null;
  }): Promise<number> {
    const [row] = await db
      .select({ n: sql<number>`count(*)::int` })
      .from(transactionsTable)
      .where(
        and(
          eq(transactionsTable.date, v.date),
          eq(transactionsTable.description, v.description),
          eq(transactionsTable.amount, v.amount),
          eq(transactionsTable.type, v.type),
          sql`${transactionsTable.bankAccountId} IS NOT DISTINCT FROM ${v.bankAccountId}`,
        ),
      );
    return Number(row?.n ?? 0);
  },

  update(id: number, values: Partial<typeof transactionsTable.$inferInsert>) {
    return db.update(transactionsTable).set(values).where(eq(transactionsTable.id, id));
  },

  remove(id: number) {
    return db.delete(transactionsTable).where(eq(transactionsTable.id, id));
  },
};
