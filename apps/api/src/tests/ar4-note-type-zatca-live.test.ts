/**
 * 🔴 AR-4 at the LIVE ZATCA sandbox — a note of its ORIGINAL's issued type, stating its original's buyer, from REAL
 * LEDGER ROWS, when the customer's details changed after the original was issued.
 *
 * AR-4: a sales note's e-invoice type (standard 01… / simplified 02…) and its buyer come from the invoice it corrects as
 * that invoice was issued, never from the customer record as it stands when the note is issued. No live check sent such
 * a note. This one does, for both types:
 *
 *   A — a STANDARD original (the buyer had a VAT number) → the customer then LOSES its VAT number and is renamed →
 *       a credit note: standard (0100000), stating the original's buyer, VAT number included;
 *   B — a SIMPLIFIED original (no VAT number) → the customer then GAINS a VAT number and is renamed →
 *       a credit note: simplified (0200000), stating the original's buyer, no VAT number.
 *
 * Every write goes through the product (invoices service create + approve; the customer edit through the customers
 * service); the documents are built from the rows read back out of Postgres, signed and sent to the sandbox's
 * compliance check. The DB-only cases run wherever there is a database (the red on the old code: the note took the
 * customer's current details); the live cases skip loudly when the sandbox refuses the certificate — a skip is NOT a
 * pass (owner, 2026-12-08), and the merge waits for a run in which they ran.
 *
 * Endpoint: POST {sandbox}/compliance (CSID) and POST {sandbox}/compliance/invoices — document CONSTRUCTION at the
 * sandbox (an onboarding gate), not the production clearance/reporting path. Accepted = no errors; warnings are printed
 * verbatim with the HTTP status, so a rate limit can never read as a rejection.
 */
process.env.SESSION_SECRET ??= "ar4-note-type-live-session-secret-0123456789";
process.env.PORT ??= "3000";
process.env.CORS_ALLOWED_ORIGINS ??= "http://localhost:5173";

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { beginTenantConnection, pool } from "@workspace/db";
import { releaseIssuedInvoicesForTeardown } from "./helpers/issuedInvoiceFixtures";
import { releasePostedJournalsForTeardown } from "./helpers/journalFixtures";
import { auditContext } from "../lib/auditContext";
import { invoicesService } from "../services/invoices.service";
import { customersService } from "../services/customers.service";
import { loadEInvoiceInput } from "../services/einvoice/einvoiceInput.loader";
import { invoicesRepository } from "../repositories/invoices.repository";
import { buildInvoiceXml } from "../services/einvoice/ubl/buildInvoiceXml";
import { assembleSignedInvoice } from "../services/einvoice/crypto/assembleSignedInvoice";
import { generateZatcaKeyPair } from "../services/einvoice/crypto/keys";
import { buildZatcaCsr } from "../services/einvoice/crypto/csr";
import { createApproved } from "./helpers/createApproved";
import { replica } from "./helpers/replica";
import { tokenToPem } from "../services/einvoice/onboarding/zatcaOnboardingClient";

const BASE = process.env.ZATCA_SANDBOX_BASE ?? "https://gw-fatoora.zatca.gov.sa/e-invoicing/developer-portal";
const url = process.env.DATABASE_URL;
const REAL_DB = !!url && !url.includes("placeholder");
const LIVE_DISABLED = process.env.ZATCA_LIVE_TESTS === "0";

const SELLER_VAT = "310123456789013"; // on the documents AND in the CSR — ZATCA requires they match
const SLUG = "ar4-note-live";
const EMAIL = "ar4-note-live@test.local";
const VAT_A = "311987654321003"; // A's VAT number when its original was issued (then removed)
const VAT_ADDED = "311111111111113"; // the VAT number B gains AFTER its original was issued

let certPem = "";
let auth = "";
let keyPair: ReturnType<typeof generateZatcaKeyPair>;
let ready = false;
let skipReason = "";

let orgId = "";
let companyId = "";
let userId = 0;

/** The two cases: the type the original was issued as, and the ids the product's write path gave them. */
const CASES = {
  A: { type: "standard", name: "0100000", buyerVat: VAT_A as string | null, originalName: "Beta Logistics Co." },
  B: { type: "simplified", name: "0200000", buyerVat: null as string | null, originalName: "Gamma Retail Customer" },
} as const;
const ids = { A: { customer: 0, original: 0, note: 0, noteError: "" }, B: { customer: 0, original: 0, note: 0, noteError: "" } };

async function inTenant<T>(fn: () => Promise<T>): Promise<T> {
  const conn = await beginTenantConnection({ organizationId: orgId, companyId, role: "authenticated", actorUserId: userId });
  try {
    const out = await conn.run(() => auditContext.run({ userId, organizationId: orgId, ipAddress: "203.0.113.57" }, fn));
    await conn.commit();
    return out;
  } catch (err) {
    await conn.rollback();
    throw err;
  }
}

const cleanup = async () => {
  const org = `(SELECT id FROM organizations WHERE slug = '${SLUG}')`;
  const usr = `(SELECT id FROM users WHERE email = '${EMAIL}')`;
  await releasePostedJournalsForTeardown(`organization_id IN ${org}`);
  await pool.query(`DELETE FROM journal_entry_lines WHERE organization_id IN ${org}`);
  await pool.query(`DELETE FROM journal_entries WHERE organization_id IN ${org}`);
  await releaseIssuedInvoicesForTeardown(`organization_id IN ${org}`);
  await pool.query(`DELETE FROM invoice_items WHERE organization_id IN ${org}`);
  await pool.query(`DELETE FROM invoices WHERE organization_id IN ${org} AND document_type <> 'invoice'`);
  await pool.query(`DELETE FROM invoice_payments WHERE invoice_id IN (SELECT id FROM invoices WHERE organization_id IN ${org})`);
  await pool.query(`DELETE FROM invoices WHERE organization_id IN ${org}`);
  await replica(pool).query(`DELETE FROM audit_logs WHERE organization_id IN ${org} OR user_id IN ${usr}`);
  await pool.query(`DELETE FROM customers WHERE organization_id IN ${org}`);
  await pool.query(`DELETE FROM organization_memberships WHERE user_id IN ${usr} OR organization_id IN ${org}`);
  await pool.query(`DELETE FROM users WHERE email = '${EMAIL}'`);
  await pool.query(`DELETE FROM companies WHERE organization_id IN ${org}`);
  await pool.query(`DELETE FROM organizations WHERE slug = '${SLUG}'`);
};

async function obtainCsid(): Promise<void> {
  keyPair = generateZatcaKeyPair();
  const csrPem = buildZatcaCsr(
    {
      commonName: "SLP-EGS-AR4-LIVE",
      organizationName: "Al-Rashid Trading Est.",
      organizationalUnitName: "Head Office",
      countryName: "SA",
      invoiceType: "1100", // standard AND simplified
      locationAddress: "Riyadh",
      industryBusinessCategory: "Trading",
      organizationIdentifier: SELLER_VAT,
      egsSerialNumber: "1-SLP|2-Platform|3-AR4-LIVE",
      production: false,
    },
    keyPair.privateKey,
    keyPair.publicKey,
  );
  const res = await fetch(`${BASE}/compliance`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json", "Accept-Version": "V2", OTP: "123456" },
    body: JSON.stringify({ csr: Buffer.from(csrPem, "utf8").toString("base64") }),
  });
  const text = await res.text();
  let body: Record<string, string> = {};
  try { body = JSON.parse(text) as Record<string, string>; } catch { /* a non-JSON answer (a rate limit page) */ }
  if (res.status !== 200 || !body.binarySecurityToken) throw new Error(`no compliance CSID: HTTP ${res.status} ${text.slice(0, 160)}`);
  certPem = tokenToPem(body.binarySecurityToken);
  auth = "Basic " + Buffer.from(`${body.binarySecurityToken}:${body.secret}`).toString("base64");
}

interface Message { code: string; message: string; category?: string; type?: string; status?: string }
interface Validation { status?: string; errorMessages?: Message[]; warningMessages?: Message[] }

/** Resolve the chain head the way issuance does, then build the model — from the row in Postgres. */
async function loadFromLedger(invoiceId: number) {
  return inTenant(async () => {
    const [inv] = await invoicesRepository.findById(invoiceId);
    const pih = await invoicesRepository.zatcaPreviousInvoiceHash(inv.companyId, invoiceId);
    return loadEInvoiceInput(invoiceId, pih);
  });
}

/** What a built document states: its InvoiceTypeCode name and code. */
function typeCodeOf(xml: string): { name: string; code: string } | null {
  const m = xml.match(/<cbc:InvoiceTypeCode name="(\d{7})">(\d{3})<\/cbc:InvoiceTypeCode>/);
  return m ? { name: m[1]!, code: m[2]! } : null;
}

/** Load an ISSUED row from Postgres, sign it, ask ZATCA; return the HTTP status with the validation result. */
async function submitFromLedger(invoiceId: number): Promise<{ http: number; v: Validation }> {
  const input = await loadFromLedger(invoiceId);
  const assembled = assembleSignedInvoice({
    xml: buildInvoiceXml(input),
    certificatePem: certPem,
    privateKey: keyPair.privateKey,
    publicKey: keyPair.publicKey,
    qr: {
      sellerName: input.seller.legalName,
      vatNumber: input.seller.vatNumber ?? SELLER_VAT,
      issuedAt: input.issuedAt,
      totalWithVat: input.taxInclusiveTotal,
      vatTotal: input.taxTotal,
    },
  });
  const res = await fetch(`${BASE}/compliance/invoices`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json", Accept: "application/json", "Accept-Version": "V2", "Accept-Language": "en", Authorization: auth,
    },
    body: JSON.stringify({ invoiceHash: assembled.invoiceHash, uuid: input.uuid, invoice: Buffer.from(assembled.signedXml, "utf8").toString("base64") }),
  });
  const text = await res.text();
  let v: Validation = {};
  try { v = (JSON.parse(text) as { validationResults?: Validation }).validationResults ?? {}; } catch { /* non-JSON: v stays empty */ }
  return { http: res.status, v };
}

/** Accepted = a validation result with NO errors (PASS, or WARNING with its warnings printed verbatim). */
function expectAccepted(label: string, { http, v }: { http: number; v: Validation }): void {
  const errors = v.errorMessages ?? [];
  const warnings = v.warningMessages ?? [];
  console.log(
    `[AR-4 LIVE] ${label} → POST /compliance/invoices (sandbox): HTTP ${http}; status ${v.status ?? "(none returned)"}; ` +
      `errors ${JSON.stringify(errors)}; warnings ${JSON.stringify(warnings)}`,
  );
  expect(
    { label, http, statusReturned: v.status !== undefined, errors: errors.map((e) => `${e.code}: ${e.message}`) },
    `ZATCA did not accept the ${label} built from REAL LEDGER ROWS (HTTP ${http}). DIAGNOSE the DB→document path.`,
  ).toEqual({ label, http: expect.any(Number), statusReturned: true, errors: [] });
  expect(["PASS", "WARNING"], `${label}: status`).toContain(v.status);
}

beforeAll(async () => {
  if (!REAL_DB) {
    skipReason = "no real DATABASE_URL";
    return;
  }
  await cleanup();

  orgId = (await pool.query(`INSERT INTO organizations (name, slug) VALUES ('AR4 Note Live','${SLUG}') RETURNING id`)).rows[0].id;
  companyId = (
    await pool.query(
      `INSERT INTO companies
         (organization_id, name, name_ar, cr_number, vat_number,
          building_number, street, district, city, postal_code, additional_number)
       VALUES ($1,'Al-Rashid Trading Est.','مؤسسة الراشد','1010101010',$2,
               '1234','King Fahd Road','Al Olaya','Riyadh','12345','6789')
       RETURNING id`,
      [orgId, SELLER_VAT],
    )
  ).rows[0].id;
  userId = (
    await pool.query(`INSERT INTO users (email, name, password_hash, role, is_active) VALUES ('${EMAIL}','AR4 Live',' ','admin',true) RETURNING id`)
  ).rows[0].id;
  await pool.query(`INSERT INTO organization_memberships (user_id, organization_id, role, status) VALUES ($1,$2,'admin','active')`, [userId, orgId]);

  // A: a VAT-registered buyer with a full national address ⇒ its original is STANDARD.
  // B: a buyer with no VAT number ⇒ its original is SIMPLIFIED.
  const mkCustomer = async (name: string, vat: string | null) => (await pool.query(
    `INSERT INTO customers
       (organization_id, name, name_ar, tax_number, cr_number,
        building_number, street, district, city, postal_code, additional_number, province, country)
     VALUES ($1,$2,'مشتري',$3,'2020202020','4321','Prince Sultan Street','Al Rawdah','Jeddah','23456','9876','Makkah Region','SA')
     RETURNING id`,
    [orgId, name, vat],
  )).rows[0].id as number;
  ids.A.customer = await mkCustomer(CASES.A.originalName, VAT_A);
  ids.B.customer = await mkCustomer(CASES.B.originalName, null);

  let n = 0;
  for (const key of ["A", "B"] as const) {
    n++;
    const inv = await inTenant(() =>
      createApproved(invoicesService, {
        invoiceNumber: `INV-AR4L-${n}`, date: "2026-08-01", dueDate: "2026-08-31", customerId: ids[key].customer,
        items: [{ description: `Freight ${key}`, quantity: 10, unitPrice: 100, vatRate: 15, taxCategoryCode: "S" }],
      }, userId),
    );
    ids[key].original = inv.id;
  }

  // AFTER the originals were issued, through the product: A loses its VAT number, is renamed and moves street;
  // B gains a VAT number and is renamed.
  await inTenant(() => customersService.update(ids.A.customer, { taxNumber: null, name: "Beta Logistics Renamed", street: "New Street" }));
  await inTenant(() => customersService.update(ids.B.customer, { taxNumber: VAT_ADDED, name: "Gamma Now VAT-registered" }));

  // The Credit & debit notes page's request against each original (its customer; no category — the rate only).
  for (const key of ["A", "B"] as const) {
    try {
      const cn = await inTenant(() =>
        createApproved(invoicesService, {
          invoiceNumber: `CN-AR4L-${key}`, date: "2026-08-02", customerId: ids[key].customer, documentType: "credit_note",
          originalInvoiceId: ids[key].original, noteReason: "Goods returned",
          items: [{ description: `Returned freight ${key}`, quantity: 2, unitPrice: 100, vatRate: 15, unitCode: "PCE" }],
        }, userId),
      );
      ids[key].note = cn.id;
    } catch (err) {
      ids[key].noteError = String(err);
    }
  }

  if (LIVE_DISABLED) {
    skipReason = "ZATCA_LIVE_TESTS=0";
    return;
  }
  try {
    await obtainCsid();
    ready = true;
  } catch (err) {
    skipReason = String(err);
  }
  if (!ready) {
    console.warn(
      "\n" + "=".repeat(78) +
        "\n[AR-4 LIVE] SKIPPING the LIVE ZATCA check of notes of their ORIGINAL's type, built from REAL LEDGER ROWS." +
        "\n           A skip is NOT a pass: AR-4's documents are unverified at ZATCA until this runs." +
        `\n           Reason: ${skipReason}` +
        "\n" + "=".repeat(78) + "\n",
    );
  }
}, 180_000);

afterAll(async () => {
  if (REAL_DB) await cleanup();
});

describe("AR-4 — notes of their ORIGINAL's type and buyer, the customer changed after the original, at the LIVE sandbox", () => {
  it("the fixture: the customers changed AFTER their originals were issued, and the originals' captures kept what was issued", async (ctx) => {
    if (!REAL_DB) ctx.skip();
    const cust = (await pool.query(`SELECT id, name, tax_number FROM customers WHERE id = ANY($1) ORDER BY id`, [[ids.A.customer, ids.B.customer]])).rows;
    expect(cust).toEqual([
      { id: ids.A.customer, name: "Beta Logistics Renamed", tax_number: null },
      { id: ids.B.customer, name: "Gamma Now VAT-registered", tax_number: VAT_ADDED },
    ]);
    for (const key of ["A", "B"] as const) {
      const [r] = (await pool.query(`SELECT issued_buyer FROM invoices WHERE id = $1`, [ids[key].original])).rows;
      expect({ name: r.issued_buyer?.name, vat: r.issued_buyer?.vatNumber ?? null }, `${key} original's capture`).toEqual({
        name: CASES[key].originalName, vat: CASES[key].buyerVat,
      });
    }
  });

  for (const key of ["A", "B"] as const) {
    const c = CASES[key];

    it(`🔴 ${key}: the credit note states the ORIGINAL's buyer (its row's capture), not the customer as it stands now`, async (ctx) => {
      if (!REAL_DB) ctx.skip();
      expect(ids[key].noteError, "the product's write path refused the note").toBe("");
      const rows = (await pool.query(`SELECT id, issued_buyer FROM invoices WHERE id = ANY($1)`, [[ids[key].original, ids[key].note]])).rows;
      const original = rows.find((r) => r.id === ids[key].original)!.issued_buyer;
      const note = rows.find((r) => r.id === ids[key].note)!.issued_buyer;
      expect({ name: note?.name, vat: note?.vatNumber ?? null }).toEqual({ name: c.originalName, vat: c.buyerVat });
      expect(note).toEqual(original);
    });

    it(`🔴 ${key}: the document built from the rows read back out of Postgres is ${c.type} (${c.name}, 381) and names the original's buyer`, async (ctx) => {
      if (!REAL_DB) ctx.skip();
      expect(ids[key].noteError, "the product's write path refused the note").toBe("");
      const input = await loadFromLedger(ids[key].note);
      expect({ documentType: input.documentType, subtype: input.subtype }).toEqual({ documentType: "credit_note", subtype: c.type });
      expect(input.billingReference).toEqual({ invoiceNumber: `INV-AR4L-${key === "A" ? 1 : 2}` });
      const xml = buildInvoiceXml(input);
      expect(typeCodeOf(xml)).toEqual({ name: c.name, code: "381" });
      if (c.buyerVat) expect(xml, "the original's buyer VAT number").toContain(c.buyerVat);
      expect(xml, "the VAT number the customer gained afterwards").not.toContain(VAT_ADDED);
      expect(xml, "the customer's name now").not.toMatch(/Renamed|Now VAT-registered/);
    });

    it(`🔴 ${key}: the ${c.type.toUpperCase()} ORIGINAL from the ledger is accepted by ZATCA (the known-present case)`, async (ctx) => {
      if (!ready) ctx.skip();
      expectAccepted(`${key} ${c.type} original invoice`, await submitFromLedger(ids[key].original));
    }, 120_000);

    it(`🔴 ${key}: the ${c.type.toUpperCase()} CREDIT NOTE from the ledger is accepted by ZATCA as ${c.type} — no errors, warnings recorded`, async (ctx) => {
      if (!ready) ctx.skip();
      expect(ids[key].noteError, "the product's write path refused the note").toBe("");
      const input = await loadFromLedger(ids[key].note);
      expect(typeCodeOf(buildInvoiceXml(input))?.name, "submitted as").toBe(c.name);
      expectAccepted(`${key} ${c.type} credit note`, await submitFromLedger(ids[key].note));
    }, 120_000);
  }
});
