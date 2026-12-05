/**
 * ScanReview.tsx
 *
 * Post-extraction review page shown after the receipt scanner finishes OCR.
 * Implements Parts 1–6 from the spec:
 *   1 — shows raw extraction vs. validated output with field-level flags
 *   2 — all 7 fields editable before anything touches the database
 *   3 — auto-matches supplier by VAT number (exact) or name (fuzzy); lets
 *       accountant confirm, pick from suggestions, or create a new supplier
 *   4 — validation flags shown prominently (not buried)
 *   5 — proposed journal entry with editable debit account
 *   6 — 🔴 Phase 13A: SAVES A DRAFT (POST /bills with the capture as its
 *       evidence) — it NEVER posts. Posting is the ordinary approval, where
 *       the server decides whether the evidence supports the VAT; a document
 *       whose evidence does not is listed under VAT evidence and, once
 *       approved, holds its VAT in "Input VAT awaiting evidence" (X1).
 *       The client-side "Post anyway" is gone: the verdict shown here is the
 *       SERVER's (POST /bills/evidence-preview), the same one approval enforces.
 */
import { useEffect, useState } from "react";
import { useLocation } from "wouter";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { apiFetch, fmtNum } from "@/lib/api";
import { fetchPickerOptions } from "@/lib/pagedList";
import type { PartyPickerItem } from "@workspace/api-client-react";
import { PickerLimitNotice } from "@/components/PickerLimitNotice";
import type { ParsedReceipt } from "@/lib/receiptParser";
import { loadAndClearScanData } from "@/lib/scanReviewStore";
import { useExpenseAccounts } from "@/lib/accounts";
import { VatEvidencePanel } from "@/components/VatEvidencePanel";
import { CommercialSupplyField } from "@/components/CommercialSupplyField";
import { previewBillVatEvidence, type VatEvidencePreviewInput } from "@workspace/api-client-react";
import { DuplicateWarning } from "@/components/DuplicateWarning";
import { SUPPLIER_DOCUMENT_KINDS, kindLabel, type SupplierDocumentKind } from "@/lib/vatEvidence";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useToast } from "@/hooks/use-toast";
import { useLanguage } from "@/contexts/LanguageContext";
import {
  AlertCircle, AlertTriangle, CheckCircle2, ArrowLeft, Trash2,
  Building2, Plus, ScanLine, BookOpen, Loader2,
} from "lucide-react";
import { businessToday, RECONCILE_TOLERANCE, VAT_NUMBER_RE } from "@workspace/shared";

// ── types ─────────────────────────────────────────────────────────────────────
// `created` is returned by POST /vendors so the UI knows the vendor was
// just created server-side, rather than inferring it from local state.
interface Vendor { id: number; name: string; nameAr?: string; taxNumber?: string; created?: boolean; }
interface MatchResult {
  matchType: "exact" | "fuzzy" | "none";
  vendor: Vendor | null;
  suggestions: Vendor[];
}

// ── helpers ───────────────────────────────────────────────────────────────────
function n(v: string | number): number {
  const x = Number(v);
  return isNaN(x) ? 0 : Math.round(x * 100) / 100;
}

// ── component ─────────────────────────────────────────────────────────────────
export default function ScanReview() {
  const [, navigate] = useLocation();
  const { toast } = useToast();
  const { t } = useLanguage();
  const qc = useQueryClient();

  // AUD-5: discarding a staged capture — the reachable half of B3's deletion.
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [discarding, setDiscarding] = useState(false);

  // ── form state (editable by accountant) ───────────────────────────────────
  const [fields, setFields] = useState({
    vendorName:          "",
    vendorNameAr:        "",   // populated when OCR detects Arabic vendor name
    supplierVatNumber:   "",
    invoiceNumber:       "",
    date:                businessToday(),
    subtotal:            "" as string | number,
    vatAmount:           "" as string | number,
    total:               "" as string | number,
    notes:               "",
  });
  const [rawText, setRawText] = useState("");
  /** How these figures were obtained — the A1 provenance requirement. */
  const [source, setSource] = useState<"qr" | "ocr" | "manual">("ocr");
  const [qrMissing, setQrMissing] = useState<string[]>([]);
  const [isPhase2, setIsPhase2] = useState(false);
  const [rawVisible, setRawVisible] = useState(false);
  /**
   * A1 (audit Tier 3): the server-side staged capture. When set, the
   * photograph is stored, a refresh resumes from GET /capture/:id instead of
   * losing the extraction, and posting links the bill to its evidence.
   */
  const [captureId, setCaptureId] = useState<string | null>(null);
  const [signatureStatus, setSignatureStatus] = useState<string | null>(null);

  // ── vendor match state ─────────────────────────────────────────────────────
  const [matchResult, setMatchResult] = useState<MatchResult | null>(null);
  const [matchLoading, setMatchLoading] = useState(false);
  const [selectedVendorId, setSelectedVendorId] = useState<number | null>(null);
  const [createNew, setCreateNew] = useState(false);
  const [manualVendorId, setManualVendorId] = useState<string>("");

  // ── JE debit account ──────────────────────────────────────────────────────
  // The tenant's own expense accounts, by id; null = the chart's default
  // (PURCHASES) until the reviewer picks. The server resolves the id and
  // refuses anything it cannot — never a silent fallback under a wrong label.
  const { accounts: expenseAccounts, defaultId: defaultExpenseId } = useExpenseAccounts();
  const [debitAccountId, setDebitAccountId] = useState<number | null>(null);
  const effectiveDebitAccountId = debitAccountId ?? defaultExpenseId;

  // ── posting state ─────────────────────────────────────────────────────────
  const [isPosting, setIsPosting] = useState(false);

  // ── Phase 13A/13C: what document is held, and was it already paid? ─────────
  // Never pre-selected: input VAT is claimed only on a tax invoice, and the
  // platform does not assume which document the user holds.
  const [docKind, setDocKind] = useState<SupplierDocumentKind | "">("");
  const [asExpense, setAsExpense] = useState(false);
  // 🔴 L4: the commercial supply stated for VAT on an out-of-scope account (asked only when the server's verdict does).
  const [supplyReason, setSupplyReason] = useState("");
  const [expenseBank, setExpenseBank] = useState<string>("");
  const [expensePaidAt, setExpensePaidAt] = useState<string>("");
  const { data: bankAccounts = [] } = useQuery<Array<{ id: number; name: string; bankName: string; isDefault: boolean; isActive: boolean }>>({
    queryKey: ["bank-accounts"],
    queryFn: () => apiFetch("/bank-accounts"),
  });
  const activeBanks = bankAccounts.filter((b) => b.isActive);

  // ── vendors dropdown (for manual override) ────────────────────────────────
  const { data: vendorsPage } = useQuery<{ items: PartyPickerItem[]; total: number }>({
    queryKey: ["vendors", "picker"],
    queryFn: () => fetchPickerOptions<PartyPickerItem>("/vendors/picker"),
  });
  const allVendors = vendorsPage?.items ?? [];

  // ── load the scan: handoff store first, staged capture as the fallback ────
  useEffect(() => {
    const applyParsed = (data: ParsedReceipt) => {
      setFields({
        vendorName:        data.vendorName ?? "",
        vendorNameAr:      data.vendorNameAr ?? "",
        supplierVatNumber: data.supplierVatNumber ?? "",
        invoiceNumber:     data.vendorReference ?? "",
        date:              data.date || businessToday(),
        subtotal:          data.subtotal > 0 ? data.subtotal : "",
        vatAmount:         data.vatAmount > 0 ? data.vatAmount : "",
        total:             data.total > 0 ? data.total : "",
        notes:             data.notes ?? "",
      });
      setRawText(data.rawText ?? "");
      if (data.supplierVatNumber || data.vendorName) {
        runMatch(data.supplierVatNumber ?? "", data.vendorName ?? "");
      }
    };

    const payload = loadAndClearScanData();
    if (payload) {
      setSource(payload.source);
      setQrMissing(payload.missing ?? []);
      setIsPhase2(!!payload.isPhase2);
      setCaptureId(payload.captureId ?? null);
      setSignatureStatus(payload.signatureStatus ?? null);
      applyParsed(payload.parsed);
      return;
    }

    // A1 (audit Tier 3): the refresh-loses-everything defect the spec opens
    // with. With a staged capture in the URL, the review RESUMES server-side.
    const capture = new URLSearchParams(window.location.search).get("capture");
    if (capture) {
      apiFetch<{ id: string; source: string; extraction: ParsedReceipt | null; signatureStatus: string | null }>(
        `/capture/${capture}`,
      )
        .then((doc) => {
          setCaptureId(doc.id);
          setSource((doc.source as "qr" | "ocr" | "manual") ?? "ocr");
          setSignatureStatus(doc.signatureStatus ?? null);
          if (doc.extraction) applyParsed(doc.extraction);
        })
        .catch(() => navigate("/bills"));
      return;
    }
    navigate("/bills");
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ── 🔴 the SERVER's evidence verdict, live (Phase 13A) ─────────────────────
  // The same verdict a save writes and an approval enforces — never a
  // client-side guess, and never a "post anyway".
  const chosenVendorId = createNew ? null : (selectedVendorId ?? (manualVendorId ? Number(manualVendorId) : null));
  const previewBody: VatEvidencePreviewInput = {
    supplierDocumentKind: docKind || null,
    vendorId: chosenVendorId,
    vendorReference: fields.invoiceNumber || null,
    date: fields.date || null,
    subtotal: n(fields.subtotal),
    vatAmount: n(fields.vatAmount),
    total: n(fields.total),
    expenseAccountId: effectiveDebitAccountId ?? null,
    captureId,
    commercialSupplyReason: supplyReason.trim() || null,
  };
  const { data: verdict } = useQuery({
    queryKey: ["evidence-preview", previewBody],
    queryFn: () => previewBillVatEvidence(previewBody),
    enabled: n(fields.total) > 0,
  });

  // ── vendor match API call ─────────────────────────────────────────────────
  async function runMatch(vatNumber: string, vendorName: string) {
    if (!vatNumber && !vendorName) return;
    setMatchLoading(true);
    try {
      const result: MatchResult = await apiFetch("/vendors/match", {
        method: "POST",
        body: JSON.stringify({ vatNumber: vatNumber || undefined, vendorName: vendorName || undefined }),
      });
      setMatchResult(result);
      if (result.matchType === "exact" && result.vendor) {
        setSelectedVendorId(result.vendor.id);
        setCreateNew(false);
      }
    } catch (e) {
      console.error("Vendor match failed:", e);
    } finally {
      setMatchLoading(false);
    }
  }

  // ── create new vendor mutation ────────────────────────────────────────────
  // POST /vendors returns { ...vendor, created: true } — we use that server
  // signal to drive the "new supplier" UI state instead of a local boolean.
  const [justCreatedVendor, setJustCreatedVendor] = useState<Vendor | null>(null);

  const createVendorMut = useMutation({
    mutationFn: (body: any): Promise<Vendor> =>
      apiFetch("/vendors", { method: "POST", body: JSON.stringify(body) }),
    onSuccess: (vendor: Vendor) => {
      qc.invalidateQueries({ queryKey: ["vendors"] });
      setSelectedVendorId(vendor.id);
      setCreateNew(false);
      // Use the server-returned created:true flag — not a local boolean
      if (vendor.created) setJustCreatedVendor(vendor);
      toast({ title: t("Supplier created", "تم إنشاء المورّد"), description: vendor.name });
    },
    onError: (e: Error) => toast({ title: t("Could not create supplier", "تعذّر إنشاء المورّد"), description: e.message, variant: "destructive" } as any),
  });

  // ── save as a DRAFT — never post (Phase 13A) ─────────────────────────────
  async function handleConfirm() {
    const vendorId = chosenVendorId;
    if (!vendorId) {
      toast({ title: t("Supplier required", "المورّد مطلوب"), description: t("Select or create a supplier before saving.", "اختر مورّدًا أو أنشئ واحدًا قبل الحفظ."), variant: "destructive" });
      return;
    }
    const bank = asExpense ? Number(expenseBank || activeBanks.find((b) => b.isDefault)?.id || 0) : 0;
    if (asExpense && !bank) {
      toast({ title: t("Bank account required", "الحساب البنكي مطلوب"), description: t("Choose the bank account the expense was paid from.", "اختر الحساب البنكي الذي دُفع منه المصروف."), variant: "destructive" });
      return;
    }

    setIsPosting(true);
    try {
      // ONE act: the draft, with the staged document linked as its evidence.
      // Nothing posts here; the draft goes through the ordinary approval.
      const bill: { id: number; billNumber: string; vatEvidence?: { status: string } } = await apiFetch("/bills", {
        method: "POST",
        body: JSON.stringify({
          // 🔴 Blank: the server allocates from the company's bill counter.
          // See the note in Bills.tsx — this was the second instance of the
          // same mint, and the sweep is why it was found.
          billNumber:      undefined,
          vendorReference: fields.invoiceNumber || undefined,
          date:            fields.date,
          vendorId,
          subtotal:        n(fields.subtotal),
          vatAmount:       n(fields.vatAmount),
          total:           n(fields.total),
          notes:           fields.notes || undefined,
          expenseAccountId: effectiveDebitAccountId ?? undefined,
          supplierDocumentKind: docKind || undefined,
          commercialSupplyReason: supplyReason.trim() || undefined,
          ...(captureId ? { captureId } : {}),
          ...(asExpense ? { recordedAsExpense: true, expensePaidFromBankAccountId: bank, expensePaidAt: expensePaidAt || fields.date } : {}),
          items:           [],
        }),
      });

      qc.invalidateQueries({ queryKey: ["bills"] });
      qc.invalidateQueries({ queryKey: ["vat-evidence"] });
      qc.invalidateQueries({ queryKey: ["expenses"] });
      // Held = the evidence does not support the claim (Art. 50 VAT is not held — it is cost, X5).
      const held = bill.vatEvidence?.status === "awaiting_evidence";
      toast({
        title: t("Saved as a draft", "حُفظت كمسودة"),
        description: held
          ? t(`${bill.billNumber} is awaiting VAT evidence — it is listed under VAT evidence with what is missing. If it is approved first, its VAT is held, not claimed.`, `${bill.billNumber} بانتظار إثبات الضريبة — تظهر في قائمة إثبات الضريبة مع ما ينقصها. وإن اعتُمدت قبل ذلك تُحتجز ضريبتها دون خصم.`)
          : t(`${bill.billNumber} is ready for approval. Nothing is posted until it is approved.`, `${bill.billNumber} جاهزة للاعتماد. لا يُرحّل شيء حتى تُعتمد.`),
      });
      navigate(held ? "/vat-evidence" : asExpense ? "/expenses" : "/bills");
    } catch (e: any) {
      toast({ title: t("Could not save", "تعذّر الحفظ"), description: e?.message ?? t("Check the fields and try again.", "راجع الحقول وحاول مرة أخرى."), variant: "destructive" });
    } finally {
      setIsPosting(false);
    }
  }

  // ── JE preview amounts ────────────────────────────────────────────────────
  const previewSubtotal  = n(fields.subtotal);
  const previewVat       = n(fields.vatAmount);
  const previewTotal     = n(fields.total);

  // ── render ────────────────────────────────────────────────────────────────
  /**
   * Delete the staged photograph, then leave. The server reports
   * `imageDeleted` — B3's whole point was that a discard which does not delete
   * the bytes is a false statement — so a false there is surfaced rather than
   * swallowed.
   */
  const discardCapture = async () => {
    if (!captureId) return;
    setDiscarding(true);
    try {
      const res: { imageDeleted?: boolean } = await apiFetch(`/capture/${captureId}/discard`, {
        method: "POST",
      });
      toast({
        title: res.imageDeleted
          ? t("Photograph deleted", "تم حذف الصورة")
          : t("Capture discarded — the image could not be deleted yet", "تم إلغاء الالتقاط — تعذّر حذف الصورة بعد"),
        variant: res.imageDeleted ? undefined : ("destructive" as never),
      });
      navigate("/bills");
    } catch (e: unknown) {
      toast({
        title: t("Could not discard", "تعذّر الإلغاء"),
        description: (e as Error).message,
        variant: "destructive" as never,
      });
      setDiscarding(false);
    }
  };

  return (
    <div className="max-w-3xl mx-auto space-y-5">
      {/* header */}
      <div className="flex items-center gap-3">
        <Button variant="ghost" size="sm" className="gap-2 text-muted-foreground" onClick={() => navigate("/bills")}>
          <ArrowLeft className="w-4 h-4" /> {t("Back to Bills", "العودة إلى الفواتير")}
        </Button>
        <div>
          <h1 className="text-xl font-bold flex items-center gap-2">
            <ScanLine className="w-5 h-5 text-primary" /> {t("Review Scanned Receipt", "مراجعة الإيصال الممسوح")}
          </h1>
          <p className="text-xs text-muted-foreground mt-0.5">
            {source === "qr"
              ? t("Read from the invoice's ZATCA QR code — check, then save as a draft", "قُرئت من رمز الاستجابة الخاص بالهيئة — راجعها ثم احفظها كمسودة")
              : source === "manual"
                ? t("Type the fields from the document, then save as a draft", "أدخل الحقول من المستند ثم احفظها كمسودة")
                : t("Correct any text-recognition errors, then save as a draft", "صحّح أخطاء التعرف على النص ثم احفظها كمسودة")}
          </p>
        </div>
        {/* A1: evidence status — stored means the posted bill will be traceable
            to this photograph; a missing capture means storage failed and the
            bill will carry no source document. */}
        {captureId ? (
          <a
            href={`/api/capture/${captureId}/image`}
            target="_blank"
            rel="noreferrer"
            className="ms-auto inline-flex items-center gap-1 rounded border border-positive-surface/30 bg-positive-surface/10 px-2 py-1 text-xs text-positive-surface"
          >
            <CheckCircle2 className="w-3.5 h-3.5" /> {t("Source photograph stored — view", "الصورة المصدرية محفوظة — عرض")}
          </a>
        ) : (
          <span className="ms-auto inline-flex items-center gap-1 rounded border border-attention-surface/30 bg-attention-surface/10 px-2 py-1 text-xs text-attention-surface">
            <AlertTriangle className="w-3.5 h-3.5" /> {t("Photograph not stored", "الصورة غير محفوظة")}
          </span>
        )}
        {/*
          🔴 AUD-5 — the ONLY way to un-take a photograph.
          `POST /capture/:id/discard` was built by B3 to delete the image
          IMMEDIATELY rather than leave it staged for 30 days, and it returns
          `imageDeleted` precisely because reporting a deletion that did not
          happen was half of that defect. Nothing in the product called it, so a
          user who photographed the wrong document — a personal ID, someone
          else's invoice — had no way to remove it. That is also the C8/PDPL
          edge: the erasure path we built was the one nobody could reach.
        */}
        {captureId && (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="text-muted-foreground"
            disabled={discarding}
            onClick={() => setConfirmDiscard(true)}
          >
            <Trash2 className="w-3.5 h-3.5 me-1" />
            {t("Discard photograph", "حذف الصورة")}
          </Button>
        )}
      </div>

      {/* The confirm names what is destroyed and what is not. */}
      {confirmDiscard && (
        <div className="rounded-lg border border-negative-surface/40 bg-negative-surface/10 px-4 py-3 space-y-2">
          <p className="text-sm font-medium text-negative-surface">
            {t(
              "Delete the stored photograph and abandon this review?",
              "حذف الصورة المحفوظة وإلغاء هذه المراجعة؟",
            )}
          </p>
          <p className="text-xs text-muted-foreground">
            {t(
              "The image is deleted immediately and cannot be recovered. No bill has been posted, so nothing in the ledger changes.",
              "تُحذف الصورة فورًا ولا يمكن استرجاعها. لم يتم ترحيل أي فاتورة، فلا يتغيّر شيء في دفتر الأستاذ.",
            )}
          </p>
          <div className="flex gap-2">
            <Button size="sm" variant="ghost" onClick={() => setConfirmDiscard(false)}>
              {t("Keep it", "الاحتفاظ بها")}
            </Button>
            <Button size="sm" variant="destructive" disabled={discarding} onClick={discardCapture}>
              {discarding ? t("Deleting…", "جارٍ الحذف…") : t("Delete photograph", "حذف الصورة")}
            </Button>
          </div>
        </div>
      )}

      {signatureStatus === "failed" && (
        <div className="rounded-lg border border-negative-surface/40 bg-negative-surface/10 px-4 py-3">
          <p className="text-sm font-medium text-negative-surface flex items-center gap-2">
            <AlertCircle className="w-4 h-4" />
            {t("This invoice's ZATCA cryptographic stamp did NOT verify", "لم يتم التحقق من الختم التشفيري لهيئة الزكاة على هذه الفاتورة")}
          </p>
          <p className="text-xs text-muted-foreground mt-1">
            {t(
              "The QR carries a Phase 2 signature that does not match its contents. Verify the document with the supplier before posting — it may be altered or corrupted.",
              "يحمل رمز الاستجابة توقيع المرحلة الثانية لكنه لا يطابق المحتوى. تحقق من المستند مع المورّد قبل الترحيل — فقد يكون معدّلًا أو تالفًا.",
            )}
          </p>
        </div>
      )}

      {/*
        🔴 PROVENANCE (A1). The actual question a disputed figure raises is
        "was this decoded, read by OCR, or typed?" — and the honest answer
        changes how hard the user should look before posting.

        A QR decode is exact: the supplier's own system wrote those bytes. OCR is
        a guess from pixels. Telling the user which they are looking at is the
        difference between "check this" and "verify all of it".
      */}
      {source === "qr" ? (
        <div className="rounded-lg border border-positive-surface/30 bg-positive-surface/10 px-4 py-3">
          <p className="text-sm font-medium text-positive-surface flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4" />
            {t("Read directly from the invoice's ZATCA QR code — these figures are exact", "قُرئت مباشرة من رمز الاستجابة الخاص بالهيئة — هذه الأرقام دقيقة")}
          </p>
          <p className="text-xs text-muted-foreground mt-1">
            {t(
              "The seller, VAT number, date and amounts come from the supplier's own e-invoice data, not from reading the image.",
              "البائع والرقم الضريبي والتاريخ والمبالغ مأخوذة من بيانات الفاتورة الإلكترونية للمورّد نفسه، لا من قراءة الصورة.",
            )}
            {isPhase2 && " " + t("This invoice is cryptographically stamped.", "هذه الفاتورة مختومة تشفيريًا.")}
          </p>
          {qrMissing.length > 0 && (
            <p className="text-xs text-attention-surface mt-1">
              {t("Not carried by the QR code, please check:", "غير محمولة في رمز الاستجابة، يرجى التحقق من:")} {qrMissing.join(", ")}.
            </p>
          )}
        </div>
      ) : (
        <div className="rounded-lg border border-border bg-secondary/30 px-4 py-3">
          <p className="text-sm font-medium flex items-center gap-2">
            <AlertCircle className="w-4 h-4 text-muted-foreground" />
            {t("Read by text recognition — please check every figure", "قُرئت بالتعرف الضوئي على النص — يرجى التحقق من كل رقم")}
          </p>
          <p className="text-xs text-muted-foreground mt-1">
            {t(
              "No ZATCA QR code was found on this document, so the fields below were recognised from the image and may contain errors.",
              "لم يُعثر على رمز استجابة للهيئة في هذا المستند، لذا تم التعرف على الحقول أدناه من الصورة وقد تحتوي أخطاء.",
            )}
          </p>
        </div>
      )}

      {/* ── 🔴 Phase 13A: which document is this, and does it evidence the VAT? ── */}
      <Card className="border-border bg-card" data-testid="scan-document-kind">
        <CardHeader className="pb-3">
          <CardTitle className="text-sm font-semibold">{t("Which supplier document is this?", "ما نوع مستند المورد هذا؟")}</CardTitle>
        </CardHeader>
        <CardContent className="space-y-3">
          <div className="grid gap-2 sm:grid-cols-3" role="radiogroup">
            {SUPPLIER_DOCUMENT_KINDS.map((k) => (
              <label key={k} className={`flex items-start gap-2 rounded-lg border p-2.5 text-sm cursor-pointer ${docKind === k ? "border-primary bg-primary/5" : "border-border hover:bg-secondary/30"}`}>
                <input type="radio" name="docKind" className="accent-primary mt-0.5" checked={docKind === k} onChange={() => setDocKind(k)} data-testid={`doc-kind-${k}`} />
                <span>{kindLabel(k, t)}</span>
              </label>
            ))}
          </div>
          <p className="text-xs text-muted-foreground">
            {t("Input VAT is claimed only on a tax invoice. A simplified tax invoice to a business is valid only below SAR 1,000 and must carry its ZATCA QR code.",
               "لا تُخصم ضريبة المدخلات إلا بفاتورة ضريبية. ولا تصح الفاتورة المبسطة لمنشأة إلا لأقل من 1,000 ريال ويجب أن تحمل رمز الاستجابة الخاص بالهيئة.")}
          </p>
          <VatEvidencePanel verdict={verdict} context="preview" />
          <CommercialSupplyField verdict={verdict} value={supplyReason} onChange={setSupplyReason} />
        </CardContent>
      </Card>

      <DuplicateWarning vendorId={chosenVendorId} vendorReference={fields.invoiceNumber} date={fields.date} total={n(fields.total)} captureId={captureId} />

      {/* ── extracted fields ──────────────────────────────────────────────── */}
      <Card className="border-border bg-card">
        <CardHeader className="pb-3">
          <CardTitle className="text-sm font-semibold flex items-center gap-2">
            <BookOpen className="w-4 h-4 text-primary" /> {t("Extracted Fields", "الحقول المستخرجة")}
            <span className="text-xs text-muted-foreground font-normal">{t("(all editable — correct any OCR errors)", "(كلها قابلة للتعديل — صحّح أي أخطاء في القراءة)")}</span>
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="grid grid-cols-2 gap-3">
            <div>
              <Label className="text-xs text-muted-foreground">{t("Supplier / Vendor Name", "اسم المورّد")}</Label>
              <Input value={fields.vendorName} onChange={e => setFields(p => ({ ...p, vendorName: e.target.value }))}
                className="mt-1 h-8 text-sm" placeholder={t("As printed on the document", "كما هو مطبوع على المستند")} />
            </div>
            <div>
              <Label className="text-xs text-muted-foreground">
                {t("Supplier VAT Registration #", "الرقم الضريبي للمورّد")}
                {fields.supplierVatNumber && VAT_NUMBER_RE.test(fields.supplierVatNumber)
                  ? <span className="text-positive ms-1">✓</span>
                  : fields.supplierVatNumber
                    ? <span className="text-negative ms-1">✗ {t("invalid format", "صيغة غير صحيحة")}</span>
                    : null}
              </Label>
              <Input value={fields.supplierVatNumber}
                onChange={e => setFields(p => ({ ...p, supplierVatNumber: e.target.value }))}
                className="mt-1 h-8 text-sm font-mono" placeholder={t("15 digits, starts/ends with 3", "15 رقمًا، يبدأ وينتهي بـ 3")}
                maxLength={15} />
            </div>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <Label className="text-xs text-muted-foreground">{t("Invoice / Receipt Number", "رقم الفاتورة / الإيصال")}</Label>
              <Input value={fields.invoiceNumber} onChange={e => setFields(p => ({ ...p, invoiceNumber: e.target.value }))}
                className="mt-1 h-8 text-sm font-mono" placeholder={t("e.g. INV-2025-001", "مثال: INV-2025-001")} data-testid="scan-invoice-number" />
            </div>
            <div>
              <Label className="text-xs text-muted-foreground">{t("Date", "التاريخ")}</Label>
              <Input type="date" value={fields.date} onChange={e => setFields(p => ({ ...p, date: e.target.value }))}
                className="mt-1 h-8 text-sm" data-testid="scan-date" />
            </div>
          </div>

          <div className="grid grid-cols-3 gap-3">
            <div>
              <Label className="text-xs text-muted-foreground">{t("Subtotal (SAR)", "المجموع الفرعي (ر.س)")}</Label>
              <Input type="number" step="0.01" value={fields.subtotal}
                onChange={e => setFields(p => ({ ...p, subtotal: e.target.value }))}
                className="mt-1 h-8 text-sm font-mono" placeholder="0.00" data-testid="scan-subtotal" />
            </div>
            <div>
              <Label className="text-xs text-muted-foreground">{t("VAT Amount (SAR)", "مبلغ الضريبة (ر.س)")}</Label>
              <Input type="number" step="0.01" value={fields.vatAmount}
                data-testid="scan-vat"
                onChange={e => setFields(p => ({ ...p, vatAmount: e.target.value }))}
                className={`mt-1 h-8 text-sm font-mono ${verdict?.flags.some(f => f.code === "vat_rate_not_standard" || f.code === "qr_vat_mismatch") ? "border-attention-surface" : ""}`}
                placeholder="0.00" />
            </div>
            <div>
              <Label className="text-xs text-muted-foreground">{t("Total (SAR)", "الإجمالي (ر.س)")}</Label>
              <Input type="number" step="0.01" value={fields.total}
                data-testid="scan-total"
                onChange={e => setFields(p => ({ ...p, total: e.target.value }))}
                className={`mt-1 h-8 text-sm font-mono ${verdict?.flags.some(f => f.code === "totals_do_not_reconcile" || f.code === "qr_total_mismatch") ? "border-attention-surface" : ""}`}
                placeholder="0.00" />
            </div>
          </div>

          <div>
            <Label className="text-xs text-muted-foreground">{t("Notes", "ملاحظات")}</Label>
            <Input value={fields.notes} onChange={e => setFields(p => ({ ...p, notes: e.target.value }))}
              className="mt-1 h-8 text-sm" />
          </div>

          {/* raw OCR toggle */}
          {rawText && (
            <div className="rounded-lg border border-border overflow-hidden text-xs">
              <button
                onClick={() => setRawVisible(v => !v)}
                className="w-full text-start px-3 py-2 text-muted-foreground hover:bg-secondary/30 transition-colors select-none"
              >
                {rawVisible ? "▼" : "►"} {t("Raw OCR text (verify against source)", "نص OCR الخام (تحقق منه مقابل المصدر)")}
              </button>
              {rawVisible && (
                <pre className="px-3 py-2 text-muted-foreground bg-secondary/20 whitespace-pre-wrap max-h-36 overflow-y-auto font-mono text-[11px]">
                  {rawText}
                </pre>
              )}
            </div>
          )}
        </CardContent>
      </Card>

      {/* ── supplier match ────────────────────────────────────────────────── */}
      <Card className="border-border bg-card">
        <CardHeader className="pb-3">
          <CardTitle className="text-sm font-semibold flex items-center gap-2">
            <Building2 className="w-4 h-4 text-primary" /> {t("Supplier Match", "مطابقة المورّد")}
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-3">
          {matchLoading && (
            <div className="flex items-center gap-2 text-sm text-muted-foreground">
              <Loader2 className="w-4 h-4 animate-spin" /> {t("Searching for existing supplier…", "جارٍ البحث عن مورّد موجود…")}
            </div>
          )}

          {/* exact match */}
          {!matchLoading && matchResult?.matchType === "exact" && matchResult.vendor && (
            <div className="flex items-center justify-between p-3 rounded-lg bg-positive-surface/10 border border-positive-surface/30">
              <div className="flex items-center gap-2">
                <CheckCircle2 className="w-4 h-4 text-positive shrink-0" />
                <div>
                  <p className="text-sm font-medium">{matchResult.vendor.name}</p>
                  {matchResult.vendor.taxNumber && (
                    <p className="text-xs text-muted-foreground font-mono">VAT: {matchResult.vendor.taxNumber}</p>
                  )}
                </div>
              </div>
              <Badge className="bg-positive-surface/20 text-positive border-positive-surface/30 text-xs">{t("Exact match", "تطابق تام")}</Badge>
            </div>
          )}

          {/* fuzzy suggestions */}
          {!matchLoading && matchResult?.matchType === "fuzzy" && (
            <div className="space-y-2">
              <div className="flex items-center gap-2 text-sm text-attention">
                <AlertTriangle className="w-4 h-4" />
                {t("Possible matches found — please select the correct supplier or create a new one", "عُثر على تطابقات محتملة — اختر المورّد الصحيح أو أنشئ موردًا جديدًا")}
              </div>
              <div className="space-y-1.5">
                {matchResult.suggestions.map(v => (
                  <label key={v.id}
                    className={`flex items-center justify-between p-2.5 rounded-lg border cursor-pointer transition-colors
                      ${selectedVendorId === v.id
                        ? "border-primary bg-primary/5"
                        : "border-border hover:bg-secondary/30"}`}
                  >
                    <div className="flex items-center gap-2">
                      <input type="radio" name="vendorMatch" value={v.id}
                        checked={selectedVendorId === v.id}
                        onChange={() => { setSelectedVendorId(v.id); setCreateNew(false); }}
                        className="accent-primary" />
                      <div>
                        <p className="text-sm font-medium">{v.name}</p>
                        {v.taxNumber && <p className="text-xs text-muted-foreground font-mono">VAT: {v.taxNumber}</p>}
                      </div>
                    </div>
                  </label>
                ))}
                <label className={`flex items-center gap-2 p-2.5 rounded-lg border cursor-pointer transition-colors
                  ${createNew ? "border-primary bg-primary/5" : "border-dashed border-border hover:bg-secondary/30"}`}
                >
                  <input type="radio" name="vendorMatch" checked={createNew}
                    onChange={() => { setCreateNew(true); setSelectedVendorId(null); }}
                    className="accent-primary" />
                  <Plus className="w-3.5 h-3.5 text-primary" />
                  <span className="text-sm">{t("Create new supplier — ", "إنشاء مورّد جديد — ")}<em className="text-muted-foreground">{fields.vendorName || "unnamed"}</em></span>
                  <Badge className="bg-attention-surface/20 text-attention border-attention-surface/30 text-xs ms-auto">{t("New supplier — please confirm details", "مورّد جديد — يرجى تأكيد البيانات")}</Badge>
                </label>
              </div>
            </div>
          )}

          {/* no match */}
          {!matchLoading && matchResult?.matchType === "none" && (
            <div className="p-3 rounded-lg bg-attention-surface/10 border border-attention-surface/30 text-sm">
              <p className="font-medium text-attention flex items-center gap-1.5">
                <AlertTriangle className="w-4 h-4" /> {t("No existing supplier found", "لم يُعثر على مورّد موجود")}
              </p>
              <p className="text-muted-foreground text-xs mt-1">
                {t("A new supplier will be created from the extracted name and VAT number — please confirm the details above are correct.", "سيُنشأ مورّد جديد من الاسم والرقم الضريبي المستخرجين — يرجى التأكد من صحة البيانات أعلاه.")}
              </p>
              <Badge className="mt-2 bg-attention-surface/20 text-attention border-attention-surface/30 text-xs">{t("New supplier — please confirm details", "مورّد جديد — يرجى تأكيد البيانات")}</Badge>
            </div>
          )}

          {/* always-available manual override + create new */}
          <div className="pt-1 border-t border-border/50 space-y-2">
            <p className="text-xs text-muted-foreground">{t("Or select manually:", "أو اختر يدويًا:")}</p>
            <div className="flex gap-2">
              <Select value={manualVendorId} onValueChange={v => {
                setManualVendorId(v);
                setSelectedVendorId(Number(v));
                setCreateNew(false);
              }}>
                <SelectTrigger className="h-8 text-sm flex-1" data-testid="scan-vendor-select">
                  <SelectValue placeholder={t("Choose existing supplier…", "اختر موردًا موجودًا…")} />
                </SelectTrigger>
                <SelectContent>
                  {allVendors.map(v => (
                    <SelectItem key={v.id} value={String(v.id)}>{v.name}</SelectItem>
                  ))}
                <PickerLimitNotice shown={allVendors.length} total={vendorsPage?.total ?? allVendors.length} /></SelectContent>
              </Select>
              <Button variant="outline" size="sm" className="gap-1.5 text-xs shrink-0"
                disabled={createVendorMut.isPending}
                onClick={() => createVendorMut.mutate({
                  name:       fields.vendorName || t("New Supplier", "مورّد جديد"),
                  nameAr:     fields.vendorNameAr || undefined,
                  taxNumber:  fields.supplierVatNumber || undefined,
                  isActive:   true,
                })}
              >
                {createVendorMut.isPending
                  ? <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  : <Plus className="w-3.5 h-3.5" />}
                {t("Create new", "إنشاء جديد")}
              </Button>
            </div>
          </div>
        </CardContent>
      </Card>

      {/* ── proposed journal entry ────────────────────────────────────────── */}
      <Card className="border-border bg-card">
        <CardHeader className="pb-3">
          <CardTitle className="text-sm font-semibold flex items-center gap-2">
            <BookOpen className="w-4 h-4 text-primary" /> {t("Entry when approved", "القيد عند الاعتماد")}
            <span className="text-xs text-muted-foreground font-normal">{t("— saving makes a draft; nothing posts until it is approved", "— الحفظ ينشئ مسودة؛ لا يُرحّل شيء حتى تُعتمد")}</span>
          </CardTitle>
        </CardHeader>
        <CardContent>
          <div className="rounded-lg border border-border overflow-hidden text-sm">
            <div className="overflow-x-auto"><table className="w-full">
              <thead className="bg-secondary/40">
                <tr>
                  <th className="text-start px-3 py-2 text-xs text-muted-foreground font-medium">{t("Account", "الحساب")}</th>
                  <th className="text-end px-3 py-2 text-xs text-muted-foreground font-medium">{t("Debit (SAR)", "مدين (ر.س)")}</th>
                  <th className="text-end px-3 py-2 text-xs text-muted-foreground font-medium">{t("Credit (SAR)", "دائن (ر.س)")}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border/50">
                {/* editable debit line */}
                <tr className="hover:bg-secondary/20">
                  <td className="px-3 py-2">
                    <Select value={String(effectiveDebitAccountId ?? "")} onValueChange={v => setDebitAccountId(Number(v))}>
                      <SelectTrigger className="h-7 text-xs border-dashed w-full max-w-xs">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {expenseAccounts.map(a => (
                          <SelectItem key={a.id} value={String(a.id)} className="text-xs">{a.label}</SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </td>
                  <td className="px-3 py-2 text-end font-mono tabular-nums text-foreground">
                    {/* X5: non-deductible VAT is part of the expense line */}
                    {(verdict?.status === "not_deductible" ? previewSubtotal + previewVat : previewSubtotal) > 0
                      ? fmtNum(verdict?.status === "not_deductible" ? previewSubtotal + previewVat : previewSubtotal) : "—"}
                  </td>
                  <td className="px-3 py-2 text-end font-mono tabular-nums text-muted-foreground">—</td>
                </tr>
                {/* VAT line — its account follows the server's verdict (X1: held VAT goes to the holding asset) */}
                {verdict?.status !== "not_deductible" && (
                  <tr className="hover:bg-secondary/20">
                    <td className="px-3 py-2 text-muted-foreground text-xs">
                      {verdict?.status === "awaiting_evidence"
                        ? t("Input VAT awaiting evidence", "ضريبة مدخلات بانتظار الإثبات")
                        : t("Input VAT Receivable", "ضريبة القيمة المضافة على المشتريات")}
                    </td>
                    <td className="px-3 py-2 text-end font-mono tabular-nums text-foreground">
                      {previewVat > 0 ? fmtNum(previewVat) : "—"}
                    </td>
                    <td className="px-3 py-2 text-end font-mono tabular-nums text-muted-foreground">—</td>
                  </tr>
                )}
                {/* AP line — fixed */}
                <tr className="hover:bg-secondary/20">
                  <td className="px-3 py-2 text-muted-foreground text-xs">{t("Accounts Payable", "الذمم الدائنة")}</td>
                  <td className="px-3 py-2 text-end font-mono tabular-nums text-muted-foreground">—</td>
                  <td className="px-3 py-2 text-end font-mono tabular-nums text-foreground">
                    {previewTotal > 0 ? fmtNum(previewTotal) : "—"}
                  </td>
                </tr>
              </tbody>
              <tfoot className="bg-secondary/20 border-t border-border">
                <tr>
                  <td className="px-3 py-2 text-xs font-semibold text-muted-foreground">{t("Total", "الإجمالي")}</td>
                  <td className="px-3 py-2 text-end font-mono tabular-nums font-semibold text-foreground">
                    {previewSubtotal + previewVat > 0 ? fmtNum(previewSubtotal + previewVat) : "—"}
                  </td>
                  <td className="px-3 py-2 text-end font-mono tabular-nums font-semibold text-foreground">
                    {previewTotal > 0 ? fmtNum(previewTotal) : "—"}
                  </td>
                </tr>
              </tfoot>
            </table></div>
          </div>
          {previewSubtotal + previewVat > 0 && previewTotal > 0 &&
           Math.abs(previewSubtotal + previewVat - previewTotal) > RECONCILE_TOLERANCE && (
            <p className="text-xs text-negative mt-2 flex items-center gap-1">
              <AlertCircle className="w-3.5 h-3.5" />
              {t("Journal entry does not balance — fix the amounts before posting.", "قيد اليومية غير متوازن — صحّح المبالغ قبل الترحيل.")}
            </p>
          )}
        </CardContent>
      </Card>

      {/* ── 🔴 Phase 13C: already paid? Then it is an EXPENSE ───────────────── */}
      <Card className="border-border bg-card">
        <CardContent className="pt-4 space-y-3">
          <label className="flex items-start gap-2 text-sm cursor-pointer">
            <input type="checkbox" className="accent-primary mt-0.5" checked={asExpense} onChange={(e) => setAsExpense(e.target.checked)} data-testid="scan-as-expense" />
            <span>
              <span className="font-medium">{t("This purchase was already paid", "دُفعت هذه المشتريات بالفعل")}</span>
              <span className="block text-xs text-muted-foreground">
                {t("Record it as an EXPENSE: when it is approved it is posted and paid from the bank below in one step, so no supplier payable is left outstanding. Leave unticked for a BILL you will pay later.",
                   "سجّلها كمصروف: عند اعتمادها تُرحّل وتُدفع من الحساب البنكي أدناه في خطوة واحدة، فلا يبقى مستحق للمورد. اتركها دون تحديد لفاتورة ستدفعها لاحقًا.")}
              </span>
            </span>
          </label>
          {asExpense && (
            <div className="grid gap-3 sm:grid-cols-2">
              <div>
                <Label className="text-xs text-muted-foreground">{t("Paid from bank account *", "دُفع من الحساب البنكي *")}</Label>
                <Select value={expenseBank || String(activeBanks.find((b) => b.isDefault)?.id ?? "")} onValueChange={setExpenseBank}>
                  <SelectTrigger className="mt-1 h-8 text-sm" data-testid="scan-expense-bank"><SelectValue placeholder={t("Choose the bank account", "اختر الحساب البنكي")} /></SelectTrigger>
                  <SelectContent>{activeBanks.map((b) => <SelectItem key={b.id} value={String(b.id)}>{b.name} — {b.bankName}</SelectItem>)}</SelectContent>
                </Select>
              </div>
              <div>
                <Label className="text-xs text-muted-foreground">{t("Date paid *", "تاريخ الدفع *")}</Label>
                <Input type="date" value={expensePaidAt || fields.date} onChange={(e) => setExpensePaidAt(e.target.value)} className="mt-1 h-8 text-sm" data-testid="scan-expense-paid-at" />
              </div>
            </div>
          )}
        </CardContent>
      </Card>

      {/* ── action bar ───────────────────────────────────────────────────── */}
      <div className="flex gap-3 pb-8">
        <Button variant="outline" className="gap-2" onClick={() => navigate("/bills")} disabled={isPosting}>
          {t("Cancel", "إلغاء")}
        </Button>
        <Button
          className="flex-1 gap-2"
          onClick={handleConfirm}
          disabled={isPosting || (!selectedVendorId && !createNew && !manualVendorId)}
          data-testid="scan-save-draft"
        >
          {isPosting
            ? <><Loader2 className="w-4 h-4 animate-spin" /> {t("Saving…", "جارٍ الحفظ…")}</>
            : <><CheckCircle2 className="w-4 h-4" /> {asExpense ? t("Save expense as draft", "حفظ المصروف كمسودة") : t("Save bill as draft", "حفظ الفاتورة كمسودة")}</>}
        </Button>
      </div>
    </div>
  );
}
