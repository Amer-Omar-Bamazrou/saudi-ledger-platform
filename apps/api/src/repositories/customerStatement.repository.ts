/**
 * Phase E — a customer's POSITION and the event stream a statement is
 * rebuilt from. Every query runs inside the tenant transaction (RLS) and is
 * company-scoped in the query layer too (N1).
 *
 * 🔴 ONE DEFINITION OF WHAT A CUSTOMER'S POSITION IS. Three non-negative
 * components, each from its own subledger, and a NET that is DERIVED — never
 * a fourth stored figure:
 *
 *   receivable      = Σ over issued invoices / debit notes of
 *                     total − paid_amount − credited_amount            (≥ 0)
 *   creditBalance   = Σ issued credit-note totals − Σ ACTIVE applications
 *                     − Σ credit-note refunds                           (≥ 0)
 *   depositBalance  = Σ receipts − Σ ACTIVE receipt allocations
 *                     − Σ deposit refunds                               (≥ 0)
 *   netPosition     = receivable − creditBalance − depositBalance
 *                     (> 0: the customer owes us; < 0: we owe the customer)
 *
 * The three components map one-to-one onto the GL: AR(customer),
 * CUSTOMER_CREDITS(customer) and CUSTOMER_DEPOSITS(customer). A liability is
 * never expressed as a negative receivable (batch-1b decision pack §1.2).
 * `paymentsRepository.customerCreditPosition` was the Phase C reader of the
 * two liabilities; it now delegates here so the fact has one writer.
 */
import { db } from "@workspace/db";
import { sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import { invoiceNotReversedSql, paymentNotReversedSql } from "./openingReversal";
import { invoiceOverdueSql } from "./invoiceOverdue";

/** Drafts and submitted documents are not in the books (mirrors `INVOICE_NOT_IN_BOOKS`); a reversed opening item is history (Policy C, openingReversal.ts). */
const IN_BOOKS = sql`i.status NOT IN ('draft','submitted') AND ${invoiceNotReversedSql("i")}`;
/**
 * AP-2: an ADVANCE TAX INVOICE (386) is a document, not a receivable — its
 * total is cash the customer already paid (the receipt carries the deposit),
 * so it moves none of the three components. Excluded from the `docs` CTE by
 * name (the `credit_note ? 0 : …` shape would admit it through its ELSE
 * branch — `@workspace/shared` NON_RECEIVABLE_DOCUMENT_TYPES); shown on the
 * statement as a zero-movement event so the customer's chronology is complete.
 */
const RECEIVABLE_DOC = sql`i.document_type NOT IN ('advance_invoice', 'advance_credit_note', 'recovery_invoice')`;
/** A receipt that is not a reversed opening deposit (Policy C). */
const RECEIPT_LIVE = sql`${paymentNotReversedSql("p")}`;
/** N1 — the scoped company's rows only, as raw SQL for the CTEs below (same predicate as `companyScoped`). */
const scopedCo = (alias: string) => sql.raw(`${alias}.company_id = nullif(current_setting('app.current_company_id', true), '')::uuid`);

export type CustomerPositionRow = {
  customerId: number;
  totalBilled: number;
  totalPaid: number;
  invoiceCount: number;
  receivable: number;
  creditBalance: number;
  depositBalance: number;
  /** 19C B1 (#22): the part of `receivable` past due, by the invoice list's own rule (`invoiceOverdueSql`). */
  overdue: number;
};

/**
 * 🔴 THE PER-CUSTOMER POSITION, AS SQL — one row per customer that has any document, receipt or refund: the three
 * components, their inputs and `overdue`. ONE definition: `positions()` reads it, and the customer list (19C B1) sorts
 * and filters by it, as an uncorrelated subquery that the rows, the count and the totals all read. Its columns stay
 * numeric here; `positions()` turns them into numbers.
 */
export function customerPositionsSql(): SQL {
  return sql`
      WITH docs AS (
        SELECT i.customer_id,
               sum(CASE WHEN i.document_type = 'credit_note' THEN -1 ELSE 1 END * i.total::numeric) AS total_billed,
               sum(CASE WHEN i.document_type = 'credit_note' THEN 0 ELSE coalesce(i.paid_amount::numeric, 0) END) AS total_paid,
               count(*) AS invoice_count,
               sum(CASE WHEN i.document_type = 'credit_note' THEN 0
                        ELSE i.total::numeric - coalesce(i.paid_amount::numeric, 0) - coalesce(i.credited_amount::numeric, 0) - coalesce(i.written_off_amount::numeric, 0) END) AS receivable,
               sum(CASE WHEN i.document_type = 'credit_note' THEN i.total::numeric ELSE 0 END) AS notes_issued,
               sum(CASE WHEN ${invoiceOverdueSql("i")}
                        THEN i.total::numeric - coalesce(i.paid_amount::numeric, 0) - coalesce(i.credited_amount::numeric, 0) - coalesce(i.written_off_amount::numeric, 0)
                        ELSE 0 END) AS overdue
          FROM invoices i
         WHERE ${IN_BOOKS} AND ${RECEIVABLE_DOC} AND ${scopedCo("i")} AND i.customer_id IS NOT NULL
         GROUP BY i.customer_id),
      note_apps AS (
        SELECT n.customer_id, sum(a.amount::numeric) AS applied
          FROM payment_allocations a
          JOIN invoices n ON n.id = a.credit_note_id
          LEFT JOIN payment_allocation_reversals r ON r.allocation_id = a.id
         WHERE a.credit_note_id IS NOT NULL AND r.id IS NULL AND ${scopedCo("n")}
         GROUP BY n.customer_id),
      receipts AS (
        SELECT p.customer_id, sum(p.amount::numeric) AS received
          FROM payments p
         WHERE p.direction = 'in' AND p.customer_id IS NOT NULL AND ${RECEIPT_LIVE} AND ${scopedCo("p")}
         GROUP BY p.customer_id),
      receipt_allocs AS (
        SELECT p.customer_id, sum(a.amount::numeric) AS allocated
          FROM payment_allocations a
          JOIN payments p ON p.id = a.payment_id
          LEFT JOIN payment_allocation_reversals r ON r.allocation_id = a.id
         WHERE a.payment_id IS NOT NULL AND r.id IS NULL AND p.direction = 'in' AND ${scopedCo("p")}
         GROUP BY p.customer_id),
      refunds AS (
        SELECT f.customer_id,
               sum(CASE WHEN f.origin = 'deposit' THEN f.amount::numeric ELSE 0 END) AS deposit_refunded,
               sum(CASE WHEN f.origin = 'credit_note' THEN f.amount::numeric ELSE 0 END) AS credit_refunded
          FROM customer_refunds f
         WHERE ${scopedCo("f")}
         GROUP BY f.customer_id)
      SELECT customers.id AS customer_id,
             coalesce(d.total_billed, 0) AS total_billed,
             coalesce(d.total_paid, 0) AS total_paid,
             coalesce(d.invoice_count, 0)::int AS invoice_count,
             coalesce(d.receivable, 0) AS receivable,
             (coalesce(d.notes_issued, 0) - coalesce(na.applied, 0) - coalesce(rf.credit_refunded, 0)) AS credit_balance,
             (coalesce(rc.received, 0) - coalesce(ra.allocated, 0) - coalesce(rf.deposit_refunded, 0)) AS deposit_balance,
             coalesce(d.overdue, 0) AS overdue
        FROM customers
        LEFT JOIN docs d ON d.customer_id = customers.id
        LEFT JOIN note_apps na ON na.customer_id = customers.id
        LEFT JOIN receipts rc ON rc.customer_id = customers.id
        LEFT JOIN receipt_allocs ra ON ra.customer_id = customers.id
        LEFT JOIN refunds rf ON rf.customer_id = customers.id
       WHERE (d.customer_id IS NOT NULL OR rc.customer_id IS NOT NULL OR rf.customer_id IS NOT NULL)`;
}

export type StatementEventKind = "invoice" | "debit_note" | "credit_note" | "advance_invoice" | "advance_credit_note" | "bad_debt_write_off" | "recovery_invoice" | "receipt" | "allocation" | "credit_application" | "unallocation" | "refund";

export type StatementEventRow = {
  kind: StatementEventKind;
  date: string;
  ts: string;
  rank: number;
  id: number;
  documentNumber: string;
  reference: string | null;
  description: string;
  amount: number;
  receivableDelta: number;
  creditDelta: number;
  depositDelta: number;
  invoiceId: number | null;
  paymentId: number | null;
  creditNoteId: number | null;
  allocationId: number | null;
  refundId: number | null;
  journalEntryId: number | null;
};

/**
 * Phase 14 (D14-08): the event query serves ONE customer (the statement) or
 * EVERY customer (as-of ageing, which replays the same events up to a date —
 * one definition of "what moved the receivable", never a second model).
 * `null` means every customer; the SQL for a given id is unchanged.
 */
const customerIs = (col: string, customerId: number | null) => (customerId == null ? sql`true` : sql`${sql.raw(col)} = ${customerId}`);

export const customerStatementRepository = {
  /**
   * Phase 17 (Treasury, pack §8.3) — every receivable DOCUMENT still owed, one
   * row each, with its due date: THIS module's in-books and receivable
   * predicates and the same per-document arithmetic `positions()` sums (total
   * − paid − credited − written off), so the forecast cannot hold a second
   * definition of "owed". No customer filter: an invoice with no customer
   * record is still money due (the ageing's set). Σ outstanding = GL AR —
   * pinned by a test.
   */
  async openReceivables() {
    const { rows } = await db.execute<{
      id: number; invoice_number: string | null; customer_id: number | null; customer_name: string | null; customer_name_ar: string | null;
      payment_terms_days: string | null; date: string; due_date: string | null; outstanding: string;
    }>(sql`
      SELECT * FROM (
        SELECT i.id, i.invoice_number, i.customer_id, c.name AS customer_name, c.name_ar AS customer_name_ar, c.payment_terms_days,
               i.date::date::text AS date, nullif(i.due_date, '') AS due_date,
               (i.total::numeric - coalesce(i.paid_amount::numeric, 0) - coalesce(i.credited_amount::numeric, 0) - coalesce(i.written_off_amount::numeric, 0))::text AS outstanding
          FROM invoices i
          LEFT JOIN customers c ON c.id = i.customer_id
         WHERE ${IN_BOOKS} AND ${RECEIVABLE_DOC} AND i.document_type <> 'credit_note' AND ${scopedCo("i")}
      ) x WHERE x.outstanding::numeric <> 0
      ORDER BY coalesce(x.due_date, x.date), x.id`);
    return rows;
  },

  /**
   * The position of one customer, or of every customer that has any
   * document, receipt or refund (one grouped query, never N+1). `restrictTo`
   * narrows the customer set (the list's filter) without changing the
   * arithmetic; it is a drizzle condition over `customersTable`, which is why
   * the outer query names the table rather than aliasing it. The arithmetic is
   * `customerPositionsSql()` (19C B1), read here and by the customer list.
   */
  async positions(opts: { customerId?: number; restrictTo?: SQL } = {}): Promise<CustomerPositionRow[]> {
    const custFilter = opts.customerId != null ? sql`AND customers.id = ${opts.customerId}` : sql``;
    const restrict = opts.restrictTo ? sql`AND (${opts.restrictTo})` : sql``;
    const rows = await db.execute<{
      customer_id: number; total_billed: string; total_paid: string; invoice_count: number;
      receivable: string; credit_balance: string; deposit_balance: string; overdue: string;
    }>(sql`
      SELECT pos.customer_id, pos.total_billed::text AS total_billed, pos.total_paid::text AS total_paid,
             pos.invoice_count, pos.receivable::text AS receivable, pos.credit_balance::text AS credit_balance,
             pos.deposit_balance::text AS deposit_balance, pos.overdue::text AS overdue
        FROM (${customerPositionsSql()}) pos
        JOIN customers ON customers.id = pos.customer_id
       WHERE true ${custFilter} ${restrict}
       ORDER BY customers.id`);
    return rows.rows.map((r) => ({
      customerId: r.customer_id,
      totalBilled: Number(r.total_billed),
      totalPaid: Number(r.total_paid),
      invoiceCount: Number(r.invoice_count),
      receivable: Number(r.receivable),
      creditBalance: Number(r.credit_balance),
      depositBalance: Number(r.deposit_balance),
      overdue: Number(r.overdue),
    }));
  },

  /**
   * Every event that moved one of the three components for this customer, in
   * chronology: business date, then the timestamp the event was recorded,
   * then a kind rank for exact ties, then id. An allocation's business date
   * is the date of the journal it posted; an allocation made at receipt time
   * carries the receipt's date and timestamp, an application made at a
   * note's issue carries the note's. A back-dated event sorts by its business
   * date — the statement shows the books as dated, not as typed.
   */
  async events(customerId: number | null, opts: { upTo?: string } = {}): Promise<StatementEventRow[]> {
    const rows = await db.execute<{
      kind: StatementEventKind; date: string; ts: string; rank: number; id: number; document_number: string; reference: string | null;
      description: string; amount: string; receivable_delta: string; credit_delta: string; deposit_delta: string;
      invoice_id: number | null; payment_id: number | null; credit_note_id: number | null; allocation_id: number | null; refund_id: number | null; journal_entry_id: number | null;
    }>(sql`
      SELECT * FROM (
        -- issued invoices and debit notes: the receivable rises by the total
        SELECT CASE WHEN i.document_type = 'debit_note' THEN 'debit_note' ELSE 'invoice' END AS kind,
               i.date::date::text AS date, coalesce(i.issued_at, i.created_at) AS ts, 0 AS rank, i.id,
               i.invoice_number AS document_number, NULL::text AS reference,
               CASE WHEN i.document_type = 'debit_note' THEN 'Debit note issued' ELSE 'Invoice issued' END AS description,
               i.total::numeric AS amount, i.total::numeric AS receivable_delta, 0::numeric AS credit_delta, 0::numeric AS deposit_delta,
               i.id AS invoice_id, NULL::int AS payment_id, NULL::int AS credit_note_id, NULL::int AS allocation_id, NULL::int AS refund_id, NULL::int AS journal_entry_id
          FROM invoices i
         WHERE ${customerIs("i.customer_id", customerId)} AND i.document_type <> 'credit_note' AND ${RECEIVABLE_DOC} AND ${IN_BOOKS} AND ${scopedCo("i")}
        UNION ALL
        -- AP-2: an issued advance tax invoice declares VAT on the deposit; nothing moves (the deposit stays until it is applied)
        SELECT 'advance_invoice', i.date::date::text, coalesce(i.issued_at, i.created_at), 1, i.id,
               i.invoice_number, 'RCPT-' || i.advance_payment_id::text,
               'Advance tax invoice issued for receipt RCPT-' || i.advance_payment_id::text || ' (VAT ' || i.vat_amount::text || ')',
               i.total::numeric, 0, 0, 0,
               i.id, i.advance_payment_id, NULL, NULL, NULL, NULL
          FROM invoices i
         WHERE ${customerIs("i.customer_id", customerId)} AND i.document_type = 'advance_invoice' AND ${IN_BOOKS} AND ${scopedCo("i")}
        UNION ALL
        -- AP-3: an issued credit note against a 386 returns the advance's VAT to the deposit; nothing moves (the cash stays the receipt's deposit until refunded)
        SELECT 'advance_credit_note', i.date::date::text, coalesce(i.issued_at, i.created_at), 1, i.id,
               i.invoice_number, o.invoice_number,
               'Advance tax invoice ' || coalesce(o.invoice_number, '') || ' credited (VAT ' || i.vat_amount::text || ' back on the deposit): ' || coalesce(i.note_reason, ''),
               i.total::numeric, 0, 0, 0,
               i.id, o.advance_payment_id, NULL, NULL, NULL, NULL
          FROM invoices i
          LEFT JOIN invoices o ON o.id = i.original_invoice_id
         WHERE ${customerIs("i.customer_id", customerId)} AND i.document_type = 'advance_credit_note' AND ${IN_BOOKS} AND ${scopedCo("i")}
        UNION ALL
        -- 2026-09-22: a bad-debt write-off with Art. 40(7) relief takes the unpaid consideration OFF the receivable (nothing is owed by the customer any more; the VAT is relieved in the return)
        SELECT 'bad_debt_write_off', i.bad_debt_relief_claimed_on, i.created_at, 4, i.id,
               i.invoice_number, NULL::text,
               'Written off as a bad debt (VAT relief ' || coalesce(i.bad_debt_relief_vat_amount::text, '0') || ' claimed, Art. 40(7))',
               i.written_off_amount::numeric, -i.written_off_amount::numeric, 0, 0,
               i.id, NULL, NULL, NULL, NULL, i.bad_debt_relief_journal_entry_id
          FROM invoices i
         WHERE ${customerIs("i.customer_id", customerId)} AND i.written_off_amount::numeric > 0 AND i.bad_debt_relief_source = 'recorded' AND ${IN_BOOKS} AND ${scopedCo("i")}
        UNION ALL
        -- 2026-09-22: an Art. 40(9) recovery invoice declares the VAT payable again on consideration received; nothing moves on the statement (the cash arrived as a receipt and was applied)
        SELECT 'recovery_invoice', i.date::date::text, coalesce(i.issued_at, i.created_at), 1, i.id,
               i.invoice_number, o.invoice_number,
               'Tax invoice under Art. 40(9) for ' || i.total::text || ' recovered on ' || coalesce(o.invoice_number, '') || ' (VAT ' || i.vat_amount::text || ' payable again)',
               i.total::numeric, 0, 0, 0,
               i.id, i.recovery_payment_id, NULL, NULL, NULL, NULL
          FROM invoices i
          LEFT JOIN invoices o ON o.id = i.recovers_invoice_id
         WHERE ${customerIs("i.customer_id", customerId)} AND i.document_type = 'recovery_invoice' AND ${IN_BOOKS} AND ${scopedCo("i")}
        UNION ALL
        -- issued credit notes: the credit balance rises by the note; its application is its own line
        SELECT 'credit_note', i.date::date::text, coalesce(i.issued_at, i.created_at), 1, i.id,
               i.invoice_number, o.invoice_number,
               'Credit note issued' || CASE WHEN o.invoice_number IS NOT NULL THEN ' against ' || o.invoice_number ELSE '' END,
               i.total::numeric, 0, i.total::numeric, 0,
               NULL, NULL, i.id, NULL, NULL, NULL
          FROM invoices i
          LEFT JOIN invoices o ON o.id = i.original_invoice_id
         WHERE ${customerIs("i.customer_id", customerId)} AND i.document_type = 'credit_note' AND ${IN_BOOKS} AND ${scopedCo("i")}
        UNION ALL
        -- receipts: money in raises the deposit balance until it is allocated
        SELECT 'receipt', p.paid_at::text, p.created_at, 2, p.id,
               'RCPT-' || p.id::text, p.reference,
               'Payment received' || CASE WHEN p.method IS NOT NULL THEN ' (' || p.method || ')' ELSE '' END,
               p.amount::numeric, 0, 0, p.amount::numeric,
               NULL, p.id, NULL, NULL, NULL, p.journal_entry_id
          FROM payments p
         WHERE ${customerIs("p.customer_id", customerId)} AND p.direction = 'in' AND ${RECEIPT_LIVE} AND ${scopedCo("p")}
        UNION ALL
        -- a receipt allocated to an invoice: receivable and deposit both fall.
        -- Allocated AT receipt (no journal of its own) it carries the receipt's
        -- date and timestamp, so it follows its receipt exactly.
        SELECT 'allocation', coalesce(je.date::date, p.paid_at::date)::text, CASE WHEN a.journal_entry_id IS NULL THEN p.created_at ELSE a.created_at END, 4, a.id,
               i.invoice_number, 'RCPT-' || p.id::text,
               CASE WHEN i.document_type = 'recovery_invoice' THEN 'Receipt RCPT-' || p.id::text || ' applied to the recovery declared on ' || i.invoice_number || ' (Art. 40(9))'
                    ELSE 'Receipt RCPT-' || p.id::text || ' allocated to ' || i.invoice_number END,
               -- 2026-09-22: an allocation to an Art. 40(9) recovery invoice applies the deposit to a document that never carried a receivable (the write-off took it off) — the deposit falls, the receivable does not
               a.amount::numeric, CASE WHEN i.document_type = 'recovery_invoice' THEN 0 ELSE -a.amount::numeric END, 0, -a.amount::numeric,
               i.id, p.id, NULL, a.id, NULL, a.journal_entry_id
          FROM payment_allocations a
          JOIN payments p ON p.id = a.payment_id
          JOIN invoices i ON i.id = a.invoice_id
          LEFT JOIN journal_entries je ON je.id = a.journal_entry_id
         WHERE ${customerIs("p.customer_id", customerId)} AND p.direction = 'in' AND ${RECEIPT_LIVE} AND ${scopedCo("p")}
        UNION ALL
        -- a credit note applied to an invoice: receivable and credit balance both fall.
        -- Applied AT issue (the note's own GL entry) it carries the note's
        -- timestamp, so it follows the note's issue line exactly.
        SELECT 'credit_application', coalesce(je.date::date, (a.created_at AT TIME ZONE 'Asia/Riyadh')::date)::text,
               CASE WHEN je.entry_number = 'GL-' || n.invoice_number THEN coalesce(n.issued_at, n.created_at) ELSE a.created_at END, 3, a.id,
               i.invoice_number, n.invoice_number,
               'Credit note ' || n.invoice_number || ' applied to ' || i.invoice_number,
               a.amount::numeric, -a.amount::numeric, -a.amount::numeric, 0,
               i.id, NULL, n.id, a.id, NULL, a.journal_entry_id
          FROM payment_allocations a
          JOIN invoices n ON n.id = a.credit_note_id
          JOIN invoices i ON i.id = a.invoice_id
          LEFT JOIN journal_entries je ON je.id = a.journal_entry_id
         WHERE ${customerIs("n.customer_id", customerId)} AND ${scopedCo("n")}
        UNION ALL
        -- an unallocation supersedes an allocation: its deltas come back
        SELECT 'unallocation', coalesce(je.date::date, (r.created_at AT TIME ZONE 'Asia/Riyadh')::date)::text, r.created_at, 5, r.id,
               i.invoice_number, coalesce('RCPT-' || a.payment_id::text, n.invoice_number),
               'Unallocated from ' || i.invoice_number || ': ' || r.reason,
               r.amount::numeric, r.amount::numeric,
               CASE WHEN a.credit_note_id IS NOT NULL THEN r.amount::numeric ELSE 0 END,
               CASE WHEN a.payment_id IS NOT NULL THEN r.amount::numeric ELSE 0 END,
               i.id, a.payment_id, a.credit_note_id, a.id, NULL, r.journal_entry_id
          FROM payment_allocation_reversals r
          JOIN payment_allocations a ON a.id = r.allocation_id
          JOIN invoices i ON i.id = a.invoice_id
          LEFT JOIN payments p ON p.id = a.payment_id
          LEFT JOIN invoices n ON n.id = a.credit_note_id
          LEFT JOIN journal_entries je ON je.id = r.journal_entry_id
         WHERE ${customerIs("coalesce(p.customer_id, n.customer_id)", customerId)} AND ${scopedCo("i")}
        UNION ALL
        -- a refund pays a liability out: deposit or credit balance falls
        SELECT 'refund', f.refunded_at::text, f.created_at, 6, f.id,
               'REFUND-' || f.id::text, coalesce(f.reference, CASE WHEN f.payment_id IS NOT NULL THEN 'RCPT-' || f.payment_id::text ELSE n.invoice_number END),
               CASE WHEN f.origin = 'deposit' THEN 'Deposit refunded' ELSE 'Credit note ' || coalesce(n.invoice_number, '') || ' refunded' END || ': ' || f.reason,
               f.amount::numeric, 0,
               CASE WHEN f.origin = 'credit_note' THEN -f.amount::numeric ELSE 0 END,
               CASE WHEN f.origin = 'deposit' THEN -f.amount::numeric ELSE 0 END,
               NULL, f.payment_id, f.credit_note_id, NULL, f.id, f.journal_entry_id
          FROM customer_refunds f
          LEFT JOIN invoices n ON n.id = f.credit_note_id
         WHERE ${customerIs("f.customer_id", customerId)} AND ${scopedCo("f")}
      ) e
      ${opts.upTo ? sql`WHERE e.date::date <= ${opts.upTo}::date` : sql``}
      ORDER BY e.date::date, e.ts, e.rank, e.id`);
    return rows.rows.map((r) => ({
      kind: r.kind,
      date: String(r.date).slice(0, 10),
      ts: new Date(r.ts).toISOString(),
      rank: r.rank,
      id: r.id,
      documentNumber: r.document_number,
      reference: r.reference,
      description: r.description,
      amount: Number(r.amount),
      receivableDelta: Number(r.receivable_delta),
      creditDelta: Number(r.credit_delta),
      depositDelta: Number(r.deposit_delta),
      invoiceId: r.invoice_id,
      paymentId: r.payment_id,
      creditNoteId: r.credit_note_id,
      allocationId: r.allocation_id,
      refundId: r.refund_id,
      journalEntryId: r.journal_entry_id,
    }));
  },
};
