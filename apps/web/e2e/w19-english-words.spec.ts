import { test, expect, request as pwRequest, type APIRequestContext, type Browser, type Page } from "./fixtures";

/**
 * 🔴 19B EXIT — THE ENGLISH PAGES READ WORDS, NOT STORED CODES; THE SIDEBAR'S LABELS ARE WHOLE (walk defect 16,
 * r12-walk 2026-11-29). 19.17 translated stored values into Arabic only: an English reader saw "posted",
 * "bank_transaction", "active", "draft" as stored. And at 1280 px the English sidebar cut labels with "…"
 * ("Cost Centres & Proj...").
 *
 * Presence and absence on the English page (the words shown; the codes gone), with the Arabic page unchanged as the
 * movement half. 🔴 Its OWN tenant, created and removed here.
 */

type Db = { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }>; end: () => Promise<void> };

const PHONE = { width: 390, height: 844 };
const DESKTOP = { width: 1280, height: 900 };
const STAMP = Date.now();
const SLUG = `e2e-w19ew-${STAMP}`;
const EMAIL = `e2e-w19ew-adm-${STAMP}@smoke.local`;
const PASSWORD = process.env.E2E_PASSWORD ?? "e2e-smoke-password-2026";
const TODAY = new Date().toISOString().slice(0, 10);

let db: Db;
let api: APIRequestContext;
let invoiceNumber = "";
let employeeId = 0;
let vendorId = 0;
let billNumber = "";

async function removeTenant() {
  await db.query("BEGIN");
  await db.query("SET LOCAL session_replication_role = replica");
  const orgs = `(SELECT id FROM organizations WHERE slug = '${SLUG}')`;
  const users = `(SELECT id FROM users WHERE email = '${EMAIL}')`;
  const tables = (await db.query(
    `SELECT DISTINCT c.table_name FROM information_schema.columns c JOIN information_schema.tables t ON t.table_name = c.table_name AND t.table_schema = c.table_schema
      WHERE c.table_schema = 'public' AND c.column_name = 'organization_id' AND t.table_type = 'BASE TABLE' AND c.table_name <> 'organizations'`,
  )).rows.map((r) => r.table_name as string);
  for (const t of tables) await db.query(`DELETE FROM "${t}" WHERE organization_id IN ${orgs}`);
  await db.query(`DELETE FROM security_audit_logs WHERE actor_user_id IN ${users} OR target_user_id IN ${users}`);
  await db.query(`DELETE FROM organization_memberships WHERE user_id IN ${users}`);
  await db.query(`DELETE FROM user_sessions WHERE (sess ->> 'userId')::int IN ${users}`);
  await db.query(`DELETE FROM organizations WHERE slug = $1`, [SLUG]);
  await db.query(`DELETE FROM users WHERE email = $1`, [EMAIL]);
  await db.query("COMMIT");
}

test.beforeAll(async () => {
  const { Client } = await import("pg");
  const client = new Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  db = client as unknown as Db;
  const bcrypt = (await import("bcryptjs")).default;
  const hash = await bcrypt.hash(PASSWORD, 4);
  const orgId = (await db.query(`INSERT INTO organizations (name, slug, verification_status) VALUES ('E2E W19 English Words Org', $1, 'approved') RETURNING id`, [SLUG])).rows[0].id;
  await db.query(`INSERT INTO companies (organization_id, name, cr_number, vat_number, building_number, street, district, city, postal_code, fiscal_year_start, fiscal_calendar) VALUES ($1,'E2E W19 EW Co','1010707078','319292929292977','1234','King Fahd Road','Al Olaya','Riyadh','12345',1,'gregorian')`, [orgId]);
  const uid = (await db.query(`INSERT INTO users (email, name, password_hash, role, is_active) VALUES ($1,'E2E W19 EW Admin',$2,'viewer',true) RETURNING id`, [EMAIL, hash])).rows[0].id;
  await db.query(`INSERT INTO organization_memberships (organization_id, user_id, role, status) VALUES ($1,$2,'admin','active')`, [orgId, uid]);
  api = await pwRequest.newContext({ baseURL: "http://localhost:5173" });
  await db.query(`DELETE FROM rate_limit_hits WHERE key LIKE 'auth%'`);
  expect((await api.post("/api/auth/login", { data: { email: EMAIL, password: PASSWORD } })).ok()).toBeTruthy();
  expect((await api.post("/api/orgs/switch", { data: { organizationId: orgId } })).ok()).toBeTruthy();
  const post = async (path: string, data: unknown, status = 201) => {
    const r = await api.post(path, { data });
    expect(r.status(), `${path}: ${await r.text()}`).toBe(status);
    return r.json();
  };
  const customer = await post("/api/customers", { name: "Words Customer" });
  const inv = await post("/api/invoices", { date: TODAY, dueDate: TODAY, customerId: customer.id, items: [{ description: "Consulting", quantity: 1, unitPrice: 1000, vatRate: 15 }] });
  await post(`/api/invoices/${inv.id}/submit`, {}, 200);
  await post(`/api/invoices/${inv.id}/approve`, {}, 200);
  invoiceNumber = inv.invoiceNumber;
  // a supplier with a draft bill: the supplier page lists its bills with their status (a raw render the sweep found)
  vendorId = (await post("/api/vendors", { name: "Words Supplier", taxNumber: "300000000000003" })).id;
  billNumber = (await post("/api/bills", { date: TODAY, vendorId, vendorReference: `EW-${STAMP}`, supplierDocumentKind: "tax_invoice", subtotal: 400, vatAmount: 60, total: 460, items: [] })).billNumber;
  employeeId = (await post("/api/employees", { employeeNumber: `EW-EMP-${STAMP}`, name: "Words Employee", basicSalary: 6000, status: "active", gosiRegime: "law_1421h", nationality: "SA" })).id;
});

test.afterAll(async () => {
  await api?.dispose();
  if (db) {
    await removeTenant();
    await db.end();
  }
});

async function pageAs(browser: Browser, lang: "ar" | "en", path: string): Promise<{ page: Page; close: () => Promise<void> }> {
  const ctx = await browser.newContext({ storageState: await api.storageState(), viewport: lang === "ar" ? PHONE : DESKTOP });
  await ctx.addInitScript((l) => localStorage.setItem("ksa_lang", l), lang);
  const page = await ctx.newPage();
  await page.goto(path, { waitUntil: "networkidle" });
  await expect(page.locator("html")).toHaveAttribute("dir", lang === "ar" ? "rtl" : "ltr");
  return { page, close: () => ctx.close() };
}

test.describe.serial("19B exit — English pages read words; the sidebar's labels are whole", () => {
  test("🔴 journal lines (English, 1280 px): status and source read as words, never their stored codes", async ({ browser }) => {
    const { page, close } = await pageAs(browser, "en", "/reports/journal-lines");
    const row = page.getByTestId("journal-lines-row").filter({ hasText: invoiceNumber }).first();
    await expect(row).toContainText("Posted");
    await expect(row).toContainText("Invoice");
    const cells = await row.locator("td").allInnerTexts();
    expect(cells.map((c) => c.trim()).filter((c) => c === "posted" || c === "invoice"), "stored codes in cells").toEqual([]);
    await close();
  });

  test("🔴 the movement half: the Arabic page still reads its Arabic words", async ({ browser }) => {
    const { page, close } = await pageAs(browser, "ar", "/reports/journal-lines");
    const row = page.getByTestId("journal-lines-row").filter({ hasText: invoiceNumber }).first();
    await expect(row).toContainText("مرحّل");
    await expect(row).toContainText("فاتورة");
    await close();
  });

  test("🔴 the journal lines' opening column reads yes/no in words, in both languages — never \"true\"/\"false\" (found by this walk's test: the page drew the boolean raw)", async ({ browser }) => {
    for (const [lang, no] of [["en", "no"], ["ar", "لا"]] as const) {
      const { page, close } = await pageAs(browser, lang, "/reports/journal-lines");
      const row = page.getByTestId("journal-lines-row").filter({ hasText: invoiceNumber }).first();
      await expect(row).toBeVisible();
      const cells = (await row.locator("td").allInnerTexts()).map((c) => c.trim());
      expect(cells.filter((c) => c === "true" || c === "false"), `${lang}: a boolean drawn raw`).toEqual([]);
      expect(cells, `${lang}: the opening column's "no"`).toContain(no);
      await close();
    }
  });

  test("🔴 an employee's and an invoice's status (English): words, not codes", async ({ browser }) => {
    const { page, close } = await pageAs(browser, "en", "/employees");
    await expect(page.getByTestId(`employee-status-${employeeId}`)).toHaveText("Active");
    await page.goto("/invoices", { waitUntil: "networkidle" });
    const row = page.locator("tr", { hasText: invoiceNumber }).first();
    await expect(row).toContainText("Sent");
    expect((await row.locator("td").allInnerTexts()).map((c) => c.trim()).filter((c) => c === "sent"), "the stored code").toEqual([]);
    await close();
  });

  test("🔴 the sweep: a supplier's bill status on the supplier page reads words in both languages (it printed the stored code in both)", async ({ browser }) => {
    for (const [lang, words] of [["en", "Draft"], ["ar", "مسودة"]] as const) {
      const { page, close } = await pageAs(browser, lang, `/vendors/${vendorId}`);
      const row = page.locator("tr", { hasText: billNumber }).first();
      await expect(row).toContainText(words);
      expect((await row.locator("td").allInnerTexts()).map((c) => c.trim()).filter((c) => c === "draft"), `${lang}: the stored code`).toEqual([]);
      await close();
    }
  });

  test("🔴 the sidebar (English, 1280 px): every label is shown whole — the long ones the walk saw cut included", async ({ browser }) => {
    // each page opens the sidebar group that holds the long labels the walk saw cut
    const { page, close } = await pageAs(browser, "en", "/cash-flow");
    for (const [path, long] of [["/cash-flow", "Cash Flow Statement (Direct)"], ["/coming-soon/cost-centers", "Cost Centres & Projects"], ["/coming-soon/recurring-journal-entries", "Recurring Journal Entries"]] as const) {
      await page.goto(path, { waitUntil: "networkidle" });
      // 🔴 the read below is one-shot, and networkidle is not a render wait in this suite (A28: a list read empty after
      // it, run 42891817721). The signed-in sidebar is drawn after /api/auth/me, and the page then opens the group that
      // holds the long label: wait for that label to be drawn before reading every label once.
      await expect(page.locator("aside a span").filter({ hasText: long }).first(), `${path}: the long label is drawn`).toBeVisible();
      const labels = await page.locator("aside a span").evaluateAll((spans) =>
        spans.filter((s) => (s.textContent ?? "").trim().length > 0 && s.clientWidth > 0).map((s) => ({ text: (s.textContent ?? "").trim(), cut: s.scrollWidth > s.clientWidth + 1 })));
      expect(labels.map((l) => l.text), `${path}: the long label is in the sidebar`).toContain(long);
      expect(labels.length, `${path}: sidebar labels found`).toBeGreaterThanOrEqual(15);
      expect(labels.filter((l) => l.cut).map((l) => l.text), `${path}: labels cut`).toEqual([]);
    }
    await close();
  });
});
