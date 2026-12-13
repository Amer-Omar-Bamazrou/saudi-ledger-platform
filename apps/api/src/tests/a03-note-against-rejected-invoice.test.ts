/**
 * 🔴 A03-G01 (owner, 2026-12-10) — no note against an invoice ZATCA rejected, and no rejection or correcting invoice for
 * an invoice that already has a note.
 *
 * Found in the accounting Stage 1b read: a credit note against a ZATCA-rejected invoice was accepted, and once the
 * rejected invoice's correcting invoice was issued its mirror cancelled the sale a SECOND time (AR, Sales and output VAT
 * at 0 while the correction was owed in full). The other order failed the same way.
 *
 * "REFUSE BOTH: a credit or debit note against an invoice ZATCA rejected (the replacement invoice is its correction),
 * AND recording a rejection or issuing a replacement for an invoice that already has a note. The refusals hold at create
 * and at approval, and no other route reaches the same effect."
 *
 *  - a credit and a debit note against a rejected invoice: refused at create; a draft made BEFORE the rejection refused
 *    at its edit and at approval (no ICV, nothing posts); movement: the correcting invoice issues, and a note against IT
 *    is accepted, while the refusal names it;
 *  - an invoice with an ISSUED note: its rejection is refused, naming the note (a credit note keeps its existing refusal:
 *    it has credits applied); a rejection the old code let through cannot be corrected — at the correcting invoice's
 *    creation and at its issue;
 *  - forced interleavings on one invoice: a rejection and a note's approval, either first — the second is refused.
 *
 * DB-backed (sl_test / CI); skips on the DB-free placeholder.
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { db, invoiceRejectionsTable, pool } from "@workspace/db";
import { g04Harness, type Res } from "./helpers/g04Harness";
import { writeIssuedFixture } from "./helpers/issuedInvoiceFixtures";
import { queuedBehind } from "./helpers/g08rRace";
import { invoicesRepository } from "../repositories/invoices.repository";

const url = process.env.DATABASE_URL;
const REAL_DB = !!url && !url.includes("placeholder");
const describeMaybe = REAL_DB ? describe : describe.skip;

const PW = "AThreeRejectedPw1!";
const TODAY = new Date().toISOString().slice(0, 10);
const ZATCA_400 = '{"validationResults":{"status":"ERROR","errorMessages":[{"code":"BR-KSA-37","message":"The buyer VAT number is invalid"}]}}';
const CODE = "note_original_rejected";

describeMaybe("A03-G01 — no note against a rejected invoice, and no rejection or correction of an invoice with a note", () => {
  const h = g04Harness("a03rj");
  const { api, inTenant } = h;
  let org = "", co = "";
  let uid = 0;
  let customerId = 0;
  const inv: Record<"rejected" | "draftBefore" | "noted" | "credited" | "legacy" | "raceReject" | "raceNote", { id: number; number: string }> = {} as any;
  let draftNote = 0;
  let notedDn = "";
  let legacyDn = "";
  let raceDraft1 = 0;
  let raceDraft2 = 0;

  const ok = (r: Res, what: string) => {
    expect(r.status, `${what}: ${r.text.slice(0, 300)}`).toBeLessThan(300);
    return r.body;
  };
  const issue = async (what: string) => {
    const d = ok(await api("admin", "POST", "/invoices", { date: TODAY, dueDate: TODAY, customerId, items: [{ description: "Consulting", quantity: 1, unitPrice: 1000, vatRate: 15 }] }), `create ${what}`);
    ok(await api("admin", "POST", `/invoices/${d.id}/approve`, {}), `approve ${what}`);
    return { id: d.id as number, number: d.invoiceNumber as string };
  };
  const creditNote = (original: number) =>
    api("admin", "POST", "/invoices", { documentType: "credit_note", originalInvoiceId: original, noteReason: "Goods returned", customerId, date: TODAY, items: [{ description: "Return", quantity: 1, unitPrice: 100, vatRate: 15 }] });
  const debitNote = (original: number) =>
    api("admin", "POST", "/invoices", {
      documentType: "debit_note", originalInvoiceId: original, noteReason: "Price correction", customerId, date: TODAY,
      chargeSubstance: "price_change", chargeEventDate: TODAY, items: [{ description: "Price increase", quantity: 1, unitPrice: 100, vatRate: 15 }],
    });
  const approve = (id: number) => api("admin", "POST", `/invoices/${id}/approve`, {});
  const issuedNote = async (note: Promise<Res>, what: string) => {
    const d = ok(await note, `create ${what}`);
    return ok(await approve(d.id), `approve ${what}`).invoiceNumber as string;
  };
  /** The submission ZATCA answered with a 400 (the worker leaves it failed; register §11.8) — planted by the fixture writer. */
  const submissionFailed = (invoiceId: number) =>
    writeIssuedFixture(`INSERT INTO einvoice_documents (organization_id, company_id, invoice_id, flow, status) VALUES ($1, $2, $3, 'clearance', 'failed')`, [org, co, invoiceId]);
  const reject = (id: number) => api("admin", "POST", `/invoices/${id}/rejection`, { zatcaResponse: ZATCA_400, reason: "BR-KSA-37: the buyer VAT number is invalid" });

  /** A rejection written as the old code let it be (recorded beside an issued note) — the rejection service's own insert. */
  const plantRejection = async (invoiceId: number) => {
    const doc = (await pool.query(`SELECT id FROM einvoice_documents WHERE invoice_id = $1`, [invoiceId])).rows[0].id as string;
    await inTenant(org, co, uid, () => db.insert(invoiceRejectionsTable).values({ invoiceId, einvoiceDocumentId: doc, zatcaResponse: ZATCA_400, reason: "BR-KSA-37 (as the old code allowed)", zatcaRejectedAt: null, recordedBy: uid }));
  };
  /** A correcting invoice drafted as the old code let it be (`createCorrection`'s own writes, without its checks). */
  const draftCorrectionAsTheOldCodeDid = (prevId: number) => inTenant(org, co, uid, async () => {
    const [prev] = await invoicesRepository.findById(prevId);
    const invoiceNumber = await invoicesRepository.allocateInvoiceNumber(prev!.date);
    const [doc] = await invoicesRepository.insert({
      invoiceNumber, date: prev!.date, dueDate: prev!.dueDate, customerId: prev!.customerId, documentType: "invoice", correctsInvoiceId: prev!.id,
      subtotal: prev!.subtotal, vatAmount: prev!.vatAmount, discount: prev!.discount, total: prev!.total, currency: prev!.currency, status: "draft",
      notes: prev!.notes, termsAndConditions: prev!.termsAndConditions, createdBy: uid,
    } as any);
    const items = await invoicesRepository.itemsByInvoice(prev!.id);
    await invoicesRepository.insertItems(items.map(({ id: _i, invoiceId: _v, createdAt: _c, organizationId: _o, companyId: _co, ...rest }) => ({ ...rest, invoiceId: doc!.id })) as any);
    return doc!.id as number;
  });

  const counts = async () => (await pool.query(
    `SELECT (SELECT count(*)::int FROM invoices WHERE organization_id = $1) AS invoices,
            (SELECT count(*)::int FROM journal_entries WHERE organization_id = $1) AS entries,
            (SELECT count(*)::int FROM invoice_rejections WHERE organization_id = $1) AS rejections`, [org])).rows[0];
  const rowOf = async (id: number) => (await pool.query(
    `SELECT status, icv, invoice_number AS number, credited_amount::float AS credited FROM invoices WHERE id = $1`, [id])).rows[0];
  const rejectionsOf = async (id: number) => Number((await pool.query(`SELECT count(*)::int AS n FROM invoice_rejections WHERE invoice_id = $1`, [id])).rows[0].n);

  beforeAll(async () => {
    await h.cleanup();
    org = await h.mkOrg("x");
    co = await h.mkCompany(org, "A03 Rejected Co", "399999999933323");
    uid = await h.mkUser("admin", PW, org, "admin");
    await h.start();
    expect(await h.login("admin", h.email("admin"), PW), "login admin").toBe(200);
    // a buyer with a VAT number and a full address (a standard note states both; phase18-rejected-invoice-correction's buyer)
    customerId = (await pool.query(`INSERT INTO customers (organization_id, name, tax_number, building_number, street, district, city, postal_code) VALUES ($1, 'A03 Buyer', '300000000000003','4321','Olaya Street','Al Olaya','Riyadh','12211') RETURNING id`, [org])).rows[0].id;
    for (const k of ["rejected", "draftBefore", "noted", "credited", "legacy", "raceReject", "raceNote"] as const) inv[k] = await issue(k);
    expect((await pool.query(`SELECT company_id FROM invoices WHERE id = $1`, [inv.rejected.id])).rows[0].company_id, "the HTTP company").toBe(co);
    for (const k of ["rejected", "draftBefore", "noted", "credited", "legacy", "raceReject", "raceNote"] as const) await submissionFailed(inv[k].id);

    // made BEFORE any rejection: a draft credit note; issued notes; the race's draft debit notes
    draftNote = ok(await creditNote(inv.draftBefore.id), "draft note before the rejection").id;
    notedDn = await issuedNote(debitNote(inv.noted.id), "the debit note on 'noted'");
    await issuedNote(creditNote(inv.credited.id), "the credit note on 'credited'");
    legacyDn = await issuedNote(debitNote(inv.legacy.id), "the debit note on 'legacy'");
    raceDraft1 = ok(await debitNote(inv.raceReject.id), "race draft 1").id;
    raceDraft2 = ok(await debitNote(inv.raceNote.id), "race draft 2").id;
  }, 180_000);

  afterAll(async () => { await h.stop(); await h.cleanup(); });

  it("🔴 a credit or debit note against a rejected invoice is refused at create; a draft made before the rejection at its edit and at approval — nothing posts; its correcting invoice takes the note instead", async () => {
    ok(await reject(inv.rejected.id), "the rejection");
    const before = await counts();
    const cn = await creditNote(inv.rejected.id);
    const dn = await debitNote(inv.rejected.id);
    expect([cn.status, cn.body?.code, dn.status, dn.body?.code]).toEqual([409, CODE, 409, CODE]);
    expect(cn.body.error).toContain(`against invoice ${inv.rejected.number}: ZATCA rejected it`);
    expect(cn.body.error).toContain(`Create its correcting invoice from invoice ${inv.rejected.number}`);
    // Owner R1 (2026-12-10): ZATCA's full name at first mention (G1), and ZATCA's own words for a rejected document.
    expect(cn.body.errorAr).toContain(`مقابل الفاتورة ${inv.rejected.number}: فقد رفضتها هيئة الزكاة والضريبة والجمارك. والفاتورة المرفوضة لا تُعتبر مستندًا صحيحًا، `);
    expect(cn.body.error).toContain(`: ZATCA rejected it. A rejected invoice is not considered a valid document; `);
    expect(dn.body.error).toContain(`A debit note cannot be issued against invoice ${inv.rejected.number}`);
    expect(await counts(), "nothing was created").toEqual(before);

    // the draft credit note made BEFORE its original was rejected (the rejection is not refused by a draft)
    ok(await reject(inv.draftBefore.id), "the rejection after the draft note");
    const mid = await counts();
    const edit = await api("admin", "PATCH", `/invoices/${draftNote}`, { items: [{ description: "Return", quantity: 1, unitPrice: 90, vatRate: 15 }] });
    const approval = await approve(draftNote);
    expect([edit.status, edit.body?.code, approval.status, approval.body?.code]).toEqual([409, CODE, 409, CODE]);
    expect(await rowOf(draftNote)).toMatchObject({ status: "draft", icv: null });
    expect(await counts(), "no ICV, no entry").toEqual(mid);

    // movement: the correcting invoice issues; the refusal now names it, and a note against IT is accepted
    const corr = ok(await api("admin", "POST", `/invoices/${inv.rejected.id}/correction`, {}), "the correcting invoice").id as number;
    ok(await approve(corr), "the correcting invoice issued");
    const corrNumber = (await rowOf(corr)).number as string;
    const again = await creditNote(inv.rejected.id);
    expect([again.status, again.body?.code]).toEqual([409, CODE]);
    expect(again.body.error).toContain(`Its correcting invoice is ${corrNumber}`);
    expect(again.body.errorAr).toContain(`وفاتورة التصحيح الخاصة بها هي ${corrNumber}`);
    await issuedNote(creditNote(corr), "a credit note against the correcting invoice");
    expect(await rowOf(corr)).toMatchObject({ status: "sent", credited: 115 });
    expect(await rowOf(inv.rejected.id)).toMatchObject({ credited: 0 });
  });

  it("🔴 an invoice with an issued note: its rejection is refused, naming the note; a rejection the old code let through is not corrected — at creation and at issue", async () => {
    const before = await counts();
    const r = await reject(inv.noted.id);
    expect([r.status, r.body?.code]).toEqual([409, "rejected_invoice_has_note"]);
    expect(r.body.error).toContain(`${inv.noted.number} cannot be recorded as rejected: note ${notedDn} was issued against it`);
    expect(r.body.errorAr).toContain(`لا يمكن تسجيل رفض الفاتورة ${inv.noted.number}: فقد صدر مقابلها الإشعار ${notedDn}`);
    // Owner R2 / G4 (2026-12-10): "the platform does not support it yet", never "an open question for the accountant".
    expect(r.body.error).toContain("; the platform does not yet support correcting an invoice that already has a note, until its accounting treatment is confirmed. Nothing was recorded.");
    expect(r.body.errorAr).toContain("؛ ولا تدعم المنصة بعدُ تصحيح فاتورة صدر مقابلها إشعار إلى أن تُحسم معالجته المحاسبية. لم يُسجَّل شيء.");
    expect(r.body.error).not.toMatch(/accountant/);
    expect(r.body.errorAr).not.toContain("سؤال مفتوح لدى المحاسب");
    expect(await rejectionsOf(inv.noted.id)).toBe(0);
    // a credit note applied keeps the refusal it already had (credits applied)
    const c = await reject(inv.credited.id);
    expect([c.status, c.body?.code]).toEqual([409, "rejected_invoice_has_payments"]);
    expect(await counts(), "nothing was recorded").toEqual(before);

    // the old code's state: an issued note, then a rejection recorded beside it
    await plantRejection(inv.legacy.id);
    const mid = await counts();
    const created = await api("admin", "POST", `/invoices/${inv.legacy.id}/correction`, {});
    expect([created.status, created.body?.code]).toEqual([409, "correction_of_noted_invoice"]);
    expect(created.body.error).toContain(`${inv.legacy.number} cannot be corrected by a new invoice: note ${legacyDn} was issued against it`);
    expect(created.body.errorAr).toContain(`لا يمكن تصحيح الفاتورة ${inv.legacy.number} بفاتورة جديدة: فقد صدر مقابلها الإشعار ${legacyDn}`);
    // Owner R3 / G4 (2026-12-10)
    expect(created.body.error).toContain("; the platform does not yet support correcting an invoice that already has a note, until its accounting treatment is confirmed. Nothing was created.");
    expect(created.body.errorAr).toContain("؛ ولا تدعم المنصة بعدُ تصحيح فاتورة صدر مقابلها إشعار إلى أن تُحسم معالجته المحاسبية. لم يُنشأ شيء.");
    expect(created.body.error).not.toMatch(/accountant/);
    expect(created.body.errorAr).not.toContain("سؤال مفتوح لدى المحاسب");
    expect(await counts(), "no correcting invoice was created").toEqual(mid);
    // ... and a correcting invoice the old code drafted is not issued
    const drafted = await draftCorrectionAsTheOldCodeDid(inv.legacy.id);
    const late = await counts();
    const issued = await approve(drafted);
    expect([issued.status, issued.body?.code]).toEqual([409, "correction_of_noted_invoice"]);
    expect(await rowOf(drafted)).toMatchObject({ status: "draft", icv: null });
    expect(await counts(), "no ICV, no entry").toEqual(late);
  });

  it("🔴 forced: a rejection and a note's approval on one invoice — whichever takes the invoice first, the other is refused", async () => {
    // the rejection first: the note's approval reads the invoice under the lock the rejection takes
    const [rejection, approval] = await queuedBehind("invoices", inv.raceReject.id, [() => reject(inv.raceReject.id), () => approve(raceDraft1)]);
    expect([rejection.status < 300, approval.status, approval.body?.code], approval.text.slice(0, 300)).toEqual([true, 409, CODE]);
    expect(await rowOf(raceDraft1)).toMatchObject({ status: "draft", icv: null });
    // the note first: the rejection reads the invoice under the lock the note's issue takes
    const [approval2, rejection2] = await queuedBehind("invoices", inv.raceNote.id, [() => approve(raceDraft2), () => reject(inv.raceNote.id)]);
    expect([approval2.status, rejection2.status, rejection2.body?.code], rejection2.text.slice(0, 300)).toEqual([200, 409, "rejected_invoice_has_note"]);
    expect(await rejectionsOf(inv.raceNote.id)).toBe(0);
    expect(await rowOf(raceDraft2)).toMatchObject({ status: "sent" });
  }, 90_000);
});
