/**
 * 🔴 AR-1 (owner, 2026-12-07; migration approved) — a sales NOTE names the same CUSTOMER and the same COMPANY as the
 * invoice it corrects. A note corrects one sale: it settles that invoice, so its receivable, its tax document and its
 * statement line belong to that invoice's customer.
 *
 * Before: nothing compared them. A note could be created through the API naming another customer (or none), and a
 * draft note's customer could be edited (the Invoices edit dialog sends `customerId`). Such a note settled customer A's
 * invoice while crediting B's receivable, and its tax document named B.
 *
 * The rule is held twice, so that no writer is exempt: by the SERVICE in words (create, edit and approval; 422
 * `note_customer_not_original`, English and Arabic) and by the DATABASE beneath every writer (migration 0179, the sales
 * mirror of 0104's supplier rule: 23514 on INSERT and UPDATE). Organisation isolation: under a tenant's RLS another
 * organisation's invoice reads as nothing, so a note naming it is refused (the plain FK on `original_invoice_id` is
 * checked outside RLS and would not refuse it). Company isolation: a note in one company cannot name another's invoice.
 *
 * 🔴 WRITTEN RED FIRST: on the previous code and schema every refused write below succeeded.
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import { db, pool } from "@workspace/db";
import { g04Harness, type Res } from "./helpers/g04Harness";
import { invoicesService } from "../services/invoices.service";
import { assertNoteCustomerIsOriginals } from "../services/creditNotes";

describe("AR-1 — the advance note's Arabic label (owner L, 2026-12-10)", () => {
  it("an advance credit note is «الإشعار الدائن عن فاتورة الدفعة المقدمة» in the refusal; the English is unchanged", () => {
    let err: { payload?: { error?: string; errorAr?: string } } | undefined;
    try { assertNoteCustomerIsOriginals("advance_credit_note", 7, { invoiceNumber: "ADV-1", customerId: 8 }); } catch (e) { err = e as typeof err; }
    expect(err?.payload?.errorAr).toBe(
      "يجب أن يُصدَر الإشعار الدائن عن فاتورة الدفعة المقدمة المقابل للفاتورة ADV-1 للعميل نفسه الذي صدرت له الفاتورة، لأنه يصحّح عملية البيع تلك: " +
      "يُسوّى مبلغه على تلك الفاتورة ويُقيَّد في حساب ذلك العميل. اختر عميل الفاتورة. لم يتغيّر شيء.");
    expect(err?.payload?.error).toContain("A credit note against an advance tax invoice against invoice ADV-1 must name the customer");
  });
});

const url = process.env.DATABASE_URL;
const REAL_DB = !!url && !url.includes("placeholder");
const describeMaybe = REAL_DB ? describe : describe.skip;

const PW = "ArncSweepPw1!";
const TODAY = new Date().toISOString().slice(0, 10);

describeMaybe("AR-1 — a sales note names its original's customer and company, on every path", () => {
  const h = g04Harness("arnc");
  const { api, inTenant } = h;
  const org: Record<"x" | "y", string> = { x: "", y: "" };
  const co: Record<"x1" | "x2" | "y1", string> = { x1: "", x2: "", y1: "" };
  const uid: Record<"x" | "y", number> = { x: 0, y: 0 };
  const cust: Record<"a" | "b" | "y", number> = { a: 0, b: 0, y: 0 };
  const inv: Record<"a" | "b" | "none" | "x2" | "y", number> = { a: 0, b: 0, none: 0, x2: 0, y: 0 };
  let n = 0;
  const next = () => ++n;

  const ok = (r: Res, what: string) => {
    expect(r.status, `${what}: ${r.text.slice(0, 300)}`).toBeLessThan(300);
    return r.body;
  };
  const mkInvoice = async (who: "x" | "y", customerId: number | null) => {
    const i = ok(await api(who, "POST", "/invoices", {
      invoiceNumber: `ARNC-I${next()}`, date: TODAY, ...(customerId != null ? { customerId } : {}),
      items: [{ description: "Sale", quantity: 1, unitPrice: 1000, vatRate: 15 }],
    }), "invoice");
    ok(await api(who, "POST", `/invoices/${i.id}/approve`, {}), "invoice approve");
    return i.id as number;
  };
  /** A credit note's body, as the web's Credit notes page sends it, naming `customerId` (or none). */
  const noteBody = (original: number, customerId: number | null) => ({
    invoiceNumber: `ARNC-N${next()}`, date: TODAY, documentType: "credit_note", originalInvoiceId: original, noteReason: "Goods returned",
    ...(customerId != null ? { customerId } : {}),
    items: [{ description: "Returned", quantity: 1, unitPrice: 100, vatRate: 15, taxCategoryCode: "S", unitCode: "PCE" }],
  });
  const asX = <T,>(fn: () => Promise<T>) => inTenant(org.x, co.x1, uid.x, fn);
  type Caught = { status?: number; code?: unknown; field?: unknown; error: string; errorAr: string; pg?: string };
  const caught = async (p: Promise<unknown>): Promise<Caught | null> => {
    try { await p; return null; } catch (e) {
      const err = e as any;
      return {
        status: err.statusCode, code: err.payload?.code, field: err.payload?.field,
        error: String(err.payload?.error ?? err.message ?? ""), errorAr: String(err.payload?.errorAr ?? ""),
        pg: err.code ?? err.cause?.code,
      };
    }
  };
  const noteCount = async (original: number) =>
    (await pool.query(`SELECT count(*)::int n FROM invoices WHERE original_invoice_id = $1`, [original])).rows[0].n as number;
  const rowOf = async (id: number) =>
    (await pool.query(`SELECT status, customer_id, original_invoice_id, company_id, icv FROM invoices WHERE id = $1`, [id])).rows[0];
  /** The words every refusal carries: the code, the original's number, and Arabic. */
  const expectRefusedInWords = (r: Caught | Res | null, originalNumber: string) => {
    const body = r && "body" in (r as any) ? (r as Res).body : r;
    const status = r && "body" in (r as any) ? (r as Res).status : (r as Caught | null)?.status;
    expect([status, body?.code, body?.field]).toEqual([422, "note_customer_not_original", "customerId"]);
    expect(String(body?.error)).toContain(originalNumber);
    expect(String(body?.errorAr)).toMatch(/[؀-ۿ]/);
    expect(String(body?.errorAr)).toContain(originalNumber);
  };
  const numberOf = async (id: number) => (await pool.query(`SELECT invoice_number FROM invoices WHERE id = $1`, [id])).rows[0].invoice_number as string;
  /** A draft credit note written straight into the table (the owner connection, triggers ON), for the database cases. */
  const rawNote = (company: string, original: number, customerId: number | null) => pool.query(
    `INSERT INTO invoices (organization_id, company_id, invoice_number, date, status, document_type, original_invoice_id, note_reason, customer_id, subtotal, vat_amount, total)
     VALUES ($1, $2, $3, $4, 'draft', 'credit_note', $5, 'Goods returned', $6, 100, 15, 115) RETURNING id`,
    [org.x, company, `ARNC-RAW${next()}`, TODAY, original, customerId]);

  beforeAll(async () => {
    await h.cleanup();
    org.x = await h.mkOrg("x");
    org.y = await h.mkOrg("y");
    co.x1 = await h.mkCompany(org.x, "ARNC x1", "305151515151503");
    co.x2 = await h.mkCompany(org.x, "ARNC x2", "305151515151513");
    co.y1 = await h.mkCompany(org.y, "ARNC y1", "305151515151523");
    uid.x = await h.mkUser("x", PW, org.x);
    uid.y = await h.mkUser("y", PW, org.y);
    await h.start();
    for (const k of ["x", "y"] as const) expect(await h.login(k, h.email(k), PW)).toBe(200);
    cust.a = ok(await api("x", "POST", "/customers", { name: "Customer A" }), "customer A").id;
    cust.b = ok(await api("x", "POST", "/customers", { name: "Customer B" }), "customer B").id;
    cust.y = ok(await api("y", "POST", "/customers", { name: "Customer Y" }), "customer Y").id;
    inv.a = await mkInvoice("x", cust.a);
    inv.b = await mkInvoice("x", cust.b);
    inv.none = await mkInvoice("x", null); // a simplified sale: no customer named
    inv.y = await mkInvoice("y", cust.y);
    inv.x2 = await inTenant(org.x, co.x2, uid.x, async () => {
      const i: any = await invoicesService.create({ invoiceNumber: `ARNC-X2-${next()}`, date: TODAY, customerId: cust.a, items: [{ description: "Sale", quantity: 1, unitPrice: 1000, vatRate: 15 }] }, uid.x);
      await invoicesService.approve(i.id, uid.x);
      return i.id as number;
    });
    // the fixtures are what the cases need: the X invoices are company x1's, issued, each to its customer
    expect((await pool.query(`SELECT id, company_id::text co, customer_id, status FROM invoices WHERE id = ANY($1) ORDER BY id`, [[inv.a, inv.b, inv.none]])).rows)
      .toEqual([{ id: inv.a, co: co.x1, customer_id: cust.a, status: "sent" }, { id: inv.b, co: co.x1, customer_id: cust.b, status: "sent" }, { id: inv.none, co: co.x1, customer_id: null, status: "sent" }]);
  }, 300_000);

  afterAll(async () => {
    await h.stop();
    await h.cleanup();
  });

  it("🔴 SERVICE, create: a note naming another customer, or none, is refused in words and nothing is written; the original's customer is accepted", async () => {
    const before = await noteCount(inv.a);
    expectRefusedInWords(await caught(asX(() => invoicesService.create(noteBody(inv.a, cust.b), uid.x))), await numberOf(inv.a));
    expectRefusedInWords(await caught(asX(() => invoicesService.create(noteBody(inv.a, null), uid.x))), await numberOf(inv.a));
    expect(await noteCount(inv.a), "nothing written").toBe(before);
    const good: any = await asX(() => invoicesService.create(noteBody(inv.a, cust.a), uid.x));
    expect((await rowOf(good.id)).customer_id, "the original's customer is accepted").toBe(cust.a);
    expect(await noteCount(inv.a)).toBe(before + 1);
  });

  it("🔴 SERVICE, create, a simplified original with NO customer: its note names none; naming one is refused", async () => {
    const before = await noteCount(inv.none);
    expectRefusedInWords(await caught(asX(() => invoicesService.create(noteBody(inv.none, cust.a), uid.x))), await numberOf(inv.none));
    expect(await noteCount(inv.none)).toBe(before);
    const good: any = await asX(() => invoicesService.create(noteBody(inv.none, null), uid.x));
    expect((await rowOf(good.id)).customer_id).toBeNull();
  });

  it("🔴 HTTP (another path): POST /invoices refuses another customer; PATCH a draft note to another customer is refused and the row is unchanged; the same customer is accepted", async () => {
    const before = await noteCount(inv.a);
    expectRefusedInWords(await api("x", "POST", "/invoices", noteBody(inv.a, cust.b)), await numberOf(inv.a));
    expect(await noteCount(inv.a)).toBe(before);
    const draft = ok(await api("x", "POST", "/invoices", noteBody(inv.a, cust.a)), "note via HTTP");
    expectRefusedInWords(await api("x", "PATCH", `/invoices/${draft.id}`, { customerId: cust.b }), await numberOf(inv.a));
    expect((await rowOf(draft.id)).customer_id, "the draft keeps its customer").toBe(cust.a);
    ok(await api("x", "PATCH", `/invoices/${draft.id}`, { customerId: cust.a, notes: "same customer" }), "PATCH, same customer");
  });

  it("🔴 APPROVAL: a draft written before the rule (another customer, planted with triggers off) is refused before anything is issued", async () => {
    const legacy = (await (async () => {
      const c = await pool.connect();
      try {
        await c.query("BEGIN");
        await c.query("SET LOCAL session_replication_role = replica");
        const r = await c.query(
          `INSERT INTO invoices (organization_id, company_id, invoice_number, date, status, document_type, original_invoice_id, note_reason, customer_id, subtotal, vat_amount, total)
           VALUES ($1, $2, $3, $4, 'draft', 'credit_note', $5, 'Goods returned', $6, 100, 15, 115) RETURNING id`,
          [org.x, co.x1, `ARNC-LEGACY${next()}`, TODAY, inv.a, cust.b]);
        await c.query(`INSERT INTO invoice_items (organization_id, company_id, invoice_id, description, quantity, unit_price, vat_rate, vat_amount, total)
                       VALUES ($1, $2, $3, 'Returned', 1, 100, 15, 15, 115)`, [org.x, co.x1, r.rows[0].id]);
        await c.query("COMMIT");
        return r.rows[0].id as number;
      } catch (e) { await c.query("ROLLBACK"); throw e; } finally { c.release(); }
    })());
    expectRefusedInWords(await caught(asX(() => invoicesService.approve(legacy, uid.x))), await numberOf(inv.a));
    expect(await rowOf(legacy), "still a draft: no ICV, not issued").toMatchObject({ status: "draft", icv: null, customer_id: cust.b });
    expect((await pool.query(`SELECT count(*)::int n FROM journal_entries WHERE source_type = 'invoice' AND source_id = $1`, [legacy])).rows[0].n, "nothing posted").toBe(0);
  });

  it("🔴 DATABASE (owner connection): INSERT and UPDATE that give a note another customer are refused (23514); the same customer is accepted", async () => {
    expect((await caught(rawNote(co.x1, inv.a, cust.b)))?.pg, "INSERT, another customer").toBe("23514");
    expect((await caught(rawNote(co.x1, inv.a, null)))?.pg, "INSERT, no customer against an invoice that names one").toBe("23514");
    const good = (await rawNote(co.x1, inv.a, cust.a)).rows[0].id as number; // the valid write is accepted
    expect((await caught(pool.query(`UPDATE invoices SET customer_id = $1 WHERE id = $2`, [cust.b, good])))?.pg, "UPDATE customer").toBe("23514");
    expect((await caught(pool.query(`UPDATE invoices SET original_invoice_id = $1 WHERE id = $2`, [inv.b, good])))?.pg, "UPDATE original to B's invoice").toBe("23514");
    expect(await rowOf(good), "unchanged").toMatchObject({ customer_id: cust.a, original_invoice_id: inv.a });
    await pool.query(`UPDATE invoices SET customer_id = $1, notes = 'same' WHERE id = $2`, [cust.a, good]); // naming the same customer is accepted
  });

  it("🔴 COMPANY isolation: a note in company x2 naming company x1's invoice is refused at the database, even with the right customer", async () => {
    expect((await caught(rawNote(co.x2, inv.a, cust.a)))?.pg).toBe("23514");
    // and the movement half: a note in x2 against x2's own invoice is accepted
    expect((await rawNote(co.x2, inv.x2, cust.a)).rows[0].id).toBeGreaterThan(0);
  });

  it("🔴 ORGANISATION isolation: as tenant Y (RLS), a note naming X's invoice is refused at the database (under RLS it reads as no invoice; its company differs as well)", async () => {
    const attempt = (original: number) => inTenant(org.y, co.y1, uid.y, () => db.execute(sql`
      INSERT INTO invoices (invoice_number, date, status, document_type, original_invoice_id, note_reason, customer_id, subtotal, vat_amount, total)
      VALUES (${`ARNC-Y${next()}`}, ${TODAY}, 'draft', 'credit_note', ${original}, 'Goods returned', ${cust.y}, 100, 15, 115)`));
    expect((await caught(attempt(inv.a)))?.pg, "X's invoice").toBe("23514");
    expect((await pool.query(`SELECT count(*)::int n FROM invoices WHERE organization_id = $1 AND original_invoice_id = $2`, [org.y, inv.a])).rows[0].n, "nothing of Y's names X's invoice").toBe(0);
    // the movement half: Y's note against Y's own invoice is accepted on the same path
    await attempt(inv.y);
    expect((await pool.query(`SELECT count(*)::int n FROM invoices WHERE organization_id = $1 AND original_invoice_id = $2`, [org.y, inv.y])).rows[0].n).toBe(1);
  });
});
