import { test, expect, request as pwRequest, type APIRequestContext, type Browser, type Page } from "./fixtures";
import { fitsAtPhoneWidth } from "./phoneFit";

/**
 * 🔴 19B THROUGH THE PAGE — the VAT return page carries the box 10 note (owner, 2026-11-29: "The VAT return page: show
 * the box 10 note there too, until the VAT batch fixes it"). The words are the server's, the same as the VAT lines
 * report data's (apps/api/src/tests/s7-vat-lines-box10-note.test.ts holds that). An accountant in Arabic at 390 px and
 * in English on desktop. 🔴 Its OWN tenant, created and removed here. With S7_SHOTS_DIR set, screenshots are written.
 */

type Db = { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }>; end: () => Promise<void> };
const PHONE = { width: 390, height: 844 };
const DESKTOP = { width: 1280, height: 900 };
const STAMP = Date.now();
const SLUG = `e2e-s7vrn-${STAMP}`;
const EMAIL = `e2e-s7vrn-acc-${STAMP}@smoke.local`;
const PASSWORD = process.env.E2E_PASSWORD ?? "e2e-smoke-password-2026";
const SHOTS = process.env.S7_SHOTS_DIR;

let db: Db;
let api: APIRequestContext;

test.beforeAll(async () => {
  const { Client } = await import("pg");
  const client = new Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  db = client as unknown as Db;
  const hash = await (await import("bcryptjs")).default.hash(PASSWORD, 4);
  const orgId = (await db.query(`INSERT INTO organizations (name, slug, verification_status) VALUES ('E2E S7 VAT Note Org', $1, 'approved') RETURNING id`, [SLUG])).rows[0].id;
  await db.query(`INSERT INTO companies (organization_id, name, cr_number, vat_number, building_number, street, district, city, postal_code, fiscal_year_start, fiscal_calendar) VALUES ($1,'E2E S7VRN Co','1010707135','319292929292973','1234','King Fahd Road','Al Olaya','Riyadh','12345',1,'gregorian')`, [orgId]);
  const id = (await db.query(`INSERT INTO users (email, name, password_hash, role, is_active) VALUES ($1,'E2E S7VRN accountant',$2,'viewer',true) RETURNING id`, [EMAIL, hash])).rows[0].id;
  await db.query(`INSERT INTO organization_memberships (organization_id, user_id, role, status) VALUES ($1,$2,'accountant','active')`, [orgId, id]);
  api = await pwRequest.newContext({ baseURL: "http://localhost:5173" });
  await db.query(`DELETE FROM rate_limit_hits WHERE key LIKE 'auth%'`);
  expect((await api.post("/api/auth/login", { data: { email: EMAIL, password: PASSWORD } })).ok()).toBeTruthy();
  expect((await api.post("/api/orgs/switch", { data: { organizationId: orgId } })).ok()).toBeTruthy();
});

test.afterAll(async () => {
  await api?.dispose();
  if (!db) return;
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
  await db.end();
});

async function pageAs(browser: Browser, lang: "ar" | "en", viewport: { width: number; height: number }): Promise<{ page: Page; close: () => Promise<void> }> {
  const ctx = await browser.newContext({ storageState: await api.storageState(), viewport });
  const page = await ctx.newPage();
  await page.goto("/vat", { waitUntil: "networkidle" });
  await page.evaluate((l) => localStorage.setItem("ksa_lang", l), lang);
  await page.reload({ waitUntil: "networkidle" });
  await expect(page.locator("html")).toHaveAttribute("dir", lang === "ar" ? "rtl" : "ltr");
  return { page, close: () => ctx.close() };
}

test.describe.serial("19B — the VAT return page carries the box 10 note", () => {
  test("🔴 accountant (Arabic, 390 px): the note in Arabic, beside the return's boxes", async ({ browser }) => {
    const { page, close } = await pageAs(browser, "ar", PHONE);
    const note = page.getByTestId("vat-return-caveat");
    await expect(note).toBeVisible();
    await expect(note).toContainText("الخانة 10");
    await expect(note).toContainText("الخانة 11");
    await expect(note).not.toContainText("box 10");
    await fitsAtPhoneWidth(page, "the VAT return page");
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/vat-return-note_accountant_ar_390.png`, fullPage: true });
    await close();
  });

  test("🔴 accountant (English, desktop): the note in English", async ({ browser }) => {
    const { page, close } = await pageAs(browser, "en", DESKTOP);
    await expect(page.getByTestId("vat-return-caveat")).toContainText("box 10");
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/vat-return-note_accountant_en_1280.png`, fullPage: true });
    await close();
  });
});
