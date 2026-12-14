/**
 * 🔴 AR-5 (owner, 2026-12-07b) — no credit note after bad-debt relief or a write-off, and no bypass.
 *
 * "REFUSE a credit note against an original with any recorded bad-debt relief or write-off, at create AND at
 * approval, with a clear explanation of why it is unavailable (English and Arabic). No bypass through another API,
 * approval route, generic reversal, manual adjustment or another note type. Original invoice, relief records and
 * audit trail preserved." No treatment is assumed: the act is refused in words and nothing on the invoice moves.
 * A DEBIT note after relief is a separate open question (AR-5b) and is not refused here.
 *
 *  - a credit note against a written-off invoice: refused at create; a draft made BEFORE the write-off refused at
 *    its edit and at approval (no ICV, nothing posts); an opening item with MIGRATED relief refused too;
 *  - the other route that reduces the same sale — a ZATCA rejection and its correction: refused at the rejection,
 *    at the correction's creation and at its issue;
 *  - the generic journal reverse of the invoice's entry and of its write-off entry: refused (document-owned), and a
 *    manual journal to output VAT: refused (a protected account) — both existing guards, asserted here as AR-5's;
 *  - movement: an unrelieved invoice of the same customer is still credited, and an opening item without relief.
 *
 * DB-backed (sl_test / CI); skips on the DB-free placeholder.
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { pool } from "@workspace/db";
import { g04Harness, type Res } from "./helpers/g04Harness";
import { writeIssuedFixture } from "./helpers/issuedInvoiceFixtures";
import { lockWaiters, until } from "./helpers/g08rRace";
import { invoicesService } from "../services/invoices.service";
import { bankAccountsService } from "../services/bankAccounts.service";
import { migrationService } from "../services/migration.service";
import { migrationStagingService } from "../services/migrationStaging.service";
import { migrationValidationService } from "../services/migrationValidation.service";
import { migrationCommitService } from "../services/migrationCommit.service";

const url = process.env.DATABASE_URL;
const REAL_DB = !!url && !url.includes("placeholder");
const describeMaybe = REAL_DB ? describe : describe.skip;

const PW = "ArFiveReliefPw1!";
const TODAY = new Date().toISOString().slice(0, 10);
const SUPPLY = "2025-01-10";
const ZATCA_400 = '{"validationResults":{"status":"ERROR","errorMessages":[{"code":"BR-KSA-37","message":"The buyer VAT number is invalid"}]}}';
const CODE = "note_original_bad_debt_relieved";

describeMaybe("AR-5 — no credit note, and no other route to the same reduction, after bad-debt relief", () => {
  const h = g04Harness("arfv");
  const { api, inTenant } = h;
  let org = "", coP = "", coO = "";
  let uid = 0;
  let customerId = 0;
  const inv: Record<"relieved" | "draftBefore" | "unrelieved" | "rejectAfter" | "rejectBefore" | "correctionBefore" | "raceNote" | "raceCorrection", { id: number; number: string }> = {} as any;
  let draftNote = 0;
  let correctionDraft = 0;
  let raceNoteDraft = 0;
  let raceCorrectionDraft = 0;
  const opening: Record<"relieved" | "plain", { id: number; customerId: number; number: string }> = {} as any;

  const ok = (r: Res, what: string) => {
    expect(r.status, `${what}: ${r.text.slice(0, 300)}`).toBeLessThan(300);
    return r.body;
  };
  const issue = async (what: string) => {
    const d = ok(await api("admin", "POST", "/invoices", { date: SUPPLY, dueDate: SUPPLY, customerId, items: [{ description: "Consulting", quantity: 1, unitPrice: 1000, vatRate: 15 }] }), `create ${what}`);
    ok(await api("admin", "POST", `/invoices/${d.id}/approve`, {}), `approve ${what}`);
    return { id: d.id as number, number: d.invoiceNumber as string };
  };
  const creditNote = (original: number) =>
    api("admin", "POST", "/invoices", { documentType: "credit_note", originalInvoiceId: original, noteReason: "Goods returned", customerId, date: TODAY, items: [{ description: "Return", quantity: 1, unitPrice: 100, vatRate: 15 }] });
  const submissionFailed = (invoiceId: number) =>
    writeIssuedFixture(`INSERT INTO einvoice_documents (organization_id, company_id, invoice_id, flow, status) VALUES ($1, $2, $3, 'clearance', 'failed')`, [org, coP, invoiceId]);
  const reject = (id: number) => api("admin", "POST", `/invoices/${id}/rejection`, { zatcaResponse: ZATCA_400, reason: "BR-KSA-37: the buyer VAT number is invalid" });
  const writeOff = (id: number) => api("admin", "POST", `/invoices/${id}/bad-debt-relief`, { claimedOn: "2026-06-01", certificateRef: "CA-2026-AR5", notRelatedPartyDeclared: true });

  /** Everything that must not move: the invoice row, its own and its write-off entries with their lines, its audit rows. */
  const frozen = async (id: number) => (await pool.query(
    `SELECT md5(i::text) AS invoice,
            (SELECT md5(string_agg(e::text || l::text, '|' ORDER BY e.id, l.id)) FROM journal_entries e JOIN journal_entry_lines l ON l.journal_entry_id = e.id
              WHERE e.source_id = i.id AND e.source_type IN ('invoice', 'invoice_write_off')) AS entries,
            (SELECT count(*)::int FROM audit_logs a WHERE a.entity_type = 'invoice' AND a.entity_id = i.id::text) AS audit
       FROM invoices i WHERE i.id = $1`, [id])).rows[0];
  const counts = async () => (await pool.query(
    `SELECT (SELECT count(*)::int FROM invoices WHERE organization_id = $1) AS invoices,
            (SELECT count(*)::int FROM journal_entries WHERE organization_id = $1) AS entries,
            (SELECT count(*)::int FROM invoice_rejections WHERE organization_id = $1) AS rejections`, [org])).rows[0];
  const rowOf = async (id: number) => (await pool.query(`SELECT status, icv, written_off_amount::float AS written_off, bad_debt_relief_source AS source FROM invoices WHERE id = $1`, [id])).rows[0];

  /**
   * The interleaving, FORCED (g08rRace.ts's pattern): a holder locks the invoice's row; the write-off is sent and seen
   * waiting on it; then the approval is sent, and it either queues too (it reads the invoice under the lock the write-off
   * takes) or completes without ever doing so. The holder commits: the write-off commits its relief FIRST, and only then
   * can a queued approval read the invoice. `queued` says which happened.
   */
  async function writeOffDuring(invoiceId: number, approve: () => Promise<Res>) {
    const holder = await pool.connect();
    let open = false;
    try {
      await holder.query("BEGIN");
      open = true;
      const pid = Number((await holder.query(`SELECT pg_backend_pid() AS pid`)).rows[0].pid);
      await holder.query(`SELECT id FROM invoices WHERE id = $1 FOR UPDATE`, [invoiceId]);
      const w = writeOff(invoiceId);
      await until("the write-off did not queue on the invoice", async () => (await lockWaiters(pid)) >= 1);
      let settled = false;
      const a = approve().finally(() => { settled = true; });
      await until("the approval neither queued nor completed", async () => settled || (await lockWaiters(pid)) >= 2);
      const queued = !settled;
      await holder.query("COMMIT");
      open = false;
      return { writeOff: await w, approval: await a, queued };
    } finally {
      if (open) await holder.query("ROLLBACK");
      holder.release();
    }
  }

  async function openingBatch() {
    const as = <T,>(fn: () => Promise<T>) => inTenant(org, coO, uid, fn);
    const bank = (await as(() => bankAccountsService.create({ name: "ARFV Opening Bank", bankName: "Riyad Bank", currency: "SAR" }))).id;
    const b = await as(() => migrationService.createBatch({ sourceSystem: "PreviousERP", cutoverDate: "2026-07-01" }, uid));
    await as(() => migrationService.importChart(b.id, { rows: [
      { sourceCode: "1100", sourceName: "Riyad Bank", sourceType: "asset", openingDebit: 10000, sourceRole: "bank", evidenceNote: "Riyad statement 30 Jun 2026, closing 10,000.00" },
      { sourceCode: "1200", sourceName: "Trade debtors", sourceType: "asset", openingDebit: 2300, sourceRole: "receivable" },
      { sourceCode: "3100", sourceName: "Share capital", sourceType: "equity", openingCredit: 12300 },
    ] as any }, uid));
    const chart = await as(() => migrationService.getChart(b.id));
    const decide = (code: string, body: any) => as(() => migrationService.decideChartRow(b.id, chart.rows.find((r: any) => r.sourceCode === code)!.id, body, uid));
    await decide("1100", { decision: "map_to_bank", targetBankAccountId: bank });
    await decide("1200", { decision: "map_to_system", targetSystemCode: "AR" });
    await decide("3100", { decision: "create" });
    await as(() => migrationStagingService.importParties(b.id, { rows: [{ partyType: "customer", sourceId: "C1", name: "ARFV Opening Buyer" }] } as any, uid));
    const item = (sourceId: string, number: string, relief: boolean) => ({
      itemType: "ar", sourceId, partySourceId: "C1", documentNumber: number, issueDate: "2026-06-01", dueDate: "2026-07-01",
      originalAmount: 1150, outstandingAmount: 1150, einvoicingStatus: "pre_einvoicing",
      historicalVat: { category: "S", rate: 15, ...(relief ? { badDebtReliefClaimed: true, badDebtReliefClaimedOn: "2026-05-15", badDebtReliefVatAmount: 150 } : {}) },
    });
    await as(() => migrationStagingService.importOpenItems(b.id, { rows: [item("R1", "OLD-AR5-R", true), item("P1", "OLD-AR5-P", false)] } as any, uid));
    const v = await as(() => migrationValidationService.validate(b.id, uid));
    expect(v.ok, JSON.stringify(v.checks?.filter((c: { status: string }) => c.status === "fail") ?? v)).toBe(true);
    expect((await as(() => migrationCommitService.commit(b.id, uid))).status).toBe("committed");
    const of = async (number: string) => {
      const r = (await pool.query(`SELECT id, customer_id FROM invoices WHERE company_id = $1 AND invoice_number = $2 AND is_opening`, [coO, number])).rows[0];
      return { id: r.id as number, customerId: r.customer_id as number, number };
    };
    opening.relieved = await of("OLD-AR5-R");
    opening.plain = await of("OLD-AR5-P");
  }

  beforeAll(async () => {
    await h.cleanup();
    org = await h.mkOrg("x");
    coP = await h.mkCompany(org, "ARFV Relief Co", "306565656565603");
    coO = await h.mkCompany(org, "ARFV Opening Co", "307575757575703");
    uid = await h.mkUser("admin", PW, org, "admin");
    await h.start();
    expect(await h.login("admin", h.email("admin"), PW), "login admin").toBe(200);
    customerId = ok(await api("admin", "POST", "/customers", { name: "ARFV Buyer" }), "customer").id;

    // the invoices, all supplied in January 2025 — before that month is filed
    for (const k of ["relieved", "draftBefore", "unrelieved", "rejectAfter", "rejectBefore", "correctionBefore", "raceNote", "raceCorrection"] as const) inv[k] = await issue(k);
    expect((await pool.query(`SELECT company_id FROM invoices WHERE id = $1`, [inv.relieved.id])).rows[0].company_id, "the HTTP company").toBe(coP);

    // made BEFORE the write-off: a draft credit note; a recorded rejection; a rejection with its correction drafted
    draftNote = ok(await creditNote(inv.draftBefore.id), "draft note before the write-off").id;
    raceNoteDraft = ok(await creditNote(inv.raceNote.id), "draft note for the race").id;
    for (const k of ["rejectAfter", "rejectBefore", "correctionBefore", "raceCorrection"] as const) await submissionFailed(inv[k].id);
    ok(await reject(inv.rejectBefore.id), "rejection before the write-off");
    ok(await reject(inv.correctionBefore.id), "rejection before the write-off (2)");
    correctionDraft = ok(await api("admin", "POST", `/invoices/${inv.correctionBefore.id}/correction`, {}), "correction drafted before the write-off").id;
    ok(await reject(inv.raceCorrection.id), "rejection for the race");
    raceCorrectionDraft = ok(await api("admin", "POST", `/invoices/${inv.raceCorrection.id}/correction`, {}), "correction drafted for the race").id;

    // Art. 40(7)(a): the month in a filed return (the product's own path); then the write-offs
    ok(await api("admin", "POST", "/tax/vat-return-filings", { periodFrom: "2025-01", periodTo: "2025-01", filedOn: "2025-02-20", zatcaReference: "ZATCA-AR5-2501" }), "filing");
    for (const k of ["relieved", "draftBefore", "rejectAfter", "rejectBefore", "correctionBefore"] as const) ok(await writeOff(inv[k].id), `write-off ${k}`);
    expect((await rowOf(inv.relieved.id))).toMatchObject({ written_off: 1150, source: "recorded" });

    await openingBatch();
  }, 240_000);

  afterAll(async () => { await h.stop(); await h.cleanup(); });

  it("🔴 a credit note against a written-off invoice is refused at create, in English and Arabic — nothing is created, and the invoice, its entries, its relief and its audit trail are unchanged", async () => {
    const before = { row: await frozen(inv.relieved.id), counts: await counts() };
    const r = await creditNote(inv.relieved.id);
    expect([r.status, r.body.code, r.body.field], r.text).toEqual([409, CODE, "originalInvoiceId"]);
    expect(r.body.error).toContain(inv.relieved.number);
    expect(r.body.error).toMatch(/written off as a bad debt on 2026-06-01 \(1150\.00 written off; output VAT relief 150\.00/);
    expect(r.body.errorAr).toContain(inv.relieved.number);
    expect(r.body.errorAr).toContain("شُطبت دينًا معدومًا");
    // Owner O1 / G4 (2026-12-10): a tenant is told the platform does not support it yet, never "an open question for the accountant".
    expect(r.body.error).toContain(", and the platform does not support this case yet, until its accounting treatment is confirmed. Nothing was changed: the invoice and its relief records stay as they are.");
    expect(r.body.errorAr).toContain("، ولا تدعم المنصة هذه الحالة بعد إلى أن تُحسم معالجتها المحاسبية. لم يتغيّر شيء: تبقى الفاتورة وسجلات تخفيض ضريبتها كما هي.");
    expect(r.body.error).not.toMatch(/accountant/);
    expect(r.body.errorAr).not.toContain("سؤال مفتوح لدى المحاسب");
    expect({ row: await frozen(inv.relieved.id), counts: await counts() }).toEqual(before);
    expect(await rowOf(inv.relieved.id)).toMatchObject({ written_off: 1150, source: "recorded" });
  });

  it("🔴 a draft credit note made BEFORE the write-off is refused at its edit and at approval — it stays a draft with no ICV, and nothing posts", async () => {
    const before = await counts();
    // an edit of the lines re-validates the note against its original (AR-2); a text-only edit moves no money
    const edit = await api("admin", "PATCH", `/invoices/${draftNote}`, { items: [{ description: "Return", quantity: 1, unitPrice: 90, vatRate: 15 }] });
    const approve = await api("admin", "POST", `/invoices/${draftNote}/approve`, {});
    expect([[edit.status, edit.body.code], [approve.status, approve.body.code]], `${edit.text} | ${approve.text}`).toEqual([[409, CODE], [409, CODE]]);
    expect(approve.body.errorAr).toContain(inv.draftBefore.number);
    expect(await rowOf(draftNote)).toMatchObject({ status: "draft", icv: null });
    expect(await counts()).toEqual(before);
  });

  it("movement: an unrelieved invoice of the same customer is still credited and the note issues", async () => {
    const cn = ok(await creditNote(inv.unrelieved.id), "credit note, unrelieved original");
    const a = await api("admin", "POST", `/invoices/${cn.id}/approve`, {});
    expect([a.status, a.body.status], a.text).toEqual([200, "sent"]);
  });

  it("🔴 an opening item whose relief the previous system claimed (migrated) is refused the same way; an opening item without relief is not", async () => {
    const note = (o: { id: number; customerId: number }) => inTenant(org, coO, uid, () => invoicesService.create({
      documentType: "credit_note", originalInvoiceId: o.id, noteReason: "Goods returned", customerId: o.customerId, date: TODAY,
      items: [{ description: "Return", quantity: 1, unitPrice: 100, vatRate: 15 }],
    } as any, uid));
    const refused = await note(opening.relieved).then(() => null, (e: any) => ({ status: e.statusCode, code: e.payload?.code, error: String(e.payload?.error ?? ""), errorAr: String(e.payload?.errorAr ?? "") }));
    expect(refused && [refused.status, refused.code]).toEqual([409, CODE]);
    expect(refused!.error).toMatch(/OLD-AR5-R: the previous system claimed bad-debt relief on it on 2026-05-15/);
    expect(refused!.errorAr).toContain("طالب النظام السابق");
    // a migrated relief has no write-off here: the words name only what exists
    expect(refused!.error).toMatch(/Nothing was changed: the invoice and its relief records stay as they are\.$/);
    expect(refused!.error).not.toMatch(/write-off/);
    expect(await note(opening.plain)).toMatchObject({ documentType: "credit_note", originalInvoiceId: opening.plain.id, status: "draft" });
  });

  it("🔴 no bypass by the generic journal reverse: the invoice's entry and its write-off entry are both refused, and nothing moves", async () => {
    const entryOf = async (sourceType: string) => (await pool.query(`SELECT id FROM journal_entries WHERE source_type = $1 AND source_id = $2`, [sourceType, inv.relieved.id])).rows[0].id as number;
    const before = { row: await frozen(inv.relieved.id), counts: await counts() };
    const a = await api("admin", "POST", `/journal-entries/${await entryOf("invoice")}/reverse`, { reason: "reverse the sale" });
    const b = await api("admin", "POST", `/journal-entries/${await entryOf("invoice_write_off")}/reverse`, { reason: "undo the write-off" });
    expect([a.status, b.status], `${a.text} | ${b.text}`).toEqual([409, 409]);
    expect({ row: await frozen(inv.relieved.id), counts: await counts() }).toEqual(before);
  });

  it("🔴 no bypass by a manual adjustment: a manual journal reducing output VAT against the customer's receivable is refused (output VAT is written only by its documents) — nothing is created", async () => {
    const cat = async (code: string) => (await pool.query(`SELECT id, name FROM categories WHERE organization_id = $1 AND system_code = $2`, [org, code])).rows[0];
    const vat = await cat("VAT_OUTPUT"), ar = await cat("AR");
    const before = { row: await frozen(inv.relieved.id), counts: await counts() };
    const r = await api("admin", "POST", "/journal-entries", { entryNumber: "ARFV-J1", date: TODAY, description: `Reduce ${inv.relieved.number}`, lines: [
      { accountId: vat.id, accountName: vat.name, debitAmount: 150, creditAmount: 0 },
      { accountId: ar.id, accountName: ar.name, debitAmount: 0, creditAmount: 150, customerId }] });
    expect([r.status, r.body.code, r.body.field], r.text).toEqual([422, "protected_account", "lines[0].accountId"]);
    expect({ row: await frozen(inv.relieved.id), counts: await counts() }).toEqual(before);
  });

  it("🔴 no bypass by a ZATCA rejection: recording one for a written-off invoice is refused in English and Arabic — nothing is recorded", async () => {
    const before = await counts();
    const r = await reject(inv.rejectAfter.id);
    expect([r.status, r.body.code], r.text).toEqual([409, "rejected_invoice_written_off"]);
    expect(r.body.error).toContain(inv.rejectAfter.number);
    expect(r.body.errorAr).toContain(inv.rejectAfter.number);
    // Owner O2 / G4 (2026-12-10)
    expect(r.body.error).toContain("; the platform does not support this after bad-debt relief, until its accounting treatment is confirmed. Nothing was recorded.");
    expect(r.body.errorAr).toContain("؛ ولا تدعم المنصة ذلك بعد تخفيض ضريبة الدين المعدوم إلى أن تُحسم معالجته المحاسبية. لم يُسجَّل شيء.");
    expect(r.body.error).not.toMatch(/accountant/);
    expect(r.body.errorAr).not.toContain("سؤال مفتوح لدى المحاسب");
    expect(await counts()).toEqual(before);
  });

  it("🔴 no bypass by a correction: rejected BEFORE the write-off, its correction is refused at creation — nothing is created", async () => {
    const before = { row: await frozen(inv.rejectBefore.id), counts: await counts() };
    const r = await api("admin", "POST", `/invoices/${inv.rejectBefore.id}/correction`, {});
    expect([r.status, r.body.code], r.text).toEqual([409, "correction_of_written_off_invoice"]);
    expect(r.body.errorAr).toContain(inv.rejectBefore.number);
    // Owner O3 / G4 (2026-12-10)
    expect(r.body.error).toContain("; the platform does not support this after bad-debt relief, until its accounting treatment is confirmed. Nothing was created.");
    expect(r.body.errorAr).toContain("؛ ولا تدعم المنصة ذلك بعد تخفيض ضريبة الدين المعدوم إلى أن تُحسم معالجته المحاسبية. لم يُنشأ شيء.");
    expect(r.body.error).not.toMatch(/accountant/);
    expect(r.body.errorAr).not.toContain("سؤال مفتوح لدى المحاسب");
    expect({ row: await frozen(inv.rejectBefore.id), counts: await counts() }).toEqual(before);
  });

  it("🔴 no bypass by a correction drafted BEFORE the write-off: its issue is refused — it stays a draft with no ICV, and the rejected invoice's entry is not mirrored", async () => {
    const before = { row: await frozen(inv.correctionBefore.id), counts: await counts() };
    const r = await api("admin", "POST", `/invoices/${correctionDraft}/approve`, {});
    expect([r.status, r.body.code], r.text).toEqual([409, "correction_of_written_off_invoice"]);
    expect(r.body.error).toMatch(/Nothing was issued\./);
    expect(await rowOf(correctionDraft)).toMatchObject({ status: "draft", icv: null });
    expect({ row: await frozen(inv.correctionBefore.id), counts: await counts() }).toEqual(before);
  });

  // ── the same refusals under concurrency: a write-off that commits while the approval is in flight ──
  const entriesOf = async (id: number) => Number((await pool.query(
    `SELECT count(*)::int n FROM journal_entries WHERE source_id = $1 AND source_type IN ('invoice', 'invoice_correction')`, [id])).rows[0].n);

  it("🔴 a write-off that commits WHILE a credit note is being approved is seen: the approval re-reads the invoice under the lock the write-off takes, and is refused — no ICV, nothing posts", async () => {
    const r = await writeOffDuring(inv.raceNote.id, () => api("admin", "POST", `/invoices/${raceNoteDraft}/approve`, {}));
    expect(r.writeOff.status, r.writeOff.text).toBe(200);
    expect([r.queued, r.approval.status, r.approval.body.code], r.approval.text).toEqual([true, 409, CODE]);
    expect(await rowOf(raceNoteDraft)).toMatchObject({ status: "draft", icv: null });
    expect(await entriesOf(raceNoteDraft)).toBe(0);
    expect(await rowOf(inv.raceNote.id)).toMatchObject({ written_off: 1150, source: "recorded" });
  });

  it("🔴 a write-off that commits WHILE a correction is being issued is seen the same way: refused — it stays a draft with no ICV, and the rejected invoice's entry is not mirrored", async () => {
    const r = await writeOffDuring(inv.raceCorrection.id, () => api("admin", "POST", `/invoices/${raceCorrectionDraft}/approve`, {}));
    expect(r.writeOff.status, r.writeOff.text).toBe(200);
    expect([r.queued, r.approval.status, r.approval.body.code], r.approval.text).toEqual([true, 409, "correction_of_written_off_invoice"]);
    expect(r.approval.body.error).toMatch(/Nothing was issued\./);
    expect(await rowOf(raceCorrectionDraft)).toMatchObject({ status: "draft", icv: null });
    expect(await entriesOf(raceCorrectionDraft)).toBe(0);
    expect(await rowOf(inv.raceCorrection.id)).toMatchObject({ written_off: 1150, source: "recorded" });
  });
});
