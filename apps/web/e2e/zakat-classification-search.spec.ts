import { test, expect, request as pwRequest, type APIRequestContext, type Browser, type Page } from "./fixtures";

/**
 * 🔴 19C D-E (owner, 2026-12-06) — the Zakat classification page's search uses the shared search rule (D-A), typed
 * into the page's own search box, key by key (Arabic, 390 px).
 *
 *  - «احمد» finds the account named «وديعة أحمد 4417» (the hamza is folded on both sides), and not the other one;
 *  - Arabic-Indic digits «٤٤١٧» find the account whose name holds 4417, and «٥٥٢١» finds the OTHER one and not the
 *    first, so the absence above cannot pass on an empty table;
 *  - the row shows the ORIGINAL spelling («أحمد», 4417), and the box keeps what was typed: only the comparison is folded.
 *
 * 🔴 Its OWN tenant, created and removed here.
 */

type Db = { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }>; end: () => Promise<void> };

const PHONE = { width: 390, height: 844 };
const STAMP = Date.now();
const SLUG = `e2e-zcs-${STAMP}`;
const ADMIN = `e2e-zcs-adm-${STAMP}@smoke.local`;
const PASSWORD = process.env.E2E_PASSWORD ?? "e2e-smoke-password-2026";
const AHMAD = { name: "E2E D-E deposit 4417", nameAr: "وديعة أحمد 4417" };
const SALMA = { name: "E2E D-E receivable 5521", nameAr: "ذمة سلمى 5521" };

let db: Db;
let api: APIRequestContext;
const ids = { ahmad: 0, salma: 0 };

async function removeTenant() {
  await db.query("BEGIN");
  await db.query("SET LOCAL session_replication_role = replica");
  const orgs = `(SELECT id FROM organizations WHERE slug = '${SLUG}')`;
  const users = `(SELECT id FROM users WHERE email = '${ADMIN}')`;
  const tables = (await db.query(
    `SELECT DISTINCT c.table_name FROM information_schema.columns c JOIN information_schema.tables t ON t.table_name = c.table_name AND t.table_schema = c.table_schema
      WHERE c.table_schema = 'public' AND c.column_name = 'organization_id' AND t.table_type = 'BASE TABLE' AND c.table_name <> 'organizations'`,
  )).rows.map((r) => r.table_name as string);
  for (const t of tables) await db.query(`DELETE FROM "${t}" WHERE organization_id IN ${orgs}`);
  await db.query(`DELETE FROM security_audit_logs WHERE actor_user_id IN ${users} OR target_user_id IN ${users}`);
  await db.query(`DELETE FROM organization_memberships WHERE user_id IN ${users}`);
  await db.query(`DELETE FROM user_sessions WHERE (sess ->> 'userId')::int IN ${users}`);
  await db.query(`DELETE FROM organizations WHERE slug = $1`, [SLUG]);
  await db.query(`DELETE FROM users WHERE email = $1`, [ADMIN]);
  await db.query("COMMIT");
}

test.beforeAll(async () => {
  const { Client } = await import("pg");
  const client = new Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  db = client as unknown as Db;
  const bcrypt = (await import("bcryptjs")).default;
  const hash = await bcrypt.hash(PASSWORD, 4);
  const orgId = (await db.query(`INSERT INTO organizations (name, slug, verification_status) VALUES ('E2E Zakat Search Org', $1, 'approved') RETURNING id`, [SLUG])).rows[0].id;
  await db.query(`INSERT INTO companies (organization_id, name, cr_number, vat_number, building_number, street, district, city, postal_code, fiscal_year_start, fiscal_calendar) VALUES ($1,'E2E Zakat Search Co','1010707092','319292929292983','1234','King Fahd Road','Al Olaya','Riyadh','12345',1,'gregorian')`, [orgId]);
  const userId = (await db.query(`INSERT INTO users (email, name, password_hash, role, is_active) VALUES ($1,'E2E Zakat Search admin',$2,'viewer',true) RETURNING id`, [ADMIN, hash])).rows[0].id;
  await db.query(`INSERT INTO organization_memberships (organization_id, user_id, role, status) VALUES ($1,$2,'admin','active')`, [orgId, userId]);
  api = await pwRequest.newContext({ baseURL: "http://localhost:5173" });
  await db.query(`DELETE FROM rate_limit_hits WHERE key LIKE 'auth%'`);
  const login = await api.post("/api/auth/login", { data: { email: ADMIN, password: PASSWORD } });
  expect(login.ok(), `login: ${login.status()}`).toBeTruthy();
  expect((await api.post("/api/orgs/switch", { data: { organizationId: orgId } })).ok()).toBeTruthy();
  for (const [key, acct] of [["ahmad", AHMAD], ["salma", SALMA]] as const) {
    const r = await api.post("/api/categories", { data: { ...acct, type: "asset", vatApplicable: false, liquidityClass: "current" } });
    expect(r.status(), `create ${acct.name}: ${await r.text()}`).toBe(201);
    ids[key] = (await r.json()).id;
  }
});

test.afterAll(async () => {
  await api?.dispose();
  if (db) {
    await removeTenant();
    await db.end();
  }
});

async function arabicPhone(browser: Browser): Promise<{ page: Page; close: () => Promise<void> }> {
  const ctx = await browser.newContext({ storageState: await api.storageState(), viewport: PHONE });
  await ctx.addInitScript(() => { try { localStorage.setItem("ksa_lang", "ar"); } catch { /* the default language */ } });
  const page = await ctx.newPage();
  await page.goto("/zakat/classification", { waitUntil: "networkidle" });
  await expect(page.locator("html")).toHaveAttribute("dir", "rtl");
  return { page, close: () => ctx.close() };
}

test("🔴 D-E: «احمد» finds «أحمد», Arabic-Indic digits find their row, and the row keeps its original spelling (Arabic, 390 px)", async ({ browser }) => {
  const { page, close } = await arabicPhone(browser);
  const ahmad = page.getByTestId(`zakat-class-row-${ids.ahmad}`);
  const salma = page.getByTestId(`zakat-class-row-${ids.salma}`);
  const box = page.getByTestId("zakat-class-search");
  // both accounts are listed before any search (new asset accounts are not yet classified)
  await expect(ahmad).toBeVisible();
  await expect(salma).toBeVisible();

  // «احمد» (no hamza) — typed key by key, as a person types it
  await box.pressSequentially("احمد");
  await expect(box, "the box keeps what was typed").toHaveValue("احمد");
  await expect(ahmad, "«احمد» finds «أحمد»").toBeVisible();
  await expect(salma, "and only it").toHaveCount(0);
  // the row shows the stored spelling: the hamza and the Western digits, never the folded form
  await expect(ahmad.locator("td").first()).toContainText("وديعة أحمد 4417");
  await expect(ahmad.locator("td").first()).not.toContainText("وديعة احمد");

  // Arabic-Indic digits find the row whose name holds 4417
  await box.fill("");
  await box.pressSequentially("٤٤١٧");
  await expect(box).toHaveValue("٤٤١٧");
  await expect(ahmad, "«٤٤١٧» finds 4417").toBeVisible();
  await expect(salma).toHaveCount(0);
  await expect(ahmad.locator("td").first()).toContainText("4417");

  // movement: another term finds the OTHER row and not this one, so the absences above are not an empty table
  await box.fill("");
  await box.pressSequentially("٥٥٢١");
  await expect(salma, "«٥٥٢١» finds 5521").toBeVisible();
  await expect(ahmad).toHaveCount(0);
  await expect(salma.locator("td").first()).toContainText("ذمة سلمى 5521");
  await close();
});
