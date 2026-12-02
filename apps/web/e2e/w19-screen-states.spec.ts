import { test, expect, request as pwRequest, type APIRequestContext, type Browser, type Page } from "./fixtures";
import { base32Decode, currentTotpStep, totpAt } from "../../api/src/lib/totp";

/**
 * 🔴 19B EXIT — WHAT A SCREEN SAYS ABOUT ITS OWN STATE (walk defects 5, 9, 11; r12-walk 2026-11-29).
 *
 *  9. Two-step: the badge read "Off" right after it was turned on (while the recovery codes showed); the sign-in code
 *     screen's recovery-code mode kept "enter the code from your authenticator app". (Correctness on an MFA screen —
 *     fixed though MFA polish is held.)
 * 11. A viewer's "New Customer" dialog opened with no fields and a disabled button, unexplained; "New Supplier" opened
 *     the full form to a role that cannot add one.
 *  5. Error text in dark red on dark panels — the operator's reset and the bank-account requirement (one rule for every
 *     error text; the sign-in and two-step error screens are held as polish and are not asserted here).
 *
 * 🔴 Its OWN tenant and operator, created and removed here.
 */

type Db = { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }>; end: () => Promise<void> };

const PHONE = { width: 390, height: 844 };
const DESKTOP = { width: 1280, height: 900 };
const STAMP = Date.now();
const SLUG = `e2e-w19ss-${STAMP}`;
const USERS = {
  admin: `e2e-w19ss-adm-${STAMP}@smoke.local`, viewer: `e2e-w19ss-view-${STAMP}@smoke.local`,
  enrol: `e2e-w19ss-enrol-${STAMP}@smoke.local`, member: `e2e-w19ss-mem-${STAMP}@smoke.local`, operator: `e2e-w19ss-op-${STAMP}@smoke.local`,
} as const;
type Who = keyof typeof USERS;
const PASSWORD = process.env.E2E_PASSWORD ?? "e2e-smoke-password-2026";

let db: Db;
const api = {} as Partial<Record<Who, APIRequestContext>>;
const ids = {} as Record<Who, number>;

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
  for (const t of ["user_mfa_factors", "user_mfa_recovery_codes", "platform_operators"]) await db.query(`DELETE FROM ${t} WHERE user_id IN ${users}`);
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
  const orgId = (await db.query(`INSERT INTO organizations (name, slug, verification_status) VALUES ('E2E W19 Screen States Org', $1, 'approved') RETURNING id`, [SLUG])).rows[0].id;
  await db.query(`INSERT INTO companies (organization_id, name, cr_number, vat_number, building_number, street, district, city, postal_code, fiscal_year_start, fiscal_calendar) VALUES ($1,'E2E W19 SS Co','1010707080','319292929292993','1234','King Fahd Road','Al Olaya','Riyadh','12345',1,'gregorian')`, [orgId]);
  const roles: Record<Who, string | null> = { admin: "admin", viewer: "viewer", enrol: "bookkeeper", member: "bookkeeper", operator: null };
  for (const who of Object.keys(USERS) as Who[]) {
    ids[who] = (await db.query(`INSERT INTO users (email, name, password_hash, role, is_active) VALUES ($1,$2,$3,'viewer',true) RETURNING id`, [USERS[who], `E2E W19 ${who}`, hash])).rows[0].id;
    if (roles[who]) await db.query(`INSERT INTO organization_memberships (organization_id, user_id, role, status) VALUES ($1,$2,$3,'active')`, [orgId, ids[who], roles[who]]);
  }
  await db.query(`INSERT INTO platform_operators (user_id) VALUES ($1)`, [ids.operator]);
  // the member holds a second factor: signing in leads to the code screen
  await db.query(`INSERT INTO user_mfa_factors (user_id, state, kms_provider, kms_key_id, wrapped_data_key, encrypted_secret, secret_iv, secret_auth_tag, activated_at)
    VALUES ($1, 'active', 'local-dev', 'fixture', '\\x01', '\\x02', '\\x03', '\\x04', now())`, [ids.member]);
  for (const who of ["admin", "viewer", "enrol", "operator"] as const) {
    api[who] = await pwRequest.newContext({ baseURL: "http://localhost:5173" });
    await db.query(`DELETE FROM rate_limit_hits WHERE key LIKE 'auth%' OR key LIKE 'mfa%' OR key LIKE 'user-admin%'`);
    expect((await api[who]!.post("/api/auth/login", { data: { email: USERS[who], password: PASSWORD } })).ok(), `login ${who}`).toBeTruthy();
    if (who !== "operator") expect((await api[who]!.post("/api/orgs/switch", { data: { organizationId: orgId } })).ok()).toBeTruthy();
  }
});

test.afterAll(async () => {
  for (const a of Object.values(api)) await a?.dispose();
  if (db) {
    await removeTenant();
    await db.end();
  }
});

async function pageAs(browser: Browser, who: Who | null, lang: "ar" | "en", path: string): Promise<{ page: Page; close: () => Promise<void> }> {
  const ctx = await browser.newContext({ ...(who ? { storageState: await api[who]!.storageState() } : {}), viewport: lang === "ar" ? PHONE : DESKTOP });
  await ctx.addInitScript((l) => { try { localStorage.setItem("ksa_lang", l); } catch { /* default */ } }, lang);
  const page = await ctx.newPage();
  await page.goto(path, { waitUntil: "networkidle" });
  await expect(page.locator("html")).toHaveAttribute("dir", lang === "ar" ? "rtl" : "ltr");
  return { page, close: () => ctx.close() };
}

/** WCAG contrast ratio of an element's text against the first opaque background behind it. */
async function contrastOf(target: ReturnType<Page["getByTestId"]>): Promise<number> {
  return target.evaluate((el) => {
    // any CSS colour (rgb, hsl, oklch — Tailwind's palette is oklch) to sRGB bytes and alpha, through a 1×1 canvas
    const cv = document.createElement("canvas");
    cv.width = cv.height = 1;
    const cx = cv.getContext("2d", { willReadFrequently: true })!;
    const rgb = (s: string) => {
      cx.clearRect(0, 0, 1, 1);
      cx.fillStyle = "rgba(0, 0, 0, 0)";
      cx.fillStyle = s;
      cx.fillRect(0, 0, 1, 1);
      const d = cx.getImageData(0, 0, 1, 1).data;
      return [d[0]!, d[1]!, d[2]!, d[3]! / 255];
    };
    const lum = ([r, g, b]: number[]) => {
      const f = (c: number) => { const s = c / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; };
      return 0.2126 * f(r!) + 0.7152 * f(g!) + 0.0722 * f(b!);
    };
    const fg = rgb(getComputedStyle(el).color);
    let bgEl: Element | null = el;
    let bg = [0, 0, 0, 0];
    while (bgEl) {
      const c = rgb(getComputedStyle(bgEl).backgroundColor);
      if (c[3]! > 0.5) { bg = c; break; }
      bgEl = bgEl.parentElement;
    }
    const [a, b] = [lum(fg), lum(bg)].sort((x, y) => y - x);
    return (a! + 0.05) / (b! + 0.05);
  });
}

test.describe.serial("19B exit — a screen says its own state", () => {
  test("🔴 defect 9: turning two-step on, the status reads On at once — while the recovery codes are still shown", async ({ browser }) => {
    const { page, close } = await pageAs(browser, "enrol", "ar", "/security/two-step");
    await expect(page.getByTestId("two-step-state")).toHaveText("غير مفعَّل");
    await page.getByTestId("mfa-enrol-begin").click();
    const secret = base32Decode((await page.getByTestId("mfa-secret").innerText()).replace(/\s/g, ""));
    await page.getByTestId("mfa-activate-code").fill(totpAt(secret, currentTotpStep()));
    await page.getByTestId("mfa-activate").click();
    await expect(page.getByTestId("mfa-recovery-code")).toHaveCount(10);
    // the codes are still on screen (not yet dismissed): the factor IS on, and the badge says so
    await expect(page.getByTestId("two-step-state")).toHaveText("مفعَّل");
    await close();
  });

  test("🔴 defect 9: on the sign-in code screen, the recovery-code mode asks for a recovery code, not the app's code", async ({ browser }) => {
    for (const [lang, app, recovery] of [["ar", "تطبيق المصادقة", "رموز الاسترداد"], ["en", "authenticator app", "recovery codes"]] as const) {
      await db.query(`DELETE FROM rate_limit_hits WHERE key LIKE 'auth%' OR key LIKE 'mfa%'`);
      const { page, close } = await pageAs(browser, null, lang, "/login");
      await page.locator("#email").fill(USERS.member);
      await page.locator("#password").fill(PASSWORD);
      await page.locator("#password").press("Enter");
      const step = page.getByTestId("mfa-code-step");
      await expect(step).toBeVisible();
      await expect(step, "the app-code mode names the app").toContainText(app);
      await page.getByTestId("mfa-toggle-recovery").click();
      // the card's instruction under its title (it starts the same way in both modes)
      const header = await step.getByText(lang === "ar" ? /^قُبلت كلمة مرورك/ : /^Your password was accepted/).innerText();
      expect(header, `${lang}: the recovery mode's instruction`).toContain(recovery);
      expect(header, `${lang}: the recovery mode no longer names the app`).not.toContain(app);
      await close();
    }
  });

  test("🔴 defect 11: a viewer's New Customer and New Supplier say the role cannot add one — no empty or full form", async ({ browser }) => {
    for (const [lang, customer, supplier] of [["en", "Your role cannot add customers", "Your role cannot add suppliers"], ["ar", "دورك لا يتيح إضافة العملاء", "دورك لا يتيح إضافة الموردين"]] as const) {
      const { page, close } = await pageAs(browser, "viewer", lang, "/customers");
      await page.getByTestId("customer-new").click();
      const c = page.getByRole("dialog");
      await expect(c).toContainText(customer);
      await expect(c.locator("input")).toHaveCount(0);
      await page.keyboard.press("Escape");
      await page.goto("/vendors", { waitUntil: "networkidle" });
      await page.getByRole("button", { name: lang === "ar" ? "مورد جديد" : "New Vendor" }).click();
      const v = page.getByRole("dialog");
      await expect(v).toContainText(supplier);
      await expect(v.locator("input")).toHaveCount(0);
      await close();
    }
  });

  test("🔴 defect 11, the movement half: the admin's New Customer and New Supplier offer the form", async ({ browser }) => {
    const { page, close } = await pageAs(browser, "admin", "en", "/customers");
    await page.getByTestId("customer-new").click();
    await expect(page.getByRole("dialog").locator("input").first()).toBeVisible();
    await expect(page.getByRole("dialog")).not.toContainText("Your role cannot add customers");
    await page.keyboard.press("Escape");
    await page.goto("/vendors", { waitUntil: "networkidle" });
    await page.getByRole("button", { name: "New Vendor" }).click();
    await expect(page.getByRole("dialog").locator("input").first()).toBeVisible();
    await close();
  });

  test("🔴 defect 5: error text is readable on its panel (contrast ≥ 4.5) — the operator's reset refusal and the bank-account requirement", async ({ browser }) => {
    const op = await pageAs(browser, "operator", "ar", "/operator");
    const card = op.page.getByTestId("operator-mfa-reset");
    await card.scrollIntoViewIfNeeded();
    await card.getByTestId("mfa-reset-email").fill(`nobody-${STAMP}@smoke.local`);
    await card.getByTestId("mfa-reset-basis").fill("مكالمة مرئية");
    await card.getByTestId("mfa-reset-verified").check();
    await card.getByTestId("mfa-reset-submit").click();
    await expect(op.page.getByTestId("mfa-reset-error")).toBeVisible();
    expect(await contrastOf(op.page.getByTestId("mfa-reset-error")), "the reset refusal's contrast").toBeGreaterThanOrEqual(4.5);
    await op.close();
    const pay = await pageAs(browser, "admin", "ar", "/payments");
    await pay.page.getByTestId("record-receipt").click();
    // the tenant has no bank account: the picker says to add one first
    const need = pay.page.getByRole("dialog").getByText("أضف حسابًا بنكيًا أولًا", { exact: false });
    await expect(need).toBeVisible();
    expect(await contrastOf(need), "the bank-account requirement's contrast").toBeGreaterThanOrEqual(4.5);
    await pay.close();
  });
});
