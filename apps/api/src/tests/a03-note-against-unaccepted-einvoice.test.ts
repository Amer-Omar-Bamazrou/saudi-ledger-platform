/**
 * 🔴 A03-G01, follow-up (owner decision 2026-12-10, Part A item 3) — a credit or debit note is ALSO refused while ZATCA's
 * own response on its original says it was not accepted (rejected), before anyone records the rejection, and while the
 * original's e-invoice is in needs review. The refusal tells the user to resolve the e-invoice first.
 *
 * The guard reads the PERSISTED result on the original's e-invoice document — written here by the outbox worker itself,
 * from ZATCA's response mapped exactly as production maps it — never a displayed or derived status. It holds at create,
 * at a draft's edit and at approval, the last under #450's lock (the original's row), with the document read FOR SHARE,
 * so a ZATCA response being written while a note is approved is waited for and seen.
 *
 *  - ZATCA's 400 on the original (the Arabic Detailed Guideline v2, May 2023: p.54, 400 = «فشل (مرفوض)»; p.56, «مرفوض»):
 *    a credit and a debit note refused at create; a draft made BEFORE the response refused at its edit and at approval —
 *    no ICV, nothing posts;
 *  - needs review with no rejection in ZATCA's response (no answer at all: ambiguous): refused, with its own code;
 *  - the schema's terminal `rejected` (no writer produces it today; planted): refused as a rejection;
 *  - a RECORDED rejection keeps #450's refusal; movement: an original ZATCA cleared takes a note;
 *  - forced: the response written while a note is approved — the approval waits for it and is refused; and a note issued
 *    BEFORE the response — the response is kept, and recording the rejection is refused: never all three.
 *
 * DB-backed (sl_test / CI); skips on the DB-free placeholder.
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { pool } from "@workspace/db";
import { g04Harness, type Res } from "./helpers/g04Harness";
import { writeIssuedFixture } from "./helpers/issuedInvoiceFixtures";
import { lockWaiters, until } from "./helpers/g08rRace";
import { EInvoiceWorker } from "../services/einvoice/outbox/worker";
import { einvoiceOutboxRepository } from "../repositories/einvoiceOutbox.repository";
import { mapZatcaResponse } from "../services/einvoice/zatca/errorMapping";
import type { ZatcaResponse } from "../services/einvoice/zatca/zatcaHttpClient";
import type { EInvoiceProvider } from "../services/einvoice/provider";

const url = process.env.DATABASE_URL;
const REAL_DB = !!url && !url.includes("placeholder");
const describeMaybe = REAL_DB ? describe : describe.skip;

const PW = "AThreeZatcaPw1!";
const TODAY = new Date().toISOString().slice(0, 10);
const REJECTED = "note_original_zatca_rejected";
const NEEDS_REVIEW = "note_original_zatca_needs_review";

/** ZATCA's answers, in the shapes the live sandbox returned (advance-payments pack §16: 400 ERROR/NOT_CLEARED; 200 PASS/CLEARED). */
const ZATCA_400: ZatcaResponse = {
  httpStatus: 400, networkFailure: false, errorMessage: null,
  body: {
    validationResults: { infoMessages: [], warningMessages: [], status: "ERROR", errorMessages: [{ type: "ERROR", code: "BR-KSA-37", category: "BR_KSA", message: "The buyer VAT number is invalid", status: "ERROR" }] },
    clearanceStatus: "NOT_CLEARED", clearedInvoice: null,
  },
};
const ZATCA_200: ZatcaResponse = {
  httpStatus: 200, networkFailure: false, errorMessage: null,
  body: { validationResults: { infoMessages: [], warningMessages: [], errorMessages: [], status: "PASS" }, clearanceStatus: "CLEARED", clearedInvoice: "PENsZWFyZWQvPg==" },
};
const NO_ANSWER: ZatcaResponse = { httpStatus: null, networkFailure: true, errorMessage: "socket hang up", body: null };

type K = "rejected" | "draftBefore" | "noAnswer" | "terminal" | "recorded" | "cleared" | "inFlight" | "noteFirst";
const KEYS: K[] = ["rejected", "draftBefore", "noAnswer", "terminal", "recorded", "cleared", "inFlight", "noteFirst"];

describeMaybe("A03-G01 — no note while ZATCA's response on the original is a rejection, or its e-invoice is in needs review", () => {
  const h = g04Harness("a03ze");
  const { api } = h;
  let org = "", co = "";
  let customerId = 0;
  const inv = {} as Record<K, { id: number; number: string; uuid: string }>;
  let draftNote = 0;
  let raceDraft = 0;
  let noteFirstNumber = "";
  const answerByUuid = new Map<string, ZatcaResponse>();

  const ok = (r: Res, what: string) => {
    expect(r.status, `${what}: ${r.text.slice(0, 300)}`).toBeLessThan(300);
    return r.body;
  };
  const issue = async (what: string) => {
    const d = ok(await api("admin", "POST", "/invoices", { date: TODAY, dueDate: TODAY, customerId, items: [{ description: "Consulting", quantity: 1, unitPrice: 1000, vatRate: 15 }] }), `create ${what}`);
    ok(await api("admin", "POST", `/invoices/${d.id}/approve`, {}), `approve ${what}`);
    return { id: d.id as number, number: d.invoiceNumber as string, uuid: randomUUID() };
  };
  const creditNote = (original: number) =>
    api("admin", "POST", "/invoices", { documentType: "credit_note", originalInvoiceId: original, noteReason: "Goods returned", customerId, date: TODAY, items: [{ description: "Return", quantity: 1, unitPrice: 100, vatRate: 15 }] });
  const debitNote = (original: number) =>
    api("admin", "POST", "/invoices", {
      documentType: "debit_note", originalInvoiceId: original, noteReason: "Price correction", customerId, date: TODAY,
      chargeSubstance: "price_change", chargeEventDate: TODAY, items: [{ description: "Price increase", quantity: 1, unitPrice: 100, vatRate: 15 }],
    });
  const approve = (id: number) => api("admin", "POST", `/invoices/${id}/approve`, {});
  const reject = (id: number) => api("admin", "POST", `/invoices/${id}/rejection`, { zatcaResponse: JSON.stringify(ZATCA_400.body), reason: "BR-KSA-37: the buyer VAT number is invalid" });

  /** The original's signed document, queued as approval queues it (`pending`), or claimed and awaiting ZATCA (`submitting`). */
  const plantDocument = (k: K, status: "pending" | "submitting" | "rejected") =>
    writeIssuedFixture(
      `INSERT INTO einvoice_documents (organization_id, company_id, invoice_id, flow, status, zatca_uuid, invoice_hash, previous_invoice_hash, signed_xml, attempt_count)
       VALUES ($1, $2, $3, 'clearance', $4, $5, 'aGFzaA==', 'cGloLWhhc2g=', '<Invoice/>', $6)`,
      [org, co, inv[k].id, status, inv[k].uuid, status === "pending" ? 0 : 1],
    );
  /** The provider seam answered with ZATCA's response, mapped as `zatcaDirectProvider.submit` maps it. */
  const provider = {
    name: "a03-zatca-answers",
    async submit(_doc: unknown, flow: "clearance" | "reporting", context: { uuid: string }) {
      const o = mapZatcaResponse(answerByUuid.get(context.uuid)!, flow);
      return { status: o.status === "needs_review" ? "failed" : o.status, zatcaStatus: o.zatcaStatus, clearedXml: o.clearedXml, warnings: o.warnings, errors: o.errors, ambiguous: o.ambiguous, retryable: o.retryable };
    },
  } as unknown as EInvoiceProvider;
  /** The same answer, as the worker's `markFailed` writes it (its statement, its values), held open in a transaction. */
  const markFailedValues = (r: ZatcaResponse) => {
    const o = mapZatcaResponse(r, "clearance");
    return { status: o.ambiguous || !o.retryable ? "needs_review" : "failed", errors: o.errors ? JSON.stringify(o.errors) : null, zatcaStatus: o.zatcaStatus, ambiguous: o.ambiguous };
  };

  const documentOf = async (k: K) => (await pool.query(
    `SELECT status, zatca_status, ambiguous, last_error FROM einvoice_documents WHERE invoice_id = $1`, [inv[k].id])).rows[0];
  const counts = async () => (await pool.query(
    `SELECT (SELECT count(*)::int FROM invoices WHERE organization_id = $1) AS invoices,
            (SELECT count(*)::int FROM journal_entries WHERE organization_id = $1) AS entries,
            (SELECT count(*)::int FROM invoices WHERE organization_id = $1 AND icv IS NOT NULL) AS icvs`, [org])).rows[0];
  const rowOf = async (id: number) => (await pool.query(
    `SELECT status, icv, credited_amount::float AS credited FROM invoices WHERE id = $1`, [id])).rows[0];
  const rejectionsOf = async (id: number) => Number((await pool.query(`SELECT count(*)::int AS n FROM invoice_rejections WHERE invoice_id = $1`, [id])).rows[0].n);

  beforeAll(async () => {
    await h.cleanup();
    org = await h.mkOrg("x");
    co = await h.mkCompany(org, "A03 E-invoice Co", "399999999933343");
    await h.mkUser("admin", PW, org, "admin");
    await h.start();
    expect(await h.login("admin", h.email("admin"), PW), "login admin").toBe(200);
    // a buyer with a VAT number and a full address (a standard note states both)
    customerId = (await pool.query(`INSERT INTO customers (organization_id, name, tax_number, building_number, street, district, city, postal_code) VALUES ($1, 'A03 E-invoice Buyer', '300000000000003','4321','Olaya Street','Al Olaya','Riyadh','12211') RETURNING id`, [org])).rows[0].id;
    for (const k of KEYS) inv[k] = await issue(k);

    // queued (the worker answers these below); claimed and awaiting ZATCA (the forced cases); the schema's terminal state
    for (const k of ["rejected", "draftBefore", "noAnswer", "recorded", "cleared"] as const) await plantDocument(k, "pending");
    for (const k of ["inFlight", "noteFirst"] as const) await plantDocument(k, "submitting");
    await plantDocument("terminal", "rejected");
    for (const k of ["rejected", "draftBefore", "recorded"] as const) answerByUuid.set(inv[k].uuid, ZATCA_400);
    answerByUuid.set(inv.noAnswer.uuid, NO_ANSWER);
    answerByUuid.set(inv.cleared.uuid, ZATCA_200);

    // made BEFORE ZATCA answered: a draft credit note; the race's draft; a note issued while its original awaits ZATCA
    draftNote = ok(await creditNote(inv.draftBefore.id), "draft note before the response").id;
    raceDraft = ok(await debitNote(inv.inFlight.id), "race draft").id;
    const nf = ok(await debitNote(inv.noteFirst.id), "note on noteFirst");
    noteFirstNumber = ok(await approve(nf.id), "issue the note on noteFirst").invoiceNumber;

    // ZATCA answers the queued documents, through the worker
    const handled = await new EInvoiceWorker({ provider, organizationId: org }).runOnce();
    expect(handled, "the worker answered the five queued documents").toBe(5);
  }, 180_000);

  afterAll(async () => { await h.stop(); await h.cleanup(); });

  it("the worker keeps ZATCA's answers on the documents — what the guard reads", async () => {
    for (const k of ["rejected", "draftBefore", "recorded"] as const) {
      const d = await documentOf(k);
      expect([d.status, d.ambiguous, d.last_error?.[0]?.httpStatus, d.last_error?.[0]?.body?.clearanceStatus], k).toEqual(["needs_review", false, 400, "NOT_CLEARED"]);
    }
    const none = await documentOf("noAnswer");
    expect([none.status, none.ambiguous, none.last_error]).toEqual(["needs_review", true, ["socket hang up"]]);
    expect((await documentOf("cleared")).status).toBe("cleared");
  });

  it("🔴 ZATCA's response on the original is a rejection: a credit and a debit note are refused at create; a draft made before the response at its edit and at approval — nothing posts", async () => {
    const before = await counts();
    const cn = await creditNote(inv.rejected.id);
    const dn = await debitNote(inv.rejected.id);
    expect([cn.status, cn.body?.code, dn.status, dn.body?.code]).toEqual([409, REJECTED, 409, REJECTED]);
    const n = inv.rejected.number;
    expect(cn.body.error).toBe(
      `A credit note cannot be issued against invoice ${n}: ZATCA's response to its e-invoice says it was not accepted (rejected), so it is not considered a valid document. ` +
      `Resolve the e-invoice first: a rejected invoice is corrected by a new invoice, never by a note — record the rejection on invoice ${n}, then create its correcting invoice; ` +
      `a note, if one is still needed, is issued against that invoice once it is issued. Nothing was changed.`,
    );
    expect(cn.body.errorAr).toBe(
      `لا يمكن إصدار الإشعار الدائن مقابل الفاتورة ${n}: فردّ هيئة الزكاة والضريبة والجمارك على فاتورتها الإلكترونية يفيد بأنها لم تُقبل (مرفوضة)، فلا تُعتبر مستندًا صحيحًا. ` +
      `عالج الفاتورة الإلكترونية أولًا: فالفاتورة المرفوضة لا تُصحَّح إلا بفاتورة جديدة، لا بإشعار؛ سجّل رفضها من الفاتورة ${n} ثم أنشئ فاتورة التصحيح، ` +
      `وإن بقيت حاجة إلى إشعار فيُصدَر مقابل تلك الفاتورة بعد إصدارها. لم يتغيّر شيء.`,
    );
    expect(dn.body.error).toContain(`A debit note cannot be issued against invoice ${n}: ZATCA's response`);
    expect(await counts(), "nothing was created").toEqual(before);

    const edit = await api("admin", "PATCH", `/invoices/${draftNote}`, { items: [{ description: "Return", quantity: 1, unitPrice: 90, vatRate: 15 }] });
    const approval = await approve(draftNote);
    expect([edit.status, edit.body?.code, approval.status, approval.body?.code]).toEqual([409, REJECTED, 409, REJECTED]);
    expect(await rowOf(draftNote)).toMatchObject({ status: "draft", icv: null });
    expect(await counts(), "no ICV, no entry").toEqual(before);

    // the schema's terminal state reads the same way (no writer produces it today; planted)
    const t = await creditNote(inv.terminal.id);
    expect([t.status, t.body?.code]).toEqual([409, REJECTED]);
  });

  it("🔴 the original's e-invoice is in needs review with no rejection from ZATCA: the note is refused, with its own code, until it is resolved", async () => {
    const before = await counts();
    const cn = await creditNote(inv.noAnswer.id);
    expect([cn.status, cn.body?.code]).toEqual([409, NEEDS_REVIEW]);
    const n = inv.noAnswer.number;
    expect(cn.body.error).toBe(
      `A credit note cannot be issued against invoice ${n} yet: its e-invoice is in needs review — its submission to ZATCA did not end in an acceptance, ` +
      `and its result must be checked before anything is issued against it. Resolve the e-invoice first: check ZATCA's result for invoice ${n}; ` +
      `if ZATCA rejected it, record the rejection and correct it with a new invoice. Nothing was changed.`,
    );
    expect(cn.body.errorAr).toBe(
      `لا يمكن إصدار الإشعار الدائن مقابل الفاتورة ${n} الآن: ففاتورتها الإلكترونية بانتظار المراجعة؛ إذ لم ينتهِ إرسالها إلى هيئة الزكاة والضريبة والجمارك بالقبول، ` +
      `ويجب التحقق من نتيجتها قبل إصدار أي شيء مقابلها. عالج الفاتورة الإلكترونية أولًا: تحقّق من نتيجة الفاتورة ${n} لدى الهيئة؛ ` +
      `فإن كانت الهيئة قد رفضتها فسجّل الرفض وصحّحها بفاتورة جديدة. لم يتغيّر شيء.`,
    );
    const dn = await debitNote(inv.noAnswer.id);
    expect([dn.status, dn.body?.code]).toEqual([409, NEEDS_REVIEW]);
    expect(await counts(), "nothing was created").toEqual(before);
  });

  it("a recorded rejection keeps its own refusal (#450); an original ZATCA cleared takes a note — the movement", async () => {
    ok(await reject(inv.recorded.id), "the rejection, recorded");
    const r = await creditNote(inv.recorded.id);
    expect([r.status, r.body?.code]).toEqual([409, "note_original_rejected"]);

    const before = await counts();
    const d = ok(await creditNote(inv.cleared.id), "a credit note against the cleared original");
    ok(await approve(d.id), "issue it");
    expect(await rowOf(inv.cleared.id)).toMatchObject({ status: "sent", credited: 115 });
    expect(await counts()).toEqual({ invoices: before.invoices + 1, entries: before.entries + 1, icvs: before.icvs + 1 });
  });

  it("🔴 forced: ZATCA's rejection being written while a note is approved — the approval waits for it, sees it, and is refused; a note issued before the response keeps the rejection from being recorded: never all three", async () => {
    // the response first: the worker's write is open on the document when the note's approval reads it
    const before = await counts();
    const v = markFailedValues(ZATCA_400);
    const holder = await pool.connect();
    let open = false;
    let approval: Res | null = null;
    let queued = false;
    try {
      await holder.query("BEGIN");
      open = true;
      const pid = Number((await holder.query(`SELECT pg_backend_pid() AS pid`)).rows[0].pid);
      await holder.query(
        `UPDATE einvoice_documents
            SET status = $2, last_error = $3, zatca_status = $4, ambiguous = $5, next_attempt_at = NULL,
                submitted_at = COALESCE(submitted_at, now()), claimed_at = NULL, claimed_by = NULL, updated_at = now()
          WHERE invoice_id = $1`,
        [inv.inFlight.id, v.status, v.errors, v.zatcaStatus, v.ambiguous],
      );
      const sent = approve(raceDraft).then((r) => { approval = r; return r; });
      await until("the note's approval neither queued on the response nor finished", async () => approval !== null || (await lockWaiters(pid)) >= 1);
      queued = approval === null;
      await holder.query("COMMIT");
      open = false;
      await sent;
    } finally {
      if (open) await holder.query("ROLLBACK");
      holder.release();
    }
    const a = approval as unknown as Res;
    expect({ queued, status: a.status, code: a.body?.code }, a.text.slice(0, 300)).toEqual({ queued: true, status: 409, code: REJECTED });
    expect(await rowOf(raceDraft)).toMatchObject({ status: "draft", icv: null });
    expect(await counts(), "no ICV, no entry").toEqual(before);

    // the note first (issued in setup while the original awaited ZATCA), then ZATCA's rejection, written by the worker's
    // own repository call for the claimed document: the response is kept, and recording the rejection is refused
    const o = mapZatcaResponse(ZATCA_400, "clearance");
    const docId = (await pool.query(`SELECT id FROM einvoice_documents WHERE invoice_id = $1`, [inv.noteFirst.id])).rows[0].id as string;
    await einvoiceOutboxRepository.markFailed(docId, { errors: o.errors, zatcaStatus: o.zatcaStatus, ambiguous: o.ambiguous, retryInSeconds: null });
    expect((await documentOf("noteFirst")).status).toBe("needs_review");
    const r = await reject(inv.noteFirst.id);
    expect([r.status, r.body?.code]).toEqual([409, "rejected_invoice_has_note"]);
    expect(r.body.error).toContain(`note ${noteFirstNumber} was issued against it`);
    expect(await rejectionsOf(inv.noteFirst.id)).toBe(0);
  }, 90_000);
});
