import { test, expect, request as pwRequest, type APIRequestContext, type Browser, type Page } from "./fixtures";
import { fitsAtPhoneWidth } from "./phoneFit";

/**
 * 🔴 19B report datasets, GAP C, THROUGH THE PAGES — cash movements in the report builder.
 *
 *  - The "counts in income, expense and VAT figures" filter is chosen (any / yes / no), sent as
 *    counts_in_aggregates=true|false and honoured: of an accepted operating line, a line not yet reviewed and a
 *    transfer, "yes" leaves the accepted line only.
 *  - Grouped, the grand total is named for what it is: "Bank movement, including lines not yet reviewed" — in Arabic
 *    «حركة البنك، بما فيها البنود غير المراجعة», fitting a 390 px phone.
 *
 * (The rules are held by apps/api/src/tests/s5-report-datasets-cash-counts.test.ts.) 🔴 Its OWN tenant, created and
 * removed here.
 */

type Db = { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }>; end: () => Promise<void> };

const PHONE = { width: 390, height: 844 };
const DESKTOP = { width: 1280, height: 900 };
const STAMP = Date.now();
const SLUG = `e2e-s5cc-${STAMP}`;
const ADMIN = `e2e-s5cc-adm-${STAMP}@smoke.local`;
const PASSWORD = process.env.E2E_PASSWORD ?? "e2e-smoke-password-2026";
// the business day (Asia/Riyadh): the builder's "this calendar month" starts from it
const TODAY = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Riyadh" }).format(new Date());

let db: Db;
let api: APIRequestContext;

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
  const orgId = (await db.query(`INSERT INTO organizations (name, slug, verification_status) VALUES ('E2E S5 Cash Counts Org', $1, 'approved') RETURNING id`, [SLUG])).rows[0].id;
  await db.query(`INSERT INTO companies (organization_id, name, cr_number, vat_number, building_number, street, district, city, postal_code, fiscal_year_start, fiscal_calendar) VALUES ($1,'E2E S5cc Co','1010707092','319292929292983','1234','King Fahd Road','Al Olaya','Riyadh','12345',1,'gregorian')`, [orgId]);
  const id = (await db.query(`INSERT INTO users (email, name, password_hash, role, is_active) VALUES ($1,'E2E S5cc admin',$2,'viewer',true) RETURNING id`, [ADMIN, await bcrypt.hash(PASSWORD, 4)])).rows[0].id;
  await db.query(`INSERT INTO organization_memberships (organization_id, user_id, role, status) VALUES ($1,$2,'admin','active')`, [orgId, id]);
  api = await pwRequest.newContext({ baseURL: "http://localhost:5173" });
  await db.query(`DELETE FROM rate_limit_hits WHERE key LIKE 'auth%'`);
  expect((await api.post("/api/auth/login", { data: { email: ADMIN, password: PASSWORD } })).ok()).toBeTruthy();
  expect((await api.post("/api/orgs/switch", { data: { organizationId: orgId } })).ok()).toBeTruthy();
  const post = async (path: string, data: unknown, status: number) => {
    const r = await api.post(path, { data });
    expect(r.status(), `${path}: ${await r.text()}`).toBe(status);
    return r.json();
  };
  const bankId = (await post("/api/bank-accounts", { name: "E2E S5cc Ops", bankName: "SNB", currency: "SAR" }, 201)).id;
  const rent = (await db.query(`SELECT id FROM categories WHERE organization_id = $1 AND system_code = 'RENT_UTILITIES' AND is_posting`, [orgId])).rows[0].id;
  // an accepted operating line, through the product's own path
  await post("/api/transactions", { date: TODAY, description: "E2E RENT", amount: 115, vatAmount: 15, currency: "SAR", type: "debit", categoryId: rent, bankAccountId: bankId }, 201);
  // a line not yet reviewed, and a transfer (as an import leaves them)
  for (const [desc, amount, type, kind, review] of [["E2E UNREVIEWED RECEIPT", "230.00", "credit", "operating", "pending_review"], ["E2E ATM WITHDRAWAL", "1000.00", "debit", "transfer", "accepted"]]) {
    await db.query(
      `INSERT INTO transactions (organization_id, company_id, date, description, amount, type, kind, review_status, bank_account_id)
       SELECT $1, c.id, $2, $3, $4, $5, $6, $7, $8 FROM companies c WHERE c.organization_id = $1`,
      [orgId, TODAY, desc, amount, type, kind, review, bankId],
    );
  }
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

/** Run, and the query the builder actually sent. */
async function runWith(page: Page) {
  const [response] = await Promise.all([
    page.waitForResponse((r) => new URL(r.url()).pathname === "/api/reports/datasets/cash_movements/rows"),
    page.getByTestId("builder-run").click(),
  ]);
  expect(response.status()).toBe(200);
  return new URL(response.url()).searchParams;
}

test.describe("19B GAP C — cash movements in the builder: the counts filter, and the grand total named for what it is", () => {
  test("🔴 English, desktop: 'yes' is sent and leaves the accepted line; 'any' leaves all three; the grand total line says what it is", async ({ browser }) => {
    const { page, close } = await pageAs(browser, "/reports/builder", "en", DESKTOP);
    await page.getByTestId("builder-dataset").selectOption("cash_movements");
    const filter = page.getByTestId("builder-filter-counts_in_aggregates");
    await expect(page.locator("label[for=builder-filter-counts_in_aggregates]")).toHaveText("Counts in income, expense and VAT figures");
    expect(await filter.locator("option").allTextContents()).toEqual(["Any", "Yes", "No"]);
    await filter.selectOption("true");
    expect((await runWith(page)).get("counts_in_aggregates")).toBe("true");
    await expect(page.getByTestId("builder-row")).toHaveCount(1);
    await expect(page.getByTestId("builder-row")).toContainText("E2E RENT");
    // any: nothing sent; every bank line, reviewed or not, transfers included
    await filter.selectOption("");
    await page.getByTestId("builder-group").selectOption("type");
    const sent = await runWith(page);
    expect([sent.has("counts_in_aggregates"), sent.get("group")]).toEqual([false, "type"]);
    await expect(page.getByTestId("builder-row")).toHaveCount(3);
    await expect(page.getByTestId("builder-groups-grand").locator("td").first()).toHaveText("Bank movement, including lines not yet reviewed");
    await expect(page.getByTestId("builder-groups-grand").locator("td").nth(1)).toHaveText("3");
    await close();
  });

  test("🔴 Arabic, 390 px: the filter's words and the grand total's label in Arabic, fitting the phone", async ({ browser }) => {
    const { page, close } = await pageAs(browser, "/reports/builder", "ar", PHONE);
    await page.getByTestId("builder-dataset").selectOption("cash_movements");
    await expect(page.locator("label[for=builder-filter-counts_in_aggregates]")).toHaveText("يدخل في أرقام الإيراد والمصروف والضريبة");
    expect(await page.getByTestId("builder-filter-counts_in_aggregates").locator("option").allTextContents()).toEqual(["الكل", "نعم", "لا"]);
    await page.getByTestId("builder-group").selectOption("countsInAggregates");
    await runWith(page);
    // grouped by the marker itself: its groups read in words, and the grand total says what it is
    // 🔴 runWith waits for the RESPONSE; the table is drawn after it, and evaluateAll does not wait (the read that
    // turned main red in s7-report-grouping.spec.ts, run 47583717737). Wait for the rendered rows. A fresh page: no
    // grouped table was drawn before this run, so the wait cannot be met by an earlier one.
    await expect
      .poll(() => page.getByTestId("builder-groups").locator("tbody tr").evaluateAll((trs) => trs.map((tr) => (tr.querySelector("td")?.textContent ?? "").trim())), { message: "the grouped table as drawn" })
      .toEqual(["لا", "نعم", "حركة البنك، بما فيها البنود غير المراجعة"]);
    await fitsAtPhoneWidth(page, "cash movements grouped by whether a line counts");
    await close();
  });
});
