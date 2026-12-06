/**
 * 🔴 OVERDUE, ONE DEFINITION — an issued receivable document past its due date (its own date when it has none) that
 * still owes something. Read by the invoice list (`status=overdue` and its totals) and, since 19C B1 (#22/#24), by every
 * customer's position (`overdue`, the part of `receivable` that is past due), so the two cannot disagree. A raw-SQL
 * form over `alias`, as `openingReversal.ts` does for its rules; its own module, because it reads INVOICE amounts only.
 *
 * AP-2: an advance tax invoice (386) is never receivable — never overdue, never outstanding. Not-yet-issued documents
 * cannot be overdue (the zero-movement standard), and a fully-paid one is not outstanding. Policy C: a reversed opening
 * item is history, never overdue — stated here too, so the rule holds whoever reads it (both readers also exclude it).
 */
import { sql, type SQL } from "drizzle-orm";
import { invoiceNotReversedSql } from "./openingReversal";

export const invoiceOverdueSql = (alias: string): SQL => {
  const a = sql.raw(alias);
  return sql`(
  COALESCE(NULLIF(${a}.due_date, ''), ${a}.date)::date < CURRENT_DATE
  AND ${a}.status NOT IN ('draft','submitted','rejected','paid')
  AND ${a}.document_type NOT IN ('credit_note','advance_invoice','advance_credit_note','recovery_invoice')
  AND (${a}.total::numeric - COALESCE(${a}.paid_amount::numeric, 0) - ${a}.credited_amount::numeric - ${a}.written_off_amount::numeric) > 0
  AND ${invoiceNotReversedSql(alias)}
)`;
};
