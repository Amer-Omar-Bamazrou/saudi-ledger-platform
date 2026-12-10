/**
 * EINV-F2 (owner decision, 2026-12-10) — the e-invoice document stores the status and the warnings ZATCA's
 * response actually carries.
 *
 * ZATCA's clearance and reporting responses (Developer Portal Manual, §2.3.10.6 p.61 and §2.3.10.5 p.53 — the
 * Integration Sandbox's own output) carry:
 *   - `clearanceStatus` (clearance) / `reportingStatus` (reporting): CLEARED / NOT_CLEARED, REPORTED / NOT_REPORTED;
 *   - `validationResults.warningMessages` (and `validationResults.status`: PASS / WARNING / ERROR).
 * They carry no top-level `status` and no top-level `warnings`: that shape is only the manual's FAQ placeholder
 * (pp.83–84, `"invoiceHash": "TODO Add Invoice Hash", "status": "Reported"`), which the mapping read, so
 * `zatca_status` and `zatca_warnings` were always empty.
 *
 * Mocked at the HTTP boundary (the real provider and worker run): these prove the MAPPING and the STORE. What ZATCA
 * sends is proven live in ap4-advance-zatca-live.test.ts, part 2 (EINV-F2).
 *
 * DB-backed parts skip on the DB-free placeholder.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { pool } from "@workspace/db";
import { releaseIssuedInvoicesForTeardown, writeIssuedFixture } from "./helpers/issuedInvoiceFixtures";
import { deleterFor } from "./helpers/replica";
import { EInvoiceWorker } from "../services/einvoice/outbox/worker";
import { mapZatcaResponse } from "../services/einvoice/zatca/errorMapping";
import type { ZatcaHttpClient, ZatcaResponse } from "../services/einvoice/zatca/zatcaHttpClient";
import { createZatcaDirectProvider } from "../services/einvoice/zatca/zatcaDirectProvider";

const url = process.env.DATABASE_URL;
const REAL_DB = !!url && !url.includes("placeholder");
const describeDb = REAL_DB ? describe : describe.skip;
const SLUG = "einv-f2-status";

const INFO = { type: "INFO", code: "XSD_ZATCA_VALID", category: "XSD validation", message: "Complied with UBL 2.1 standards in line with ZATCA specifications", status: "PASS" };
const WARNING = { type: "WARNING", code: "BR-CO-16", category: "EN_16931", message: "Amount due for payment (BT-115) = Invoice total amount with VAT (BT-112) -Paid amount (BT-113) +Rounding amount (BT-114).", status: "WARNING" };
const ERROR = { type: "ERROR", code: "BR-KSA-74", category: "KSA", message: "Prepayment document type code must be 386", status: "ERROR" };

const answer = (httpStatus: number, body: Record<string, unknown>): ZatcaResponse => ({ httpStatus, body, networkFailure: false, errorMessage: null });
/** Manual p.61, "Result (200)": the clearance response. */
const CLEARED = answer(200, { validationResults: { infoMessages: [INFO], warningMessages: [], errorMessages: [], status: "PASS" }, clearanceStatus: "CLEARED", clearedInvoice: "PENsZWFyZWQvPg==" });
/** The same, accepted with a warning (202). */
const CLEARED_WARNING = answer(202, { validationResults: { infoMessages: [INFO], warningMessages: [WARNING], errorMessages: [], status: "WARNING" }, clearanceStatus: "CLEARED", clearedInvoice: "PENsZWFyZWQvPg==" });
/** Manual p.53, "Result (200)": the reporting response. */
const REPORTED_WARNING = answer(202, { validationResults: { infoMessages: [INFO], warningMessages: [WARNING], errorMessages: [], status: "WARNING" }, reportingStatus: "REPORTED" });
/** A rejection: ERROR / NOT_CLEARED (the sandbox's answer to a planted BR-KSA-74, ap4-advance-zatca-live.test.ts). */
const NOT_CLEARED = answer(400, { validationResults: { infoMessages: [INFO], warningMessages: [WARNING], errorMessages: [ERROR], status: "ERROR" }, clearanceStatus: "NOT_CLEARED", clearedInvoice: null });
/** Technical Guideline v2 p.77: a reporting rejection answers NOT_REPORTED. */
const NOT_REPORTED = answer(400, { validationResults: { infoMessages: [INFO], warningMessages: [], errorMessages: [ERROR], status: "ERROR" }, reportingStatus: "NOT_REPORTED" });

describe("EINV-F2 — the mapping reads the fields ZATCA sends (DB-free)", () => {
  it("🔴 clearance: the status is clearanceStatus, the warnings are validationResults.warningMessages", () => {
    const ok = mapZatcaResponse(CLEARED, "clearance");
    expect([ok.status, ok.zatcaStatus, ok.warnings]).toEqual(["cleared", "CLEARED", []]);
    const warned = mapZatcaResponse(CLEARED_WARNING, "clearance");
    expect([warned.status, warned.zatcaStatus, warned.warnings]).toEqual(["cleared", "CLEARED", [WARNING]]);
  });

  it("🔴 reporting: the status is reportingStatus, the warnings are validationResults.warningMessages", () => {
    const r = mapZatcaResponse(REPORTED_WARNING, "reporting");
    expect([r.status, r.zatcaStatus, r.warnings]).toEqual(["reported", "REPORTED", [WARNING]]);
  });

  it("🔴 a rejection keeps ZATCA's own status (NOT_CLEARED / NOT_REPORTED); its errors stay the raw response, as before", () => {
    const c = mapZatcaResponse(NOT_CLEARED, "clearance");
    expect([c.status, c.zatcaStatus, c.retryable, c.warnings]).toEqual(["failed", "NOT_CLEARED", false, [WARNING]]);
    expect(c.errors).toEqual([{ httpStatus: 400, body: NOT_CLEARED.body }]);
    const r = mapZatcaResponse(NOT_REPORTED, "reporting");
    expect([r.status, r.zatcaStatus]).toEqual(["failed", "NOT_REPORTED"]);
  });

  it("each flow reads its own field, and a top-level `status` (the manual's FAQ placeholder) is not read", () => {
    // a reporting answer read as clearance, and the reverse: the other flow's field is not taken
    expect(mapZatcaResponse(REPORTED_WARNING, "clearance").zatcaStatus).toBeNull();
    expect(mapZatcaResponse(CLEARED, "reporting").zatcaStatus).toBeNull();
    // the placeholder shape ZATCA does not send
    const placeholder = mapZatcaResponse(answer(200, { invoiceHash: "x", status: "Reported", warnings: [WARNING], errors: null }), "reporting");
    expect([placeholder.status, placeholder.zatcaStatus, placeholder.warnings]).toEqual(["reported", null, null]);
  });

  it("no answer, or a 303, still stores no ZATCA status (unchanged)", () => {
    expect(mapZatcaResponse({ httpStatus: null, body: null, networkFailure: true, errorMessage: "ETIMEDOUT" }, "clearance").zatcaStatus).toBeNull();
    expect(mapZatcaResponse(answer(303, { clearanceStatus: "NOT_CLEARED" }), "clearance").zatcaStatus).toBeNull();
  });
});

describeDb("EINV-F2 — the worker stores ZATCA's status and warnings on the document", () => {
  let orgId = "";
  let companyId = "";
  let customerId = 0;
  let seq = 0;

  const cleanup = async () => {
    const O = `(SELECT id FROM organizations WHERE slug = '${SLUG}')`;
    await releaseIssuedInvoicesForTeardown(`organization_id IN ${O}`);
    await pool.query(`DELETE FROM einvoice_documents WHERE organization_id IN ${O}`);
    await pool.query(`DELETE FROM invoices WHERE organization_id IN ${O}`);
    await pool.query(`DELETE FROM customers WHERE organization_id IN ${O}`);
    await pool.query(`DELETE FROM companies WHERE organization_id IN ${O}`);
    await deleterFor(pool, "audit_logs").query(`DELETE FROM audit_logs WHERE organization_id IN ${O}`);
    await pool.query(`DELETE FROM organizations WHERE slug = '${SLUG}'`);
  };

  /** An issued invoice and its queued document, planted as approval writes them. */
  const queue = async (flow: "clearance" | "reporting"): Promise<number> => {
    seq += 1;
    const inv = (await writeIssuedFixture(
      `INSERT INTO invoices (organization_id, company_id, invoice_number, date, customer_id, status) VALUES ($1,$2,$3,'2026-04-01',$4,'sent') RETURNING id`,
      [orgId, companyId, `F2-${seq}`, customerId],
    )).rows[0].id as number;
    await writeIssuedFixture(
      `INSERT INTO einvoice_documents (organization_id, company_id, invoice_id, flow, status, invoice_hash, signed_xml, zatca_uuid)
       VALUES ($1,$2,$3,$4,'pending','SGVsbG8=','<Invoice/>', gen_random_uuid())`,
      [orgId, companyId, inv, flow],
    );
    return inv;
  };
  /** ZATCA answers every request with `r`, through the real provider and worker. */
  const answerWith = (r: ZatcaResponse) => {
    const client: ZatcaHttpClient = { send: async () => r };
    return new EInvoiceWorker({
      provider: createZatcaDirectProvider({ client, resolveTransportCredentials: async () => ({ certificateBase64: "CERT", secret: "SECRET" }) }),
      organizationId: orgId,
    }).runOnce();
  };
  const stored = async (invoiceId: number) =>
    (await pool.query(`SELECT status, zatca_status, zatca_warnings, last_error FROM einvoice_documents WHERE invoice_id = $1`, [invoiceId])).rows[0];

  beforeAll(async () => {
    await cleanup();
    orgId = (await pool.query(`INSERT INTO organizations (name, slug, verification_status) VALUES ('EINV-F2','${SLUG}','approved') RETURNING id`)).rows[0].id;
    companyId = (await pool.query(`INSERT INTO companies (organization_id, name) VALUES ($1,'F2 Co') RETURNING id`, [orgId])).rows[0].id;
    customerId = (await pool.query(`INSERT INTO customers (organization_id, name) VALUES ($1,'Cust') RETURNING id`, [orgId])).rows[0].id;
  });
  afterAll(cleanup);
  beforeEach(async () => {
    await writeIssuedFixture(`DELETE FROM einvoice_documents WHERE organization_id = $1`, [orgId]);
  });

  it("🔴 a cleared document stores CLEARED and ZATCA's warnings (none)", async () => {
    const inv = await queue("clearance");
    expect(await answerWith(CLEARED)).toBe(1);
    const d = await stored(inv);
    expect([d.status, d.zatca_status, d.zatca_warnings]).toEqual(["cleared", "CLEARED", []]);
  });

  it("🔴 a document accepted with a warning stores the warning, as ZATCA sent it", async () => {
    const cleared = await queue("clearance");
    expect(await answerWith(CLEARED_WARNING)).toBe(1);
    expect(await stored(cleared)).toMatchObject({ status: "cleared", zatca_status: "CLEARED", zatca_warnings: [WARNING] });
    const reported = await queue("reporting");
    expect(await answerWith(REPORTED_WARNING)).toBe(1);
    expect(await stored(reported)).toMatchObject({ status: "reported", zatca_status: "REPORTED", zatca_warnings: [WARNING] });
  });

  it("🔴 a rejected document stores NOT_CLEARED beside the raw response it already kept (needs review, unchanged)", async () => {
    const inv = await queue("clearance");
    expect(await answerWith(NOT_CLEARED)).toBe(1);
    const d = await stored(inv);
    expect([d.status, d.zatca_status]).toEqual(["needs_review", "NOT_CLEARED"]);
    expect(d.last_error).toEqual([{ httpStatus: 400, body: NOT_CLEARED.body }]);
  });
});
