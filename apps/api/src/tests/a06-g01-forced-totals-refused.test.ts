/**
 * 🔴 A06-G01 (owner, 2026-12-09: "JUMPS THE QUEUE, refusal only"; ACCOUNTING / INTERNAL CONTROL) — `force` no longer
 * overrides TOTALS_MISMATCH, for bills and expenses alike.
 *
 * Before: an approver could approve a bill whose typed total disagreed with its subtotal + VAT by sending
 * `force: true`. The entry then credited AP with the COMPUTED total, while what the bill owes is read from its STORED
 * total (`billPosition` BILL_OUTSTANDING_TEXT). So every forced bill disagreed with its own ledger, and paying it left a
 * residue in AP; an EXPENSE, which pays itself in the same act (Phase 13C), left the residue at once while it read
 * "Paid". Whether `force` should exist at all is G13/DR-35, open with the accountant; until it is answered the
 * mismatch is refused and the user corrects the amounts. The INVALID_VAT_NUMBER override is unchanged.
 *
 * Presence, absence and movement: a forced approval of a mismatched expense and of a mismatched bill are refused and
 * leave nothing — no entry, no payment, no override record, AP for the supplier untouched; the same documents with
 * their amounts corrected then post, and AP equals what the bill owes (the figure moves, and agrees).
 *
 * 🔴 WRITTEN RED FIRST: on the previous code each forced approval posted; the failure message prints the supplier's AP
 * in the GL against what billPosition says is owed. DB-backed (sl_test / CI / scratch).
 */
process.env.PORT ??= "3396";
process.env.SESSION_SECRET ??= "a06-g01-forced-totals-refused-0000001";
process.env.CORS_ALLOWED_ORIGINS ??= "http://localhost:5173";

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { pool } from "@workspace/db";
import { g04Harness } from "./helpers/g04Harness";
import { BILL_OUTSTANDING_TEXT } from "../repositories/billPosition";

const url = process.env.DATABASE_URL;
const REAL_DB = !!url && !url.includes("placeholder");
const describeMaybe = REAL_DB ? describe : describe.skip;
const PW = "A06G01ForcedTotalsPw1!";
const DATE = "2026-10-01";

describeMaybe("A06-G01 — force no longer overrides TOTALS_MISMATCH (bills and expenses)", () => {
  const h = g04Harness("a06g01");
  let orgId = "", vendorA = 0, vendorB = 0, vendorC = 0, vendorD = 0, bankId = 0;

  /** The supplier's AP in the GL (credit − debit over the lines naming it), what billPosition says the bill owes, and what exists. */
  const stateOf = async (billId: number, vendorId: number) => {
    const ap = Number((await pool.query(
      `SELECT coalesce(sum(l.credit_amount - l.debit_amount), 0)::text v FROM journal_entry_lines l
         JOIN journal_entries e ON e.id = l.journal_entry_id JOIN categories c ON c.id = l.account_id
        WHERE e.organization_id = $1 AND c.system_code = 'AP' AND l.vendor_id = $2 AND e.status IN ('posted','reversed')`, [orgId, vendorId])).rows[0].v);
    const b = (await pool.query(
      `SELECT b.status, b.total::text AS total, coalesce(b.paid_amount, 0)::text AS paid, ${BILL_OUTSTANDING_TEXT("b")}::text AS owed FROM bills b WHERE b.id = $1`, [billId])).rows[0];
    const entries = Number((await pool.query(`SELECT count(*)::int n FROM journal_entries WHERE organization_id = $1 AND source_type = 'bill' AND source_id = $2`, [orgId, billId])).rows[0].n);
    const payments = Number((await pool.query(`SELECT count(*)::int n FROM bill_payments WHERE bill_id = $1`, [billId])).rows[0].n);
    const overrides = Number((await pool.query(
      `SELECT count(*)::int n FROM audit_logs WHERE organization_id = $1 AND entity_type = 'bill' AND entity_id = $2 AND action = 'force_override'`, [orgId, String(billId)])).rows[0].n);
    return { status: b.status as string, total: Number(b.total), paid: Number(b.paid), owed: Number(b.owed), apInGl: ap, entries, payments, overrides };
  };

  const create = async (vendorId: number, no: string, header: { subtotal: number; vatAmount: number; total: number }, expense: boolean) => {
    const r = await h.api("admin", "POST", "/bills", {
      vendorId, billNumber: no, date: DATE, items: [], ...header, supplierDocumentKind: "tax_invoice", vendorReference: `${no}-SUP`,
      ...(expense ? { recordedAsExpense: true, expensePaidFromBankAccountId: bankId, expensePaidAt: DATE } : {}),
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    return r.body.id as number;
  };

  /** The forced approval must be REFUSED; if it posts (the old code), say what it left behind. */
  const expectForcedRefused = async (billId: number, vendorId: number) => {
    const r = await h.api("admin", "POST", `/bills/${billId}/approve`, { force: true });
    const after = await stateOf(billId, vendorId);
    expect([r.status, r.body?.code], `the forced approval was not refused — it left: ${JSON.stringify(after)} (AP in the GL ${after.apInGl} vs owed per billPosition ${after.owed})`)
      .toEqual([400, "TOTALS_MISMATCH"]);
    expect(String(r.body?.error), "the refusal tells the user to correct the amounts, and offers no override").toMatch(/Correct the amounts/);
    expect(String(r.body?.error)).not.toMatch(/force/i);
    const ar = String(r.body?.errorAr ?? "");
    expect(ar, "the refusal has its OWN Arabic sentence, naming the figures (not the status-class fallback)").toMatch(/[؀-ۿ]/);
    expect([ar.includes("115"), ar.includes("120")]).toEqual([true, true]);
    expect(r.body?.detail).toMatchObject({ subtotal: 100, vatAmount: 15, computedTotal: 115, storedTotal: 120 });
    return after;
  };

  beforeAll(async () => {
    await h.cleanup();
    orgId = await h.mkOrg("org");
    await pool.query(
      `INSERT INTO companies (organization_id, name, cr_number, vat_number, fiscal_year_start, building_number, street, district, city, postal_code, additional_number)
       VALUES ($1,'A06 G01 Co','1010868391','310123456789013',1,'1234','King Fahd Road','Al Olaya','Riyadh','12345','6789')`, [orgId]);
    await h.mkUser("admin", PW, orgId, "admin");
    vendorA = (await pool.query(`INSERT INTO vendors (organization_id, name, tax_number) VALUES ($1,'G01 Expense Supplier','300000000000003') RETURNING id`, [orgId])).rows[0].id;
    vendorB = (await pool.query(`INSERT INTO vendors (organization_id, name, tax_number) VALUES ($1,'G01 Bill Supplier','300000000000003') RETURNING id`, [orgId])).rows[0].id;
    // The movement case has its OWN suppliers, so it reads no residue a forced post (on the old code) left behind.
    vendorC = (await pool.query(`INSERT INTO vendors (organization_id, name, tax_number) VALUES ($1,'G01 Corrected Expense Supplier','300000000000003') RETURNING id`, [orgId])).rows[0].id;
    vendorD = (await pool.query(`INSERT INTO vendors (organization_id, name, tax_number) VALUES ($1,'G01 Corrected Bill Supplier','300000000000003') RETURNING id`, [orgId])).rows[0].id;
    await h.start();
    expect(await h.login("admin", h.email("admin"), PW), "login admin").toBe(200);
    const bank = await h.api("admin", "POST", "/bank-accounts", { name: "G01 Operating", bankName: "SNB", currency: "SAR", balance: 0, openingBalance: 0 });
    expect(bank.status, JSON.stringify(bank.body)).toBe(201);
    bankId = bank.body.id as number;
  }, 120_000);

  afterAll(async () => { await h.stop(); await h.cleanup(); });

  it("🔴 a forced EXPENSE (100 + 15 VAT = 115, typed total 120) is refused: nothing posted, nothing paid, AP untouched", async () => {
    const id = await create(vendorA, "G01-E1", { subtotal: 100, vatAmount: 15, total: 120 }, true);
    const plain = await h.api("admin", "POST", `/bills/${id}/approve`, {});
    expect([plain.status, plain.body?.code]).toEqual([400, "TOTALS_MISMATCH"]);
    const after = await expectForcedRefused(id, vendorA);
    expect(after).toEqual({ status: "draft", total: 120, paid: 0, owed: 120, apInGl: 0, entries: 0, payments: 0, overrides: 0 });
  }, 60_000);

  it("🔴 a forced BILL (100 + 15 VAT = 115, typed total 120) is refused: nothing posted, AP untouched", async () => {
    const id = await create(vendorB, "G01-B1", { subtotal: 100, vatAmount: 15, total: 120 }, false);
    const after = await expectForcedRefused(id, vendorB);
    expect(after).toEqual({ status: "draft", total: 120, paid: 0, owed: 120, apInGl: 0, entries: 0, payments: 0, overrides: 0 });
  }, 60_000);

  it("movement: with the amounts CORRECTED, the same documents post — the expense pays itself and AP nets to zero; the bill's AP equals what it owes", async () => {
    const e = await create(vendorC, "G01-E2", { subtotal: 100, vatAmount: 15, total: 115 }, true);
    expect((await h.api("admin", "POST", `/bills/${e}/approve`, {})).status).toBe(200);
    expect(await stateOf(e, vendorC)).toMatchObject({ total: 115, paid: 115, owed: 0, apInGl: 0, entries: 1, payments: 1, overrides: 0 });
    const b = await create(vendorD, "G01-B2", { subtotal: 100, vatAmount: 15, total: 115 }, false);
    expect((await h.api("admin", "POST", `/bills/${b}/approve`, { force: true })).status, "force sent, nothing to override: it posts").toBe(200);
    expect(await stateOf(b, vendorD)).toMatchObject({ total: 115, paid: 0, owed: 115, apInGl: 115, entries: 1, payments: 0, overrides: 0 });
  }, 60_000);
});
