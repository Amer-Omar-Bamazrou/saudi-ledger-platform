/**
 * Assembles an {@link EInvoiceInput} from our domain rows (M12.2).
 *
 * This is the ONLY place that knows both our schema and the ZATCA document
 * model, which keeps `buildInvoiceXml` a pure function of plain data. The
 * mapping function itself is pure too — it takes rows, not ids — so the whole
 * translation can be unit-tested without a database.
 */
import { BusinessRuleError } from "../../lib/errors";
import { GENESIS_PIH } from "./ubl/buildInvoiceXml";
import { BUYER_IDENTIFIED_EXEMPTIONS, assertBuyerNationalIdForExemptions, usesBuyerIdentifiedExemption } from "./buyerNationalId";
import type {
  EInvoiceInput,
  EInvoiceLine,
  EInvoiceParty,
  EInvoiceSubtype,
  NationalAddress,
  PrepaymentAdjustmentLine,
  TaxCategoryCode,
  TaxSubtotal,
} from "./types";
import { splitIssuedAt } from "./issuedAt";

/**
 * Money → the exact string that goes on the wire (and gets signed).
 *
 * Guarded against silent IEEE-754 precision loss. `numeric(15,2)` in Postgres
 * exceeds JavaScript's exact-integer range (2^53), so a large enough total would
 * round on conversion — and because this string is what gets hashed and signed,
 * the resulting document would be internally consistent but WRONG, with no error
 * anywhere. Unreachable in practice (the bound is ~SAR 90 trillion) but the check
 * costs nothing and turns an invisible corruption into a loud failure.
 */
export function money(value: unknown): string {
  const n = Number(value ?? 0);
  if (!Number.isFinite(n)) {
    throw new BusinessRuleError(400, {
      error: `Invoice amount "${String(value)}" is not a finite number.`,
      code: "amount_not_finite",
    });
  }
  if (Math.abs(n) > Number.MAX_SAFE_INTEGER / 100) {
    throw new BusinessRuleError(400, {
      error:
        `Invoice amount ${n} is too large to represent exactly, so the value that would be ` +
        "signed could differ from the value stored. Split the invoice.",
      code: "amount_exceeds_safe_precision",
    });
  }
  return n.toFixed(2);
}

/** VAT percent, e.g. 15 → "15.00". */
function percent(value: unknown): string {
  return Number(value ?? 0).toFixed(2);
}

const VALID_CATEGORIES: readonly string[] = ["S", "Z", "E", "O"];

/**
 * Exemption codes ZATCA permits ONLY when the buyer is identified (BR-KSA-25 the name, BR-KSA-49 the Saudi national
 * ID as BT-46 scheme NAT). The rule and its format live in ./buyerNationalId.ts, shared with issuance.
 */

export interface AssembleRows {
  invoice: {
    invoiceNumber: string;
    zatcaUuid: string | null;
    icv: number | null;
    issuedAt: Date | null;
    documentType: string;
    currency: string | null;
    subtotal: unknown;
    vatAmount: unknown;
    discount: unknown;
    total: unknown;
    /** 🔴 NOT a document field. Kept on the row type for callers; the assembler never reads it (AP-2, G-Z-1). */
    paidAmount: unknown;
    notes: string | null;
    /** M12.1b — set on credit/debit notes only. */
    noteReason: string | null;
    /** 2026-09-22: the supply date (KSA-5) when the tax point precedes issuance — the receipt date on a 386, the payment date on an Art. 40(9) recovery invoice; null ⇒ issue date. */
    supplyDate?: string | null;
  };
  /**
   * AP-2 — the PREPAYMENT ADJUSTMENT rows of a final invoice: one per
   * advance tax invoice it adjusts, with that 386's identity (its number,
   * UUID and issuance instant — resolved from the ROW, never a stored
   * string) and the KSA-31…34 split copied from the 386. Empty or absent
   * for every other document.
   */
  /** 2026-09-22: the receivable an Art. 40(9) recovery invoice recovers — resolved from the FK row. */
  recoveredInvoice?: { invoiceNumber: string; badDebtReliefClaimedOn: string | null } | null;
  prepayments?: Array<{
    advance: { invoiceNumber: string; zatcaUuid: string | null; issuedAt: Date | null };
    taxableAmount: unknown;
    taxAmount: unknown;
    taxCategoryCode: string;
    vatRate: unknown;
  }>;
  /**
   * The document a note corrects (M12.1b). Resolved from
   * `invoices.original_invoice_id`; NULL for ordinary invoices.
   *
   * ZATCA's `cac:BillingReference` carries the original's NUMBER, but it is
   * derived from the referenced ROW here — a stored string could drift from the
   * document it names.
   *
   * 🔴 AR-4: `issuedAs` is the type the original was ISSUED as (noteIssuedType.ts), and a note takes it — never the
   * note's own buyer. Required, so a note's type cannot be left to a default.
   */
  originalInvoice?: { invoiceNumber: string; issuedAs: EInvoiceSubtype } | null;
  items: Array<{
    description: string;
    quantity: unknown;
    unitPrice: unknown;
    vatRate: unknown;
    vatAmount: unknown;
    discount: unknown;
    total: unknown;
    unitCode: string | null;
    taxCategoryCode: string | null;
    taxExemptionReasonCode: string | null;
    taxExemptionReasonText: string | null;
  }>;
  company: {
    name: string;
    vatNumber: string | null;
    crNumber: string | null;
    buildingNumber: string | null;
    street: string | null;
    district: string | null;
    city: string | null;
    postalCode: string | null;
    additionalNumber: string | null;
  };
  customer: {
    name: string;
    taxNumber: string | null;
    crNumber: string | null;
    buildingNumber: string | null;
    street: string | null;
    district: string | null;
    city: string | null;
    postalCode: string | null;
    additionalNumber: string | null;
    /** BR-KSA-10 requires this on the buyer of a STANDARD invoice. */
    province: string | null;
    country: string | null;
    /** BT-46 (scheme NAT) — required by BR-KSA-49 for VATEX-SA-EDU/HEA. */
    nationalId: string | null;
  } | null;
  previousInvoiceHash: string | null;
}

function addressOf(src: {
  buildingNumber: string | null;
  street: string | null;
  district: string | null;
  city: string | null;
  postalCode: string | null;
  additionalNumber: string | null;
  province?: string | null;
  country?: string | null;
}): NationalAddress {
  return {
    buildingNumber: src.buildingNumber,
    street: src.street,
    district: src.district,
    city: src.city,
    postalCode: src.postalCode,
    additionalNumber: src.additionalNumber,
    province: src.province ?? null,
    countryCode: src.country ?? "SA",
  };
}

/**
 * Standard (B2B) vs simplified (B2C) is decided by whether the BUYER is
 * VAT-registered — that is the substantive distinction ZATCA draws, and it also
 * decides clearance vs reporting. A buyer with a VAT number is a business.
 * 🔴 AR-4: for an invoice, at its issue. A NOTE takes the type its original was issued as (`originalInvoice.issuedAs`).
 */
export function subtypeFor(customerVatNumber: string | null | undefined): EInvoiceSubtype {
  return customerVatNumber ? "standard" : "simplified";
}

/**
 * Group lines into document-level tax subtotals, one bucket per
 * (category, percent). ZATCA validates the breakdown against the line sums.
 */
function buildSubtotals(lines: EInvoiceLine[]): TaxSubtotal[] {
  const buckets = new Map<string, TaxSubtotal>();
  for (const l of lines) {
    const key = `${l.taxCategory}|${l.taxPercent}`;
    const existing = buckets.get(key);
    if (existing) {
      existing.taxableAmount = money(Number(existing.taxableAmount) + Number(l.lineExtensionAmount));
      existing.taxAmount = money(Number(existing.taxAmount) + Number(l.taxAmount));
    } else {
      buckets.set(key, {
        taxableAmount: l.lineExtensionAmount,
        taxAmount: l.taxAmount,
        category: l.taxCategory,
        percent: l.taxPercent,
        exemptionReasonCode: l.taxExemptionReasonCode,
        exemptionReasonText: l.taxExemptionReasonText,
      });
    }
  }
  return [...buckets.values()];
}

/**
 * Map domain rows to the ZATCA document model.
 *
 * FAILS CLOSED on anything that would produce a legally-invalid document rather
 * than substituting a default — the M11.6 principle. In particular a line whose
 * `tax_category_code` is NULL (the ambiguous 0%-VAT case M12.1a deliberately
 * left unbackfilled) is rejected here with an actionable error instead of being
 * guessed at.
 */
export function assembleEInvoiceInput(rows: AssembleRows): EInvoiceInput {
  const { invoice, items, company, customer } = rows;

  if (!invoice.zatcaUuid) throw new BusinessRuleError(400, { error: "Invoice has no ZATCA UUID.", code: "missing_uuid" });
  if (invoice.icv == null) throw new BusinessRuleError(400, { error: "Invoice has no ICV.", code: "missing_icv" });
  if (!invoice.issuedAt) throw new BusinessRuleError(400, { error: "Invoice has no issuance timestamp.", code: "missing_issued_at" });
  if (!company.vatNumber) {
    throw new BusinessRuleError(400, {
      error: "Your company's VAT registration number is required to issue an invoice.",
      code: "company_vat_missing",
    });
  }

  // ── Credit/debit notes (M12.1b) ─────────────────────────────────────────
  // BR-KSA-17 requires BOTH the original-document reference and the reason on
  // every note. The DB CHECK enforces this at write time; re-checked here
  // because this function is also reachable from directly-constructed rows.
  // AP-3: the credit note against an advance is a 381 like any credit note — BR-KSA-56 wants the billing reference (the 386's number), BR-KSA-17 the reason.
  const isNote = invoice.documentType === "credit_note" || invoice.documentType === "debit_note" || invoice.documentType === "advance_credit_note";
  if (isNote) {
    if (!rows.originalInvoice?.invoiceNumber) {
      throw new BusinessRuleError(400, {
        error: "A credit or debit note must reference the invoice it corrects (ZATCA rule BR-KSA-17).",
        code: "note_original_missing",
      });
    }
    if (!invoice.noteReason?.trim()) {
      throw new BusinessRuleError(400, {
        error: "A credit or debit note must state why it was issued (ZATCA rule BR-KSA-17).",
        code: "note_reason_missing",
      });
    }
    // 🔴 AR-4: a note of a standard original is a standard note, which states its buyer's VAT number. The approval of
    // an onboarded company refuses it first, in words (creditNotes.ts `assertNoteTypeForZatca`); this is the backstop.
    if (rows.originalInvoice.issuedAs === "standard" && !customer?.taxNumber?.trim()) {
      throw new BusinessRuleError(422, {
        error: `A note of a standard tax invoice must state the buyer's VAT number, and its buyer has none (original ${rows.originalInvoice.invoiceNumber}).`,
        code: "note_standard_buyer_vat_missing",
      });
    }
  } else if (rows.originalInvoice) {
    throw new BusinessRuleError(400, {
      error: "Only a credit or debit note may reference an original invoice.",
      code: "billing_reference_on_invoice",
    });
  }
  // Art. 40(9): the recovery invoice names the receivable it recovers (BG-3), and says so.
  const isRecovery = invoice.documentType === "recovery_invoice";
  if (isRecovery && !rows.recoveredInvoice?.invoiceNumber) {
    throw new BusinessRuleError(400, { error: "An Art. 40(9) recovery invoice must name the receivable it recovers.", code: "recovery_original_missing" });
  }
  if (isRecovery && !invoice.supplyDate) {
    throw new BusinessRuleError(400, { error: "An Art. 40(9) recovery invoice carries the recovery payment's date as its supply date.", code: "recovery_supply_date_missing" });
  }

  const lines: EInvoiceLine[] = items.map((it, i) => {
    const category = it.taxCategoryCode;
    if (!category || !VALID_CATEGORIES.includes(category)) {
      // The ambiguous 0%-VAT case: zero-rated and exempt are different tax
      // treatments and the data does not distinguish them. Demand an answer.
      throw new BusinessRuleError(400, {
        error:
          `Line ${i + 1} ("${it.description}") has no VAT tax category. ` +
          "Set it to S (standard), Z (zero-rated), E (exempt) or O (out of scope) before issuing.",
        code: "line_tax_category_missing",
      });
    }
    const cat = category as TaxCategoryCode;
    if (cat !== "S" && !it.taxExemptionReasonCode && !it.taxExemptionReasonText) {
      throw new BusinessRuleError(400, {
        error: `Line ${i + 1} ("${it.description}") is ${cat}-rated and needs a VAT exemption reason.`,
        code: "line_exemption_reason_missing",
      });
    }

    /**
     * 🔴 VATEX-SA-EDU / VATEX-SA-HEA require the buyer to be IDENTIFIED.
     *
     * Found in M12.4 by submitting one to ZATCA and reading the rejection:
     *   BR-KSA-49 — the buyer's other ID (BT-46) is mandatory and must be a
     *               national ID (BT-46-1 = NAT);
     *   BR-KSA-25 — the buyer NAME (BT-44) is mandatory.
     * So neither code can appear on an anonymous simplified (B2C) invoice.
     *
     * Enforced here, at the input boundary, with an actionable message — rather
     * than being discovered as an opaque ZATCA rejection after the document has
     * already consumed a sequence number.
     */
    if (BUYER_IDENTIFIED_EXEMPTIONS.includes(it.taxExemptionReasonCode ?? "")) {
      if (!customer?.name?.trim()) {
        throw new BusinessRuleError(400, {
          error:
            `Line ${i + 1} uses exemption ${it.taxExemptionReasonCode}, which ZATCA allows only when ` +
            "the buyer is identified: a buyer name is required (BR-KSA-25). It cannot be used on an " +
            "anonymous cash sale.",
          code: "exemption_requires_buyer_name",
        });
      }
      // BR-KSA-49: a Saudi national ID (10 digits starting with 1) — an iqama or a malformed value is refused by name
      assertBuyerNationalIdForExemptions([it], customer?.nationalId);
    }

    const net = Number(it.total ?? 0) - Number(it.vatAmount ?? 0);
    return {
      id: i + 1,
      name: it.description,
      quantity: String(Number(it.quantity ?? 1)),
      unitCode: it.unitCode ?? "PCE",
      unitPrice: money(it.unitPrice),
      lineExtensionAmount: money(net),
      discountAmount: money(it.discount),
      taxCategory: cat,
      taxPercent: percent(it.vatRate),
      taxAmount: money(it.vatAmount),
      lineTotalWithTax: money(it.total),
      taxExemptionReasonCode: it.taxExemptionReasonCode,
      taxExemptionReasonText: it.taxExemptionReasonText,
    };
  });

  const seller: EInvoiceParty = {
    legalName: company.name,
    vatNumber: company.vatNumber,
    identification: company.crNumber ? { schemeId: "CRN", value: company.crNumber } : null,
    address: addressOf(company),
  };

  const buyer: EInvoiceParty | null = customer
    ? {
        legalName: customer.name,
        vatNumber: customer.taxNumber,
        // 🔴 BR-KSA-49: on a private education or healthcare invoice the buyer's other ID (BT-46) IS the Saudi
        // national ID, scheme NAT — checked above, written here (it used to be checked and never written, so ZATCA
        // would have rejected the invoice it was checked for). Otherwise the CR number, when the buyer has one.
        identification: usesBuyerIdentifiedExemption(rows.items)
          ? { schemeId: "NAT", value: String(customer.nationalId).trim() }
          : customer.crNumber ? { schemeId: "CRN", value: customer.crNumber } : null,
        address: addressOf(customer),
      }
    : null;

  const documentType =
    invoice.documentType === "credit_note" || invoice.documentType === "debit_note" || invoice.documentType === "advance_invoice" || invoice.documentType === "advance_credit_note"
      ? (invoice.documentType as "credit_note" | "debit_note" | "advance_invoice" | "advance_credit_note")
      : invoice.documentType === "recovery_invoice"
        ? "recovery_invoice" // 2026-09-22: the Art. 40(9) tax invoice — a 388 that names the receivable it recovers
        : "invoice";

  /**
   * 🔴 AP-2 — BT-113 `PrepaidAmount` is computed from ADJUSTED ADVANCE TAX
   * INVOICES ONLY, never from `paid_amount` (G-Z-1: the old wiring read the
   * cash cache — 0.00 at every issuance so far, and the WRONG FACT had it
   * ever been non-zero; Guideline §8(c) populates BT-113 only when a
   * separate advance invoice was issued). One adjustment line per
   * (category, rate), consolidating the advances of that bucket, each
   * referenced by number / UUID / issue date / issue time / 386 (¶9.5).
   * Only a final invoice (388) carries them; the check that a note or a 386
   * never does lives at the write boundary (invoices.service).
   */
  const prepayments = rows.prepayments ?? [];
  if (prepayments.length > 0 && documentType !== "invoice") {
    throw new BusinessRuleError(400, { error: "Only a tax invoice (388) can adjust an advance tax invoice.", code: "prepayment_on_non_invoice" });
  }
  const adjustmentBuckets = new Map<string, PrepaymentAdjustmentLine>();
  for (const p of prepayments) {
    if (!p.advance.issuedAt) throw new BusinessRuleError(400, { error: `Advance tax invoice ${p.advance.invoiceNumber} has no issuance timestamp; it must be issued before it is adjusted.`, code: "prepayment_advance_not_issued" });
    const cat = p.taxCategoryCode as TaxCategoryCode;
    if (!VALID_CATEGORIES.includes(cat)) throw new BusinessRuleError(400, { error: `Prepayment adjustment of ${p.advance.invoiceNumber} carries an invalid VAT category "${p.taxCategoryCode}".`, code: "prepayment_tax_category_invalid" });
    const pct = percent(p.vatRate);
    const [issueDate, issueTime] = splitIssuedAt(p.advance.issuedAt);
    const key = `${cat}|${pct}`;
    const ref = { invoiceNumber: p.advance.invoiceNumber, uuid: p.advance.zatcaUuid, issueDate, issueTime };
    const existing = adjustmentBuckets.get(key);
    if (existing) {
      existing.references.push(ref);
      existing.taxableAmount = money(Number(existing.taxableAmount) + Number(p.taxableAmount));
      existing.taxAmount = money(Number(existing.taxAmount) + Number(p.taxAmount));
    } else {
      adjustmentBuckets.set(key, { references: [ref], taxableAmount: money(p.taxableAmount), taxAmount: money(p.taxAmount), taxCategory: cat, taxPercent: pct });
    }
  }
  const prepaymentAdjustments = [...adjustmentBuckets.values()];
  const prepaidAmount = prepaymentAdjustments.reduce((s, a) => s + Number(a.taxableAmount) + Number(a.taxAmount), 0);

  return {
    invoiceNumber: invoice.invoiceNumber,
    uuid: invoice.zatcaUuid,
    icv: invoice.icv,
    previousInvoiceHash: rows.previousInvoiceHash ?? GENESIS_PIH,
    documentType,
    // 🔴 AR-4: a note is of the type its original was issued as; an invoice, of its buyer at issue.
    subtype: isNote ? rows.originalInvoice!.issuedAs : subtypeFor(customer?.taxNumber),
    issuedAt: invoice.issuedAt,
    supplyDate: invoice.supplyDate ?? null,
    currency: invoice.currency ?? "SAR",
    seller,
    buyer,
    lines,
    lineExtensionTotal: money(invoice.subtotal),
    allowanceTotal: money(invoice.discount),
    taxExclusiveTotal: money(invoice.subtotal),
    taxInclusiveTotal: money(invoice.total),
    prepaidAmount: money(prepaidAmount),
    payableAmount: money(Number(invoice.total ?? 0) - prepaidAmount),
    taxTotal: money(invoice.vatAmount),
    taxSubtotals: buildSubtotals(lines),
    prepaymentAdjustments,
    paymentMeansCode: "30", // credit transfer — the safe default (BR-KSA-16)
    billingReference: rows.originalInvoice
      ? { invoiceNumber: rows.originalInvoice.invoiceNumber }
      : isRecovery && rows.recoveredInvoice
        ? { invoiceNumber: rows.recoveredInvoice.invoiceNumber }
        : null,
    // BR-KSA-17 — the reason a note was issued. Required for notes; validated
    // above so this can never be silently empty on a note.
    instructionNote: invoice.noteReason,
    notes: isRecovery && rows.recoveredInvoice
      ? `Tax invoice under VAT Implementing Regulations Art. 40(9): consideration received on ${invoice.supplyDate} against tax invoice ${rows.recoveredInvoice.invoiceNumber}, on which bad-debt relief (Art. 40(7)) was claimed${rows.recoveredInvoice.badDebtReliefClaimedOn ? ` on ${rows.recoveredInvoice.badDebtReliefClaimedOn}` : ""}. The amount has been received.${invoice.notes ? ` ${invoice.notes}` : ""}`
      : invoice.notes,
  };
}
