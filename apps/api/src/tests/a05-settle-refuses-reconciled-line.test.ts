/**
 * 🔴 A05-G01 (Stage 1b; owner decision 3 of 2026-12-10). "Accept & settle" from Review posted a statement line's FULL
 * amount as a new receipt, even when part of the line was already reconciled to money in the ledger. The figures:
 * receipt R1 of 460 for INV-6; bank line L of +1,000; 460 of L linked to R1; L settled against INV-7. The bank then
 * read +1,460 for +1,000 of statement, and INV-7 owed 460 too little. CLAUDE.md §4: a line another record answers is
 * never accepted.
 *
 *  - The service refuses to settle a pending line the reconciliation view already answers in part (a link, a partial
 *    match), on both the invoice and the bill side, and the refusal names what answers it. Nothing posts. A line
 *    already settled has left Review and keeps its existing refusal (G64).
 *  - The database refuses it too (migration 0181): what a line is answered for (its links and the payments settled
 *    from it) never exceeds the line's amount, on insert and update. Proven with direct writes, each beside a
 *    write with room that still succeeds.
 *  - Movement: a line nothing answers still settles, and posts.
 *
 * DB-backed (sl_test / CI); skips on the DB-free placeholder.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { beginTenantConnection, pool } from "@workspace/db";
import { auditContext } from "../lib/auditContext";
import { transactionsService } from "../services/transactions.service";
import { invoicesService } from "../services/invoices.service";
import { billsService } from "../services/bills.service";
import { paymentsService } from "../services/payments.service";
import { reconciliationService } from "../services/reconciliation.service";
import { supplierPaymentsService } from "../services/accounting/supplierPayments.service";
import { bankReconciliationService } from "../services/accounting/bankReconciliation.service";

const url = process.env.DATABASE_URL;
const REAL_DB = !!url && !url.includes("placeholder");
const describeMaybe = REAL_DB ? describe : describe.skip;

describeMaybe("A05-G01 — a statement line already reconciled cannot be settled again from Review", () => {
  const SLUG = "a05-settle-rec";
  const EMAIL = "a05-settle-rec@test.local";
  let orgId = "", companyId = "", userId = 0, bankId = 0, vendorId = 0, customerId = 0;

  const inTenant = async <T,>(fn: () => Promise<T>): Promise<T> => {
    const conn = await beginTenantConnection({ organizationId: orgId, companyId, role: "authenticated", actorUserId: userId });
    try {
      const out = await conn.run(() => auditContext.run({ userId, organizationId: orgId, ipAddress: null }, fn));
      await conn.commit();
      return out;
    } catch (err) { await conn.rollback(); throw err; }
  };
  const cleanup = async () => {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL session_replication_role = replica");
      const org = `(SELECT id FROM organizations WHERE slug = '${SLUG}')`;
      for (const t of ["bank_statement_link_reversals", "bank_statement_links", "statement_match_reversals", "statement_matches",
                       "supplier_payment_allocation_reversals", "supplier_payment_allocations", "supplier_payment_classifications", "supplier_payments",
                       "payment_allocations", "payments", "bill_payments", "bill_items", "bills", "invoice_items", "invoices",
                       "transactions", "bank_statements", "journal_entry_lines", "journal_entries", "audit_logs",
                       "organization_memberships", "vendors", "customers", "bank_accounts", "categories", "companies"]) {
        await client.query(`DELETE FROM ${t} WHERE organization_id IN ${org}`);
      }
      await client.query(`DELETE FROM organizations WHERE slug = '${SLUG}'`);
      await client.query(`DELETE FROM users WHERE email = '${EMAIL}'`);
      await client.query("COMMIT");
    } catch (err) { await client.query("ROLLBACK"); throw err; } finally { client.release(); }
  };
  const refusal = async (p: Promise<unknown>) => {
    let err: { statusCode?: number; payload?: { code?: string; error?: string; errorAr?: string }; message?: string } | undefined;
    try { await p; } catch (e) { err = e as typeof err; }
    expect(err, "expected a refusal").toBeTruthy();
    return { status: err!.statusCode, code: err!.payload?.code, error: err!.payload?.error ?? err!.message ?? "", errorAr: err!.payload?.errorAr ?? "" };
  };
  const dbRefusal = async (sql: string, params: unknown[]) => {
    try { await pool.query(sql, params); return null; } catch (e) { const x = e as { code?: string; message: string }; return { code: x.code, message: x.message }; }
  };
  /** Debit − credit on the bank's own GL leaf, in the books. */
  const bankGl = async () => Number((await pool.query(
    `SELECT coalesce(sum(v.debit_amount - v.credit_amount), 0)::text v FROM journal_line_bank_identity v
       JOIN journal_entries e ON e.id = v.journal_entry_id WHERE v.bank_account_id = $1 AND e.status IN ('posted','reversed')`, [bankId])).rows[0].v);
  const entryCount = async () => Number((await pool.query(`SELECT count(*)::int n FROM journal_entries WHERE organization_id = $1`, [orgId])).rows[0].n);
  const answered = async (lineId: number) => Number((await pool.query(`SELECT coalesce(sum(amount), 0)::text v FROM bank_line_reconciliation WHERE transaction_id = $1`, [lineId])).rows[0].v);
  const lineByDesc = async (d: string) => (await pool.query(`SELECT * FROM transactions WHERE organization_id = $1 AND description = $2`, [orgId, d])).rows[0];
  const importLine = async (description: string, amount: number, type: "debit" | "credit", date = "2026-06-15") => {
    await inTenant(() => transactionsService.upload({ rows: [{ date, description, amount, type }], bankAccountId: bankId, autoCategrize: false } as never, userId));
    return lineByDesc(description);
  };
  const invoice = async (n: string, unitPrice: number) => {
    const inv = await inTenant(() => invoicesService.create({ invoiceNumber: n, date: "2026-06-01", customerId, items: [{ description: "Service", quantity: 1, unitPrice, vatRate: 15 }] }, userId));
    await inTenant(() => invoicesService.approve(inv.id, userId));
    return inv.id as number;
  };
  const invoiceRow = async (id: number) => (await pool.query(`SELECT paid_amount::text AS paid, status FROM invoices WHERE id = $1`, [id])).rows[0];
  /** A receipt's cash line on this bank, and its entry number. */
  const cashLineOfReceipt = async (paymentId: number) => (await pool.query(
    `SELECT v.line_id, abs(v.debit_amount - v.credit_amount)::numeric AS amount, e.entry_number FROM payments p
       JOIN journal_line_bank_identity v ON v.journal_entry_id = p.journal_entry_id AND v.bank_account_id = p.bank_account_id
       JOIN journal_entries e ON e.id = p.journal_entry_id WHERE p.id = $1`, [paymentId])).rows[0];
  const latestReceiptOf = async (invoiceId: number) => Number((await pool.query(
    `SELECT a.payment_id FROM payment_allocations a WHERE a.invoice_id = $1 AND a.payment_id IS NOT NULL ORDER BY a.payment_id DESC LIMIT 1`, [invoiceId])).rows[0].payment_id);

  let inv6 = 0, inv7 = 0, r1 = 0, lineL = 0, r1Entry = "";

  beforeAll(async () => {
    await cleanup();
    orgId = (await pool.query(`INSERT INTO organizations (name, slug) VALUES ('A05 Settle','${SLUG}') RETURNING id`)).rows[0].id;
    companyId = (await pool.query(`INSERT INTO companies (organization_id, name, cr_number, vat_number) VALUES ($1,'A05 Co','1010505052','399999999933313') RETURNING id`, [orgId])).rows[0].id;
    userId = (await pool.query(`INSERT INTO users (email, name, password_hash, role, is_active) VALUES ('${EMAIL}','A05',' ','admin',true) RETURNING id`)).rows[0].id;
    await pool.query(`INSERT INTO organization_memberships (user_id, organization_id, role, status) VALUES ($1,$2,'admin','active')`, [userId, orgId]);
    bankId = (await pool.query(`INSERT INTO bank_accounts (organization_id, company_id, name, bank_name) VALUES ($1,$2,'A05 Bank','Riyad') RETURNING id`, [orgId, companyId])).rows[0].id;
    vendorId = (await pool.query(`INSERT INTO vendors (organization_id, name, tax_number) VALUES ($1,'A05 Supplies','300000000000003') RETURNING id`, [orgId])).rows[0].id;
    customerId = (await pool.query(`INSERT INTO customers (organization_id, name) VALUES ($1,'A05 Customer') RETURNING id`, [orgId])).rows[0].id;

    // The worked figures (Stage 1b A05-G01), with VAT: INV-6 = 460, INV-7 = 2,300. R1 pays INV-6 in full.
    inv6 = await invoice("A05-INV-6", 400);
    inv7 = await invoice("A05-INV-7", 2000);
    await inTenant(() => invoicesService.pay(inv6, { amount: 460, paidAt: "2026-06-14", bankAccountId: bankId }, userId));
    r1 = await latestReceiptOf(inv6);
    const r1Cash = await cashLineOfReceipt(r1);
    r1Entry = r1Cash.entry_number;
    // The bank line L: +1,000, one transfer = INV-6's 460 + 540 toward INV-7. 460 of it is linked to R1.
    lineL = (await importLine("C PAYMENT A05-INV-6 A05-INV-7", 1000, "credit")).id;
    const partial = await inTenant(() => bankReconciliationService.link(lineL, { lines: [{ journalLineId: r1Cash.line_id, amount: 460 }] }, userId));
    expect(partial).toMatchObject({ status: "partial", reconciledAmount: 460, remaining: 540, reviewStatus: "pending_review" });
  }, 120_000);
  afterAll(cleanup);

  it("🔴 settling a partly linked line against an invoice is REFUSED, naming the link — and nothing posts", async () => {
    const [entries, gl, inv7Before] = [await entryCount(), await bankGl(), await invoiceRow(inv7)];
    const r = await refusal(inTenant(() => reconciliationService.settle(lineL, { invoiceId: inv7 }, userId)));
    expect([r.status, r.code]).toEqual([409, "line_reconciled"]);
    expect(r.error).toContain(`460.00 linked to entry ${r1Entry}`);
    expect(r.errorAr).toContain(`460.00 مربوط بالقيد ${r1Entry}`);
    // Owner Q1 (2026-12-10): the opening says the line is reconciled in full or in part (this one is partial).
    expect(r.error).toContain(`Statement line ${lineL} is already reconciled, in full or in part: 460.00 linked to entry ${r1Entry}`);
    expect(r.errorAr).toContain(`سطر كشف الحساب ${lineL} سُوّي سابقًا، كليًا أو جزئيًا: 460.00 مربوط بالقيد ${r1Entry}`);
    // a LINK is undone in the Workbench (a match would be on Bank Matching): the refusal names the page that has the undo
    expect(r.error).toContain("If that link is wrong, undo it in the Reconciliation Workbench first.");
    expect(r.error).not.toContain("Bank Matching");
    expect(r.errorAr).toContain("فألغِه أولًا من منضدة التسوية البنكية");
    expect({
      entries: await entryCount(), gl: await bankGl(), inv7: await invoiceRow(inv7), answered: await answered(lineL),
      line: (await pool.query(`SELECT review_status, kind FROM transactions WHERE id = $1`, [lineL])).rows[0],
      receiptsFromLine: (await pool.query(`SELECT count(*)::int n FROM payments WHERE source_transaction_id = $1`, [lineL])).rows[0].n,
    }).toEqual({ entries, gl, inv7: inv7Before, answered: 460, line: { review_status: "pending_review", kind: "operating" }, receiptsFromLine: 0 });
  }, 60_000);

  it("🔴 the bill side is refused the same way, naming the link; a line nothing answers still settles; a settled line stays refused", async () => {
    const draft = await inTenant(() => billsService.create({ supplierDocumentKind: "tax_invoice", vendorReference: "A05-SUP-1", billNumber: "A05-BILL-1", date: "2026-06-01", dueDate: "2026-06-30", vendorId, items: [{ description: "Rent", quantity: 1, unitPrice: 1000, vatRate: 15 }] }, userId));
    const bill = await inTenant(() => billsService.approve(draft.id, {}, userId));
    const sp = await inTenant(() => supplierPaymentsService.create({ vendorId, bankAccountId: bankId, amount: 300, paidAt: "2026-06-16", classification: "advance" }, userId));
    const spCash = (await pool.query(`SELECT v.line_id, e.entry_number FROM supplier_payments p JOIN journal_line_bank_identity v ON v.journal_entry_id = p.journal_entry_id AND v.bank_account_id = p.bank_account_id JOIN journal_entries e ON e.id = p.journal_entry_id WHERE p.id = $1`, [sp.id])).rows[0];
    const out = await importLine("OUTWARD A05-BILL-1 AND ADVANCE", 1450, "debit", "2026-06-16");
    await inTenant(() => bankReconciliationService.link(out.id, { lines: [{ journalLineId: spCash.line_id, amount: 300 }] }, userId));
    const entries = await entryCount();
    const billSide = await refusal(inTenant(() => reconciliationService.settle(out.id, { billId: bill.id }, userId)));
    expect([billSide.status, billSide.code]).toEqual([409, "line_reconciled"]);
    expect(billSide.error).toContain(`300.00 linked to entry ${spCash.entry_number}`);
    expect(await entryCount()).toBe(entries);

    // MOVEMENT: a line nothing answers still settles against INV-7, and posts.
    const free = await importLine("C PAYMENT A05-INV-7 PART", 500, "credit", "2026-06-17");
    const gl = await bankGl();
    await inTenant(() => reconciliationService.settle(free.id, { invoiceId: inv7 }, userId));
    expect({ gl: await bankGl(), inv7: await invoiceRow(inv7), answered: await answered(free.id) }).toEqual({ gl: gl + 500, inv7: { paid: "500.00", status: "sent" }, answered: 500 });
    // …and once settled, the line has left Review: a second settle is refused by G64's refusal — which names the
    // settlement (owner decision 2026-12-10, Part A item 4): the invoice and the receipt's entry — and posts nothing.
    const entriesSettled = await entryCount();
    const again = await refusal(inTenant(() => reconciliationService.settle(free.id, { invoiceId: inv7 }, userId)));
    const paid = (await pool.query(
      `SELECT i.invoice_number AS doc, coalesce(p.reference, 'RCPT-' || p.id) AS ref, e.entry_number AS entry
         FROM payments p JOIN invoices i ON i.id = $2 JOIN journal_entries e ON e.id = p.journal_entry_id
        WHERE p.source_transaction_id = $1`, [free.id, inv7])).rows;
    expect(paid.length, "one receipt settled from the line").toBe(1);
    expect([again.status, again.error]).toEqual([409,
      `Statement line ${free.id} is already settled: it paid invoice ${paid[0].doc} (receipt ${paid[0].ref}, entry ${paid[0].entry}). A statement line settles one document, once. Nothing was recorded.`]);
    expect(await entryCount()).toBe(entriesSettled);
  }, 90_000);

  it("🔴 the DATABASE refuses a payment settled from a line beyond the line's amount — insert and update, by direct write — and admits one with room", async () => {
    // R3: a receipt of 1,000 for INV-7, recorded from the invoice (no statement line).
    await inTenant(() => paymentsService.receive({ customerId, amount: 1000, paidAt: "2026-06-18", bankAccountId: bankId, allocations: [{ invoiceId: inv7, amount: 1000 }] } as never, userId));
    const r3 = await latestReceiptOf(inv7);
    const beyond = /cannot exceed its amount/;
    // UPDATE: R3 named as settled from L (1,000, of which 460 is linked) → 1,460 > 1,000.
    const upd = await dbRefusal(`UPDATE payments SET source_transaction_id = $1 WHERE id = $2`, [lineL, r3]);
    expect(upd?.code).toBe("23514");
    expect(upd?.message).toMatch(beyond);
    // INSERT: a payments row settled from L on R3's entry → 1,460 > 1,000.
    const ins = await dbRefusal(
      `INSERT INTO payments (organization_id, company_id, direction, party_type, customer_id, bank_account_id, amount, paid_at, source, journal_entry_id, source_transaction_id, created_by)
       SELECT organization_id, company_id, direction, party_type, customer_id, bank_account_id, amount, paid_at, 'settlement', journal_entry_id, $1, created_by FROM payments WHERE id = $2`, [lineL, r3]);
    expect(ins?.code).toBe("23514");
    expect(ins?.message).toMatch(beyond);
    expect(await answered(lineL)).toBe(460);
    // A link raised past the line by UPDATE (L: 1,000; its link to R1 set to 1,001).
    const link = (await pool.query(`SELECT id FROM bank_statement_links WHERE transaction_id = $1`, [lineL])).rows[0].id;
    const linkUp = await dbRefusal(`UPDATE bank_statement_links SET amount = 1001 WHERE id = $1`, [link]);
    expect(linkUp?.code).toBe("23514");
    expect(linkUp?.message).toMatch(beyond);
    // WITH ROOM, the same writes succeed: R3 settled from a fresh 1,000 line; the link lowered and restored.
    const roomy = await importLine("C PAYMENT A05 ROOMY", 1000, "credit", "2026-06-18");
    expect(await dbRefusal(`UPDATE payments SET source_transaction_id = $1 WHERE id = $2`, [roomy.id, r3])).toBeNull();
    expect(await answered(roomy.id)).toBe(1000);
    expect(await dbRefusal(`UPDATE bank_statement_links SET amount = 459 WHERE id = $1`, [link])).toBeNull();
    expect(await dbRefusal(`UPDATE bank_statement_links SET amount = 460 WHERE id = $1`, [link])).toBeNull();
    expect(await answered(lineL)).toBe(460);
  }, 90_000);
});
