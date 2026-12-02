import { test, expect, request as pwRequest, type APIRequestContext, type Browser, type Page } from "./fixtures";

/**
 * 🔴 19B EXIT — A REFUSED READ IS SAID AS A REFUSAL, AT ONCE (walk defects 1 and 2, r12-walk 2026-11-29).
 *
 *  1. The audit trail, opened by a role without it, waited ~7 s on "Loading…" and then read "No entries match these
 *     filters": the server's refusal (which names the next step) was drawn as an empty list (CLAUDE.md §3: an empty
 *     page hides the result).
 *  2. A report screen the role may not use waited the same ~7 s (the client retried the 403 three times), drew an empty
 *     frame under the refusal, and offered "Export CSV" with no word that the role cannot export it.
 *
 * Each half asserts presence, absence and movement: the refusal is shown and the empty list is not; ONE request is
 * made (a refusal is not retried); and a role that may read the same screen sees its rows, so the absence is not
 * vacuous. 🔴 Its OWN tenant, created and removed here.
 */

type Db = { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }>; end: () => Promise<void> };

const PHONE = { width: 390, height: 844 };
const DESKTOP = { width: 1280, height: 900 };
const STAMP = Date.now();
const SLUG = `e2e-w19rr-${STAMP}`;
const USERS = { admin: `e2e-w19rr-adm-${STAMP}@smoke.local`, bookkeeper: `e2e-w19rr-keep-${STAMP}@smoke.local`, viewer: `e2e-w19rr-view-${STAMP}@smoke.local` } as const;
type Role = keyof typeof USERS;
const PASSWORD = process.env.E2E_PASSWORD ?? "e2e-smoke-password-2026";

let db: Db;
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

test.beforeAll(async () => {
  const { Client } = await import("pg");
  const client = new Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  db = client as unknown as Db;
  const bcrypt = (await import("bcryptjs")).default;
  const hash = await bcrypt.hash(PASSWORD, 4);
  const orgId = (await db.query(`INSERT INTO organizations (name, slug, verification_status) VALUES ('E2E W19 Refused Reads Org', $1, 'approved') RETURNING id`, [SLUG])).rows[0].id;
  await db.query(`INSERT INTO companies (organization_id, name, cr_number, vat_number, building_number, street, district, city, postal_code, fiscal_year_start, fiscal_calendar) VALUES ($1,'E2E W19 RR Co','1010707076','319292929292981','1234','King Fahd Road','Al Olaya','Riyadh','12345',1,'gregorian')`, [orgId]);
  for (const role of Object.keys(USERS) as Role[]) {
    const id = (await db.query(`INSERT INTO users (email, name, password_hash, role, is_active) VALUES ($1,$2,$3,'viewer',true) RETURNING id`, [USERS[role], `E2E W19 ${role}`, hash])).rows[0].id;
    await db.query(`INSERT INTO organization_memberships (organization_id, user_id, role, status) VALUES ($1,$2,$3,'active')`, [orgId, id, role]);
    api[role] = await pwRequest.newContext({ baseURL: "http://localhost:5173" });
    await db.query(`DELETE FROM rate_limit_hits WHERE key LIKE 'auth%'`);
    const login = await api[role].post("/api/auth/login", { data: { email: USERS[role], password: PASSWORD } });
    expect(login.ok(), `login ${role}: ${login.status()}`).toBeTruthy();
    expect((await api[role].post("/api/orgs/switch", { data: { organizationId: orgId } })).ok()).toBeTruthy();
  }
  // something for the admin's audit trail to list (the movement half): a customer created through the API
  const c = await api.admin.post("/api/customers", { data: { name: "عميل سجل التدقيق" } });
  expect(c.status(), await c.text()).toBe(201);
});

test.afterAll(async () => {
  for (const a of Object.values(api)) await a?.dispose();
  if (db) {
    await removeTenant();
    await db.end();
  }
});

/** A page as `role`, in `lang`, counting the requests whose path contains `watch`. */
async function pageAs(browser: Browser, role: Role, lang: "ar" | "en", path: string, watch: string): Promise<{ page: Page; requests: () => number; close: () => Promise<void> }> {
  const ctx = await browser.newContext({ storageState: await api[role].storageState(), viewport: lang === "ar" ? PHONE : DESKTOP });
  await ctx.addInitScript((l) => localStorage.setItem("ksa_lang", l), lang);
  const page = await ctx.newPage();
  let n = 0;
  page.on("request", (r) => { if (new URL(r.url()).pathname.includes(watch)) n += 1; });
  await page.goto(path);
  await expect(page.locator("html")).toHaveAttribute("dir", lang === "ar" ? "rtl" : "ltr");
  return { page, requests: () => n, close: () => ctx.close() };
}

test.describe.serial("19B exit — a refused read is said as a refusal, at once", () => {
  for (const role of ["bookkeeper", "viewer"] as const) {
    test(`🔴 defect 1 — the audit trail, as ${role}: a refusal naming the next step, never "No entries match these filters", from one request`, async ({ browser }) => {
      // Arabic at 390 px
      const ar = await pageAs(browser, role, "ar", "/audit-trail", "/api/audit-logs");
      const refusal = ar.page.getByTestId("audit-trail-refusal");
      await expect(refusal).toBeVisible();
      await expect(refusal).toHaveAttribute("role", "alert");
      await expect(refusal).toContainText("مرفوض: دورك لا يتيح فتح سجل التدقيق.");
      // the server's own sentence, which names the next step (lib/rbac.ts permissionRefusal)
      await expect(refusal).toContainText("يمكن لمسؤول النظام منح الصلاحية من إدارة المستخدمين.");
      await expect(ar.page.getByText("لا توجد إدخالات مطابقة لهذه المرشحات.")).toHaveCount(0);
      await ar.page.waitForLoadState("networkidle");
      expect(ar.requests(), "a refusal is not retried").toBe(1);
      await ar.close();
      // English at 1280 px
      const en = await pageAs(browser, role, "en", "/audit-trail", "/api/audit-logs");
      const refusalEn = en.page.getByTestId("audit-trail-refusal");
      await expect(refusalEn).toContainText("Refused: your role cannot open the audit trail.");
      await expect(refusalEn).toContainText("An admin can grant that in User Management.");
      await expect(en.page.getByText("No entries match these filters.")).toHaveCount(0);
      await en.page.waitForLoadState("networkidle");
      expect(en.requests(), "a refusal is not retried").toBe(1);
      await en.close();
    });
  }

  test("🔴 defect 1 — the movement half: the admin's audit trail lists the entries, with no refusal", async ({ browser }) => {
    const { page, close } = await pageAs(browser, "admin", "ar", "/audit-trail", "/api/audit-logs");
    await expect(page.getByTestId("audit-action").first()).toBeVisible();
    await expect(page.getByTestId("audit-trail-refusal")).toHaveCount(0);
    await close();
  });

  for (const [path, slug, dataset] of [["/reports/cash-movements", "cash-movements", "cash_movements"], ["/reports/vat-lines", "vat-lines", "vat_lines"]] as const) {
    test(`🔴 defect 2 — ${slug}, as viewer: the refusal from one request, no empty frame under it, and the export says the role cannot use it`, async ({ browser }) => {
      const { page, requests, close } = await pageAs(browser, "viewer", "ar", path, `/api/reports/datasets/${dataset}/rows`);
      const pageBox = page.getByTestId(`${slug}-page`);
      await expect(page.getByTestId(`${slug}-refusal`)).toContainText("دورك لا يسمح باستخدام بيانات تقرير");
      await page.waitForLoadState("networkidle");
      expect(requests(), "a refusal is not retried").toBe(1);
      // no card drawn with nothing in it (the results frame of a read that was refused)
      const emptyCards = await pageBox.locator('[class*="bg-card"]').evaluateAll((els) => els.filter((e) => (e as HTMLElement).innerText.trim() === "").length);
      expect(emptyCards, "an empty frame under the refusal").toBe(0);
      // the export is not offered as if it would work: disabled, and the reason beside it
      await expect(page.getByTestId(`${slug}-export`)).toBeDisabled();
      await expect(pageBox).toContainText("دورك لا يسمح بتصدير هذا التقرير.");
      await close();
    });
  }

  test("🔴 defect 2 — the movement half: the bookkeeper's cash movements and VAT lines draw their frame and offer the export", async ({ browser }) => {
    for (const [path, slug, dataset] of [["/reports/cash-movements", "cash-movements", "cash_movements"], ["/reports/vat-lines", "vat-lines", "vat_lines"]] as const) {
      const { page, close } = await pageAs(browser, "bookkeeper", "ar", path, `/api/reports/datasets/${dataset}/rows`);
      await expect(page.getByTestId(`${slug}-empty`).or(page.getByTestId(`${slug}-table`))).toBeVisible();
      await expect(page.getByTestId(`${slug}-refusal`)).toHaveCount(0);
      await expect(page.getByTestId(`${slug}-export`)).toBeEnabled();
      await close();
    }
  });
});
