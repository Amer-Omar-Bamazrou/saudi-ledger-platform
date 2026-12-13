/**
 * 🔴 19C B1 leftovers (batch 3, B4) — three lists read a yes/no filter AS WRITTEN: the customer picker's and the
 * supplier picker's `is_active`, and the transaction list's `is_manually_overridden`.
 *
 * Their controllers parsed the generated query schema directly, whose `coerce.boolean()` reads any non-empty string as
 * true — so `=false` filtered as TRUE: asking for the inactive customers answered the active ones. They now parse with
 * `parseListQuery` (its `booleans` and `integers`), as every other list does: `true` and `false` only, a whole-number
 * page, and anything else a 400 in both languages. The supplier picker was not in the report; the sweep of every
 * generated query schema with a boolean found it (the report is a sample, not an inventory).
 *
 * Asserted through the route, on a tenant of its own: each value's exact rows, present and absent, with the unfiltered
 * list showing both (so neither answer is vacuous); every bound.
 *
 * 🔴 WRITTEN RED FIRST: on the previous code `=false` answered the `=true` rows, `yes` was read as true, and a
 * fractional page reached the database.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PERMISSION_MATRIX, pool } from "@workspace/db";
import { primePermissionCache } from "../lib/rbac";
import { g04Harness } from "./helpers/g04Harness";

const url = process.env.DATABASE_URL;
const describeDb = !!url && !url.includes("placeholder") ? describe : describe.skip;
const PW = "list-boolean-filters-password-2026";

describeDb("19C B1 leftovers — yes/no filters read as written: customer and supplier pickers, transaction list", () => {
  const h = g04Harness("lbf");
  const id: Record<string, number> = {};
  const name = (k: string) => `LBF ${k}`;

  const ok = (res: { status: number; body: any; text: string }, what: string) => {
    expect(res.status, `${what}: ${res.text}`).toBeLessThan(300);
    return res.body;
  };
  const picker = async (path: string, query: string) => {
    const res = await h.api("admin", "GET", `${path}?${query}`);
    expect(res.status, res.text).toBe(200);
    return { names: (res.body.items as { name: string }[]).map((i) => i.name).sort(), total: res.body.page.total as number };
  };
  const transactions = async (query: string) => {
    const res = await h.api("admin", "GET", `/transactions?${query}`);
    expect(res.status, res.text).toBe(200);
    return { descriptions: (res.body.transactions as { description: string }[]).map((t) => t.description).sort(), total: res.body.total as number };
  };

  beforeAll(async () => {
    await h.cleanup();
    await h.start();
    primePermissionCache(PERMISSION_MATRIX);
    const orgId = await h.mkOrg("org");
    await h.mkCompany(orgId, "LBF Co", "311111111100003");
    await h.mkUser("admin", PW, orgId, "admin");
    expect(await h.login("admin", h.email("admin"), PW)).toBe(200);
    ok(await h.api("admin", "POST", "/customers", { name: name("Active Customer") }), "active customer");
    ok(await h.api("admin", "POST", "/customers", { name: name("Inactive Customer"), isActive: false }), "inactive customer");
    ok(await h.api("admin", "POST", "/vendors", { name: name("Active Supplier") }), "active supplier");
    ok(await h.api("admin", "POST", "/vendors", { name: name("Inactive Supplier"), isActive: false }), "inactive supplier");
    const bank = ok(await h.api("admin", "POST", "/bank-accounts", { name: "LBF Bank", bankName: "SNB", currency: "SAR", isDefault: true }), "bank").id;
    const acct = async (code: string) => (await pool.query(`SELECT id FROM categories WHERE organization_id = $1 AND system_code = $2`, [orgId, code])).rows[0].id as number;
    const rent = await acct("RENT_UTILITIES");
    for (const k of ["as recorded", "overridden"]) {
      id[k] = ok(await h.api("admin", "POST", "/transactions", { date: "2026-10-10", description: name(k), amount: 120, currency: "SAR", type: "debit", categoryId: rent, bankAccountId: bank }), k).id;
    }
    // a human changes the row's category: the override marker is set on this row only
    ok(await h.api("admin", "PATCH", `/transactions/${id.overridden}`, { categoryId: await acct("OFFICE_SUPPLIES") }), "override");
  }, 240_000);
  afterAll(async () => { await h.stop(); await h.cleanup(); });

  it("🔴 the customer picker: is_active=false is the inactive customers, =true the active ones; unfiltered shows both", async () => {
    expect(await picker("/customers/picker", "is_active=false")).toEqual({ names: [name("Inactive Customer")], total: 1 });
    expect(await picker("/customers/picker", "is_active=true")).toEqual({ names: [name("Active Customer")], total: 1 });
    expect(await picker("/customers/picker", "limit=200")).toEqual({ names: [name("Active Customer"), name("Inactive Customer")], total: 2 });
  });

  it("🔴 the supplier picker: is_active=false is the inactive suppliers, =true the active ones; unfiltered shows both", async () => {
    expect(await picker("/vendors/picker", "is_active=false")).toEqual({ names: [name("Inactive Supplier")], total: 1 });
    expect(await picker("/vendors/picker", "is_active=true")).toEqual({ names: [name("Active Supplier")], total: 1 });
    expect(await picker("/vendors/picker", "limit=200")).toEqual({ names: [name("Active Supplier"), name("Inactive Supplier")], total: 2 });
  });

  it("🔴 the transaction list: is_manually_overridden=false is the rows nobody overrode, =true the overridden one; unfiltered shows both", async () => {
    expect(await transactions("is_manually_overridden=false")).toEqual({ descriptions: [name("as recorded")], total: 1 });
    expect(await transactions("is_manually_overridden=true")).toEqual({ descriptions: [name("overridden")], total: 1 });
    expect(await transactions("limit=200")).toEqual({ descriptions: [name("as recorded"), name("overridden")], total: 2 });
  });

  it("🔴 every bound is enforced (400, both languages); the values the web sends still answer 200", async () => {
    for (const [path, query] of [
      ["/customers/picker", "is_active=yes"], ["/customers/picker", "is_active=1"], ["/customers/picker", "is_active=TRUE"], ["/customers/picker", "is_active="],
      ["/customers/picker", "is_active=true&is_active=false"], ["/customers/picker", "limit=1.5"], ["/customers/picker", "limit=0"], ["/customers/picker", "offset=-1"],
      ["/vendors/picker", "is_active=no"], ["/vendors/picker", "is_active=0"], ["/vendors/picker", "limit=2.5"], ["/vendors/picker", "residency=martian"],
      ["/transactions", "is_manually_overridden=yes"], ["/transactions", "is_manually_overridden=1"], ["/transactions", "is_manually_overridden="],
      ["/transactions", "category_id=1.5"], ["/transactions", "limit=2.5"], ["/transactions", "offset=0.5"], ["/transactions", "type=transfer"],
    ] as const) {
      const res = await h.api("admin", "GET", `${path}?${query}`);
      expect([path, query, res.status, typeof res.body?.error, typeof res.body?.errorAr], res.text).toEqual([path, query, 400, "string", "string"]);
      expect(String(res.body.errorAr)).toMatch(/[؀-ۿ]/);
    }
    for (const [path, query] of [
      ["/customers/picker", "is_active=true&limit=200"], ["/customers/picker", "search=LBF&offset=1"], ["/vendors/picker", "limit=200"],
      ["/vendors/picker", "is_active=true&residency=resident"], ["/transactions", "search=LBF&limit=50&offset=0"], ["/transactions", "type=debit&limit=50"],
    ] as const) {
      expect([path, query, (await h.api("admin", "GET", `${path}?${query}`)).status]).toEqual([path, query, 200]);
    }
  });
});
