import { statusLabel } from "@/lib/statusLabel";
import { DEFAULT_VAT_RATE, CHARGE_SUBSTANCES, art54Deadline, type ChargeSubstance } from "@workspace/shared";
import { useState } from "react";
import { chargeSubstanceLabel, chargeSubstanceRoute, debitNoteRefusalText } from "@/lib/debitNoteRefusals";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { apiFetch, fmtNum } from "@/lib/api";
import { useLanguage } from "@/contexts/LanguageContext";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Plus, FileMinus, FilePlus, AlertTriangle } from "lucide-react";
import { useToast } from "@/hooks/use-toast";
import { DualDate } from "@/components/DualDate";

/**
 * Credit & debit notes (M12.1b).
 *
 * ── This page used to be a SHELL ───────────────────────────────────────────
 * It called `/credit-notes`, which never existed, and swallowed the error with
 * `.catch(() => [])` — so it rendered an empty list forever and its create
 * dialog went nowhere. It is now built on the real backend: notes are `invoices`
 * rows with `documentType` credit_note | debit_note, so they flow through the
 * same approval workflow and the same ZATCA chain as invoices.
 *
 * Amounts are POSITIVE on every document type; the direction is carried by
 * `documentType`. A credit note reduces what the customer owes; a DEBIT note is
 * an additional charge and increases it.
 */
import type { CreateInvoiceInput, Invoice, ListInvoices200 } from "@workspace/api-client-react";
import { businessToday } from "@workspace/shared";

/**
 * Request bodies go through the GENERATED input types (contract batch 3), so
 * this page cannot build a request the server does not accept — the class of
 * defect no server test can see, because every server test builds its request
 * the way the server expects.
 */
const json = { create: (b: CreateInvoiceInput) => JSON.stringify(b) };

const STATUS_STYLES: Record<string, string> = {
  draft: "bg-secondary text-muted-foreground",
  submitted: "bg-attention-surface/20 text-attention-surface",
  sent: "bg-positive-surface/20 text-positive",
  paid: "bg-positive-surface/20 text-positive",
};

const makeEmpty = () => ({
  documentType: "credit_note",
  /**
   * 🔴 AUD-1: EMPTY, so the SERVER allocates from the company's one sequence.
   * This used to be `CN-${Date.now().slice(-6)}`, which put every credit and
   * debit note outside the C12 counter — a second concurrent number series,
   * which the E-Invoicing Resolution §2 lists as a Prohibited Functionality
   * (one sequence per unit, spanning "Electronic Invoices and Electronic
   * Notes"). The suffix was also the last six digits of a millisecond clock,
   * so it wrapped every ~16.7 minutes onto a UNIQUE(company_id, invoice_number)
   * collision. C12 removed exactly this from Invoices.tsx and nobody checked
   * the sibling page that creates the sibling document.
   */
  invoiceNumber: "",
  originalInvoiceId: "",
  date: businessToday(),
  noteReason: "",
  // Phase 18 G1 (decision 8): a debit note's substance — "" until the user chooses (no default) — and the day the price changed.
  chargeSubstance: "" as ChargeSubstance | "",
  chargeEventDate: "",
  description: "",
  quantity: "1",
  unitPrice: "",
  vatRate: String(DEFAULT_VAT_RATE),
});

export default function CreditNotes() {
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState(makeEmpty());
  const [error, setError] = useState("");
  const { toast } = useToast();
  const { t, n: nameOf, lang } = useLanguage();
  const qc = useQueryClient();

  /**
   * 🔴 `/invoices` answers with a PAGE envelope since the pagination change.
   * This read it as a bare array and called `.filter` on it, which throws —
   * the blank-page defect B-1 named, reintroduced by a shape change whose
   * client consumers were not swept. Caught by a typecheck error two files
   * away, not by a test: nothing renders this page.
   */
  const { data: invoicePage, isLoading } = useQuery<ListInvoices200>({
    queryKey: ["invoices"],
    queryFn: () => apiFetch<ListInvoices200>("/invoices?limit=200"),
  });
  const all = invoicePage?.items ?? [];

  const notes = all.filter((i) => i.documentType === "credit_note" || i.documentType === "debit_note");
  // Only ISSUED invoices can be corrected — a draft has nothing in the books.
  // 2026-09-22 (accountant answer 3): a credit note against an invoice the
  // PREVIOUS solution issued is issued here, through Fatoora, naming the
  // original — so an OPENING item is offered once its e-invoicing identity is
  // recorded (Migration → open items → Record identity) and it is the live
  // row of its correction chain; the server refuses the rest by name
  // (opening_item_einvoicing_identity_missing, opening_item_reversed).
  const correctable = all.filter(
    (i) => i.documentType === "invoice" && ["sent", "paid"].includes(i.status) && (!i.isOpening || (!!i.openingEinvoicingStatus && i.reversedAt == null)),
  );

  const create = useMutation({
    mutationFn: () =>
      apiFetch("/invoices", {
        method: "POST",
        body: json.create({
          invoiceNumber: form.invoiceNumber,
          date: form.date,
          documentType: form.documentType as CreateInvoiceInput["documentType"],
          originalInvoiceId: Number(form.originalInvoiceId),
          noteReason: form.noteReason,
          ...(form.documentType === "debit_note" ? { chargeSubstance: form.chargeSubstance || null, chargeEventDate: form.chargeEventDate || null } : {}),
          customerId: correctable.find((i) => i.id === Number(form.originalInvoiceId))?.customerId,
          items: [
            {
              description: form.description,
              quantity: Number(form.quantity),
              unitPrice: Number(form.unitPrice),
              vatRate: Number(form.vatRate),
              // AR-2: no category is sent — the server takes the line's VAT category and exemption reason from the
              // invoice the note corrects (the rate selects among them), and refuses in words when it cannot tell.
              unitCode: "PCE",
            },
          ],
        }),
      }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["invoices"] });
      setOpen(false);
      setForm(makeEmpty());
      setError("");
      // owner, 2026-12-03 (review table F1): the page calls credit and debit notes "الإشعارات"
      toast({ title: t("Note created", "أُنشئ الإشعار") });
    },
    // The server's message is the useful one — it names the ZATCA rule or the
    // remaining creditable amount.
    onError: (e: unknown) => setError(debitNoteRefusalText(e, t) ?? (e instanceof Error ? e.message : String(e))),
  });

  const isCredit = form.documentType === "credit_note";
  // Decision 8: only a price change is a debit note; any other substance names its route and is not sent.
  const substanceRoute = !isCredit && form.chargeSubstance ? chargeSubstanceRoute(form.chargeSubstance, t) : null;
  const deadline = !isCredit && form.chargeSubstance === "price_change" && /^\d{4}-\d{2}-\d{2}$/.test(form.chargeEventDate) ? art54Deadline(form.chargeEventDate) : null;
  const debitNoteReady = isCredit || (form.chargeSubstance === "price_change" && !!form.chargeEventDate);
  const totalCredited = notes
    .filter((n) => n.documentType === "credit_note")
    .reduce((s, n) => s + n.total, 0);
  const totalDebited = notes
    .filter((n) => n.documentType === "debit_note")
    .reduce((s, n) => s + n.total, 0);

  return (
    <div className="space-y-6 p-6">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-semibold">{t("Credit & debit notes", "الإشعارات الدائنة والمدينة")}</h1>
          <p className="text-muted-foreground">
            {t(
              "Corrections to issued invoices. A credit note reduces what the customer owes; a debit note charges more.",
              "تصحيحات على الفواتير الصادرة. الإشعار الدائن يخفّض المبلغ المستحق على العميل؛ والإشعار المدين يزيده.",
            )}
          </p>
        </div>

        <Dialog open={open} onOpenChange={setOpen}>
          <DialogTrigger asChild>
            <Button disabled={correctable.length === 0} data-testid="new-note">
              <Plus className="h-4 w-4 me-2" />
              {t("New note", "إشعار جديد")}
            </Button>
          </DialogTrigger>
          <DialogContent>
            <DialogHeader>
              <DialogTitle>{isCredit ? t("New credit note", "إشعار دائن جديد") : t("New debit note", "إشعار مدين جديد")}</DialogTitle>
            </DialogHeader>
            <div className="space-y-3">
              <div>
                <Label>{t("Type", "النوع")}</Label>
                <Select
                  value={form.documentType}
                  onValueChange={(v) =>
                    setForm({
                      ...form,
                      documentType: v,
                    })
                  }
                >
                  <SelectTrigger><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="credit_note">{t("Credit note — reduce the amount owed", "إشعار دائن — تخفيض المبلغ المستحق")}</SelectItem>
                    <SelectItem value="debit_note">{t("Debit note — charge more", "إشعار مدين — زيادة المبلغ")}</SelectItem>
                  </SelectContent>
                </Select>
              </div>

              <div>
                <Label>{t("Original invoice", "الفاتورة الأصلية")}</Label>
                <Select
                  value={form.originalInvoiceId}
                  onValueChange={(v) => setForm({ ...form, originalInvoiceId: v })}
                >
                  <SelectTrigger data-testid="note-original"><SelectValue placeholder={t("Select an issued invoice", "اختر فاتورة صادرة")} /></SelectTrigger>
                  <SelectContent>
                    {correctable.map((i) => (
                      <SelectItem key={i.id} value={String(i.id)}>
                        {i.invoiceNumber} — {nameOf(i.customerName ?? "", i.customerNameAr) || "—"} — {fmtNum(i.total)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>

              <div>
                <Label>{t("Number", "الرقم")}</Label>
                {/* Left blank = the server allocates the next number in the
                    company's single sequence (C12). A value typed here is
                    honoured for legacy imports and judged by the unique
                    constraint, exactly as on the invoice form. */}
                <Input
                  value={form.invoiceNumber}
                  placeholder={t("Assigned automatically", "يُخصص تلقائيًا")}
                  onChange={(e) => setForm({ ...form, invoiceNumber: e.target.value })}
                />
              </div>
              <div>
                <Label>{t("Date", "التاريخ")}</Label>
                <Input type="date" value={form.date} onChange={(e) => setForm({ ...form, date: e.target.value })} />
                <p className="text-xs text-muted-foreground mt-1">
                  {t(
                    "The note posts to ITS OWN period. Correcting an invoice from a closed period is fine — date the note in an open one.",
                    "يُرحَّل الإشعار في فترته هو. تصحيح فاتورة من فترة مقفلة أمر سليم — أرِّخ الإشعار في فترة مفتوحة.",
                  )}
                </p>
              </div>
              <div>
                <Label>{t("Reason", "السبب")}</Label>
                <Input
                  value={form.noteReason}
                  onChange={(e) => setForm({ ...form, noteReason: e.target.value })}
                  placeholder={isCredit ? t("Goods returned", "بضاعة مرتجعة") : t("Price correction", "تصحيح سعر")}
                />
                <p className="text-xs text-muted-foreground mt-1">
                  {t("Required by ZATCA (BR-KSA-17) — every note must say why it was issued.", "مطلوب من هيئة الزكاة والضريبة (BR-KSA-17) — يجب أن يذكر كل إشعار سبب إصداره.")}
                </p>
              </div>

              {!isCredit && (
                <div className="space-y-2" data-testid="debit-note-substance">
                  <div>
                    <Label>{t("What is the extra charge?", "ما ماهية المبلغ الإضافي؟")}</Label>
                    <Select value={form.chargeSubstance || "unset"} onValueChange={(v) => setForm({ ...form, chargeSubstance: v === "unset" ? "" : (v as ChargeSubstance) })}>
                      <SelectTrigger data-testid="note-charge-substance"><SelectValue /></SelectTrigger>
                      <SelectContent>
                        <SelectItem value="unset">{t("— Choose —", "— اختر —")}</SelectItem>
                        {CHARGE_SUBSTANCES.map((s) => <SelectItem key={s} value={s}>{chargeSubstanceLabel(s, t)}</SelectItem>)}
                      </SelectContent>
                    </Select>
                  </div>
                  {substanceRoute && (
                    <Alert data-testid="note-charge-route">
                      <AlertTriangle className="h-4 w-4" />
                      <AlertDescription>{substanceRoute}</AlertDescription>
                    </Alert>
                  )}
                  {form.chargeSubstance === "price_change" && (
                    <div>
                      <Label>{t("Date the price changed", "تاريخ تغيّر السعر")}</Label>
                      <Input type="date" value={form.chargeEventDate} max={form.date} onChange={(e) => setForm({ ...form, chargeEventDate: e.target.value })} data-testid="note-charge-event-date" />
                      {deadline && (
                        <p className="text-xs text-muted-foreground mt-1" data-testid="note-art54-deadline">
                          {form.date > deadline
                            ? t(`Due by ${deadline} (VAT IR Art. 54(6)) — this note is late. Issue it anyway: the obligation to issue it stands.`,
                                `كان موعده ${deadline} (المادة 54(6) من اللائحة) — هذا الإشعار متأخر. أصدره مع ذلك، فالالتزام بإصداره قائم.`)
                            : t(`Due by ${deadline} — the 15th of the month after the price changed (VAT IR Art. 54(6)).`,
                                `موعده ${deadline} — اليوم الخامس عشر من الشهر التالي لتغيّر السعر (المادة 54(6) من اللائحة).`)}
                        </p>
                      )}
                    </div>
                  )}
                </div>
              )}

              <div className="grid grid-cols-3 gap-2">
                <div className="col-span-3">
                  <Label>{t("Description", "الوصف")}</Label>
                  <Input value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} />
                </div>
                <div>
                  <Label>{t("Qty", "الكمية")}</Label>
                  <Input value={form.quantity} onChange={(e) => setForm({ ...form, quantity: e.target.value })} />
                </div>
                <div>
                  <Label>{t("Unit price", "سعر الوحدة")}</Label>
                  <Input value={form.unitPrice} onChange={(e) => setForm({ ...form, unitPrice: e.target.value })} />
                </div>
                <div>
                  <Label>VAT %</Label>
                  <Input value={form.vatRate} onChange={(e) => setForm({ ...form, vatRate: e.target.value })} />
                </div>
              </div>

              {error && (
                <Alert variant="destructive">
                  <AlertTriangle className="h-4 w-4" />
                  <AlertDescription>{error}</AlertDescription>
                </Alert>
              )}

              <Button
                className="w-full"
                disabled={!form.originalInvoiceId || !form.noteReason || !form.unitPrice || !debitNoteReady || create.isPending}
                onClick={() => create.mutate()}
              >
                {create.isPending ? t("Creating…", "جارٍ الإنشاء…") : t("Create note", "إنشاء الإشعار")}
              </Button>
            </div>
          </DialogContent>
        </Dialog>
      </div>

      {correctable.length === 0 && (
        <Alert>
          <AlertTriangle className="h-4 w-4" />
          <AlertDescription>
            {t(
              "There are no issued invoices to correct yet. A note can only be raised against an invoice that has been approved and issued.",
              "لا توجد فواتير صادرة للتصحيح بعد. لا يُصدر الإشعار إلا على فاتورة معتمدة وصادرة.",
            )}
          </AlertDescription>
        </Alert>
      )}

      <div className="grid gap-4 md:grid-cols-2">
        <Card>
          <CardHeader className="pb-2">
            <CardTitle className="text-sm flex items-center gap-2">
              <FileMinus className="h-4 w-4" /> {t("Total credited", "إجمالي الإشعارات الدائنة")}
            </CardTitle>
          </CardHeader>
          <CardContent className="text-2xl font-semibold">{fmtNum(totalCredited)}</CardContent>
        </Card>
        <Card>
          <CardHeader className="pb-2">
            <CardTitle className="text-sm flex items-center gap-2">
              <FilePlus className="h-4 w-4" /> {t("Total debited", "إجمالي الإشعارات المدينة")}
            </CardTitle>
          </CardHeader>
          <CardContent className="text-2xl font-semibold">{fmtNum(totalDebited)}</CardContent>
        </Card>
      </div>

      <Card>
        <CardHeader>
          <CardTitle>{t("Notes", "الإشعارات")}</CardTitle>
        </CardHeader>
        <CardContent>
          {isLoading ? (
            <p className="text-muted-foreground">{t("Loading…", "جارٍ التحميل…")}</p>
          ) : notes.length === 0 ? (
            <p className="text-muted-foreground">{t("No credit or debit notes yet.", "لا توجد إشعارات دائنة أو مدينة بعد.")}</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="text-left text-muted-foreground">
                    <th className="py-2">{t("Number", "الرقم")}</th>
                    <th>{t("Type", "النوع")}</th>
                    <th>{t("Date", "التاريخ")}</th>
                    <th>{t("Customer", "العميل")}</th>
                    <th>{t("Reason", "السبب")}</th>
                    <th>{t("Status", "الحالة")}</th>
                    <th className="text-right">{t("Amount", "المبلغ")}</th>
                  </tr>
                </thead>
                <tbody>
                  {notes.map((n) => (
                    <tr key={n.id} className="border-t">
                      <td className="py-2 font-medium">{n.invoiceNumber}</td>
                      <td>
                        <Badge variant="outline">
                          {n.documentType === "credit_note" ? t("Credit", "دائن") : t("Debit", "مدين")}
                        </Badge>
                      </td>
                      <td><DualDate date={n.date} /></td>
                      <td>{nameOf(n.customerName ?? "", n.customerNameAr) || "—"}</td>
                      {/* Walk L5: the reason wraps; truncated, "Goods returned" read "…ods returned" */}
                      <td className="max-w-[16rem] min-w-[8rem] whitespace-normal break-words" data-testid="credit-note-reason">{n.noteReason ?? "—"}</td>
                      <td>
                        <Badge className={STATUS_STYLES[n.status] ?? ""}>{statusLabel(n.status, lang)}</Badge>
                      </td>
                      {/* Displayed with the sign the books apply, so the row reads
                          the way it affects the customer's balance. */}
                      <td className="text-end tabular-nums">
                        {n.documentType === "credit_note" ? "−" : "+"}
                        {fmtNum(n.total)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
