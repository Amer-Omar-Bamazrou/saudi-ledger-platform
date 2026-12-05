/**
 * Phase 16A — the withholding-tax declaration on a supplier payment, and the
 * SERVER's preview of it. Used by the three supplier pay forms (Bills → Pay,
 * Supplier payments → New payment, Treasury → pay a plan — QA-16 added the
 * third, which had its own controls and no preview).
 * Record: docs/product/phase-16-17-tax-treasury-decision-pack.md §2.3–§2.4.
 *
 * 🔴 Nothing here decides anything:
 *   - the supplier's residency is the supplier record's — never inferred here;
 *   - the rate, the tax and the cash are the server's preview
 *     (`GET /tax/wht/preview` → `decideWithholding`, the same function the pay
 *     paths call) — never computed here, never a default rate;
 *   - a nature nobody declared is never assumed — the server refuses it in
 *     words, and the words are shown.
 *
 * 🔴 G4c-1 (owner decision 15, answering W-2): who bears the tax is the
 * CONTRACT's setting. Naming a net-of-tax contract makes the server gross the
 * payment up — the supplier receives the full amount, the company bears the
 * tax; the figures are still the server's preview, never computed here.
 */
import { useEffect, useRef, useState } from "react";
import { Link } from "wouter";
import { usePreviewWht, getPreviewWhtQueryKey, useListWhtContracts, getListWhtContractsQueryKey, type PreviewWhtParams, type WhtDetermination } from "@workspace/api-client-react";
import { taxBearingLabel } from "@/components/tax/WhtContracts";
import { fmtNum } from "@/lib/api";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useLanguage } from "@/contexts/LanguageContext";
import { refusalOf } from "@/lib/openingVatRefusals";
import {
  legalRef, notSubjectLabel, whtTypeLabel, WHT_TYPES, whtOutcomeLabel, whtRecipientLabel, whtSourceLabel, whtPaymentClassLabel, whtNatureBasisLabel,
} from "@/lib/taxLabels";

/** The WHT fields of a pay request — the same names on both pay paths (`whtDeclarationFrom`). Absent = not stated. */
export type WhtDeclarationValue = {
  whtPaymentType?: string;
  whtNotSubjectReason?: "goods" | "not_kingdom_source";
  whtNotSubjectNote?: string;
  /** Q1 (pack §14.1): only when the payment's month is recorded FILED — chosen by the person, never preselected. */
  whtFiledMonthTreatment?: "amendment";
  /** G4c-1: the contract the payment is made under — its setting decides who bears the tax. */
  whtContractId?: number;
};

type WhtFieldsProps = {
  vendorId: number | null | undefined;
  /** The supplier record's `residency` — `undefined` while it loads (nothing renders). */
  residency: string | null | undefined;
  /** The nature preselected: the supplier's declared default (`vendors.wht_default_payment_type`), or a plan's own. */
  defaultType: string | null | undefined;
  /** Whose nature `defaultType` is — the copy says so ("supplier" unless a payment plan's). */
  presetFrom?: "supplier" | "plan";
  /** What the SUPPLIER is credited with — the base the server withholds on. */
  amount: number;
  /** The payment date (YYYY-MM-DD) — the rate in force is the date's. */
  date: string;
  /**
   * Accountant Q2 (pack §14.2): a SUPPLIER payment states what its money on account IS, and how much of it settles
   * bills. A refundable deposit or an erroneous payment is not subject and an unidentified one is pending — no nature is
   * asked for them. Absent for a bill payment (consideration). The server judges the same class the pay path will.
   */
  classification?: "advance" | "security_deposit" | "erroneous" | "unknown";
  allocatedAmount?: number;
  /**
   * The declaration, and whether it says what the screen shows. `ready` is
   * false only while "Not subject" is chosen without a reason: sent as it
   * stands, that request would carry NO declaration and the server would
   * apply the supplier's default nature — the opposite of what the screen says.
   */
  onChange: (declaration: WhtDeclarationValue, ready: boolean) => void;
  /** G4c-1: offer the supplier's contracts (default). Off where no tax can be withheld (a reclassification). */
  contracts?: boolean;
};

/** A primitive held still for `ms` — so typing an amount asks the server once, not per keystroke. */
function useDebounced<T extends string | number>(value: T, ms = 300): T {
  const [v, setV] = useState(value);
  useEffect(() => {
    const h = setTimeout(() => setV(value), ms);
    return () => clearTimeout(h);
  }, [value, ms]);
  return v;
}

/** A rate the server sent (a fraction) as a percentage — display only. */
const pct = (r: number) => `${Number((r * 100).toFixed(2))}%`;

export function WhtFields({ vendorId, residency, defaultType, presetFrom = "supplier", amount, date, classification, allocatedAmount, onChange, contracts = true }: WhtFieldsProps) {
  const { t, lang } = useLanguage();
  const [mode, setMode] = useState<"withhold" | "not_subject">("withhold");
  const [nature, setNature] = useState<string>(defaultType ?? "");
  const [reason, setReason] = useState<"" | "goods" | "not_kingdom_source">("");
  const [note, setNote] = useState("");
  // Q1: where a FILED month's withholding is reported — asked only when the server says the month is filed
  const [treatment, setTreatment] = useState<"" | "amendment">("");
  // G4c-1: the contract named ("" = none: the tax is withheld from the payment)
  const [contract, setContract] = useState("");

  // A different supplier (or its record arriving) starts the declaration again, from ITS declared default.
  useEffect(() => {
    setMode("withhold");
    setNature(defaultType ?? "");
    setReason("");
    setNote("");
    setTreatment("");
    setContract("");
  }, [vendorId, defaultType]);

  const isNonResident = residency === "non_resident";
  // Q2: money on account that is not consideration is judged by its class — no nature is declared for it
  const onAccount = classification != null && amount - (allocatedAmount ?? 0) > 0.005;
  const classDecides = onAccount && classification !== "advance";
  const trimmedNote = note.trim();
  const declarationReady = classDecides || !(isNonResident && mode === "not_subject" && !reason);
  const contractList = useListWhtContracts(vendorId != null ? { vendorId } : undefined, {
    query: { queryKey: getListWhtContractsQueryKey(vendorId != null ? { vendorId } : undefined), enabled: contracts && isNonResident && vendorId != null },
  });
  const contractId = contracts && !classDecides && mode === "withhold" && contract ? Number(contract) : null;

  const debouncedAmount = useDebounced(amount);
  const debouncedNote = useDebounced(trimmedNote);
  const params: PreviewWhtParams = {
    vendorId: vendorId ?? 0,
    amount: debouncedAmount,
    date,
    ...(classification ? { classification, allocatedAmount: allocatedAmount ?? 0 } : {}),
    ...(classDecides ? {} : mode === "withhold"
      ? (nature ? { whtPaymentType: nature } : {})
      : {
          ...(reason ? { whtNotSubjectReason: reason } : {}),
          ...(reason === "not_kingdom_source" && debouncedNote ? { whtNotSubjectNote: debouncedNote } : {}),
        }),
    ...(treatment ? { whtFiledMonthTreatment: treatment } : {}),
    ...(contractId != null ? { whtContractId: contractId } : {}),
  };
  const previewEnabled = isNonResident && vendorId != null && debouncedAmount > 0 && declarationReady;
  const preview = usePreviewWht(params, {
    // 19C item 3: the preview's refusal is shown AT the fields, inside the pay dialog (where the notice is behind the overlay)
    query: { queryKey: getPreviewWhtQueryKey(params), enabled: previewEnabled, retry: false, meta: { refusalShownBy: "wht-preview-error" } },
  });
  // Q1: a filed month needs the person's treatment before the payment can be recorded
  const monthFiled = preview.data?.monthFiled === true;
  const ready = declarationReady && !(monthFiled && !treatment);

  // Report the declaration up whenever it changes; the parent's callback identity is not a change.
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  useEffect(() => {
    const base: WhtDeclarationValue = !isNonResident || classDecides
      ? {}
      : mode === "withhold"
        ? { ...(nature ? { whtPaymentType: nature } : {}), ...(contractId != null ? { whtContractId: contractId } : {}) }
        : {
            ...(reason ? { whtNotSubjectReason: reason } : {}),
            ...(reason === "not_kingdom_source" && trimmedNote ? { whtNotSubjectNote: trimmedNote } : {}),
          };
    const declaration: WhtDeclarationValue = monthFiled && treatment ? { ...base, whtFiledMonthTreatment: treatment } : base;
    onChangeRef.current(declaration, ready);
  }, [isNonResident, classDecides, mode, nature, reason, trimmedNote, ready, monthFiled, treatment, contractId]);

  if (residency === "unknown") {
    return (
      <p className="mt-3 rounded border border-border bg-secondary/30 p-2 text-xs text-muted-foreground text-start" data-testid="wht-unknown-residency">
        {t("This supplier's residency is not declared, so nothing is withheld from this payment — and it is listed as a withholding-tax exception until the residency is declared.",
           "لم يُصرَّح بإقامة هذا المورد، لذا لا يُستقطع شيء من هذه الدفعة — وتُدرج ضمن استثناءات ضريبة الاستقطاع إلى أن يُصرَّح بالإقامة.")}
        {vendorId != null && (
          <>
            {" "}
            <Link href={`/vendors/${vendorId}`} className="text-primary underline">{t("Declare it on the supplier", "صرّح بها في بيانات المورد")}</Link>
          </>
        )}
      </p>
    );
  }
  if (!isNonResident) return null;

  const p = preview.data;
  const refusal = preview.isError ? refusalOf(preview.error).words : null;

  return (
    <div className="mt-3 space-y-2 rounded border border-border p-3 text-start" data-testid="wht-fields">
      <p className="text-sm font-medium">{t("Withholding tax — non-resident supplier", "ضريبة الاستقطاع — مورد غير مقيم")}</p>
      <p className="text-[11px] text-muted-foreground">
        {t("This supplier is declared non-resident, so tax is withheld FROM this payment (Income Tax Law Art. 68): the supplier is credited with the full amount, the bank pays the amount less the tax, and the tax is owed to ZATCA by the 10th of next month. The rate is the regulation's for the nature you declare. If a contract makes the company bear the tax, name it: the payment is grossed up and the supplier receives the full amount.",
           "هذا المورد مُصرَّح بأنه غير مقيم، لذا تُستقطع الضريبة من هذه الدفعة (نظام ضريبة الدخل المادة 68): يُقيَّد للمورد كامل المبلغ، ويدفع البنك المبلغ ناقصًا الضريبة، وتُستحق الضريبة للهيئة بحلول العاشر من الشهر التالي. والنسبة هي ما تحدده اللائحة للطبيعة التي تصرّح بها. وإن كان العقد يحمّل المنشأة الضريبة فاذكره: تُغطّى الدفعة ويستلم المورد كامل المبلغ.")}
      </p>

      {classDecides ? (
        <p className="text-xs rounded bg-secondary/30 p-2" data-testid="wht-class-decides">
          {classification === "unknown"
            ? t("This money's purpose is not identified, so its withholding cannot be judged yet: it is recorded PENDING — nothing withheld, nothing claimed — and listed until you classify it.",
                "لم تُحدَّد طبيعة هذا المبلغ، لذا لا يمكن الحكم على استقطاعه بعد: يُسجَّل معلّقًا — لا استقطاع ولا مطالبة — ويُدرج إلى أن تصنّفه.")
            : t("This money is not consideration for a supply, so no nature applies and nothing is withheld; it is recorded not subject, with that reason.",
                "هذا المبلغ ليس مقابلًا لتوريد، لذا لا تنطبق عليه طبيعة ولا يُستقطع منه شيء؛ ويُسجَّل غير خاضع مع هذا السبب.")}
        </p>
      ) : (<>
      <div className="flex flex-wrap gap-x-4 gap-y-1" role="radiogroup" aria-label={t("Withholding on this payment", "الاستقطاع على هذه الدفعة")}>
        <label className="flex items-center gap-2 text-xs">
          <input type="radio" name="wht-mode" className="accent-primary" checked={mode === "withhold"}
            onChange={() => setMode("withhold")} data-testid="wht-mode-withhold" />
          {t("Withhold — nature of the payment", "استقطاع — طبيعة الدفعة")}
        </label>
        <label className="flex items-center gap-2 text-xs">
          <input type="radio" name="wht-mode" className="accent-primary" checked={mode === "not_subject"}
            onChange={() => setMode("not_subject")} data-testid="wht-mode-not-subject" />
          {t("Not subject to withholding", "غير خاضعة للاستقطاع")}
        </label>
      </div>

      {mode === "withhold" ? (
        <div>
          <Select value={nature} onValueChange={setNature}>
            <SelectTrigger className="h-8 text-sm" data-testid="wht-nature"><SelectValue placeholder={t("Choose the payment's nature", "اختر طبيعة الدفعة")} /></SelectTrigger>
            <SelectContent>
              {WHT_TYPES.map((code) => <SelectItem key={code} value={code} className="text-xs">{whtTypeLabel(code, t)}</SelectItem>)}
            </SelectContent>
          </Select>
          <p className="text-[11px] text-muted-foreground mt-1">
            {defaultType && presetFrom === "plan"
              ? t("The nature the plan was made with is preselected; change it if this payment is for something else — what is declared at payment governs.", "طبيعة الدفعة التي أُعدّت بها الخطة مختارة مسبقًا؛ غيّرها إن كانت هذه الدفعة لغير ذلك — العبرة بما يُصرَّح به عند الدفع.")
              : defaultType
              ? t("The supplier's declared default is preselected; change it if this payment is for something else.", "الطبيعة الافتراضية المُصرَّح بها للمورد مختارة مسبقًا؛ غيّرها إن كانت هذه الدفعة لغير ذلك.")
              : t("This supplier has no declared default nature — choose one; it is never assumed.", "لا توجد للمورد طبيعة افتراضية مُصرَّح بها — اختر واحدة؛ فلا تُفترض أبدًا.")}
          </p>
          {contracts && (
            <div className="mt-2">
              <Label className="text-xs text-muted-foreground">{t("Contract — who bears the tax", "العقد — من يتحمّل الضريبة")}</Label>
              <Select value={contract || "none"} onValueChange={(v) => setContract(v === "none" ? "" : v)}>
                <SelectTrigger className="h-8 text-sm mt-1" data-testid="wht-contract"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="none" className="text-xs">{t("No contract named — the tax is withheld from the payment", "دون عقد — تُستقطع الضريبة من الدفعة")}</SelectItem>
                  {(contractList.data ?? []).map((c) => (
                    <SelectItem key={c.id} value={String(c.id)} className="text-xs">{c.reference} — {taxBearingLabel(c.taxBearing, t)}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <p className="text-[11px] text-muted-foreground mt-1">
                {t("Contracts are recorded, with their confirmed setting, on the Withholding tax page.", "تُسجَّل العقود، مع إعدادها المؤكَّد، في صفحة ضريبة الاستقطاع.")}{" "}
                <Link href="/tax/withholding?tab=contracts" className="text-primary underline">{t("Contracts", "العقود")}</Link>
              </p>
            </div>
          )}
        </div>
      ) : (
        <div className="space-y-2">
          <Select value={reason} onValueChange={(v) => setReason(v as "goods" | "not_kingdom_source")}>
            <SelectTrigger className="h-8 text-sm" data-testid="wht-not-subject-reason"><SelectValue placeholder={t("Why is it not subject?", "لماذا ليست خاضعة؟")} /></SelectTrigger>
            <SelectContent>
              <SelectItem value="goods" className="text-xs">{notSubjectLabel("goods", t)}</SelectItem>
              <SelectItem value="not_kingdom_source" className="text-xs">{notSubjectLabel("not_kingdom_source", t)}</SelectItem>
            </SelectContent>
          </Select>
          {reason === "not_kingdom_source" && (
            <div>
              <Label className="text-xs text-muted-foreground">
                {t("Why the income has no source in the Kingdom (at least 10 characters — kept with the record for ten years)", "سبب عدم وجود مصدر للدخل في المملكة (10 أحرف على الأقل — يُحفظ مع السجل عشر سنوات)")}
              </Label>
              <Textarea value={note} onChange={(e) => setNote(e.target.value)} rows={2} maxLength={2000}
                className="mt-1 text-sm min-h-[56px]" data-testid="wht-not-subject-note" />
            </div>
          )}
        </div>
      )}
      </>)}

      <div className="rounded bg-secondary/30 p-2 text-xs space-y-1" data-testid="wht-preview" aria-live="polite">
        {!declarationReady ? (
          <p className="text-muted-foreground">{t("Choose why it is not subject.", "اختر سبب عدم الخضوع.")}</p>
        ) : !(debouncedAmount > 0) ? (
          <p className="text-muted-foreground">{t("Enter the amount to see the withholding.", "أدخل المبلغ لعرض الاستقطاع.")}</p>
        ) : refusal ? (
          <p className="text-destructive" data-testid="wht-preview-error">{refusal}</p>
        ) : !p ? (
          <p className="text-muted-foreground">{t("Asking the server…", "جارٍ الاستعلام من الخادم…")}</p>
        ) : (
          <>
            {p.kind === "withheld" && (
              <div className="flex flex-wrap gap-x-3 gap-y-0.5">
                <span>
                  {p.treatyReliefId != null ? t("Treaty rate", "نسبة الاتفاقية") : t("Rate", "النسبة")}{" "}
                  <span className="font-mono" dir="ltr">{p.rate != null ? pct(p.rate) : "—"}</span>
                  {p.treatyReliefId != null && p.statutoryRate != null && (
                    <span className="text-muted-foreground"> ({t("statutory", "النظامية")} <span className="font-mono" dir="ltr">{pct(p.statutoryRate)}</span>)</span>
                  )}
                </span>
                {p.formRow && <span>{t("Form 06 row", "سطر النموذج 06")} <span className="font-mono" dir="ltr">{p.formRow}</span></span>}
              </div>
            )}
            {p.kind === "withheld" && p.legalReference && (
              <p className="text-muted-foreground" data-testid="wht-preview-legal">{t("Legal basis", "السند النظامي")}: <span dir={lang === "ar" ? undefined : "ltr"} title={p.legalReference}>{legalRef(p.legalReference, lang)}</span></p>
            )}
            {p.kind === "pending" && (
              <p className="text-muted-foreground" data-testid="wht-preview-pending">{t("Pending — nothing is withheld until the payment is classified.", "معلّقة — لا يُستقطع شيء حتى تُصنَّف الدفعة.")}</p>
            )}
            {p.kind === "not_subject" && (
              <p className="text-muted-foreground">
                {t("Not subject — nothing is withheld. The payment is recorded with its reason in the return's excluded list", "غير خاضعة — لا يُستقطع شيء. تُسجَّل الدفعة مع سببها في قائمة المستبعدات في الإقرار")}
                {p.notSubjectReason ? `: ${notSubjectLabel(p.notSubjectReason, t)}` : ""}
              </p>
            )}
            <div className="flex flex-wrap justify-between gap-x-3">
              <span className="text-muted-foreground">{t("Credited to the supplier", "المقيَّد للمورد")}</span>
              <span className="font-mono" dir="ltr">{fmtNum(p.amount)}</span>
            </div>
            {p.taxBearing === "net_of_tax" && p.base != null && (
              <div className="flex flex-wrap justify-between gap-x-3" data-testid="wht-preview-gross">
                <span className="text-muted-foreground">{t("Grossed-up base (amount ÷ (1 − rate))", "الوعاء بعد التغطية (المبلغ ÷ (1 − النسبة))")}</span>
                <span className="font-mono" dir="ltr" data-testid="wht-preview-base">{fmtNum(p.base)}</span>
              </div>
            )}
            <div className="flex flex-wrap justify-between gap-x-3">
              <span className="text-muted-foreground">{p.taxBearing === "net_of_tax"
                ? t("Tax borne by the company (its expense, not deductible for income tax)", "ضريبة تتحمّلها المنشأة (مصروف عليها، غير قابل للحسم لأغراض ضريبة الدخل)")
                : t("Tax withheld from the payment", "الضريبة المستقطعة من الدفعة")}</span>
              <span className="font-mono" dir="ltr" data-testid="wht-preview-withheld">{fmtNum(p.withheld)}</span>
            </div>
            <div className="flex flex-wrap justify-between gap-x-3 font-medium">
              <span>{t("Cash that leaves the bank", "النقد الخارج من البنك")}</span>
              <span className="font-mono" dir="ltr" data-testid="wht-preview-cash">{fmtNum(p.cashPaid)}</span>
            </div>
            <WhtDeterminationLines d={p.determination} />
            {p.monthFiled && (
              <div className="mt-2 rounded border border-border p-2 space-y-1" data-testid="wht-filed-month">
                <p className="font-medium">{t("This payment's month is recorded as FILED (Form 06). A filed month is corrected in its own statement — a later month never carries it. Confirm that this withholding amends that month:", "شهر هذه الدفعة مُسجَّل بأنه مُقدَّم (النموذج 06). يُصحَّح الشهر المُقدَّم في إقراره نفسه — ولا يحمله شهر لاحق. أكّد أن هذا الاستقطاع يعدّل ذلك الشهر:")}</p>
                <div className="flex flex-col gap-1" role="radiogroup" aria-label={t("Filed month treatment", "معالجة الشهر المُقدَّم")}>
                  <label className="flex items-center gap-2"><input type="radio" name="wht-filed-treatment" className="accent-primary" checked={treatment === "amendment"} onChange={() => setTreatment("amendment")} data-testid="wht-treatment-amendment" />
                    {t("By preparing a correction for the original month (the month will read 'correction due'; any delay fine counts from that month's original due date)", "بإعداد تصحيح للشهر الأصلي (سيظهر الشهر «تصحيح مستحق»، وتُحتسب أي غرامة تأخير من تاريخ استحقاق ذلك الشهر الأصلي)")}</label>
                </div>
                {p.returnPeriod && <p className="text-muted-foreground">{t("Reported in the return of", "يُقرَّر في إقرار")} <span className="font-mono" dir="ltr">{p.returnPeriod}</span></p>}
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}

/**
 * The WHT determination in its four dimensions — the server's `WhtDetermination`, in words (accountant Q2, pack
 * §14.2). Shared by the pay dialogs' preview and the return's schedule, so a posted payment and an unposted one are
 * explained the same way. Display only.
 */
export function WhtDeterminationLines({ d, testId = "wht-determination" }: { d: WhtDetermination; testId?: string }) {
  const { t } = useLanguage();
  const row = (label: string, value: string, key: string) => (
    <div className="flex flex-wrap justify-between gap-x-3" data-testid={`${testId}-${key}`}>
      <span className="text-muted-foreground">{label}</span>
      <span className="text-end">{value}</span>
    </div>
  );
  return (
    <div className="mt-1 border-t border-border/60 pt-1 space-y-0.5" data-testid={testId}>
      {row(t("Recipient", "المستفيد"), whtRecipientLabel(d.recipient, t), "recipient")}
      {row(t("Source in the Kingdom", "المصدر في المملكة"), whtSourceLabel(d.kingdomSource, t), "source")}
      {row(t("What the money was", "طبيعة المبلغ"), whtPaymentClassLabel(d.paymentClass, t), "class")}
      {d.paymentType && row(t("Nature", "طبيعة الدفعة"), `${whtTypeLabel(d.paymentType, t)}${d.natureBasis ? ` — ${whtNatureBasisLabel(d.natureBasis, t)}` : ""}`, "nature")}
      {row(t("Outcome", "النتيجة"), whtOutcomeLabel(d.outcome, t), "outcome")}
    </div>
  );
}
