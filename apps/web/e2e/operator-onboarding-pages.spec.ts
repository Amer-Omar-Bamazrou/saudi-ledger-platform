/**
 * 🔴 THE OPERATOR'S ZATCA ONBOARDING LIST SAYS HOW MANY THERE ARE, AND PAGES
 * (19C, owner 2026-12-04, items 2c and 2d).
 *
 * The endpoint returns the whole count (`page.total`) and accepts `offset`, but
 * the panel read the first page only — the server's default 50 — and said
 * nothing: the 51st company was simply absent, and a list that stops unsaid
 * reads as the whole set (B-6). Now it says "Showing 1–50 of N" and pages.
 * The company with no certificate yet reads "Not onboarded yet" in both
 * languages instead of the stored `not_onboarded`.
 *
 * 🔴 Its OWN tenant (55 companies, so the platform total is past one page
 * whatever else the database holds) and its OWN operator, created and removed
 * here. The expected numbers are read from the database at test time — the
 * same rows the service counts (every company, ordered by its uuid id).
 */
import { test, expect, request as pwRequest, type APIRequestContext, type Browser, type Page } from "./fixtures";

type Db = { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }>; end: () => Promise<void> };

const STAMP = Date.now();
const SLUG = `e2e-opzp-${STAMP}`;
const OPERATOR = `e2e-opzp-op-${STAMP}@smoke.local`;
const PASSWORD = process.env.E2E_PASSWORD ?? "e2e-smoke-password-2026";
const SEEDED = 55;
const PAGE = 50;

let db: Db;
let api: APIRequestContext;
let mine: string[] = [];

async function removeTenant() {
  await db.query("BEGIN");
  await db.query("SET LOCAL session_replication_role = replica");
  const orgs = `(SELECT id FROM organizations WHERE slug = '${SLUG}')`;
  const users = `(SELECT id FROM users WHERE email = '${OPERATOR}')`;
  const tables = (await db.query(
    `SELECT DISTINCT c.table_name FROM information_schema.columns c JOIN information_schema.tables t ON t.table_name = c.table_name AND t.table_schema = c.table_schema
      WHERE c.table_schema = 'public' AND c.column_name = 'organization_id' AND t.table_type = 'BASE TABLE' AND c.table_name <> 'organizations'`,
  )).rows.map((r) => r.table_name as string);
  for (const t of tables) await db.query(`DELETE FROM "${t}" WHERE organization_id IN ${orgs}`);
  await db.query(`DELETE FROM platform_operators WHERE user_id IN ${users}`);
  await db.query(`DELETE FROM security_audit_logs WHERE actor_user_id IN ${users} OR target_user_id IN ${users}`);
  await db.query(`DELETE FROM user_sessions WHERE (sess ->> 'userId')::int IN ${users}`);
  await db.query(`DELETE FROM organizations WHERE slug = $1`, [SLUG]);
  await db.query(`DELETE FROM users WHERE email = $1`, [OPERATOR]);
  await db.query("COMMIT");
}

test.beforeAll(async () => {
  const { Client } = await import("pg");
  const client = new Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  db = client as unknown as Db;
  const bcrypt = (await import("bcryptjs")).default;
  const orgId = (await db.query(`INSERT INTO organizations (name, slug, verification_status) VALUES ('E2E Operator Pages Org', $1, 'approved') RETURNING id`, [SLUG])).rows[0].id;
  mine = (await db.query(
    `INSERT INTO companies (organization_id, name) SELECT $1, 'E2E OPZP Co ' || lpad(g::text, 2, '0') FROM generate_series(1, ${SEEDED}) g RETURNING id`,
    [orgId],
  )).rows.map((r) => String(r.id));
  const userId = (await db.query(`INSERT INTO users (email, name, password_hash, role, is_active) VALUES ($1,'E2E OPZP operator',$2,'viewer',true) RETURNING id`, [OPERATOR, await bcrypt.hash(PASSWORD, 4)])).rows[0].id;
  await db.query(`INSERT INTO platform_operators (user_id) VALUES ($1)`, [userId]);
  await db.query(`DELETE FROM rate_limit_hits WHERE key LIKE 'auth%'`);
  api = await pwRequest.newContext({ baseURL: "http://localhost:5173" });
  expect((await api.post("/api/auth/login", { data: { email: OPERATOR, password: PASSWORD } })).ok(), "operator login").toBeTruthy();
});

test.afterAll(async () => {
  await api?.dispose();
  if (db) {
    await removeTenant();
    await db.end();
  }
});

async function operatorPage(browser: Browser, lang: "en" | "ar"): Promise<{ page: Page; close: () => Promise<void> }> {
  const ctx = await browser.newContext({ storageState: await api.storageState() });
  await ctx.addInitScript((l) => { try { localStorage.setItem("ksa_lang", l); } catch { /* default */ } }, lang);
  const page = await ctx.newPage();
  await page.goto("/operator", { waitUntil: "networkidle" });
  await expect(page.locator("html")).toHaveAttribute("dir", lang === "ar" ? "rtl" : "ltr");
  return { page, close: () => ctx.close() };
}

/** The company at a position in the service's own order (`ORDER BY id`, a uuid). */
const companyAt = async (offset: number) => String((await db.query(`SELECT id FROM companies ORDER BY id OFFSET $1 LIMIT 1`, [offset])).rows[0].id);

test.describe.serial("operator ZATCA onboarding — the count and the pages", () => {
  test("🔴 the list says 'Showing 1–50 of N', and Next asks for offset=50 and shows the 51st company", async ({ browser }) => {
    const { page, close } = await operatorPage(browser, "en");
    const total = Number((await db.query(`SELECT count(*)::int AS n FROM companies`)).rows[0].n);
    expect(total, "the platform holds more than one page").toBeGreaterThan(PAGE);
    const pages = page.getByTestId("operator-zatca-onboarding-pages");
    await expect(pages).toContainText(`Showing 1–${PAGE} of ${total}`);
    const [first, fiftyFirst] = [await companyAt(0), await companyAt(PAGE)];
    await expect(page.getByTestId(`operator-zatca-company-${first}`)).toBeVisible();
    await expect(page.getByTestId(`operator-zatca-company-${fiftyFirst}`), "the 51st is not on page one").toHaveCount(0);

    const asked = page.waitForRequest((r) => {
      const u = new URL(r.url());
      return u.pathname === "/api/operator/zatca/onboarding" && u.searchParams.get("offset") === String(PAGE);
    });
    await pages.getByRole("button", { name: "Next" }).click();
    expect(new URL((await asked).url()).searchParams.get("limit"), "the page size it asks for").toBe(String(PAGE));
    await expect(pages).toContainText(`Showing ${PAGE + 1}–${Math.min(2 * PAGE, total)} of ${total}`);
    await expect(page.getByTestId(`operator-zatca-company-${fiftyFirst}`), "the 51st company is reachable").toBeVisible();
    await expect(page.getByTestId(`operator-zatca-company-${first}`)).toHaveCount(0);

    await pages.getByRole("button", { name: "Previous" }).click();
    await expect(pages).toContainText(`Showing 1–${PAGE} of ${total}`);
    await close();
  });

  test("🔴 a company with no certificate yet reads 'Not onboarded yet' / «لم يتم التسجيل بعد», not the stored value", async ({ browser }) => {
    // one of this spec's companies (no credential); the page it sits on is read from the service's own order
    const last = mine[mine.length - 1];
    const before = Number((await db.query(`SELECT count(*)::int AS n FROM companies WHERE id < $1`, [last])).rows[0].n);
    for (const [lang, words] of [["en", "Not onboarded yet"], ["ar", "لم يتم التسجيل بعد"]] as const) {
      const { page, close } = await operatorPage(browser, lang);
      const pages = page.getByTestId("operator-zatca-onboarding-pages");
      const next = pages.getByRole("button", { name: lang === "ar" ? "التالي" : "Next" });
      for (let p = 0; p < Math.floor(before / PAGE); p++) {
        const shown = page.waitForResponse((r) => new URL(r.url()).pathname === "/api/operator/zatca/onboarding" && new URL(r.url()).searchParams.get("offset") === String((p + 1) * PAGE));
        await next.click();
        await shown;
      }
      const status = page.getByTestId(`operator-zatca-status-${last}`);
      await expect(status).toHaveText(words);
      await expect(page.getByText("not_onboarded", { exact: true }), "the stored value is not shown").toHaveCount(0);
      await close();
    }
  });
});
