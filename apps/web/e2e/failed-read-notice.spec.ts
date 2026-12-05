import { test, expect, request as pwRequest, type APIRequestContext, type Browser, type Page } from "./fixtures";
import { E2E } from "./global-setup";
import { REFUSAL_OWNERS, type RefusalOwner } from "./refusalOwners";

/**
 * 🔴 THE FAILED-READ NOTICE, THROUGH THE PAGES (FAILED-READ-NOTICE-PLAN.md; titles: review table group G, G1 as
 * corrected, 2026-12-03). A read that fails used to draw what the page draws for no data. Now one banner at the top of
 * the page says so — titled by status, the server's own sentence beneath — unless the page names the element that
 * shows its own refusal.
 *
 *  2. every registered opt-out shows the server's sentence, and the banner stays away;
 *  3. the movement half: a page with no opt-out, refused the same way, shows the banner with the sentence; answered,
 *     neither shows;
 *  4. addition a: another organisation's record and a record that does not exist read byte-identically — the fixed
 *     "not found" title and nothing from the response; the reader's own record, no banner;
 *  addition b: a refresh that fails while rows are shown keeps the rows and says they may be out of date; when the
 *     endpoint answers again, the banner goes.
 * The seeded tenant's admin (every page readable), with the refusals made by `page.route`; a second organisation for
 * the foreign record, created and removed here.
 */

type Db = { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }>; end: () => Promise<void> };

const STAMP = Date.now();
const FOREIGN_SLUG = `e2e-frn-foreign-${STAMP}`;
const SENT = { error: `The server refused this read (${STAMP}).`, errorAr: `رفض الخادم هذه القراءة (${STAMP}).`, code: "forbidden" };
const TITLES = {
  refused: ["Refused: your role cannot view this information.", "مرفوض: دورك لا يتيح الاطلاع على هذه البيانات."],
  failed: ["This information could not be loaded.", "تعذّر تحميل هذه البيانات."],
  not_found: ["Not found. Check the link, or open the record from its list.", "غير موجود. تحقّق من الرابط أو افتح السجل من قائمته."],
  stale: ["Could not refresh: what is shown may be out of date.", "تعذّر التحديث: قد لا تكون البيانات المعروضة محدَّثة."],
} as const;
const VENDOR = `E2E FRN Supplier ${STAMP}`;
/**
 * 🔴 The records a `{name}` in refusalOwners.ts stands for live in this spec's OWN tenant, created and removed here.
 * Left in the seeded tenant they changed what other specs see: a supplier named "E2E FRN …" sorts before the seeded
 * "E2E Vendor", so a spec that picks the first supplier paid the wrong one (phase11-ap-subledger, CI 2026-12-05).
 */
const FX_SLUG = `e2e-frn-fx-${STAMP}`;
const FX_ADMIN = `e2e-frn-fx-adm-${STAMP}@smoke.local`;
const PASSWORD = process.env.E2E_PASSWORD ?? "e2e-smoke-password-2026";

let db: Db;
let api: APIRequestContext;
let fxApi: APIRequestContext;
let ownVendorId = 0;
let foreignVendorId = 0;

test.beforeAll(async () => {
  const { Client } = await import("pg");
  const client = new Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  db = client as unknown as Db;
  api = await pwRequest.newContext({ baseURL: "http://localhost:5173", storageState: E2E.storageState });
  const r = await api.post("/api/vendors", { data: { name: VENDOR, taxNumber: "300000000000003" } });
  expect(r.status(), await r.text()).toBe(201);
  ownVendorId = (await r.json()).id;
  // another organisation's supplier: the reader's API must answer 404 for it, as for one that does not exist
  const orgId = (await db.query(`INSERT INTO organizations (name, slug, verification_status) VALUES ('E2E FRN Foreign Org', $1, 'approved') RETURNING id`, [FOREIGN_SLUG])).rows[0].id;
  foreignVendorId = (await db.query(`INSERT INTO vendors (organization_id, name, tax_number) VALUES ($1, 'E2E FRN Foreign Supplier', '300000000000003') RETURNING id`, [orgId])).rows[0].id;
  // 19C item 3: the records the new opt-outs' pages read (`{name}` in refusalOwners.ts), in the spec's own tenant
  const fxOrgId = (await db.query(`INSERT INTO organizations (name, slug, verification_status) VALUES ('E2E FRN Fixtures Org', $1, 'approved') RETURNING id`, [FX_SLUG])).rows[0].id;
  await db.query(
    `INSERT INTO companies (organization_id, name, cr_number, vat_number, building_number, street, district, city, postal_code, fiscal_year_start, fiscal_calendar)
     VALUES ($1,'E2E FRN Fixtures Co','1010707081','310202020200003','1234','King Fahd Road','Al Olaya','Riyadh','12211',1,'gregorian')`,
    [fxOrgId],
  );
  const bcrypt = (await import("bcryptjs")).default;
  const fxUser = (await db.query(`INSERT INTO users (email, name, password_hash, role, is_active) VALUES ($1,'E2E FRN fixtures admin',$2,'viewer',true) RETURNING id`, [FX_ADMIN, await bcrypt.hash(PASSWORD, 4)])).rows[0].id;
  await db.query(`INSERT INTO organization_memberships (organization_id, user_id, role, status) VALUES ($1,$2,'admin','active')`, [fxOrgId, fxUser]);
  await db.query(`DELETE FROM rate_limit_hits WHERE key LIKE 'auth%'`);
  fxApi = await pwRequest.newContext({ baseURL: "http://localhost:5173" });
  expect((await fxApi.post("/api/auth/login", { data: { email: FX_ADMIN, password: PASSWORD } })).ok(), "fixtures admin login").toBeTruthy();
  expect((await fxApi.post("/api/orgs/switch", { data: { organizationId: fxOrgId } })).ok(), "fixtures org").toBeTruthy();
  const made = async (path: string, data: unknown) => {
    const res = await fxApi.post(path, { data });
    expect([200, 201], `${path}: ${await res.text()}`).toContain(res.status());
    return res.json();
  };
  const today = new Date(Date.now() + 3 * 3600_000).toISOString().slice(0, 10);
  FX.vendorId = (await made("/api/vendors", { name: `E2E FRN Fixture Supplier ${STAMP}` })).id;
  FX.customerId = (await made("/api/customers", { name: `E2E FRN Customer ${STAMP}` })).id;
  const draft = await made("/api/invoices", { date: today, dueDate: today, customerId: FX.customerId, items: [{ description: "E2E FRN", quantity: 1, unitPrice: 100, vatRate: 15 }] });
  await made(`/api/invoices/${draft.id}/submit`, {});
  FX.submittedInvoiceId = draft.id;
  const nonResident = await made("/api/vendors", { name: `E2E FRN Non-resident ${STAMP}`, residency: "non_resident", country: "GB", whtDefaultPaymentType: "technical_consulting" });
  const bill = await made("/api/bills", {
    supplierDocumentKind: "tax_invoice", vendorReference: `FRN-${STAMP}`, billNumber: `E2E-FRN-${STAMP}`, date: today, dueDate: today, vendorId: nonResident.id,
    items: [{ description: "Consulting services", quantity: 1, unitPrice: 1000, vatRate: 0 }],
  });
  await made(`/api/bills/${bill.id}/approve`, {});
  FX.whtBillId = bill.id;
});

/** The records a `{name}` in refusalOwners.ts stands for (19C item 3). */
const FX: Record<string, number> = {};
const filled = (s: string) => s.replace(/\{(\w+)\}/g, (_, k: string) => {
  if (!FX[k]) throw new Error(`refusalOwners.ts names {${k}}, which this spec does not create`);
  return String(FX[k]);
});

test.afterAll(async () => {
  if (ownVendorId) await api?.delete(`/api/vendors/${ownVendorId}`);
  await api?.dispose();
  await fxApi?.dispose();
  if (db) {
    await db.query("BEGIN");
    await db.query("SET LOCAL session_replication_role = replica");
    await db.query(`DELETE FROM vendors WHERE organization_id IN (SELECT id FROM organizations WHERE slug = $1)`, [FOREIGN_SLUG]);
    await db.query(`DELETE FROM organizations WHERE slug = $1`, [FOREIGN_SLUG]);
    // the fixtures tenant, whole: every organisation-scoped table, then its admin
    const fxOrgs = `(SELECT id FROM organizations WHERE slug = '${FX_SLUG}')`;
    const fxUsers = `(SELECT id FROM users WHERE email = '${FX_ADMIN}')`;
    const tables = (await db.query(
      `SELECT DISTINCT c.table_name FROM information_schema.columns c JOIN information_schema.tables t ON t.table_name = c.table_name AND t.table_schema = c.table_schema
        WHERE c.table_schema = 'public' AND c.column_name = 'organization_id' AND t.table_type = 'BASE TABLE' AND c.table_name <> 'organizations'`,
    )).rows.map((r) => r.table_name as string);
    for (const t of tables) await db.query(`DELETE FROM "${t}" WHERE organization_id IN ${fxOrgs}`);
    await db.query(`DELETE FROM security_audit_logs WHERE actor_user_id IN ${fxUsers} OR target_user_id IN ${fxUsers}`);
    await db.query(`DELETE FROM organization_memberships WHERE user_id IN ${fxUsers}`);
    await db.query(`DELETE FROM user_sessions WHERE (sess ->> 'userId')::int IN ${fxUsers}`);
    await db.query(`DELETE FROM organizations WHERE slug = $1`, [FX_SLUG]);
    await db.query(`DELETE FROM users WHERE email = $1`, [FX_ADMIN]);
    await db.query("COMMIT");
    await db.end();
  }
});

async function open(browser: Browser, lang: "en" | "ar", path: string, before?: (page: Page) => Promise<unknown>, asFixtures = false): Promise<{ page: Page; close: () => Promise<void> }> {
  // an entry that names a record (`{name}`) is read in the fixtures tenant, by its admin
  const storageState = asFixtures ? await fxApi.storageState() : E2E.storageState;
  const ctx = await browser.newContext({ storageState, viewport: { width: 1280, height: 900 } });
  await ctx.addInitScript((l) => { try { localStorage.setItem("ksa_lang", l); } catch { /* default */ } }, lang);
  const page = await ctx.newPage();
  if (before) await before(page);
  await page.goto(path, { waitUntil: "networkidle" });
  await expect(page.locator("html")).toHaveAttribute("dir", lang === "ar" ? "rtl" : "ltr");
  return { page, close: () => ctx.close() };
}
const refuse = (page: Page, glob: string, status = 403, body: unknown = SENT) =>
  page.route(glob, (route) => (route.request().method() === "GET" ? route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) }) : route.continue()));
const notice = (page: Page) => page.getByTestId("failed-read-notice");

async function act(page: Page, owner: RefusalOwner) {
  if (owner.act === "run") {
    await expect(page.getByTestId("builder-dataset")).toBeVisible();
    await page.getByTestId("builder-run").click();
  }
  if (owner.act === "open-copy") await page.getByTestId("delivery-open-987654321").click();
  if (owner.act === "approve-invoice") {
    await page.getByTestId(`approval-approve-invoices-${FX.submittedInvoiceId}`).click();
    await expect(page.getByTestId("issue-confirm-dialog")).toBeVisible();
  }
  if (owner.act === "pay-wht-bill") {
    await page.getByTestId(`pay-bill-${FX.whtBillId}`).click();
    await expect(page.getByTestId("wht-fields")).toBeVisible();
  }
}

test.describe("the failed-read notice", () => {
  for (const owner of REFUSAL_OWNERS) {
    test(`🔴 opt-out ${owner.testid}: the page's own element shows the server's sentence, and the notice stays away`, async ({ browser }) => {
      const { page, close } = await open(browser, "en", filled(owner.page), async (p) => {
        if (owner.act === "open-copy") {
          // one delivered copy in the list, so it can be opened; its own read is the refused one
          await p.route("**/api/report-deliveries", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ items: [{
            id: 987654321, reportName: "E2E FRN copy", dataset: "journal_lines", status: "available", window: { from: "2026-10-01", to: "2026-10-31" },
            rowCount: 1, createdAt: "2026-11-01T09:00:00.000Z", expiresAt: "2027-01-30T09:00:00.000Z",
          }] }) }));
        }
        await refuse(p, filled(owner.endpoint));
      }, /\{\w+\}/.test(owner.page + owner.endpoint) || owner.act === "approve-invoice" || owner.act === "pay-wht-bill");
      await act(page, owner);
      if (owner.says === "own") await expect(page.getByTestId(owner.testid)).toBeVisible();
      else await expect(page.getByTestId(owner.testid)).toContainText(SENT.error);
      await expect(notice(page)).toHaveCount(0);
      await close();
    });
  }

  test("🔴 the movement half (Arabic): a page with no opt-out, refused the same way, shows the notice — the refusal title and the server's sentence; answered, neither shows", async ({ browser }) => {
    const { page, close } = await open(browser, "ar", "/migration", (p) => refuse(p, "**/api/migration/batches**"));
    await expect(notice(page)).toBeVisible();
    await expect(notice(page)).toHaveAttribute("role", "alert");
    await expect(notice(page).getByTestId("failed-read-refused")).toContainText(TITLES.refused[1]);
    await expect(notice(page).getByTestId("failed-read-refused")).toContainText(SENT.errorAr);
    await expect(notice(page)).not.toContainText(SENT.error);
    await page.unroute("**/api/migration/batches**");
    await page.reload({ waitUntil: "networkidle" });
    await expect(page.locator("main")).toBeVisible();
    await expect(notice(page)).toHaveCount(0);
    await close();
  });

  test("🔴 any other failure (English): could not be loaded, with the server's sentence", async ({ browser }) => {
    const { page, close } = await open(browser, "en", "/migration", (p) => refuse(p, "**/api/migration/batches**", 409, { error: "The batch list is busy.", code: "conflict" }));
    await expect(notice(page).getByTestId("failed-read-failed")).toContainText(TITLES.failed[0]);
    await expect(notice(page).getByTestId("failed-read-failed")).toContainText("The batch list is busy.");
    await close();
  });

  test("🔴 addition a: another organisation's supplier and one that does not exist read byte-identically — the fixed title and nothing from the response; the reader's own, no notice", async ({ browser }) => {
    const texts: string[] = [];
    for (const id of [foreignVendorId, 987654321]) {
      const { page, close } = await open(browser, "ar", `/vendors/${id}`);
      await expect(notice(page)).toBeVisible();
      texts.push(await notice(page).innerText());
      await expect(notice(page).getByTestId("failed-read-not_found")).toHaveText(TITLES.not_found[1]);
      await close();
    }
    expect(texts[0]).toBe(texts[1]);
    expect(texts[0]!.trim()).toBe(TITLES.not_found[1]);
    const own = await open(browser, "ar", `/vendors/${ownVendorId}`);
    await expect(own.page.locator("main")).toContainText(VENDOR);
    await expect(notice(own.page)).toHaveCount(0);
    await own.close();
  });

  test("🔴 addition b: a refresh that fails keeps the rows on screen and says they may be out of date; answered again, the notice goes", async ({ browser }) => {
    test.setTimeout(90_000);
    const { page, close } = await open(browser, "en", "/vendors");
    await expect(page.getByText(VENDOR).first()).toBeVisible();
    await expect(notice(page)).toHaveCount(0);
    await refuse(page, "**/api/vendors?**", 500, { error: "The supplier list is unavailable." });
    // a refresh on returning to the window (React Query refetches stale reads on focus)
    await page.evaluate(() => window.dispatchEvent(new Event("visibilitychange")));
    // a 5xx is retried three times (1 s, 2 s, 4 s) before it is a failure
    await expect(notice(page).getByTestId("failed-read-stale")).toContainText(TITLES.stale[0], { timeout: 30_000 });
    // a 5xx is never shown in the server's raw words (lib/userMessage.ts: a safe sentence instead)
    await expect(notice(page).getByTestId("failed-read-stale")).not.toContainText("The supplier list is unavailable.");
    await expect(page.getByText(VENDOR).first(), "the rows stay").toBeVisible();
    await page.unroute("**/api/vendors?**");
    await page.evaluate(() => window.dispatchEvent(new Event("visibilitychange")));
    await expect(notice(page)).toHaveCount(0, { timeout: 30_000 });
    await expect(page.getByText(VENDOR).first()).toBeVisible();
    await close();
  });
});
