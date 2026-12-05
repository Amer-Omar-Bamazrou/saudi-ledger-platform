import { useEffect, useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { apiFetch, ApiError } from "@/lib/api";
import { useLanguage } from "@/contexts/LanguageContext";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { useToast } from "@/hooks/use-toast";
import { ShieldCheck, AlertTriangle } from "lucide-react";
import { getListFiscalYearsQueryKey } from "@workspace/api-client-react";
import { fiscalPeriodLabel } from "@/lib/fiscalLabel";
import { ControlSettingsSection } from "@/components/ControlSettingsSection";
import { BankDetailChangesSection } from "@/components/BankDetailChangesSection";
import { ControlFlagsSection } from "@/components/ControlFlagsSection";

/**
 * Company Settings (M11.6) — the tenant's legal identity.
 *
 * The VAT registration number and legal name are NOT cosmetic: they are stamped
 * into every issued e-invoice (ZATCA QR + hash chain). Without a VAT number the
 * server refuses to issue invoices, so this page surfaces that prominently.
 */
interface Company {
  id: string;
  name: string;
  nameAr: string | null;
  crNumber: string | null;
  vatNumber: string | null;
  fiscalYearStart: number | null;
  fiscalCalendar: "gregorian" | "hijri";
  /** R-2 (G23): true once any entry is in the books — the start cannot change; the page says so before the act. */
  fiscalYearStartFrozen?: boolean;
  /** M17.1 — null means NOT DECLARED, and the Zakat page asks rather than assumes. */
  ownershipType: "SAUDI_GCC" | "FOREIGN" | "MIXED" | null;
  /** FA-E — the share subject to INCOME TAX; null is NOT DECLARED, and the Art. 17 pool refuses rather than assume. */
  foreignOwnershipPct: number | null;
  /** FA-F — the VAT tax period; null is NOT DECLARED, and the Art. 52 windows cannot be placed without it. */
  vatTaxPeriod: "monthly" | "quarterly" | null;
  buildingNumber: string | null;
  street: string | null;
  district: string | null;
  city: string | null;
  postalCode: string | null;
  /** L1 branding — whether a logo is stored. Absent = the invoice header carries the registered name alone. */
  hasLogo: boolean;
}

/** M17.2 — one resolved fiscal year (see apps/api/src/lib/fiscalYear.ts). */
interface FiscalPeriod {
  label: number;
  endYear: number;
  calendar: "gregorian" | "hijri";
  startDate: string;
  endDate: string;
  days: number;
}
interface FiscalYears {
  declared: boolean;
  calendar: "gregorian" | "hijri";
  fiscalYearStart: number | null;
  current: FiscalPeriod;
  periods: FiscalPeriod[];
}

const GREGORIAN_MONTHS = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];

/**
 * Hijri month names. Needed because `fiscalYearStart` is a month number IN THE
 * COMPANY'S CALENDAR — showing "January" for a Hijri filer's month 1 would be a
 * plainly wrong label for Muharram.
 */
const HIJRI_MONTHS = [
  "Muharram", "Safar", "Rabi' al-Awwal", "Rabi' al-Thani", "Jumada al-Ula", "Jumada al-Akhirah",
  "Rajab", "Sha'ban", "Ramadan", "Shawwal", "Dhu al-Qi'dah", "Dhu al-Hijjah",
];
const HIJRI_MONTHS_AR = [
  "محرم", "صفر", "ربيع الأول", "ربيع الآخر", "جمادى الأولى", "جمادى الآخرة",
  "رجب", "شعبان", "رمضان", "شوال", "ذو القعدة", "ذو الحجة",
];

export default function CompanySettings() {
  const { t, lang } = useLanguage();
  const qc = useQueryClient();
  const { toast } = useToast();
  const [form, setForm] = useState<Partial<Company>>({});
  const [error, setError] = useState("");

  const { data: company, isLoading } = useQuery<Company>({
    queryKey: ["company"],
    queryFn: () => apiFetch("/companies/current"),
  });

  useEffect(() => {
    if (company) setForm(company);
  }, [company]);

  // M17.2 — the server resolves the fiscal year; this page never recomputes it.
  // Hijri boundaries come from the Umm al-Qura tables in ICU, and duplicating
  // that in the browser would be a second implementation of the same fact.
  const { data: fiscalYears } = useQuery<FiscalYears>({
    queryKey: ["company", "fiscal-years"],
    queryFn: () => apiFetch("/companies/current/fiscal-years"),
  });

  const save = useMutation({
    mutationFn: (body: Partial<Company>) =>
      apiFetch("/companies/current", { method: "PATCH", body: JSON.stringify(body) }),
    onSuccess: () => {
      setError("");
      // Invalidates the fiscal-years query too (same key prefix) — changing the
      // start month or the calendar changes every resolved boundary.
      qc.invalidateQueries({ queryKey: ["company"] });
      // M20.1 — the report pages' default window reads the GENERATED client's
      // cache, whose key is NOT ["company"]-prefixed. Without this line a
      // tenant who declares their fiscal year would keep seeing the rolling
      // window on every report for up to an hour.
      qc.invalidateQueries({ queryKey: getListFiscalYearsQueryKey() });
      toast({ title: t("Company settings saved", "تم حفظ إعدادات الشركة") });
    },
    // R-2 (G23): a refusal that carries its Arabic is shown in Arabic under the Arabic UI
    onError: (e: Error) => setError(lang === "ar" && typeof (e as ApiError).body?.errorAr === "string" ? (e as ApiError).body.errorAr : e.message),
  });

  const set = (k: keyof Company) => (e: React.ChangeEvent<HTMLInputElement>) =>
    setForm((p) => ({ ...p, [k]: e.target.value }));

  // ── L1 branding: the logo ──────────────────────────────────────────────────
  // `logoVersion` busts the <img> cache after an upload/remove — the URL is
  // stable by design (it is the API endpoint), so the version is the signal.
  const [logoVersion, setLogoVersion] = useState(0);
  const logoUrl = `${import.meta.env.BASE_URL.replace(/\/$/, "")}/api/companies/current/logo?v=${logoVersion}`;

  const uploadLogo = useMutation({
    mutationFn: (file: File) => {
      const fd = new FormData();
      fd.append("file", file);
      return apiFetch("/companies/current/logo", { method: "PUT", body: fd });
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["company"] });
      setLogoVersion((v) => v + 1);
      toast({ title: t("Logo uploaded", "تم رفع الشعار") });
    },
    onError: (e: Error) => toast({ title: t("Upload failed", "فشل الرفع"), description: e.message, variant: "destructive" }),
  });

  const removeLogo = useMutation({
    mutationFn: () => apiFetch("/companies/current/logo", { method: "DELETE" }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["company"] });
      setLogoVersion((v) => v + 1);
      toast({ title: t("Logo removed", "تمت إزالة الشعار") });
    },
    onError: (e: Error) => toast({ title: t("Failed", "فشل"), description: e.message, variant: "destructive" }),
  });

  if (isLoading) {
    return <p className="text-muted-foreground text-sm p-4">{t("Loading…", "جارٍ التحميل…")}</p>;
  }

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    save.mutate({
      name: form.name,
      nameAr: form.nameAr ?? "",
      crNumber: form.crNumber ?? "",
      vatNumber: form.vatNumber ?? "",
      // 🔴 M20.0 — NO ?? 1. That coercion was the old default reasserting
      // itself one layer up: an undeclared tenant saving their address would
      // have silently "declared" January. Undeclared stays null until the
      // tenant actually picks a month.
      fiscalYearStart: form.fiscalYearStart ?? null,
      fiscalCalendar: form.fiscalCalendar ?? "gregorian",
      // null clears it back to NOT DECLARED — a state a tenant may legitimately
      // return to, rather than leaving a stale claim that gates Zakat standing.
      // (The server also accepts "" for the same effect, for raw API callers.)
      ownershipType: form.ownershipType ?? null,
      // FA-E — "" clears it back to NOT DECLARED, exactly like ownershipType.
      // The server checks the two against each other (Income Tax Law Art. 2),
      // so a pair that states two different facts is refused, not merged.
      foreignOwnershipPct: form.foreignOwnershipPct == null ? null : Number(form.foreignOwnershipPct),
      vatTaxPeriod: form.vatTaxPeriod ?? null,
      buildingNumber: form.buildingNumber ?? "",
      street: form.street ?? "",
      district: form.district ?? "",
      city: form.city ?? "",
      postalCode: form.postalCode ?? "",
    });
  };

  return (
    <div className="space-y-6 max-w-3xl">
      <div>
        <h1 className="text-2xl font-bold text-foreground">{t("Company Settings", "إعدادات الشركة")}</h1>
        <p className="text-muted-foreground text-sm mt-1">
          {t("Your legal identity, as it appears on invoices and tax filings", "هويتك القانونية كما تظهر في الفواتير والإقرارات الضريبية")}
        </p>
      </div>

      {!company?.vatNumber && (
        <Alert variant="destructive">
          <AlertDescription className="flex items-start gap-2">
            <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" />
            <span>
              {t(
                "No VAT registration number is set. Invoices cannot be issued until you add it — it is required on every ZATCA e-invoice.",
                "لم يتم تعيين رقم التسجيل الضريبي. لا يمكن إصدار الفواتير حتى تضيفه — فهو مطلوب في كل فاتورة إلكترونية.",
              )}
            </span>
          </AlertDescription>
        </Alert>
      )}

      {error && <Alert variant="destructive" data-testid="company-settings-error"><AlertDescription>{error}</AlertDescription></Alert>}

      <form onSubmit={submit} className="space-y-6">
        <Card className="border-border bg-card">
          <CardHeader className="pb-3">
            <CardTitle className="text-base flex items-center gap-2">
              <ShieldCheck className="w-4 h-4 text-primary" />
              {t("Legal identity", "الهوية القانونية")}
            </CardTitle>
            <CardDescription>
              {t("Stamped onto every issued e-invoice (ZATCA QR code and hash)", "تُطبع على كل فاتورة إلكترونية صادرة (رمز ZATCA والتجزئة)")}
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="grid grid-cols-2 gap-4">
              <div className="space-y-1.5">
                <Label htmlFor="name">{t("Legal name *", "الاسم القانوني *")}</Label>
                <Input id="name" value={form.name ?? ""} onChange={set("name")} required />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="nameAr">{t("Arabic legal name", "الاسم القانوني بالعربية")}</Label>
                <Input id="nameAr" dir="rtl" value={form.nameAr ?? ""} onChange={set("nameAr")} />
              </div>
            </div>
            {/* Walk L5: one column at 390 px — two clipped the 15-digit VAT number */}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div className="space-y-1.5">
                <Label htmlFor="vatNumber">{t("VAT registration number", "الرقم الضريبي")}</Label>
                <Input id="vatNumber" inputMode="numeric" value={form.vatNumber ?? ""} onChange={set("vatNumber")} placeholder="3XXXXXXXXXXXXX3" />
                <p className="text-[11px] text-muted-foreground">{t("15 digits, starting and ending with 3", "15 رقماً، تبدأ وتنتهي بالرقم 3")}</p>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="crNumber">{t("CR number", "رقم السجل التجاري")}</Label>
                <Input id="crNumber" inputMode="numeric" value={form.crNumber ?? ""} onChange={set("crNumber")} placeholder="1010101010" />
                <p className="text-[11px] text-muted-foreground">{t("10 digits", "10 أرقام")}</p>
              </div>
            </div>
            {/*
              M17.2 — the fiscal year. The calendar selector comes FIRST because
              it reinterprets the month below it (1 = January vs 1 = Muharram),
              and the resolved range underneath is the whole point: the user
              sees the actual boundaries their settings produce, rather than
              being told the value is "stored for future use" as this page said
              from M11.6 until now.
            */}
            {/* R-2 (G23): the fact before the act — the controls stay (explain a refusal; do not hide the control) */}
            {company?.fiscalYearStartFrozen && (
              <Alert data-testid="fiscal-year-frozen-note">
                <AlertDescription>
                  {t(
                    "The fiscal-year start is fixed: this company has journal entries posted, and every posted figure was placed in a fiscal year by the start declared. Changing the month or the calendar is refused.",
                    "بداية السنة المالية ثابتة: لهذه الشركة قيود يومية مُرحَّلة، وكل رقم مُرحَّل وُضع في سنة مالية بحسب البداية المُعلنة. تغيير الشهر أو التقويم مرفوض.",
                  )}
                </AlertDescription>
              </Alert>
            )}
            <div className="grid grid-cols-2 gap-4 max-w-lg">
              <div className="space-y-1.5">
                <Label htmlFor="fiscalCalendar">{t("Fiscal calendar", "التقويم المالي")}</Label>
                <select
                  id="fiscalCalendar"
                  className="w-full h-9 text-sm rounded-md border border-input bg-background px-3"
                  value={form.fiscalCalendar ?? "gregorian"}
                  onChange={(e) =>
                    setForm((p) => ({ ...p, fiscalCalendar: e.target.value as Company["fiscalCalendar"] }))
                  }
                >
                  <option value="gregorian">{t("Gregorian", "ميلادي")}</option>
                  <option value="hijri">{t("Hijri (Umm al-Qura)", "هجري (أم القرى)")}</option>
                </select>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="fiscalYearStart">{t("Fiscal year starts", "تبدأ السنة المالية")}</Label>
                <select
                  id="fiscalYearStart"
                  className="w-full h-9 text-sm rounded-md border border-input bg-background px-3"
                  value={form.fiscalYearStart ?? ""}
                  onChange={(e) =>
                    setForm((p) => ({
                      ...p,
                      fiscalYearStart: e.target.value === "" ? null : Number(e.target.value),
                    }))
                  }
                >
                  {/* M20.0 — the ownership pattern: "not declared" is a choice
                      the tenant can make and return to, not a blank slot. */}
                  <option value="">{t("Not declared", "غير محددة")}</option>
                  {(form.fiscalCalendar ?? "gregorian") === "hijri"
                    ? HIJRI_MONTHS.map((m, i) => (
                        <option key={m} value={i + 1}>{t(m, HIJRI_MONTHS_AR[i])}</option>
                      ))
                    : GREGORIAN_MONTHS.map((m, i) => (
                        <option key={m} value={i + 1}>{t(m, m)}</option>
                      ))}
                </select>
              </div>
            </div>

            {/*
              M17.1 — ownership structure. Sits with the fiscal settings because
              both are "what kind of filer are you", and both gate Zakat.
              "Not declared" is offered explicitly rather than being the blank
              slot at the top of the list: a tenant should be able to SAY they
              do not know, and be able to take a claim back.
            */}
            <div className="space-y-1.5 max-w-lg">
              <Label htmlFor="ownershipType">{t("Ownership structure", "هيكل الملكية")}</Label>
              <select
                id="ownershipType"
                className="w-full h-9 text-sm rounded-md border border-input bg-background px-3"
                value={form.ownershipType ?? ""}
                onChange={(e) =>
                  setForm((p) => ({
                    ...p,
                    ownershipType: (e.target.value || null) as Company["ownershipType"],
                  }))
                }
              >
                <option value="">{t("Not declared", "غير محدد")}</option>
                <option value="SAUDI_GCC">{t("100% Saudi / GCC-owned", "مملوكة بالكامل لسعوديين أو خليجيين")}</option>
                <option value="FOREIGN">{t("Foreign-owned", "مملوكة لأجانب")}</option>
                <option value="MIXED">{t("Mixed ownership", "ملكية مختلطة")}</option>
              </select>
              <p className="text-[11px] text-muted-foreground">
                {t(
                  "Decides which tax applies: a 100 % Saudi/GCC-owned company pays Zakat; a foreign-owned company pays income tax; a mixed-owned company pays income tax on its non-Saudi share (declare that share below) — the Zakat on its Saudi share is not computed here yet.",
                  "يحدد الضريبة التي تنطبق: الشركة المملوكة بالكامل لسعوديين أو خليجيين تدفع الزكاة؛ والمملوكة لأجانب تدفع ضريبة الدخل؛ والمختلطة تدفع ضريبة الدخل على الحصة غير السعودية (أدخلها أدناه) — ولا تُحتسب هنا بعدُ الزكاة على حصتها السعودية.",
                )}
              </p>
            </div>

            {/*
              FA-E — the share subject to INCOME TAX. It sits directly under the
              ownership structure because the two are ONE declaration read two
              ways: Income Tax Law Art. 2 taxes the non-Saudi/non-GCC share and
              Zakat Regulations Art. 6(1) takes the rest. The server refuses a
              pair that states different facts rather than preferring one.

              🔴 Blank means NOT DECLARED, and the Art. 17 pool says so instead
              of computing on an assumed 0 — which would read exactly like a
              company that owes no income tax.
            */}
            <div className="space-y-1.5 max-w-lg">
              <Label htmlFor="foreignOwnershipPct">{t("Non-Saudi / non-GCC ownership share (%)", "حصة الملكية غير السعودية/غير الخليجية (%)")}</Label>
              <Input
                id="foreignOwnershipPct"
                data-testid="input-foreign-ownership-pct"
                type="number"
                min={0}
                max={100}
                step="0.01"
                dir="ltr"
                placeholder={t("Not declared", "غير محدد")}
                value={form.foreignOwnershipPct ?? ""}
                onChange={(e) =>
                  setForm((p) => ({
                    ...p,
                    foreignOwnershipPct: e.target.value === "" ? null : Number(e.target.value),
                  }))
                }
              />
              <p className="text-[11px] text-muted-foreground">
                {t(
                  "The part of the company subject to income tax rather than Zakat (Income Tax Law Art. 2; Zakat Regulations Art. 6(1)). Shares owned directly or indirectly count (Income Tax Law Art. 2(a)). 100% Saudi/GCC-owned is 0. The Income Tax Pool working paper needs this and will not assume it.",
                  "الجزء الخاضع لضريبة الدخل بدل الزكاة (نظام ضريبة الدخل المادة 2؛ المادة 6(1) من اللائحة التنفيذية لجباية الزكاة). وتُحتسب الحصص المملوكة بشكل مباشر أو غير مباشر (نظام ضريبة الدخل، المادة 2(أ)). والمملوكة بالكامل لسعوديين أو خليجيين تساوي صفرًا. وتحتاج ورقة عمل مجموعات الأصول لضريبة الدخل هذا الرقم ولا تفترضه.",
                )}
              </p>
            </div>

            {/*
              FA-F — the VAT TAX PERIOD. It sits with the other declarations
              because it is one: VAT IR Art. 52(5) opens a capital asset's first
              twelve-month adjustment window at the start of the tax period of
              acquisition and files each adjustment in the return for the last
              tax period inside that window, so monthly and quarterly give
              different windows and different returns for the same purchase.

              🔴 It is asked, not inferred from turnover: Art. 58's threshold
              is not the only way a period is assigned.
            */}
            <div className="space-y-1.5 max-w-lg">
              <Label htmlFor="vatTaxPeriod">{t("VAT tax period", "الفترة الضريبية للقيمة المضافة")}</Label>
              <select
                id="vatTaxPeriod"
                data-testid="select-vat-tax-period"
                className="w-full h-9 text-sm rounded-md border border-input bg-background px-3"
                value={form.vatTaxPeriod ?? ""}
                onChange={(e) =>
                  setForm((p) => ({
                    ...p,
                    vatTaxPeriod: (e.target.value || null) as Company["vatTaxPeriod"],
                  }))
                }
              >
                <option value="">{t("Not declared", "غير محددة")}</option>
                <option value="monthly">{t("Monthly", "شهرية")}</option>
                <option value="quarterly">{t("Quarterly", "ربع سنوية")}</option>
              </select>
              <p className="text-[11px] text-muted-foreground">
                {t(
                  "The period ZATCA assigned you (VAT IR Art. 58). The capital-asset adjustment working paper places its twelve-month windows and names the return each adjustment belongs to from this, and will not guess it.",
                  "الفترة التي حددتها الهيئة (المادة 58 من اللائحة). وعلى أساسها تُحدد ورقة عمل تعديل الأصول الرأسمالية فتراتها الاثني عشرية والإقرار الذي يخصه كل تعديل، ولا تخمّنها.",
                )}
              </p>
            </div>

            {fiscalYears && !fiscalYears.declared && (
              /*
                M20.0/F13 — THE ASK, in the place declarations are made. Specific
                enough to act on (F11's wording rule): what is not set, what the
                platform does meanwhile, and what setting it changes.
              */
              <div className="rounded-md border border-amber-300/40 bg-attention-surface/5 p-3 max-w-lg">
                <p className="text-xs text-foreground">
                  {t(
                    "Your financial year hasn't been set. Reports show the last 12 months until it is — choose the month it starts above, and they will follow your year instead.",
                    "لم تُحدَّد سنتك المالية. تعرض التقارير آخر 12 شهراً إلى أن تُحدَّد — اختر شهر بدايتها أعلاه لتتبع التقارير سنتك.",
                  )}
                </p>
              </div>
            )}

            {fiscalYears && fiscalYears.declared && fiscalYears.current && (
              <div className="rounded-md border border-border bg-secondary/20 p-3 max-w-lg space-y-1">
                <p className="text-xs font-medium text-foreground">
                  {t("Current fiscal year", "السنة المالية الحالية")}
                  {" · "}
                  {/* M20.3 — the AH (or Gregorian) year, placed by its Gregorian
                      span. A bare Hijri number was a fact only one reader could
                      place. */}
                  <span className="font-mono">{fiscalPeriodLabel(fiscalYears.current, lang)}</span>
                </p>
                <p className="text-[11px] text-muted-foreground font-mono">
                  {fiscalYears.current.startDate} → {fiscalYears.current.endDate}
                  {" · "}
                  {fiscalYears.current.days} {t("days", "يوماً")}
                </p>
                {(form.fiscalCalendar ?? "gregorian") !== fiscalYears.calendar && (
                  <p className="text-[11px] text-attention-surface">
                    {t(
                      "Unsaved calendar change — save to see the new boundaries.",
                      "تغيير غير محفوظ في التقويم — احفظ لعرض الحدود الجديدة.",
                    )}
                  </p>
                )}
              </div>
            )}
          </CardContent>
        </Card>

        <Card className="border-border bg-card">
          <CardHeader className="pb-3">
            <CardTitle className="text-base">{t("National address", "العنوان الوطني")}</CardTitle>
            <CardDescription>
              {t("Optional today; required for ZATCA Phase 2 invoices", "اختياري حالياً؛ مطلوب لفواتير المرحلة الثانية")}
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="grid grid-cols-2 gap-4">
              <div className="space-y-1.5">
                <Label htmlFor="buildingNumber">{t("Building number", "رقم المبنى")}</Label>
                <Input id="buildingNumber" inputMode="numeric" value={form.buildingNumber ?? ""} onChange={set("buildingNumber")} placeholder="1234" />
                <p className="text-[11px] text-muted-foreground">{t("4 digits", "4 أرقام")}</p>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="street">{t("Street", "الشارع")}</Label>
                <Input id="street" value={form.street ?? ""} onChange={set("street")} />
              </div>
            </div>
            <div className="grid grid-cols-3 gap-4">
              <div className="space-y-1.5">
                <Label htmlFor="district">{t("District", "الحي")}</Label>
                <Input id="district" value={form.district ?? ""} onChange={set("district")} />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="city">{t("City", "المدينة")}</Label>
                <Input id="city" value={form.city ?? ""} onChange={set("city")} />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="postalCode">{t("Postal code", "الرمز البريدي")}</Label>
                <Input id="postalCode" inputMode="numeric" value={form.postalCode ?? ""} onChange={set("postalCode")} placeholder="12212" />
                <p className="text-[11px] text-muted-foreground">{t("5 digits", "5 أرقام")}</p>
              </div>
            </div>
          </CardContent>
        </Card>

        <Button type="submit" data-testid="button-save-company" disabled={save.isPending}>
          {save.isPending ? t("Saving…", "جارٍ الحفظ…") : t("Save changes", "حفظ التغييرات")}
        </Button>
      </form>

      <Card className="border-border bg-card">
        <CardHeader className="pb-3">
          <CardTitle className="text-base">{t("Logo", "الشعار")}</CardTitle>
          <CardDescription>
            {t(
              "Appears on the printed invoice header. Without one, the invoice carries your registered name alone.",
              "يظهر في ترويسة الفاتورة المطبوعة. بدونه تحمل الفاتورة الاسم المسجل فقط.",
            )}
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          {company?.hasLogo && (
            <div className="flex items-center gap-4">
              <img src={logoUrl} alt={t("Company logo", "شعار الشركة")} className="max-h-16 max-w-[180px] rounded border border-border bg-white p-1" />
              <Button type="button" variant="outline" size="sm" onClick={() => removeLogo.mutate()} disabled={removeLogo.isPending}>
                {removeLogo.isPending ? t("Removing…", "جارٍ الإزالة…") : t("Remove", "إزالة")}
              </Button>
            </div>
          )}
          <div className="space-y-1.5">
            <Label htmlFor="logo-file">
              {company?.hasLogo ? t("Replace logo", "استبدال الشعار") : t("Upload logo", "رفع الشعار")}
            </Label>
            <Input
              id="logo-file"
              type="file"
              accept="image/png,image/jpeg,image/svg+xml"
              disabled={uploadLogo.isPending}
              onChange={(e) => {
                const f = e.target.files?.[0];
                if (f) uploadLogo.mutate(f);
                e.target.value = "";
              }}
            />
            <p className="text-[11px] text-muted-foreground">{t("PNG, JPG or SVG, up to 2 MB", "PNG أو JPG أو SVG، حتى 2 م.ب")}</p>
          </div>
        </CardContent>
      </Card>

      <ControlSettingsSection />
      <BankDetailChangesSection />
      <ControlFlagsSection />
    </div>
  );
}
