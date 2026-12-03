/**
 * 🔴 19B S4 (v4 §4, §14) — THE REPORT DATASETS: vetted code, reviewed and tested, never rows a user writes.
 *
 * Each dataset names its NATIVE resources (the grants that guard the same data's own screens — a dataset never widens a
 * role beyond them), its columns, and the contract node its rows are. 🔴 A column's CLASS is not declared here: it is the
 * class table's, for that node and field (`columnClass`), so there is one definition of what a column is
 * (tests/s4-report-decide.test.ts fails when a column is not a field of its node, or a field is not a column).
 * A conditional class (the bank's text only on a line built from a bank line) is the class table's too (`rowConditions`):
 * the dataset only names it for the reader (`conditionLabel`).
 */
import type { ProtectedFieldClass } from "@workspace/db";
import { fieldSpec, type RowCondition } from "../fieldClasses/classTable";

/** `bool` (19B GAP A): a yes/no value — shown, grouped and filtered as yes/no, never as "true"/"false". */
export type ColumnKind = "text" | "money" | "date" | "int" | "bool";
export type DatasetRow = Record<string, unknown>;

export interface DatasetColumn {
  key: string;
  label: string;
  labelAr: string;
  kind: ColumnKind;
  filterable: boolean;
  sortable: boolean;
  /** 19.12 — the dataset offers this column as a grouping. */
  groupable?: boolean;
  /** A date groups by its calendar month (YYYY-MM), never by the day. */
  groupAs?: "month";
  /** Another (standard) column of the same row that names the group for a reader — an account's name beside its id. */
  groupLabel?: string;
  /** When the column's protected class applies to SOME rows only (the class table's rowConditions): which, in words. */
  conditionLabel?: { label: string; labelAr: string };
  /**
   * 19.17 — the Arabic for each STORED value of a coded column (a status, a document type, a source), shown to an Arabic
   * reader wherever the column is: the run, a delivered copy, the files. 🔴 Each label is one the platform already shows
   * for that value (owner, 2026-11-29: "never invent one"); tests/s7-report-values-ar.test.ts finds every one verbatim
   * in the web's source. A value with no approved Arabic is shown as stored and is on `UNTRANSLATED_FOR_REVIEW`.
   */
  valuesAr?: Readonly<Record<string, string>>;
  /**
   * 🔴 19B exit (walk defect 16) — the ENGLISH words for the same stored values: the English pages showed the code
   * ("posted", "bank_transaction"). The same keys as `valuesAr` (the test checks), each a label the web already shows in
   * English for that value, found verbatim in its source. A value with neither is shown as stored, in both languages.
   */
  valuesEn?: Readonly<Record<string, string>>;
  /**
   * 19.17 — the column of the same row holding this value's Arabic NAME (an account's `name_ar`), shown to an Arabic
   * reader in its place when it has one. A run that shows this column also carries that one, as its companion
   * (`decide()`); it must be of the same class (the test checks).
   */
  nameAr?: string;
}

/**
 * 19.17 — Arabic labels the platform ALREADY shows, by stored value, each with where it is shown. One map per kind of
 * value, used by every column that holds it.
 */
// apps/web/src/lib/journalLine.ts:15-16
const JOURNAL_STATUS_AR = { posted: "مرحّل", reversed: "معكوس" } as const;
// apps/web/src/lib/journalSourceLabels.ts:10-47 (every JOURNAL_SOURCE_TYPES value)
const JOURNAL_SOURCE_AR = {
  manual: "قيد يدوي", recurring: "قيد متكرر", reversal: "عكس قيد", invoice: "فاتورة", invoice_correction: "تصحيح فاتورة",
  invoice_write_off: "شطب فاتورة", credit_note_application: "تطبيق إشعار دائن", customer_payment: "سند قبض من عميل",
  customer_payment_allocation: "تخصيص سند قبض", customer_allocation_correction: "تصحيح تخصيص لعميل", customer_refund: "رد مبلغ لعميل",
  customer_payment_reclassification: "إعادة تصنيف سند قبض", bill: "فاتورة مورد", bill_payment: "سداد فاتورة مورد",
  vat_evidence: "إثبات ضريبة المدخلات", supplier_payment: "دفعة لمورد", supplier_advance_allocation: "تخصيص دفعة مقدمة لمورد",
  supplier_allocation_reversal: "عكس تخصيص لمورد", supplier_payment_reclassification: "إعادة تصنيف دفعة مورد", supplier_refund: "استرداد من مورد",
  bank_transfer: "تحويل بين الحسابات", bank_transaction: "حركة كشف بنكي", payroll_run: "مسير رواتب", payroll_net_pay: "سداد صافي الرواتب",
  payroll_gosi_payment: "سداد اشتراكات التأمينات الاجتماعية", depreciation: "إهلاك", asset_disposal: "استبعاد أصل", recognition: "إثبات مجدول",
  tax_computation: "احتساب ضريبي", wht_remittance: "توريد ضريبة الاستقطاع", wht_remittance_reversal: "عكس توريد ضريبة الاستقطاع",
  migration_opening: "أرصدة افتتاحية مرحّلة", migration_reversal: "عكس أرصدة افتتاحية مرحّلة", opening_correction: "تصحيح رصيد افتتاحي",
  vat_return_filing: "تسوية إقرار ضريبة القيمة المضافة", legacy_unclassified: "غير مصنَّف (قيد قديم)", demo_seed: "بيانات عرض", test_fixture: "بيانات اختبار",
} as const;
// apps/web/src/pages/CustomerStatement.tsx:30-39 (every DOCUMENT_TYPES value)
const SALES_TYPE_AR = {
  invoice: "فاتورة", credit_note: "إشعار دائن", debit_note: "إشعار مدين", advance_invoice: "فاتورة ضريبية عن دفعة مقدمة",
  advance_credit_note: "إشعار دائن — دفعة مقدمة", recovery_invoice: "فاتورة ضريبية — استرداد (م. 40(9))",
} as const;
// bill: apps/web/src/lib/journalSourceLabels.ts:22; notes: apps/web/src/pages/SupplierStatements.tsx:33-34. The two advance
// documents use the sales side's labels for the same document type (CustomerStatement.tsx:34, :36) — confirmed by the
// owner, 2026-12-03 (ARABIC-WORDING-FOR-REVIEW.txt D1–D2, approved as written).
const PURCHASE_TYPE_AR = {
  bill: "فاتورة مورد", credit_note: "إشعار دائن", debit_note: "إشعار مدين",
  advance_invoice: SALES_TYPE_AR.advance_invoice, advance_credit_note: SALES_TYPE_AR.advance_credit_note,
} as const;
// apps/web/src/lib/statusLabel.ts:13-16 — the statuses a document in the books can have (drafts never are)
const SALES_STATUS_AR = { sent: "صادرة", paid: "مدفوعة" } as const;
const PURCHASE_STATUS_AR = { received: "مستلمة", approved: "معتمدة", paid: "مدفوعة" } as const;
// apps/web/src/lib/vatEvidence.ts:42-44
const INPUT_VAT_AR = { claimed: "ضريبة المدخلات مخصومة", awaiting_evidence: "الضريبة محتجزة — بانتظار الإثبات", not_deductible: "الضريبة ضمن التكلفة — غير قابلة للخصم" } as const;
// apps/web/src/pages/Upload.tsx:537-538
const DIRECTION_AR = { debit: "مدين", credit: "دائن" } as const;
// apps/web/src/pages/Transactions.tsx:217, :254; operating and matched: OWNER_APPROVED (A4, A5)
const CASH_KIND_AR = { transfer: "تحويل", settlement: "تسوية", operating: "إيراد أو مصروف", matched: "مطابَقة لسجل آخر" } as const;
// apps/web/src/pages/Transactions.tsx:277; accepted: OWNER_APPROVED (A6)
const REVIEW_AR = { pending_review: "بانتظار المراجعة", accepted: "مقبولة" } as const;
// every value OWNER_APPROVED (A1–A3; A1 and A2 as the owner corrected them)
const TEXT_ORIGIN_AR = { document: "من المنصة", bank_line: "من كشف البنك", unknown: "غير معروف" } as const;
// every value OWNER_APPROVED (A7–A13; A13 as the owner corrected it: VAT IR Art. 40(7) reduces the OUTPUT TAX after the
// debt is written off — "إعفاء الديون" would read as forgiving the debt)
const VAT_SOURCE_AR = {
  invoice_line: "بند فاتورة", invoice_header: "إجمالي فاتورة بلا بنود", advance_adjustment: "دفعة مقدمة مطبّقة على الفاتورة",
  bill_line: "بند فاتورة مورد", bill_header: "إجمالي فاتورة مورد بلا بنود", supplier_advance_adjustment: "دفعة مقدمة لمورد مطبّقة على الفاتورة",
  bad_debt_relief: "تخفيض ضريبة المخرجات عن دين معدوم",
} as const;
// apps/web/src/nav/tree.ts:148, :201
const VAT_SIDE_AR = { sales: "المبيعات", purchases: "المشتريات" } as const;
// apps/web/src/pages/Invoices.tsx:473-476
const TAX_CATEGORY_AR = { S: "خاضع للنسبة الأساسية", Z: "خاضع لنسبة الصفر", E: "معفى من الضريبة", O: "غير خاضع للضريبة" } as const;

/**
 * 🔴 19B exit (walk defect 16) — the English beside each map above, from the same web lines (or their English half).
 */
// apps/web/src/lib/journalLine.ts:15-16
const JOURNAL_STATUS_EN = { posted: "Posted", reversed: "Reversed" } as const;
// apps/web/src/lib/journalSourceLabels.ts:10-47
const JOURNAL_SOURCE_EN = {
  manual: "Manual entry", recurring: "Recurring entry", reversal: "Reversal of an entry", invoice: "Invoice", invoice_correction: "Invoice correction",
  invoice_write_off: "Invoice write-off", credit_note_application: "Credit note applied", customer_payment: "Customer receipt",
  customer_payment_allocation: "Customer receipt allocated", customer_allocation_correction: "Customer allocation corrected", customer_refund: "Refund to a customer",
  customer_payment_reclassification: "Customer receipt reclassified", bill: "Supplier bill", bill_payment: "Supplier bill paid",
  vat_evidence: "Input VAT evidence", supplier_payment: "Payment to a supplier", supplier_advance_allocation: "Supplier advance allocated",
  supplier_allocation_reversal: "Supplier allocation reversed", supplier_payment_reclassification: "Supplier payment reclassified", supplier_refund: "Refund from a supplier",
  bank_transfer: "Transfer between accounts", bank_transaction: "Bank statement line", payroll_run: "Payroll run", payroll_net_pay: "Net pay paid",
  payroll_gosi_payment: "GOSI contributions paid", depreciation: "Depreciation", asset_disposal: "Asset disposal", recognition: "Scheduled recognition",
  tax_computation: "Tax computation", wht_remittance: "Withholding tax remitted", wht_remittance_reversal: "Withholding remittance reversed",
  migration_opening: "Opening balances migrated", migration_reversal: "Opening balances reversed", opening_correction: "Opening balance corrected",
  vat_return_filing: "VAT return filed", legacy_unclassified: "Unclassified (older entry)", demo_seed: "Demonstration data", test_fixture: "Test data",
} as const;
// apps/web/src/pages/CustomerStatement.tsx:30-39
const SALES_TYPE_EN = {
  invoice: "Invoice", credit_note: "Credit note", debit_note: "Debit note", advance_invoice: "Advance tax invoice",
  advance_credit_note: "Credit note — advance", recovery_invoice: "Tax invoice — recovery (Art. 40(9))",
} as const;
// bill: apps/web/src/lib/journalSourceLabels.ts:22; notes: apps/web/src/pages/SupplierStatements.tsx:33-34; advances as PURCHASE_TYPE_AR
const PURCHASE_TYPE_EN = {
  bill: "Supplier bill", credit_note: "Credit note", debit_note: "Debit note",
  advance_invoice: SALES_TYPE_EN.advance_invoice, advance_credit_note: SALES_TYPE_EN.advance_credit_note,
} as const;
// apps/web/src/lib/statusLabel.ts (STATUS_EN)
const SALES_STATUS_EN = { sent: "Sent", paid: "Paid" } as const;
const PURCHASE_STATUS_EN = { received: "Received", approved: "Approved", paid: "Paid" } as const;
// apps/web/src/lib/vatEvidence.ts:42-44
const INPUT_VAT_EN = { claimed: "Input VAT claimed", awaiting_evidence: "VAT held — awaiting evidence", not_deductible: "VAT in cost — not deductible" } as const;
// apps/web/src/pages/Upload.tsx:537-538
const DIRECTION_EN = { debit: "Debit", credit: "Credit" } as const;
// apps/web/src/pages/Transactions.tsx:217, :254; operating and matched follow the approved Arabic (A4, A5)
const CASH_KIND_EN = { transfer: "Transfer", settlement: "Settlement", operating: "Income or expense", matched: "Matched to another record" } as const;
// apps/web/src/pages/Transactions.tsx:277; accepted follows the approved Arabic (A6)
const REVIEW_EN = { pending_review: "Pending review", accepted: "Accepted" } as const;
// follow the approved Arabic (A1–A3)
const TEXT_ORIGIN_EN = { document: "From the platform", bank_line: "From the bank statement", unknown: "Unknown" } as const;
// follow the approved Arabic (A7–A13)
const VAT_SOURCE_EN = {
  invoice_line: "Invoice line", invoice_header: "Invoice total, no lines", advance_adjustment: "Advance applied to the invoice",
  bill_line: "Supplier bill line", bill_header: "Supplier bill total, no lines", supplier_advance_adjustment: "Supplier advance applied to the bill",
  bad_debt_relief: "Output tax reduced for a bad debt",
} as const;
// apps/web/src/nav/tree.ts:148, :201
const VAT_SIDE_EN = { sales: "Sales", purchases: "Purchases" } as const;
// apps/web/src/pages/Invoices.tsx:473-476
const TAX_CATEGORY_EN = { S: "Standard rated", Z: "Zero-rated", E: "Exempt", O: "Out of scope" } as const;

/**
 * 19.17 — stored values with NO approved Arabic: shown as stored, in every language, until the owner approves a term
 * (owner, 2026-11-29: "list any term with no approved Arabic for my review, never invent one"). `candidate` is an
 * existing Arabic label for the same code ON ANOTHER THING, not applied. tests/s7-report-values-ar.test.ts holds the list
 * complete over the closed value sets. EMPTY since 2026-12-03: the owner approved a term for each of the thirteen
 * (OWNER_APPROVED below). A new coded value with no approved words goes back on this list, never into a map.
 */
export const UNTRANSLATED_FOR_REVIEW: readonly { dataset: string; column: string; value: string; candidate?: string }[] = [];

/**
 * 🔴 19B exit (owner, 2026-12-03) — the values whose Arabic is the OWNER'S OWN APPROVED WORDING rather than a label the
 * web already shows: the thirteen of the review table's group A (ARABIC-WORDING-FOR-REVIEW.txt; A3–A12 approved as
 * written, A1, A2 and A13 as corrected). Each `review` is the table's line. The "never invented" rule holds: a label is
 * found verbatim in the web's source OR is one of these, and tests/s7-report-values-ar.test.ts pins each one's words.
 * The English beside each follows the approved Arabic (the review table: "the English label … will match the Arabic you
 * approve").
 */
export const OWNER_APPROVED: readonly { review: string; dataset: string; column: string; value: string }[] = [
  { review: "A1", dataset: "journal_lines", column: "textOrigin", value: "document" },
  { review: "A2", dataset: "journal_lines", column: "textOrigin", value: "bank_line" },
  { review: "A3", dataset: "journal_lines", column: "textOrigin", value: "unknown" },
  { review: "A4", dataset: "cash_movements", column: "kind", value: "operating" },
  { review: "A5", dataset: "cash_movements", column: "kind", value: "matched" },
  { review: "A6", dataset: "cash_movements", column: "reviewStatus", value: "accepted" },
  { review: "A7", dataset: "vat_lines", column: "source", value: "invoice_line" },
  { review: "A8", dataset: "vat_lines", column: "source", value: "invoice_header" },
  { review: "A9", dataset: "vat_lines", column: "source", value: "advance_adjustment" },
  { review: "A10", dataset: "vat_lines", column: "source", value: "bill_line" },
  { review: "A11", dataset: "vat_lines", column: "source", value: "bill_header" },
  { review: "A12", dataset: "vat_lines", column: "source", value: "supplier_advance_adjustment" },
  { review: "A13", dataset: "vat_lines", column: "source", value: "bad_debt_relief" },
];

export interface DatasetDef {
  name: string;
  title: string;
  titleAr: string;
  /** The contract node a row is — the class table classifies its fields. */
  node: string;
  native: readonly string[];
  columns: readonly DatasetColumn[];
  /** Query parameter → the column it filters on (a filter is a USE of that column). */
  filters: Readonly<Record<string, string>>;
  /**
   * 19.12 — the money columns a grouped report totals. Only columns whose sum MEANS something: a signed amount, never an
   * amount stored positive whatever its document's direction.
   */
  totals: readonly string[];
  /** Whether a total over ALL the rows means anything. False for journal lines: across whole entries debits equal credits. */
  grandTotal: boolean;
  /**
   * A KNOWN LIMITATION of what the dataset shows, said to its reader wherever it is shown (the builder, its own screen,
   * its files). It names an open finding and leaves in the commit that closes it.
   */
  caveat?: { label: string; labelAr: string };
  /**
   * 19B GAP C — what the grand total IS, where "Total" alone would let a reader take it for something it is not (cash
   * movements: every bank line, reviewed or not, transfers included — not an income, expense or VAT figure). Shown on
   * the grand-total line of the screen and of every file; absent, the line reads "Total".
   */
  grandTotalLabel?: { label: string; labelAr: string };
}

const text =(key: string, label: string, labelAr: string, opts: Partial<DatasetColumn> = {}): DatasetColumn =>
  ({ key, label, labelAr, kind: "text", filterable: false, sortable: false, ...opts });

/**
 * 🔴 19B GAP A — an OPENING item: one brought in by the migration. Filterable (`is_opening`) and groupable on every
 * dataset that has it; with no filter the opening rows are IN, so no figure moves unless the reader asks. The label is
 * the platform's own for an opening record (OpeningRecord.tsx). Basis: ERPNext moves is_opening entries to the trial
 * balance's opening column (trial_balance.py:425, 754–755), excludes them from gross profit (gross_profit.py:1147) and
 * keeps them in the sales register (sales_register.py:505) — which is why the reader chooses.
 */
const OPENING_COLUMN: DatasetColumn = text("isOpening", "Opening balance", "رصيد افتتاحي", { kind: "bool", filterable: true, groupable: true });

/** Journal lines in the books (posted and reversed entries), in the request's company. A viewer dataset (D3). */
export const JOURNAL_LINES: DatasetDef = {
  name: "journal_lines",
  title: "Journal lines",
  titleAr: "سطور القيود",
  node: "JournalLinesDatasetRow",
  native: ["journal_entries"],
  columns: [
    text("lineId", "Line", "السطر", { kind: "int" }),
    text("date", "Date", "التاريخ", { kind: "date", filterable: true, sortable: true }),
    text("entryNumber", "Entry", "رقم القيد", { sortable: true }),
    text("status", "Status", "الحالة", { valuesAr: JOURNAL_STATUS_AR, valuesEn: JOURNAL_STATUS_EN }),
    text("sourceType", "Source", "المصدر", { filterable: true, groupable: true, valuesAr: JOURNAL_SOURCE_AR, valuesEn: JOURNAL_SOURCE_EN }),
    // 19B GAP A (owner, 2026-11-30): the entry is one of the migration's — its opening journal, that journal's reversal,
    // or a correction of a migrated amount, whatever its date (one shared set: JOURNAL_OPENING_SOURCES)
    OPENING_COLUMN,
    // review follow-up (2026-11-24): where the line text came from — the bank's own text on a bank line or unknown origin
    text("textOrigin", "Text origin", "مصدر النص", { valuesAr: TEXT_ORIGIN_AR, valuesEn: TEXT_ORIGIN_EN }),
    text("reference", "Reference", "المرجع"),
    // 19.12: by account, an account's debits and credits are the trial balance's period columns
    text("accountId", "Account id", "معرّف الحساب", { kind: "int", filterable: true, groupable: true, groupLabel: "accountName" }),
    text("accountCode", "Account code", "رمز الحساب", { sortable: true }),
    text("accountName", "Account", "الحساب", { nameAr: "accountNameAr" }),
    text("accountNameAr", "Account (Arabic)", "الحساب بالعربية"),
    text("description", "Line text", "نص السطر", {
      conditionLabel: { label: "lines built from a bank line, or of unknown origin", labelAr: "السطور المبنية على سطر كشف بنكي، أو مجهولة المصدر" },
    }),
    text("debit", "Debit", "مدين", { kind: "money", sortable: true }),
    text("credit", "Credit", "دائن", { kind: "money", sortable: true }),
  ],
  filters: { date_from: "date", date_to: "date", account_id: "accountId", source_type: "sourceType", is_opening: "isOpening" },
  totals: ["debit", "credit"],
  // 🔴 no cross-entry money total: an entry's debits equal its credits, so a total over the rows is twice the turnover
  grandTotal: false,
};

const money = (key: string, label: string, labelAr: string): DatasetColumn => text(key, label, labelAr, { kind: "money" });
const DOC_FILTERS = { date_from: "date", date_to: "date" } as const;

/**
 * 🔴 19B S5 (scope proposal §7.1 item 2) — SALES DOCUMENTS in the books: invoices, credit notes and debit notes (issued,
 * never a draft; never a reversed or superseded item — the reports' one predicate). Amounts are stored POSITIVE; the
 * direction is `sign` (`documentSign()`: a credit note reverses, a debit note does not), applied in the signed
 * columns and nowhere else. A viewer dataset (D3).
 */
export const SALES_DOCUMENTS: DatasetDef = {
  name: "sales_documents",
  title: "Sales documents",
  titleAr: "مستندات المبيعات",
  node: "SalesDocumentsDatasetRow",
  native: ["invoices"],
  columns: [
    text("documentId", "Document id", "معرّف المستند", { kind: "int" }),
    text("documentNumber", "Number", "الرقم", { sortable: true }),
    text("documentType", "Type", "النوع", { groupable: true, valuesAr: SALES_TYPE_AR, valuesEn: SALES_TYPE_EN }),
    text("date", "Date", "التاريخ", { kind: "date", filterable: true, sortable: true, groupable: true, groupAs: "month" }),
    text("dueDate", "Due date", "تاريخ الاستحقاق", { kind: "date" }),
    text("status", "Status", "الحالة", { groupable: true, valuesAr: SALES_STATUS_AR, valuesEn: SALES_STATUS_EN }),
    text("customerId", "Customer id", "معرّف العميل", { kind: "int" }),
    text("customerName", "Customer", "العميل", { groupable: true }),
    text("currency", "Currency", "العملة"),
    money("subtotal", "Subtotal", "المجموع قبل الضريبة"),
    money("vatAmount", "VAT", "الضريبة"),
    money("total", "Total", "الإجمالي"),
    text("sign", "Sign", "الإشارة", { kind: "int" }),
    money("signedSubtotal", "Signed subtotal", "المجموع قبل الضريبة بالإشارة"),
    money("signedVat", "Signed VAT", "الضريبة بالإشارة"),
    money("signedTotal", "Signed total", "الإجمالي بالإشارة"),
    money("paidAmount", "Paid", "المدفوع"),
    OPENING_COLUMN,
  ],
  filters: { ...DOC_FILTERS, is_opening: "isOpening" },
  totals: ["signedSubtotal", "signedVat", "signedTotal"],
  grandTotal: true,
};

/**
 * 🔴 19B S5 (§7.1 item 3) — PURCHASE DOCUMENTS in the books: bills and supplier notes. `outstanding` is what the
 * document still OWES by `repositories/billPosition` — the one definition, never total − paid_amount; a supplier
 * credit note owes nothing. A viewer dataset (D3).
 */
export const PURCHASE_DOCUMENTS: DatasetDef = {
  name: "purchase_documents",
  title: "Purchase documents",
  titleAr: "مستندات المشتريات",
  node: "PurchaseDocumentsDatasetRow",
  native: ["bills"],
  columns: [
    text("documentId", "Document id", "معرّف المستند", { kind: "int" }),
    text("documentNumber", "Number", "الرقم", { sortable: true }),
    text("supplierReference", "Supplier's number", "رقم مستند المورد"),
    text("documentType", "Type", "النوع", { groupable: true, valuesAr: PURCHASE_TYPE_AR, valuesEn: PURCHASE_TYPE_EN }),
    text("date", "Date", "التاريخ", { kind: "date", filterable: true, sortable: true, groupable: true, groupAs: "month" }),
    text("dueDate", "Due date", "تاريخ الاستحقاق", { kind: "date" }),
    text("status", "Status", "الحالة", { groupable: true, valuesAr: PURCHASE_STATUS_AR, valuesEn: PURCHASE_STATUS_EN }),
    text("vendorId", "Supplier id", "معرّف المورد", { kind: "int" }),
    text("vendorName", "Supplier", "المورد", { groupable: true }),
    text("currency", "Currency", "العملة"),
    money("subtotal", "Subtotal", "المجموع قبل الضريبة"),
    money("vatAmount", "VAT", "الضريبة"),
    money("total", "Total", "الإجمالي"),
    text("sign", "Sign", "الإشارة", { kind: "int" }),
    money("signedSubtotal", "Signed subtotal", "المجموع قبل الضريبة بالإشارة"),
    money("signedVat", "Signed VAT", "الضريبة بالإشارة"),
    money("signedTotal", "Signed total", "الإجمالي بالإشارة"),
    money("outstanding", "Outstanding", "المستحق"),
    // 🔴 19B GAP B: what is owed to the supplier net of the credit they have given — a bill or debit note its
    // outstanding, a supplier credit note MINUS what it still has to give (billPosition's one definition). Per supplier
    // it is the AP control balance; applying a note does not move it (as the GL: an application posts nothing).
    money("openBalance", "Open balance (credit notes negative)", "الرصيد المفتوح (إشعارات الدائن بالسالب)"),
    text("inputVat", "Input VAT", "ضريبة المدخلات", { valuesAr: INPUT_VAT_AR, valuesEn: INPUT_VAT_EN }),
    OPENING_COLUMN,
  ],
  filters: { ...DOC_FILTERS, is_opening: "isOpening" },
  totals: ["signedSubtotal", "signedVat", "signedTotal", "outstanding", "openBalance"],
  grandTotal: true,
};

/**
 * 🔴 19B S5 (§7.1 item 4) — CASH MOVEMENTS: the bank's lines in this company — payments, receipts, transfers — whatever
 * their review state. `countsInAggregates` is the reports' own gate (`taxVisible`: accepted AND operating): a transfer
 * or a settlement is listed, and is OUT of every income, expense, VAT, Zakat and budget figure. The line's text is the
 * bank's (bank_narrative, on every row). Not a viewer dataset.
 */
export const CASH_MOVEMENTS: DatasetDef = {
  name: "cash_movements",
  title: "Cash movements",
  titleAr: "الحركات النقدية",
  node: "CashMovementsDatasetRow",
  native: ["transactions"],
  columns: [
    text("transactionId", "Movement id", "معرّف الحركة", { kind: "int" }),
    text("date", "Date", "التاريخ", { kind: "date", filterable: true, sortable: true, groupable: true, groupAs: "month" }),
    text("description", "Bank text", "نص كشف البنك"),
    text("type", "Direction", "الاتجاه", { groupable: true, valuesAr: DIRECTION_AR, valuesEn: DIRECTION_EN }),
    text("kind", "Kind", "النوع", { groupable: true, valuesAr: CASH_KIND_AR, valuesEn: CASH_KIND_EN }),
    money("amount", "Amount", "المبلغ"),
    money("signedAmount", "Signed amount", "المبلغ بالإشارة"),
    money("vatAmount", "VAT", "الضريبة"),
    text("reviewStatus", "Review", "المراجعة", { groupable: true, valuesAr: REVIEW_AR, valuesEn: REVIEW_EN }),
    text("bankAccountId", "Bank account id", "معرّف الحساب البنكي", { kind: "int", groupable: true }),
    text("categoryId", "Account id", "معرّف الحساب", { kind: "int" }),
    text("categoryName", "Account", "الحساب", { groupable: true, nameAr: "categoryNameAr" }),
    // 19.17: the account's own Arabic name (categories.name_ar), as on journal lines
    text("categoryNameAr", "Account (Arabic)", "الحساب بالعربية"),
    // 19B GAP C: filterable (counts_in_aggregates=true|false) and groupable — "yes" is exactly the lines the income,
    // expense and VAT figures count
    text("countsInAggregates", "Counts in income, expense and VAT figures", "يدخل في أرقام الإيراد والمصروف والضريبة", { kind: "bool", filterable: true, groupable: true }),
  ],
  filters: { ...DOC_FILTERS, counts_in_aggregates: "countsInAggregates" },
  totals: ["signedAmount"],
  grandTotal: true,
  // 🔴 19B GAP C: unfiltered, the grand total is every bank line — reviewed or not, transfers included — so it is named
  // as the bank's movement, never as a figure of the books ("حركة البنك" is the Analytics term for the same thing)
  grandTotalLabel: { label: "Bank movement, including lines not yet reviewed", labelAr: "حركة البنك، بما فيها البنود غير المراجعة" },
};

/**
 * 🔴 THE BOX 10 NOTE — ONE definition, said wherever a return box is shown: the VAT lines report data (its screen and
 * its files) and the VAT return itself (owner, 2026-11-26 and 2026-11-29). It names an open finding (findings file,
 * "THE VAT RETURN'S BOX 10 TAKES EVERY ZERO-VAT PURCHASE") and leaves in the commit that closes it, at both places;
 * tests/s7-vat-lines-box10-note.test.ts goes red then.
 */
export const BOX10_CAVEAT: { label: string; labelAr: string } = {
  label: "Known limitation: a purchase recorded with no VAT is shown in box 10 (zero-rated purchases) whatever its kind, and box 11 (exempt purchases) is always empty. Exempt and out-of-scope purchases are therefore in box 10 here, as on the VAT return. Review those lines before relying on box 10.",
  labelAr: "قيد معروف: تظهر المشتريات المسجّلة بلا ضريبة في الخانة 10 (المشتريات الخاضعة لنسبة الصفر) أيّاً كان نوعها، وتبقى الخانة 11 (المشتريات المعفاة) فارغة دائماً. لذلك تظهر المشتريات المعفاة وغير الخاضعة للضريبة في الخانة 10 هنا، كما في إقرار ضريبة القيمة المضافة. راجع تلك السطور قبل الاعتماد على الخانة 10.",
};

/**
 * 🔴 19B S5 (§7.1 item 5) — VAT LINES: documents FILE. Each row is one ADDEND of the VAT return for the window — an
 * invoice or bill line (S/Z/E/O), a header-only document, an advance adjustment, a bad-debt relief — with the box it
 * joins, recorded by the return itself in the branch that adds it (`reportsService.vatReturnWithLines`). No new
 * classification: the dataset cannot disagree with the return. Input VAT appears only where it is CLAIMED (13A), dated
 * the day of the claim. The window is required — it is the return's. Not a viewer dataset.
 *
 * 🔴 IT INHERITS THE BOX 10 FINDING (owner, 2026-11-26; findings file, "THE VAT RETURN'S BOX 10 TAKES EVERY ZERO-VAT
 * PURCHASE" — open, first in the VAT batch with P13-N1): a bill line carries no tax category, so every purchase recorded
 * with no VAT is box 10 here as on the return, and box 11 is always empty. The dataset SAYS SO (`caveat`). When the VAT
 * batch fixes the return, tests/s7-vat-lines-box10-note.test.ts goes red: take the caveat away then.
 */
export const VAT_LINES: DatasetDef = {
  name: "vat_lines",
  title: "VAT lines",
  titleAr: "سطور ضريبة القيمة المضافة",
  node: "VatLinesDatasetRow",
  native: ["invoices", "bills"],
  columns: [
    text("lineNo", "Line", "السطر", { kind: "int" }),
    text("side", "Side", "الجانب", { groupable: true, valuesAr: VAT_SIDE_AR, valuesEn: VAT_SIDE_EN }),
    text("source", "Source", "المصدر", { valuesAr: VAT_SOURCE_AR, valuesEn: VAT_SOURCE_EN }),
    text("documentId", "Document id", "معرّف المستند", { kind: "int" }),
    text("documentNumber", "Number", "الرقم"),
    text("documentType", "Type", "النوع", { valuesAr: { ...SALES_TYPE_AR, bill: PURCHASE_TYPE_AR.bill }, valuesEn: { ...SALES_TYPE_EN, bill: PURCHASE_TYPE_EN.bill } }),
    text("date", "Date", "التاريخ", { kind: "date", filterable: true, sortable: true, groupable: true, groupAs: "month" }),
    text("taxCategory", "Tax category", "الفئة الضريبية", { groupable: true, valuesAr: TAX_CATEGORY_AR, valuesEn: TAX_CATEGORY_EN }),
    money("taxable", "Taxable amount", "المبلغ الخاضع"),
    money("vat", "VAT", "الضريبة"),
    text("taxableBox", "Box (amount)", "الخانة (المبلغ)", { kind: "int", groupable: true }),
    text("vatBox", "Box (VAT)", "الخانة (الضريبة)", { kind: "int", groupable: true }),
  ],
  filters: DOC_FILTERS,
  caveat: BOX10_CAVEAT,
  totals: ["taxable", "vat"],
  // sales and purchases sit side by side: a total over both sides is neither the VAT due nor a turnover
  grandTotal: false,
};

/** The datasets whose window is REQUIRED (it is part of what the figure means). */
export const WINDOW_REQUIRED: ReadonlySet<string> = new Set(["vat_lines"]);

export const DATASETS: Readonly<Record<string, DatasetDef>> = {
  journal_lines: JOURNAL_LINES,
  sales_documents: SALES_DOCUMENTS,
  purchase_documents: PURCHASE_DOCUMENTS,
  cash_movements: CASH_MOVEMENTS,
  vat_lines: VAT_LINES,
};

/** A column's class and the resource whose field grants decide it — from the class table, the one definition. */
export function columnClass(ds: DatasetDef, key: string): { cls: "standard" | ProtectedFieldClass; resource: string | null; rowCondition?: RowCondition } {
  const spec = fieldSpec(ds.node, key);
  if (!spec) throw new Error(`dataset ${ds.name}: column '${key}' is not a field of ${ds.node} in the class table`);
  if (spec.cls === "by_entity") throw new Error(`dataset ${ds.name}: column '${key}' is by_entity — a dataset column has one class`);
  return { cls: spec.cls, resource: spec.cls === "standard" ? null : spec.resource, ...(spec.rowCondition ? { rowCondition: spec.rowCondition } : {}) };
}
