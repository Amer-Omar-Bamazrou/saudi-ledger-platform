import { test, expect, request as pwRequest, type APIRequestContext, type Browser, type Page } from "./fixtures";

/**
 * 🔴 19B EXIT — THE WALK'S WORDING DEFECTS, THROUGH THE PAGES (walk defects 6, 7, 8, 10, 12, 14; r12-walk 2026-11-29).
 *
 *  6. The product's own English on Arabic pages: a name placeholder ("Ahmed Al-Rashidi") and the toast area's
 *     screen-reader label ("Notifications (F8)").
 *  7. The employee form showed Arabic labels on the English page, and two fields shared one Arabic label.
 *  8. "1 active vendors"; the bookkeeper role named two ways; "مشترك مع المشاهدون"; "أُنهيت 2 جلسة وأُبطل 10 رمز";
 *     "١٢٠" in Arabic-Indic digits on one line.
 * 10. The viewer's payroll refusal said "without the pay figures" while net pay and the GOSI totals show.
 * 12. Toasts covered the top bar on the phone.
 * 14. The operator page's English banner showed a raw setting ("ZATCA_WORKER_ENABLED=false").
 *
 * Each asserts the words now shown and the old ones gone. 🔴 Its OWN tenant and operator, created and removed here.
 *
 * 🔴 The owner's review of these words (2026-12-03, ARABIC-WORDING-FOR-REVIEW.txt group E): E10, E11 and E13 corrected —
 * the reset's counts say what was DONE («التي أُنهيت», «التي أُبطلت»), the ageing's days take the accusative («يوماً»), and
 * the payroll refusal names GOSI in full («اشتراكات التأمينات الاجتماعية»).
 */

type Db = { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }>; end: () => Promise<void> };

const PHONE = { width: 390, height: 844 };
const DESKTOP = { width: 1280, height: 900 };
const STAMP = Date.now();
const SLUG = `e2e-w19wd-${STAMP}`;
const USERS = {
  admin: `e2e-w19wd-adm-${STAMP}@smoke.local`, bookkeeper: `e2e-w19wd-keep-${STAMP}@smoke.local`, viewer: `e2e-w19wd-view-${STAMP}@smoke.local`,
  member: `e2e-w19wd-mem-${STAMP}@smoke.local`, operator: `e2e-w19wd-op-${STAMP}@smoke.local`,
} as const;
type Who = keyof typeof USERS;
const PASSWORD = process.env.E2E_PASSWORD ?? "e2e-smoke-password-2026";
const REPORT = `W19 wording ${STAMP}`;
const ARABIC = /[؀-ۿ]/;

let db: Db;
const api = {} as Record<Who, APIRequestContext>;
const ids = {} as Record<Who, number>;
let vendorId = 0;
let invoiceNumber = "";
let companyId = 0;
let credentialId = "";

async function removeTenant() {
  await db.query("BEGIN");
  await db.query("SET LOCAL session_replication_role = replica");
  const orgs = `(SELECT id FROM organizations WHERE slug = '${SLUG}')`;
  // the certificate the operator panel shows (group H, d) — its tables carry no organization_id
  const creds = `(SELECT id FROM zatca_credentials WHERE company_id IN (SELECT id FROM companies WHERE organization_id IN ${orgs}))`;
  await db.query(`DELETE FROM zatca_credential_reminders WHERE credential_id IN ${creds}`);
  await db.query(`DELETE FROM zatca_credentials WHERE company_id IN (SELECT id FROM companies WHERE organization_id IN ${orgs})`);
  const emails = Object.values(USERS).map((e) => `'${e}'`).join(",");
  const users = `(SELECT id FROM users WHERE email IN (${emails}))`;
  const tables = (await db.query(
    `SELECT DISTINCT c.table_name FROM information_schema.columns c JOIN information_schema.tables t ON t.table_name = c.table_name AND t.table_schema = c.table_schema
      WHERE c.table_schema = 'public' AND c.column_name = 'organization_id' AND t.table_type = 'BASE TABLE' AND c.table_name <> 'organizations'`,
  )).rows.map((r) => r.table_name as string);
  for (const t of tables) await db.query(`DELETE FROM "${t}" WHERE organization_id IN ${orgs}`);
  for (const t of ["user_mfa_factors", "user_mfa_recovery_codes", "platform_operators"]) await db.query(`DELETE FROM ${t} WHERE user_id IN ${users}`);
  await db.query(`DELETE FROM security_audit_logs WHERE actor_user_id IN ${users} OR target_user_id IN ${users}`);
  await db.query(`DELETE FROM organization_memberships WHERE user_id IN ${users}`);
  await db.query(`DELETE FROM user_sessions WHERE (sess ->> 'userId')::int IN ${users}`);
  await db.query(`DELETE FROM organizations WHERE slug = $1`, [SLUG]);
  await db.query(`DELETE FROM users WHERE email IN (${emails})`);
  await db.query("COMMIT");
}

test.beforeAll(async () => {
  const { Client } = await import("pg");
  const client = new Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  db = client as unknown as Db;
  const bcrypt = (await import("bcryptjs")).default;
  const hash = await bcrypt.hash(PASSWORD, 4);
  const orgId = (await db.query(`INSERT INTO organizations (name, slug, verification_status) VALUES ('E2E W19 Wording Org', $1, 'approved') RETURNING id`, [SLUG])).rows[0].id;
  await db.query(`INSERT INTO companies (organization_id, name, cr_number, vat_number, building_number, street, district, city, postal_code, fiscal_year_start, fiscal_calendar) VALUES ($1,'E2E W19 WD Co','1010707079','319292929292985','1234','King Fahd Road','Al Olaya','Riyadh','12345',1,'gregorian') RETURNING id`, [orgId]).then((r) => { companyId = r.rows[0].id; });
  for (const who of Object.keys(USERS) as Who[]) {
    ids[who] = (await db.query(`INSERT INTO users (email, name, password_hash, role, is_active) VALUES ($1,$2,$3,'viewer',true) RETURNING id`, [USERS[who], `E2E W19 ${who}`, hash])).rows[0].id;
    if (who !== "operator") await db.query(`INSERT INTO organization_memberships (organization_id, user_id, role, status) VALUES ($1,$2,$3,'active')`, [orgId, ids[who], who === "member" ? "bookkeeper" : who]);
  }
  await db.query(`INSERT INTO platform_operators (user_id) VALUES ($1)`, [ids.operator]);
  // the member holds a factor and ten recovery codes, so the operator's reset ends one session and voids ten codes
  await db.query(`INSERT INTO user_mfa_factors (user_id, state, kms_provider, kms_key_id, wrapped_data_key, encrypted_secret, secret_iv, secret_auth_tag, activated_at)
    VALUES ($1, 'active', 'local-dev', 'fixture', '\\x01', '\\x02', '\\x03', '\\x04', now())`, [ids.member]);
  await db.query(`INSERT INTO user_mfa_recovery_codes (user_id, code_hash) SELECT $1, 'fixture-' || g FROM generate_series(1, 10) g`, [ids.member]);
  for (const who of Object.keys(USERS) as Who[]) {
    api[who] = await pwRequest.newContext({ baseURL: "http://localhost:5173" });
    await db.query(`DELETE FROM rate_limit_hits WHERE key LIKE 'auth%' OR key LIKE 'mfa%' OR key LIKE 'user-admin%'`);
    expect((await api[who].post("/api/auth/login", { data: { email: USERS[who], password: PASSWORD } })).ok(), `login ${who}`).toBeTruthy();
    // the member holds a second factor: its session owes the code step (and still exists, for the reset to end)
    if (who !== "operator" && who !== "member") expect((await api[who].post("/api/orgs/switch", { data: { organizationId: orgId } })).ok()).toBeTruthy();
  }
  const post = async (path: string, data: unknown, status = 201) => {
    const r = await api.admin.post(path, { data });
    expect(r.status(), `${path}: ${await r.text()}`).toBe(status);
    return r.json();
  };
  vendorId = (await post("/api/vendors", { name: "مورد الصياغة", taxNumber: "300000000000003" })).id;
  // F1: an ISSUED invoice, so the credit-notes page offers it for a note
  const customer = await post("/api/customers", { name: "عميل الصياغة" });
  const today = new Date().toISOString().slice(0, 10);
  const inv = await post("/api/invoices", { date: today, dueDate: today, customerId: customer.id, items: [{ description: "W19 F1", quantity: 1, unitPrice: 100, vatRate: 15 }] });
  await post(`/api/invoices/${inv.id}/submit`, {}, 200);
  invoiceNumber = (await post(`/api/invoices/${inv.id}/approve`, {}, 200)).invoiceNumber ?? inv.invoiceNumber;
  // group H (d): an ACTIVE sandbox certificate expiring in 45 days, AFTER the invoice is issued (nothing here signs). Its key
  // material is placeholder bytes; the operator panel only reads its status and dates.
  const zero = Buffer.from([0]);
  credentialId = (await db.query(
    `INSERT INTO zatca_credentials (company_id, environment, status, kms_provider, kms_key_id, wrapped_data_key, encrypted_private_key, private_key_iv, private_key_auth_tag, egs_serial_number, not_before, not_after, activated_at)
     VALUES ($1,'sandbox','active','local-dev','e2e-w19-placeholder',$2,$2,$2,$2,$3, now() - interval '5 years' + interval '45 days', now() + interval '45 days', now()) RETURNING id`,
    [companyId, zero, `EGS-W19-${STAMP}`],
  )).rows[0].id;
  const def = await post("/api/report-definitions", { name: REPORT, dataset: "journal_lines", columns: ["date", "debit"], period: { kind: "this_month" }, filters: {}, sort: null });
  const shared = await api.admin.put(`/api/report-definitions/${def.id}/share`, { data: { roles: ["viewer"] } });
  expect(shared.status(), await shared.text()).toBe(200);
});

test.afterAll(async () => {
  for (const a of Object.values(api)) await a?.dispose();
  if (db) {
    await removeTenant();
    await db.end();
  }
});

async function pageAs(browser: Browser, who: Who, lang: "ar" | "en", path: string): Promise<{ page: Page; close: () => Promise<void> }> {
  const ctx = await browser.newContext({ storageState: await api[who].storageState(), viewport: lang === "ar" ? PHONE : DESKTOP });
  await ctx.addInitScript((l) => { try { localStorage.setItem("ksa_lang", l); } catch { /* default */ } }, lang);
  const page = await ctx.newPage();
  await page.goto(path, { waitUntil: "networkidle" });
  await expect(page.locator("html")).toHaveAttribute("dir", lang === "ar" ? "rtl" : "ltr");
  return { page, close: () => ctx.close() };
}

test.describe.serial("19B exit — the walk's wording, through the pages", () => {
  test("🔴 defect 6 (Arabic, 390 px): the add-user dialog's name example is Arabic, and the toast area is named in Arabic", async ({ browser }) => {
    const { page, close } = await pageAs(browser, "admin", "ar", "/users");
    const region = page.locator('[role="region"]').filter({ has: page.locator("ol") }).first();
    const label = (await region.getAttribute("aria-label")) ?? "";
    expect(label, "the toast area's name").toMatch(ARABIC);
    expect(label).not.toContain("Notifications");
    await page.getByRole("button", { name: /إضافة مستخدم|دعوة/ }).first().click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();
    const placeholders = await dialog.locator("input[placeholder]").evaluateAll((els) => els.map((e) => (e as HTMLInputElement).placeholder));
    expect(placeholders).not.toContain("Ahmed Al-Rashidi");
    expect(placeholders.some((p) => ARABIC.test(p)), JSON.stringify(placeholders)).toBe(true);
    await close();
  });

  test("🔴 defect 7: the employee form's labels are English on the English page, and its two job-title fields are named apart in Arabic", async ({ browser }) => {
    const en = await pageAs(browser, "admin", "en", "/employees");
    await en.page.getByRole("button", { name: /Add Employee|New Employee/ }).first().click();
    const dialogEn = en.page.getByRole("dialog");
    await expect(dialogEn).toBeVisible();
    const labelsEn = await dialogEn.locator("label").allInnerTexts();
    expect(labelsEn.filter((l) => ARABIC.test(l)), "Arabic labels on the English page").toEqual([]);
    await en.close();
    const ar = await pageAs(browser, "admin", "ar", "/employees");
    await ar.page.getByRole("button", { name: /إضافة موظف|موظف جديد/ }).first().click();
    const labelsAr = (await ar.page.getByRole("dialog").locator("label").allInnerTexts()).map((l) => l.trim());
    expect(labelsAr.filter((l) => l.startsWith("المسمى الوظيفي")).length, "two job-title fields").toBe(2);
    expect(new Set(labelsAr.filter((l) => l.startsWith("المسمى الوظيفي"))).size, "named apart").toBe(2);
    await ar.close();
  });

  test("🔴 defect 8: the vendor count reads right in English; the bookkeeper role has one Arabic name; a shared report reads right in Arabic", async ({ browser }) => {
    const en = await pageAs(browser, "admin", "en", "/vendors");
    await expect(en.page.locator("main")).not.toContainText("1 active vendors");
    await expect(en.page.locator("main")).toContainText("Active vendors: 1");
    await en.close();
    const users = await pageAs(browser, "admin", "ar", "/users");
    await expect(users.page.locator("main")).toContainText("ماسكو الدفاتر");
    await expect(users.page.locator("main")).not.toContainText("مدخلو البيانات");
    await users.close();
    const saved = await pageAs(browser, "admin", "ar", "/reports/saved");
    const item = saved.page.getByTestId("saved-list").locator("li").filter({ hasText: REPORT });
    await expect(item).toContainText("المشاهدون");
    await expect(item).not.toContainText("مشترك مع المشاهدون");
    await saved.close();
  });

  test("🔴 defect 8 (operator, Arabic): the two-step reset's counts read right; the certificates line uses Western digits", async ({ browser }) => {
    const { page, close } = await pageAs(browser, "operator", "ar", "/operator");
    // the platform writes Western digits (b1-arabic-numbers); "١٢٠" stood on one line
    // (the operator page is outside the app shell: no <main>)
    await expect(page.getByTestId("operator-mfa-reset")).toBeVisible();
    expect(await page.locator("body").innerText(), "Arabic-Indic digits").not.toMatch(/[٠-٩]/);
    const card = page.getByTestId("operator-mfa-reset");
    await card.scrollIntoViewIfNeeded();
    await card.getByTestId("mfa-reset-email").fill(USERS.member);
    await card.getByTestId("mfa-reset-basis").fill("مكالمة مرئية ومطابقة الهوية الوطنية");
    await card.getByTestId("mfa-reset-verified").check();
    await card.getByTestId("mfa-reset-submit").click();
    const result = card.getByTestId("mfa-reset-result");
    await expect(result).toContainText("تمت إعادة التعيين");
    await expect(result).not.toContainText("جلسة وأُبطل");
    // owner, 2026-12-03 (E10, corrected): what was done to each, beside its count
    await expect(result).toContainText("الجلسات التي أُنهيت: 1 · رموز الاسترداد التي أُبطلت: 10.");
    await expect(result).not.toContainText("الملغاة");
    await expect(result).not.toContainText("المنتهية");
    // owner, 2026-12-04 (group H, c and d): the certificate's status in F4's words, never the stored code; the days left
    // as a label and its count
    await expect(page.getByTestId(`operator-zatca-status-${companyId}`)).toHaveText("نشطة");
    await expect(page.getByTestId(`operator-zatca-cert-days-${credentialId}`)).toHaveText(/^الأيام المتبقية: \d+$/);
    await close();
  });

  test("🔴 E11 (Arabic, 390 px): a supplier's ageing names its day buckets with the accusative the owner approved", async ({ browser }) => {
    const { page, close } = await pageAs(browser, "admin", "ar", `/vendors/${vendorId}`);
    const main = page.locator("main");
    await expect(main).toContainText("أعمار الذمم");
    for (const words of ["1–30 يوماً", "31–60 يوماً", "61–90 يوماً", "أكثر من 90 يوماً"]) await expect(main).toContainText(words);
    // and no bucket in the old form ("1–30 يوم" followed by anything but the accusative ending)
    expect(await main.innerText()).not.toMatch(/(?:1–30|31–60|61–90|أكثر من 90) يوم(?!اً)/);
    await close();
  });

  test("🔴 F1 (Arabic, 390 px): creating a credit note says so in Arabic — the toast read \"Note created\" in English only", async ({ browser }) => {
    const { page, close } = await pageAs(browser, "admin", "ar", "/credit-notes");
    await page.getByTestId("new-note").click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();
    await dialog.getByTestId("note-original").click();
    await page.getByRole("option", { name: new RegExp(invoiceNumber) }).click();
    await dialog.getByPlaceholder("بضاعة مرتجعة").fill("بضاعة مرتجعة");
    // the innermost block holding the label holds its input (the form's labels are not bound to their inputs)
    const field = (label: string) => dialog.locator("div", { has: page.getByText(label, { exact: true }) }).last().locator("input");
    await field("الوصف").fill("إرجاع");
    await field("سعر الوحدة").fill("10");
    await dialog.getByRole("button", { name: "إنشاء الإشعار" }).click();
    // owner, 2026-12-03 (review table F1): the page's own word for a note, "الإشعار"
    await expect(page.getByText("أُنشئ الإشعار", { exact: true }).first()).toBeVisible();
    await expect(page.getByText("Note created", { exact: true })).toHaveCount(0);
    await close();
  });

  test("🔴 defect 14 (operator, English, 1280 px): the worker banner names no raw setting assignment, and the page's cards end at one width", async ({ browser }) => {
    const { page, close } = await pageAs(browser, "operator", "en", "/operator");
    await expect(page.locator("body")).toContainText("background worker is off");
    await expect(page.locator("body")).not.toContainText("ZATCA_WORKER_ENABLED=false");
    await expect(page.getByTestId("operator-mfa-reset")).toBeVisible();
    // group H (c, d) in English: the status in words, the days left as a label and its count
    await expect(page.getByTestId(`operator-zatca-status-${companyId}`)).toHaveText("Active");
    await expect(page.getByTestId(`operator-zatca-cert-days-${credentialId}`)).toHaveText(/^Days left: \d+$/);
    // every top-level card on the page (the ones that are not inside another card) ends at the same right edge
    const rights = await page.locator("div.rounded-lg.border.bg-card").evaluateAll((els) =>
      els.filter((e) => !e.parentElement?.closest("div.rounded-lg.border.bg-card")).map((e) => Math.round(e.getBoundingClientRect().right)));
    expect(rights.length, "cards found").toBeGreaterThanOrEqual(5);
    expect(Math.max(...rights) - Math.min(...rights), `right edges ${JSON.stringify(rights)}`).toBeLessThanOrEqual(1);
    await close();
  });

  test("🔴 defects 10 and 12 (viewer, Arabic, 390 px): the payroll refusal says what the role sees, and its toast leaves the top bar clear", async ({ browser }) => {
    const { page, close } = await pageAs(browser, "viewer", "ar", "/payroll");
    await page.getByTestId("payroll-run-open").click();
    await page.getByTestId("payroll-generate").click();
    const toast = page.locator('[role="region"] ol li').first();
    await expect(toast).toBeVisible();
    await expect(toast).not.toContainText("دون أرقام الرواتب");
    await expect(toast).toContainText("صافي");
    // owner, 2026-12-03 (E13, corrected): GOSI by its full name
    await expect(toast).toContainText("وإجمالي صافي الرواتب واشتراكات التأمينات الاجتماعية؛");
    const bar = await page.locator("header").first().boundingBox();
    const box = await toast.boundingBox();
    expect(bar && box, "the top bar and the toast are on screen").toBeTruthy();
    expect(box!.y >= bar!.y + bar!.height || box!.y + box!.height <= bar!.y, `the toast (${JSON.stringify(box)}) overlaps the top bar (${JSON.stringify(bar)})`).toBe(true);
    await close();
  });

  test("🔴 defect 10 (viewer, English): the refusal names what the role sees", async ({ browser }) => {
    const { page, close } = await pageAs(browser, "viewer", "en", "/payroll");
    await page.getByTestId("payroll-run-open").click();
    await page.getByTestId("payroll-generate").click();
    const toast = page.locator('[role="region"] ol li').first();
    await expect(toast).toBeVisible();
    await expect(toast).not.toContainText("without the pay figures");
    await expect(toast).toContainText("net pay");
    await close();
  });
});
