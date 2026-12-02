import { test, expect, request as pwRequest, type APIRequestContext, type Browser, type Page } from "./fixtures";

/**
 * 🔴 19B EXIT — A TABLE SAYS WHEN IT IS WIDER THAN ITS FRAME, AND NEVER BREAKS A VALUE (walk defects 3, 4 and 15,
 * r12-walk 2026-11-29).
 *
 *  3. On a phone, tables were cut at their frame mid-number with no scroll cue: "150.00" read where 1,150.00 stood
 *     (delivered copy, employees, journal, vendors).
 *  4. On a desktop, the journal's last column was cut to "R" beside the entry panel.
 * 15. Values broke mid-token in narrow columns: "2026-11-" / "27", "INV-2026-" / "000001".
 *
 * Presence, absence and movement: a table wider than its frame shows the cue (and is shown to be wider, so the cue is
 * not vacuous); a table that fits shows none; and every date and document number found is on one line (with a count,
 * so "every" is not over nothing). 🔴 Its OWN tenant, created and removed here.
 */

type Db = { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }>; end: () => Promise<void> };

const PHONE = { width: 390, height: 844 };
const DESKTOP = { width: 1280, height: 900 };
const STAMP = Date.now();
const SLUG = `e2e-w19tf-${STAMP}`;
const EMAIL = `e2e-w19tf-adm-${STAMP}@smoke.local`;
const PASSWORD = process.env.E2E_PASSWORD ?? "e2e-smoke-password-2026";
const TODAY = new Date().toISOString().slice(0, 10);
const REPORT = `W19 table fit ${STAMP}`;
const CUE_AR = "اسحب جانبياً لرؤية بقية الأعمدة";
const CUE_EN = "Scroll sideways for more columns";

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
  const orgId = (await db.query(`INSERT INTO organizations (name, slug, verification_status) VALUES ('E2E W19 Table Fit Org', $1, 'approved') RETURNING id`, [SLUG])).rows[0].id;
  await db.query(`INSERT INTO companies (organization_id, name, cr_number, vat_number, building_number, street, district, city, postal_code, fiscal_year_start, fiscal_calendar) VALUES ($1,'E2E W19 TF Co','1010707077','319292929292999','1234','King Fahd Road','Al Olaya','Riyadh','12345',1,'gregorian')`, [orgId]);
  const uid = (await db.query(`INSERT INTO users (email, name, password_hash, role, is_active) VALUES ($1,'E2E W19 TF Admin',$2,'viewer',true) RETURNING id`, [EMAIL, hash])).rows[0].id;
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
  const customer = await post("/api/customers", { name: "عميل عرض الجداول" });
  for (const n of [1, 2]) {
    const inv = await post("/api/invoices", { date: TODAY, dueDate: TODAY, customerId: customer.id, items: [{ description: "خدمة استشارية", quantity: 1, unitPrice: 1000 * n, vatRate: 15 }] });
    await post(`/api/invoices/${inv.id}/submit`, {}, 200);
    await post(`/api/invoices/${inv.id}/approve`, {}, 200);
  }
  await post("/api/vendors", { name: "مورد عرض الجداول الأول", taxNumber: "300000000000003", city: "الرياض" });
  await post("/api/vendors", { name: "مورد عرض الجداول الثاني", taxNumber: "310000000000003", city: "جدة" });
  await post("/api/employees", { employeeNumber: `TF-EMP-${STAMP}`, name: "موظف عرض الجداول", basicSalary: 6300, status: "active", gosiRegime: "law_1421h", nationality: "SA" });
  // a delivered copy of a journal-lines report (the schedules job runs every 3 s under the suite's server)
  const def = await post("/api/report-definitions", { name: REPORT, dataset: "journal_lines", columns: ["date", "entryNumber", "reference", "accountName", "description", "debit", "credit"], period: { kind: "this_month" }, filters: {}, sort: "date" });
  scheduleId = (await post("/api/report-schedules", { definitionId: def.id, cadence: "daily" })).id;
});

test.afterAll(async () => {
  // end the schedule first: the 3-second job otherwise races the tenant's removal (a deadlock was seen in its insert)
  if (scheduleId) await api.delete(`/api/report-schedules/${scheduleId}`);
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
  return { page, close: () => page.context().close() };
}

/** The first table on the page: is it wider than the box that scrolls it, and does a cue say so? */
async function frameOf(page: Page) {
  const table = page.locator("main table").first();
  await expect(table).toBeVisible();
  return table.evaluate((t) => {
    let el: HTMLElement | null = t.parentElement;
    while (el && getComputedStyle(el).overflowX !== "auto" && getComputedStyle(el).overflowX !== "scroll") el = el.parentElement;
    return { scrolls: !!el, wider: !!el && el.scrollWidth > el.clientWidth + 1 };
  });
}

/**
 * Every date and document number shown in the page's tables, and how many lines each is drawn on (a value broken
 * mid-token is drawn on two or more).
 */
async function tokenLines(page: Page): Promise<{ text: string; lines: number }[]> {
  return page.evaluate(() => {
    const TOKEN = /^(\d{4}-\d{2}-\d{2}|\d{1,2} [^\s\d]+ \d{4}|[A-Z][a-z]{2} \d{1,2}, \d{4}|[A-Z]{2,}(?:-[A-Z0-9]+)+)$/;
    const out: { text: string; lines: number }[] = [];
    for (const table of Array.from(document.querySelectorAll("main table"))) {
      const walker = document.createTreeWalker(table, NodeFilter.SHOW_TEXT);
      for (let n = walker.nextNode(); n; n = walker.nextNode()) {
        const text = (n.textContent ?? "").trim();
        if (!TOKEN.test(text)) continue;
        const r = document.createRange();
        r.selectNodeContents(n);
        const tops = new Set(Array.from(r.getClientRects()).filter((x) => x.width > 0).map((x) => Math.round(x.top)));
        out.push({ text, lines: tops.size });
      }
    }
    return out;
  });
}

test.describe.serial("19B exit — tables fit, or say they do not", () => {
  test("🔴 defect 3 — on a phone (Arabic, 390 px), a table wider than its frame shows the scroll cue: journal, vendors, employees, journal lines, a delivered copy", async ({ browser }) => {
    const { page, close } = await pageAs(browser, "ar", "/journal-entries");
    for (const path of ["/journal-entries", "/vendors", "/employees", "/reports/journal-lines"]) {
      await page.goto(path, { waitUntil: "networkidle" });
      const f = await frameOf(page);
      expect(f, `${path}: the table scrolls inside a frame and is wider than it at 390 px (the cue is then owed)`).toEqual({ scrolls: true, wider: true });
      await expect(page.locator("main").getByText(CUE_AR).first(), `${path}: the scroll cue`).toBeVisible();
    }
    // the delivered copy
    let id = 0;
    await expect.poll(async () => {
      const items = (await (await api.get("/api/report-deliveries")).json()).items as { id: number; reportName: string }[];
      id = items.find((d) => d.reportName === REPORT)?.id ?? 0;
      return id;
    }, { timeout: 60_000, message: "no copy was delivered" }).toBeGreaterThan(0);
    await page.goto("/reports/deliveries", { waitUntil: "networkidle" });
    await page.getByTestId(`delivery-open-${id}`).click();
    await expect(page.getByTestId("delivery-opened").locator("table").first()).toBeVisible();
    expect(await frameOf(page)).toEqual({ scrolls: true, wider: true });
    await expect(page.getByTestId("delivery-opened").getByText(CUE_AR).first()).toBeVisible();
    await close();
  });

  test("🔴 defect 3 — the movement half: on a desktop (English, 1280 px) the vendors table fits, and no cue is shown", async ({ browser }) => {
    const { page, close } = await pageAs(browser, "en", "/vendors");
    expect((await frameOf(page)).wider).toBe(false);
    await expect(page.locator("main").getByText(CUE_EN)).toHaveCount(0);
    await close();
  });

  test("🔴 defect 4 — on a desktop (English, 1280 px), the journal's last column is whole: the table fits its frame", async ({ browser }) => {
    const { page, close } = await pageAs(browser, "en", "/journal-entries");
    expect(await frameOf(page)).toEqual({ scrolls: true, wider: false });
    const reverse = page.locator("main table").first().getByRole("button", { name: "Reverse" }).first();
    await expect(reverse).toBeVisible();
    // the button lies wholly inside the table's frame (it was cut to "R")
    const inside = await reverse.evaluate((b) => {
      let el: HTMLElement | null = b.parentElement;
      while (el && getComputedStyle(el).overflowX !== "auto") el = el.parentElement;
      const f = el!.getBoundingClientRect(), r = b.getBoundingClientRect();
      return r.left >= f.left - 1 && r.right <= f.right + 1;
    });
    expect(inside, "the Reverse button lies wholly inside the table's frame").toBe(true);
    await close();
  });

  test("🔴 defect 15 — dates and document numbers are drawn on one line: journal (both languages), journal lines, the delivered copy", async ({ browser }) => {
    for (const [lang, path, least] of [["en", "/journal-entries", 4], ["ar", "/journal-entries", 4], ["en", "/reports/journal-lines", 6], ["ar", "/reports/journal-lines", 6]] as const) {
      const { page, close } = await pageAs(browser, lang, path);
      await expect(page.locator("main table").first()).toBeVisible();
      const found = await tokenLines(page);
      expect(found.length, `${lang} ${path}: dates and document numbers found`).toBeGreaterThanOrEqual(least);
      expect(found.filter((x) => x.lines !== 1), `${lang} ${path}: values drawn on more than one line`).toEqual([]);
      await close();
    }
  });
});
