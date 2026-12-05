/**
 * 🔴 19C D-A — THE SEARCH RULE (owner-approved product decision, 2026-12-05), and THE SEAM every list search uses.
 *
 * The rule (`@workspace/shared` `search.ts`): fold أ/إ/آ→ا, ة→ه, ى→ي and ٠–٩→0–9; remove the diacritics U+064B–U+0652
 * and the tatweel U+0640; escape `\` `%` `_`; trim. Only the comparison and the user's term are folded — never a stored
 * value. The SQL twin (`repositories/search.ts` `foldedSql`) is `translate(<column>, FROM, TO)` over the same strings.
 *
 * What this proves, each through the product's own routes on a tenant of its own:
 * - every letter variant, both directions; diacritics; tatweel; Arabic-Indic digits; mixed Arabic and English;
 * - `%` and `_` are literal;
 * - the Arabic name (`name_ar`) is searched wherever a party has one;
 * - every search site uses the seam (customers, suppliers — list, picker and name match — employees, products, bank
 *   lines, bills held for evidence, expenses);
 * - stored values are unchanged after searching, byte for byte, and the API answers with the original spelling;
 * - the SQL twin equals the TypeScript fold, string for string, over Postgres;
 * - mechanically: no `ILIKE` in the API outside the seam, and no second wildcard escaper anywhere.
 * Presence, absence and movement: each search names exactly the rows it finds, a term none of them has finds none, and
 * a row added later is found by the same term.
 *
 * 🔴 WRITTEN RED FIRST: on main 77108d0d the variant, diacritic, tatweel, digit, `name_ar` and wildcard cases failed
 * (raw `ILIKE '%term%'` on `name` only), as did the sweep (nine raw `ILIKE` lines and a private escaper).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { db, pool, PERMISSION_MATRIX } from "@workspace/db";
import { normalizeDigits, normaliseSearchText, searchPattern, SEARCH_FOLD_FROM, SEARCH_FOLD_TO } from "@workspace/shared";
import { primePermissionCache } from "../lib/rbac";
import { foldedSql } from "../repositories/search";
import { g04Harness } from "./helpers/g04Harness";

const url = process.env.DATABASE_URL;
const describeDb = !!url && !url.includes("placeholder") ? describe : describe.skip;
const REPO = join(__dirname, "..", "..", "..", "..");

/** A corpus holding every folded character, every diacritic, the tatweel, every digit, and mixed text. */
const CORPUS = [
  "", "Alpha", "ALPHA beta", "أحمد", "إبراهيم", "آمنة", "مؤسسة النور", "مصطفى", "على", "علي", "مُحَمَّد", "محـــمد",
  "ٌٍَُِّْ ً", "ـــ", "٠١٢٣٤٥٦٧٨٩", "INV-٠٠٤٢", "شركة Alpha للتجارة", "100% Pure_Water \\ back", "ؤ ئ ء لا",
  [...SEARCH_FOLD_FROM].join(" "), SEARCH_FOLD_FROM, SEARCH_FOLD_TO,
];

describe("D-A — the rule (unit)", () => {
  it("folds each letter variant, both directions, and leaves every other letter alone", () => {
    expect(normaliseSearchText("أإآ")).toBe("ااا");
    expect(normaliseSearchText("مؤسسة")).toBe("مؤسسه");
    expect(normaliseSearchText("مصطفى")).toBe("مصطفي");
    expect(normaliseSearchText("احمد")).toBe(normaliseSearchText("أحمد"));
    expect(normaliseSearchText("على")).toBe("علي"); // the accepted trade-off
    expect(normaliseSearchText("ؤ ئ ء لا")).toBe("ؤ ئ ء لا"); // not in the decision, so not folded
    expect(normaliseSearchText("Alpha")).toBe("Alpha"); // Latin case is ILIKE's
  });
  it("removes the diacritics and the tatweel", () => {
    expect(normaliseSearchText("مُحَمَّد")).toBe("محمد");
    expect(normaliseSearchText("محـــمد")).toBe("محمد");
    for (let c = 0x064b; c <= 0x0652; c++) expect(normaliseSearchText(`ب${String.fromCharCode(c)}ت`)).toBe("بت");
  });
  it("folds the Arabic-Indic digits exactly as the one digit normaliser does", () => {
    expect(normaliseSearchText("٠١٢٣٤٥٦٧٨٩")).toBe("0123456789");
    expect(normaliseSearchText("٠١٢٣٤٥٦٧٨٩")).toBe(normalizeDigits("٠١٢٣٤٥٦٧٨٩"));
    expect(normaliseSearchText("INV-٠٠٤٢")).toBe("INV-0042");
  });
  it("the pattern: folded, trimmed, wildcards literal; blank after folding filters nothing", () => {
    expect(searchPattern("  أحمد ")).toBe("%احمد%");
    expect(searchPattern("100%")).toBe("%100\\%%");
    expect(searchPattern("Pure_")).toBe("%Pure\\_%");
    expect(searchPattern("a\\b")).toBe("%a\\\\b%");
    for (const blank of [undefined, null, "", "   ", "ُ", "ـ"]) expect(searchPattern(blank)).toBeNull();
  });
  it("the table: each removed character has no partner, and no character is listed twice", () => {
    expect(SEARCH_FOLD_FROM.length - SEARCH_FOLD_TO.length).toBe(9); // 8 diacritics + the tatweel
    expect(new Set(SEARCH_FOLD_FROM).size).toBe(SEARCH_FOLD_FROM.length);
  });
});

// ── The sweep: nothing in the API searches around the seam, and nothing escapes wildcards a second way ─────────────
function walk(dir: string, out: string[] = []): string[] {
  for (const e of readdirSync(join(REPO, dir), { withFileTypes: true })) {
    const rel = `${dir}/${e.name}`;
    if (e.isDirectory()) { if (!["node_modules", "generated", "tests"].includes(e.name)) walk(rel, out); }
    else if (/\.(ts|tsx)$/.test(e.name) && !/\.(test|spec)\.tsx?$/.test(e.name) && !e.name.endsWith(".d.ts")) out.push(rel);
  }
  return out;
}
const code = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
/** A search written around the seam: `ILIKE` in SQL, or drizzle's `ilike(` / `notIlike(`. */
const RAW_SEARCH = /\bILIKE\b|\b(?:not)?[iI]like\s*\(/;
/** A wildcard escaper: a replace over a character class holding both `%` and `_`. */
const ESCAPER = /\.replace\(\s*\/\[[^\]]*%[^\]]*_[^\]]*\]|\.replace\(\s*\/\[[^\]]*_[^\]]*%[^\]]*\]/;
const SEAM = "apps/api/src/repositories/search.ts";
const RULE = "packages/shared/src/search.ts";

function sweepFindings(files: Array<[string, string]>): string[] {
  const out: string[] = [];
  for (const [path, text] of files) {
    const c = code(text);
    if (path.startsWith("apps/api/src/") && path !== SEAM && RAW_SEARCH.test(c)) out.push(`${path}: searches around the seam`);
    if (path !== RULE && ESCAPER.test(c)) out.push(`${path}: escapes wildcards itself`);
  }
  return out;
}

describe("D-A — the seam is the only way in (mechanical)", () => {
  it("the detectors see a planted copy, and pass the compliant shape", () => {
    expect(sweepFindings([
      ["apps/api/src/repositories/x.ts", "conds.push(sql`${t.name} ILIKE ${like}`);"],
      ["apps/api/src/repositories/y.ts", "conditions.push(ilike(t.name, `%${q}%`));"],
      ["apps/web/src/lib/z.ts", "const like = `%${s.replace(/[\\\\%_]/g, (c) => `\\\\${c}`)}%`;"],
      ["apps/api/src/repositories/ok.ts", "// ILIKE is the seam's\nconst m = searchMatches(q, t.name, t.nameAr);"],
      [SEAM, "sql`${foldedSql(c)} ILIKE ${pattern}`"],
    ])).toEqual([
      "apps/api/src/repositories/x.ts: searches around the seam",
      "apps/api/src/repositories/y.ts: searches around the seam",
      "apps/web/src/lib/z.ts: escapes wildcards itself",
    ]);
  });

  it("🔴 no search in the API is written around the seam, and no second escaper exists", () => {
    const files = ["apps/api/src", "apps/web/src", "packages/shared/src"].flatMap((d) => walk(d));
    expect(files).toContain(SEAM);
    expect(files).toContain("apps/api/src/repositories/customers.repository.ts");
    expect(sweepFindings(files.map((f) => [f, readFileSync(join(REPO, f), "utf8")]))).toEqual([]);
  });

  it("every search site calls the seam (the inventory: 9 lines at main 77108d0d → 8 calls in 6 repositories)", () => {
    const calls = (f: string) => (code(readFileSync(join(REPO, "apps/api/src/repositories", f), "utf8")).match(/\bsearchMatches\(/g) ?? []).length;
    expect({
      customers: calls("customers.repository.ts"), employees: calls("employees.repository.ts"), products: calls("products.repository.ts"),
      transactions: calls("transactions.repository.ts"), vendors: calls("vendors.repository.ts"), bills: calls("bills.repository.ts"),
    }).toEqual({ customers: 1, employees: 1, products: 1, transactions: 1, vendors: 2, bills: 2 });
  });
});

describeDb("D-A — through the routes, on a tenant of its own", () => {
  const h = g04Harness("dasearch");
  const PW = "d-a-search-password-2026";
  let orgId = "", companyId = "", userId = 0;
  const C = {
    ahmad: "أحمد سالم", ibrahim: "إبراهيم ناصر", amna: "آمنة خالد", muassasa: "مؤسسة النور", mustafa: "مصطفى كمال",
    ahmadPlain: "احمد فهد", muhDiac: "مُحَمَّد يوسف", muhPlain: "محمد رامي", muhTatweel: "محـــمد زكي",
    mixed: "شركة Alpha للتجارة", pct: "100% Pure", pct2: "100 Pure", und: "Pure_Water", und2: "PureXWater",
    noor: "Noor Trading", digits: "Client 0042",
  } as const;
  const NOOR_AR = "النور";
  const ids: Record<string, number> = {};

  const ok = (r: { status: number; body: any; text: string }, what: string) => {
    expect(r.status, `${what}: ${r.text}`).toBeLessThan(300);
    return r.body;
  };
  const names = (r: { status: number; body: any; text: string }) => {
    expect(r.status, r.text).toBe(200);
    expect(r.body.page.total, "the set-wide total is the rows' count").toBe(r.body.items.length);
    return new Set<string>(r.body.items.map((i: any) => i.name));
  };
  const customers = async (q: string) => names(await h.api("admin", "GET", `/customers?search=${encodeURIComponent(q)}&limit=100`));
  const stored = async () => (await pool.query(
    `SELECT id, name, name_ar FROM customers WHERE organization_id = $1 ORDER BY id`, [orgId])).rows as Array<{ id: number; name: string; name_ar: string | null }>;

  beforeAll(async () => {
    await h.cleanup();
    await h.start();
    primePermissionCache(PERMISSION_MATRIX);
    orgId = await h.mkOrg("org");
    companyId = await h.mkCompany(orgId, "Search Co", "312345678900003");
    userId = await h.mkUser("admin", PW, orgId, "admin");
    expect(await h.login("admin", h.email("admin"), PW)).toBe(200);
    for (const [k, name] of Object.entries(C)) {
      ids[k] = ok(await h.api("admin", "POST", "/customers", k === "noor" ? { name, nameAr: NOOR_AR } : { name }), `customer ${k}`).id;
    }
  }, 120_000);
  afterAll(async () => { await h.stop(); await h.cleanup(); });

  it("each letter variant, in both directions", async () => {
    expect(await customers("احمد")).toEqual(new Set([C.ahmad, C.ahmadPlain]));
    expect(await customers("أحمد")).toEqual(new Set([C.ahmad, C.ahmadPlain]));
    expect(await customers("ابراهيم")).toEqual(new Set([C.ibrahim]));
    expect(await customers("امنة")).toEqual(new Set([C.amna]));
    expect(await customers("آمنه")).toEqual(new Set([C.amna]));
    expect(await customers("مؤسسه")).toEqual(new Set([C.muassasa]));
    expect(await customers("مصطفي")).toEqual(new Set([C.mustafa]));
  });

  it("diacritics and the tatweel, on either side", async () => {
    const three = new Set([C.muhDiac, C.muhPlain, C.muhTatweel]);
    expect(await customers("محمد")).toEqual(three);
    expect(await customers("مُحَمَّد")).toEqual(three);
    expect(await customers("محـمد")).toEqual(three);
  });

  it("Arabic-Indic digits find the Western digits stored", async () => {
    expect(await customers("٠٠٤٢")).toEqual(new Set([C.digits]));
    expect(await customers("0042")).toEqual(new Set([C.digits]));
  });

  it("mixed Arabic and English text", async () => {
    expect(await customers("alpha")).toEqual(new Set([C.mixed]));
    expect(await customers("شركه")).toEqual(new Set([C.mixed]));
    expect(await customers("للتجاره")).toEqual(new Set([C.mixed]));
  });

  it("% and _ are literal, never wildcards", async () => {
    expect(await customers("100%")).toEqual(new Set([C.pct]));
    expect(await customers("%")).toEqual(new Set([C.pct]));
    expect(await customers("Pure_")).toEqual(new Set([C.und]));
    expect(await customers("_")).toEqual(new Set([C.und]));
  });

  it("the Arabic name is searched", async () => {
    expect(await customers("النور")).toEqual(new Set([C.muassasa, C.noor]));
    const picker = await h.api("admin", "GET", `/customers/picker?search=${encodeURIComponent("النور")}&limit=100`);
    expect(new Set(picker.body.items.map((i: any) => i.name))).toEqual(new Set([C.muassasa, C.noor]));
  });

  it("absence, a blank term, and movement", async () => {
    expect(await customers("زهرة")).toEqual(new Set());
    expect((await customers("ُ")).size, "a term of diacritics only is blank: no filter").toBe(Object.keys(C).length);
    ok(await h.api("admin", "POST", "/customers", { name: "أحمد الجديد" }), "a later customer");
    expect(await customers("احمد")).toEqual(new Set([C.ahmad, C.ahmadPlain, "أحمد الجديد"]));
  });

  it("🔴 stored values are unchanged by searching, byte for byte, and the answer carries the original spelling", async () => {
    const before = await stored();
    for (const q of ["احمد", "مُحَمَّد", "٠٠٤٢", "النور", "100%", "محـمد"]) await customers(q);
    const after = await stored();
    expect(after).toEqual(before);
    for (const [k, sent] of Object.entries(C)) {
      const row = after.find((r) => r.id === ids[k])!;
      expect(Buffer.from(row.name, "utf8").equals(Buffer.from(sent, "utf8")), `${k}: stored as sent`).toBe(true);
    }
    expect(after.find((r) => r.name === C.noor)!.name_ar).toBe(NOOR_AR);
    const r = await h.api("admin", "GET", `/customers?search=${encodeURIComponent("احمد")}&limit=100`);
    expect(r.body.items.map((i: any) => i.name)).toContain(C.ahmad); // «أحمد», never the folded «احمد سالم»
    expect(r.body.items.map((i: any) => i.name)).not.toContain(normaliseSearchText(C.ahmad));
    const diac = await h.api("admin", "GET", `/customers?search=${encodeURIComponent("محمد")}&limit=100`);
    expect(diac.body.items.map((i: any) => i.name)).toContain(C.muhDiac);
  });

  it("suppliers: the list, the picker and the name match all fold, and search the Arabic name", async () => {
    const amal = ok(await h.api("admin", "POST", "/vendors", { name: "مؤسسة الأمل", nameAr: "الأمل للتوريدات" }), "vendor").id as number;
    ok(await h.api("admin", "POST", "/vendors", { name: "Sky Supplies" }), "other vendor");
    const list = await h.api("admin", "GET", `/vendors?search=${encodeURIComponent("مؤسسه الامل")}&limit=100`);
    expect(list.body.items.map((v: any) => v.id)).toEqual([amal]);
    const byAr = await h.api("admin", "GET", `/vendors?search=${encodeURIComponent("للتوريدات")}&limit=100`);
    expect(byAr.body.items.map((v: any) => v.id)).toEqual([amal]);
    const picker = await h.api("admin", "GET", `/vendors/picker?search=${encodeURIComponent("الامل")}&limit=100`);
    expect(picker.body.items.map((v: any) => v.id)).toEqual([amal]);
    const match = ok(await h.api("admin", "POST", "/vendors/match", { vendorName: "مؤسسه" }), "match");
    expect(match.suggestions.map((v: any) => v.id)).toEqual([amal]);
    expect(match.suggestions[0].name).toBe("مؤسسة الأمل");
  });

  it("employees and products fold, and search the Arabic name", async () => {
    const emp = ok(await h.api("admin", "POST", "/employees", {
      employeeNumber: "DA-E1", name: "Ahmad Employee", nameAr: "أحمد الموظف", jobTitle: "Clerk", department: "Ops", nationality: "SA",
      gosiRegime: "law_1421h", gosiRegimeBasis: "certificate", nationalId: "1022334466", basicSalary: 4000, housingAllowance: 1000,
      transportAllowance: 300, joiningDate: "2025-01-01",
    }), "employee").id as number;
    const e = await h.api("admin", "GET", `/employees?search=${encodeURIComponent("احمد الموظف")}&limit=100`);
    expect(e.body.items.map((x: any) => x.id)).toEqual([emp]);
    const prod = ok(await h.api("admin", "POST", "/products", { name: "قلم أزرق", nameAr: "قلم حبر", code: "DA-P1", type: "product", unitPrice: 10, currency: "SAR" }), "product").id as number;
    ok(await h.api("admin", "POST", "/products", { name: "Notebook", code: "DA-P2", type: "product", unitPrice: 5, currency: "SAR" }), "other product");
    const p = await h.api("admin", "GET", `/products?search=${encodeURIComponent("قلم ازرق")}&limit=100`);
    expect(p.body.items.map((x: any) => x.id)).toEqual([prod]);
    const pAr = await h.api("admin", "GET", `/products?search=${encodeURIComponent("حبر")}&limit=100`);
    expect(pAr.body.items.map((x: any) => x.id)).toEqual([prod]);
  });

  it("bank lines, bills held for evidence and expenses fold too (number, reference and the supplier's Arabic name)", async () => {
    const bank = ok(await h.api("admin", "POST", "/bank-accounts", { name: "DA Bank", bankName: "SNB", currency: "SAR", isDefault: true }), "bank").id as number;
    const txn = ok(await h.api("admin", "POST", "/transactions", { date: "2026-11-10", description: "تحويل إلى مؤسسة الأمل", amount: 50, currency: "SAR", type: "debit", bankAccountId: bank }), "txn").id as number;
    ok(await h.api("admin", "POST", "/transactions", { date: "2026-11-10", description: "Card fee", amount: 5, currency: "SAR", type: "debit", bankAccountId: bank }), "other txn");
    const t = await h.api("admin", "GET", `/transactions?search=${encodeURIComponent("الي مؤسسه")}&limit=100`);
    expect(t.status, t.text).toBe(200);
    expect((t.body.items ?? t.body.transactions ?? t.body).map((x: any) => x.id)).toEqual([txn]);

    const vendor = ok(await h.api("admin", "POST", "/vendors", { name: "مؤسسة الرواد", nameAr: "الرواد للمقاولات" }), "vendor").id as number;
    const bill = ok(await h.api("admin", "POST", "/bills", { supplierDocumentKind: "tax_invoice", vendorReference: "SUP-0077", billNumber: "B-0077", date: "2026-11-11", dueDate: "2026-11-30", vendorId: vendor, items: [{ description: "Works", quantity: 1, unitPrice: 100, vatRate: 15 }] }), "bill").id as number;
    const held = async (q: string) => {
      const r = await h.api("admin", "GET", `/bills/vat-evidence?q=${encodeURIComponent(q)}&limit=100`);
      expect(r.status, r.text).toBe(200);
      return r.body.items.map((x: any) => x.id);
    };
    expect(await held("B-٠٠٧٧")).toEqual([bill]);
    expect(await held("sup-٠٠٧٧")).toEqual([bill]);
    expect(await held("للمقاولات")).toEqual([bill]); // the supplier's Arabic name
    expect(await held("مؤسسه الرواد")).toEqual([bill]);
    expect(await held("زهرة")).toEqual([]);

    const exp = ok(await h.api("admin", "POST", "/bills", { supplierDocumentKind: "tax_invoice", vendorReference: "EXP-0091", billNumber: "E-0091", date: "2026-11-12", dueDate: "2026-11-12", vendorId: vendor, recordedAsExpense: true, expensePaidFromBankAccountId: bank, expensePaidAt: "2026-11-12", items: [{ description: "Fuel", quantity: 1, unitPrice: 40, vatRate: 15 }] }), "expense").id as number;
    const expenses = async (q: string) => {
      const r = await h.api("admin", "GET", `/expenses?q=${encodeURIComponent(q)}&limit=100`);
      expect(r.status, r.text).toBe(200);
      return r.body.items.map((x: any) => x.id);
    };
    expect(await expenses("E-٠٠٩١")).toEqual([exp]);
    expect(await expenses("للمقاولات")).toEqual([exp]);
    expect(await expenses("زهرة")).toEqual([]);
  });

  it("🔴 the SQL twin equals the TypeScript fold, string for string, over Postgres (the seam's own expression)", async () => {
    const out = await h.inTenant(orgId, companyId, userId, async () => {
      const got: string[] = [];
      for (const s of CORPUS) {
        const res: any = await db.execute(sql`SELECT ${foldedSql(sql`${s}::text`)} AS t`);
        got.push((res.rows ?? res)[0].t);
      }
      return got;
    });
    expect(out).toEqual(CORPUS.map(normaliseSearchText));
    // A planted difference is visible: the corpus is not trivially unchanged by the fold.
    expect(CORPUS.filter((s) => normaliseSearchText(s) !== s).length).toBeGreaterThan(10);
  });
});
