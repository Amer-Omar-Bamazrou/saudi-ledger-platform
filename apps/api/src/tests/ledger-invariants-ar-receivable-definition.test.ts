/**
 * The ledger invariant sweep's AR-to-GL tie (`ar_gl_vs_subledger_by_customer`, scripts/ledgerInvariants.ts) reads
 * the product's own definition of a receivable, `receivableInBooks` (owner decision 2 of 2026-12-10; Stage 1b
 * A03-G03): invoices AND debit notes, in the books, not a reversed opening item, and not an invoice whose correction
 * is issued. The sweep used to build its own set (invoices only, superseded included) while its GL side summed every
 * AR line of the customer. That gave a false ✗ for an open debit note, and another for a corrected rejection.
 *
 * One run of the script over one organization, three customers:
 *   - Y: an invoice and an open debit note, all correct → absent from the report (the old set left the note out:
 *     GL 172.50 against 115.00);
 *   - Z: an invoice ZATCA rejected, and its issued correction → absent (the old set counted both: 2300 against 1150);
 *   - X: the same as Y, with a lie PLANTED on the debit note's paid cache → present, and its subledger figure carries
 *     the debit note (162.50, where the old set would show 115.00). So the absences above are not vacuous.
 * Plus the two forms of the definition (Drizzle and plain text) select the same rows over the whole table.
 *
 * DB-backed (sl_test / CI); skips on the DB-free placeholder.
 */
process.env.PORT ??= "3243";
process.env.SESSION_SECRET ??= "ledger-invariants-ar-definition-0001";
process.env.CORS_ALLOWED_ORIGINS ??= "http://localhost:5173";

import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PgDialect } from "drizzle-orm/pg-core";
import { pool } from "@workspace/db";
import { g04Harness } from "./helpers/g04Harness";
import { writeIssuedFixture } from "./helpers/issuedInvoiceFixtures";
import { receivableInBooks, RECEIVABLE_IN_BOOKS_TEXT } from "../repositories/receivableInBooks";

const url = process.env.DATABASE_URL;
const REAL_DB = !!url && !url.includes("placeholder");
const describeMaybe = REAL_DB ? describe : describe.skip;
const PW = "LedgerInvariantsArDefinitionPw1!";
const ZATCA_400 = '{"validationResults":{"status":"ERROR","errorMessages":[{"code":"BR-KSA-37","message":"The buyer VAT number is invalid"}]}}';
const DATE = "2026-04-14";

type ArRow = { org: string; customer_id: number; gl: string; subledger: string };

describeMaybe("the sweep's AR-to-GL tie reads the product's receivable definition: debit notes in, a corrected rejection out", () => {
  const h = g04Harness("arinv");
  let orgId = "";
  let companyId = "";
  const customer: Record<"X" | "Y" | "Z", number> = { X: 0, Y: 0, Z: 0 };
  const ids: Record<string, number> = {};

  const create = async (body: Record<string, unknown>): Promise<number> => {
    const created = await h.api("admin", "POST", "/invoices", { date: DATE, ...body });
    expect(created.status, `create ${String(body.invoiceNumber)}: ${JSON.stringify(created.body)}`).toBe(201);
    const approved = await h.api("admin", "POST", `/invoices/${created.body.id}/approve`, {});
    expect(approved.status, `approve ${String(body.invoiceNumber)}: ${JSON.stringify(approved.body)}`).toBe(200);
    return created.body.id as number;
  };
  const line = (unitPrice: number) => [{ description: "Consulting", quantity: 1, unitPrice, vatRate: 15 }];
  const invoice = (n: string, who: "X" | "Y" | "Z", unitPrice: number) => create({ invoiceNumber: n, customerId: customer[who], items: line(unitPrice) });
  const debitNote = (n: string, who: "X" | "Y", original: number, unitPrice: number) =>
    create({ invoiceNumber: n, customerId: customer[who], documentType: "debit_note", originalInvoiceId: original, noteReason: "underbilled", chargeSubstance: "price_change", chargeEventDate: DATE, items: line(unitPrice) });

  /** One run of the sweep; this organization's rows of the AR tie. */
  const arTie = (): ArRow[] => {
    const out = join(mkdtempSync(join(tmpdir(), "arinv-")), "report.json");
    try {
      execFileSync(process.execPath, ["--import", "tsx", "src/scripts/ledgerInvariants.ts", "--json", out], { cwd: join(__dirname, "..", ".."), env: process.env, stdio: "pipe", timeout: 180_000 });
    } catch { /* exit 2 = something somewhere diverges (here: the planted lie); the report is still written */ }
    expect(existsSync(out)).toBe(true);
    const report = JSON.parse(readFileSync(out, "utf8")) as Record<string, ArRow[]>;
    const entry = Object.entries(report).find(([k]) => k.startsWith("ar_gl_vs_subledger_by_customer"));
    expect(entry, "the AR tie is in the report").toBeDefined();
    return entry![1].filter((r) => r.org === orgId);
  };

  beforeAll(async () => {
    await h.cleanup();
    orgId = await h.mkOrg("org");
    companyId = await h.mkCompany(orgId, "AR Definition Co", "317171717171999");
    await h.mkUser("admin", PW, orgId, "admin");
    for (const who of ["X", "Y", "Z"] as const) {
      customer[who] = (await pool.query(
        `INSERT INTO customers (organization_id, name, tax_number, building_number, street, district, city, postal_code) VALUES ($1, $2, '300000000000003','4321','Olaya Street','Al Olaya','Riyadh','12211') RETURNING id`,
        [orgId, `AR Definition Buyer ${who}`])).rows[0].id;
    }
    await h.start();
    expect(await h.login("admin", h.email("admin"), PW), "login admin").toBe(200);

    // Y and X: an invoice of 115.00 and an open debit note of 57.50 against it.
    ids.INV_Y = await invoice("ARD-Y-1", "Y", 100);
    ids.DN_Y = await debitNote("ARD-Y-DN", "Y", ids.INV_Y, 50);
    ids.INV_X = await invoice("ARD-X-1", "X", 100);
    ids.DN_X = await debitNote("ARD-X-DN", "X", ids.INV_X, 50);
    // Z: an invoice of 1150.00 ZATCA rejected, and its correction issued at the same figures.
    ids.REJ_Z = await invoice("ARD-Z-1", "Z", 1000);
    await writeIssuedFixture(`INSERT INTO einvoice_documents (organization_id, company_id, invoice_id, flow, status) VALUES ($1, $2, $3, 'clearance', 'failed')`, [orgId, companyId, ids.REJ_Z]);
    const rejected = await h.api("admin", "POST", `/invoices/${ids.REJ_Z}/rejection`, { zatcaResponse: ZATCA_400, reason: "BR-KSA-37: the buyer VAT number is invalid" });
    expect(rejected.status, JSON.stringify(rejected.body)).toBe(201);
    const draft = await h.api("admin", "POST", `/invoices/${ids.REJ_Z}/correction`, {});
    expect(draft.status, JSON.stringify(draft.body)).toBe(201);
    const edited = await h.api("admin", "PATCH", `/invoices/${draft.body.id}`, { items: line(1000) });
    expect(edited.status, JSON.stringify(edited.body)).toBe(200);
    const issued = await h.api("admin", "POST", `/invoices/${draft.body.id}/approve`, {});
    expect(issued.status, JSON.stringify(issued.body)).toBe(200);
    ids.CORR_Z = draft.body.id as number;

    // PLANTED on X only, past the triggers: the debit note's paid cache says 10.00 was collected; nothing was.
    await writeIssuedFixture(`UPDATE invoices SET paid_amount = 10 WHERE id = $1`, [ids.DN_X]);
  }, 180_000);

  afterAll(async () => { await h.stop(); await h.cleanup(); });

  it("🔴 one run: the open debit note (Y) and the corrected rejection (Z) tie to the GL; the planted lie (X) is reported, its subledger carrying the debit note", () => {
    const rows = arTie().map((r) => ({ customer_id: Number(r.customer_id), gl: r.gl, subledger: r.subledger }));
    expect(rows).toEqual([{ customer_id: customer.X, gl: "172.50", subledger: "162.50" }]);
  }, 200_000);

  it("the plain-text form selects exactly the rows the Drizzle form selects, over the whole table; here: both invoices and both debit notes and the correction, not the rejected original", async () => {
    const { sql: drizzleText, params } = new PgDialect().sqlToQuery(receivableInBooks());
    const text = RECEIVABLE_IN_BOOKS_TEXT("invoices");
    const org = `$${params.length + 1}`;
    const { rows: [r] } = await pool.query(
      `SELECT count(*) FILTER (WHERE (${drizzleText}) IS DISTINCT FROM (${text}))::int AS disagree,
              count(*)::int AS scanned,
              coalesce(array_agg(id ORDER BY id) FILTER (WHERE organization_id = ${org} AND (${drizzleText})), '{}') AS drizzle_ids,
              coalesce(array_agg(id ORDER BY id) FILTER (WHERE organization_id = ${org} AND (${text})), '{}') AS text_ids
         FROM invoices`, [...params, orgId]);
    const mine = [ids.INV_Y, ids.DN_Y, ids.INV_X, ids.DN_X, ids.CORR_Z].sort((a, b) => a - b);
    expect({ disagree: r.disagree, drizzle: r.drizzle_ids, text: r.text_ids }).toEqual({ disagree: 0, drizzle: mine, text: mine });
    expect(r.scanned).toBeGreaterThan(mine.length);
  });
});
