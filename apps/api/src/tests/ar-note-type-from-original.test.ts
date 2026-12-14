/**
 * 🔴 AR-4 (owner, 2026-12-07b Part 3; decisions 2026-12-08b) — a sales note is of the TYPE its original was issued as
 * (standard or simplified), and states the BUYER exactly as its original captured that buyer at issue.
 *
 * Before: the note's type was computed from the note's own buyer — the customer as recorded at the NOTE's issue — so a
 * VAT number added or removed after the original made the note the other type: cleared instead of reported (or the
 * reverse), InvoiceTypeCode 01… instead of 02…, and a buyer block the original never stated.
 *
 * The rule:
 *  - TYPE (einvoice/noteIssuedType.ts): read from the original's issued record — its e-invoice document's flow, else
 *    the buyer captured at its issue, else (an opening original) the e-invoicing status the migration recorded. For a
 *    company onboarded to ZATCA, an opening original issued before e-invoicing (`pre_einvoicing`, AR-4-Q1) is refused
 *    in words (422 `note_original_type_unknown`), and so is a standard note whose buyer has no VAT number (422
 *    `note_standard_buyer_vat_missing` — reachable for an opening original, whose note states the customer as recorded
 *    now). Nothing is issued. A company without a credential builds no ZATCA document and is not refused.
 *  - BUYER, AR-4 D1 (migration 0180): the note's own capture IS its original's capture; the database refuses an issuing
 *    write that states any other buyer (constraint `invoice_note_buyer_from_original`). An original with no capture
 *    (an opening invoice) keeps 0133's rule: the customer as recorded at the note's issue.
 *
 * ZATCA-onboarded company (self-signed sandbox credential, local-dev KMS; no ZATCA call — the document is built,
 * signed and queued, never sent). DB-backed.
 *
 * 🔴 WRITTEN RED FIRST: on the previous code (and a database without 0180) the notes below took the customer's current
 * VAT number for their type and buyer, the database accepted a note stating the customer's current details, and the
 * notes against an undeterminable or VAT-less standard original were issued.
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { pool } from "@workspace/db";
import { loadEnv } from "@workspace/config";
import { g04Harness, type Res } from "./helpers/g04Harness";
import { invoicesService } from "../services/invoices.service";
import { bankAccountsService } from "../services/bankAccounts.service";
import { migrationService } from "../services/migration.service";
import { migrationStagingService } from "../services/migrationStaging.service";
import { migrationValidationService } from "../services/migrationValidation.service";
import { migrationCommitService } from "../services/migrationCommit.service";
import { signingService } from "../services/einvoice/signing/signing.service";
import type { ZatcaCsrInput } from "../services/einvoice/crypto/csr";
import { selfSignedCertificate } from "./helpers/selfSignedCert";

const url = process.env.DATABASE_URL;
const REAL_DB = !!url && !url.includes("placeholder");
const describeMaybe = REAL_DB ? describe : describe.skip;

const PW = "ArtyNoteTypePw1!";
const TODAY = new Date().toISOString().slice(0, 10);
const SELLER_VAT = "305353535353503";
const VAT_A = "300000000000003";
const VAT_ADDED = "311111111111113";
const VAT_C = "322222222222223";

describeMaybe("AR-4 — a sales note is of its original's issued type and states its original's buyer", () => {
  const h = g04Harness("arty");
  const { api, inTenant } = h;
  let org = "", coZ = "", coP = "";
  let uid = 0;
  let n = 0;
  const next = () => ++n;
  const asZ = <T,>(fn: () => Promise<T>) => inTenant(org, coZ, uid, fn);
  const asP = <T,>(fn: () => Promise<T>) => inTenant(org, coP, uid, fn);
  type As = typeof asZ;

  const cust: Record<"A" | "B" | "C", number> = {} as any;
  const inv: Record<"A" | "B" | "C", number> = {} as any;
  const opening: Record<"cleared" | "reported" | "clearedNoVat" | "pre" | "plainPre", { id: number; customerId: number }> = {} as any;

  type Caught = { status?: number; code?: unknown; reason?: unknown; error: string; errorAr: string };
  const caught = async (p: Promise<unknown>): Promise<Caught | null> => {
    try { await p; return null; } catch (e) {
      const err = e as any;
      return { status: err.statusCode, code: err.payload?.code, reason: err.payload?.reason, error: String(err.payload?.error ?? err.message ?? ""), errorAr: String(err.payload?.errorAr ?? "") };
    }
  };
  const ok = (r: Res, what: string) => {
    expect(r.status, `${what}: ${r.text.slice(0, 300)}`).toBeLessThan(300);
    return r.body;
  };

  const mkCustomer = async (name: string, vat: string | null) => (await pool.query(
    `INSERT INTO customers (organization_id, name, name_ar, tax_number, cr_number, building_number, street, district, city, postal_code, additional_number, country)
     VALUES ($1,$2,'مشتري',$3,'2020202020','4321','Buyer Street','Malaz','Riyadh','11564','8765','SA') RETURNING id`, [org, name, vat],
  )).rows[0].id as number;
  const mkInvoice = (as: As, customerId: number) => as(async () => {
    const i: any = await invoicesService.create({
      invoiceNumber: `ARTY-I${next()}`, date: TODAY, customerId,
      items: [{ description: "Sale", quantity: 1, unitPrice: 1000, vatRate: 15, taxCategoryCode: "S" }],
    }, uid);
    await invoicesService.approve(i.id, uid);
    return i.id as number;
  });
  const createNote = (as: As, original: number, customerId: number, documentType: "credit_note" | "debit_note" = "credit_note") => as(() => invoicesService.create({
    invoiceNumber: `ARTY-N${next()}`, date: TODAY, documentType, originalInvoiceId: original, noteReason: "Price adjusted", customerId,
    ...(documentType === "debit_note" ? { chargeSubstance: "price_change", chargeEventDate: TODAY } : {}),
    items: [{ description: "Adjustment", quantity: 1, unitCode: "PCE", unitPrice: 100, vatRate: 15, taxCategoryCode: "S" }],
  }, uid)) as Promise<any>;

  const rowOf = async (id: number) => (await pool.query(
    `SELECT status, icv, invoice_hash, issued_buyer, parties_captured_at FROM invoices WHERE id = $1`, [id])).rows[0];
  const docOf = async (id: number) => (await pool.query(`SELECT flow, signed_xml FROM einvoice_documents WHERE invoice_id = $1`, [id])).rows[0] ?? null;
  const maxIcv = async (co: string) => (await pool.query(`SELECT coalesce(max(icv), 0)::int m FROM invoices WHERE company_id = $1`, [co])).rows[0].m as number;
  /** What the signed XML states: its InvoiceTypeCode name and code, and the buyer's VAT number. */
  const xmlOf = (xml: string) => {
    const tc = xml.match(/<cbc:InvoiceTypeCode name="(\d{7})">(\d{3})<\/cbc:InvoiceTypeCode>/);
    const buyer = xml.match(/<cac:AccountingCustomerParty>([\s\S]*?)<\/cac:AccountingCustomerParty>/)?.[1] ?? "";
    return { name: tc?.[1] ?? null, code: tc?.[2] ?? null, buyerVat: buyer.match(/<cbc:CompanyID>([^<]*)</)?.[1] ?? null };
  };
  /** A note issued as `type`: cleared (standard, 01…) or reported (simplified, 02…). */
  const expectIssuedAs = async (noteId: number, type: "standard" | "simplified", code: "381" | "383", buyerVat: string | null) => {
    const doc = await docOf(noteId);
    expect(doc, "the onboarded company's note has its e-invoice document").not.toBeNull();
    expect({ flow: doc.flow, ...xmlOf(doc.signed_xml) }).toEqual({
      flow: type === "standard" ? "clearance" : "reporting",
      name: type === "standard" ? "0100000" : "0200000",
      code,
      buyerVat,
    });
  };
  const expectNothingIssued = async (noteId: number, co: string, icvBefore: number) => {
    const r = await rowOf(noteId);
    expect({ status: r.status, icv: r.icv, hash: r.invoice_hash, captured: r.parties_captured_at }).toEqual({ status: "draft", icv: null, hash: null, captured: null });
    expect(await docOf(noteId)).toBeNull();
    expect(await maxIcv(co), "no ICV was consumed").toBe(icvBefore);
  };

  /** Opening receivables through the product's own migration path (Batch 1C). */
  async function openingBatch(as: As, co: string, equityCode: string, parties: Array<{ sourceId: string; name: string; taxNumber?: string }>, items: Array<{ sourceId: string; party: string; number: string; status: string; uuid?: string }>) {
    const ar = items.length * 1150;
    const bank = (await as(() => bankAccountsService.create({ name: `ARTY Bank ${co.slice(0, 4)}`, bankName: "Riyad Bank", currency: "SAR" }))).id;
    const b = await as(() => migrationService.createBatch({ sourceSystem: "PreviousERP", cutoverDate: "2026-07-01" }, uid));
    await as(() => migrationService.importChart(b.id, { rows: [
      { sourceCode: "1100", sourceName: "Riyad Bank", sourceType: "asset", openingDebit: 10000, sourceRole: "bank", evidenceNote: "Riyad statement 30 Jun 2026, closing 10,000.00" },
      { sourceCode: "1200", sourceName: "Trade debtors", sourceType: "asset", openingDebit: ar, sourceRole: "receivable" },
      { sourceCode: equityCode, sourceName: `Share capital ${equityCode}`, sourceType: "equity", openingCredit: 10000 + ar },
    ] as any }, uid));
    const chart = await as(() => migrationService.getChart(b.id));
    const decide = async (code: string, body: any) => {
      const row = chart.rows.find((r: any) => r.sourceCode === code);
      await as(() => migrationService.decideChartRow(b.id, row!.id, body, uid));
    };
    await decide("1100", { decision: "map_to_bank", targetBankAccountId: bank });
    await decide("1200", { decision: "map_to_system", targetSystemCode: "AR" });
    // account codes are the organisation's: each company's batch creates its own equity account
    await decide(equityCode, { decision: "create" });
    await as(() => migrationStagingService.importParties(b.id, { rows: parties.map((p) => ({ partyType: "customer", ...p })) } as any, uid));
    await as(() => migrationStagingService.importOpenItems(b.id, { rows: items.map((i) => ({
      itemType: "ar", sourceId: i.sourceId, partySourceId: i.party, documentNumber: i.number, issueDate: "2026-06-01", dueDate: "2026-07-01",
      originalAmount: 1150, outstandingAmount: 1150, historicalVat: { category: "S", rate: 15 }, einvoicingStatus: i.status, ...(i.uuid ? { sourceUuid: i.uuid } : {}),
    })) } as any, uid));
    const v = await as(() => migrationValidationService.validate(b.id, uid));
    expect(v.ok, JSON.stringify(v.checks?.filter((c: { status: string }) => c.status === "fail") ?? v)).toBe(true);
    expect((await as(() => migrationCommitService.commit(b.id, uid))).status).toBe("committed");
    const out: Record<string, { id: number; customerId: number }> = {};
    for (const i of items) {
      const r = (await pool.query(`SELECT id, customer_id FROM invoices WHERE company_id = $1 AND invoice_number = $2 AND is_opening`, [co, i.number])).rows[0];
      out[i.number] = { id: r.id, customerId: r.customer_id };
    }
    return out;
  }

  beforeAll(async () => {
    await pool.query(`DELETE FROM zatca_credential_reminders WHERE company_id IN (SELECT id FROM companies WHERE organization_id IN ${h.ORGS})`);
    await pool.query(`DELETE FROM zatca_credentials WHERE company_id IN (SELECT id FROM companies WHERE organization_id IN ${h.ORGS})`);
    await h.cleanup();
    org = await h.mkOrg("x");
    coZ = (await pool.query(
      `INSERT INTO companies (organization_id, name, name_ar, cr_number, vat_number, fiscal_year_start,
                              building_number, street, district, city, postal_code, additional_number)
       VALUES ($1,'ARTY Onboarded Co','شركة','1010101010',$2,1,'1234','Seller Street','Olaya','Riyadh','12345','5678') RETURNING id`, [org, SELLER_VAT],
    )).rows[0].id;
    coP = await h.mkCompany(org, "ARTY Plain Co", "305454545454503");
    const csr: ZatcaCsrInput = {
      commonName: "SLP-EGS-ARTY", organizationName: "ARTY Onboarded Co", organizationalUnitName: "Riyadh Branch",
      countryName: "SA", invoiceType: "1100", locationAddress: "Riyadh", industryBusinessCategory: "Software",
      organizationIdentifier: SELLER_VAT, egsSerialNumber: "1-SLP|2-ARTY|3-EGS001", production: false,
    };
    const { credentialId } = await signingService.createCredential({ companyId: coZ, environment: loadEnv().ZATCA_ENVIRONMENT, csr });
    const certificatePem = await signingService.withCredentialKey(credentialId, ({ privateKey, publicKey }) => selfSignedCertificate(privateKey, publicKey));
    await signingService.activateCredential({ credentialId, certificatePem, csidSecret: "csid-secret", notBefore: new Date("2026-01-01T00:00:00Z"), notAfter: new Date("2031-01-01T00:00:00Z") });
    uid = await h.mkUser("x", PW, org);
    await h.start();
    expect(await h.login("x", h.email("x"), PW)).toBe(200);

    const z = await openingBatch(asZ, coZ, "3100",
      [{ sourceId: "C1", name: "Opening Buyer With VAT", taxNumber: "320000000000003" },
       { sourceId: "C2", name: "Opening Buyer With VAT Two", taxNumber: "330000000000003" },
       { sourceId: "C3", name: "Opening Buyer Without VAT" }],
      [{ sourceId: "S-C", party: "C1", number: "OLD-C", status: "cleared", uuid: "6f1e2d3c-0000-4000-8000-00000000000c" },
       { sourceId: "S-R", party: "C2", number: "OLD-R", status: "reported", uuid: "6f1e2d3c-0000-4000-8000-00000000000d" },
       { sourceId: "S-CN", party: "C3", number: "OLD-CN", status: "cleared", uuid: "6f1e2d3c-0000-4000-8000-00000000000e" },
       { sourceId: "S-P", party: "C1", number: "OLD-P", status: "pre_einvoicing" }]);
    opening.cleared = z["OLD-C"]!; opening.reported = z["OLD-R"]!; opening.clearedNoVat = z["OLD-CN"]!; opening.pre = z["OLD-P"]!;
    const p = await openingBatch(asP, coP, "3110",
      [{ sourceId: "D1", name: "Plain Opening Buyer" }],
      [{ sourceId: "S-PP", party: "D1", number: "OLD-PP", status: "pre_einvoicing" }]);
    opening.plainPre = p["OLD-PP"]!;

    cust.A = await mkCustomer("Buyer A (VAT at issue)", VAT_A);
    cust.B = await mkCustomer("Buyer B (no VAT at issue)", null);
    cust.C = await mkCustomer("Buyer C (plain company)", VAT_C);
    inv.A = await mkInvoice(asZ, cust.A);
    inv.B = await mkInvoice(asZ, cust.B);
    inv.C = await mkInvoice(asP, cust.C);
    // the fixtures are what the cases need: A was cleared as standard, B reported as simplified, C built no document
    expect({ flow: (await docOf(inv.A))?.flow, vat: (await rowOf(inv.A)).issued_buyer?.vatNumber }).toEqual({ flow: "clearance", vat: VAT_A });
    expect({ flow: (await docOf(inv.B))?.flow, vat: (await rowOf(inv.B)).issued_buyer?.vatNumber }).toEqual({ flow: "reporting", vat: null });
    expect({ doc: await docOf(inv.C), vat: (await rowOf(inv.C)).issued_buyer?.vatNumber }).toEqual({ doc: null, vat: VAT_C });

    // AFTER the originals: A loses its VAT number and changes its name and street; B gains a VAT number; C loses its
    // VAT number — each through the product.
    ok(await api("x", "PATCH", `/customers/${cust.A}`, { taxNumber: null, name: "Buyer A Renamed", street: "New Street" }), "edit A");
    ok(await api("x", "PATCH", `/customers/${cust.B}`, { taxNumber: VAT_ADDED }), "edit B");
    ok(await api("x", "PATCH", `/customers/${cust.C}`, { taxNumber: null, name: "Buyer C Renamed" }), "edit C");
    expect((await pool.query(`SELECT id, tax_number FROM customers WHERE id = ANY($1) ORDER BY id`, [[cust.A, cust.B, cust.C]])).rows)
      .toEqual([{ id: cust.A, tax_number: null }, { id: cust.B, tax_number: VAT_ADDED }, { id: cust.C, tax_number: null }]);
  }, 600_000);

  afterAll(async () => {
    await h.stop();
    await pool.query(`DELETE FROM zatca_credential_reminders WHERE company_id IN (SELECT id FROM companies WHERE organization_id IN ${h.ORGS})`);
    await pool.query(`DELETE FROM zatca_credentials WHERE company_id IN (SELECT id FROM companies WHERE organization_id IN ${h.ORGS})`);
    await h.cleanup();
  });

  it("🔴 AR-4: the VAT number REMOVED after a standard original — the credit and debit notes are still standard (cleared, 01…) and state the original's buyer", async () => {
    const original = (await rowOf(inv.A)).issued_buyer;
    for (const [type, code] of [["credit_note", "381"], ["debit_note", "383"]] as const) {
      const note = await createNote(asZ, inv.A, cust.A, type);
      await asZ(() => invoicesService.approve(note.id, uid));
      const r = await rowOf(note.id);
      expect(r.status, type).toBe("sent");
      expect(r.issued_buyer, `${type}: AR-4 D1 — the buyer exactly as the original captured it`).toEqual(original);
      expect(r.issued_buyer.name).toBe("Buyer A (VAT at issue)");
      await expectIssuedAs(note.id, "standard", code, VAT_A);
    }
  });

  it("🔴 AR-4: the VAT number ADDED after a simplified original — the note is still simplified (reported, 02…) and states the original's buyer", async () => {
    const note = await createNote(asZ, inv.B, cust.B);
    await asZ(() => invoicesService.approve(note.id, uid));
    expect((await rowOf(note.id)).issued_buyer).toEqual((await rowOf(inv.B)).issued_buyer);
    await expectIssuedAs(note.id, "simplified", "381", null);
  });

  it("🔴 AR-4 D1: the database refuses an issuing write that states a buyer other than the original's capture", async () => {
    const note = await createNote(asZ, inv.A, cust.A);
    const forge = async (buyerSql: string) => {
      const c = await pool.connect();
      try {
        await c.query("BEGIN");
        await c.query(
          `UPDATE invoices SET status = 'sent', invoice_hash = 'arty-forged', icv = 999001, issued_at = now(),
                  seller_name = (SELECT name FROM companies WHERE id = company_id), seller_vat_number = (SELECT vat_number FROM companies WHERE id = company_id),
                  issued_seller = invoice_seller_capture(company_id), issued_buyer = ${buyerSql}, parties_captured_at = now()
            WHERE id = $1`, [note.id]);
        return null;
      } catch (err) {
        return err as { constraint?: string; message: string };
      } finally {
        await c.query("ROLLBACK").catch(() => undefined);
        c.release();
      }
    };
    // the customer as recorded NOW (0133's rule for an invoice): refused for a note whose original captured its buyer
    const current = await forge(`invoice_buyer_capture(customer_id)`);
    expect(current?.constraint, current?.message).toBe("invoice_note_buyer_from_original");
    // a buyer block nobody recorded: refused
    const invented = await forge(`'{"name":"Someone Else"}'::jsonb`);
    expect(invented?.constraint, invented?.message).toBe("invoice_note_buyer_from_original");
    // the movement: the original's capture passes this trigger (the write is rolled back)
    const same = await forge(`(SELECT o.issued_buyer FROM invoices o WHERE o.id = ${inv.A})`);
    expect(same?.constraint ?? null, same?.message).toBeNull();
    expect((await rowOf(note.id)).status, "the forged writes were rolled back").toBe("draft");
  });

  it("🔴 AR-4: an OPENING original's type is the e-invoicing status the migration recorded — cleared → standard, reported → simplified, whatever the buyer's VAT number", async () => {
    const cleared = await createNote(asZ, opening.cleared.id, opening.cleared.customerId);
    await asZ(() => invoicesService.approve(cleared.id, uid));
    await expectIssuedAs(cleared.id, "standard", "381", "320000000000003");
    // the opening original has no capture, so the note states the customer as recorded at its own issue (0133's rule)
    expect((await rowOf(cleared.id)).issued_buyer?.name).toBe("Opening Buyer With VAT");

    const reported = await createNote(asZ, opening.reported.id, opening.reported.customerId);
    await asZ(() => invoicesService.approve(reported.id, uid));
    await expectIssuedAs(reported.id, "simplified", "381", "330000000000003");
  });

  it("🔴 AR-4: a cleared (standard) opening original whose customer has no VAT number — refused in words for an onboarded company; nothing issued", async () => {
    const note = await createNote(asZ, opening.clearedNoVat.id, opening.clearedNoVat.customerId);
    const before = await maxIcv(coZ);
    const r = await caught(asZ(() => invoicesService.approve(note.id, uid)));
    expect([r?.status, r?.code], r?.error).toEqual([422, "note_standard_buyer_vat_missing"]);
    expect(r!.error).toMatch(/OLD-CN/);
    expect(r!.errorAr, "the refusal is in Arabic too").toMatch(/الرقم الضريبي/);
    // Owner N3 / G2 (2026-12-10): "approve again" is always «ثم أعد الاعتماد».
    expect(r!.errorAr).toContain("أضف الرقم الضريبي للعميل ثم أعد الاعتماد. لم يُصدر شيء.");
    expect(r!.errorAr).not.toContain("اعتمد مرة أخرى");
    await expectNothingIssued(note.id, coZ, before);
  });

  it("🔴 AR-4 D2: an opening original issued before e-invoicing — no record states its type; refused in words for an onboarded company (AR-4-Q1); nothing issued", async () => {
    const note = await createNote(asZ, opening.pre.id, opening.pre.customerId);
    const before = await maxIcv(coZ);
    const r = await caught(asZ(() => invoicesService.approve(note.id, uid)));
    expect([r?.status, r?.code, r?.reason], r?.error).toEqual([422, "note_original_type_unknown", "pre_einvoicing"]);
    expect(r!.error).toMatch(/before e-invoicing/);
    expect(r!.errorAr, "the refusal is in Arabic too").toMatch(/قبل الفوترة الإلكترونية/);
    await expectNothingIssued(note.id, coZ, before);
  });

  it("AR-4: a company WITHOUT a ZATCA credential is not refused — a pre-e-invoicing opening original's note issues; D1 still fixes the buyer", async () => {
    const pre = await createNote(asP, opening.plainPre.id, opening.plainPre.customerId);
    await asP(() => invoicesService.approve(pre.id, uid));
    expect({ status: (await rowOf(pre.id)).status, doc: await docOf(pre.id) }).toEqual({ status: "sent", doc: null });

    const note = await createNote(asP, inv.C, cust.C);
    await asP(() => invoicesService.approve(note.id, uid));
    const r = await rowOf(note.id);
    expect({ status: r.status, doc: await docOf(note.id) }).toEqual({ status: "sent", doc: null });
    expect(r.issued_buyer, "AR-4 D1 holds in every company: the original's capture").toEqual((await rowOf(inv.C)).issued_buyer);
    expect(r.issued_buyer.vatNumber).toBe(VAT_C);
  });
});
