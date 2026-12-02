import { test, expect, request as pwRequest, type APIRequestContext, type Browser, type Page } from "./fixtures";
import { fitsAtPhoneWidth } from "./phoneFit";

/**
 * 🔴 19B 19.17 THROUGH THE PAGES — stored values in the reader's language (owner, 2026-11-29: "Show statuses, document
 * types and account names in the reader's language wherever a report, a delivered copy or an export shows them").
 *
 *  - A viewer (Arabic, 390 px): the sales documents screen shows the type and status in Arabic; the builder shows a
 *    journal line's account by its Arabic name, its status and source in Arabic, and names each account's group in
 *    Arabic; their
 *    delivered copy reads the same.
 *  - An accountant (English, desktop): the same screens show the values as stored.
 *
 * (The rules are held by apps/api/src/tests/s7-report-values-ar.test.ts.) 🔴 Its OWN tenant, created and removed here.
 * With S7_SHOTS_DIR set, screenshots are written there.
 */

type Db = { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }>; end: () => Promise<void> };

const PHONE = { width: 390, height: 844 };
const DESKTOP = { width: 1280, height: 900 };
const STAMP = Date.now();
const SLUG = `e2e-s7var-${STAMP}`;
const USERS = { admin: `e2e-s7var-adm-${STAMP}@smoke.local`, accountant: `e2e-s7var-acc-${STAMP}@smoke.local`, viewer: `e2e-s7var-view-${STAMP}@smoke.local` } as const;
type Role = keyof typeof USERS;
const PASSWORD = process.env.E2E_PASSWORD ?? "e2e-smoke-password-2026";
const TODAY = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Riyadh" }).format(new Date());
const REPORT = `Lines in Arabic ${STAMP}`;
const SHOTS = process.env.S7_SHOTS_DIR;

let db: Db;
let orgId = "";
let ar = { name: "", nameAr: "" };
const api = {} as Record<Role, APIRequestContext>;

async function removeTenant() {
  await db.query("BEGIN");
  await db.query("SET LOCAL session_replication_role = replica");
  const orgs = `(SELECT id FROM organizations WHERE slug = '${SLUG}')`;
  const emails = Object.values(USERS).map((e) => `'${e}'`).join(",");
  const users = `(SELECT id FROM users WHERE email IN (${emails}))`;
  const tables = (await db.query(
    `SELECT DISTINCT c.table_name FROM information_schema.columns c JOIN information_schema.tables t ON t.table_name = c.table_name AND t.table_schema = c.table_schema
      WHERE c.table_schema = 'public' AND c.column_name = 'organization_id' AND t.table_type = 'BASE TABLE' AND c.table_name <> 'organizations'`,
  )).rows.map((r) => r.table_name as string);
  for (const t of tables) await db.query(`DELETE FROM "${t}" WHERE organization_id IN ${orgs}`);
  await db.query(`DELETE FROM security_audit_logs WHERE actor_user_id IN ${users} OR target_user_id IN ${users}`);
  await db.query(`DELETE FROM organization_memberships WHERE user_id IN ${users}`);
  await db.query(`DELETE FROM user_sessions WHERE (sess ->> 'userId')::int IN ${users}`);
  await db.query(`DELETE FROM organizations WHERE slug = $1`, [SLUG]);
  await db.query(`DELETE FROM users WHERE email IN (${emails})`);
  await db.query("COMMIT");
}

const post = async (role: Role, path: string, data: unknown, status = 200) => {
  const r = await api[role].post(path, { data });
  expect(r.status(), `${path}: ${await r.text()}`).toBe(status);
  return r.json();
};

test.beforeAll(async () => {
  const { Client } = await import("pg");
  const client = new Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  db = client as unknown as Db;
  const bcrypt = (await import("bcryptjs")).default;
  const hash = await bcrypt.hash(PASSWORD, 4);
  orgId = (await db.query(`INSERT INTO organizations (name, slug, verification_status) VALUES ('E2E S7 Values Org', $1, 'approved') RETURNING id`, [SLUG])).rows[0].id;
  await db.query(`INSERT INTO companies (organization_id, name, cr_number, vat_number, building_number, street, district, city, postal_code, fiscal_year_start, fiscal_calendar) VALUES ($1,'E2E S7V Co','1010707092','319292929292981','1234','King Fahd Road','Al Olaya','Riyadh','12345',1,'gregorian')`, [orgId]);
  for (const role of Object.keys(USERS) as Role[]) {
    const id = (await db.query(`INSERT INTO users (email, name, password_hash, role, is_active) VALUES ($1,$2,$3,'viewer',true) RETURNING id`, [USERS[role], `E2E S7V ${role}`, hash])).rows[0].id;
    await db.query(`INSERT INTO organization_memberships (organization_id, user_id, role, status) VALUES ($1,$2,$3,'active')`, [orgId, id, role]);
    api[role] = await pwRequest.newContext({ baseURL: "http://localhost:5173" });
    await db.query(`DELETE FROM rate_limit_hits WHERE key LIKE 'auth%'`);
    const login = await api[role].post("/api/auth/login", { data: { email: USERS[role], password: PASSWORD } });
    expect(login.ok(), `login ${role}: ${login.status()}`).toBeTruthy();
    expect((await api[role].post("/api/orgs/switch", { data: { organizationId: orgId } })).ok()).toBeTruthy();
  }
  const customer = await post("admin", "/api/customers", { name: "S7V Customer" }, 201);
  const inv = await post("admin", "/api/invoices", { date: TODAY, dueDate: TODAY, customerId: customer.id, items: [{ description: "خدمة", quantity: 1, unitPrice: 100, vatRate: 15 }] }, 201);
  await post("admin", `/api/invoices/${inv.id}/submit`, {});
  await post("admin", `/api/invoices/${inv.id}/approve`, {});
  const a = (await db.query(`SELECT name, name_ar FROM categories WHERE organization_id = $1 AND system_code = 'AR' AND is_posting`, [orgId])).rows[0];
  ar = { name: a.name, nameAr: a.name_ar };
  const viewerId = (await db.query(`SELECT id FROM users WHERE email = $1`, [USERS.viewer])).rows[0].id;
  const def = await post("accountant", "/api/report-definitions", { name: REPORT, dataset: "journal_lines", columns: ["date", "accountName", "status", "sourceType", "debit"], period: { kind: "this_month" }, filters: {}, sort: "date", groupBy: "accountId" }, 201);
  await post("accountant", "/api/report-schedules", { definitionId: def.id, cadence: "daily", recipientUserIds: [viewerId] }, 201);
});

test.afterAll(async () => {
  for (const a of Object.values(api)) await a?.dispose();
  if (db) {
    await removeTenant();
    await db.end();
  }
});

async function pageAs(browser: Browser, role: Role, path: string, lang: "ar" | "en", viewport: { width: number; height: number }): Promise<{ page: Page; close: () => Promise<void> }> {
  const ctx = await browser.newContext({ storageState: await api[role].storageState(), viewport });
  const page = await ctx.newPage();
  await page.goto(path, { waitUntil: "networkidle" });
  await page.evaluate((l) => localStorage.setItem("ksa_lang", l), lang);
  await page.reload({ waitUntil: "networkidle" });
  await expect(page.locator("html")).toHaveAttribute("dir", lang === "ar" ? "rtl" : "ltr");
  return { page, close: () => ctx.close() };
}

/** Every cell of a table, row by row, as text. */
const rowsOf = (page: Page, testId: string) =>
  page.getByTestId(testId).evaluateAll((trs) => trs.map((tr) => [...tr.querySelectorAll("td")].map((td) => (td.textContent ?? "").replace(/\s+/g, " ").trim())));
const headersOf = (page: Page, table: string) =>
  page.getByTestId(table).locator("thead th").evaluateAll((ths) => ths.map((th) => th.getAttribute("data-testid")));

async function runBuilder(page: Page) {
  await page.getByTestId("builder-dataset").selectOption("journal_lines");
  for (const key of ["accountName", "status", "sourceType", "debit"]) await page.getByTestId(`builder-add-${key}`).click();
  await page.getByTestId("builder-group").selectOption("accountId");
  const [response] = await Promise.all([
    page.waitForResponse((r) => new URL(r.url()).pathname === "/api/reports/datasets/journal_lines/rows"),
    page.getByTestId("builder-run").click(),
  ]);
  expect(response.status()).toBe(200);
  await expect(page.getByTestId("builder-groups")).toBeVisible();
}

test.describe.serial("19B 19.17 — stored values in the reader's language", () => {
  test("🔴 viewer (Arabic, 390 px): document type and status, an account's name, a journal status and source, and an account's group — all in Arabic", async ({ browser }) => {
    const { page, close } = await pageAs(browser, "viewer", "/reports/sales-documents", "ar", PHONE);
    await page.getByTestId("sales-documents-generate").click().catch(() => undefined);
    await expect(page.getByTestId("sales-documents-row").first()).toBeVisible();
    const sales = (await rowsOf(page, "sales-documents-row")).flat();
    expect(sales).toContain("فاتورة");
    expect(sales).toContain("صادرة");
    expect(sales).not.toContain("invoice");
    expect(sales).not.toContain("sent");
    await fitsAtPhoneWidth(page, "the sales documents screen");
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/sales-documents_viewer_ar_390.png`, fullPage: true });

    await page.goto("/reports/builder", { waitUntil: "networkidle" });
    await runBuilder(page);
    const lines = await rowsOf(page, "builder-row");
    expect(lines.some((r) => r.includes(ar.nameAr) && r.includes("مرحّل") && r.includes("فاتورة")), JSON.stringify(lines)).toBe(true);
    expect(lines.flat()).not.toContain(ar.name);
    expect(lines.flat()).not.toContain("posted");
    // the Arabic name is not a column of its own
    expect(await headersOf(page, "builder-table")).not.toContain("builder-col-accountNameAr");
    const groups = await page.getByTestId("builder-groups-group").evaluateAll((trs) => trs.map((tr) => (tr.querySelector("td")?.textContent ?? "").trim()));
    expect(groups.some((g) => g.includes(ar.nameAr)), JSON.stringify(groups)).toBe(true);
    expect(groups.some((g) => g.includes(ar.name)), JSON.stringify(groups)).toBe(false);
    await fitsAtPhoneWidth(page, "the builder in Arabic");
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/builder-values_viewer_ar_390.png`, fullPage: true });
    await close();
  });

  test("🔴 viewer (Arabic, 390 px): the delivered copy reads in Arabic as the run does", async ({ browser }) => {
    let id = 0;
    await expect.poll(async () => {
      const items = (await (await api.viewer.get("/api/report-deliveries")).json()).items as { id: number; reportName: string }[];
      id = items.find((d) => d.reportName === REPORT)?.id ?? 0;
      return id;
    }, { timeout: 60_000, message: `no copy of "${REPORT}" was delivered` }).toBeGreaterThan(0);
    const { page, close } = await pageAs(browser, "viewer", "/reports/deliveries", "ar", PHONE);
    await page.getByTestId(`delivery-open-${id}`).click();
    await expect(page.getByTestId("delivery-row").first()).toBeVisible();
    const lines = await rowsOf(page, "delivery-row");
    expect(lines.some((r) => r.includes(ar.nameAr) && r.includes("مرحّل") && r.includes("فاتورة")), JSON.stringify(lines)).toBe(true);
    expect(lines.flat()).not.toContain(ar.name);
    expect(await headersOf(page, "delivery-table")).not.toContain("delivery-col-accountNameAr");
    const groups = await page.getByTestId("delivery-groups-group").evaluateAll((trs) => trs.map((tr) => (tr.querySelector("td")?.textContent ?? "").trim()));
    expect(groups.some((g) => g.includes(ar.nameAr)), JSON.stringify(groups)).toBe(true);
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/delivery-values_viewer_ar_390.png`, fullPage: true });
    await close();
  });

  test("accountant (English, desktop): the same screens show the values in English words, never their codes (19B exit, walk defect 16)", async ({ browser }) => {
    const { page, close } = await pageAs(browser, "accountant", "/reports/builder", "en", DESKTOP);
    await runBuilder(page);
    const lines = await rowsOf(page, "builder-row");
    expect(lines.some((r) => r.includes(ar.name) && r.includes("Posted") && r.includes("Invoice")), JSON.stringify(lines)).toBe(true);
    expect(lines.flat().filter((c) => c === "posted" || c === "invoice"), "stored codes").toEqual([]);
    expect(lines.flat()).not.toContain(ar.nameAr);
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/builder-values_accountant_en_1280.png`, fullPage: true });
    await close();
  });
});
