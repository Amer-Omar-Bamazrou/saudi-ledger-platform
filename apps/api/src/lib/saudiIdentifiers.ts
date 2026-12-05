/**
 * Saudi statutory identifier formats — the SERVER-ONLY parts.
 *
 * 🔴 19C B8 (2026-12-05): the VAT and CR formats (`VAT_NUMBER_RE`, `CR_NUMBER_RE`), `isSaudiParty` and THE ONE CHECK of
 * a party's numbers (`partyIdentifierFailures`) moved to `@workspace/shared` (`partyIdentifiers.ts`), so the web's
 * live checks read the same definition the server enforces. Import them from there; this file keeps the 400 refusal,
 * the address formats and the help text. `tests/b8-shared-rules-one-definition.test.ts` refuses a second copy.
 *
 * Duplicated constants are exactly how the ZATCA sandbox-VAT production blocker happened (`DEFAULT_SELLER_*` drifted
 * across two files), so the format rules live in one place and are imported.
 */
import { partyIdentifierFailures } from "@workspace/shared";
import { BusinessRuleError } from "./errors";

/** Saudi national short address postal code: exactly 5 digits. */
export const POSTAL_CODE_RE = /^\d{5}$/;

/** Saudi national short address building number: exactly 4 digits. */
export const BUILDING_NUMBER_RE = /^\d{4}$/;

export const VAT_NUMBER_HELP =
  "VAT registration number must be 15 digits, starting and ending with 3.";
export const CR_NUMBER_HELP = "Commercial Registration (CR) number must be 10 digits.";

/**
 * 🔴 Item 3 — a customer's or supplier's create or edit, at its write boundary. Only a number this request SETS or
 * CHANGES is judged (with the country as the record will stand): an existing record is never refused or rewritten for
 * a number it already holds — an edit that re-sends it unchanged passes. 400 `party_identifier_invalid`.
 */
export function assertPartyIdentifiers(
  values: { taxNumber?: string | null; crNumber?: string | null; country?: string | null },
  before: { taxNumber: string | null; crNumber: string | null; country: string | null } | null,
): void {
  const judged = (k: "taxNumber" | "crNumber") => (values[k] != null && values[k] !== (before?.[k] ?? null) ? values[k] : null);
  const failures = partyIdentifierFailures({
    taxNumber: judged("taxNumber"),
    crNumber: judged("crNumber"),
    country: values.country !== undefined ? values.country : (before?.country ?? null),
  });
  if (failures.length === 0) return;
  const [first] = failures;
  throw new BusinessRuleError(400, {
    code: "party_identifier_invalid",
    field: first!.field,
    identifier: first!.identifier,
    reason: first!.reason,
    error: failures.map((f) => f.error).join(" "),
    errorAr: failures.map((f) => f.errorAr).join(" "),
    failures: failures.map(({ field, identifier, reason }) => ({ field, identifier, reason })),
  });
}
