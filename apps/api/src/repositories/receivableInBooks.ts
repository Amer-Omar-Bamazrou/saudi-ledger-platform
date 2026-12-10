/**
 * Batch 1C — Issue 1: the query-side forms of `@workspace/shared`
 * `isReceivableInBooks` (the ONE definition; read its header). Consumed by
 * the review queue's settlement candidates (`invoices.repository.ts`
 * `openForSettlement`) and by `scripts/ledgerInvariants.ts`.
 */
import { invoicesTable } from "@workspace/db";
import { and, eq, inArray, type SQL } from "drizzle-orm";
import { INVOICE_IN_BOOKS_STATUSES } from "@workspace/shared";
import { invoiceNotReversed, INVOICE_NOT_REVERSED_TEXT } from "./openingReversal";
import { invoiceNotSuperseded, INVOICE_NOT_SUPERSEDED_TEXT } from "./invoiceSuperseded";

/** Phase 18 H-4, DR-36: a debit note is a receivable too. Read by both forms below. */
const RECEIVABLE_DOCUMENT_TYPES = ["invoice", "debit_note"] as const;

/** Drizzle form — an invoice row that is a receivable in the books (outstanding NOT included; the caller adds its own tolerance). */
export const receivableInBooks = (): SQL =>
  and(
    inArray(invoicesTable.documentType, [...RECEIVABLE_DOCUMENT_TYPES]),
    inArray(invoicesTable.status, [...INVOICE_IN_BOOKS_STATUSES]),
    invoiceNotReversed(),
    invoiceNotSuperseded(), // Phase 18: a rejected invoice whose correction is issued owes nothing; the correction does
  ) as SQL;

/**
 * Plain-string form of `receivableInBooks()`, for scripts that build SQL as text over `invoices` aliased `alias`
 * (the AR-to-GL tie in `scripts/ledgerInvariants.ts`). The same four conditions, from the same constants and the
 * same predicate files; `tests/ledger-invariants-ar-receivable-definition.test.ts` holds the two forms to the same
 * rows over the whole table.
 */
export const RECEIVABLE_IN_BOOKS_TEXT = (alias: string) =>
  `${alias}.document_type IN (${RECEIVABLE_DOCUMENT_TYPES.map((t) => `'${t}'`).join(", ")})` +
  ` AND ${alias}.status IN (${INVOICE_IN_BOOKS_STATUSES.map((s) => `'${s}'`).join(", ")})` +
  ` AND ${INVOICE_NOT_REVERSED_TEXT(alias)} AND ${INVOICE_NOT_SUPERSEDED_TEXT(alias)}`;

/**
 * Plain-string form for the ledger invariants: the rows the INVOICE
 * invariants (outstanding never negative; the paid cache equals the
 * allocations) must hold on — every invoice this system ISSUED (it carries
 * a hash) OR migrated as an OPENING item (it never will). Reversed opening
 * rows stay IN this set on purpose: they are frozen, and a frozen row that
 * fails an invariant is a defect the sweep must still report.
 */
export const INVOICE_ISSUED_OR_OPENING_TEXT = (alias: string) =>
  `${alias}.document_type = 'invoice' AND (${alias}.invoice_hash IS NOT NULL OR ${alias}.is_opening)`;
