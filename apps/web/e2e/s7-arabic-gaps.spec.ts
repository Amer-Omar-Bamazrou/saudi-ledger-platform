import { test, expect, request as pwRequest, type APIRequestContext, type Browser, type Page } from "./fixtures";
import { fitsAtPhoneWidth } from "./phoneFit";

/**
 * 🔴 19B 19.17 THROUGH THE PAGES — the last English on the 19A and 19B screens (owner, 2026-11-29: "fix the weekly run
 * key, 'Other browser', and refusals with no Arabic written").
 *
 *  - An accountant (Arabic, 390 px) schedules a report weekly; once the served API's job has run it, the saved reports
 *    page names the run's period in words — not `W2026-…`.
 *  - The same member, signed in from a client the server does not recognise, sees that session's device in Arabic.
 *  - In English on desktop, the same lines read in English.
 *
 * (The refusals are held by apps/api/src/tests/s7-report-refusals-ar.test.ts and src/lib/readerWords.test.ts.) 🔴 Its OWN
 * tenant, created and removed here. With S7_SHOTS_DIR set, screenshots are written there.
 */

type Db = { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }>; end: () => Promise<void> };

const PHONE = { width: 390, height: 844 };
const DESKTOP = { width: 1280, height: 900 };
const STAMP = Date.now();
const SLUG = `e2e-s7gap-${STAMP}`;
const EMAIL = `e2e-s7gap-acc-${STAMP}@smoke.local`;
const PASSWORD = process.env.E2E_PASSWORD ?? "e2e-smoke-password-2026";
const REPORT = `Weekly lines ${STAMP}`;
// a client the server's coarse description does not know: "Other browser · Other system"
const UNKNOWN_CLIENT = "S7GapsTestAgent/1.0";
const SHOTS = process.env.S7_SHOTS_DIR;

let db: Db;
let api: APIRequestContext;
let scheduleId = 0;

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
  const orgId = (await db.query(`INSERT INTO organizations (name, slug, verification_status) VALUES ('E2E S7 Gaps Org', $1, 'approved') RETURNING id`, [SLUG])).rows[0].id;
  await db.query(`INSERT INTO companies (organization_id, name, cr_number, vat_number, building_number, street, district, city, postal_code, fiscal_year_start, fiscal_calendar) VALUES ($1,'E2E S7G Co','1010707093','319292929292999','1234','King Fahd Road','Al Olaya','Riyadh','12345',1,'gregorian')`, [orgId]);
  const id = (await db.query(`INSERT INTO users (email, name, password_hash, role, is_active) VALUES ($1,'E2E S7G accountant',$2,'viewer',true) RETURNING id`, [EMAIL, hash])).rows[0].id;
  await db.query(`INSERT INTO organization_memberships (organization_id, user_id, role, status) VALUES ($1,$2,'accountant','active')`, [orgId, id]);
  api = await pwRequest.newContext({ baseURL: "http://localhost:5173", userAgent: UNKNOWN_CLIENT });
  await db.query(`DELETE FROM rate_limit_hits WHERE key LIKE 'auth%'`);
  const login = await api.post("/api/auth/login", { data: { email: EMAIL, password: PASSWORD } });
  expect(login.ok(), `login: ${login.status()}`).toBeTruthy();
  expect((await api.post("/api/orgs/switch", { data: { organizationId: orgId } })).ok()).toBeTruthy();
  const def = await (await api.post("/api/report-definitions", { data: { name: REPORT, dataset: "journal_lines", columns: ["date", "debit"], period: { kind: "this_month" }, filters: {}, sort: null } })).json();
  const s = await api.post("/api/report-schedules", { data: { definitionId: def.id, cadence: "weekly" } });
  expect(s.status(), await s.text()).toBe(201);
  scheduleId = (await s.json()).id;
});

test.afterAll(async () => {
  await api?.dispose();
  if (db) {
    await removeTenant();
    await db.end();
  }
});

async function pageAs(browser: Browser, path: string, lang: "ar" | "en", viewport: { width: number; height: number }): Promise<{ page: Page; close: () => Promise<void> }> {
  const ctx = await browser.newContext({ storageState: await api.storageState(), viewport });
  const page = await ctx.newPage();
  await page.goto(path, { waitUntil: "networkidle" });
  await page.evaluate((l) => localStorage.setItem("ksa_lang", l), lang);
  await page.reload({ waitUntil: "networkidle" });
  await expect(page.locator("html")).toHaveAttribute("dir", lang === "ar" ? "rtl" : "ltr");
  return { page, close: () => ctx.close() };
}

/** The schedule's last run, once the served API's job has run it. */
async function ranOnce(): Promise<string> {
  let key = "";
  await expect.poll(async () => {
    const items = (await (await api.get("/api/report-schedules")).json()).items as { id: number; lastRun: { periodKey: string } | null }[];
    key = items.find((x) => x.id === scheduleId)?.lastRun?.periodKey ?? "";
    return key;
  }, { timeout: 60_000, message: "the weekly schedule was never run" }).toMatch(/^W\d{4}-\d{2}-\d{2}$/);
  return key;
}

test.describe.serial("19B 19.17 — the weekly run key and an unknown device, in the reader's language", () => {
  test("🔴 accountant (Arabic, 390 px): the run's week in words; the unknown device in Arabic", async ({ browser }) => {
    const key = await ranOnce();
    const sunday = key.slice(1);
    const { page, close } = await pageAs(browser, "/reports/saved", "ar", PHONE);
    const last = page.getByTestId(`schedule-last-${scheduleId}`);
    // owner, 2026-12-03 (review table B3): the Arabic names the week's first day
    await expect(last).toContainText(`الأسبوع الذي يبدأ في ${sunday}`);
    await expect(last).not.toContainText(`الأسبوع من ${sunday}`);
    await expect(last).not.toContainText(key);
    await fitsAtPhoneWidth(page, "the saved reports page");
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/saved-reports-weekly_accountant_ar_390.png`, fullPage: true });

    await page.goto("/security/sessions", { waitUntil: "networkidle" });
    const own = page.locator('[data-testid^="my-session-"]').filter({ hasText: "متصفح آخر" });
    // owner, 2026-12-03 (review table B1–B2): the system is the operating system
    await expect(own.first()).toContainText("متصفح آخر · نظام تشغيل آخر");
    await expect(page.getByTestId("my-session-current").first()).toBeVisible();
    expect(await page.locator("body").innerText()).not.toContain("Other browser");
    await fitsAtPhoneWidth(page, "the sessions page");
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/security-sessions_accountant_ar_390.png`, fullPage: true });
    await close();
  });

  test("accountant (English, desktop): the same lines in English", async ({ browser }) => {
    const key = await ranOnce();
    const { page, close } = await pageAs(browser, "/reports/saved", "en", DESKTOP);
    await expect(page.getByTestId(`schedule-last-${scheduleId}`)).toContainText(`the week from ${key.slice(1)}`);
    await page.goto("/security/sessions", { waitUntil: "networkidle" });
    await expect(page.locator('[data-testid^="my-session-"]').filter({ hasText: "Other browser" }).first()).toContainText("Other browser · Other system");
    await close();
  });
});
