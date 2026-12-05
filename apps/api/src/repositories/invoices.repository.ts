/** Invoices repository — tenant-scoped via RLS. */
import {
  db,
  invoicesTable,
  invoiceItemsTable,
  customersTable,
  einvoiceDocumentsTable,
  invoiceNumberCountersTable,
} from "@workspace/db";
import { and, asc, desc, eq, gte, inArray, isNotNull, isNull, lte, ne, or, sql } from "drizzle-orm";
import { businessToday, searchPattern } from "@workspace/shared";
import { invoiceNotReversed } from "./openingReversal";
import { receivableInBooks } from "./receivableInBooks";
import { searchMatches } from "./search";

export interface InvoiceListFilter {
  status?: string;
  customerId?: number;
  /** Derived, not stored — see `OVERDUE`. `status` is ignored when this is set. */
  overdue?: boolean;
  /** Inclusive YYYY-MM-DD bounds on the invoice DATE (contract batch 3 — the summary report used to cap at 200 rows and filter client-side). */
  dateFrom?: string;
  dateTo?: string;
  /**
   * 19C #1: the search box — the invoice number, or the customer's name or Arabic name, by the ONE search rule
   * (`repositories/search.ts`, D-A). In the shared predicate, so the rows, `page.total` and `totals` narrow together.
   */
  q?: string;
  limit?: number;
  offset?: number;
}

/** The default page. Stated once so the API, the UI and the tests agree. */
export const DEFAULT_PAGE = 50;

/**
 * 🔴 G08 — an UNISSUED invoice: a draft or a queued (`submitted`) one that
 * issuance has not stamped (no hash). The states an approval may issue from,
 * and the only ones a reject or a delete may remove. Stated once, in its SQL
 * form (`unissued`) and its row form (`isUnissued`), side by side.
 */
export const UNISSUED_STATUSES = ["draft", "submitted"] as const;
export type UnissuedStatus = (typeof UNISSUED_STATUSES)[number];
const unissued = (statuses: readonly UnissuedStatus[]) =>
  and(inArray(invoicesTable.status, [...statuses]), isNull(invoicesTable.invoiceHash));
export function isUnissued(inv: { status: string; invoiceHash: string | null }): boolean {
  return (UNISSUED_STATUSES as readonly string[]).includes(inv.status) && inv.invoiceHash == null;
}

type InvoiceRow = typeof invoicesTable.$inferSelect;

/**
 * 🔴 PR B (R1) — the header columns a DRAFT EDIT may write. The one list: the
 * PATCH allowlist (`invoicesService.update`) picks exactly these, and an
 * issuance writes only while the invoice still carries, in each of them and in
 * the totals a line edit recomputes (`DRAFT_EDIT_TOTALS`), the values it loaded
 * (`issuedAsLoaded`). A column added here is guarded on both sides at once.
 */
export const INVOICE_DRAFT_EDITABLE = [
  "invoiceNumber", "date", "dueDate", "customerId", "currency",
  "notes", "termsAndConditions", "reviewNote",
  "disposesAssetId",
] as const satisfies readonly (keyof InvoiceRow)[];
const DRAFT_EDIT_TOTALS = ["subtotal", "vatAmount", "total"] as const satisfies readonly (keyof InvoiceRow)[];

/**
 * The row still carries `loaded`'s value in every column a draft edit writes —
 * `IS NOT DISTINCT FROM`, so a NULL compares equal to a NULL. Every one of these
 * columns is text, integer or numeric, so the comparison is exact.
 */
const issuedAsLoaded = (loaded: InvoiceRow) =>
  and(...[...INVOICE_DRAFT_EDITABLE, ...DRAFT_EDIT_TOTALS].map((k) => sql`${invoicesTable[k]} IS NOT DISTINCT FROM ${loaded[k]}`));

/**
 * 🔴 OVERDUE IS DERIVED FROM DATES, AND THIS IS THE ONLY PLACE IT IS DEFINED.
 *
 * `invoices.status` used to carry an `'overdue'` value that **nothing ever
 * wrote**: the KPI counting it rendered a permanent, confident 0 and the filter
 * chip returned a clean-looking empty set. A status column would have been a
 * second representation of a fact the dates already hold, and two
 * representations of one fact drift — so the value is gone and the question is
 * answered from `dueDate`.
 *
 * The rule matches the aging computation in the web client's `partyDetail.ts`
 * exactly, INCLUDING the `COALESCE(due_date, date)` fallback — a document with
 * no due date ages from its own date rather than never ageing at all. Deriving
 * it here is what makes the two agree instead of requiring them to be kept in
 * step.
 *
 * Not-yet-issued documents cannot be overdue (the zero-movement standard), and
 * a fully-paid one is not outstanding.
 */
// AP-2: an advance tax invoice (386) is never receivable — never overdue, never outstanding.
const OVERDUE = sql`(
  COALESCE(NULLIF(${invoicesTable.dueDate}, ''), ${invoicesTable.date})::date < CURRENT_DATE
  AND ${invoicesTable.status} NOT IN ('draft','submitted','rejected','paid')
  AND ${invoicesTable.documentType} NOT IN ('credit_note','advance_invoice','advance_credit_note','recovery_invoice')
  AND (${invoicesTable.total}::numeric - COALESCE(${invoicesTable.paidAmount}::numeric, 0) - ${invoicesTable.creditedAmount}::numeric - ${invoicesTable.writtenOffAmount}::numeric) > 0
)`;

/** One predicate for the rows AND the totals — so they cannot describe different sets. */
function invoiceListConditions(filter: InvoiceListFilter) {
  // Policy C: a reversed opening item is history, readable by id, never a
  // row in the live list nor a number in its totals (openingReversal.ts).
  const conditions: unknown[] = [invoiceNotReversed()];
  // `overdue` is a derived view of the same set, so it replaces a status filter
  // rather than narrowing one — asking for both would describe no rows.
  if (filter.overdue) conditions.push(OVERDUE);
  else if (filter.status) conditions.push(eq(invoicesTable.status, filter.status));
  if (filter.customerId) conditions.push(eq(invoicesTable.customerId, filter.customerId));
  if (filter.dateFrom) conditions.push(gte(invoicesTable.date, filter.dateFrom));
  if (filter.dateTo) conditions.push(lte(invoicesTable.date, filter.dateTo));
  // 19C #1 — THE PATTERN every B1 list follows: a filter is a condition HERE, in `<entity>ListConditions`, never in
  // `list` alone, so the page, its `page.total` and its set-wide `totals` describe one set. The customer's names are
  // matched through an uncorrelated IN over customers — `listMeta` reads invoices without the join `list` has, and a
  // condition that needed the join would make the totals describe a different set than the rows.
  if (searchPattern(filter.q)) {
    const customerIds = db.select({ id: customersTable.id }).from(customersTable)
      .where(searchMatches(filter.q, customersTable.name, customersTable.nameAr));
    conditions.push(or(searchMatches(filter.q, invoicesTable.invoiceNumber), inArray(invoicesTable.customerId, customerIds)));
  }
  return and(...(conditions as Parameters<typeof and>));
}

export const invoicesRepository = {
  /**
   * 🔴 PAGINATED, and the page is a page — not a silent cap.
   *
   * This list was UNBOUNDED, which is the other half of B-6's disease: capped
   * where it should be unbounded and unbounded where it should be capped is one
   * illness pointing both ways. An unbounded ledger list is merely slow at ten
   * rows and fatal at ten thousand, and the page then `reduce`d its money
   * totals over whatever it happened to fetch.
   *
   * OFFSET pagination, deliberately. Cursor pagination is better in principle —
   * stable under concurrent inserts, no deep-page cost — and nothing in this
   * market justifies it: twenty pages of fifty is not a problem anyone here
   * has. 🔴 Recorded as the upgrade path if volume ever arrives, so the choice
   * reads as a decision rather than an oversight.
   */
  list(filter: InvoiceListFilter) {
    return db
      .select({ inv: invoicesTable, cust: customersTable })
      .from(invoicesTable)
      .leftJoin(customersTable, eq(invoicesTable.customerId, customersTable.id))
      .where(invoiceListConditions(filter))
      .orderBy(desc(invoicesTable.date), desc(invoicesTable.id))
      .limit(filter.limit ?? DEFAULT_PAGE)
      .offset(filter.offset ?? 0);
  },

  /**
   * 🔴 The totals, computed in SQL over the WHOLE filtered set — never over the
   * page. "Total on this page" is a number nobody asked for, and the honest
   * alternative to a page-scoped total is not a smaller number but a
   * confidently wrong one (B-6). The count comes from the same predicate as the
   * rows, so the two can never disagree.
   */
  async listMeta(filter: InvoiceListFilter) {
    const [row] = await db
      .select({
        total: sql<number>`count(*)::int`,
        /**
         * 🔴 N2 (2026-09-03): the OLD formula summed `total - paid` for every
         * status ≠ 'paid' with no document_type filter — so a credit note
         * (stored POSITIVE, direction in the type: see documentSign in
         * reports.repository) ADDED to outstanding instead of subtracting, a
         * 1,000 note against a 1,000 invoice read as 2,000 owed, and drafts
         * counted as receivables in violation of the zero-movement standard.
         * The refutation sat eighteen lines up (OVERDUE gets the statuses
         * right) and the warning sat in reports.repository ("READ THIS BEFORE
         * WRITING A REPORT THAT SUMS INVOICE ROWS"). This is the aging
         * report's formula (Σ per in-books invoice of total − paid − credited)
         * expressed as one aggregate: credit notes carry no payments and every
         * approved note's original is in the same summed set, so subtracting
         * note totals equals subtracting per-invoice credited amounts.
         * `money-kpi-consistency.test.ts` pins KPI == Σ aging.
         */
        // D-4 (2026-09-17): outstanding is the GROSS receivable — Σ per issued
        // invoice of total − paid − credited, where `credited` is the cache of
        // credit-note allocations to THAT invoice. A note contributes nothing
        // of its own: its applied part already sits in a target's
        // credited_amount, and its unapplied remainder is a LIABILITY
        // (Customer credit balances), not a negative receivable. Equals GL AR
        // and Σ aging by construction (money-kpi-consistency pins it).
        outstanding: sql<number>`COALESCE(SUM(
          CASE WHEN ${invoicesTable.status} IN ('draft','submitted') THEN 0
               WHEN ${invoicesTable.documentType} IN ('credit_note','advance_invoice','advance_credit_note','recovery_invoice') THEN 0
               ELSE ${invoicesTable.total}::numeric - COALESCE(${invoicesTable.paidAmount}::numeric, 0) - ${invoicesTable.creditedAmount}::numeric - ${invoicesTable.writtenOffAmount}::numeric END), 0)::float8`,
        // N2: collected is money actually RECEIVED — Σ paid_amount over
        // in-books documents — not "total of fully-paid invoices", which
        // ignored every partial payment and counted unpaid halves as
        // collected the day the last instalment landed.
        collected: sql<number>`COALESCE(SUM(
          CASE WHEN ${invoicesTable.status} IN ('draft','submitted') THEN 0
               ELSE COALESCE(${invoicesTable.paidAmount}::numeric, 0) END), 0)::float8`,
        // Counted from the SAME predicate the filter uses, so the KPI and the
        // chip can never describe different sets.
        overdue: sql<number>`COUNT(*) FILTER (WHERE ${OVERDUE})::int`,
      })
      .from(invoicesTable)
      .where(invoiceListConditions(filter));
    return {
      total: Number(row?.total ?? 0),
      outstanding: Number(row?.outstanding ?? 0),
      collected: Number(row?.collected ?? 0),
      overdue: Number(row?.overdue ?? 0),
    };
  },

  findWithCustomer(id: number) {
    return db
      .select({ inv: invoicesTable, cust: customersTable })
      .from(invoicesTable)
      .leftJoin(customersTable, eq(invoicesTable.customerId, customersTable.id))
      .where(eq(invoicesTable.id, id))
      .limit(1);
  },

  /**
   * Allocate the next invoice number for the current company (C12).
   *
   * ── The rule, from the PRIMARY TEXT ──────────────────────────────────────
   * VAT Implementing Regulations **Art. 53(5)(b)**: "a sequential number which
   * uniquely identifies the Tax Invoice". The E-Invoicing Resolution's Annex
   * (2) field 2.1 delegates to that article rather than restating it. Full
   * citations: `docs/tax/invoice-numbering-verification.md`.
   *
   * 🔴 **Sequential and unique — NOT gapless.** Neither document contains
   * "unbroken", "gapless" or "without gap" for the invoice number. ZATCA DID
   * write an explicitly gapless, non-resettable rule for the tamper-resistant
   * COUNTER (Resolution §7) — a different field. So this needs no advisory
   * lock and no reservation discipline; `lockCompanySequence` exists for the
   * ICV chain and must not acquire a second, unrelated caller.
   *
   * 🔴 **Monotonic, never reset — including at year end.** The year is a
   * display prefix only. M21.2's allocator restarted each January, which
   * nothing in either document authorises and which is the one arrangement
   * that sits awkwardly against both "sequential" and Resolution §2's ban on
   * more than one sequence per unit.
   *
   * Concurrency: one atomic UPSERT. Two concurrent callers for the same
   * company serialise on the row lock and receive different values; callers
   * for different companies never contend. The `UNIQUE (company_id,
   * invoice_number)` index is the backstop if anything ever bypasses this.
   */
  async allocateInvoiceNumber(date?: string): Promise<string> {
    const year = (date ?? businessToday()).slice(0, 4);
    const res = await db.execute<{ last_value: number }>(sql`
      INSERT INTO invoice_number_counters (organization_id, company_id, last_value)
      VALUES (DEFAULT, DEFAULT, 1)
      ON CONFLICT (company_id)
      DO UPDATE SET last_value = invoice_number_counters.last_value + 1
      RETURNING last_value
    `);
    const next = Number(res.rows[0]?.last_value ?? 1);
    return `INV-${year}-${String(next).padStart(6, "0")}`;
  },

  /** Resolve an idempotency-key collision to the row that already claimed it. */
  /** 2026-09-22: the Art. 40(9) recovery invoices issued or drafted against one receivable. */
  recoveriesOf(recoveredInvoiceId: number) {
    return db.select().from(invoicesTable).where(eq(invoicesTable.recoversInvoiceId, recoveredInvoiceId)).orderBy(invoicesTable.id);
  },

  findByIdempotencyKey(key: string) {
    return db.select().from(invoicesTable).where(eq(invoicesTable.idempotencyKey, key)).limit(1);
  },

  findById(id: number) {
    return db.select().from(invoicesTable).where(eq(invoicesTable.id, id)).limit(1);
  },

  /**
   * 🔴 T1c (G32): does any issued document print this logo (its parties capture
   * names it)? Such a logo object is kept when the company replaces or removes
   * its logo, or the reprint would lose it.
   */
  async anyIssuedPrintsLogo(logoPath: string): Promise<boolean> {
    const [row] = await db
      .select({ id: invoicesTable.id })
      .from(invoicesTable)
      .where(sql`${invoicesTable.issuedSeller} ->> 'logoPath' = ${logoPath}`)
      .limit(1);
    return !!row;
  },

  /** 🔴 A26: in the order they were written — the signed e-invoice numbers its lines from this read, and refusals name them by it. */
  itemsByInvoice(id: number) {
    return db.select().from(invoiceItemsTable).where(eq(invoiceItemsTable.invoiceId, id)).orderBy(asc(invoiceItemsTable.id));
  },

  /**
   * The most recent issued invoice's hash for ONE COMPANY — the tail of that
   * company's chain.
   *
   * ── M12.1a bug fix ────────────────────────────────────────────────────────
   * This used to live in `services/accounting/zatca.ts` as
   * `getPreviousInvoiceHash(db, invoicesTable)`, taking `any` params and
   * filtering ONLY on `invoice_hash IS NOT NULL`. RLS confined it to the active
   * organization, but NOT to a company — so an org with two companies
   * INTERLEAVED their chains into one, which is invalid: ZATCA's chain (and the
   * ICV counter) are per EGS unit, i.e. per company. Harmless while every org
   * had one company; a correctness bug the moment one had two.
   *
   * It also belongs here on layering grounds — repositories own Drizzle access.
   * That it lived in the accounting layer behind `any` types is precisely why
   * the missing filter was invisible.
   *
   * Drafts are excluded by the `invoice_hash IS NOT NULL` predicate (M10.4), so
   * a draft still consumes no sequence number.
   */
  async previousInvoiceHash(companyId: string): Promise<string | null> {
    const [row] = await db
      .select({ hash: invoicesTable.invoiceHash })
      .from(invoicesTable)
      .where(and(eq(invoicesTable.companyId, companyId), isNotNull(invoicesTable.invoiceHash)))
      // 🔴 ORDER BY ICV, NOT BY ROW ID (M12.1b bug fix).
      //
      // `id` is assigned at CREATE; the chain position is assigned at APPROVAL.
      // Those orders differ whenever documents are approved out of the order they
      // were created — which happens under concurrency AND in the ordinary case
      // of an approver working a queue out of order.
      //
      // Ordering by `id` picked "the highest-numbered row that happens to be
      // hashed", so several approvals could read the SAME head and FORK THE
      // CHAIN — three documents sharing one predecessor, reproduced with 8
      // parallel approvals in `invoice-icv-concurrency.test.ts`. The ICVs were
      // dense and unique the whole time (the advisory lock was working); only
      // this ordering was wrong.
      //
      // `NULLS LAST` keeps pre-M12.1b rows (hashed but with no ICV) behind
      // ICV-bearing ones, so a company with legacy invoices continues its chain
      // instead of starting a second genesis root.
      .orderBy(sql`${invoicesTable.icv} DESC NULLS LAST`, desc(invoicesTable.id))
      .limit(1);
    return row?.hash ?? null;
  },

  /**
   * Serialise sequence consumption for one company (M12.1b).
   *
   * 🔴 Both the ICV and the hash chain are read-then-write: each reads the
   * current head and writes the next position. Under two concurrent approvals
   * for the same company, READ COMMITTED lets both read the SAME head — which
   * would mint a duplicate ICV and, worse, FORK THE HASH CHAIN (two documents
   * claiming the same predecessor). A forked chain is not repairable after the
   * fact and is exactly what ZATCA's chain exists to detect.
   *
   * The `unique(company_id, icv)` index is a backstop that turns the duplicate
   * into an error, but it cannot fix the fork and it cannot tell the loser to
   * retry cleanly. So allocation is serialised properly, and the index remains
   * the backstop rather than the mechanism.
   *
   * A TRANSACTION-scoped advisory lock is used (not a counter table, not
   * `SELECT FOR UPDATE`) because:
   *   - it covers the ICV **and** the hash-chain read in one critical section,
   *     which a counter table would not;
   *   - it needs no new table and no lock-ordering discipline;
   *   - it releases automatically on commit OR rollback, so a failed approval
   *     cannot strand the lock.
   *
   * Scoped per company: two different companies onboard and issue in parallel
   * without contending, which matters because the chain is per EGS unit.
   */
  async lockCompanySequence(companyId: string): Promise<void> {
    await db.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${companyId}::text, 0))`);
  },

  /**
   * The next ICV for a company — call only while holding
   * {@link lockCompanySequence}.
   *
   * ICV counts ISSUED documents, so it keys off `icv IS NOT NULL`: a draft (and
   * a rejected draft) consumes no sequence number, exactly like the hash chain.
   * Notes share the sequence with invoices — ZATCA's counter is per EGS unit and
   * covers every document type.
   */
  async nextIcv(companyId: string): Promise<number> {
    const [row] = await db
      .select({ maxIcv: sql<number | null>`max(${invoicesTable.icv})` })
      .from(invoicesTable)
      .where(eq(invoicesTable.companyId, companyId));
    return (row?.maxIcv ?? 0) + 1;
  },

  /**
   * The ZATCA PIH for the document preceding `invoiceId` in this company's
   * chain — read from `einvoice_documents`, NEVER from `invoices.previous_hash`.
   *
   * 🔴 Those are two different chains. `invoices.previous_hash` is the homegrown
   * hex chain with the literal genesis `"GENESIS"`; ZATCA's is the base64
   * SHA-256 of the canonical XML. See the landmine note in CLAUDE.md.
   *
   * 🔴 CALL ONLY WHILE HOLDING {@link lockCompanySequence}, and only from the
   * issuance path. Both halves matter — see below.
   *
   * ── M12.8 bug fix: THE FORK WAS STILL LIVE HERE ───────────────────────────
   * M12.1b found that ordering a chain head by row id forks the chain, fixed it
   * in {@link previousInvoiceHash}, and left this function ordering by
   * `einvoice_documents.invoice_id DESC` — the SAME defect, in the SAME file,
   * applied to the chain ZATCA actually validates. It survived review because
   * nothing enqueued a document, so the table was always empty and this always
   * returned `null` → genesis. The disconnection was masking it.
   *
   * `invoice_id` is assigned at CREATE; the chain position is assigned at
   * ISSUANCE. They diverge whenever documents are approved out of creation
   * order — which is NOT merely a race: an approver working a queue out of
   * order forks the chain one sequential request at a time. So the ordering
   * follows the SEQUENCE (`icv`), exactly as the homegrown chain now does.
   *
   * And ordering alone is not sufficient. Reading the head and writing the next
   * document's hash is read-then-write, so the read must sit in the same
   * critical section as the ICV allocation — hence the lock requirement above.
   * M12.1b needed BOTH mechanisms; this path had NEITHER.
   *
   * `NULLS LAST` keeps any document whose invoice predates ICV assignment
   * behind ICV-bearing ones, so a chain continues rather than restarting.
   *
   * Returns `null` when no ZATCA document has been recorded yet, so the
   * assembler substitutes ZATCA's defined genesis constant.
   */
  async zatcaPreviousInvoiceHash(companyId: string, invoiceId: number): Promise<string | null> {
    const [row] = await db
      .select({ hash: einvoiceDocumentsTable.invoiceHash })
      .from(einvoiceDocumentsTable)
      .innerJoin(invoicesTable, eq(einvoiceDocumentsTable.invoiceId, invoicesTable.id))
      .where(
        and(
          eq(einvoiceDocumentsTable.companyId, companyId),
          isNotNull(einvoiceDocumentsTable.invoiceHash),
          ne(einvoiceDocumentsTable.invoiceId, invoiceId),
        ),
      )
      // 🔴 ORDER BY ICV, NOT BY ROW ID. See the note above.
      .orderBy(sql`${invoicesTable.icv} DESC NULLS LAST`, desc(invoicesTable.id))
      .limit(1);
    return row?.hash ?? null;
  },

  /**
   * Approved credit-note totals grouped by original invoice (audit Tier 3,
   * finding 6). The RECEIVABLE side must be credit-aware everywhere: an
   * invoice's true outstanding is `total − paid − credited`, and computing it
   * as `total − paid` in some places (pay, matching) while credit notes lived
   * as separate rows in others (aging) is the two-independent-computations
   * hazard again — a credited invoice could never reach `paid`, and matching
   * quoted an outstanding the customer would never pay.
   */
  async creditedTotalsByOriginal(): Promise<Map<number, number>> {
    const rows = await db
      .select({
        originalId: invoicesTable.originalInvoiceId,
        credited: sql<string>`sum(${invoicesTable.total}::numeric)`,
      })
      .from(invoicesTable)
      .where(
        and(
          eq(invoicesTable.documentType, "credit_note"),
          isNotNull(invoicesTable.invoiceHash),
          isNotNull(invoicesTable.originalInvoiceId),
        ),
      )
      .groupBy(invoicesTable.originalInvoiceId);
    return new Map(rows.filter((r) => r.originalId != null).map((r) => [r.originalId!, Number(r.credited)]));
  },

  /** Every note already issued against one original — the over-crediting guard. */
  async notesAgainst(originalInvoiceId: number, documentType: string) {
    return db
      .select()
      .from(invoicesTable)
      .where(
        and(
          eq(invoicesTable.originalInvoiceId, originalInvoiceId),
          eq(invoicesTable.documentType, documentType),
          isNotNull(invoicesTable.invoiceHash),
        ),
      );
  },

  /**
   * Open invoices a bank credit could settle (M16.3 reconciliation).
   *
   * "Open" mirrors AR aging's per-document definition: a receivable in the
   * books (`receivableInBooks()` — issued here or migrated as an opening
   * item, never a reversed one; Issue 1 replaced the `invoice_hash IS NOT
   * NULL` proxy, which refused every opening receivable), not fully paid,
   * with `total - paid - credited >= 0.01`. An invoice or — Phase 18 H-4, DR-36 —
   * a DEBIT note (its own receivable, collected like an invoice); a CREDIT note
   * is applied, never a receivable a bank credit settles.
   */
  openForSettlement() {
    return db
      .select({ inv: invoicesTable, cust: customersTable })
      .from(invoicesTable)
      .leftJoin(customersTable, eq(invoicesTable.customerId, customersTable.id))
      .where(
        and(
          // Issue 1: a receivable in the books (issued here OR an opening item; never a reversed one) — not "has a hash".
          receivableInBooks(),
          sql`(${invoicesTable.total}::numeric - COALESCE(${invoicesTable.paidAmount}::numeric, 0) - ${invoicesTable.creditedAmount}::numeric - ${invoicesTable.writtenOffAmount}::numeric) >= 0.01`,
        ),
      )
      .orderBy(desc(invoicesTable.date), desc(invoicesTable.id));
  },

  insert(values: typeof invoicesTable.$inferInsert) {
    return db.insert(invoicesTable).values(values).returning();
  },

  insertItems(values: (typeof invoiceItemsTable.$inferInsert)[]) {
    return db.insert(invoiceItemsTable).values(values);
  },

  /** Draft line replacement only — the service refuses this on an issued invoice. */
  deleteItems(invoiceId: number) {
    return db.delete(invoiceItemsTable).where(eq(invoiceItemsTable.invoiceId, invoiceId));
  },

  update(id: number, values: Partial<typeof invoicesTable.$inferInsert>) {
    return db.update(invoicesTable).set(values).where(eq(invoicesTable.id, id)).returning();
  },

  /**
   * 🔴 G08 residuals (PR A) — a status change applied only while the invoice is
   * still unissued in one of `statuses` (compare-and-set). Returns no row when
   * another request moved, issued or removed it first.
   */
  updateUnissued(id: number, statuses: readonly UnissuedStatus[], values: Partial<typeof invoicesTable.$inferInsert>) {
    return db.update(invoicesTable).set(values).where(and(eq(invoicesTable.id, id), unissued(statuses))).returning();
  },

  /**
   * 🔴 PR B (R1) — a draft edit, applied only while the invoice is still an
   * unissued DRAFT, in the same statement. It used to write keyed on id alone
   * after a status check on a row read without a lock, so a PATCH that queued
   * behind an approval rewrote the just-issued invoice's lines and totals
   * (reproduced on main). Returns no row when an approval (or anything else)
   * moved the draft first.
   */
  updateDraft(id: number, values: Partial<typeof invoicesTable.$inferInsert>) {
    // 🔴 Phase 18 audit A30: an edit naming no header field (an empty body; an invoice's prepayments alone) has nothing
    // to SET, and an empty UPDATE throws "No values to set" — a 500. Lock and read the invoice under the SAME draft-only
    // condition instead: the caller gets the row (still a draft) or nothing (no longer one), exactly as from the update.
    if (Object.keys(values).length === 0) {
      return db.select().from(invoicesTable).where(and(eq(invoicesTable.id, id), unissued(["draft"]))).for("update");
    }
    return db.update(invoicesTable).set(values).where(and(eq(invoicesTable.id, id), unissued(["draft"]))).returning();
  },

  /**
   * 🔴 G08 — the ISSUING update, conditional on the invoice still being
   * unissued — since PR A, in the very state the approval checked (`statuses`).
   * Returns no row when a reject, delete, submit or send-back changed it after
   * the approval re-read it, so the approval refuses rather than issuing an
   * invoice that is no longer the one it checked.
   */
  markIssued(id: number, values: Partial<typeof invoicesTable.$inferInsert>, statuses: readonly UnissuedStatus[], loaded: InvoiceRow) {
    // 🔴 PR B (R1): ALSO only while no draft edit committed after the approval loaded the invoice
    // (`loaded`, required so no caller can issue without the check). The hash, the QR and the posted
    // entry are computed from `loaded`'s header; issuing a row whose figures had moved on stamped an
    // invoice that disagreed with its own entry (reproduced on main). The header is enough: a PATCH
    // writes the header (its recomputed totals included) BEFORE it replaces the lines, so it holds this
    // row's lock while it does, and the e-invoice is built from the row after this update.
    return db.update(invoicesTable).set(values).where(and(eq(invoicesTable.id, id), unissued(statuses), issuedAsLoaded(loaded))).returning();
  },

  /**
   * 🔴 G08 — delete an invoice only while it is still unissued in one of
   * `statuses` (reject: draft or submitted; `DELETE`: draft). The condition is
   * in the statement, so a delete queued behind an approval re-checks the row
   * that approval committed and removes nothing. It used to delete by id alone,
   * which removed a just-issued invoice and left its entry posted (reproduced,
   * Phase 18 S1-b). Returns the removed id, or nothing.
   */
  removeUnissued(id: number, statuses: readonly UnissuedStatus[]) {
    return db.delete(invoicesTable).where(and(eq(invoicesTable.id, id), unissued(statuses))).returning({ id: invoicesTable.id });
  },
};
