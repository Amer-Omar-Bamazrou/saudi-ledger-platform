import { useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { apiFetch, fmtNum } from "@/lib/api";
import { useLanguage } from "@/contexts/LanguageContext";
import { statusLabel } from "@/lib/statusLabel";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Banknote, Play } from "lucide-react";
import { useToast } from "@/hooks/use-toast";
import { submittedToast } from "@/components/SubmittedToast";
import { BankPicker } from "@/components/payments/shared";
import { ApiError } from "@/lib/api";
import { Withheld } from "@/components/Withheld";

import type { CreatePayrollRunInput, EmployeeTotals, FieldAccess, PayPayrollRunGosiInput, PayPayrollRunInput, PayrollItem, PayrollLeftOutEmployee, PayrollRunDetail, PayrollRunListItem } from "@workspace/api-client-react";
import { businessToday } from "@workspace/shared";

/** Request bodies go through the GENERATED input types (contract batch 4): a request the server does not accept is a compile error here. */
const json = { create: (b: CreatePayrollRunInput) => JSON.stringify(b), pay: (b: PayPayrollRunInput) => JSON.stringify(b), payGosi: (b: PayPayrollRunGosiInput) => JSON.stringify(b) };

/** DR-41: the pay path's refusals, titled by their CODE in both languages (the server's sentence is the description). */
const PAY_REFUSALS: Record<string, [string, string]> = {
  payroll_payable_already_settled: ["Not paid — a bank line already paid this run, or is waiting to", "لم يُدفع — سطر بنكي دفع هذا المسير بالفعل أو بانتظار ذلك"],
  payroll_already_paid: ["This payroll run is already paid", "مسير الرواتب هذا مدفوع بالفعل"],
  payroll_not_approved: ["Approve the payroll run before paying it", "اعتمد مسير الرواتب قبل دفعه"],
};

/** GOSI (Phase 18): the GOSI pay path's refusals, titled by their CODE in both languages. */
const GOSI_PAY_REFUSALS: Record<string, [string, string]> = {
  payroll_gosi_payable_already_settled: ["Not paid — a bank line already paid this run's GOSI, or is waiting to", "لم يُدفع — سطر بنكي دفع تأمينات هذا المسير بالفعل أو بانتظار ذلك"],
  payroll_gosi_already_paid: ["This run's GOSI is already paid", "تأمينات هذا المسير مدفوعة بالفعل"],
  payroll_gosi_nothing_due: ["This run carries no GOSI to pay", "لا توجد تأمينات مستحقة على هذا المسير"],
  payroll_not_approved: ["Approve the payroll run before paying its GOSI", "اعتمد مسير الرواتب قبل دفع تأميناته"],
  gosi_invoiced_amount_invalid: ["GOSI's invoiced amount must be a positive amount", "يجب أن يكون المبلغ المفوتر من التأمينات مبلغًا موجبًا"],
};

/**
 * Why a run left an employee out, in both languages (the contract's PayrollLeftOutEmployee.reason). Owner item 3
 * (2026-11-23): a leaver's final part-month is not paid automatically until the accountant answers how it is paid.
 */
const LEFT_OUT_REASON: Record<PayrollLeftOutEmployee["reason"], [string, string]> = {
  pay_not_set: ["pay not set", "لم يُحدَّد الراتب"],
  ends_in_period: ["leaves this month — the final part-month is not paid automatically", "تنتهي خدمته هذا الشهر — لا يُصرف الجزء الأخير من الشهر تلقائيًا"],
  ended_before_period: ["end date before this month, still marked active", "انتهت خدمته قبل هذا الشهر ولا يزال نشطًا"],
};
const leftOutReason = (l: PayrollLeftOutEmployee, t: (en: string, ar: string) => string) => t(...LEFT_OUT_REASON[l.reason]);

/**
 * 🔴 GOSI (Phase 18): generating or approving a run can be refused for a GOSI reason. The refusal is titled AND
 * explained here in both languages (the server's sentence is English), keyed on the code; the employees a
 * `gosi_regime_required` refusal names come from its body.
 */
function runRefusal(e: Error, t: (en: string, ar: string) => string): { title: string; description: string } | null {
  if (!(e instanceof ApiError)) return null;
  if (e.code === "gosi_regime_required") {
    const names = ((e.body?.employees ?? []) as Array<{ name: string; nameAr: string | null }>);
    return {
      title: t("GOSI law not stated", "نظام التأمينات غير محدَّد"),
      description: t(
        `Set the GOSI law (from contribution history, not the hire date) for: ${names.map((n) => n.name).join(", ")} — on the Employees page, then generate again. Nothing was created.`,
        `حدّد نظام التأمينات (من سجل الاشتراكات، لا من تاريخ التعيين) للموظفين: ${names.map((n) => n.nameAr || n.name).join("، ")} — من صفحة الموظفين، ثم أنشئ المسير مجددًا. لم يُنشأ شيء.`,
      ),
    };
  }
  if (e.code === "payroll_no_pay_set") {
    const names = ((e.body?.leftOut ?? []) as PayrollLeftOutEmployee[]).map((n) => n.name);
    return {
      title: t("No employee has pay set", "لم يُحدَّد راتب أي موظف"),
      description: t(
        `Every active employee's pay is not set (${names.join(", ")}). An accountant or admin sets each one's pay on the Employees page. Nothing was created.`,
        `لم يُحدَّد راتب أي موظف نشط (${names.join("، ")}). يحدّد المحاسب أو المسؤول راتب كل منهم من صفحة الموظفين. لم يُنشأ شيء.`,
      ),
    };
  }
  // 🔴 19B S2a (D8 O2): an accountant or admin prepares and submits a run; a bookkeeper's Generate or Submit is refused by
  // the route grant (payroll create; submit resolves to create). Explained here with the step that exists.
  if (e.code === "requires_approval_authority" && e.body?.resource === "payroll" && e.body?.action === "create") {
    return {
      title: t("An accountant or admin prepares payroll", "يُعِدّ مسير الرواتب محاسبٌ أو مسؤول"),
      description: t(
        // 🔴 19B exit (walk defect 10): says what the role is shown — net pay and the GOSI totals show (13.1); each
        // person's salary and allowances are withheld. It said "without the pay figures".
        "Payroll runs are generated and submitted by an accountant or admin, who can read pay. Your role can see each run, who it leaves out, and its net pay and GOSI totals; each person's salary and allowances are withheld. Nothing was changed.",
        "يُنشئ مسيرات الرواتب ويقدّمها للاعتماد محاسبٌ أو مسؤول ممن يطّلعون على الرواتب. ويتيح لك دورك رؤية كل مسير ومن استُبعد منه، وإجمالي صافي الرواتب واشتراكات التأمينات الاجتماعية؛ أما رواتب الأفراد وبدلاتهم فمحجوبة. لم يتغيّر شيء.",
      ),
    };
  }
  if (e.code === "payroll_nobody_payable") {
    const left = (e.body?.leftOut ?? []) as PayrollLeftOutEmployee[];
    return {
      title: t("This run would pay nobody", "لن يُصرف في هذا المسير لأحد"),
      description: t(
        `Every employee is left out: ${left.map((l) => `${l.name} (${leftOutReason(l, t)})`).join(", ")}. Nothing was created.`,
        `جميع الموظفين مستبعدون: ${left.map((l) => `${l.name} (${leftOutReason(l, t)})`).join("، ")}. لم يُنشأ شيء.`,
      ),
    };
  }
  if (e.code === "gosi_rate_unknown_for_period") {
    return {
      title: t("No GOSI rate for this period", "لا نسبة تأمينات لهذه الفترة"),
      description: t(
        `No GOSI rate is recorded for ${e.body?.period ?? "this period"} under an employee's GOSI law (the 2024 law's rates start in July 2024, when it took effect), so the run is not computed at a guessed rate. Check the period and each employee's GOSI law. Nothing was created.`,
        `لا نسبة تأمينات مسجلة للفترة ${e.body?.period ?? ""} وفق نظام التأمينات لأحد الموظفين (تبدأ نسب نظام 2024 من يوليو 2024، تاريخ نفاذه)، فلا يُحسب المسير بنسبة مُخمَّنة. تحقّق من الفترة ومن نظام التأمينات لكل موظف. لم يُنشأ شيء.`,
      ),
    };
  }
  if (e.code === "payroll_run_regenerate_required") {
    return {
      title: t("Generate this run again", "أعد إنشاء هذا المسير"),
      description: t(
        `Payroll run ${e.body?.period ?? ""} was computed before GOSI contributions were brought up to date (the law regime, basic pay plus housing up to SAR 45,000, the current rates). Reject it and generate the run for that period again. Nothing was posted.`,
        `حُسب مسير الرواتب ${e.body?.period ?? ""} قبل تحديث اشتراكات التأمينات (نظام التأمينات، والأساسي مع السكن حتى 45,000 ريال، والنسب الحالية). ارفضه وأنشئ مسير تلك الفترة مجددًا. لم يُرحَّل شيء.`,
      ),
    };
  }
  return null;
}

const STATUS_STYLES: Record<string, string> = { draft: "bg-attention-surface/20 text-attention", approved: "bg-positive-surface/20 text-positive", paid: "bg-info-surface/20 text-info" };

export default function Payroll() {
  const [open, setOpen] = useState(false);
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [period, setPeriod] = useState(businessToday().slice(0, 7));
  // DR-41: paying an approved run's net pay (Dr Salaries Payable / Cr the bank) — never the salary expense again
  const [payRun, setPayRun] = useState<PayrollRunListItem | null>(null);
  const [payBank, setPayBank] = useState("");
  const [paidAt, setPaidAt] = useState(businessToday());
  // GOSI (Phase 18): paying a run's GOSI (Dr GOSI Payable / Cr the bank) — never the GOSI expense again
  const [gosiRun, setGosiRun] = useState<PayrollRunListItem | null>(null);
  const [gosiBank, setGosiBank] = useState("");
  const [gosiPaidAt, setGosiPaidAt] = useState(businessToday());
  // GOSI decision 22: GOSI's invoiced amount (optional) and its reference; the difference from the accrual is shown, never posted.
  const [gosiInvoiced, setGosiInvoiced] = useState("");
  const [gosiInvoiceRef, setGosiInvoiceRef] = useState("");
  const qc = useQueryClient();
  const { toast } = useToast();
  const { t, lang } = useLanguage();

  const { data: runs = [], isLoading } = useQuery<PayrollRunListItem[]>({ queryKey: ["payroll"], queryFn: () => apiFetch("/payroll") });
  const { data: detail } = useQuery<PayrollRunDetail>({ queryKey: ["payroll", selectedId], queryFn: () => apiFetch(`/payroll/${selectedId}`), enabled: selectedId !== null });
  // 🔴 19B S2a: what this role may read of a payroll line (a pay figure it may not read is absent from the response,
  // and marked here, never shown blank or zero), and how many active employees a run would leave out (pay not set).
  const { data: access } = useQuery<FieldAccess>({ queryKey: ["payroll", "field-access"], queryFn: () => apiFetch("/payroll/field-access") });
  const { data: activeTotals } = useQuery<{ totals: EmployeeTotals }>({ queryKey: ["employees", "active-totals"], queryFn: () => apiFetch("/employees?status=active&limit=1"), enabled: open });
  const payCell = (item: PayrollItem, f: "basicSalary" | "gosiEmployee" | "gosiEmployer" | "netPay") =>
    item[f] === undefined ? <Withheld cls={access?.fields[f]?.class ?? "compensation"} testId={`payroll-withheld-${f}-${item.id}`} /> : fmtNum(item[f] as number);
  /**
   * 🔴 19B S2a (owner item 2): a run's basic/allowances SPLIT is pay (the ledger posts gross only; with one person drawing
   * allowances it is that person's figure), so the server withholds it from a role without pay read — marked, never 0.
   * Gross, net and both GOSI totals stay: the run's journal entry carries them (D1).
   */
  const runTotal = (run: { id: number; totalBasicSalary: number; totalAllowances: number }, f: "totalBasicSalary" | "totalAllowances") =>
    run[f] === undefined ? <Withheld cls="compensation" testId={`payroll-withheld-${f}-${run.id}`} /> : fmtNum(run[f]);

  const generateMut = useMutation({
    mutationFn: (p: string) => apiFetch("/payroll", { method: "POST", body: json.create({ period: p }) }),
    onSuccess: (run) => {
      qc.invalidateQueries({ queryKey: ["payroll"] });
      setOpen(false);
      const left = (run as { leftOut?: PayrollLeftOutEmployee[] })?.leftOut ?? [];
      const named = (sep: string) => left.map((l) => `${l.name} (${leftOutReason(l, t)})`).join(sep);
      toast({ title: t("Payroll run generated", "تم إنشاء مسير الرواتب"), description: left.length ? t(`${left.length} employee(s) left out: ${named(", ")}`, `استُبعد ${left.length} موظف: ${named("، ")}`) : undefined });
    },
    onError: (e: Error) => { const r = runRefusal(e, t); toast({ title: r?.title ?? t("Error", "خطأ"), description: r?.description ?? e.message, variant: "destructive" }); },
  });

  // 🔴 Phase 18 R-12 — DR-18 (c), register §11.118: a draft run is submitted for approval from its own row (the
  // preparer's act, `create` authority), so the approvals queue is not the only place it can be done.
  const submitMut = useMutation({
    mutationFn: (id: number) => apiFetch(`/payroll/${id}/submit`, { method: "POST" }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["payroll"] });
      qc.invalidateQueries({ queryKey: ["approvals", "pending"] });
      toast(submittedToast(t));
    },
    onError: (e: Error) => { const r = runRefusal(e, t); toast({ title: r?.title ?? t("Not submitted", "لم يُقدَّم"), description: r?.description ?? e.message, variant: "destructive" }); },
  });

  const approveMut = useMutation({
    mutationFn: (id: number) => apiFetch(`/payroll/${id}/approve`, { method: "POST" }),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ["payroll"] }); toast({ title: t("Payroll approved", "تمت الموافقة على مسير الرواتب") }); },
    onError: (e: Error) => { const r = runRefusal(e, t); toast({ title: r?.title ?? t("Error", "خطأ"), description: r?.description ?? e.message, variant: "destructive" }); },
  });

  const payMut = useMutation({
    mutationFn: (v: { id: number; body: PayPayrollRunInput }) => apiFetch(`/payroll/${v.id}/pay`, { method: "POST", body: json.pay(v.body) }),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ["payroll"] }); setPayRun(null); toast({ title: t("Net pay recorded — Salaries Payable settled", "سُجِّل صافي الرواتب — سُوِّيت الرواتب المستحقة") }); },
    onError: (e: Error) => {
      const pair = e instanceof ApiError && e.code ? PAY_REFUSALS[e.code] : undefined;
      toast({ title: pair ? t(pair[0], pair[1]) : t("Error", "خطأ"), description: e.message, variant: "destructive" });
    },
  });

  const gosiMut = useMutation({
    mutationFn: (v: { id: number; body: PayPayrollRunGosiInput }) => apiFetch(`/payroll/${v.id}/gosi/pay`, { method: "POST", body: json.payGosi(v.body) }),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ["payroll"] }); setGosiRun(null); toast({ title: t("GOSI payment recorded — GOSI Payable settled", "سُجِّلت دفعة التأمينات — سُوِّيت التأمينات المستحقة") }); },
    onError: (e: Error) => {
      const pair = e instanceof ApiError && e.code ? GOSI_PAY_REFUSALS[e.code] : undefined;
      toast({ title: pair ? t(pair[0], pair[1]) : t("Error", "خطأ"), description: e.message, variant: "destructive" });
    },
  });

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-bold text-foreground">{t("Payroll", "الرواتب")}</h1>
          <p className="text-muted-foreground text-sm mt-1">{t("Saudi payroll processing · GOSI · WPS-ready", "معالجة رواتب سعودية · GOSI · متوافق مع WPS")}</p>
        </div>
        <Dialog open={open} onOpenChange={setOpen}>
          <DialogTrigger asChild><Button className="gap-2" data-testid="payroll-run-open"><Play className="w-4 h-4" /> {t("Run Payroll", "تشغيل الرواتب")}</Button></DialogTrigger>
          <DialogContent className="max-w-sm">
            <DialogHeader><DialogTitle>{t("Generate Payroll Run", "إنشاء مسير رواتب")}</DialogTitle></DialogHeader>
            <div className="mt-2 space-y-3">
              <div><Label className="text-xs text-muted-foreground">{t("Period (YYYY-MM)", "الفترة (السنة-الشهر)")}</Label><Input type="month" value={period} onChange={e=>setPeriod(e.target.value)} className="mt-1 h-8 text-sm" data-testid="payroll-generate-period" /></div>
              {(activeTotals?.totals.payNotSetCount ?? 0) > 0 && (
                <p className="text-xs text-attention" data-testid="payroll-generate-pay-not-set">{t(`${activeTotals!.totals.payNotSetCount} active employee(s) have no pay set: the run leaves them out and names them — nothing is computed at zero.`, `${activeTotals!.totals.payNotSetCount} من الموظفين النشطين لم يُحدَّد راتبهم: يستبعدهم المسير ويذكر أسماءهم — لا يُحتسب لهم صفر.`)}</p>
              )}
              <p className="text-xs text-muted-foreground">{t("This will generate payroll items for the active employees from their current salary setup. Anyone whose service ends this month, anyone still marked active whose service ended earlier, and anyone whose pay is not set is named and not paid: a leaver's final part-month is not paid automatically. GOSI is computed for the period from each employee's GOSI law, on basic pay plus housing up to SAR 45,000.", "سيُنشئ هذا بنود الرواتب للموظفين النشطين من إعداد الراتب الحالي. ومن تنتهي خدمته هذا الشهر، ومن لا يزال نشطًا وقد انتهت خدمته قبله، ومن لم يُحدَّد راتبه، يُذكر اسمه ولا يُصرف له: لا يُصرف الجزء الأخير من شهر المغادر تلقائيًا. وتُحسب التأمينات للفترة وفق نظام التأمينات لكل موظف، على الأساسي مع السكن حتى 45,000 ريال.")}</p>
            </div>
            <Button className="w-full mt-4" data-testid="payroll-generate" onClick={()=>generateMut.mutate(period)} disabled={generateMut.isPending}>{generateMut.isPending ? t("Generating...", "جارٍ الإنشاء...") : t("Generate Payroll", "إنشاء مسير الرواتب")}</Button>
          </DialogContent>
        </Dialog>
        <Dialog open={payRun !== null} onOpenChange={(o)=>{ if (!o) setPayRun(null); }}>
          <DialogContent className="max-w-sm" data-testid="payroll-pay-dialog">
            <DialogHeader><DialogTitle>{t("Pay net salaries", "دفع صافي الرواتب")} — {payRun?.period}</DialogTitle></DialogHeader>
            <div className="mt-2 space-y-3">
              <p className="text-sm">{t("Net pay", "صافي الراتب")}: <span className="font-mono font-semibold" dir="ltr">{payRun ? fmtNum(payRun.totalNetPay) : ""}</span></p>
              <BankPicker value={payBank} onChange={setPayBank} testId="payroll-pay-bank" label={t("Paid from", "دُفع من")} />
              <div><Label className="text-xs text-muted-foreground">{t("Paid on", "تاريخ الدفع")}</Label><Input type="date" dir="ltr" value={paidAt} onChange={e=>setPaidAt(e.target.value)} className="mt-1 h-8 text-sm" data-testid="payroll-pay-date" /></div>
              <p className="text-xs text-muted-foreground">{t("The salaries were expensed when the run was approved; paying settles Salaries Payable from the bank. If the bank's salary line is imported later, reconcile it to this payment rather than categorising it.", "سُجِّلت الرواتب مصروفًا عند اعتماد المسير؛ والدفع يسوّي الرواتب المستحقة من البنك. وإذا استُورد سطر الرواتب البنكي لاحقًا فطابقه مع هذه الدفعة بدل تصنيفه.")}</p>
            </div>
            <Button className="w-full mt-4" data-testid="payroll-pay-submit" disabled={!payBank || !paidAt || payMut.isPending} onClick={()=>payRun && payMut.mutate({ id: payRun.id, body: { bankAccountId: Number(payBank), paidAt } })}>{payMut.isPending ? t("Recording...", "جارٍ التسجيل...") : t("Record payment", "تسجيل الدفعة")}</Button>
          </DialogContent>
        </Dialog>
        <Dialog open={gosiRun !== null} onOpenChange={(o)=>{ if (!o) setGosiRun(null); }}>
          <DialogContent className="max-w-sm" data-testid="payroll-gosi-dialog">
            <DialogHeader><DialogTitle>{t("Pay GOSI", "دفع التأمينات")} — {gosiRun?.period}</DialogTitle></DialogHeader>
            <div className="mt-2 space-y-3">
              <p className="text-sm">{t("Employee + employer contributions", "اشتراكات الموظف وصاحب العمل")}: <span className="font-mono font-semibold" dir="ltr">{gosiRun ? fmtNum(gosiRun.totalGosiEmployee + gosiRun.totalGosiEmployer) : ""}</span></p>
              <BankPicker value={gosiBank} onChange={setGosiBank} testId="payroll-gosi-bank" label={t("Paid from", "دُفع من")} />
              <div><Label className="text-xs text-muted-foreground">{t("GOSI's invoiced amount (if it differs)", "المبلغ المفوتر من التأمينات (إن اختلف)")}</Label><Input type="number" dir="ltr" value={gosiInvoiced} onChange={e=>setGosiInvoiced(e.target.value)} className="mt-1 h-8 text-sm" data-testid="payroll-gosi-invoiced" /></div>
              <div><Label className="text-xs text-muted-foreground">{t("GOSI invoice reference", "رقم فاتورة التأمينات")}</Label><Input dir="ltr" value={gosiInvoiceRef} onChange={e=>setGosiInvoiceRef(e.target.value)} className="mt-1 h-8 text-sm" /></div>
              {gosiRun && gosiInvoiced !== "" && Number.isFinite(Number(gosiInvoiced)) && (
                <p className="text-xs" data-testid="payroll-gosi-difference">{t("Difference from the accrual (a reconciling item, not posted)", "الفرق عن المستحق (بند تسوية، لا يُرحَّل)")}: <span className="font-mono" dir="ltr">{fmtNum(Math.round((Number(gosiInvoiced) - gosiRun.totalGosiEmployee - gosiRun.totalGosiEmployer) * 100) / 100)}</span></p>
              )}
              <div><Label className="text-xs text-muted-foreground">{t("Paid on", "تاريخ الدفع")}</Label><Input type="date" dir="ltr" value={gosiPaidAt} onChange={e=>setGosiPaidAt(e.target.value)} className="mt-1 h-8 text-sm" data-testid="payroll-gosi-date" /></div>
              <p className="text-xs text-muted-foreground">{t("The employer share was expensed and the employee share withheld when the run was approved; paying settles GOSI Payable from the bank. GOSI is due by the 15th of the following month. If the bank's GOSI line is imported later, reconcile it to this payment rather than categorising it.", "سُجِّلت حصة صاحب العمل مصروفًا واستُقطعت حصة الموظف عند اعتماد المسير؛ والدفع يسوّي التأمينات المستحقة من البنك. وتستحق التأمينات بحلول اليوم 15 من الشهر التالي. وإذا استُورد سطر التأمينات البنكي لاحقًا فطابقه مع هذه الدفعة بدل تصنيفه.")}</p>
            </div>
            <Button className="w-full mt-4" data-testid="payroll-gosi-submit" disabled={!gosiBank || !gosiPaidAt || gosiMut.isPending} onClick={()=>gosiRun && gosiMut.mutate({ id: gosiRun.id, body: { bankAccountId: Number(gosiBank), paidAt: gosiPaidAt, invoicedAmount: gosiInvoiced === "" ? null : Number(gosiInvoiced), gosiInvoiceReference: gosiInvoiceRef.trim() || null } })}>{gosiMut.isPending ? t("Recording...", "جارٍ التسجيل...") : t("Record GOSI payment", "تسجيل دفعة التأمينات")}</Button>
          </DialogContent>
        </Dialog>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-5 gap-4">
        {runs.length > 0 && (() => {
          const last = runs[0];
          return [
            [t("Net Pay", "صافي الراتب"), fmtNum(last.totalNetPay), "text-primary"],
            [t("Basic Salary", "الراتب الأساسي"), runTotal(last, "totalBasicSalary"), "text-foreground"],
            [t("Allowances", "البدلات"), runTotal(last, "totalAllowances"), "text-muted-foreground"],
            [t("GOSI (Employee)", "GOSI (الموظف)"), fmtNum(last.totalGosiEmployee), "text-attention"],
            [t("GOSI (Employer)", "GOSI (صاحب العمل)"), fmtNum(last.totalGosiEmployer), "text-negative"],
          ].map(([l,v,c])=>(
            <Card key={String(l)} className="border-border bg-card"><CardHeader className="pb-2"><CardTitle className="text-xs text-muted-foreground">{l}</CardTitle></CardHeader><CardContent><div className={`text-lg font-bold font-mono ${c}`}>{v}</div><div className="text-xs text-muted-foreground mt-1">{last.period}</div></CardContent></Card>
          ));
        })()}
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-5 gap-4">
        <Card className="col-span-2 border-border bg-card">
          <CardHeader className="pb-2"><CardTitle className="text-sm text-muted-foreground">{t("Payroll Runs", "مسيرات الرواتب")}</CardTitle></CardHeader>
          <CardContent>
            {isLoading ? <div className="text-muted-foreground text-sm">{t("Loading...", "جارٍ التحميل...")}</div> : runs.length === 0 ? (
              <div className="text-center py-8 text-muted-foreground"><Banknote className="w-8 h-8 mx-auto mb-3 opacity-40" /><p className="text-sm">{t("No payroll runs yet.", "لا توجد مسيرات رواتب بعد.")}</p></div>
            ) : (
              <div className="space-y-2">
                {runs.map(r=>(
                  <div data-row key={r.id} data-testid={`payroll-run-${r.id}`} className={`flex items-center justify-between p-3 rounded-lg border cursor-pointer transition-colors ${selectedId===r.id?"border-primary/40 bg-primary/5":"border-border hover:bg-secondary/20"}`} onClick={()=>setSelectedId(selectedId===r.id?null:r.id)}>
                    <div>
                      <div className="font-mono text-sm font-semibold">{r.period}</div>
                      <div className="text-xs text-muted-foreground mt-0.5">{fmtNum(r.totalNetPay)} {t("net", "صافي")}</div>
                      {r.leftOut.length > 0 && <div className="text-xs text-attention mt-0.5" data-testid={`payroll-left-out-count-${r.id}`}>{t(`${r.leftOut.length} left out`, `${r.leftOut.length} مستبعد`)}</div>}
                    </div>
                    <div className="flex items-center gap-2">
                      <Badge className={`text-xs ${STATUS_STYLES[r.status]??""}`}>{statusLabel(r.status, lang)}</Badge>
                      {/* R-12 (DR-18 c): a preparer's Submit, beside Approve — shown by state, refused by the server by name. */}
                      {r.status==="draft"&&<Button variant="ghost" size="sm" className="h-6 text-xs" data-testid={`payroll-submit-${r.id}`} disabled={submitMut.isPending} onClick={ev=>{ev.stopPropagation();submitMut.mutate(r.id);}}>{t("Submit", "تقديم للاعتماد")}</Button>}
                      {r.status==="draft"&&<Button variant="ghost" size="sm" className="h-6 text-xs text-positive" onClick={ev=>{ev.stopPropagation();approveMut.mutate(r.id);}}>{t("Approve", "موافقة")}</Button>}
                      {r.status==="approved"&&<Button variant="ghost" size="sm" className="h-6 text-xs text-primary" data-testid={`payroll-pay-${r.id}`} onClick={ev=>{ev.stopPropagation();setPayRun(r);setPayBank("");setPaidAt(businessToday());}}>{t("Pay", "دفع")}</Button>}
                      {(r.status==="approved"||r.status==="paid")&&!r.gosiPaidAt&&(r.totalGosiEmployee+r.totalGosiEmployer)>0&&<Button variant="ghost" size="sm" className="h-6 text-xs text-primary" data-testid={`payroll-gosi-pay-${r.id}`} onClick={ev=>{ev.stopPropagation();setGosiRun(r);setGosiBank("");setGosiPaidAt(businessToday());setGosiInvoiced("");setGosiInvoiceRef("");}}>{t("Pay GOSI", "دفع التأمينات")}</Button>}
                      {r.gosiPaidAt&&<span className="text-xs text-muted-foreground" data-testid={`payroll-gosi-paid-${r.id}`}>{t("GOSI paid", "التأمينات مدفوعة")} {r.gosiPaidAt}</span>}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </CardContent>
        </Card>

        <Card className="col-span-3 border-border bg-card">
          <CardHeader className="pb-2"><CardTitle className="text-sm text-muted-foreground">{detail ? `${t("Payslips", "قسائم الراتب")} — ${detail.period}` : t("Select a Run", "اختر مسير رواتب")}</CardTitle></CardHeader>
          <CardContent>
            {!detail ? <div className="text-center py-12 text-muted-foreground text-sm">{t("Select a payroll run to view payslips", "اختر مسير رواتب لعرض قسائم الراتب")}</div> : (
              <div className="overflow-x-auto">
              {detail.leftOut.length > 0 && (
                <div className="mb-3 rounded-md border border-attention/40 p-2 text-xs" data-testid="payroll-left-out">
                  <p className="font-medium text-attention">{t(`${detail.leftOut.length} employee(s) left out`, `${detail.leftOut.length} موظف خارج المسير`)}</p>
                  <ul className="mt-1 text-muted-foreground">{detail.leftOut.map((l) => <li key={l.employeeId} data-testid={`payroll-left-out-${l.employeeId}`}>{l.name} <span className="font-mono">{l.employeeNumber}</span> — {leftOutReason(l, t)}</li>)}</ul>
                </div>
              )}
              <table className="w-full text-xs">
                <thead><tr className="border-b border-border text-muted-foreground uppercase">{[t("Employee", "الموظف"), t("Basic", "الأساسي"), t("GOSI (Emp)", "GOSI (موظف)"), t("GOSI (Er)", "GOSI (صاحب عمل)"), t("Net Pay", "صافي الراتب")].map(h=><th key={h} className="text-start pb-2 pe-3 font-medium">{h}</th>)}</tr></thead>
                <tbody>{detail.items.map(item=>(
                  <tr key={item.id} className="border-b border-border/50 hover:bg-secondary/10">
                    <td className="py-2 pe-3"><div className="font-medium text-sm">{item.employeeName}</div><div className="text-muted-foreground font-mono">{item.employeeNumber}</div>{item.gosiHazardsFloorOpen && <div className="text-xs text-muted-foreground" data-testid={`payroll-hazards-note-${item.id}`}>{t("Below the SAR 400 occupational-hazards minimum of the 1421H Regulation Art. 19(1); whether it applies to this employee is an open question for GOSI. Nothing was changed.", "دون الحد الأدنى لفرع الأخطار المهنية (400 ريال) في المادة 19(1) من لائحة 1421هـ؛ وانطباقه على هذا الموظف مسألة مفتوحة لدى التأمينات. لم يُغيَّر شيء.")}</div>}</td>
                    <td className="py-2 pe-3 font-mono">{payCell(item, "basicSalary")}</td>
                    <td className="py-2 pe-3 font-mono text-attention">{payCell(item, "gosiEmployee")}</td>
                    <td className="py-2 pe-3 font-mono text-negative">{payCell(item, "gosiEmployer")}</td>
                    <td className="py-2 font-mono font-semibold text-positive text-sm">{payCell(item, "netPay")}</td>
                  </tr>
                ))}</tbody>
                <tfoot>
                  <tr className="border-t border-border font-semibold text-sm">
                    <td className="py-2 text-muted-foreground">{t("Total", "الإجمالي")}</td>
                    <td className="py-2 font-mono">{runTotal(detail, "totalBasicSalary")}</td>
                    <td className="py-2 font-mono text-attention">{fmtNum(detail.totalGosiEmployee)}</td>
                    <td className="py-2 font-mono text-negative">{fmtNum(detail.totalGosiEmployer)}</td>
                    <td className="py-2 font-mono text-positive">{fmtNum(detail.totalNetPay)}</td>
                  </tr>
                </tfoot>
              </table></div>
            )}
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
