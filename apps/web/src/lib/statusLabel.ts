/**
 * 🔴 QA fix (2026-09-04): document-status labels in Arabic.
 *
 * Status badges rendered the raw English enum (`draft`, `sent`, `received`…)
 * even in the Arabic UI — jarring on an otherwise-Arabic screen. One shared
 * map so the invoice, bill, quotation and PO pages all read the same, and a
 * new status can only be added in one place. Unknown values fall back to the
 * raw string rather than throwing — a badge is not the place to fail.
 */
const STATUS_AR: Record<string, string> = {
  draft: "مسودة",
  submitted: "بانتظار الاعتماد",
  sent: "صادرة",
  received: "مستلمة",
  approved: "معتمدة",
  paid: "مدفوعة",
  overdue: "متأخرة",
  rejected: "مرفوضة",
  converted: "محوّلة",
  expired: "منتهية",
  // Phase 16/17 in the approvals queue: a treaty relief awaiting approval, a payment plan not yet approved
  pending: "بانتظار الاعتماد",
  planned: "مخططة",
};

/**
 * 🔴 19B exit (walk defect 16): the English pages showed the stored code ("draft", "paid") where the Arabic pages read
 * words. The same statuses in English words; each pairs with its Arabic above ("submitted" and "pending" are awaiting
 * approval in both).
 */
const STATUS_EN: Record<string, string> = {
  draft: "Draft",
  submitted: "Awaiting approval",
  sent: "Sent",
  received: "Received",
  approved: "Approved",
  paid: "Paid",
  overdue: "Overdue",
  rejected: "Rejected",
  converted: "Converted",
  expired: "Expired",
  pending: "Awaiting approval",
  planned: "Planned",
};

export function statusLabel(status: string, lang: "en" | "ar"): string {
  return (lang === "ar" ? STATUS_AR : STATUS_EN)[status] ?? status;
}
