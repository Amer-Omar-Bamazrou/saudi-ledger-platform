/**
 * 🔴 T1c (Phase 18, G32; final-run memo 2026-10-27 §2 B): the parties an issued
 * document PRINTS, captured at issue from the records themselves, so a reprint
 * never reads the live company or customer.
 *
 * G31/G30 (0121) already fix the seller's name, VAT number and bank details at
 * issue. This captures the rest of what the document states about its parties:
 * the seller's Arabic name, CR, address and logo, and the whole buyer block.
 *
 * 🔴 ONE SHAPE, TWO WRITERS OF IT, ONE CHECK. The database compares the capture
 * with `invoice_seller_capture()` / `invoice_buyer_capture()` (migration 0133)
 * at the issuing write, key by key, so the keys and their sources here must be
 * exactly those. A key added here and not there is refused at issue — loudly,
 * never silently.
 */
import { companiesRepository } from "../repositories/companies.repository";
import { customersRepository } from "../repositories/customers.repository";

export interface IssuedSeller {
  nameAr: string | null;
  crNumber: string | null;
  buildingNumber: string | null;
  street: string | null;
  district: string | null;
  city: string | null;
  postalCode: string | null;
  logoPath: string | null;
  /** 🔴 Audit A10 (0156): every further field the signed e-invoice states, so its loader reads nothing live. Absent on
   * documents issued before 0156. */
  additionalNumber?: string | null;
}

export interface IssuedBuyer {
  name: string;
  nameAr: string | null;
  vatNumber: string | null;
  crNumber: string | null;
  buildingNumber: string | null;
  street: string | null;
  district: string | null;
  city: string | null;
  postalCode: string | null;
  /** 🔴 Audit A10 (0156): as on IssuedSeller. */
  additionalNumber?: string | null;
  province?: string | null;
  country?: string | null;
  nationalId?: string | null;
}

/**
 * Read inside the issuing transaction, beside G31's seller stamp and G30's bank capture.
 *
 * 🔴 AR-4 (owner D1, 2026-12-08; migration 0180): a NOTE states the buyer exactly as the invoice it corrects captured
 * that buyer at issue — pass that original. An original with no capture (an opening invoice, or one issued before
 * 0133) leaves the note to capture the customer as recorded now. The database checks the same rule at the issuing write.
 */
export async function captureIssuedParties(
  companyId: string,
  customerId: number | null,
  original: { partiesCapturedAt: Date | null; issuedBuyer: unknown } | null = null,
): Promise<{ seller: IssuedSeller; buyer: IssuedBuyer | null }> {
  const company = await companiesRepository.findById(companyId);
  if (!company) throw new Error(`captureIssuedParties: company ${companyId} is not readable in this transaction`);
  const seller: IssuedSeller = {
    nameAr: company.nameAr ?? null,
    crNumber: company.crNumber ?? null,
    buildingNumber: company.buildingNumber ?? null,
    street: company.street ?? null,
    district: company.district ?? null,
    city: company.city ?? null,
    postalCode: company.postalCode ?? null,
    logoPath: company.logoPath ?? null,
    additionalNumber: company.additionalNumber ?? null,
  };
  if (original?.partiesCapturedAt != null) return { seller, buyer: (original.issuedBuyer ?? null) as IssuedBuyer | null };
  if (customerId == null) return { seller, buyer: null };
  const [customer] = await customersRepository.findById(customerId);
  if (!customer) throw new Error(`captureIssuedParties: customer ${customerId} is not readable in this transaction`);
  return {
    seller,
    buyer: {
      name: customer.name,
      nameAr: customer.nameAr ?? null,
      vatNumber: customer.taxNumber ?? null,
      crNumber: customer.crNumber ?? null,
      buildingNumber: customer.buildingNumber ?? null,
      street: customer.street ?? null,
      district: customer.district ?? null,
      city: customer.city ?? null,
      postalCode: customer.postalCode ?? null,
      additionalNumber: customer.additionalNumber ?? null,
      province: customer.province ?? null,
      country: customer.country ?? null,
      nationalId: customer.nationalId ?? null,
    },
  };
}

/** The buyer fields the checks made before an issue read (BR-KSA-49's national ID, the standard buyer's address). */
export interface StatedBuyer {
  name: string | null;
  taxNumber: string | null;
  buildingNumber: string | null;
  street: string | null;
  district: string | null;
  city: string | null;
  postalCode: string | null;
  additionalNumber: string | null;
  country: string | null;
  nationalId: string | null;
}

type LiveBuyer = { name: string; taxNumber?: string | null; buildingNumber?: string | null; street?: string | null; district?: string | null; city?: string | null; postalCode?: string | null; additionalNumber?: string | null; country?: string | null; nationalId?: string | null };

/**
 * 🔴 AR-4 (owner D1, 2026-12-08; 0180): the buyer a document WILL state, for the checks made before its issue. For a
 * note whose original captured its buyer, that capture — a key the capture lacks (issued between 0133 and 0156) read
 * from the customer, as the e-invoice loader reads it (A10); otherwise the customer as recorded now.
 */
export function statedBuyerFields(customer: LiveBuyer | null, original: { partiesCapturedAt: Date | null; issuedBuyer: unknown } | null = null): StatedBuyer | null {
  const live: StatedBuyer | null = customer
    ? {
        name: customer.name,
        taxNumber: customer.taxNumber ?? null,
        buildingNumber: customer.buildingNumber ?? null,
        street: customer.street ?? null,
        district: customer.district ?? null,
        city: customer.city ?? null,
        postalCode: customer.postalCode ?? null,
        additionalNumber: customer.additionalNumber ?? null,
        country: customer.country ?? null,
        nationalId: customer.nationalId ?? null,
      }
    : null;
  if (original?.partiesCapturedAt == null) return live;
  const capture = (original.issuedBuyer ?? null) as Record<string, unknown> | null;
  if (capture == null) return null;
  const pick = (key: string, fallback: string | null | undefined): string | null =>
    Object.prototype.hasOwnProperty.call(capture, key) ? ((capture[key] as string | null) ?? null) : (fallback ?? null);
  return {
    name: pick("name", live?.name),
    taxNumber: pick("vatNumber", live?.taxNumber),
    buildingNumber: pick("buildingNumber", live?.buildingNumber),
    street: pick("street", live?.street),
    district: pick("district", live?.district),
    city: pick("city", live?.city),
    postalCode: pick("postalCode", live?.postalCode),
    additionalNumber: pick("additionalNumber", live?.additionalNumber),
    country: pick("country", live?.country),
    nationalId: pick("nationalId", live?.nationalId),
  };
}
