import { statusLabel } from "@/lib/statusLabel";
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { apiFetch, fmtNum } from "@/lib/api";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { FileText } from "lucide-react";
import { useReportDefaultRange, type ReportDefaultRange } from "@/hooks/useReportDefaultRange";
import { FiscalRangeNotice, ReportRangeLoading } from "@/components/FiscalRangeNotice";
import { PeriodShortcuts } from "@/components/PeriodShortcuts";
import { DualDate } from "@/components/DualDate";
import { useLanguage } from "@/contexts/LanguageContext";

import type { Invoice, ListInvoices200 } from "@workspace/api-client-react";
import { ReportFilterRow } from "@/components/reports/ReportFilterRow";

const STATUS_STYLES: Record<string, string> = {
  draft: "bg-secondary text-muted-foreground",
  sent: "bg-info-surface/20 text-info",
  paid: "bg-positive-surface/20 text-positive",

  partial: "bg-attention-surface/20 text-attention",
};

export default function InvoiceSummary() {
  // M20.1 — the report does not mount until its default window is known, so a
  // wrong window (the old hardcoded Jan–Dec) is never queried or rendered,
  // even for a frame.
  const range = useReportDefaultRange();
  if (!range.ready) return <ReportRangeLoading />;
  return <InvoiceSummaryInner range={range} />;
}

function InvoiceSummaryInner({ range }: { range: ReportDefaultRange }) {
  const { t, n, lang } = useLanguage();
  const [from, setFrom] = useState(range.from);
  const [to, setTo] = useState(range.to);

  const { data: summaryPage, isLoading } = useQuery<ListInvoices200>({
    queryKey: ["invoice-summary", from, to],
    /**
     * 🔴 Reads the PAGE envelope, and no longer swallows a failure into an
     * empty list. The old `.catch(() => [])` turned a shape mismatch into "No
     * invoices in this date range" — a confident empty answer on a report,
     * which is the same defensive-fallback trap that hid the AP-aging break.
     */
    /**
     * 🔴 Contract batch 3: `date_from`/`date_to` are SERVER filters now. This
     * page used to send `from`/`to`, which the server never read — so it got
     * the 200 most recent invoices of all time and filtered them client-side,
     * and every figure below silently covered whatever fell inside that cap.
     * The cap still exists (200); it is now STATED when it bites.
     */
    queryFn: () => apiFetch<ListInvoices200>(`/invoices?limit=200&date_from=${from}&date_to=${to}`),
  });
  const invoices: Invoice[] = summaryPage?.items ?? [];
  const setTotal = summaryPage?.page.total ?? 0;
  const truncated = setTotal > invoices.length;

  const filtered = invoices.filter(i => i.date >= from && i.date <= to);
  const totalRevenue = filtered.reduce((s, i) => s + i.subtotal, 0);
  const totalVat = filtered.reduce((s, i) => s + i.vatAmount, 0);
  const totalOutstanding = filtered.filter(i => i.status !== "paid").reduce((s, i) => s + (i.total - i.paidAmount), 0);

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-bold text-foreground">{t("Invoice Summary", "ملخص الفواتير")}</h1>
          <p className="text-muted-foreground text-sm mt-1">{t("All invoices with totals and status breakdown", "جميع الفواتير مع الإجماليات وتوزيع الحالات")}</p>
        </div>
        {/* Export removed 2026-09-01: it had no onClick — the seventh dead Export
            button found in one sweep. Omit the control rather than promise nothing
            (the VendorDetail precedent); export belongs to L1 artifact design. */}
      </div>

      <FiscalRangeNotice source={range.source} />

      <Card className="border-border bg-card">
        <CardContent className="pt-4 pb-4">
          <ReportFilterRow>
            <div><Label className="text-xs text-muted-foreground">{t("From", "من")}</Label>
              <Input type="date" value={from} onChange={e => setFrom(e.target.value)} className="mt-1 h-8 text-sm w-40" /></div>
            <div><Label className="text-xs text-muted-foreground">{t("To", "إلى")}</Label>
              <Input type="date" value={to} onChange={e => setTo(e.target.value)} className="mt-1 h-8 text-sm w-40" /></div>
          </ReportFilterRow>
          <div className="mt-3">
            <PeriodShortcuts from={from} to={to} onSelect={(r)=>{setFrom(r.from);setTo(r.to);}} />
          </div>
        </CardContent>
      </Card>

      {truncated && (
        <p className="text-xs text-attention" data-testid="summary-truncated">
          {t("Showing", "يعرض")} {invoices.length} {t("of", "من")} {setTotal} {t("invoices in this range — the figures below cover only the rows shown. Narrow the range for a complete total.", "فاتورة في هذه الفترة — الأرقام أدناه تغطي الصفوف المعروضة فقط. ضيّق الفترة للحصول على إجمالي كامل.")}
        </p>
      )}
      <div className="grid grid-cols-1 sm:grid-cols-4 gap-4">
        {[
          [t("Total Invoices", "إجمالي الفواتير"), filtered.length, "text-primary"],
          [t("Revenue (excl. VAT)", "الإيراد (دون الضريبة)"), fmtNum(totalRevenue), "text-primary"],
          [t("VAT Charged", "الضريبة المحصلة"), fmtNum(totalVat), "text-attention"],
          ["Outstanding", fmtNum(totalOutstanding), "text-negative"],
        ].map(([l, v, c]) => (
          <Card key={String(l)} className="border-border bg-card">
            <CardHeader className="pb-2"><CardTitle className="text-sm text-muted-foreground">{l}</CardTitle></CardHeader>
            <CardContent><div className={`text-xl sm:text-2xl font-bold font-mono ${c}`}>{v}</div></CardContent>
          </Card>
        ))}
      </div>

      <Card className="border-border bg-card">
        <CardContent className="pt-6">
          {isLoading ? <div className="text-sm text-muted-foreground p-4">{t("Loading…", "جارٍ التحميل…")}</div>
          : filtered.length === 0 ? (
            <div className="text-center py-16 text-muted-foreground">
              <FileText className="w-8 h-8 mx-auto mb-3 opacity-40" />
              <p className="text-sm">{t("No invoices in this date range.", "لا توجد فواتير في هذا النطاق الزمني.")}</p>
            </div>
          ) : (
            <div className="overflow-x-auto"><table className="w-full text-sm">
              <thead>
                <tr className="border-b border-border text-muted-foreground text-xs uppercase">
                  {[t("Invoice #", "رقم الفاتورة"), t("Customer", "العميل"), t("Date", "التاريخ"), t("Due Date", "تاريخ الاستحقاق"), t("Subtotal", "المجموع الفرعي"), t("VAT", "الضريبة"), t("Total", "الإجمالي"), t("Outstanding", "المستحق"), t("Status", "الحالة")].map(h => (
                    <th key={h} className="text-start pb-2 pe-3 font-medium">{h}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {filtered.map(i => (
                  <tr key={i.id} className="border-b border-border/50 hover:bg-secondary/20">
                    <td className="py-2 pe-3 font-mono text-xs text-primary">{i.invoiceNumber}</td>
                    <td className="py-2 pe-3 font-medium text-xs">{n(i.customerName ?? "", i.customerNameAr)}</td>
                    <td className="py-2 pe-3 text-muted-foreground text-xs"><DualDate date={i.date} /></td>
                    <td className="py-2 pe-3 text-muted-foreground text-xs"><DualDate date={i.dueDate} /></td>
                    <td className="py-2 pe-3 font-mono text-xs">{fmtNum(i.subtotal)}</td>
                    <td className="py-2 pe-3 font-mono text-xs text-attention">{fmtNum(i.vatAmount)}</td>
                    <td className="py-2 pe-3 font-mono text-xs font-semibold">{fmtNum(i.total)}</td>
                    <td className="py-2 pe-3 font-mono text-xs text-negative">{fmtNum(i.total - i.paidAmount)}</td>
                    <td className="py-2"><Badge className={`text-xs ${STATUS_STYLES[i.status] ?? ""}`}>{statusLabel(i.status, lang)}</Badge></td>
                  </tr>
                ))}
              </tbody>
            </table></div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
