import { ScrollFrame } from "@/components/ScrollFrame";
import { useEffect, useRef, useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { apiFetch, fmtNum } from "@/lib/api";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Plus, BookOpen, CheckCircle, Trash2 } from "lucide-react";
import { useToast } from "@/hooks/use-toast";
import { useLanguage } from "@/contexts/LanguageContext";
import { BankText } from "@/components/Withheld";
import { refusalOf } from "@/lib/openingVatRefusals";
import { fmtCount } from "@/lib/businessTime";
import { journalStatusLabel, linePartyText, partyHint } from "@/lib/journalLine";
import { DualDate } from "@/components/DualDate";
import { FilterScope } from "@/components/FilterScope";
import { JOURNAL_ENTRY_FILTERS, initialStatusFilter, syncStatusToUrl } from "@/lib/listFilters";
import { accountRefusalToast } from "@/lib/accountRefusals";
import { journalRecordsNothing, journalRefusalToast } from "@/lib/journalRefusals";

import type { Category, CreateJournalEntryInput, Customer, JournalEntry, JournalEntryLineInput, ListJournalEntries200, Vendor } from "@workspace/api-client-react";
import { useListUnclassifiedJournalEntries, getListUnclassifiedJournalEntriesQueryKey } from "@workspace/api-client-react";
import { Link } from "wouter";
import { useAuth } from "@/contexts/AuthContext";
import { fetchPickerOptions } from "@/lib/pagedList";
import type { PartyPickerItem } from "@workspace/api-client-react";
import { businessToday } from "@workspace/shared";

/** Request bodies go through the GENERATED input types (contract batch 4): a request the server does not accept is a compile error here. */
const json = { create: (b: CreateJournalEntryInput) => JSON.stringify(b) };
/** A line being typed: the generated line input with the account not yet chosen — the server refuses a line without one. */
type LineForm = Omit<JournalEntryLineInput, "accountId"> & { accountId?: number };
const JE_PAGE_SIZE = 50;



const STATUS_STYLES: Record<string, string> = { draft: "bg-secondary text-muted-foreground", posted: "bg-positive-surface/20 text-positive", reversed: "bg-negative-surface/20 text-negative" };

const emptyLine: LineForm = { accountName: "", description: "", debitAmount: 0, creditAmount: 0 };
/** The accounts whose line names a customer (D-4 for the credit liabilities) — the server's rule, shown before saving. */
const CUSTOMER_REQUIRED = new Set(["AR", "CUSTOMER_DEPOSITS", "CUSTOMER_CREDITS"]);
/** 🔴 owner A20: a customer, or a stated reason why there is none. */
const CUSTOMER_OR_REASON = new Set(["SECURITY_DEPOSITS_HELD", "UNIDENTIFIED_RECEIPTS"]);

export default function JournalEntries() {
  const { user } = useAuth();
  const canReview = user?.organizationRole === "admin" || user?.organizationRole === "accountant";
  const unclassified = useListUnclassifiedJournalEntries({ limit: 1, offset: 0 }, { query: { enabled: canReview, queryKey: getListUnclassifiedJournalEntriesQueryKey({ limit: 1, offset: 0 }) } });
  const unclassifiedTotal = canReview ? (unclassified.data?.total ?? 0) : 0;
  const [open, setOpen] = useState(false);
  const [page, setPage] = useState(0);
  /** Two-step delete: the second click is the confirmation (draft only). */
  const [confirmDelete, setConfirmDelete] = useState<number | null>(null);
  // 🔴 T1e (DR-10; owner decision 10): a correction may record the ACTUAL discovery date, any earlier apparent date, and the evidence.
  const [reversing, setReversing] = useState<number | null>(null);
  const [rev, setRev] = useState({ reason: "", discoveredOn: "", apparentOn: "", discoveryEvidence: "", correctionKind: "" });
  // `?entry=<id>` opens one entry directly (the migration workspace links its opening journal this way).
  const [selectedId, setSelectedId] = useState<number | null>(() => {
    if (typeof window === "undefined") return null;
    const raw = Number(new URLSearchParams(window.location.search).get("entry"));
    return Number.isInteger(raw) && raw > 0 ? raw : null;
  });
  // 🔴 19B exit (walk defect 4): below 2xl the entry's lines sit under the list — a selection brings them into view
  const detailRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (selectedId === null || typeof window === "undefined" || window.matchMedia("(min-width: 1536px)").matches) return;
    detailRef.current?.scrollIntoView({ block: "nearest" });
  }, [selectedId]);
  const [form, setForm] = useState({ entryNumber: "", date: businessToday(), description: "", reference: "", notes: "", correctionKind: "" });
  const [lines, setLines] = useState<LineForm[]>([{ ...emptyLine }, { ...emptyLine }]);
  const qc = useQueryClient();
  const { toast } = useToast();
  const { t, lang, n } = useLanguage();
  /**
   * 🔴 This page had NO status filter, while the API had accepted `status`
   * all along — the honest-message shape: nothing here was untrue, a
   * capability simply never surfaced. Three nav entries now point at it
   * (Drafts, Posted, Reversed). There is deliberately no "Pending Approval":
   * a journal entry has no `submitted` state, so that chip would have
   * returned a permanently empty set.
   */
  const [statusFilter, setStatusFilter] = useState(() => initialStatusFilter(JOURNAL_ENTRY_FILTERS));
  const applyFilter = (v: string) => { setStatusFilter(v); setPage(0); syncStatusToUrl(v); };

  /** A PAGE plus the set-wide count — see the note on Invoices.tsx. */
  const { data: jePage, isLoading } = useQuery<ListJournalEntries200>({
    queryKey: ["journal-entries", statusFilter, page],
    queryFn: () =>
      apiFetch(
        `/journal-entries?limit=${JE_PAGE_SIZE}&offset=${page * JE_PAGE_SIZE}` +
          (statusFilter !== "all" ? `&status=${statusFilter}` : ""),
      ),
  });
  const entries = jePage?.items ?? [];
  const jePageInfo = jePage?.page;
  const { data: categories = [] } = useQuery<Category[]>({ queryKey: ["categories"], queryFn: () => apiFetch("/categories") });
  /**
   * N3 — the party picker. A line posting to the AR/AP control account must
   * say WHO the receivable/payable is with (the server refuses it otherwise),
   * so the pickers load as soon as the form can express such a line.
   */
  const { data: customersPage } = useQuery<{ items: PartyPickerItem[]; total: number }>({ queryKey: ["customers", "picker"], queryFn: () => fetchPickerOptions<PartyPickerItem>("/customers/picker") });
  const customers = customersPage?.items ?? [];
  const { data: vendorsPage } = useQuery<{ items: PartyPickerItem[]; total: number }>({ queryKey: ["vendors", "picker"], queryFn: () => fetchPickerOptions<PartyPickerItem>("/vendors/picker") });
  const vendors = vendorsPage?.items ?? [];
  const systemCodeOf = (accountId?: number) => categories.find((c) => c.id === accountId)?.systemCode ?? null;
  /**
   * 🔴 The detail panel FETCHES the entry (contract batch 4). It used to read
   * `lines` from the LIST row, and list rows carry no lines — so the panel
   * showed an entry with an empty line table and zero totals, for every entry.
   */
  const { data: selectedEntry } = useQuery<JournalEntry>({
    queryKey: ["journal-entries", "detail", selectedId],
    queryFn: () => apiFetch(`/journal-entries/${selectedId}`),
    enabled: selectedId !== null,
  });

  const createMut = useMutation({
    mutationFn: (body: CreateJournalEntryInput) => apiFetch("/journal-entries", { method: "POST", body: json.create(body) }),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ["journal-entries"] }); setOpen(false); toast({ title: t("Journal entry created", "تم إنشاء قيد اليومية") }); },
    // G55: a line on an account this company cannot post to (another company's bank) is explained in both languages;
    // so are this screen's own refusals (all-zero amounts, a reserved entry number).
    onError: (e: Error) => toast(journalRefusalToast(e, t) ?? accountRefusalToast(e, t) ?? { title: t("Error", "خطأ"), description: refusalOf(e).words, variant: "destructive" }),
  });

  const deleteMut = useMutation({
    mutationFn: (id: number) => apiFetch(`/journal-entries/${id}`, { method: "DELETE" }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["journal-entries"] });
      setConfirmDelete(null);
      toast({ title: t("Draft deleted", "تم حذف المسودة") });
    },
    onError: (e: Error) => toast({ title: t("Error", "خطأ"), description: refusalOf(e).words, variant: "destructive" }),
  });

  const postMut = useMutation({
    mutationFn: (id: number) => apiFetch(`/journal-entries/${id}/post`, { method: "POST" }),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ["journal-entries"] }); toast({ title: t("Entry posted to ledger", "تم ترحيل القيد إلى دفتر الأستاذ") }); },
    onError: (e: Error) => toast(journalRefusalToast(e, t) ?? accountRefusalToast(e, t) ?? { title: t("Error", "خطأ"), description: refusalOf(e).words, variant: "destructive" }),
  });

  const reverseMut = useMutation({
    mutationFn: (id: number) => apiFetch(`/journal-entries/${id}/reverse`, { method: "POST", body: JSON.stringify({
      reason: rev.reason.trim() || undefined,
      discoveredOn: rev.discoveredOn || undefined,
      apparentOn: rev.apparentOn || undefined,
      discoveryEvidence: rev.discoveryEvidence.trim() || undefined,
      correctionKind: rev.correctionKind || undefined, // H-18 (DR-15): optional; an empty choice is sent as nothing
    }) }),
    onSuccess: () => { setReversing(null); setRev({ reason: "", discoveredOn: "", apparentOn: "", discoveryEvidence: "", correctionKind: "" }); qc.invalidateQueries({ queryKey: ["journal-entries"] }); toast({ title: t("Entry reversed", "تم عكس القيد") }); },
    onError: (e: Error) => toast({ title: t("Error", "خطأ"), description: refusalOf(e).words, variant: "destructive" }),
  });

  const totalDebit = lines.reduce((s, l) => s + Number(l.debitAmount || 0), 0);
  const totalCredit = lines.reduce((s, l) => s + Number(l.creditAmount || 0), 0);
  const balanced = Math.abs(totalDebit - totalCredit) < 0.01;
  const recordsNothing = journalRecordsNothing(totalDebit, totalCredit);
  // N3 — an AR/AP line without its party would only 422 on save; say so before.
  // 🔴 owner A20: and a customer-deposit or customer-credit line without its customer (D-4), and a security-deposit or
  // unidentified-receipt line with neither a customer nor a stated reason.
  const partyMissing = lines.some((l) => {
    const code = systemCodeOf(l.accountId);
    if (code && CUSTOMER_REQUIRED.has(code)) return l.customerId == null;
    if (code && CUSTOMER_OR_REASON.has(code)) return l.customerId == null && !(l.partyNoneReason ?? "").trim();
    return code === "AP" && l.vendorId == null;
  });
  // 🔴 Walk W6: the hint names the rule the line misses — a customer-or-reason line is not a receivable/payable line
  const reasonMissing = lines.some((l) => {
    const code = systemCodeOf(l.accountId);
    return !!code && CUSTOMER_OR_REASON.has(code) && l.customerId == null && !(l.partyNoneReason ?? "").trim();
  });
  /** Walk W5: the names the entry's detail prints beside a line's party. */
  const partyNames = {
    customer: (id: number) => { const c = customers.find((x) => x.id === id); return c ? n(c.name, c.nameAr) : undefined; },
    vendor: (id: number) => { const v = vendors.find((x) => x.id === id); return v ? n(v.name, v.nameAr) : undefined; },
  };

  const updateLine = (i: number, k: keyof LineForm, v: any) => setLines(prev => prev.map((l, idx) => idx === i ? { ...l, [k]: v } : l));

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-bold text-foreground">{t("General Ledger", "دفتر الأستاذ العام")}</h1>
          <p className="text-muted-foreground text-sm mt-1">{t("Double-entry journal entries", "قيود اليومية ذات القيد المزدوج")} · {entries.length} {t("entries", "قيود")}</p>
          {/* 🔴 A15 review (0164): where an unclassified entry is classified — shown when there is one to review */}
          {unclassifiedTotal > 0 && (
            <Link href="/journal-entries/unclassified" className="text-sm text-primary hover:underline mt-1 inline-block" data-testid="je-unclassified-link">
              {t(`Unclassified entries to review: ${fmtCount(unclassifiedTotal)}`, `قيود غير مصنَّفة للمراجعة: ${fmtCount(unclassifiedTotal)}`)}
            </Link>
          )}
        </div>
        <Dialog open={open} onOpenChange={setOpen}>
          <DialogTrigger asChild><Button className="gap-2" data-testid="je-new"><Plus className="w-4 h-4" /> {t("New Entry", "قيد جديد")}</Button></DialogTrigger>
          <DialogContent className="w-[calc(100vw-1rem)] max-w-2xl max-h-[90vh] overflow-y-auto [&>*]:min-w-0" data-testid="je-dialog">
            <DialogHeader><DialogTitle>{t("New Journal Entry", "قيد يومية جديد")}</DialogTitle></DialogHeader>
            <div className="grid grid-cols-3 gap-3 mt-2">
              <div><Label className="text-xs text-muted-foreground">{t("Entry Number", "رقم القيد")}</Label><Input value={form.entryNumber} onChange={e=>setForm(p=>({...p,entryNumber:e.target.value}))} className="mt-1 h-8 text-sm" /></div>
              <div><Label className="text-xs text-muted-foreground">{t("Date", "التاريخ")}</Label><Input type="date" value={form.date} onChange={e=>setForm(p=>({...p,date:e.target.value}))} className="mt-1 h-8 text-sm" /></div>
              <div><Label className="text-xs text-muted-foreground">{t("Reference", "المرجع")}</Label><Input value={form.reference} onChange={e=>setForm(p=>({...p,reference:e.target.value}))} className="mt-1 h-8 text-sm" /></div>
              <div className="col-span-3"><Label className="text-xs text-muted-foreground">{t("Kind of correction (IAS 8, or IFRS for SMEs Section 10) — needed for a line on retained earnings", "نوع التصحيح (معيار المحاسبة الدولي 8، أو القسم 10 من المعيار الدولي للمنشآت الصغيرة والمتوسطة) — مطلوب لبند على الأرباح المبقاة")}</Label>
                <Select value={form.correctionKind} onValueChange={(v) => setForm((p) => ({ ...p, correctionKind: v === "none" ? "" : v }))}>
                  <SelectTrigger data-testid="je-kind"><SelectValue placeholder={t("Not a correction", "ليس تصحيحاً")} /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="none">{t("Not a correction", "ليس تصحيحاً")}</SelectItem>
                    <SelectItem value="error" data-testid="je-kind-error">{t("Error", "خطأ")}</SelectItem>
                    <SelectItem value="estimate">{t("Change in estimate", "تغيير في تقدير")}</SelectItem>
                    <SelectItem value="policy">{t("Change in accounting policy", "تغيير في سياسة محاسبية")}</SelectItem>
                  </SelectContent>
                </Select></div>
              <div className="col-span-3"><Label className="text-xs text-muted-foreground">{t("Description", "الوصف")}</Label><Input value={form.description} onChange={e=>setForm(p=>({...p,description:e.target.value}))} className="mt-1 h-8 text-sm" data-testid="je-description" /></div>
            </div>

            <div className="mt-4">
              <div className="flex justify-between items-center mb-2">
                <Label className="text-xs text-muted-foreground uppercase tracking-wide">{t("Journal Lines", "سطور القيد")}</Label>
                <Button variant="ghost" size="sm" className="h-6 text-xs" onClick={()=>setLines(p=>[...p,{...emptyLine}])}>+ {t("Add Line", "إضافة سطر")}</Button>
              </div>
              <div className="overflow-x-auto"><table className="w-full text-xs">
                <thead><tr className="border-b border-border text-muted-foreground uppercase">{[
                  t("Account", "الحساب"),
                  t("Description", "الوصف"),
                  t("Debit (SAR)", "مدين (ر.س)"),
                  t("Credit (SAR)", "دائن (ر.س)"),
                  "",
                ].map(h=><th key={h} className="text-start pb-1 pe-2">{h}</th>)}</tr></thead>
                <tbody>
                  {lines.map((l, i) => (
                    <tr key={i}>
                      <td className="pe-2 py-1">
                        <Select value={String(l.accountId??"")} onValueChange={v=>{const cat=categories.find(c=>String(c.id)===v);setLines(prev=>prev.map((ln,idx)=>idx===i?{...ln,accountId:Number(v),accountName:cat?.name??v,customerId:null,vendorId:null,partyNoneReason:null}:ln));}}>
                          <SelectTrigger className="h-7 text-xs" data-testid={`je-line-account-${i}`}><SelectValue placeholder={t("Account...", "الحساب...")} /></SelectTrigger>
                          {/* D-3: a header account ("Cash and Bank") accepts no line — each bank's own
                              cash account is offered instead. The server refuses a header too
                              (422 account_not_posting); this keeps the dead end off the screen. */}
                          <SelectContent>{categories.filter((c) => c.isPosting !== false).map(c=><SelectItem key={c.id} value={String(c.id)}>{c.name}</SelectItem>)}</SelectContent>
                        </Select>
                        {/* N3 — a control-account line names its party; the picker appears exactly when the rule applies. */}
                        {CUSTOMER_REQUIRED.has(systemCodeOf(l.accountId) ?? "") && (
                          <Select value={String(l.customerId??"")} onValueChange={v=>updateLine(i,"customerId",Number(v))}>
                            <SelectTrigger className="h-7 text-xs mt-1" data-testid={`je-line-customer-${i}`}><SelectValue placeholder={t("Customer (required)...", "العميل (مطلوب)...")} /></SelectTrigger>
                            <SelectContent>{customers.map(c=><SelectItem key={c.id} value={String(c.id)}>{n(c.name, c.nameAr)}</SelectItem>)}</SelectContent>
                          </Select>
                        )}
                        {CUSTOMER_OR_REASON.has(systemCodeOf(l.accountId) ?? "") && (
                          <>
                            <Select value={String(l.customerId??"")} onValueChange={v=>setLines(prev=>prev.map((ln,idx)=>idx===i?{...ln,customerId:Number(v),partyNoneReason:null}:ln))}>
                              <SelectTrigger className="h-7 text-xs mt-1" data-testid={`je-line-customer-${i}`}><SelectValue placeholder={t("Customer, if known...", "العميل إن كان معروفاً...")} /></SelectTrigger>
                              <SelectContent>{customers.map(c=><SelectItem key={c.id} value={String(c.id)}>{n(c.name, c.nameAr)}</SelectItem>)}</SelectContent>
                            </Select>
                            {l.customerId == null && (
                              <Input value={l.partyNoneReason ?? ""} maxLength={500} onChange={e=>updateLine(i,"partyNoneReason",e.target.value)} className="h-7 text-xs mt-1" data-testid={`je-line-party-reason-${i}`}
                                placeholder={t("No customer? Say why (required)...", "لا عميل؟ اذكر السبب (مطلوب)...")} />
                            )}
                          </>
                        )}
                        {systemCodeOf(l.accountId) === "AP" && (
                          <Select value={String(l.vendorId??"")} onValueChange={v=>updateLine(i,"vendorId",Number(v))}>
                            <SelectTrigger className="h-7 text-xs mt-1"><SelectValue placeholder={t("Vendor (required)...", "المورّد (مطلوب)...")} /></SelectTrigger>
                            <SelectContent>{vendors.map(v2=><SelectItem key={v2.id} value={String(v2.id)}>{v2.name}</SelectItem>)}</SelectContent>
                          </Select>
                        )}
                      </td>
                      <td className="pe-2 py-1"><Input value={l.description??""} onChange={e=>updateLine(i,"description",e.target.value)} className="h-7 text-xs" placeholder={t("Description...", "الوصف...")} /></td>
                      <td className="pe-2 py-1"><Input type="number" value={l.debitAmount||""} onChange={e=>updateLine(i,"debitAmount",Number(e.target.value))} className="h-7 text-xs text-end font-mono" data-testid={`je-line-debit-${i}`} /></td>
                      <td className="pe-2 py-1"><Input type="number" value={l.creditAmount||""} onChange={e=>updateLine(i,"creditAmount",Number(e.target.value))} className="h-7 text-xs text-end font-mono" data-testid={`je-line-credit-${i}`} /></td>
                      <td className="py-1"><Button variant="ghost" size="sm" className="h-6 w-6 p-0" onClick={()=>setLines(p=>p.filter((_,idx)=>idx!==i))}><Trash2 className="w-3 h-3 text-muted-foreground" /></Button></td>
                    </tr>
                  ))}
                  <tr className="border-t border-border font-semibold">
                    <td colSpan={2} className="py-1 text-xs text-muted-foreground">{t("Totals", "الإجماليات")}</td>
                    <td className={`py-1 font-mono text-xs text-end ${balanced?"text-positive":"text-negative"}`}>{fmtNum(totalDebit)}</td>
                    <td className={`py-1 font-mono text-xs text-end ${balanced?"text-positive":"text-negative"}`}>{fmtNum(totalCredit)}</td>
                    <td />
                  </tr>
                </tbody>
              </table></div>
              {!balanced && <p className="text-xs text-negative mt-1">⚠ {t("Entry must balance: debits", "يجب أن يكون القيد متوازناً: المدين")} ({fmtNum(totalDebit)}) ≠ {t("credits", "الدائن")} ({fmtNum(totalCredit)})</p>}

            </div>

            {recordsNothing && <p className="text-xs text-muted-foreground mt-1" data-testid="je-zero-hint">{t("Enter the debit and credit amounts: an entry whose amounts are all blank or zero records nothing.", "أدخل مبالغ المدين والدائن: القيد الذي جميع مبالغه فارغة أو صفر لا يسجّل شيئاً.")}</p>}
            {partyMissing && <p className="text-xs text-negative mt-1" data-testid="je-party-hint">⚠ {partyHint(reasonMissing ? "customer-or-reason" : "named", t)}</p>}
            <Button className="w-full mt-4" data-testid="je-save" onClick={()=>createMut.mutate({ ...form, correctionKind: form.correctionKind ? (form.correctionKind as "error" | "estimate" | "policy") : undefined, lines: lines.map(l => ({ ...l, accountId: l.accountId as number, debitAmount: Number(l.debitAmount), creditAmount: Number(l.creditAmount) })) })} disabled={!form.date||!form.description||!balanced||recordsNothing||partyMissing||createMut.isPending}>
              {createMut.isPending ? t("Saving...", "جارٍ الحفظ...") : t("Save Journal Entry", "حفظ قيد اليومية")}
            </Button>
          </DialogContent>
        </Dialog>
      </div>

      {/*
        🔴 THESE COUNTS USED TO DESCRIBE THE PAGE AND CLAIM TO DESCRIBE THE SET.
        All three were computed from `entries` — one fetched page of 50 — so
        "Total Entries" read 50 on an org with 4,000, and "Posted" counted the
        posted rows that happened to be on screen. That is the volume defect
        exactly: a count taken from a capped list, invisible to every fixture we
        own because our fixtures are smaller than the cap.

        Adding a status filter would have made it worse (the counts would then
        describe the filtered page), so they are replaced rather than carried
        forward: ONE figure, the server's total for the set actually being
        shown. The per-status breakdown is not re-derived here — the chips below
        answer that question by asking the server, which is the only place the
        real count exists.
      */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
        <Card className="border-border bg-card">
          <CardHeader className="pb-2">
            <CardTitle className="text-sm text-muted-foreground">{t("Entries", "القيود")}</CardTitle>
          </CardHeader>
          <CardContent>
            <div className="text-xl sm:text-2xl font-bold font-mono text-primary">
              {jePageInfo ? fmtCount(jePageInfo.total) : "—"}
            </div>
          </CardContent>
        </Card>
      </div>

      <Card className="border-border bg-card">
        <CardHeader className="pb-3">
          <div className="flex gap-2 flex-wrap">
            {JOURNAL_ENTRY_FILTERS.map(o => (
              <Button key={o.value} variant={statusFilter === o.value ? "default" : "ghost"} size="sm"
                className="h-7 text-xs" onClick={() => applyFilter(o.value)}>
                {lang === "ar" ? o.labelAr : o.label}
              </Button>
            ))}
          </div>
          <div className="mt-3">
            <FilterScope options={JOURNAL_ENTRY_FILTERS} value={statusFilter} total={jePageInfo?.total} onClear={() => applyFilter("all")} />
          </div>
        </CardHeader>
      </Card>

      {/* 🔴 19B exit (walk defect 4): side by side only where the list fits beside the panel (2xl); below that the
          list takes the width and the entry's lines follow it — beside the panel at 1280 px its last column was cut to "R" */}
      <div className="grid grid-cols-1 2xl:grid-cols-5 gap-4">
        <Card className="2xl:col-span-3 border-border bg-card">
          <CardContent className="pt-4">
            {isLoading ? <div className="text-muted-foreground text-sm p-4">{t("Loading...", "جارٍ التحميل...")}</div> : entries.length === 0 ? (
              <div className="text-center py-12 text-muted-foreground"><BookOpen className="w-8 h-8 mx-auto mb-3 opacity-40" /><p>{t("No journal entries yet.", "لا توجد قيود يومية بعد.")}</p></div>
            ) : (
              <ScrollFrame><table className="w-full text-sm">
                <thead><tr className="border-b border-border text-muted-foreground text-xs uppercase">{[
                  t("Entry #", "رقم القيد"),
                  t("Date", "التاريخ"),
                  t("Description", "الوصف"),
                  t("Debit", "مدين"),
                  t("Credit", "دائن"),
                  t("Status", "الحالة"),
                  "",
                ].map(h=><th key={h} className="text-start pb-2 pe-3 font-medium">{h}</th>)}</tr></thead>
                <tbody>{entries.map(e=>(
                  <tr key={e.id} className={`border-b border-border/50 transition-colors cursor-pointer ${selectedId===e.id?"bg-primary/5":"hover:bg-secondary/20"}`} onClick={()=>setSelectedId(selectedId===e.id?null:e.id)}>
                    <td className="py-2 pe-3 font-mono text-xs text-primary whitespace-nowrap">{e.entryNumber}</td>
                    <td className="py-2 pe-3 text-xs text-muted-foreground"><DualDate date={e.date} /></td>
                    <td className="py-2 pe-3 max-w-[140px] truncate"><BankText row={e} /></td>
                    <td className="py-2 pe-3 font-mono text-xs text-positive">{fmtNum(e.totalDebit)}</td>
                    <td className="py-2 pe-3 font-mono text-xs text-negative">{fmtNum(e.totalCredit)}</td>
                    <td className="py-2 pe-3"><Badge className={`text-xs ${STATUS_STYLES[e.status]??""}`}>{journalStatusLabel(e.status, t)}</Badge></td>
                    <td className="py-2">
                      {e.status==="draft"&&<Button variant="ghost" size="sm" className="h-6 text-xs text-positive" onClick={ev=>{ev.stopPropagation();postMut.mutate(e.id);}}>{t("Post", "ترحيل")}</Button>}
                      {/* 🔴 AUD-12: draft-only delete. `DELETE /journal-entries/:id`
                          existed with no caller, so a mistyped draft entry could not
                          be removed. A POSTED entry is corrected by a reversing
                          entry — the service refuses it and says so. */}
                      {e.status==="draft"&&<Button variant="ghost" size="sm" className="h-6 text-xs text-negative" onClick={ev=>{ev.stopPropagation();if(confirmDelete!==e.id){setConfirmDelete(e.id);}else{deleteMut.mutate(e.id);}}}>{confirmDelete===e.id?t("Confirm delete", "تأكيد الحذف"):t("Delete", "حذف")}</Button>}
                      {e.status==="posted"&&<Button variant="ghost" size="sm" className="h-6 text-xs text-muted-foreground" onClick={ev=>{ev.stopPropagation();setReversing(e.id);}} data-testid={`reverse-${e.id}`}>{t("Reverse", "عكس")}</Button>}
                    </td>
                  </tr>
                ))}</tbody>
              </table></ScrollFrame>
            )}
            {/* 🔴 Walk W8: on the PAGE — it was inside the new-entry dialog, so past one page no entry could be reached.
              🔴 The page says what it is showing and of how many, and gives a
              way to the rest. A list that silently stops at 50 is the same
              defect as a count that saturates at 200 — the number describes a
              set the reader does not think they are looking at (B-6).
            */}
            {jePageInfo && jePageInfo.total > 0 && (
              <div className="flex items-center justify-between pt-3 text-sm text-muted-foreground">
                <span>
                  {t(
                    `Showing ${jePageInfo.offset + 1}–${Math.min(jePageInfo.offset + entries.length, jePageInfo.total)} of ${jePageInfo.total}`,
                    `عرض ${jePageInfo.offset + 1}–${Math.min(jePageInfo.offset + entries.length, jePageInfo.total)} من ${jePageInfo.total}`,
                  )}
                </span>
                <div className="flex gap-2">
                  <Button variant="outline" size="sm" disabled={page === 0} onClick={() => setPage((p) => Math.max(0, p - 1))}>
                    {t("Previous", "السابق")}
                  </Button>
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={jePageInfo.offset + entries.length >= jePageInfo.total}
                    onClick={() => setPage((p) => p + 1)}
                  >
                    {t("Next", "التالي")}
                  </Button>
                </div>
              </div>
            )}
          </CardContent>
        </Card>

        <Card ref={detailRef} className="2xl:col-span-2 border-border bg-card" data-testid="je-detail-panel">
          <CardHeader className="pb-2"><CardTitle className="text-sm text-muted-foreground">{t("Entry Detail", "تفاصيل القيد")}</CardTitle></CardHeader>
          <CardContent>
            {!selectedEntry ? <div className="text-center py-8 text-muted-foreground text-sm">{t("Select an entry to view its lines", "اختر قيداً لعرض سطوره")}</div> : (
              <div className="space-y-3">
                <div className="flex justify-between text-sm"><span className="text-muted-foreground">{selectedEntry.entryNumber}</span><Badge className={`text-xs ${STATUS_STYLES[selectedEntry.status]??""}`}>{journalStatusLabel(selectedEntry.status, t)}</Badge></div>
                <p className="text-xs text-foreground font-medium"><BankText row={selectedEntry} /></p>
                {selectedEntry.reference && <p className="text-xs text-muted-foreground">{t("Ref:", "المرجع:")} {selectedEntry.reference}</p>}
                <div className="overflow-x-auto"><table className="w-full text-xs mt-2">
                  <thead><tr className="border-b border-border text-muted-foreground">{[
                    t("Account", "الحساب"),
                    t("Dr", "مدين"),
                    t("Cr", "دائن"),
                  ].map(h=><th key={h} className="text-start pb-1 pe-2">{h}</th>)}</tr></thead>
                  <tbody>{selectedEntry.lines.map((l, i) => (
                    <tr key={i} className="border-b border-border/30">
                      <td className="py-1 pe-2 text-foreground">{l.accountName}{(() => { const p = linePartyText(l, partyNames, t); return p ? <div className="text-[11px] text-muted-foreground" data-testid={`je-line-party-${i}`}>{p}</div> : null; })()}</td>
                      <td className={`py-1 pe-2 font-mono ${l.debitAmount>0?"text-positive":"text-muted-foreground"}`}>{l.debitAmount>0?fmtNum(l.debitAmount):"—"}</td>
                      <td className={`py-1 font-mono ${l.creditAmount>0?"text-negative":"text-muted-foreground"}`}>{l.creditAmount>0?fmtNum(l.creditAmount):"—"}</td>
                    </tr>
                  ))}</tbody>
                  <tfoot><tr className="font-semibold border-t border-border"><td className="py-1 text-muted-foreground">{t("Total", "الإجمالي")}</td><td className="py-1 font-mono text-positive">{fmtNum(selectedEntry.totalDebit)}</td><td className="py-1 font-mono text-negative">{fmtNum(selectedEntry.totalCredit)}</td></tr></tfoot>
                </table></div>
              </div>
            )}
          </CardContent>
        </Card>
      </div>

      {/* ── Reverse: the optional correction facts (T1e) ── */}
      <Dialog open={reversing !== null} onOpenChange={(o) => !o && setReversing(null)}>
        <DialogContent className="max-w-md">
          <DialogHeader><DialogTitle>{t("Reverse this entry?", "عكس هذا القيد؟")}</DialogTitle></DialogHeader>
          <div className="space-y-3 text-sm">
            <p className="text-muted-foreground">{t("A mirror entry is posted today; the original stays in the books, marked reversed.", "يُرحَّل قيد معاكس اليوم، ويبقى القيد الأصلي في الدفاتر معلَّمًا بأنه معكوس.")}</p>
            <div className="grid gap-1"><Label htmlFor="rev-kind">{t("Kind of correction (IAS 8, or IFRS for SMEs Section 10)", "نوع التصحيح (معيار المحاسبة الدولي 8، أو القسم 10 من المعيار الدولي للمنشآت الصغيرة والمتوسطة)")}</Label>
              <Select value={rev.correctionKind} onValueChange={(v) => setRev({ ...rev, correctionKind: v === "none" ? "" : v })}>
                <SelectTrigger id="rev-kind" data-testid="rev-kind"><SelectValue placeholder={t("Not classified", "غير مصنف")} /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="none">{t("Not classified", "غير مصنف")}</SelectItem>
                  <SelectItem value="error" data-testid="rev-kind-error">{t("Error", "خطأ")}</SelectItem>
                  <SelectItem value="estimate">{t("Change in estimate", "تغيير في تقدير")}</SelectItem>
                  <SelectItem value="policy">{t("Change in accounting policy", "تغيير في سياسة محاسبية")}</SelectItem>
                </SelectContent>
              </Select></div>
            <div className="grid gap-1"><Label htmlFor="rev-reason">{t("Reason", "السبب")}</Label><Input id="rev-reason" data-testid="rev-reason" value={rev.reason} onChange={(ev) => setRev({ ...rev, reason: ev.target.value })} /></div>
            <div className="grid grid-cols-2 gap-2">
              <div className="grid gap-1"><Label htmlFor="rev-discovered">{t("Error discovered on", "تاريخ اكتشاف الخطأ")}</Label><Input id="rev-discovered" data-testid="rev-discovered" type="date" value={rev.discoveredOn} onChange={(ev) => setRev({ ...rev, discoveredOn: ev.target.value })} /></div>
              <div className="grid gap-1"><Label htmlFor="rev-apparent">{t("Apparent from (if earlier)", "ظاهر منذ (إن كان أبكر)")}</Label><Input id="rev-apparent" data-testid="rev-apparent" type="date" value={rev.apparentOn} onChange={(ev) => setRev({ ...rev, apparentOn: ev.target.value })} /></div>
            </div>
            <div className="grid gap-1"><Label htmlFor="rev-evidence">{t("Evidence of the discovery", "دليل الاكتشاف")}</Label><Input id="rev-evidence" data-testid="rev-evidence" value={rev.discoveryEvidence} onChange={(ev) => setRev({ ...rev, discoveryEvidence: ev.target.value })} /></div>
            <div className="flex justify-end gap-2 pt-1">
              <Button variant="ghost" size="sm" onClick={() => setReversing(null)}>{t("Cancel", "إلغاء")}</Button>
              <Button size="sm" data-testid="rev-confirm" disabled={reverseMut.isPending} onClick={() => reversing !== null && reverseMut.mutate(reversing)}>{t("Reverse", "عكس")}</Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}
