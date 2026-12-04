/**
 * 🔴 THE QUOTATION AND PURCHASE-ORDER FILTERS SEND WHAT THE SERVER MEANS —
 * driven through the CLIENT'S OWN REQUEST (19C, owner 2026-12-04).
 *
 * A quotation's and a purchase order's terminal act — declined, cancelled,
 * closed — lives on `outcome`, while `status` stays `approved`. The pages sent
 * every chip as `status=<chip>`, so:
 *   - "Declined" asked for `status=declined`, which no row can hold: the list
 *     was ALWAYS empty, and an empty list reads as a fact;
 *   - "Approved" asked for `status=approved` alone, so it also listed the
 *     declined, cancelled and closed ones.
 * Every server test builds its request the way the server expects, so none
 * could see this (the `form-optional-blank.spec.ts` class). These tests seed a
 * declined quotation and a cancelled order next to live ones, then drive the
 * page's own filter and read the request it sends and the rows it shows:
 * presence (the live or declined row is there) AND absence (the other is not).
 */
import { test, expect, request, APP_ORIGIN, type APIRequestContext, type Page } from "./fixtures";
import { E2E } from "./global-setup";
import { QUOTATION_FILTERS, PURCHASE_ORDER_FILTERS, listQuery, type FilterOption } from "../src/lib/listFilters";

test.use({ storageState: E2E.storageState });

const STAMP = Date.now().toString(36).toUpperCase();
/** Today in Riyadh, so the seeded rows sort first (lists order by date, newest first). */
const TODAY = new Date(Date.now() + 3 * 3600_000).toISOString().slice(0, 10);

type Db = { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }>; end: () => Promise<void> };
let db: Db;
let api: APIRequestContext;
const q = { live: { id: 0, number: "" }, declined: { id: 0, number: "" } };
const po = { live: { id: 0, number: "" }, cancelled: { id: 0, number: "" } };

async function ok<T = any>(res: Promise<{ ok: () => boolean; status: () => number; json: () => Promise<any>; text: () => Promise<string> }>, what: string): Promise<T> {
  const r = await res;
  if (!r.ok()) throw new Error(`${what}: ${r.status()} ${await r.text()}`);
  return r.status() === 204 ? (undefined as T) : r.json();
}

/** draft → submitted → approved, and optionally the terminal act. */
async function approvedDocument(path: string, body: object, outcome?: string): Promise<{ id: number; number: string }> {
  const doc = await ok<{ id: number; quotationNumber?: string; poNumber?: string; orderNumber?: string }>(api.post(path, { data: body }), `create ${path}`);
  await ok(api.post(`${path}/${doc.id}/submit`, { data: {} }), "submit");
  await ok(api.post(`${path}/${doc.id}/approve`, { data: {} }), "approve");
  if (outcome) await ok(api.post(`${path}/${doc.id}/${outcome}`, { data: {} }), outcome);
  const read = await ok<Record<string, unknown>>(api.get(`${path}/${doc.id}`), "read back");
  const number = String(read.quotationNumber ?? read.poNumber ?? read.orderNumber ?? read.number ?? "");
  expect(number, `${path}/${doc.id} has a document number to find on screen`).not.toBe("");
  return { id: doc.id, number };
}

test.beforeAll(async () => {
  const { Client } = await import("pg");
  const client = new Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  db = client as unknown as Db;
  api = await request.newContext({ baseURL: APP_ORIGIN, storageState: E2E.storageState });
  const customerId = (await ok<{ id: number }>(api.post("/api/customers", { data: { name: `Outcome filter customer ${STAMP}` } }), "customer")).id;
  const vendorId = (await ok<{ id: number }>(api.post("/api/vendors", { data: { name: `Outcome filter supplier ${STAMP}` } }), "vendor")).id;
  const qBody = { date: TODAY, customerId, items: [{ description: "Offer", quantity: 1, unitPrice: 100, vatRate: 15 }] };
  const poBody = { date: TODAY, vendorId, items: [{ description: "Order", quantity: 1, unitPrice: 100, vatRate: 15 }] };
  q.live = await approvedDocument("/api/quotations", qBody);
  q.declined = await approvedDocument("/api/quotations", qBody, "decline");
  po.live = await approvedDocument("/api/purchase-orders", poBody);
  po.cancelled = await approvedDocument("/api/purchase-orders", poBody, "cancel");
});

test.afterAll(async () => {
  await api?.dispose();
  await db?.end();
});

/** Every GET the page sends to `apiPath`, as parsed query strings. */
function listRequests(page: Page, apiPath: string): URLSearchParams[] {
  const seen: URLSearchParams[] = [];
  page.on("request", (r) => {
    const u = new URL(r.url());
    if (r.method() === "GET" && u.pathname === apiPath) seen.push(u.searchParams);
  });
  return seen;
}

async function chooseFilter(page: Page, from: string, to: string) {
  await page.getByRole("combobox").filter({ hasText: from }).click();
  await page.getByRole("option", { name: to, exact: true }).click();
}

test("🔴 Quotations 'Declined' asks for outcome=declined and SHOWS the declined quotation — it used to be always empty", async ({ page }) => {
  const seen = listRequests(page, "/api/quotations");
  await page.goto("/quotations", { waitUntil: "networkidle" });
  const response = page.waitForResponse((r) => new URL(r.url()).pathname === "/api/quotations" && new URL(r.url()).searchParams.get("outcome") === "declined");
  await chooseFilter(page, "All", "Declined");
  const res = await response;
  expect(res.status()).toBe(200);

  const sent = seen.at(-1)!;
  expect(sent.get("outcome"), "the client sends the outcome").toBe("declined");
  expect(sent.has("status"), "and no status: a status can never be 'declined'").toBe(false);
  await expect(page).toHaveURL(/[?&]status=declined\b/); // the address bar keeps the chip's own value

  await expect(page.getByText(q.declined.number, { exact: true }), "the declined quotation is listed").toBeVisible();
  await expect(page.getByText(q.live.number, { exact: true }), "a live quotation is not").toHaveCount(0);
});

test("🔴 Quotations 'Approved' asks for status=approved&outcome=live — a declined quotation is not 'approved' on this list", async ({ page }) => {
  const seen = listRequests(page, "/api/quotations");
  await page.goto("/quotations?status=approved", { waitUntil: "networkidle" });

  const sent = seen.at(-1)!;
  expect(sent.get("status")).toBe("approved");
  expect(sent.get("outcome"), "only the live ones").toBe("live");

  await expect(page.getByText(q.live.number, { exact: true }), "the live approved quotation is listed").toBeVisible();
  await expect(page.getByText(q.declined.number, { exact: true }), "the declined one is not").toHaveCount(0);
});

test("🔴 Purchase orders 'Approved' asks for status=approved&outcome=live — a cancelled order is not listed as approved", async ({ page }) => {
  const seen = listRequests(page, "/api/purchase-orders");
  await page.goto("/purchase-orders", { waitUntil: "networkidle" });
  const response = page.waitForResponse((r) => new URL(r.url()).pathname === "/api/purchase-orders" && new URL(r.url()).searchParams.get("outcome") === "live");
  await chooseFilter(page, "All", "Approved");
  expect((await response).status()).toBe(200);

  const sent = seen.at(-1)!;
  expect(sent.get("status")).toBe("approved");
  expect(sent.get("outcome")).toBe("live");

  await expect(page.getByText(po.live.number, { exact: true }), "the live approved order is listed").toBeVisible();
  await expect(page.getByText(po.cancelled.number, { exact: true }), "the cancelled one is not").toHaveCount(0);
});

/**
 * Both directions, against the DATABASE's own CHECKs rather than a copy of them:
 * every value a chip sends is one the column can hold (plus `live`, the
 * controller's name for `outcome IS NULL`); and every value the columns can hold
 * is either reachable from a chip or named here as waiting for its 19C item.
 */
test("every chip's parameters are values the columns can hold; the unreachable ones are named", async () => {
  async function allowed(table: string, column: string): Promise<Set<string>> {
    const { rows } = await db.query(
      `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conrelid = $1::regclass AND conname = $2`,
      [`public.${table}`, `${table}_${column}_check`],
    );
    expect(rows, `${table}_${column}_check exists`).toHaveLength(1);
    return new Set([...String(rows[0].def).matchAll(/'([a-z_]+)'::text/g)].map((m) => m[1]));
  }
  const cases: [string, readonly FilterOption[], string[]][] = [
    ["quotations", QUOTATION_FILTERS, ["closed"]],                // #28 adds its chip
    ["purchase_orders", PURCHASE_ORDER_FILTERS, ["cancelled", "closed"]], // #46 adds its chips
  ];
  for (const [table, options, waiting] of cases) {
    const status = await allowed(table, "status");
    const outcome = await allowed(table, "outcome");
    expect(status.size, `${table}: the status CHECK was read`).toBeGreaterThan(1);
    expect(outcome.size, `${table}: the outcome CHECK was read`).toBeGreaterThan(1);
    const reached = { status: new Set<string>(), outcome: new Set<string>() };
    for (const o of options) {
      if (o.value === "all" || o.derived) continue;
      const params = new URLSearchParams(listQuery(options, o.value));
      for (const [k, v] of params) {
        if (k === "status") { expect(status.has(v), `${table} '${o.value}' sends status=${v}`).toBe(true); reached.status.add(v); }
        else if (k === "outcome") { expect(v === "live" || outcome.has(v), `${table} '${o.value}' sends outcome=${v}`).toBe(true); reached.outcome.add(v); }
        else throw new Error(`${table} '${o.value}' sends an unknown parameter ${k}`);
      }
    }
    for (const v of status) expect(reached.status.has(v), `${table}: status '${v}' has a chip`).toBe(true);
    for (const v of outcome) expect(reached.outcome.has(v) || waiting.includes(v), `${table}: outcome '${v}' has a chip or is named as waiting`).toBe(true);
    for (const v of waiting) expect(reached.outcome.has(v), `${table}: '${v}' now has a chip — take it off the waiting list`).toBe(false);
  }
});
