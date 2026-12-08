/**
 * 🔴 AR-4 (owner, 2026-12-07b Part 3; decisions 2026-12-08b) — a note is of the TYPE its original was issued as.
 *
 * A credit or debit note "is either based on a Tax Invoice or a Simplified Tax Invoice and is subject to the same
 * issuing requirements as the type of invoice on which it is based" (XML Implementation Standard; VAT Implementing
 * Regulations Art. 54(4): «وبحسب طبيعة الفاتورة الضريبية المتعلقة بتلك الإشعارات»). The type decides the note's
 * InvoiceTypeCode name, whether it is CLEARED or REPORTED, and the buyer fields a standard document must state.
 *
 * It was computed from the NOTE's own buyer — the customer at the note's issue — so a VAT number added or removed after
 * the original made the note the other type. It is now read from the ORIGINAL's issued record, never recomputed from
 * the customer's current data. Which record proves the type is OUR design (the sources name none), in this order:
 *
 *   1. the original's e-invoice document (`einvoice_documents.flow`: clearance → standard, reporting → simplified) —
 *      the record of what was actually submitted to ZATCA;
 *   2. the buyer captured at the original's issue (`invoices.issued_buyer`, 0133): a VAT number → standard, none (or no
 *      buyer) → simplified — the very value the original's issue decided its type from (`subtypeFor`);
 *   3. an OPENING original: what the migration recorded about the previous solution's document
 *      (`opening_einvoicing_status`: cleared → standard, reported → simplified).
 *
 * Nothing states the type of an opening original issued before e-invoicing (`pre_einvoicing`, AR-4-Q1), or of an
 * in-system original issued before 0133 with no e-invoice document: those return `subtype: null`, and an onboarded
 * company's note against one is refused in words (creditNotes.ts `assertNoteTypeForZatca`).
 */
import { einvoiceDocumentsRepository } from "../../repositories/einvoiceDocuments.repository";
import { subtypeFor } from "./einvoiceInput.assembler";
import type { EInvoiceSubtype } from "./types";

/** The original's columns the type is read from. */
export interface OriginalIssueRecord {
  id: number;
  isOpening: boolean;
  openingEinvoicingStatus: string | null;
  partiesCapturedAt: Date | null;
  issuedBuyer: unknown;
}

export type OriginalIssuedType =
  | { subtype: EInvoiceSubtype; record: "einvoice_document" | "issued_buyer" | "opening_status" }
  | { subtype: null; record: "pre_einvoicing" | "none" };

export async function originalIssuedType(original: OriginalIssueRecord): Promise<OriginalIssuedType> {
  const doc = await einvoiceDocumentsRepository.findByInvoice(original.id);
  if (doc) {
    if (doc.flow === "clearance") return { subtype: "standard", record: "einvoice_document" };
    if (doc.flow === "reporting") return { subtype: "simplified", record: "einvoice_document" };
    // fail closed: a flow this code does not know is not read as either type
    throw new Error(`invoice ${original.id}: its e-invoice document has flow '${doc.flow}', which states no invoice type`);
  }
  if (original.partiesCapturedAt != null) {
    const buyer = original.issuedBuyer as { vatNumber?: string | null } | null;
    return { subtype: subtypeFor(buyer?.vatNumber), record: "issued_buyer" };
  }
  if (original.isOpening) {
    if (original.openingEinvoicingStatus === "cleared") return { subtype: "standard", record: "opening_status" };
    if (original.openingEinvoicingStatus === "reported") return { subtype: "simplified", record: "opening_status" };
    if (original.openingEinvoicingStatus === "pre_einvoicing") return { subtype: null, record: "pre_einvoicing" };
  }
  return { subtype: null, record: "none" };
}
