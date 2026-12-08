/**
 * Load a ZATCA document model from REAL ledger rows (M12.1b).
 *
 * ── Why this did not exist before ───────────────────────────────────────────
 * `assembleEInvoiceInput` is a pure row→model mapper, and until now its ONLY
 * callers were tests using hand-built fixtures. Nothing in the product ever fed
 * it a database row, because issuance never wrote `icv`/`zatca_uuid` and the
 * assembler rejects a row without them — so the whole Phase-2 pipeline was
 * unreachable from real data.
 *
 * M12.1b assigns ICV/UUID at issuance, which makes this loader possible. It is
 * the seam the outbox (M12.6) and clearance/reporting will call.
 *
 * It resolves the note→original reference from the FK, so the ZATCA
 * `cac:BillingReference` always names the row it actually points at.
 */
import { BusinessRuleError, NotFoundError } from "../../lib/errors";
import { invoicesRepository } from "../../repositories/invoices.repository";
import { companiesRepository } from "../../repositories/companies.repository";
import { customersRepository } from "../../repositories/customers.repository";
import { assembleEInvoiceInput } from "./einvoiceInput.assembler";
import { advanceInvoicesRepository } from "../../repositories/advanceInvoices.repository";
import { paymentsRepository } from "../../repositories/payments.repository";
import { migrationCorrectionService } from "../migrationCorrection.service";
import { originalIssuedType } from "./noteIssuedType";
import type { EInvoiceInput } from "./types";

/**
 * Build the ZATCA document model for an ISSUED invoice, credit note or debit note.
 *
 * 🔴 `previousInvoiceHash` is a REQUIRED PARAMETER, not something this function
 * looks up (M12.8). It used to call `zatcaPreviousInvoiceHash` itself, which put
 * the chain-head read wherever the loader happened to be called — outside the
 * per-company sequence lock, and therefore outside the critical section that
 * makes the chain safe. Reading the head and writing the next document's hash is
 * read-then-write; if those straddle the lock boundary, two documents can claim
 * the same predecessor and FORK THE CHAIN.
 *
 * Passing it in makes the requirement type-enforced: a caller must already hold
 * a value, and the only production caller obtains it under
 * `invoicesRepository.lockCompanySequence`. Pass `null` for the first document
 * in a company's chain and the assembler substitutes ZATCA's genesis constant.
 */
export async function loadEInvoiceInput(
  invoiceId: number,
  previousInvoiceHash: string | null,
): Promise<EInvoiceInput> {
  const [invoice] = await invoicesRepository.findById(invoiceId);
  if (!invoice) throw new NotFoundError("Invoice not found");
  // 🔴 G50 (PR C): the seller the document states is the one the issuing write STAMPED on the invoice
  // (G31, 0121) — never a second, live read of the company. Issuance reads the company to stamp it and
  // does not lock it, so a rename committed between the issuing write and this load made the signed XML
  // and its QR name one seller while the stamp named another (reproduced on main).
  if (!invoice.sellerName || !invoice.sellerVatNumber) {
    throw new BusinessRuleError(422, { error: `Invoice ${invoice.invoiceNumber} carries no issued seller identity, so its e-invoice document cannot be built.`, code: "missing_issued_seller" });
  }

  const [items, company] = await Promise.all([
    invoicesRepository.itemsByInvoice(invoiceId),
    companiesRepository.findById(invoice.companyId),
  ]);
  if (!company) throw new NotFoundError("Company not found");

  const customer = invoice.customerId
    ? (await customersRepository.findById(invoice.customerId))[0] ?? null
    : null;
  // 🔴 Phase 18 audit A10 (2026-11-09) — G50's sibling. Every party field the document states comes from the capture
  // the issuing write took (G32's issued_seller / issued_buyer, 0133; widened by 0156 to every field used below), never
  // from a second read of the company or customer: an edit committed between the issuing write and this load made the
  // signed XML disagree with the invoice's own capture (reproduced on main). The live rows are read only for a document
  // issued before its capture held a field — before 0133 (no capture) or between 0133 and 0156 (no additional number,
  // province, country or national id); a field the capture holds is always the capture's, null included.
  const sellerCapture = (invoice.issuedSeller ?? null) as Record<string, unknown> | null;
  const buyerCapture = (invoice.issuedBuyer ?? null) as Record<string, unknown> | null;
  const captured = <T,>(capture: Record<string, unknown> | null, key: string, live: T): T =>
    capture != null && Object.prototype.hasOwnProperty.call(capture, key) ? (capture[key] as T) : live;

  // The note's original — the FK, resolved to the row, so the billing reference
  // can never name a document that does not exist. 2026-09-22: an OPENING
  // original is named by the previous system's own number (the staging row's
  // document_number — the number ZATCA knows it by), never by its ledger
  // OPEN-… number; the gate in creditNotes.ts made sure that identity exists.
  const originalRow = invoice.originalInvoiceId
    ? (await invoicesRepository.findById(invoice.originalInvoiceId))[0] ?? null
    : null;
  // 🔴 AR-4: and the type the original was ISSUED as, read from its issued record (noteIssuedType.ts) — the note's
  // type. A note whose original's type no record states is refused at approval, in words, before this runs; this
  // refuses it again rather than build the document as either type.
  const originalType = originalRow ? await originalIssuedType(originalRow) : null;
  if (originalRow && originalType?.subtype == null) {
    throw new BusinessRuleError(422, {
      error: `No record states whether ${originalRow.invoiceNumber} was issued as a standard or a simplified tax invoice (${originalType?.record}), so a note of it cannot be built as either.`,
      code: "note_original_type_unknown",
    });
  }
  const original = originalRow
    ? {
        invoiceNumber: originalRow.isOpening ? (await migrationCorrectionService.noteEligibility(originalRow).then((e) => (e.eligible ? e.referenceNumber : originalRow.invoiceNumber))) : originalRow.invoiceNumber,
        issuedAs: originalType!.subtype!,
      }
    : null;

  // AP-2: the final invoice's prepayment adjustment rows, each with the
  // advance tax invoice ROW it adjusts — the XML's DocumentReference names
  // what the FK points at, never a stored string.
  const prepayments = (await advanceInvoicesRepository.prepaymentsOfInvoice(invoiceId)).map(({ row, advance }) => ({
    advance: { invoiceNumber: advance.invoiceNumber, zatcaUuid: advance.zatcaUuid, issuedAt: advance.issuedAt },
    taxableAmount: row.taxableAmount,
    taxAmount: row.taxAmount,
    taxCategoryCode: row.taxCategoryCode,
    vatRate: row.vatRate,
  }));

  // Art. 40(9): the receivable a recovery invoice recovers, and the payment whose date is its supply date (KSA-5).
  const recovered = invoice.recoversInvoiceId ? (await invoicesRepository.findById(invoice.recoversInvoiceId))[0] ?? null : null;
  const recoveryPayment = invoice.documentType === "recovery_invoice" && invoice.recoveryPaymentId ? (await paymentsRepository.findPaymentById(invoice.recoveryPaymentId))[0] ?? null : null;
  const advancePayment = invoice.documentType === "advance_invoice" && invoice.advancePaymentId ? (await paymentsRepository.findPaymentById(invoice.advancePaymentId))[0] ?? null : null;

  return assembleEInvoiceInput({
    invoice: {
      invoiceNumber: invoice.invoiceNumber,
      zatcaUuid: invoice.zatcaUuid,
      icv: invoice.icv,
      issuedAt: invoice.issuedAt,
      documentType: invoice.documentType,
      currency: invoice.currency,
      subtotal: invoice.subtotal,
      vatAmount: invoice.vatAmount,
      discount: invoice.discount,
      total: invoice.total,
      paidAmount: invoice.paidAmount,
      notes: invoice.notes,
      noteReason: invoice.noteReason,
      // KSA-5: the tax point precedes issuance on a 386 (the receipt date) and on an Art. 40(9) invoice (the payment date).
      supplyDate: advancePayment?.paidAt ?? recoveryPayment?.paidAt ?? null,
    },
    originalInvoice: original ? { invoiceNumber: original.invoiceNumber, issuedAs: original.issuedAs } : null,
    recoveredInvoice: recovered ? { invoiceNumber: recovered.invoiceNumber, badDebtReliefClaimedOn: recovered.badDebtReliefClaimedOn ?? null } : null,
    prepayments,
    items: items.map((it) => ({
      description: it.description,
      quantity: it.quantity,
      unitPrice: it.unitPrice,
      vatRate: it.vatRate,
      vatAmount: it.vatAmount,
      discount: it.discount,
      total: it.total,
      unitCode: it.unitCode,
      taxCategoryCode: it.taxCategoryCode,
      taxExemptionReasonCode: it.taxExemptionReasonCode,
      taxExemptionReasonText: it.taxExemptionReasonText,
    })),
    company: {
      name: invoice.sellerName,
      vatNumber: invoice.sellerVatNumber,
      crNumber: captured(sellerCapture, "crNumber", company.crNumber),
      buildingNumber: captured(sellerCapture, "buildingNumber", company.buildingNumber),
      street: captured(sellerCapture, "street", company.street),
      district: captured(sellerCapture, "district", company.district),
      city: captured(sellerCapture, "city", company.city),
      postalCode: captured(sellerCapture, "postalCode", company.postalCode),
      additionalNumber: captured(sellerCapture, "additionalNumber", company.additionalNumber),
    },
    customer: customer
      ? {
          name: captured(buyerCapture, "name", customer.name),
          taxNumber: captured(buyerCapture, "vatNumber", customer.taxNumber),
          crNumber: captured(buyerCapture, "crNumber", customer.crNumber),
          buildingNumber: captured(buyerCapture, "buildingNumber", customer.buildingNumber),
          street: captured(buyerCapture, "street", customer.street),
          district: captured(buyerCapture, "district", customer.district),
          city: captured(buyerCapture, "city", customer.city),
          postalCode: captured(buyerCapture, "postalCode", customer.postalCode),
          additionalNumber: captured(buyerCapture, "additionalNumber", customer.additionalNumber),
          province: captured(buyerCapture, "province", customer.province),
          country: captured(buyerCapture, "country", customer.country),
          nationalId: captured(buyerCapture, "nationalId", customer.nationalId),
        }
      : null,
    /**
     * 🔴 THE ZATCA PIH — deliberately NOT `invoices.previous_hash`.
     *
     * `invoices.invoice_hash` / `previous_hash` hold the HOMEGROWN chain
     * (hex SHA-256 of a pipe-joined string, genesis `"GENESIS"`). ZATCA's PIH is
     * the base64 SHA-256 of the canonical XML. They share nothing — the landmine
     * recorded in CLAUDE.md.
     *
     * Feeding the legacy value here fails LOUDLY on the first document of a
     * chain (`'GENESIS' is not a valid value for 'base64Binary'` — an XSD
     * rejection, found exactly this way) and, worse, SILENTLY afterwards: a
     * 64-character hex string is accidentally well-formed base64, so ZATCA
     * accepts a PIH that means nothing.
     *
     * The real ZATCA chain lives in `einvoice_documents`. It is resolved by the
     * caller under the per-company sequence lock — see this function's contract.
     */
    previousInvoiceHash,
  });
}
