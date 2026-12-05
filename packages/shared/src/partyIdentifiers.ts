/**
 * Saudi statutory identifier formats, and THE ONE CHECK of a customer's or supplier's VAT and CR numbers — ONE
 * definition, read by the server (create, edit, migration import, company settings, signup, bill approval, purchase
 * evidence) and by the web's live checks (19C B8, 2026-12-05). Moved here from `apps/api/src/lib/saudiIdentifiers.ts`,
 * which keeps the server-only parts (the 400 refusal, the address formats, the help text).
 *
 * Duplicated format rules are how the ZATCA sandbox-VAT production blocker happened (`DEFAULT_SELLER_*` drifted across
 * two files). `tests/b8-shared-rules-one-definition.test.ts` refuses a second copy anywhere in the api or the web.
 */

/**
 * ZATCA VAT registration number: 15 digits, beginning AND ending with 3.
 * (Digits 2-10 are the taxpayer number; the rest are structural.)
 */
export const VAT_NUMBER_RE = /^3\d{13}3$/;

/** Saudi Commercial Registration (CR) number: exactly 10 digits. */
export const CR_NUMBER_RE = /^\d{10}$/;

export const isValidVatNumber = (v: string): boolean => VAT_NUMBER_RE.test(v);
export const isValidCrNumber = (v: string): boolean => CR_NUMBER_RE.test(v);

/**
 * 🔴 Item 3 (owner, 2026-11-25) — a PARTY is Saudi when its country is SA or unset (the record's default, and how the
 * ZATCA XML states an unset country). The one reading, shared with the buyer-address rule (einvoice/buyerAddress.ts).
 */
export const isSaudiParty = (country: string | null | undefined): boolean => {
  const c = (country ?? "").trim().toUpperCase();
  return c === "" || c === "SA";
};

/** Why a number fails the rule above — an explanation of the SAME regular expression, never a rule of its own. */
export type IdentifierReason = "not_digits" | "wrong_length" | "must_start_and_end_with_3";

export interface PartyIdentifierFailure {
  field: "taxNumber" | "crNumber";
  identifier: "vat_number" | "cr_number";
  reason: IdentifierReason;
  error: string;
  errorAr: string;
}

/** "N digits" in Arabic: 1 رقم واحد · 2 رقمان · 3–10 أرقام · 11 and up رقمًا. */
function digitsAr(n: number): string {
  if (n === 1) return "رقم واحد";
  if (n === 2) return "رقمين";
  return n >= 3 && n <= 10 ? `${n} أرقام` : `${n} رقمًا`;
}

function vatReason(v: string): IdentifierReason | null {
  if (VAT_NUMBER_RE.test(v)) return null;
  if (!/^\d+$/.test(v)) return "not_digits";
  if (v.length !== 15) return "wrong_length";
  return "must_start_and_end_with_3";
}
function crReason(v: string): IdentifierReason | null {
  if (CR_NUMBER_RE.test(v)) return null;
  return /^\d+$/.test(v) ? "wrong_length" : "not_digits";
}

/**
 * 🔴 Item 3 — THE ONE CHECK of a customer's or supplier's VAT and CR numbers (create, edit, migration import), with
 * the company record's own rules (VAT_NUMBER_RE, CR_NUMBER_RE) and no other: only for a Saudi party; a blank number is
 * no failure (both fields are optional). Each failure names the number type and the reason, in English and Arabic.
 */
export function partyIdentifierFailures(p: { taxNumber?: string | null; crNumber?: string | null; country?: string | null }): PartyIdentifierFailure[] {
  if (!isSaudiParty(p.country)) return [];
  const out: PartyIdentifierFailure[] = [];
  const vat = p.taxNumber ?? "";
  const vr = vat === "" ? null : vatReason(vat);
  if (vr) {
    const why = vr === "not_digits" ? ["it contains characters other than digits", "يحتوي على رموز غير الأرقام"]
      : vr === "wrong_length" ? [`it has ${vat.length} digits`, `يتكون من ${digitsAr(vat.length)}`]
      : ["it does not start and end with 3", "لا يبدأ وينتهي بالرقم 3"];
    out.push({
      field: "taxNumber", identifier: "vat_number", reason: vr,
      error: `The VAT registration number "${vat}" is not valid: ${why[0]}. A Saudi VAT registration number is 15 digits, starting and ending with 3.`,
      errorAr: `الرقم الضريبي (رقم التسجيل في ضريبة القيمة المضافة) «${vat}» غير صحيح: ${why[1]}. الرقم الضريبي السعودي 15 رقمًا، يبدأ وينتهي بالرقم 3.`,
    });
  }
  const cr = p.crNumber ?? "";
  const cr2 = cr === "" ? null : crReason(cr);
  if (cr2) {
    const why = cr2 === "not_digits" ? ["it contains characters other than digits", "يحتوي على رموز غير الأرقام"] : [`it has ${cr.length} digits`, `يتكون من ${digitsAr(cr.length)}`];
    out.push({
      field: "crNumber", identifier: "cr_number", reason: cr2,
      error: `The Commercial Registration (CR) number "${cr}" is not valid: ${why[0]}. A Saudi CR number is 10 digits.`,
      errorAr: `رقم السجل التجاري «${cr}» غير صحيح: ${why[1]}. رقم السجل التجاري السعودي 10 أرقام.`,
    });
  }
  return out;
}
