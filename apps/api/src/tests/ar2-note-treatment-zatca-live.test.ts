/**
 * 🔴 AR-2 at the LIVE ZATCA sandbox — the shape AR-2 creates, from REAL LEDGER ROWS.
 *
 * AR-2 makes a sales credit note take its VAT category, rate and exemption reason from the invoice it corrects. The
 * existing live note suite (credit-notes-zatca-live) corrects a STANDARD-rated invoice, so its notes stay S: no live
 * check sent a ZERO-RATED or EXEMPT credit note. This one does:
 *
 *   an original made by the invoices page's request (Z + VATEX-SA-32, E + VATEX-SA-29) → approved →
 *   a credit note made by the Credit & debit notes page's request (no category; the rate only) → approved →
 *   the rows read back out of Postgres → built → signed → POST /compliance/invoices.
 *
 * The DB-only cases run wherever there is a database (they are the red on the old code: the note's row and document
 * did not carry the original's treatment). The live cases skip loudly when the sandbox refuses the certificate; a
 * skip is NOT a pass (owner, 2026-12-08), and the merge waits for a run in which they ran.
 *
 * Endpoint: POST {sandbox}/compliance (CSID) and POST {sandbox}/compliance/invoices — document CONSTRUCTION at the
 * sandbox (an onboarding gate), not the production clearance/reporting path. Accepted = no errors; warnings are
 * printed verbatim, with the HTTP status, so a rate limit can never read as a rejection.
 */
process.env.SESSION_SECRET ??= "ar2-note-treatment-live-session-secret-0123456789";
process.env.PORT ??= "3000";
process.env.CORS_ALLOWED_ORIGINS ??= "http://localhost:5173";

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { beginTenantConnection, pool } from "@workspace/db";
import { releaseIssuedInvoicesForTeardown } from "./helpers/issuedInvoiceFixtures";
import { releasePostedJournalsForTeardown } from "./helpers/journalFixtures";
import { auditContext } from "../lib/auditContext";
import { invoicesService } from "../services/invoices.service";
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
const SLUG = "ar2-note-live";
const EMAIL = "ar2-note-live@test.local";

let certPem = "";
let auth = "";
let keyPair: ReturnType<typeof generateZatcaKeyPair>;
let ready = false;
let skipReason = "";

let orgId = "";
let companyId = "";
let userId = 0;
let customerId = 0;

/** The two cases — the original's treatment (zero-rated export of goods; exempt financial services) … */
const CASES = { Z: { category: "Z", reason: "VATEX-SA-32" }, E: { category: "E", reason: "VATEX-SA-29" } } as const;
/** … and the ids the product's write path gave them (a refused note keeps its error, for the assertion to name). */
const ids = { Z: { original: 0, note: 0, noteError: "" }, E: { original: 0, note: 0, noteError: "" } };

async function inTenant<T>(fn: () => Promise<T>): Promise<T> {
  const conn = await beginTenantConnection({ organizationId: orgId, companyId, role: "authenticated", actorUserId: userId });
  try {
    const out = await conn.run(() => auditContext.run({ userId, organizationId: orgId, ipAddress: "203.0.113.56" }, fn));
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
      commonName: "SLP-EGS-AR2-LIVE",
      organizationName: "Al-Rashid Trading Est.",
      organizationalUnitName: "Head Office",
      countryName: "SA",
      invoiceType: "1100",
      locationAddress: "Riyadh",
      industryBusinessCategory: "Trading",
      organizationIdentifier: SELLER_VAT,
      egsSerialNumber: "1-SLP|2-Platform|3-AR2-LIVE",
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
    `[AR-2 LIVE] ${label} → POST /compliance/invoices (sandbox): HTTP ${http}; status ${v.status ?? "(none returned)"}; ` +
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

  orgId = (await pool.query(`INSERT INTO organizations (name, slug) VALUES ('AR2 Note Live','${SLUG}') RETURNING id`)).rows[0].id;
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
    await pool.query(`INSERT INTO users (email, name, password_hash, role, is_active) VALUES ('${EMAIL}','AR2 Live',' ','admin',true) RETURNING id`)
  ).rows[0].id;
  await pool.query(`INSERT INTO organization_memberships (user_id, organization_id, role, status) VALUES ($1,$2,'admin','active')`, [userId, orgId]);
  // A VAT-registered buyer with a full national address ⇒ STANDARD documents.
  customerId = (
    await pool.query(
      `INSERT INTO customers
         (organization_id, name, name_ar, tax_number, cr_number,
          building_number, street, district, city, postal_code, additional_number, province, country)
       VALUES ($1,'Beta Logistics Co.','بيتا','311987654321003','2020202020',
               '4321','Prince Sultan Street','Al Rawdah','Jeddah','23456','9876','Makkah Region','SA')
       RETURNING id`,
      [orgId],
    )
  ).rows[0].id;

  let n = 0;
  for (const key of ["Z", "E"] as const) {
    const c = CASES[key];
    n++;
    // The invoices page's request for a zero-rated / exempt line: the category and the chosen code (the server stores
    // ZATCA's text for the code).
    const inv = await inTenant(() =>
      createApproved(invoicesService, {
        invoiceNumber: `INV-AR2L-${n}`, date: "2026-08-01", dueDate: "2026-08-31", customerId,
        items: [{ description: `Supply ${key}`, quantity: 10, unitPrice: 100, vatRate: 0, taxCategoryCode: c.category, taxExemptionReasonCode: c.reason }],
      }, userId),
    );
    ids[key].original = inv.id;
    // The Credit & debit notes page's request: no category — the rate (0) and the original only.
    try {
      const cn = await inTenant(() =>
        createApproved(invoicesService, {
          invoiceNumber: `CN-AR2L-${n}`, date: "2026-08-02", customerId, documentType: "credit_note",
          originalInvoiceId: inv.id, noteReason: "Goods returned",
          items: [{ description: `Returned ${key}`, quantity: 2, unitPrice: 100, vatRate: 0, unitCode: "PCE" }],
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
        "\n[AR-2 LIVE] SKIPPING the LIVE ZATCA check of ZERO-RATED and EXEMPT credit notes built from REAL LEDGER ROWS." +
        "\n           A skip is NOT a pass: AR-2's documents are unverified at ZATCA until this runs." +
        `\n           Reason: ${skipReason}` +
        "\n" + "=".repeat(78) + "\n",
    );
  }
}, 180_000);

afterAll(async () => {
  if (REAL_DB) await cleanup();
});

describe("AR-2 — zero-rated and exempt credit notes from REAL LEDGER ROWS, at the LIVE sandbox", () => {
  for (const key of ["Z", "E"] as const) {
    const c = CASES[key];

    it(`🔴 ${key}: the credit note made by the page's request carries the original's category, rate and exemption reason (its row)`, async (ctx) => {
      if (!REAL_DB) ctx.skip();
      expect(ids[key].noteError, "the product's write path refused the note").toBe("");
      const { rows } = await pool.query(
        `SELECT tax_category_code cat, vat_rate::float rate, tax_exemption_reason_code reason, (tax_exemption_reason_text IS NOT NULL AND tax_exemption_reason_text <> '') has_text
           FROM invoice_items WHERE invoice_id = $1 ORDER BY id`,
        [ids[key].note],
      );
      const [orig] = (
        await pool.query(`SELECT tax_exemption_reason_text text FROM invoice_items WHERE invoice_id = $1`, [ids[key].original])
      ).rows;
      expect(rows).toEqual([{ cat: c.category, rate: 0, reason: c.reason, has_text: true }]);
      const [noteText] = (await pool.query(`SELECT tax_exemption_reason_text text FROM invoice_items WHERE invoice_id = $1`, [ids[key].note])).rows;
      expect(noteText.text, "the note's reason text is the original's").toBe(orig.text);
    });

    it(`🔴 ${key}: the document built from the rows read back out of Postgres states it (line, tax subtotal, billing reference)`, async (ctx) => {
      if (!REAL_DB) ctx.skip();
      expect(ids[key].noteError, "the product's write path refused the note").toBe("");
      const input = await loadFromLedger(ids[key].note);
      expect(input.documentType).toBe("credit_note");
      expect(input.billingReference).toEqual({ invoiceNumber: `INV-AR2L-${key === "Z" ? 1 : 2}` });
      expect(input.lines.map((l) => ({ cat: l.taxCategory, pct: l.taxPercent, code: l.taxExemptionReasonCode }))).toEqual([
        { cat: c.category, pct: "0.00", code: c.reason },
      ]);
      expect(input.taxSubtotals.map((s) => ({ cat: s.category, code: s.exemptionReasonCode }))).toEqual([{ cat: c.category, code: c.reason }]);
      const xml = buildInvoiceXml(input);
      expect(xml).toMatch(new RegExp(`<cbc:TaxExemptionReasonCode>${c.reason}</cbc:TaxExemptionReasonCode>`));
      expect(xml).not.toMatch(/<cac:ClassifiedTaxCategory>\s*<cbc:ID>S<\/cbc:ID>/);
    });

    it(`🔴 ${key}: the ORIGINAL ${key === "Z" ? "zero-rated" : "exempt"} invoice from the ledger is accepted by ZATCA (the known-present case)`, async (ctx) => {
      if (!ready) ctx.skip();
      expectAccepted(`${key} original invoice`, await submitFromLedger(ids[key].original));
    }, 120_000);

    it(`🔴 ${key}: the ${key === "Z" ? "ZERO-RATED" : "EXEMPT"} CREDIT NOTE from the ledger is accepted by ZATCA — no errors, warnings recorded`, async (ctx) => {
      if (!ready) ctx.skip();
      expect(ids[key].noteError, "the product's write path refused the note").toBe("");
      expectAccepted(`${key} credit note`, await submitFromLedger(ids[key].note));
    }, 120_000);
  }
});
