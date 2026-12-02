import { ScrollFrame } from "@/components/ScrollFrame";
import { useState } from "react";
import { Link } from "wouter";
import { arabicNameStatus } from "@/lib/arabicUtils";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { apiFetch, fmtNum } from "@/lib/api";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Plus, Search, Building2 } from "lucide-react";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useToast } from "@/hooks/use-toast";
import { useLanguage } from "@/contexts/LanguageContext";
import { Withheld } from "@/components/Withheld";
import { useGetVendorFieldAccess } from "@workspace/api-client-react";
import { ListPagination } from "@/components/ListPagination";
import { PAGE_SIZE, type Paged } from "@/lib/pagedList";

import type { CreateVendorInput, PartyTotals, VendorWithBalance } from "@workspace/api-client-react";
import { whtTypeLabel, WHT_TYPES } from "@/lib/taxLabels";
import { PartyIbanLine, ibanSaveNotice } from "@/components/PartyIbanLine";


/**
 * B8 (2026-09-22): `residency` starts as `unknown` and STAYS there unless
 * somebody says otherwise. It is a fact about the supplier, and "resident" is
 * the answer that withholds nothing — so it must never be the silent default.
 * Phase 16: a payment to a NON-resident withholds at the pay paths, at the rate
 * of the payment's declared nature (`whtDefaultPaymentType` is the supplier's
 * declared default, changeable on each payment). `country` starts as "SA" —
 * the column's own default, which this form used to apply invisibly — shown so
 * it can be changed.
 */
const emptyForm = { name: "", nameAr: "", taxNumber: "", crNumber: "", phone: "", email: "", address: "", city: "", iban: "", paymentTermsDays: "30", residency: "unknown" as "unknown" | "resident" | "non_resident", country: "SA", whtDefaultPaymentType: "", foreignTaxId: "" };

/** A blank optional field is an ABSENCE — sent as null, never "" (the rule `e2e/form-optional-blank.spec.ts` guards). */
const orNull = (s: string) => (s.trim() === "" ? null : s);
const createBody = (f: typeof emptyForm): CreateVendorInput => ({
  name: f.name,
  nameAr: orNull(f.nameAr), taxNumber: orNull(f.taxNumber), crNumber: orNull(f.crNumber), phone: orNull(f.phone), email: orNull(f.email),
  address: orNull(f.address), city: orNull(f.city), iban: orNull(f.iban), paymentTermsDays: orNull(f.paymentTermsDays),
  residency: f.residency, country: orNull(f.country), whtDefaultPaymentType: orNull(f.whtDefaultPaymentType), foreignTaxId: orNull(f.foreignTaxId),
});

export default function Vendors() {
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(0);
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState(emptyForm);
  const qc = useQueryClient();
  const { toast } = useToast();
  const { t } = useLanguage();
  // 19B S2b (D4): what this role may read of the record, from the server's one class table and matrix — a withheld field is marked
  const access = useGetVendorFieldAccess();
  const cityWithheld = access.data?.fields.city?.read === "none";
  const ibanLevel = access.data?.fields.iban?.read ?? "read";
  // 🔴 19B exit (walk defect 11): a role that may write no field cannot add a supplier — say so (it got the full form)
  const nothingToWrite = access.data != null && !Object.values(access.data.fields).some((x) => x.write === true);

  const { data: paged, isLoading } = useQuery<Paged<VendorWithBalance, PartyTotals>>({
    queryKey: ["vendors", search, page],
    queryFn: () =>
      apiFetch(
        `/vendors?search=${encodeURIComponent(search)}&is_active=true` +
          `&limit=${PAGE_SIZE}&offset=${page * PAGE_SIZE}`,
      ),
  });
  const vendors = paged?.items ?? [];

  const createMut = useMutation({
    mutationFn: (body: CreateVendorInput) => apiFetch("/vendors", { method: "POST", body: JSON.stringify(body) }),
    // 19B S3: an IBAN given with the supplier is HELD for an accountant or admin who did not enter it (or applied at once, the fallback)
    onSuccess: (res: unknown, body: CreateVendorInput) => { qc.invalidateQueries({ queryKey: ["vendors"] }); setOpen(false); setForm(emptyForm); toast(ibanSaveNotice(res, !!body.iban, t) ?? { title: t("Vendor created", "تم إنشاء المورد") }); },
    onError: (e: Error) => toast({ title: t("Error", "خطأ"), description: e.message, variant: "destructive" }),
  });

  /**
   * 🔴 From the server, over every matching vendor — never `reduce`d over the
   * page. Both figures used to sum a field the API did not send, so each read
   * 0.00 for every tenant.
   */
  const totalAP = paged?.totals.balance ?? 0;
  const totalBilled = paged?.totals.totalBilled ?? 0;

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-bold text-foreground">{t("Vendors", "الموردون")}</h1>
          <p className="text-muted-foreground text-sm mt-1">{t("Accounts Payable", "الحسابات الدائنة")} — {t("Active vendors", "الموردون النشطون")}: {paged?.page.total ?? 0}</p>
        </div>
        <Dialog open={open} onOpenChange={setOpen}>
          <DialogTrigger asChild><Button className="gap-2"><Plus className="w-4 h-4" /> {t("New Vendor", "مورد جديد")}</Button></DialogTrigger>
          <DialogContent className="max-w-lg max-h-[90vh] overflow-y-auto">
            <DialogHeader><DialogTitle>{t("New Vendor", "مورد جديد")}</DialogTitle></DialogHeader>
            {nothingToWrite ? (
              <p className="text-sm text-foreground" data-testid="vendor-form-refused">
                {t("Your role cannot add suppliers. An admin can change your role in User Management.", "دورك لا يتيح إضافة الموردين. يمكن لمسؤول النظام تغيير دورك من إدارة المستخدمين.")}
              </p>
            ) : (<>
            <div className="grid grid-cols-2 gap-3 mt-2">
              {[[("name"),(t("Vendor Name (English) *", "اسم المورد (بالإنجليزية) *"))],[("nameAr"),(t("Vendor Name (Arabic)", "اسم المورد (بالعربية)"))],[("taxNumber"),(t("VAT Number", "رقم ضريبة القيمة المضافة"))],[("crNumber"),(t("CR Number", "رقم السجل التجاري"))],[("phone"),(t("Phone", "الهاتف"))],[("email"),(t("Email", "البريد الإلكتروني"))],[("address"),(t("Address", "العنوان"))],[("city"),(t("City", "المدينة"))],[("iban"),("IBAN")],[("paymentTermsDays"),(t("Payment Terms (days)", "شروط الدفع (أيام)"))]].map(([k,l])=>(
                <div key={k} className={k==="address"||k==="iban"?"col-span-2":""}>
                  <Label className="text-xs text-muted-foreground">{l}</Label>
                  <Input value={(form as any)[k]} onChange={e=>setForm(p=>({...p,[k]:e.target.value}))} className="mt-1 h-8 text-sm" data-testid={`vendor-${k}`} />
                </div>
              ))}
              <div className="col-span-2">
                <Label className="text-xs text-muted-foreground">{t("Country", "الدولة")}</Label>
                <Input value={form.country} onChange={e=>setForm(p=>({...p,country:e.target.value}))} className="mt-1 h-8 text-sm" dir="ltr" data-testid="vendor-country" />
              </div>
              <div className="col-span-2" data-testid="vendor-residency">
                <Label className="text-xs text-muted-foreground">{t("Residency (for withholding tax)", "الإقامة (لأغراض ضريبة الاستقطاع)")}</Label>
                <Select value={form.residency} onValueChange={(v)=>setForm(p=>({...p,residency:v as typeof p.residency}))}>
                  <SelectTrigger className="mt-1 h-8 text-sm" data-testid="vendor-residency-select"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="unknown">{t("Not declared", "غير مُصرَّح")}</SelectItem>
                    <SelectItem value="resident">{t("Resident in Saudi Arabia", "مقيم في السعودية")}</SelectItem>
                    <SelectItem value="non_resident">{t("Non-resident", "غير مقيم")}</SelectItem>
                  </SelectContent>
                </Select>
                <p className="text-[11px] text-muted-foreground mt-1">
                  {t("A payment to a NON-RESIDENT supplier has tax withheld from it, at the rate the regulations fix for the payment's declared nature (Income Tax Law Art. 68). \"Not declared\" withholds nothing, and each payment to the supplier is listed as a withholding-tax exception until its residency is declared. It is never assumed.",
                     "تُستقطع الضريبة من أي دفعة لمورد غير مقيم، بالنسبة التي تحددها اللائحة لطبيعة الدفعة المُصرَّح بها (نظام ضريبة الدخل المادة 68). و«غير مُصرَّح» لا يُستقطع منه شيء، وتُدرج كل دفعة للمورد ضمن استثناءات ضريبة الاستقطاع إلى أن يُصرَّح بإقامته. ولا تُفترض أبدًا.")}
                </p>
              </div>
              <div className="col-span-2">
                <Label className="text-xs text-muted-foreground">{t("Default nature of its payments (withholding tax)", "الطبيعة الافتراضية لمدفوعاته (ضريبة الاستقطاع)")}</Label>
                <Select value={form.whtDefaultPaymentType || "none"} onValueChange={(v)=>setForm(p=>({...p,whtDefaultPaymentType:v==="none"?"":v}))}>
                  <SelectTrigger className="mt-1 h-8 text-sm" data-testid="vendor-wht-default"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="none" className="text-xs">{t("None — declared on each payment", "لا شيء — تُصرَّح في كل دفعة")}</SelectItem>
                    {WHT_TYPES.map(code => <SelectItem key={code} value={code} className="text-xs">{whtTypeLabel(code, t)}</SelectItem>)}
                  </SelectContent>
                </Select>
                <p className="text-[11px] text-muted-foreground mt-1">
                  {t("Used only for a non-resident supplier: preselected in the pay dialog and changeable on each payment. Without it, each payment states its nature — it is never assumed.",
                     "تُستخدم لمورد غير مقيم فقط: تُختار مسبقًا في نافذة الدفع ويمكن تغييرها في كل دفعة. ومن دونها تذكر كل دفعة طبيعتها — فلا تُفترض أبدًا.")}
                </p>
              </div>
              <div className="col-span-2">
                <Label className="text-xs text-muted-foreground">{t("Registration number in its country", "رقم التسجيل في بلده")}</Label>
                <Input value={form.foreignTaxId} onChange={e=>setForm(p=>({...p,foreignTaxId:e.target.value}))} className="mt-1 h-8 text-sm font-mono" dir="ltr" data-testid="vendor-foreign-tax-id" />
                <p className="text-[11px] text-muted-foreground mt-1">
                  {t("Reported on the annual withholding-tax return (Income Tax Law Art. 68(B)(3)).", "يُذكر في الإقرار السنوي لضريبة الاستقطاع (نظام ضريبة الدخل المادة 68(ب)(3)).")}
                </p>
              </div>
            </div>
            <Button className="w-full mt-4" onClick={()=>createMut.mutate(createBody(form))} disabled={!form.name || createMut.isPending} data-testid="vendor-create">
              {createMut.isPending ? t("Creating...", "جارٍ الإنشاء...") : t("Create Vendor", "إنشاء مورد")}
            </Button>
            </>)}
          </DialogContent>
        </Dialog>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
        <Card className="border-border bg-card"><CardHeader className="pb-2"><CardTitle className="text-sm text-muted-foreground">{t("Total Vendors", "إجمالي الموردين")}</CardTitle></CardHeader><CardContent><div className="text-xl sm:text-2xl font-bold font-mono text-primary">{paged?.page.total ?? 0}</div></CardContent></Card>
        <Card className="border-border bg-card"><CardHeader className="pb-2"><CardTitle className="text-sm text-muted-foreground">{t("Total Billed", "إجمالي المفوتر")}</CardTitle></CardHeader><CardContent><div className="text-xl sm:text-2xl font-bold font-mono text-foreground">{fmtNum(totalBilled)}</div></CardContent></Card>
        <Card className="border-border bg-card"><CardHeader className="pb-2"><CardTitle className="text-sm text-muted-foreground">{t("Outstanding AP", "الحسابات الدائنة المستحقة")}</CardTitle></CardHeader><CardContent><div className={`text-xl sm:text-2xl font-bold font-mono ${totalAP > 0 ? "text-negative" : "text-positive"}`}>{fmtNum(totalAP)}</div></CardContent></Card>
      </div>

      <Card className="border-border bg-card">
        <CardHeader className="pb-3">
          <div className="relative max-w-xs">
            <Search className="absolute start-3 top-2.5 w-4 h-4 text-muted-foreground" />
            <Input placeholder={t("Search vendors...", "بحث عن الموردين...")} className="ps-9 h-9" value={search} onChange={e=>setSearch(e.target.value)} />
          </div>
        </CardHeader>
        <CardContent>
          {isLoading ? <div className="text-muted-foreground text-sm p-4">{t("Loading...", "جارٍ التحميل...")}</div> : vendors.length === 0 ? (
            <div className="text-center py-12 text-muted-foreground"><Building2 className="w-8 h-8 mx-auto mb-3 opacity-40" /><p>{t("No vendors yet. Add your first vendor.", "لا يوجد موردون بعد. أضف أول مورد.")}</p></div>
          ) : (
            <ScrollFrame><table className="w-full text-sm">
              <thead><tr className="border-b border-border text-muted-foreground text-xs uppercase">{[t("Vendor","المورد"),t("City","المدينة"),t("VAT Number","رقم ضريبة القيمة المضافة"),t("IBAN","IBAN"),t("Total Bills","إجمالي الفواتير"),t("Outstanding","المستحق"),""].map(h=><th key={h} className="text-start pb-2 pe-4 font-medium">{h}</th>)}</tr></thead>
              <tbody>{vendors.map(v=>(
                <tr key={v.id} className="border-b border-border/50 hover:bg-secondary/20 transition-colors">
                  <td className="py-3 pe-4">
                    <div className="font-medium text-foreground">{v.name}</div>
                    {arabicNameStatus(v.name, v.nameAr) === "ok"
                      ? (v.nameAr ? <div className="text-xs text-muted-foreground" dir="rtl">{v.nameAr}</div> : null)
                      : arabicNameStatus(v.name, v.nameAr) === "wrong-script"
                      ? <div className="text-[10px] text-orange-400 italic mt-0.5">⚠ {t("not Arabic script", "ليس نصًا عربيًا")}</div>
                      : <div className="text-[10px] text-attention-surface/60 italic mt-0.5">{t("needs Arabic translation", "يحتاج إلى ترجمة عربية")}</div>}
                  </td>
                  <td className="py-3 pe-4 text-muted-foreground">{cityWithheld ? <Withheld cls="contact" testId={`vendor-city-withheld-${v.id}`} /> : v.city||"—"}</td>
                  <td className="py-3 pe-4 font-mono text-xs text-muted-foreground">{v.taxNumber||"—"}</td>
                  <td className="py-3 pe-4 font-mono text-xs text-muted-foreground">{ibanLevel === "none" ? <Withheld cls="bank_account" testId={`vendor-iban-withheld-${v.id}`} /> : v.iban ? (ibanLevel === "last4" ? v.iban : `${v.iban.slice(0,12)}...`) : "—"}<PartyIbanLine record={v} testId={`vendor-iban-${v.id}`} /></td>
                  <td className="py-3 pe-4 font-mono text-foreground">{fmtNum(v.totalBilled??0)}</td>
                  <td className="py-3 pe-4"><span className={`font-mono font-medium ${(v.balance??0)>0?"text-negative":"text-positive"}`}>{fmtNum(v.balance??0)}</span></td>
                  <td className="py-3"><Link href={`/vendors/${v.id}`}><Button variant="ghost" size="sm" className="text-xs h-7">{t("View", "عرض")}</Button></Link></td>
                </tr>
              ))}</tbody>
            </table></ScrollFrame>
          )}
          <ListPagination
            page={paged?.page}
            shown={vendors.length}
            onPrev={() => setPage((p) => Math.max(0, p - 1))}
            onNext={() => setPage((p) => p + 1)}
          />
        </CardContent>
      </Card>
    </div>
  );
}
