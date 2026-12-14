/**
 * 🔴 AN ART. 40(9) RECOVERY AGAINST AN ORIGINAL OF MIXED TAX LINES IS REFUSED
 * (owner, 2026-12-14; Stage 1c P-2).
 *
 * The recovery invoice declares the output tax on consideration received after
 * the Art. 40(7) relief. It took ONE rate (the original's VAT ÷ subtotal) and the
 * FIRST line's category, so an original of a standard-rated line and a
 * zero-rated line declared a blended rate under one category. How a partial
 * recovery splits across categories or rates is an open tax-adviser question,
 * so such an original is REFUSED by name (422 `recovery_mixed_tax_lines`) and
 * nothing is written. An original of one category and one rate is unchanged.
 *
 * Presence, absence and movement: the refusal names the code in both languages;
 * no recovery document, journal or allocation is written; and the same receipt
 * DOES declare a recovery against a single-category original.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { fileInvoiceMonthForFixture } from "./helpers/filedPeriod";
import { beginTenantConnection, pool } from "@workspace/db";
import { auditContext } from "../lib/auditContext";
import { invoicesService } from "../services/invoices.service";
import { paymentsService } from "../services/payments.service";
import { bankAccountsService } from "../services/bankAccounts.service";
import { badDebtService } from "../services/badDebt.service";
import { createApproved } from "./helpers/createApproved";

const url = process.env.DATABASE_URL;
const REAL_DB = !!url && !url.includes("placeholder");
const describeMaybe = REAL_DB ? describe : describe.skip;

const SLUG = "recovery-mixed-lines";
const EMAIL = "recovery-mixed-lines@test.local";
const SUPPLY = "2025-01-10";
const CLAIM = "2026-01-20";
const RECEIPT = "2026-03-10";

describeMaybe("Art. 40(9) recovery — an original of mixed tax categories or rates is refused (real rows)", () => {
  let orgId = "";
  let companyId = "";
  let userId = 0;
  let customerId = 0;
  let bank = 0;

  const inTenant = async <T,>(fn: () => Promise<T>): Promise<T> => {
    const conn = await beginTenantConnection({ organizationId: orgId, companyId, role: "authenticated", actorUserId: userId });
    try {
      const out = await conn.run(() => auditContext.run({ userId, organizationId: orgId, ipAddress: null }, fn));
      await conn.commit();
      return out;
    } catch (err) {
      await conn.rollback();
      throw err;
    }
  };

  const cleanup = async () => {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL session_replication_role = replica");
      const org = `(SELECT id FROM organizations WHERE slug = '${SLUG}')`;
      for (const t of [
        "invoice_prepayments", "payment_classifications", "customer_refunds", "payment_allocation_reversals", "payment_allocations", "payments",
        "journal_entry_lines", "journal_entries", "invoice_items", "einvoice_documents", "invoices", "vat_return_filings", "customers", "period_locks",
        "audit_logs", "organization_memberships", "bank_accounts", "categories", "companies",
      ]) {
        await client.query(`DELETE FROM ${t} WHERE organization_id IN ${org}`);
      }
      await client.query(`DELETE FROM organizations WHERE slug = '${SLUG}'`);
      await client.query(`DELETE FROM users WHERE email = '${EMAIL}'`);
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  };

  beforeAll(async () => {
    await cleanup();
    orgId = (await pool.query(`INSERT INTO organizations (name, slug) VALUES ('Recovery Mixed Lines','${SLUG}') RETURNING id`)).rows[0].id;
    companyId = (await pool.query(
      `INSERT INTO companies (organization_id, name, cr_number, vat_number, building_number, street, district, city, postal_code, additional_number)
       VALUES ($1,'Al-Noor Trading Est.','1010828392','310123456789023','1234','King Fahd Road','Al Olaya','Riyadh','12345','6789') RETURNING id`, [orgId])).rows[0].id;
    userId = (await pool.query(`INSERT INTO users (email, name, password_hash, role, is_active) VALUES ('${EMAIL}','Recovery Mixed',' ','admin',true) RETURNING id`)).rows[0].id;
    await pool.query(`INSERT INTO organization_memberships (user_id, organization_id, role, status) VALUES ($1,$2,'admin','active')`, [userId, orgId]);
    customerId = (await pool.query(
      `INSERT INTO customers (organization_id, name, tax_number, cr_number, building_number, street, district, city, postal_code, additional_number, province, country)
       VALUES ($1,'Gamma Exports Co.','311987654321013','2020202021','4321','Prince Sultan Street','Al Rawdah','Jeddah','23456','9876','Makkah Region','SA') RETURNING id`, [orgId])).rows[0].id;
    bank = (await inTenant(() => bankAccountsService.create({ name: "Riyad Main", bankName: "Riyad Bank", currency: "SAR" }))).id;
  });
  afterAll(cleanup);

  let seq = 0;
  /** an issued invoice of the given lines, its month filed, written off with the Art. 40(7) relief */
  const writtenOff = async (items: Record<string, unknown>[]) => {
    const inv = await inTenant(() =>
      createApproved<Awaited<ReturnType<typeof invoicesService.getById>>>(
        invoicesService,
        { invoiceNumber: `RML-INV-${String(++seq).padStart(3, "0")}`, date: SUPPLY, dueDate: SUPPLY, customerId, items },
        userId,
      ),
    );
    await fileInvoiceMonthForFixture(inv.id);
    await inTenant(() => badDebtService.writeOffWithRelief(inv.id, { claimedOn: CLAIM, certificateRef: `CA-RML-${seq}`, notRelatedPartyDeclared: true }, userId));
    return inv;
  };
  const receipt = (amount: number) =>
    inTenant(() => paymentsService.receive({ customerId, amount, paidAt: RECEIPT, bankAccountId: bank, classification: "unknown" }, userId));
  const written = async () => {
    const q = async (sql: string) => Number((await pool.query(sql, [orgId])).rows[0].n);
    return {
      recoveries: await q(`SELECT count(*)::int AS n FROM invoices WHERE organization_id = $1 AND document_type = 'recovery_invoice'`),
      journals: await q(`SELECT count(*)::int AS n FROM journal_entries WHERE organization_id = $1`),
      allocations: await q(`SELECT count(*)::int AS n FROM payment_allocations WHERE organization_id = $1`),
    };
  };
  const refusal = async (p: Promise<unknown>) => {
    try {
      await p;
    } catch (err) {
      return err as { statusCode?: number; payload?: { code?: string; error?: string; errorAr?: string; field?: string } };
    }
    return null;
  };

  it("🔴 a standard-rated line and a zero-rated line, or two rates: refused by name in both languages, and nothing is written", async () => {
    const mixedCategory = await writtenOff([
      { description: "Consulting", quantity: 1, unitPrice: 10_000, vatRate: 15 },
      { description: "Export freight", quantity: 1, unitPrice: 4_000, vatRate: 0, taxCategoryCode: "Z", taxExemptionReasonCode: "VATEX-SA-32" },
    ]);
    const mixedRate = await writtenOff([
      { description: "Goods supplied before 1 July 2020", quantity: 1, unitPrice: 6_000, vatRate: 5, taxCategoryCode: "S" },
      { description: "Goods supplied after", quantity: 1, unitPrice: 6_000, vatRate: 15, taxCategoryCode: "S" },
    ]);
    const rcpt = await receipt(2_300);
    const before = await written();

    for (const [what, inv] of [["two categories (S + Z)", mixedCategory], ["two rates (5 % + 15 %)", mixedRate]] as const) {
      const err = await refusal(inTenant(() => badDebtService.createRecovery(inv.id, { paymentId: rcpt.id, amount: 2_300 }, userId)));
      expect(err, `${what}: refused`).not.toBeNull();
      expect(err!.statusCode, what).toBe(422);
      expect(err!.payload?.code, what).toBe("recovery_mixed_tax_lines");
      expect(err!.payload?.error, what).toMatch(/Art\. 40\(9\)/);
      expect(err!.payload?.error, what).toContain(inv.invoiceNumber);
      expect(err!.payload?.errorAr, what).toMatch(/المادة 40\(9\)/);
      expect(err!.payload?.errorAr, what).toContain(inv.invoiceNumber);
    }
    expect(await written(), "no recovery document, journal or allocation").toEqual(before);
  });

  it("🔴 the same receipt DOES declare a recovery against an original of one category and one rate (unchanged)", async () => {
    const single = await writtenOff([
      { description: "Consulting", quantity: 1, unitPrice: 6_000, vatRate: 15 },
      { description: "Training", quantity: 1, unitPrice: 4_000, vatRate: 15 },
    ]);
    const rcpt = await receipt(2_300);
    const before = await written();
    const rec = await inTenant(() => badDebtService.createRecovery(single.id, { paymentId: rcpt.id, amount: 2_300 }, userId));
    expect(rec.documentType).toBe("recovery_invoice");
    expect([rec.subtotal, rec.vatAmount, rec.total].map(Number)).toEqual([2_000, 300, 2_300]);
    expect((await written()).recoveries, "one recovery document more").toBe(before.recoveries + 1);
  });
});
