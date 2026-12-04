/**
 * 🔴 19C B4 (#21, #57) — the refusal for deleting a party that something still holds (owner, 2026-12-04).
 *
 * A customer, a supplier, an employee or a company bank account with documents, postings or IBAN-change history is
 * kept: the records point at it, and the IBAN-change history is the dual-control record (DR-23). The answer names what
 * holds it, in both languages, and offers the step that exists — mark it inactive (`nextStep: "mark_inactive"`, the
 * employees pattern) — instead of the 500 the foreign key used to surface. No screen calls these deletes yet; #21 and
 * #57 will, and key their buttons on `code` and `nextStep`.
 */
import { BusinessRuleError } from "./errors";
import type { HolderCount, Party } from "../repositories/partyUsage.repository";

const CODE: Readonly<Record<Party, string>> = {
  customer: "customer_in_use",
  vendor: "vendor_in_use",
  employee: "employee_in_use",
  bank_account: "bank_account_in_use",
};

export function partyInUse(party: Party, name: string, holders: readonly HolderCount[]): BusinessRuleError {
  const en = holders.map((h) => `${h.en} (${h.count})`).join(", ");
  const ar = holders.map((h) => `${h.ar} (${h.count})`).join("، ");
  return new BusinessRuleError(409, {
    code: CODE[party],
    error: `${name} cannot be deleted: it is held by ${en}. Mark it inactive instead. Nothing was deleted.`,
    errorAr: `لا يمكن حذف «${name}»: تحتفظ به ${ar}. اجعل حالته «غير نشط» بدلًا من ذلك. لم يُحذف شيء.`,
    nextStep: "mark_inactive",
    holders: holders.map((h) => ({ key: h.key, count: h.count })),
  });
}
