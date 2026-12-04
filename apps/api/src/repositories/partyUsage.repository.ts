/**
 * 🔴 19C B4 (#21, #57) — WHAT HOLDS A PARTY: the one definition of the records that keep a customer, a supplier, an
 * employee or a company bank account from being deleted (owner, 2026-12-04).
 *
 * Every entry is a foreign key the database has to that party; `tests/party-delete-history.test.ts` holds the map
 * equal to the database's keys in both directions, so a new key cannot be added without saying what it is, and the map
 * cannot name a key that is gone. An excluded key carries its reason. Counts run inside the request's tenant
 * transaction (RLS), so they see the tenant's own rows only.
 */
import { sql } from "drizzle-orm";
import { db } from "@workspace/db";

export type Party = "customer" | "vendor" | "employee" | "bank_account";

export interface Holder {
  key: string;
  table: string;
  columns: readonly string[];
  en: string;
  ar: string;
}

export const PARTY_TABLE: Readonly<Record<Party, string>> = {
  customer: "customers",
  vendor: "vendors",
  employee: "employees",
  bank_account: "bank_accounts",
};

const JOURNAL_LINES = { en: "journal lines", ar: "سطور القيود" } as const;
const MIGRATION = { en: "migration records", ar: "سجلات الترحيل" } as const;
const IBAN_HISTORY = { en: "IBAN change history", ar: "سجل تغييرات الآيبان" } as const;

export const PARTY_HOLDERS: Readonly<Record<Party, readonly Holder[]>> = {
  customer: [
    { key: "invoices", table: "invoices", columns: ["customer_id"], en: "invoices and notes", ar: "الفواتير والإشعارات" },
    { key: "receipts", table: "payments", columns: ["customer_id"], en: "receipts", ar: "سندات القبض" },
    { key: "refunds", table: "customer_refunds", columns: ["customer_id"], en: "refunds to the customer", ar: "المبالغ المردودة للعميل" },
    { key: "quotations", table: "quotations", columns: ["customer_id"], en: "quotations", ar: "عروض الأسعار" },
    { key: "journal_lines", table: "journal_entry_lines", columns: ["customer_id"], ...JOURNAL_LINES },
    { key: "migration_records", table: "migration_parties", columns: ["existing_customer_id", "resolved_customer_id"], ...MIGRATION },
  ],
  vendor: [
    { key: "bills", table: "bills", columns: ["vendor_id"], en: "bills and supplier notes", ar: "فواتير المورد وإشعاراته" },
    { key: "purchase_orders", table: "purchase_orders", columns: ["vendor_id"], en: "purchase orders", ar: "أوامر الشراء" },
    { key: "supplier_payments", table: "supplier_payments", columns: ["vendor_id"], en: "supplier payments", ar: "دفعات المورد" },
    { key: "supplier_refunds", table: "supplier_refunds", columns: ["vendor_id"], en: "refunds from the supplier", ar: "المبالغ المستردة من المورد" },
    { key: "journal_lines", table: "journal_entry_lines", columns: ["vendor_id"], ...JOURNAL_LINES },
    { key: "recognition_schedules", table: "recognition_schedules", columns: ["vendor_id"], en: "recognition schedules", ar: "جداول الإثبات" },
    { key: "wht_treaty_reliefs", table: "vendor_wht_treaty_reliefs", columns: ["vendor_id"], en: "treaty reliefs", ar: "إعفاءات الاتفاقيات" },
    { key: "wht_contracts", table: "wht_contracts", columns: ["vendor_id"], en: "withholding-tax contracts", ar: "عقود ضريبة الاستقطاع" },
    { key: "wht_withholdings", table: "wht_withholdings", columns: ["vendor_id"], en: "withholding-tax records", ar: "سجلات ضريبة الاستقطاع" },
    { key: "migration_records", table: "migration_parties", columns: ["existing_vendor_id", "resolved_vendor_id"], ...MIGRATION },
    { key: "iban_history", table: "bank_detail_change_requests", columns: ["vendor_id"], ...IBAN_HISTORY },
  ],
  employee: [
    { key: "payroll", table: "payroll_items", columns: ["employee_id"], en: "payroll runs", ar: "مسيرات الرواتب" },
    { key: "iban_history", table: "bank_detail_change_requests", columns: ["employee_id"], ...IBAN_HISTORY },
  ],
  bank_account: [
    { key: "iban_history", table: "bank_detail_change_requests", columns: ["bank_account_id"], ...IBAN_HISTORY },
    { key: "statements", table: "bank_statements", columns: ["bank_account_id"], en: "bank statements", ar: "كشوف الحساب" },
    { key: "statement_lines", table: "transactions", columns: ["bank_account_id", "counterparty_bank_account_id"], en: "bank statement lines", ar: "سطور كشف البنك" },
    { key: "reconciliations", table: "bank_reconciliations", columns: ["bank_account_id"], en: "bank reconciliations", ar: "التسويات البنكية" },
    { key: "transfers", table: "bank_transfers", columns: ["from_bank_account_id", "to_bank_account_id"], en: "transfers between accounts", ar: "التحويلات بين الحسابات" },
    { key: "receipts", table: "payments", columns: ["bank_account_id"], en: "receipts", ar: "سندات القبض" },
    { key: "invoice_payments", table: "invoice_payments", columns: ["bank_account_id"], en: "invoice payments", ar: "سداد الفواتير" },
    { key: "customer_refunds", table: "customer_refunds", columns: ["bank_account_id"], en: "refunds to customers", ar: "المبالغ المردودة للعملاء" },
    { key: "bill_payments", table: "bill_payments", columns: ["bank_account_id"], en: "supplier bill payments", ar: "سداد فواتير الموردين" },
    { key: "supplier_payments", table: "supplier_payments", columns: ["bank_account_id"], en: "supplier payments", ar: "دفعات الموردين" },
    { key: "supplier_refunds", table: "supplier_refunds", columns: ["bank_account_id"], en: "refunds from suppliers", ar: "المبالغ المستردة من الموردين" },
    { key: "expenses", table: "bills", columns: ["expense_paid_from_bank_account_id"], en: "expenses paid from it", ar: "المصروفات المدفوعة منه" },
    { key: "payment_plans", table: "scheduled_payments", columns: ["bank_account_id"], en: "payment plans", ar: "خطط الدفع" },
    { key: "wht_remittances", table: "wht_remittances", columns: ["bank_account_id"], en: "withholding-tax remittances", ar: "توريدات ضريبة الاستقطاع" },
    { key: "issued_invoices", table: "invoices", columns: ["issued_bank_account_id"], en: "issued invoices that print its details", ar: "الفواتير الصادرة التي تطبع بياناته" },
    { key: "cash_attributions", table: "cash_line_bank_attributions", columns: ["bank_account_id"], en: "cash-line bank records", ar: "سجلات بنك سطور النقد" },
    { key: "migration_records", table: "migration_chart_rows", columns: ["target_bank_account_id"], ...MIGRATION },
  ],
};

/** Keys to a party that are NOT history: each with why it is left out. */
export const PARTY_FK_EXCLUDED: Readonly<Record<Party, readonly { table: string; column: string; reason: string }[]>> = {
  customer: [],
  vendor: [],
  employee: [],
  bank_account: [
    {
      table: "categories",
      column: "bank_account_id",
      reason: "the account's own GL cash leaf (D-3): created with it and deleted with it when nothing is posted; posting on it is counted separately (ledger lines)",
    },
  ],
};

export interface HolderCount {
  key: string;
  count: number;
  en: string;
  ar: string;
}

/** The records that hold the party, non-zero only, in the map's order. Runs in the caller's tenant transaction. */
export async function partyHolders(party: Party, id: number): Promise<HolderCount[]> {
  const out: HolderCount[] = [];
  for (const h of PARTY_HOLDERS[party]) {
    const where = sql.join(h.columns.map((c) => sql`${sql.raw(`"${c}"`)} = ${id}`), sql` OR `);
    const res = await db.execute(sql`SELECT count(*)::int AS n FROM ${sql.raw(`"${h.table}"`)} WHERE ${where}`);
    const n = Number((res.rows[0] as { n: number }).n);
    if (n > 0) out.push({ key: h.key, count: n, en: h.en, ar: h.ar });
  }
  return out;
}
