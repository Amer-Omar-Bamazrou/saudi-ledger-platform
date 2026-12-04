/**
 * 🔴 19C B4 (#21, #57) — A PARTY WITH HISTORY IS NEVER DELETED (owner, 2026-12-04; live defects 2 and 3 of the 19C audit).
 *
 * Classification: an ACCOUNTING / INTERNAL-CONTROL requirement. The bank-detail change history is the dual-control
 * record (DR-23; 19B S3); no Saudi regulation prescribes this workflow.
 *
 *  - Deleting a customer, a supplier, an employee or a company bank account that has documents, postings or IBAN-change
 *    history is refused with a 409 that names what holds the record, in both languages, and offers the step that
 *    exists (`nextStep: "mark_inactive"`). Every history row is still there afterwards (counted before and after).
 *  - The movement half: a party with nothing attached still deletes.
 *  - At the write boundary: the IBAN-change history's keys are RESTRICT (0178), so the DATABASE refuses the delete on
 *    every path, not only the service's. Any delete the database refuses for a key answers a readable 409, never a 500.
 *  - One definition of "what holds a party": `PARTY_HOLDERS` equals the foreign keys the database has, both ways.
 * DB-backed parts skip on the placeholder.
 */
process.env.PORT ??= "3253";
process.env.SESSION_SECRET ??= "party-delete-history-0000000000001";
process.env.CORS_ALLOWED_ORIGINS ??= "http://localhost:5173";

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PERMISSION_MATRIX, pool } from "@workspace/db";
import { primePermissionCache } from "../lib/rbac";
import { translateDbRefusal } from "../lib/dbRefusals";
import { PARTY_FK_EXCLUDED, PARTY_HOLDERS, PARTY_TABLE, type Party } from "../repositories/partyUsage.repository";
import { g04Harness } from "./helpers/g04Harness";

const ARABIC = /[؀-ۿ]/;
const IBAN = "SA0380000000608010167519";
const IBAN2 = "SA4420000001234567891234";

describe("19C B4 — a delete the database refuses for a key reads as a 409, never a 500 (pure)", () => {
  it("🔴 the DELETE side of 23503 maps to 409 `record_in_use`, in both languages, naming no table in the sentence", () => {
    const raw = Object.assign(new Error("x"), {
      code: "23503",
      message: 'update or delete on table "vendors" violates foreign key constraint "bills_vendor_id_vendors_id_fk" on table "bills"',
    });
    const r = translateDbRefusal(raw);
    expect(r).toMatchObject({ status: 409, body: { code: "record_in_use" } });
    expect(r!.body.errorAr).toMatch(ARABIC);
    expect(r!.body.error).not.toContain("bills");
  });

  it("the INSERT side keeps its own answer (a foreign or missing reference is 422, not 409)", () => {
    const raw = Object.assign(new Error("x"), { code: "23503", constraint: "no_such_constraint_name", message: 'insert or update on table "bills" violates foreign key constraint "no_such_constraint_name"' });
    expect(translateDbRefusal(raw)?.body.code).not.toBe("record_in_use");
  });
});

const url = process.env.DATABASE_URL;
const describeDb = !!url && !url.includes("placeholder") ? describe : describe.skip;
const PW = "party-delete-history-password-26";
const h = g04Harness("pdh");

describeDb("19C B4 — a party with history is refused by name and keeps its history; a bare party still deletes", () => {
  let orgId = "";
  const ok = (r: { status: number; text: string; body: any }, status = 201) => { expect(r.status, r.text).toBe(status); return r.body; };
  const count = async (table: string, column: string, id: number) => Number((await pool.query(`SELECT count(*)::int AS n FROM ${table} WHERE ${column} = $1`, [id])).rows[0].n);
  const refused = (r: { status: number; text: string; body: any }, code: string) => {
    expect([r.status, r.body?.code], r.text).toEqual([409, code]);
    expect(r.body.nextStep).toBe("mark_inactive");
    expect(r.body.errorAr, r.text).toMatch(ARABIC);
    expect(Array.isArray(r.body.holders) && r.body.holders.length > 0, r.text).toBe(true);
  };
  const employee = (n: string, iban?: string) => ({
    employeeNumber: `PDH-${n}`, name: `PDH Employee ${n}`, jobTitle: "Clerk", department: "Finance", nationality: "SA", gosiRegime: "law_1421h",
    gosiRegimeBasis: "certificate", nationalId: `10${n.padStart(8, "0")}`, basicSalary: 5000, housingAllowance: 1250, transportAllowance: 400, joiningDate: "2025-01-01",
    ...(iban ? { iban } : {}),
  });

  beforeAll(async () => {
    await h.cleanup();
    await h.start();
    primePermissionCache(PERMISSION_MATRIX);
    orgId = await h.mkOrg("org");
    await h.mkCompany(orgId, "PDH Co", "319898989899047");
    await h.mkUser("admin", PW, orgId, "admin");
    // a second admin: a company bank account's IBAN change is HELD only where two admins exist (dual control, DR-23)
    await h.mkUser("admin2", PW, orgId, "admin");
    expect(await h.login("admin", h.email("admin"), PW)).toBe(200);
  }, 180_000);
  afterAll(async () => { primePermissionCache(PERMISSION_MATRIX); await h.stop(); await h.cleanup(); });

  it("🔴 a supplier with IBAN-change history (written at creation): 409 `vendor_in_use`, and the history is still there", async () => {
    const v = ok(await h.api("admin", "POST", "/vendors", { name: "PDH Supplier With IBAN", iban: IBAN }));
    const before = await count("bank_detail_change_requests", "vendor_id", v.id);
    expect(before).toBeGreaterThan(0);
    refused(await h.api("admin", "DELETE", `/vendors/${v.id}`), "vendor_in_use");
    expect(await count("bank_detail_change_requests", "vendor_id", v.id)).toBe(before);
    ok(await h.api("admin", "GET", `/vendors/${v.id}`), 200);
  });

  it("🔴 an employee with IBAN-change history: 409 `employee_in_use`, and the history is still there", async () => {
    const e = ok(await h.api("admin", "POST", "/employees", employee("1", IBAN)));
    const before = await count("bank_detail_change_requests", "employee_id", e.id);
    expect(before).toBeGreaterThan(0);
    refused(await h.api("admin", "DELETE", `/employees/${e.id}`), "employee_in_use");
    expect(await count("bank_detail_change_requests", "employee_id", e.id)).toBe(before);
  });

  it("🔴 a company bank account with IBAN-change history: 409 `bank_account_in_use`, and the history is still there", async () => {
    const b = ok(await h.api("admin", "POST", "/bank-accounts", { name: "PDH Ops", bankName: "SNB", currency: "SAR", iban: IBAN }));
    ok(await h.api("admin", "PATCH", `/bank-accounts/${b.id}`, { iban: IBAN2 }), 200);
    const before = await count("bank_detail_change_requests", "bank_account_id", b.id);
    expect(before).toBeGreaterThan(0);
    refused(await h.api("admin", "DELETE", `/bank-accounts/${b.id}`), "bank_account_in_use");
    expect(await count("bank_detail_change_requests", "bank_account_id", b.id)).toBe(before);
  });

  it("🔴 a customer with a document: 409 `customer_in_use`, and the document is still there", async () => {
    const c = ok(await h.api("admin", "POST", "/customers", { name: "PDH Customer With Invoice" }));
    ok(await h.api("admin", "POST", "/invoices", { date: "2026-10-05", dueDate: "2026-10-31", customerId: c.id, items: [{ description: "PDH", quantity: 1, unitPrice: 100, vatRate: 15 }] }));
    const before = await count("invoices", "customer_id", c.id);
    expect(before).toBe(1);
    refused(await h.api("admin", "DELETE", `/customers/${c.id}`), "customer_in_use");
    expect(await count("invoices", "customer_id", c.id)).toBe(before);
  });

  it("🔴 the movement half: a customer, a supplier, an employee and a bank account with nothing attached still delete", async () => {
    const c = ok(await h.api("admin", "POST", "/customers", { name: "PDH Bare Customer" }));
    const v = ok(await h.api("admin", "POST", "/vendors", { name: "PDH Bare Supplier" }));
    const e = ok(await h.api("admin", "POST", "/employees", employee("2")));
    const b = ok(await h.api("admin", "POST", "/bank-accounts", { name: "PDH Bare Bank", bankName: "SNB", currency: "SAR" }));
    for (const [path, id] of [["/customers", c.id], ["/vendors", v.id], ["/employees", e.id], ["/bank-accounts", b.id]] as const) {
      const r = await h.api("admin", "DELETE", `${path}/${id}`);
      expect([path, r.status], r.text).toEqual([path, 204]);
      expect([path, (await h.api("admin", "GET", `${path}/${id}`)).status]).toEqual([path, 404]);
    }
  });

  it("🔴 at the write boundary: the database itself refuses to delete a party whose IBAN-change history exists (RESTRICT, 0178)", async () => {
    const v = ok(await h.api("admin", "POST", "/vendors", { name: "PDH Supplier For The Key", iban: IBAN }));
    const before = await count("bank_detail_change_requests", "vendor_id", v.id);
    const err = await pool.query(`DELETE FROM vendors WHERE id = $1`, [v.id]).then(() => null, (e: { code?: string }) => e);
    expect(err?.code).toBe("23503");
    expect(await count("bank_detail_change_requests", "vendor_id", v.id)).toBe(before);
  });

  it("🔴 one definition of what holds a party: PARTY_HOLDERS equals the database's foreign keys to each party, both ways", async () => {
    const parties = Object.keys(PARTY_TABLE) as Party[];
    for (const party of parties) {
      const fks = (await pool.query(
        `SELECT child.relname AS t, a.attname AS c FROM pg_constraint k JOIN pg_class child ON child.oid = k.conrelid JOIN pg_class parent ON parent.oid = k.confrelid
           JOIN pg_attribute a ON a.attrelid = k.conrelid AND a.attnum = ANY(k.conkey)
          WHERE k.contype = 'f' AND parent.relname = $1 AND a.attname <> 'organization_id'`, [PARTY_TABLE[party]],
      )).rows.map((r) => `${r.t}.${r.c}`);
      const excluded = new Set(PARTY_FK_EXCLUDED[party].map((x) => `${x.table}.${x.column}`));
      const mapped = new Set(PARTY_HOLDERS[party].flatMap((x) => x.columns.map((c) => `${x.table}.${c}`)));
      expect(fks.length).toBeGreaterThan(0);
      expect([party, fks.filter((k) => !excluded.has(k) && !mapped.has(k)).sort()], "a key nobody names").toEqual([party, []]);
      expect([party, [...mapped].filter((k) => !fks.includes(k)).sort()], "a holder with no key").toEqual([party, []]);
      expect([party, [...excluded].filter((k) => !fks.includes(k)).sort()], "an exclusion with no key").toEqual([party, []]);
    }
  });
});
