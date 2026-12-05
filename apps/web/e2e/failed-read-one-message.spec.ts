/**
 * 🔴 A FAILED READ IS SAID ONCE (19C item 3, owner 2026-12-04).
 *
 * The failed-read notice (#427) states every failed read at the top of the page: the kind and the server's sentence.
 * Pages that already printed their own "X could not be loaded" line then said it twice. Each line that added nothing
 * to the notice was removed; its failure BRANCH stays (`FailedReadSlot`), so the empty state cannot render in its
 * place. Lines that say more (a part of the page whose other parts loaded, a next step, a dialog) stayed and opted
 * out — those are proven by `failed-read-notice.spec.ts` through `refusalOwners.ts`.
 *
 * For every removed line a browser can reach by opening a page (the rest need an act first and are held by the source
 * sweep in `src/lib/failedReadOneMessage.test.ts`): refuse that page's read, then the notice shows; the server's
 * sentence appears ONCE on the page (it was printed twice); the old line is gone; and the failure branch holds the
 * slot. 🔴 Its OWN tenant (a migration batch for the workspace sections), created and removed here.
 */
import { test, expect, request as pwRequest, type APIRequestContext, type Browser } from "./fixtures";

type Db = { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }>; end: () => Promise<void> };

const STAMP = Date.now();
const SLUG = `e2e-from-${STAMP}`;
const ADMIN = `e2e-from-adm-${STAMP}@smoke.local`;
const PASSWORD = process.env.E2E_PASSWORD ?? "e2e-smoke-password-2026";
const SENT = { error: `E2E one message ${STAMP}: the server's own sentence.`, errorAr: `رسالة واحدة ${STAMP}: جملة الخادم نفسها.` };
const NONE = 987654321;

let db: Db;
let api: APIRequestContext;
let batchId = 0;

/** [what, page, the read refused, the line that is gone (null: it printed only the server's sentence)] */
const SITES = (b: number): [string, string, string, string | null][] => [
  ["migration: chart", `/migration/${b}?section=chart`, `**/api/migration/batches/${b}/chart`, "The chart could not be loaded."],
  ["migration: parties", `/migration/${b}?section=parties`, `**/api/migration/batches/${b}/parties`, "The parties could not be loaded."],
  ["migration: open items", `/migration/${b}?section=ar`, `**/api/migration/batches/${b}/open-items`, "The open items could not be loaded."],
  ["migration: advances", `/migration/${b}?section=advances`, `**/api/migration/batches/${b}/advances`, "The advances could not be loaded."],
  ["migration: assets", `/migration/${b}?section=assets`, `**/api/migration/batches/${b}/assets`, "The assets could not be loaded."],
  ["migration: banks", `/migration/${b}?section=banks`, `**/api/migration/batches/${b}/opening-position`, "The opening position could not be loaded."],
  ["migration: VAT balances", `/migration/${b}?section=vat`, `**/api/migration/batches/${b}/opening-position`, null],
  ["migration: trial balance", `/migration/${b}?section=trial-balance`, `**/api/migration/batches/${b}/opening-position`, "The opening position could not be loaded."],
  ["migration workspace", `/migration/${NONE}`, `**/api/migration/batches/${NONE}`, "This migration could not be loaded."],
  ["migrations list", "/migration", "**/api/migration/batches", "Migrations could not be loaded."],
  ["asset detail", `/assets/${NONE}`, `**/api/assets/${NONE}`, "The asset could not be loaded."],
  ["fixed-asset report", "/assets/report", "**/api/assets/report?**", "The report could not be loaded."],
  ["income-tax pool", "/assets/income-tax-pool", "**/api/assets/income-tax-pool", "The pool could not be loaded."],
  ["VAT capital assets", "/assets/vat-adjustments", "**/api/assets/vat-adjustments", "The adjustments could not be loaded."],
  ["customer statement", `/customers/${NONE}/statement`, `**/api/customers/${NONE}/statement**`, "The statement could not be loaded."],
  ["ZATCA onboarding", "/zatca", "**/api/zatca/onboarding", "Unable to load onboarding status."],
  ["AP ageing", "/ap-aging", "**/api/reports/ap-aging?**", "Could not load accounts payable."],
  ["approvals", "/approvals", "**/api/approvals/pending**", null],
  ["bank statements", "/bank-statements", "**/api/bank-statements**", "Could not load the statements."],
  ["bank transfers", "/bank-transfers", "**/api/bank-transfers**", "Could not load transfers."],
  ["cash position", "/cash-position", "**/api/cash-position**", "Could not load the cash position."],
  ["supplier positions", "/supplier-statements", "**/api/supplier-statements", "Could not load supplier positions."],
  ["unclassified entries", "/journal-entries/unclassified", "**/api/journal-entries/unclassified**", null],
  ["two-step status", "/security/two-step", "**/api/auth/mfa", "The status could not be loaded."],
  ["security settings", "/security/settings", "**/api/orgs/*/security-settings", "The settings could not be loaded."],
  ["treasury overview", "/treasury", "**/api/treasury/dashboard**", "The server refused this"],
  ["payments", "/payments", "**/api/payments?**", "Payments could not be loaded."],
  ["invoice detail", `/invoices/${NONE}`, `**/api/invoices/${NONE}`, "This invoice was not found."],
  ["budget detail", `/budgets/${NONE}`, `**/api/budgets/${NONE}**`, "This budget does not exist"],
  ["tax computation", `/tax/computations/${NONE}`, `**/api/tax/computations/${NONE}**`, "Computation not found."],
];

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
  const orgId = (await db.query(`INSERT INTO organizations (name, slug, verification_status) VALUES ('E2E One Message Org', $1, 'approved') RETURNING id`, [SLUG])).rows[0].id;
  await db.query(
    `INSERT INTO companies (organization_id, name, cr_number, vat_number, building_number, street, district, city, postal_code, fiscal_year_start, fiscal_calendar)
     VALUES ($1,'E2E One Message Co','1010707080','310101010100003','1234','King Fahd Road','Al Olaya','Riyadh','12211',1,'gregorian')`,
    [orgId],
  );
  const userId = (await db.query(`INSERT INTO users (email, name, password_hash, role, is_active) VALUES ($1,'E2E One Message admin',$2,'viewer',true) RETURNING id`, [ADMIN, await bcrypt.hash(PASSWORD, 4)])).rows[0].id;
  await db.query(`INSERT INTO organization_memberships (organization_id, user_id, role, status) VALUES ($1,$2,'admin','active')`, [orgId, userId]);
  await db.query(`DELETE FROM rate_limit_hits WHERE key LIKE 'auth%'`);
  api = await pwRequest.newContext({ baseURL: "http://localhost:5173" });
  expect((await api.post("/api/auth/login", { data: { email: ADMIN, password: PASSWORD } })).ok(), "admin login").toBeTruthy();
  expect((await api.post("/api/orgs/switch", { data: { organizationId: orgId } })).ok(), "switch org").toBeTruthy();
  const batch = await api.post("/api/migration/batches", { data: { sourceSystem: "E2E one message", cutoverDate: "2026-01-01" } });
  expect(batch.status(), await batch.text()).toBe(201);
  batchId = (await batch.json()).id;
});

test.afterAll(async () => {
  await api?.dispose();
  if (db) {
    await removeTenant();
    await db.end();
  }
});

async function opened(browser: Browser, path: string, glob: string) {
  const ctx = await browser.newContext({ storageState: await api.storageState(), viewport: { width: 1280, height: 900 } });
  await ctx.addInitScript(() => { try { localStorage.setItem("ksa_lang", "en"); } catch { /* default */ } });
  const page = await ctx.newPage();
  await page.route(glob, (route) => (route.request().method() === "GET"
    ? route.fulfill({ status: 403, contentType: "application/json", body: JSON.stringify(SENT) })
    : route.continue()));
  await page.goto(path, { waitUntil: "networkidle" });
  return { page, close: () => ctx.close() };
}

test.describe("a failed read is said once — by the notice", () => {
  test("the walk is not vacuous: every page-reachable removal is listed", () => {
    expect(SITES(0).length).toBe(30);
  });

  // one test per site; the path is built from the batch id beforeAll creates, so it is read inside the test
  SITES(0).forEach(([name], i) => {
    test(`🔴 ${name}: the notice shows, the server's sentence appears once, the old line is gone, the branch holds`, async ({ browser }) => {
      const [, path, glob, gone] = SITES(batchId)[i];
      const { page, close } = await opened(browser, path, glob);
      await expect(page.getByTestId("failed-read-notice")).toBeVisible({ timeout: 15_000 });
      const body = await page.locator("body").innerText();
      expect(body.split(SENT.error).length - 1, "the server's sentence, on the whole page").toBe(1);
      if (gone) expect(body, "the old line").not.toContain(gone);
      await expect(page.getByTestId("failed-read-slot").first(), "the failure branch holds the slot").toBeAttached();
      await close();
    });
  });
});
