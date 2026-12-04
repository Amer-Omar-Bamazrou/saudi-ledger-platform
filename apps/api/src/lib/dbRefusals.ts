/**
 * DATABASE REFUSALS → HTTP, IN ONE PLACE.
 *
 * A trigger that refuses a write from EVERY path (a payment, a journal, an
 * import, a reversal) is a business refusal, not a server fault. It reaches the
 * HTTP layer two ways, and both must say the same thing:
 *
 *   - a BEFORE trigger throws inside the handler → `middleware/errorHandler.ts`;
 *   - a DEFERRED constraint trigger (Phase 16's `wht_payable_line_owned`) throws
 *     at COMMIT → `lib/responseCommit.ts`, which used to answer every COMMIT
 *     failure with a 500 `commit_failed` ("please try again") AND page a
 *     critical database-health alert — for a refusal no retry can ever pass.
 *
 * So the translation lives here and both call it. An EXACT allow-list: a plain
 * CHECK, a primary-key fault or an unnamed constraint is a bug, never a refusal
 * the caller is told to fix, and stays a logged 500.
 *
 * 409: a lifecycle state or a concurrent request (the row moved under it).
 * 422: the request names something it may not (another tenant's row, a wrong
 *      account, a rate the schedule does not allow).
 * The constraint name is the stable `code` the UI keys on; the database's own
 * sentence is the message.
 */

/** Phase 15 — the 0112 budget triggers. */
const BUDGET_TRIGGER_STATUS: Record<string, 409 | 422> = {
  budget_header_frozen: 409,
  budget_header_tenant: 422,
  budget_version_superseded_alone: 409,
  budget_version_tenant: 422,
  budget_version_born_draft: 409,
  budget_version_sequence: 409,
  budget_version_revision_base: 409,
  budget_version_immutable: 409,
  budget_version_identity: 409,
  budget_version_transition: 409,
  budget_line_tenant: 422,
  budget_line_locked: 409,
  budget_line_identity: 409,
  budget_line_account: 422,
  budget_line_mode: 422,
  budget_no_truncate: 409,
};
/** The 0112 unique indexes a concurrent request can collide on. */
const BUDGET_UNIQUE_MESSAGE: Record<string, string> = {
  budgets_company_year_scenario_name_unq: "A budget with this name and scenario already exists for that fiscal year.",
  budget_versions_one_open_unq: "Another version of this budget is already open — finish or reject it first.",
  budget_versions_one_approved_unq: "This budget already has an approved version.",
  budget_versions_no_unq: "Another version of this budget was created at the same moment — reload and try again.",
};

/**
 * Phase 16 + 17 — the 0113/0114/0115 triggers (QA 2026-10-04: none was mapped,
 * so a remittance race, a treaty rate above the statutory one, or a manual
 * journal line on WHT_PAYABLE answered 500). `wht_rates_*` is deliberately
 * absent: no tenant path writes the rate schedule, so reaching it is a bug.
 */
const TAX_TREASURY_TRIGGER_STATUS: Record<string, 409 | 422> = {
  // withholding tax
  wht_remittance_exceeds: 409,
  wht_remittance_tenant: 422,
  wht_remittance_reversal_tenant: 422,
  wht_append_only: 409,
  wht_withholding_tenant: 422,
  wht_withholding_payment: 422,
  wht_withholding_rate: 422,
  wht_withholding_relief: 422,
  wht_withholding_residency: 422,
  // Q2 (0116): the class of the money decides the determination
  wht_withholding_class: 422,
  wht_withholding_provenance: 422,
  wht_withholding_supersede: 409,
  wht_late_withholding: 409,
  // Q1 (0117): the return month, the filing record, the correction
  wht_month_filed: 409,
  wht_return_period: 422,
  wht_correction_link: 422,
  wht_correction_tenant: 422,
  wht_correction_source: 422,
  wht_correction_superseded: 409,
  wht_correction_entry: 422,
  wht_correction_immutable: 409,
  wht_filing_tenant: 422,
  wht_filing_amends: 409,
  wht_payable_unowned: 422,
  wht_payable_amount: 422,
  wht_relief_tenant: 422,
  wht_relief_rate: 422,
  wht_relief_no_rate: 422,
  wht_relief_not_non_resident: 422,
  wht_relief_born_pending: 409,
  wht_relief_immutable: 409,
  wht_relief_transition: 409,
  wht_relief_terms_frozen: 409,
  journal_entries_tax_reversal_guard: 409,
  journal_entry_lines_tax_guard: 422,
  tax_no_truncate: 409,
  // Zakat classification
  zakat_classification_account: 422,
  zakat_classification_type: 422,
  zakat_classification_identity: 409,
  // computations and adjustments
  tax_computation_tenant: 422,
  tax_computation_frozen: 409,
  tax_computation_version_tenant: 422,
  tax_computation_version_born_draft: 409,
  tax_computation_version_identity: 409,
  tax_computation_version_immutable: 409,
  tax_computation_version_revision_base: 409,
  tax_computation_version_sequence: 409,
  tax_computation_version_superseded_alone: 409,
  tax_computation_version_transition: 409,
  tax_adjustment_tenant: 422,
  tax_adjustment_account: 422,
  tax_adjustment_target: 422,
  tax_adjustment_identity: 409,
  tax_adjustment_locked: 409,
  // treasury
  scheduled_payment_tenant: 422,
  scheduled_payment_bill: 422,
  scheduled_payment_bill_reversed: 409,
  scheduled_payment_born_planned: 409,
  scheduled_payment_identity: 409,
  scheduled_payment_immutable: 409,
  scheduled_payment_paid_by: 409,
  scheduled_payment_transition: 409,
  treasury_forecast_entry_tenant: 422,
  treasury_forecast_entry_identity: 409,
  treasury_settings_tenant: 422,
  treasury_settings_identity: 409,
  treasury_no_truncate: 409,
  // the final audit's fixes (0119, 2026-10-05): MG-2 — a mirror is never reversed, a migration's entries belong to its
  // workspace; MG-1 — an asset out of the books (reversed with its batch, disposed, cancelled) is never depreciated
  journal_mirror_not_reversible: 409,
  journal_migration_owned: 409,
  journal_reversal_tenant: 422,
  depreciation_asset_out_of_books: 409,
};
/** The 0113/0114 unique indexes two concurrent requests can collide on. */
const TAX_TREASURY_UNIQUE_MESSAGE: Record<string, string> = {
  tax_computations_company_kind_year_unq: "A computation for that fiscal year was created at the same moment — reload and open it.",
  tax_computation_versions_one_open_unq: "Another version of this computation is already open — finish or reject it first.",
  tax_computation_versions_one_approved_unq: "This computation already has an approved version.",
  tax_computation_versions_no_unq: "Another version of this computation was created at the same moment — reload and try again.",
  wht_remittance_reversals_one_unq: "This remittance has already been reversed.",
  wht_remittances_idempotency_unq: "This remittance is already being recorded — reload to see it.",
  wht_corrections_withholding_unq: "This withholding was corrected by another request a moment ago; that correction is the record.",
  wht_corrections_idempotency_unq: "This correction is already being recorded — reload to see it.",
  wht_return_filings_one_original_unq: "This month's filing was recorded at the same moment — reload to see it.",
  // SEC-4 (0119): a ZATCA acknowledgement names ONE filing of a month — the same reference again is the same filing
  wht_return_filings_reference_unq: "That ZATCA reference is already recorded for this month's return — it is the same filing, not an amendment. Reload to see it.",
  zakat_account_classifications_account_unq: "This account was classified at the same moment — reload to see its class.",
  scheduled_payments_payment_unq: "This plan was paid at the same moment — reload to see it.",
  treasury_settings_company_unq: "The treasury settings were saved at the same moment — reload and try again.",
  // Not a Phase 16/17 index. 🔴 T1d (N-G): the number is TAKEN — by an entry that already
  // exists, or (for a system number that carries a clock: SPAY-, BTR-, SALLOC-, RECLASS-…)
  // by another request in the same millisecond. The old text named only the second case,
  // so a number taken for good read as a race a retry would pass.
  journal_entries_company_number_unq:
    "That entry number is already used by another journal entry in this company, so nothing was saved. " +
    "Reload: if another request took it at the same moment, trying again will pass.",
};

/**
 * G04 (0122) — the tenant-keyed references. A write naming a row outside its
 * organization (or a row that does not exist — the SAME failure, by
 * construction) is refused by the key. The service layers refuse first, in
 * words; this is the answer for any writer that reaches the database anyway,
 * so a 23503 is never a raw 500 and never an existence oracle. The message is
 * fixed, not the database sentence: that one names the key values.
 */
const TENANT_REFERENCE_KEYS: Record<string, { field: string; error: string }> = {
  journal_entry_lines_account_tenant_fk: { field: "lines", error: "A journal line names an account that does not exist for this organization." },
  journal_entry_lines_customer_tenant_fk: { field: "lines", error: "A journal line names a customer that does not exist for this organization." },
  journal_entry_lines_vendor_tenant_fk: { field: "lines", error: "A journal line names a vendor that does not exist for this organization." },
  invoice_items_product_tenant_fk: { field: "items", error: "An invoice line names a product that does not exist for this organization." },
  fixed_assets_custodian_member_fk: { field: "custodianUserId", error: "The custodian must be a member of this organization." },
  bills_capitalises_asset_tenant_fk: { field: "capitalisesAssetId", error: "The asset to capitalise does not exist for this company." },
};

/** 🔴 T1e (DR-10): a period record that already exists — the fact is recorded once; an amendment is its own record. */
const PERIOD_RECORD_UNIQUE_MESSAGE: Record<string, string> = {
  vat_return_filings_one_original_unq: "The original VAT return for that period is already recorded. A later filing for it is recorded as an amendment, naming the reference it amends.",
  vat_return_filings_reference_unq: "That ZATCA reference is already recorded for a VAT return of this company.",
  zakat_income_tax_filings_one_original_unq: "The original return for that tax and fiscal year is already recorded. A later filing is recorded as an amendment, naming the reference it amends.",
  zakat_income_tax_filings_reference_unq: "That ZATCA reference is already recorded for a Zakat or income-tax return of this company.",
  statement_authorisations_year_unq: "That fiscal year's statements are already recorded as authorised for issue.",
};

export interface DbRefusal {
  status: 403 | 409 | 422 | 423;
  body: { code: string; error: string; constraint?: string; field?: string; errorAr?: string };
}

/**
 * The driver error's SQLSTATE, constraint and detail, read the way
 * {@link translateDbRefusal} reads them (Drizzle may wrap the driver error in
 * `cause`). For callers that must recognise ONE exact refusal — G08 residuals
 * (PR A), the bill approval's M1 and M2 — and leave every other error as it was.
 */
export function pgErrorFields(err: unknown): { code?: string; constraint?: string; detail?: string } {
  const pg = err as { code?: string; constraint?: string; detail?: string; cause?: { code?: string; constraint?: string; detail?: string } };
  const code = pg?.code && /^[0-9A-Z]{5}$/.test(pg.code) ? pg.code : pg?.cause?.code;
  return { code, constraint: pg?.constraint ?? pg?.cause?.constraint, detail: pg?.detail ?? pg?.cause?.detail };
}

/**
 * The HTTP answer a database refusal deserves, or null when the error is not a
 * refusal we recognise (it then stays a logged 500). Drizzle may wrap the
 * driver error in `cause`.
 */
/**
 * 🔴 R-2 (G23; register §11.85): the ONE text of the fiscal-year refusal, in both languages — the service's refusal and
 * the trigger's translation read it, so the two paths never say different things.
 */
export const FISCAL_YEAR_START_FROZEN = {
  code: "fiscal_year_start_frozen",
  error: "The fiscal-year start cannot change: this company has journal entries posted, and every posted figure was placed in a fiscal year by the start it was declared with. It stays as declared.",
  errorAr: "لا يمكن تغيير بداية السنة المالية: لهذه الشركة قيود يومية مُرحَّلة، وكل رقم مُرحَّل وُضع في سنة مالية بحسب البداية المُعلنة. تبقى كما أُعلنت.",
} as const;

/**
 * 🔴 R-6 (DR-23, 0151): the ONE text of each dual-control refusal, in both languages — the services and the
 * triggers' translation read it, so the two paths never say different things (R-2's pattern). The UI keys on `code`.
 */
export const BANK_DETAIL_REFUSALS = {
  pending: {
    code: "bank_detail_change_pending",
    error: "A change of these bank details already waits for a second admin. An admin approves or rejects it in Company settings → Bank-detail changes first; nothing in this request was saved.",
    errorAr: "يوجد تغيير على هذه البيانات البنكية بانتظار موافقة مسؤول ثانٍ. يوافق عليه مسؤول أو يرفضه أولاً من إعدادات الشركة ← تغييرات البيانات البنكية؛ لم يُحفظ شيء من هذا الطلب.",
  },
  secondAdmin: {
    code: "second_admin_required",
    error: "A bank-detail change is approved by a second admin, never by the person who asked for it. Another admin of this organisation approves it; you can withdraw it.",
    errorAr: "يوافق على تغيير البيانات البنكية مسؤولٌ ثانٍ، ولا يوافق عليه من طلبه. يوافق عليه مسؤول آخر في هذه المنشأة، ويمكنك سحب الطلب.",
  },
  stale: {
    code: "bank_detail_change_stale",
    error: "The bank details changed after this request was made, so it no longer describes the change it would make. Reject it, and ask again from the details as they are now.",
    errorAr: "تغيّرت البيانات البنكية بعد تقديم هذا الطلب، فلم يعد يصف التغيير الذي سيُجريه. ارفضه، ثم اطلب التغيير من جديد على البيانات الحالية.",
  },
  decided: {
    code: "bank_detail_change_decided",
    error: "This request was already decided. A decision is final; a new change is a new request.",
    errorAr: "سبق البتّ في هذا الطلب، والقرار نهائي؛ أي تغيير جديد يكون بطلب جديد.",
  },
  // 🔴 Phase 18 owner decision A1 (0161): the approver is not an identity the requester controls. An INTERNAL
  // CONTROL of the platform (owner, 2026-11-19): never presented as a ZATCA, SOCPA or IFRS requirement.
  linkedApprover: {
    code: "bank_detail_approver_linked",
    error: "You cannot approve this bank-detail change: the admin who asked for it created, re-activated or reset your account within the last 30 days. Another admin of this organisation approves it. (An internal control of this platform.)",
    errorAr: "لا يمكنك اعتماد تغيير البيانات البنكية هذا: المسؤول الذي طلبه أنشأ حسابك أو أعاد تفعيله أو أعاد تعيين كلمة مروره خلال آخر 30 يوماً. يعتمده مسؤول آخر في هذه المنشأة. (ضابط رقابة داخلية في المنصة.)",
  },
  // 🔴 Phase 19A (0166; owner 2026-11-17: an MFA reset is an A1 qualifying event). An internal control.
  approverMfaReset: {
    code: "bank_detail_approver_mfa_reset",
    error: "You cannot approve this bank-detail change: the two-step verification on your account was reset within the last 30 days. Another admin of this organisation approves it. (An internal control of this platform.)",
    errorAr: "لا يمكنك اعتماد تغيير البيانات البنكية هذا: أُعيد تعيين التحقق بخطوتين لحسابك خلال آخر 30 يوماً. يعتمده مسؤول آخر في هذه المنشأة. (ضابط رقابة داخلية في المنصة.)",
  },
  requiresSecondAdmin: {
    code: "bank_detail_change_requires_second_admin",
    error: "In an organisation with two or more admins, a bank-detail change waits for a second admin's approval. Make the change again so it is recorded as a request.",
    errorAr: "في المنشأة التي لها مسؤولان أو أكثر، ينتظر تغيير البيانات البنكية موافقة مسؤول ثانٍ. أعِد إجراء التغيير ليُسجَّل طلباً.",
  },
  // 🔴 19B S3 (v4 §6.3): a supplier's or employee's IBAN — approved by a member who can approve bank details.
  pendingParty: {
    code: "bank_detail_change_pending",
    error: "A change of this IBAN already waits for approval. An accountant or admin who did not ask for it approves or rejects it in Company settings → Bank-detail changes first; nothing in this request was saved.",
    errorAr: "يوجد تغيير على هذا الآيبان بانتظار الاعتماد. يعتمده أو يرفضه أولاً محاسب أو مسؤول لم يطلبه، من إعدادات الشركة ← تغييرات البيانات البنكية؛ لم يُحفظ شيء من هذا الطلب.",
  },
  secondApprover: {
    code: "second_admin_required",
    error: "An IBAN change is approved by a second person who can approve bank details (an accountant or an admin), never by the person who asked for it. You can withdraw it.",
    errorAr: "يعتمد تغيير الآيبان شخصٌ ثانٍ ممن يحق لهم اعتماد البيانات البنكية (محاسب أو مسؤول)، ولا يعتمده من طلبه. ويمكنك سحب الطلب.",
  },
  companyAccountAdminOnly: {
    code: "bank_detail_change_admin_only",
    error: "A change of the company's own bank details (an account's IBAN, or which account prints on invoices) is decided by an admin. An admin of this organisation decides it.",
    errorAr: "يبتّ في تغيير البيانات البنكية للشركة نفسها (آيبان أحد حساباتها، أو الحساب المطبوع على الفواتير) مسؤولُ النظام. يبتّ فيه مسؤول في هذه المنشأة.",
  },
  ibanHeld: {
    code: "bank_detail_iban_held",
    error: "A supplier's or employee's IBAN is entered through the hold: it waits for an accountant or admin who did not ask for it. Enter it again so it is recorded as a request.",
    errorAr: "يُدخَل آيبان المورد أو الموظف عبر التعليق: ينتظر اعتماد محاسب أو مسؤول لم يطلبه. أدخِله مجدداً ليُسجَّل طلباً.",
  },
  fallbackRefused: {
    code: "bank_detail_fallback_refused",
    error: "This IBAN cannot apply without a second approver: another member of this organisation can approve bank details, so it waits for them.",
    errorAr: "لا يُطبَّق هذا الآيبان دون معتمِد ثانٍ: في المنشأة عضو آخر يحق له اعتماد البيانات البنكية، فينتظر اعتماده.",
  },
} as const;

export function translateDbRefusal(err: unknown): DbRefusal | null {
  const pg = err as { code?: string; message?: string; constraint?: string; cause?: { code?: string; message?: string; constraint?: string } };
  const pgCode = pg?.code && /^[0-9A-Z]{5}$/.test(pg.code) ? pg.code : pg?.cause?.code;
  const pgMessage = pg?.cause?.message ?? pg?.message ?? "";
  const constraint = pg?.constraint ?? pg?.cause?.constraint;

  // 🔴 T1e (PER-1, 0130): a posting into a closed month, refused by the database (a race with the close, or a
  // writer that skipped `checkPeriodOpen`) answers exactly as the service's own refusal does: 423 `period_closed`.
  if (pgCode === "23514" && constraint === "journal_entry_period_closed") {
    const period = /books for (\d{4}-\d{2})/.exec(pgMessage)?.[1];
    return { status: 423, body: { code: "period_closed", error: pgMessage, ...(period ? { period } : {}) } as DbRefusal["body"] };
  }
  // Phase 12C/12D: the banking triggers (keyed on their sentence — they raise no constraint name).
  if (pgCode === "23514" && /is reconciled through/.test(pgMessage)) return { status: 409, body: { code: "bank_reconciled_through", error: pgMessage } };
  if (pgCode === "23514" && /is reconciled to a bank statement line/.test(pgMessage)) return { status: 409, body: { code: "entry_reconciled", error: pgMessage } };

  // R-2 (G23, 0148): the fiscal-year start changed on a company with entries in the books — the same refusal, in
  // both languages, as companiesService.updateCurrent gives before the database reaches this trigger.
  if (pgCode === "23514" && constraint === "company_fiscal_year_frozen") {
    return { status: 409, body: { ...FISCAL_YEAR_START_FROZEN } as DbRefusal["body"] };
  }
  // R-6 (DR-23, 0151): the dual-control triggers. A write that reached them without its request (a path that skipped
  // the hold, or the admin count moving under the request) and a decision the database refuses answer as 409s.
  if (pgCode === "23514" && constraint === "bank_detail_dual_control") return { status: 409, body: { ...BANK_DETAIL_REFUSALS.requiresSecondAdmin } as DbRefusal["body"] };
  if (pgCode === "23514" && constraint === "bank_detail_change_second_admin") return { status: 409, body: { code: "second_admin_required", error: pgMessage } };
  if (pgCode === "23514" && constraint === "bank_detail_change_linked_approver") return { status: 409, body: { ...BANK_DETAIL_REFUSALS.linkedApprover } as DbRefusal["body"] };
  // 🔴 Phase 19A (0167): the security settings' dual control, when the database is what refuses
  if (pgCode === "23514" && (constraint === "security_settings_dual_control" || constraint === "security_settings_second_admin")) {
    return { status: 409, body: { code: "security_settings_second_admin_required", error: "A weaker security setting needs a second admin's approval. (An internal control of this platform.)", errorAr: "إعداد الأمان الأضعف يحتاج إلى اعتماد مسؤول ثانٍ. (ضابط رقابة داخلية في المنصة.)" } as DbRefusal["body"] };
  }
  if (pgCode === "23514" && constraint === "bank_detail_change_approver_mfa_reset") return { status: 409, body: { ...BANK_DETAIL_REFUSALS.approverMfaReset } as DbRefusal["body"] };
  if (pgCode === "23514" && constraint === "bank_detail_change_request_flow") return { status: 409, body: { code: "bank_detail_change_refused", error: pgMessage } };
  // 🔴 R-11b (DR-20, 0155): a bookkeeper's cash, tax or equity posting where the organisation has two or more approvers
  // is an approver's act — an AUTHORITY refusal (403), in the database's words naming what the entry touches.
  if (pgCode === "23514" && constraint === "journal_entry_posting_needs_approver") return { status: 403, body: { code: "approver_required", error: pgMessage } };
  if (pgCode === "23505" && constraint && /^bank_detail_change_pending_(vendor|employee)_unq$/.test(constraint)) {
    return { status: 409, body: { ...BANK_DETAIL_REFUSALS.pendingParty } as DbRefusal["body"] };
  }
  if (pgCode === "23505" && constraint && /^bank_detail_change_pending_/.test(constraint)) {
    return { status: 409, body: { ...BANK_DETAIL_REFUSALS.pending } as DbRefusal["body"] };
  }
  // 🔴 19B S3 (0170): a party IBAN written around the hold, or a fallback another approver makes impossible
  if (pgCode === "23514" && constraint === "party_iban_hold") return { status: 409, body: { ...BANK_DETAIL_REFUSALS.ibanHeld } as DbRefusal["body"] };
  if (pgCode === "23514" && constraint === "bank_detail_fallback_not_sole_approver") return { status: 409, body: { ...BANK_DETAIL_REFUSALS.fallbackRefused } as DbRefusal["body"] };

  if (pgCode === "23514" && constraint) {
    const status = BUDGET_TRIGGER_STATUS[constraint] ?? TAX_TREASURY_TRIGGER_STATUS[constraint];
    if (status) return { status, body: { code: constraint, error: pgMessage } };
  }
  // The REFERENCING side ("insert or update on table …"): a reference that is foreign or missing.
  if (pgCode === "23503" && constraint && /^insert or update on table/.test(pgMessage)) {
    const ref = TENANT_REFERENCE_KEYS[constraint];
    if (ref) return { status: 422, body: { code: "reference_not_found", error: ref.error, field: ref.field } };
  }
  // 🔴 19C B4 (owner, 2026-12-04): the REFERENCED side ("update or delete on table …") — a delete the database refused
  // because other records still point at the row. It used to fall through to a 500; it is a 409 now, for every table,
  // so no delete anywhere answers 500 for a key. The services refuse a party's delete first, by name
  // (lib/partyInUse.ts); this is the backstop for any path that does not. Nothing was deleted (the statement failed).
  if (pgCode === "23503" && /^update or delete on table/.test(pgMessage)) {
    return {
      status: 409,
      body: {
        code: "record_in_use",
        error: "This record cannot be deleted: other records still refer to it. Nothing was deleted.",
        errorAr: "لا يمكن حذف هذا السجل: ما زالت سجلات أخرى تشير إليه. لم يُحذف شيء.",
        ...(constraint ? { constraint } : {}),
      },
    };
  }
  // R-8 (G37/G40): the same idempotency key on ANOTHER source at the same moment reaches the per-company,
  // per-operation unique index (one source serialises on its lock and replays) — a different request: refused.
  if (pgCode === "23505" && constraint && /_idempotency(_op)?_unq$/.test(constraint)) {
    return { status: 409, body: { code: "idempotency_key_reused", error: "This idempotency key was used for a different request in this company at the same moment. Nothing was recorded; use a new key.", errorAr: "استُخدم مفتاح منع التكرار هذا لطلب آخر في هذه الشركة في اللحظة نفسها. لم يُسجَّل شيء؛ استخدم مفتاحًا جديدًا." } };
  }
  if (pgCode === "23505" && constraint) {
    const budget = BUDGET_UNIQUE_MESSAGE[constraint];
    if (budget) return { status: 409, body: { code: "budget_conflict", constraint, error: budget } };
    const taxTreasury = TAX_TREASURY_UNIQUE_MESSAGE[constraint];
    if (taxTreasury) return { status: 409, body: { code: "concurrent_conflict", constraint, error: taxTreasury } };
    const record = PERIOD_RECORD_UNIQUE_MESSAGE[constraint];
    if (record) return { status: 409, body: { code: "record_exists", constraint, error: record } };
  }
  return null;
}
