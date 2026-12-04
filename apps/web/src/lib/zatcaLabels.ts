/**
 * 🔴 19B exit (owner, 2026-12-03; review table F4) — a ZATCA certificate's status in words, keyed by the four values the
 * credential store writes (vault.repository.ts). The onboarding page printed the stored code, in both languages, after
 * an English-only "Status:". F4 approved as written except `pending_csr`, which the owner corrected (it awaits the
 * certificate SIGNING request). Feminine forms agree with "شهادة". A value with no approved words stays as stored.
 */
type T = (en: string, ar: string) => string;

export const certificateStatusLabel = (s: string, t: T) =>
  ({
    pending_csr: t("Awaiting the certificate signing request", "بانتظار طلب توقيع الشهادة"),
    active: t("Active", "نشطة"),
    superseded: t("Replaced by a newer certificate", "استُبدلت بشهادة أحدث"),
    revoked: t("Revoked", "مُلغاة"),
    // 19C (owner, 2026-12-04, item 2d): the operator panel's value for a company with no certificate yet.
    not_onboarded: t("Not onboarded yet", "لم يتم التسجيل بعد"),
  } as Record<string, string>)[s] ?? s;
