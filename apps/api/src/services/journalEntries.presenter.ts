/**
 * Journal-entry presenter — the single place a JE (+ its lines) is shaped into
 * the API/audit response object. Extracted from the service so both the service
 * and the approval adapter share one shape without a circular import.
 */
import type { journalEntriesTable, journalEntryLinesTable } from "@workspace/db";

type JournalEntry = typeof journalEntriesTable.$inferSelect;
type JournalEntryLine = typeof journalEntryLinesTable.$inferSelect;

const toNum = (v: unknown) => (v != null ? Number(v) : 0);

/**
 * `textOrigin` (review follow-up, 2026-11-24): where the entry's texts came from, served beside them on the reads that
 * pass it (the list and the detail) — `bank_narrative` applies per row by it. A response without it is treated as bank
 * text by the response seam (the safe error).
 */
export function buildJEOut(je: JournalEntry, lines?: JournalEntryLine[], textOrigin?: string) {
  const origin = textOrigin ? { textOrigin } : {};
  return {
    id: je.id,
    entryNumber: je.entryNumber,
    date: je.date,
    description: je.description,
    ...origin,
    reference: je.reference,
    status: je.status,
    reversalOf: je.reversalOf,
    // 19C #4: what wrote the entry (T1d) — the tag the list's `source` filter reads
    sourceType: je.sourceType,
    notes: je.notes,
    // H-18 (DR-15): a correction's attribution (null on every entry that is not a mirror)
    correctionKind: je.correctionKind ?? null,
    originFiscalYearStart: je.originFiscalYearStart == null ? null : String(je.originFiscalYearStart).slice(0, 10),
    originFiscalYearEnd: je.originFiscalYearEnd == null ? null : String(je.originFiscalYearEnd).slice(0, 10),
    originAuthorisedOn: je.originAuthorisedOn == null ? null : String(je.originAuthorisedOn).slice(0, 10),
    originAuthorisedBy: je.originAuthorisedBy ?? null,
    originVatFilingReference: je.originVatFilingReference ?? null,
    postedAt: je.postedAt?.toISOString() ?? null,
    createdAt: je.createdAt.toISOString(),
    totalDebit: (lines ?? []).reduce((s, l) => s + toNum(l.debitAmount), 0),
    totalCredit: (lines ?? []).reduce((s, l) => s + toNum(l.creditAmount), 0),
    lines: (lines ?? []).map((l) => ({
      id: l.id,
      journalEntryId: l.journalEntryId,
      ...origin,
      accountId: l.accountId,
      accountName: l.accountName,
      description: l.description,
      debitAmount: toNum(l.debitAmount),
      creditAmount: toNum(l.creditAmount),
      // N3 — who a control-account line is with (null on non-AR/AP lines and pre-N3 rows).
      partyType: l.partyType ?? null,
      customerId: l.customerId ?? null,
      vendorId: l.vendorId ?? null,
      // owner A20 — the stated reason a line names no party (null where it names one, or none was stated)
      partyNoneReason: l.partyNoneReason ?? null,
    })),
  };
}

export type JournalEntryOut = ReturnType<typeof buildJEOut>;
