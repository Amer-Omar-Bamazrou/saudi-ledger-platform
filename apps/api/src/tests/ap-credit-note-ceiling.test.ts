/**
 * 🔴 13B-2 D-1 residue / Stage 1b A04-G01 (owner, 2026-12-07) — a supplier CREDIT note may not credit more than its bill
 * charged, less the credit notes already in the books (the note itself never counted). The limit is checked when the
 * note is created, when a draft is EDITED, and again immediately before APPROVAL under the original bill's row lock,
 * part by part: the amount before VAT, the VAT, the total. The refusal says which part was exceeded and what is left.
 *
 * Before: the ceiling was checked at create only, against approved notes only, and on the total only. Two drafts that
 * each fit both approved, an edit could raise a draft past the bill, and two concurrent approvals could spend the same
 * remainder. The VAT part was already capped at approval (CI-1); its edit-time check is new.
 *
 * Asserted on real rows written by the product's own paths; the notes are header-only, as the web's Supplier notes
 * page sends them (`SupplierCreditNotes.tsx`). The race is FORCED (`helpers/g08rRace.ts`): a holder locks the original
 * bill's row and both approvals are seen waiting on it before it commits.
 *
 * 🔴 WRITTEN RED FIRST: on the previous code the second draft approved, the 0.01 note approved, both edits were written,
 * and both racing approvals succeeded.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { beginTenantConnection, pool } from "@workspace/db";
import { auditContext } from "../lib/auditContext";
import { billsService } from "../services/bills.service";
import { assertCreditNoteTotalWithinBill } from "../services/accounting/purchaseNotePolicy";
import { purgeInputVatLedger } from "./helpers/purgeInputVatLedger";
import { releasePostedJournalsForTeardown } from "./helpers/journalFixtures";
import { deleterFor } from "./helpers/replica";
import type { Res } from "./helpers/g04Harness";
import { queuedBehind } from "./helpers/g08rRace";

const url = process.env.DATABASE_URL;
const REAL_DB = !!url && !url.includes("placeholder");
const describeMaybe = REAL_DB ? describe : describe.skip;

describeMaybe("A04-G01 — a supplier credit note never credits more than its bill charged, at create, edit and approval", () => {
  const SLUG = "ap-cnc";
  const EMAIL = "ap-cnc@test.local";
  let orgId = "", companyId = "", userId = 0, vendorId = 0;

  const inTenant = async <T,>(fn: () => Promise<T>): Promise<T> => {
    const conn = await beginTenantConnection({ organizationId: orgId, companyId, role: "authenticated", actorUserId: userId });
    try {
      const out = await conn.run(() => auditContext.run({ userId, organizationId: orgId, ipAddress: null }, fn));
      await conn.commit();
      return out;
    } catch (err) { await conn.rollback(); throw err; }
  };
  const cleanup = async () => {
    await purgeInputVatLedger(`SELECT id FROM organizations WHERE slug IN ('${SLUG}')`);
    await releasePostedJournalsForTeardown(`organization_id IN (SELECT id FROM organizations WHERE slug = '${SLUG}')`);
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const org = `(SELECT id FROM organizations WHERE slug = '${SLUG}')`;
      for (const t of ["bill_items", "bills", "journal_entry_lines", "journal_entries", "period_locks", "audit_logs", "organization_memberships", "vendors", "bank_accounts", "categories", "companies"]) {
        await deleterFor(client, t).query(`DELETE FROM ${t} WHERE organization_id IN ${org}`);
      }
      await client.query(`DELETE FROM organizations WHERE slug = '${SLUG}'`);
      await client.query(`DELETE FROM users WHERE email = '${EMAIL}'`);
      await client.query("COMMIT");
    } catch (err) { await client.query("ROLLBACK"); throw err; } finally { client.release(); }
  };
  type Refusal = { status?: number; code?: unknown; field?: unknown; error: string; errorAr: string };
  const refusal = async (p: Promise<unknown>): Promise<Refusal> => {
    let err: { statusCode?: number; payload?: Record<string, unknown> } | undefined;
    try { await p; } catch (e) { err = e as typeof err; }
    expect(err, "expected a refusal").toBeTruthy();
    return { status: err!.statusCode, code: err!.payload?.code, field: err!.payload?.field, error: String(err!.payload?.error ?? ""), errorAr: String(err!.payload?.errorAr ?? "") };
  };
  /** An approved bill entered through the product's own path (lines, so its header is what its lines make). */
  const bill = async (number: string, lines: Array<[number, number]>) => {
    const b = await inTenant(() => billsService.create({
      supplierDocumentKind: "tax_invoice", vendorReference: `${number}-SUP`, billNumber: number, date: "2026-03-10", vendorId,
      items: lines.map(([unitPrice, vatRate], i) => ({ description: `${number} line ${i + 1}`, quantity: 1, unitPrice, vatRate })),
    }, userId) as Promise<{ id: number }>);
    await inTenant(() => billsService.approve(b.id, {}, userId));
    return b.id;
  };
  /** A draft credit note as the web's Supplier notes page sends it: header only, the supplier inherited from the bill. */
  const note = (against: number, number: string, subtotal: number, vatAmount: number) =>
    inTenant(() => billsService.create({
      documentType: "credit_note", creditNoteAgainstBillId: against, billNumber: number, date: "2026-03-20",
      subtotal, vatAmount, total: Math.round((subtotal + vatAmount) * 100) / 100,
    }, userId) as Promise<{ id: number }>);
  const approve = (id: number) => inTenant(() => billsService.approve(id, {}, userId));
  const edit = (id: number, subtotal: number, vatAmount: number) =>
    inTenant(() => billsService.update(id, { subtotal, vatAmount, total: Math.round((subtotal + vatAmount) * 100) / 100 }, userId));
  const row = async (id: number) => (await pool.query(`SELECT status, subtotal::text, vat_amount::text AS vat, total::text FROM bills WHERE id = $1`, [id])).rows[0];
  /** What the notes IN THE BOOKS have credited against a bill, by part. */
  const credited = async (billId: number) => (await pool.query(
    `SELECT coalesce(sum(subtotal), 0)::text net, coalesce(sum(vat_amount), 0)::text vat, coalesce(sum(total), 0)::text total
       FROM bills WHERE credit_note_against_bill_id = $1 AND document_type = 'credit_note' AND status NOT IN ('draft', 'submitted')`, [billId])).rows[0];
  /** A credit note's entry (BILLCN-<number>): its AP line, or nothing. */
  const apLine = async (number: string) => (await pool.query(
    `SELECT l.debit_amount::text d, l.credit_amount::text c FROM journal_entry_lines l
       JOIN journal_entries e ON e.id = l.journal_entry_id JOIN categories c ON c.id = l.account_id
      WHERE e.organization_id = $1 AND e.entry_number = $2 AND c.system_code = 'AP'`, [orgId, `BILLCN-${number}`])).rows.map((r) => [r.d, r.c]);

  beforeAll(async () => {
    await cleanup();
    orgId = (await pool.query(`INSERT INTO organizations (name, slug) VALUES ('AP CNC','${SLUG}') RETURNING id`)).rows[0].id;
    companyId = (await pool.query(`INSERT INTO companies (organization_id, name, fiscal_year_start) VALUES ($1,'AP CNC Co',1) RETURNING id`, [orgId])).rows[0].id;
    userId = (await pool.query(`INSERT INTO users (email, name, password_hash, role, is_active) VALUES ('${EMAIL}','AP CNC',' ','admin',true) RETURNING id`)).rows[0].id;
    await pool.query(`INSERT INTO organization_memberships (user_id, organization_id, role, status) VALUES ($1,$2,'admin','active')`, [userId, orgId]);
    vendorId = (await pool.query(`INSERT INTO vendors (organization_id, name, tax_number) VALUES ($1,'Office Supplier','300000000000003') RETURNING id`, [orgId])).rows[0].id;
  }, 120_000);
  afterAll(cleanup);

  it("🔴 two drafts, each within the bill, together above it: the first approves, the second is refused at approval — before VAT, naming what is left — and posts nothing", async () => {
    const b = await bill("CNC-B1", [[1_000, 15]]); // 1,000 + 150 = 1,150
    const first = await note(b, "CNC-1A", 600, 0);
    const second = await note(b, "CNC-1B", 600, 0); // each fits at create: nothing is approved yet
    await approve(first.id);
    const r = await refusal(approve(second.id));
    expect([r.status, r.code, r.field]).toEqual([409, "credit_exceeds_bill", "subtotal"]);
    expect(r.error).toContain("CNC-B1");
    expect(r.error).toContain("400.00"); // what is left before VAT
    expect(r.error).toContain("before VAT");
    expect(r.errorAr).toMatch(/[؀-ۿ]/);
    expect(r.errorAr).toContain("400.00");
    // Owner J1 (2026-12-10): the approved wording, both languages, exactly.
    expect(r.error).toBe(
      "Bill CNC-B1 was charged 1000.00 before VAT, and 400.00 of it is left to credit; this note credits 600.00 before VAT, which is more than what is left. " +
      "Reduce the note to 400.00 or less. Nothing was changed.");
    expect(r.errorAr).toBe(
      "مبلغ فاتورة المورد CNC-B1 قبل الضريبة 1000.00، والمتبقي منه للإشعارات الدائنة 400.00؛ أما هذا الإشعار فمبلغه قبل الضريبة 600.00، وهو أكثر من المتبقي. " +
      "خفّض مبلغ الإشعار إلى 400.00 أو أقل. لم يتغيّر شيء.");
    expect((await row(second.id)).status, "the refused note stays a draft").toBe("draft");
    expect(await apLine("CNC-1B"), "the refused note posts nothing").toEqual([]);
    expect(await apLine("CNC-1A")).toEqual([["600.00", "0.00"]]);
    expect(await credited(b)).toEqual({ net: "600.00", vat: "0.00", total: "600.00" });
  });

  it("🔴 partial credits up to EXACTLY the bill are admitted, and then nothing more — not even 0.01", async () => {
    const b = await bill("CNC-B2", [[1_000, 15]]); // 1,000 + 150
    const n1 = await note(b, "CNC-2A", 400, 60);
    const n2 = await note(b, "CNC-2B", 600, 90);
    const n3 = await note(b, "CNC-2C", 0.01, 0); // a draft written while the bill still had room
    await approve(n1.id);
    await approve(n2.id);
    expect(await credited(b), "exactly the bill: before VAT, VAT and total").toEqual({ net: "1000.00", vat: "150.00", total: "1150.00" });
    expect(await apLine("CNC-2A")).toEqual([["460.00", "0.00"]]);
    expect(await apLine("CNC-2B")).toEqual([["690.00", "0.00"]]);
    const r = await refusal(approve(n3.id));
    expect([r.status, r.code, r.field]).toEqual([409, "credit_exceeds_bill", "subtotal"]);
    expect(r.error).toContain("0.00 of it is left");
    expect((await row(n3.id)).status).toBe("draft");
    expect(await apLine("CNC-2C")).toEqual([]);
    expect(await credited(b)).toEqual({ net: "1000.00", vat: "150.00", total: "1150.00" });
  });

  it("🔴 an edit that raises a draft past what is left is refused, and the draft keeps its figures — the amount before VAT", async () => {
    const b = await bill("CNC-B3", [[1_000, 15]]); // 1,000 + 150
    await approve((await note(b, "CNC-3A", 700, 105)).id); // left: 300 before VAT, 45 VAT
    const d = await note(b, "CNC-3B", 200, 30);
    const r = await refusal(edit(d.id, 400, 0)); // 400 before VAT > 300 left
    expect([r.status, r.code, r.field]).toEqual([409, "credit_exceeds_bill", "subtotal"]);
    expect(r.error).toContain("300.00");
    expect(r.error).toContain("before VAT");
    expect(r.errorAr).toContain("300.00");
    expect(await row(d.id), "nothing of the edit is written").toEqual({ status: "draft", subtotal: "200.00", vat: "30.00", total: "230.00" });
    // an edit within what is left is still accepted (movement)
    await edit(d.id, 300, 45);
    expect(await row(d.id)).toEqual({ status: "draft", subtotal: "300.00", vat: "45.00", total: "345.00" });
  });

  it("🔴 an edit that raises a draft's VAT past what is left is refused as the VAT part, and the draft keeps its figures", async () => {
    // a mixed bill: 500 at 15 % and 500 at 0 % — 1,000 before VAT, 75 VAT — so the VAT can run out before the amount does
    const b = await bill("CNC-B4", [[500, 15], [500, 0]]);
    const d = await note(b, "CNC-4A", 500, 75); // fits: 500 of 1,000 before VAT, 75 of 75 VAT
    const r = await refusal(edit(d.id, 600, 90)); // 600 before VAT fits; 90 VAT > 75
    expect([r.status, r.code, r.field]).toEqual([422, "credit_note_exceeds_invoice_vat", "vatAmount"]);
    expect(r.error).toContain("75.00");
    expect(r.error).toContain("CNC-B4");
    // Owner J3 (2026-12-10): the refusal gains its Arabic (its English is kept); Art. 54(1) read against the Arabic text.
    expect(r.errorAr).toBe(
      "يخفّض هذا الإشعار الدائن الضريبة بمبلغ 90.00، بينما المتبقي من الضريبة المحمّلة على CNC-B4 بعد إشعاراتها الدائنة الأخرى 75.00 من أصل 75.00. " +
      "ولا يجوز أن يخفّض الإشعار الدائن من الضريبة أكثر مما حمّلته الفاتورة (المادة 54(1) من اللائحة التنفيذية لنظام ضريبة القيمة المضافة). لم يتغيّر شيء.");
    expect(await row(d.id)).toEqual({ status: "draft", subtotal: "500.00", vat: "75.00", total: "575.00" });
  });

  it("🔴 J2 — the total backstop's refusal names what is left of the total, in English and Arabic (owner wording 2026-12-10)", async () => {
    // The backstop fires only when the amount before VAT and the VAT both fit and the total does not, which the product's
    // own bills do not produce; its words are held here by calling the part directly against a real approved bill.
    const b = await bill("CNC-B6", [[1_000, 15]]); // 1,000 + 150 = 1,150
    const original = { id: b, billNumber: "CNC-B6", subtotal: "1000.00", total: "1150.00" } as unknown as Parameters<typeof assertCreditNoteTotalWithinBill>[0];
    const r = await refusal(inTenant(() => assertCreditNoteTotalWithinBill(original, { subtotal: 1_000, vatAmount: 150, total: 1150.01 })));
    expect([r.status, r.code, r.field]).toEqual([409, "credit_exceeds_bill", "total"]);
    expect(r.error).toBe(
      "Bill CNC-B6 was charged 1150.00 in total (with VAT), and 1150.00 of it is left to credit; this note's total is 1150.01, which is more than what is left. " +
      "Reduce the note's total to 1150.00 or less. Nothing was changed.");
    expect(r.errorAr).toBe(
      "إجمالي فاتورة المورد CNC-B6 شاملاً الضريبة 1150.00، والمتبقي منه للإشعارات الدائنة 1150.00؛ أما إجمالي هذا الإشعار فهو 1150.01، وهو أكثر من المتبقي. " +
      "خفّض إجمالي الإشعار إلى 1150.00 أو أقل. لم يتغيّر شيء.");
    // movement: the total exactly is admitted
    await inTenant(() => assertCreditNoteTotalWithinBill(original, { subtotal: 1_000, vatAmount: 150, total: 1150 }));
  });

  it("🔴 FORCED RACE: two approvals queued behind a lock on the bill, only one fits — exactly one succeeds, the other is refused and posts nothing", async () => {
    const b = await bill("CNC-B5", [[1_000, 15]]); // 1,000 + 150
    const x = await note(b, "CNC-5A", 700, 0);
    const y = await note(b, "CNC-5B", 700, 0);
    const act = (id: number) => async (): Promise<Res> => {
      try { await approve(id); return { status: 200, body: null, text: "", headers: {} }; }
      catch (e) { const err = e as { statusCode?: number; payload?: unknown; message?: string }; return { status: err.statusCode ?? 500, body: err.payload ?? null, text: String(err.message ?? ""), headers: {} }; }
    };
    const rs = await queuedBehind("bills", b, [act(x.id), act(y.id)]);
    expect(rs.map((r) => r.status).sort((p, q) => p - q), "exactly one approval succeeds").toEqual([200, 409]);
    expect(rs.find((r) => r.status === 409)!.body.code).toBe("credit_exceeds_bill");
    // one note is in the books (an approved bill or note reads `received` until paid), the other is still a draft
    const statuses = [(await row(x.id)).status, (await row(y.id)).status];
    expect(statuses.filter((s) => s === "draft"), "exactly one stays a draft").toHaveLength(1);
    expect(statuses.filter((s) => !["draft", "submitted"].includes(s)), "exactly one is in the books").toHaveLength(1);
    expect(await credited(b)).toEqual({ net: "700.00", vat: "0.00", total: "700.00" });
    const posted = [...(await apLine("CNC-5A")), ...(await apLine("CNC-5B"))];
    expect(posted, "one entry, one AP line of 700").toEqual([["700.00", "0.00"]]);
  });
});
