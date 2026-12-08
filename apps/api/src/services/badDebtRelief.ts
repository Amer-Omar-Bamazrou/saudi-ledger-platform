/**
 * 🔴 AR-5 (owner, 2026-12-07b) — an invoice with recorded bad-debt relief or a write-off is not corrected by a
 * credit note, nor by the rejection → correction route, until the accountant has said what should happen.
 *
 * The relief (VAT Implementing Regulations Art. 40(7)) already reduced the invoice's output VAT and wrote its unpaid
 * consideration off. A credit note would reduce the revenue and the output VAT of that same debt a second time; a
 * correction of a ZATCA rejection would cancel the invoice's entry and carry the sale again on a new invoice, leaving
 * the relief on a document whose receivable has moved. No treatment is assumed: the act is refused, in words, and the
 * invoice, its write-off entry and its relief facts stay exactly as they are. A DEBIT note after relief is a separate
 * open question (AR-5b) and is not refused here.
 *
 * ONE predicate — the same test the write-off uses to refuse a second write-off (`badDebt.service.ts`,
 * `bad_debt_already_written_off`): a written-off amount, or relief from either source (`recorded`: this platform's
 * write-off; `migrated`: the previous system claimed it, Batch 1C).
 */
import { money2 } from "../lib/money";

export interface BadDebtReliefFacts {
  writtenOffAmount: string | number | null;
  badDebtReliefSource: string | null;
  badDebtReliefClaimedOn: string | null;
  badDebtReliefVatAmount: string | number | null;
}

export function hasBadDebtRelief(inv: Pick<BadDebtReliefFacts, "writtenOffAmount" | "badDebtReliefSource">): boolean {
  return Number(inv.writtenOffAmount ?? 0) > 0 || inv.badDebtReliefSource != null;
}

/** What was recorded about the relief, in both languages — the clause each AR-5 refusal states. */
export function badDebtReliefClause(inv: BadDebtReliefFacts): { en: string; ar: string } {
  const on = inv.badDebtReliefClaimedOn;
  if (inv.badDebtReliefSource === "migrated") {
    return {
      en: `the previous system claimed bad-debt relief on it${on ? ` on ${on}` : ""} (recorded at migration)`,
      ar: `طالب النظام السابق بتخفيض ضريبة المخرجات عنها بوصفها دينًا معدومًا${on ? ` بتاريخ ${on}` : ""} (سُجّل ذلك عند ترحيل البيانات)`,
    };
  }
  const written = money2(Number(inv.writtenOffAmount ?? 0));
  const vat = money2(Number(inv.badDebtReliefVatAmount ?? 0));
  return {
    en: `it was written off as a bad debt${on ? ` on ${on}` : ""} (${written} written off; output VAT relief ${vat} under VAT Implementing Regulations Art. 40(7))`,
    ar: `شُطبت دينًا معدومًا${on ? ` بتاريخ ${on}` : ""} (المبلغ المشطوب ${written}؛ تخفيض ضريبة المخرجات ${vat} وفق المادة 40(7) من اللائحة التنفيذية لنظام ضريبة القيمة المضافة)`,
  };
}
