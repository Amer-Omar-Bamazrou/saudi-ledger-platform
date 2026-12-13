/**
 * 🔴 AR-2 (owner, 2026-12-07; design decisions D1–D3, 2026-12-08) — a sales credit or debit note takes its VAT
 * CATEGORY, RATE and EXEMPTION REASON from the invoice it corrects, and a credit note cannot take back more, in a
 * category, than the invoice charged in it.
 *
 * Before: a note's lines were whatever the request said. The Credit notes page sent `taxCategoryCode: "S"` and a free
 * rate on every note, so a note against a zero-rated or exempt invoice was filed as standard-rated (box 1 and output
 * VAT reduced for tax never charged; Dr VAT Payable posted), or at 0 % with no category (filed by the return's fallback,
 * and unissuable to ZATCA). Only the note's TOTAL was capped, so a note could take back more output VAT in S than the
 * invoice charged in S while staying under the total.
 *
 * Basis: VAT Implementing Regulations Art. 40(3) (the adjustment is to the output tax of THAT supply) and Art. 54(1)
 * (a credit note corrects the tax CHARGED in the invoice down to the tax due — the Arabic compares tax with tax).
 *
 * The rule (one seam, `creditNotes.ts`): the original's TREATMENTS are its lines' (category, rate, reason). A note line
 * naming a category, rate or reason must equal one of them (422 `note_line_treatment_not_on_original`); a line naming
 * none takes the original's when one fits, and is refused when several do (D1: 422 `note_line_treatment_ambiguous`,
 * naming them — the API can then name the category). A credit note's net and VAT per category are capped at what the
 * invoice charged in that category less earlier issued credit notes (D2: 409 `note_over_credit_category`), at create,
 * at a draft's edit and at approval. An OPENING invoice has no lines: where the migration recorded its historical VAT,
 * the note must match it; where nothing was recorded, the note states its own category under today's rule (D3;
 * AR-2-Q1).
 *
 * 🔴 WRITTEN RED FIRST: on the previous code the refused notes below were accepted and the derived ones carried the
 * request's category (or none).
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { pool } from "@workspace/db";
import { g04Harness, type Res } from "./helpers/g04Harness";
import { invoicesService } from "../services/invoices.service";
import { invoicesRepository } from "../repositories/invoices.repository";
import { reportsService } from "../services/reports.service";
import { assetsRepository } from "../repositories/assets.repository";
import { loadEInvoiceInput } from "../services/einvoice/einvoiceInput.loader";
import { buildInvoiceXml } from "../services/einvoice/ubl/buildInvoiceXml";
import { bankAccountsService } from "../services/bankAccounts.service";
import { migrationService } from "../services/migration.service";
import { migrationStagingService } from "../services/migrationStaging.service";
import { migrationValidationService } from "../services/migrationValidation.service";
import { migrationCommitService } from "../services/migrationCommit.service";

const url = process.env.DATABASE_URL;
const REAL_DB = !!url && !url.includes("placeholder");
const describeMaybe = REAL_DB ? describe : describe.skip;

const PW = "ArntSweepPw1!";
const TODAY = new Date().toISOString().slice(0, 10);
const YEAR = Number(TODAY.slice(0, 4));

type Line = { unitPrice: number; vatRate?: number; taxCategoryCode?: string; taxExemptionReasonCode?: string };

describeMaybe("AR-2 — a sales note takes its VAT treatment from the invoice it corrects", () => {
  const h = g04Harness("arnt");
  const { api, inTenant } = h;
  let org = "", co = "";
  let uid = 0, cust = 0;
  const inv: Record<string, number> = {};
  const opening: Record<"z" | "s" | "none", { id: number; customerId: number; number: string }> = {} as any;
  let n = 0;
  const next = () => ++n;
  const asX = <T,>(fn: () => Promise<T>) => inTenant(org, co, uid, fn);

  type Caught = { status?: number; code?: unknown; field?: unknown; detail?: unknown; error: string; errorAr: string };
  const caught = async (p: Promise<unknown>): Promise<Caught | null> => {
    try { await p; return null; } catch (e) {
      const err = e as any;
      return { status: err.statusCode, code: err.payload?.code, field: err.payload?.field, detail: err.payload?.detail, error: String(err.payload?.error ?? err.message ?? ""), errorAr: String(err.payload?.errorAr ?? "") };
    }
  };
  const expectRefused = (r: Caught | null, status: number, code: string) => {
    expect([r?.status, r?.code], r?.error).toEqual([status, code]);
    expect(r!.errorAr, "the refusal is in Arabic too").toMatch(/[؀-ۿ]/);
    return r!;
  };
  const ok = (r: Res, what: string) => {
    expect(r.status, `${what}: ${r.text.slice(0, 300)}`).toBeLessThan(300);
    return r.body;
  };

  const mkInvoice = (lines: Array<Line & { quantity?: number }>) => asX(async () => {
    const i: any = await invoicesService.create({
      invoiceNumber: `ARNT-I${next()}`, date: TODAY, customerId: cust,
      items: lines.map((l) => ({ description: "Sale", quantity: l.quantity ?? 1, ...l })),
    }, uid);
    await invoicesService.approve(i.id, uid);
    return i.id as number;
  });
  const noteBody = (original: number, lines: Line[], customerId = cust, documentType = "credit_note") => ({
    invoiceNumber: `ARNT-N${next()}`, date: TODAY, documentType, originalInvoiceId: original, noteReason: "Goods returned", customerId,
    ...(documentType === "debit_note" ? { chargeSubstance: "price_change", chargeEventDate: TODAY } : {}),
    items: lines.map((l) => ({ description: "Adjustment", quantity: 1, unitCode: "PCE", ...l })),
  });
  const createNote = (original: number, lines: Line[], customerId = cust, documentType = "credit_note") =>
    asX(() => invoicesService.create(noteBody(original, lines, customerId, documentType), uid)) as Promise<any>;
  const linesOf = async (id: number) =>
    (await pool.query(`SELECT tax_category_code cat, vat_rate::float rate, tax_exemption_reason_code reason, (total - vat_amount)::float net, vat_amount::float vat FROM invoice_items WHERE invoice_id = $1 ORDER BY id`, [id])).rows;
  const noteCount = async (original: number) =>
    (await pool.query(`SELECT count(*)::int n FROM invoices WHERE original_invoice_id = $1`, [original])).rows[0].n as number;
  const glOf = async (id: number) =>
    (await pool.query(`SELECT c.system_code code, l.debit_amount::float dr, l.credit_amount::float cr FROM journal_entries e
                         JOIN journal_entry_lines l ON l.journal_entry_id = e.id JOIN categories c ON c.id = l.account_id
                        WHERE e.source_type = 'invoice' AND e.source_id = $1 ORDER BY l.id`, [id])).rows;
  const returnLinesOf = async (id: number) =>
    (await asX(() => reportsService.vatReturnWithLines(TODAY, TODAY))).lines
      .filter((a: any) => a.documentId === id)
      .map((a: any) => ({ category: a.taxCategory, box: a.taxableBox, taxable: Number(a.taxable), vat: a.vat == null ? null : Number(a.vat) }));
  const fraction = async () => (await asX(() => assetsRepository.suppliesByCalendarYear([YEAR]))).find((r) => r.calendarYear === YEAR) ?? { calendarYear: YEAR, taxableSupplies: 0, exemptSupplies: 0 };

  beforeAll(async () => {
    await h.cleanup();
    org = await h.mkOrg("x");
    co = await h.mkCompany(org, "ARNT x1", "305252525252503");
    uid = await h.mkUser("x", PW, org);
    await h.start();
    expect(await h.login("x", h.email("x"), PW)).toBe(200);
    cust = ok(await api("x", "POST", "/customers", { name: "Customer A" }), "customer").id;

    // OPENING receivables, through the product's own migration path (Batch 1C): one with Z recorded, one with S at
    // 15 % recorded, one with nothing recorded. Dr bank 30,000 + AR 25,000 = Cr AP 7,000 + capital 48,000.
    const bank = (await asX(() => bankAccountsService.create({ name: "ARNT Bank", bankName: "Riyad Bank", currency: "SAR" }))).id;
    const b = await asX(() => migrationService.createBatch({ sourceSystem: "PreviousERP", cutoverDate: "2026-07-01" }, uid));
    await asX(() => migrationService.importChart(b.id, { rows: [
      { sourceCode: "1100", sourceName: "Riyad Bank", sourceType: "asset", openingDebit: 30000, sourceRole: "bank", evidenceNote: "Riyad statement 30 Jun 2026, closing 30,000.00" },
      { sourceCode: "1200", sourceName: "Trade debtors", sourceType: "asset", openingDebit: 25000, sourceRole: "receivable" },
      { sourceCode: "2100", sourceName: "Trade creditors", sourceType: "liability", openingCredit: 7000, sourceRole: "payable" },
      { sourceCode: "3100", sourceName: "Share capital", sourceType: "equity", openingCredit: 48000 },
    ] as any }, uid));
    const chart = await asX(() => migrationService.getChart(b.id));
    const decide = async (code: string, body: any) => {
      const row = chart.rows.find((r: any) => r.sourceCode === code);
      await asX(() => migrationService.decideChartRow(b.id, row!.id, body, uid));
    };
    await decide("1100", { decision: "map_to_bank", targetBankAccountId: bank });
    await decide("1200", { decision: "map_to_system", targetSystemCode: "AR" });
    await decide("2100", { decision: "map_to_system", targetSystemCode: "AP" });
    await decide("3100", { decision: "create" });
    await asX(() => migrationStagingService.importParties(b.id, { rows: [
      { partyType: "customer", sourceId: "C1", name: "Opening Customer One" },
      { partyType: "vendor", sourceId: "V1", name: "Opening Supplier" },
    ] }, uid));
    await asX(() => migrationStagingService.importOpenItems(b.id, { rows: [
      { itemType: "ar", sourceId: "SI-Z", partySourceId: "C1", documentNumber: "OLD-Z", issueDate: "2026-05-10", dueDate: "2026-06-09", originalAmount: 10000, outstandingAmount: 10000, historicalVat: { category: "Z", rate: 0 }, einvoicingStatus: "pre_einvoicing" },
      { itemType: "ar", sourceId: "SI-S", partySourceId: "C1", documentNumber: "OLD-S", issueDate: "2026-06-01", dueDate: "2026-07-01", originalAmount: 8000, outstandingAmount: 8000, historicalVat: { category: "S", rate: 15 }, einvoicingStatus: "pre_einvoicing" },
      { itemType: "ar", sourceId: "SI-N", partySourceId: "C1", documentNumber: "OLD-N", issueDate: "2026-06-10", dueDate: "2026-07-10", originalAmount: 7000, outstandingAmount: 7000, einvoicingStatus: "pre_einvoicing" },
      { itemType: "ap", sourceId: "PI-1", partySourceId: "V1", documentNumber: "OLD-BILL", issueDate: "2026-04-15", dueDate: "2026-05-15", originalAmount: 7000, outstandingAmount: 7000 },
    ] as any }, uid));
    const v = await asX(() => migrationValidationService.validate(b.id, uid));
    expect(v.ok, JSON.stringify(v.checks?.filter((c: { status: string }) => c.status === "fail") ?? v)).toBe(true);
    expect((await asX(() => migrationCommitService.commit(b.id, uid))).status).toBe("committed");
    for (const [k, num] of [["z", "OLD-Z"], ["s", "OLD-S"], ["none", "OLD-N"]] as const) {
      const r = (await pool.query(`SELECT id, customer_id FROM invoices WHERE company_id = $1 AND invoice_number = $2 AND is_opening`, [co, num])).rows[0];
      opening[k] = { id: r.id, customerId: r.customer_id, number: num };
    }
    inv.S = await mkInvoice([{ unitPrice: 1000, vatRate: 15, taxCategoryCode: "S" }]);
    inv.Z = await mkInvoice([{ unitPrice: 1000, vatRate: 0, taxCategoryCode: "Z", taxExemptionReasonCode: "VATEX-SA-32" }]);
    inv.E = await mkInvoice([{ unitPrice: 1000, vatRate: 0, taxCategoryCode: "E", taxExemptionReasonCode: "VATEX-SA-29" }]);
    for (const k of ["SZ", "SZcap", "SZrace", "SZedit"]) {
      inv[k] = await mkInvoice([
        { unitPrice: 100, vatRate: 15, taxCategoryCode: "S" },
        { unitPrice: 1000, vatRate: 0, taxCategoryCode: "Z", taxExemptionReasonCode: "VATEX-SA-32" },
      ]);
    }
    inv.ZE = await mkInvoice([
      { unitPrice: 500, vatRate: 0, taxCategoryCode: "Z", taxExemptionReasonCode: "VATEX-SA-32" },
      { unitPrice: 500, vatRate: 0, taxCategoryCode: "E", taxExemptionReasonCode: "VATEX-SA-29" },
    ]);
    // the fixtures are what the cases need
    expect(await linesOf(inv.SZ)).toEqual([
      { cat: "S", rate: 15, reason: null, net: 100, vat: 15 },
      { cat: "Z", rate: 0, reason: "VATEX-SA-32", net: 1000, vat: 0 },
    ]);

  }, 600_000);

  afterAll(async () => {
    await h.stop();
    await h.cleanup();
  });

  it("🔴 the Credit notes page's request against a ZERO-RATED invoice: refused at 15 % (with or without the old hard-coded S); at 0 % it becomes Z with the invoice's reason", async () => {
    const before = await noteCount(inv.Z);
    expectRefused(await caught(createNote(inv.Z, [{ unitPrice: 100, vatRate: 15 }])), 422, "note_line_treatment_not_on_original");
    expectRefused(await caught(createNote(inv.Z, [{ unitPrice: 100, vatRate: 15, taxCategoryCode: "S" }])), 422, "note_line_treatment_not_on_original");
    expect(await noteCount(inv.Z), "nothing written").toBe(before);
    const note = await createNote(inv.Z, [{ unitPrice: 100, vatRate: 0 }]);
    expect(await linesOf(note.id)).toEqual([{ cat: "Z", rate: 0, reason: "VATEX-SA-32", net: 100, vat: 0 }]);
  });

  it("🔴 HTTP: POST /invoices with the page's request against a zero-rated invoice is refused in words, naming the invoice", async () => {
    const r = await api("x", "POST", "/invoices", noteBody(inv.Z, [{ unitPrice: 100, vatRate: 15 }]));
    expect([r.status, r.body?.code]).toEqual([422, "note_line_treatment_not_on_original"]);
    const number = (await pool.query(`SELECT invoice_number FROM invoices WHERE id = $1`, [inv.Z])).rows[0].invoice_number;
    expect(String(r.body.error)).toContain(number);
    expect(String(r.body.errorAr)).toContain(number);
  });

  it("🔴 a ZERO-RATED note files in box 2, posts no output VAT, and its XML line is Z with the reason", async () => {
    const note = await createNote(inv.Z, [{ unitPrice: 100, vatRate: 0 }]);
    await asX(() => invoicesService.approve(note.id, uid));
    expect(await returnLinesOf(note.id)).toEqual([{ category: "Z", box: 2, taxable: -100, vat: null }]);
    const gl = await glOf(note.id);
    // a credit note's entry always carries its VAT Payable line (0.00 here) — what matters is that nothing moves on it
    expect(gl.filter((l: any) => l.code === "VAT_OUTPUT").reduce((s: number, l: any) => s + l.dr - l.cr, 0), "no output VAT moves").toBe(0);
    expect(gl.filter((l: any) => l.code === "SALES").reduce((s: number, l: any) => s + l.dr - l.cr, 0), "sales reversed by the net (not vacuous)").toBe(100);
    const input = await asX(async () => {
      const [row] = await invoicesRepository.findById(note.id);
      return loadEInvoiceInput(note.id, await invoicesRepository.zatcaPreviousInvoiceHash(row!.companyId, note.id));
    });
    expect(input.lines.map((l: any) => [l.taxCategory, l.taxPercent, l.taxExemptionReasonCode])).toEqual([["Z", "0.00", "VATEX-SA-32"]]);
    expect(buildInvoiceXml(input)).toContain("VATEX-SA-32");
  });

  it("🔴 an EXEMPT note files in box 3 and moves the exempt side of the Art. 51 fraction, not the taxable side", async () => {
    const before = await fraction();
    const note = await createNote(inv.E, [{ unitPrice: 100, vatRate: 0 }]);
    expect(await linesOf(note.id)).toEqual([{ cat: "E", rate: 0, reason: "VATEX-SA-29", net: 100, vat: 0 }]);
    await asX(() => invoicesService.approve(note.id, uid));
    expect(await returnLinesOf(note.id)).toEqual([{ category: "E", box: 3, taxable: -100, vat: null }]);
    const after = await fraction();
    expect(after.exemptSupplies - before.exemptSupplies).toBeCloseTo(-100, 2);
    expect(after.taxableSupplies - before.taxableSupplies).toBeCloseTo(0, 2);
  });

  it("a STANDARD-RATED note (the page's request, now without the hard-coded S) stays S: box 1, output VAT and Dr VAT Payable", async () => {
    const note = await createNote(inv.S, [{ unitPrice: 100, vatRate: 15 }]);
    expect(await linesOf(note.id)).toEqual([{ cat: "S", rate: 15, reason: null, net: 100, vat: 15 }]);
    await asX(() => invoicesService.approve(note.id, uid));
    expect(await returnLinesOf(note.id)).toEqual([{ category: "S", box: 1, taxable: -100, vat: -15 }]);
    expect((await glOf(note.id)).filter((l: any) => l.code === "VAT_OUTPUT")).toEqual([{ code: "VAT_OUTPUT", dr: 15, cr: 0 }]);
  });

  it("🔴 a MIXED invoice whose rates tell its treatments apart: 15 % takes S, 0 % takes Z with its reason", async () => {
    const note = await createNote(inv.SZ, [{ unitPrice: 50, vatRate: 15 }, { unitPrice: 200, vatRate: 0 }]);
    expect(await linesOf(note.id)).toEqual([
      { cat: "S", rate: 15, reason: null, net: 50, vat: 7.5 },
      { cat: "Z", rate: 0, reason: "VATEX-SA-32", net: 200, vat: 0 },
    ]);
  });

  it("🔴 D1 — a MIXED invoice whose treatments the rate cannot tell apart (Z and E at 0 %): refused in words naming both; the API names the category", async () => {
    const r = expectRefused(await caught(createNote(inv.ZE, [{ unitPrice: 100, vatRate: 0 }])), 422, "note_line_treatment_ambiguous");
    expect(r.error).toMatch(/zero-rated/i);
    expect(r.error).toMatch(/exempt/i);
    // Owner M2 (2026-12-10): the API field that names the category is in the structured error, not in either sentence.
    expect(r.detail).toEqual({ field: "taxCategoryCode" });
    expect(r.error).not.toContain("taxCategoryCode");
    expect(r.errorAr).not.toContain("taxCategoryCode");
    expect(r.error).toContain("The Credit & debit notes page cannot name the category yet, so this note cannot be issued from the page for now. Nothing was changed.");
    expect(r.errorAr).toContain("ولا تتيح صفحة الإشعارات بعدُ تحديد الفئة التي يصحّحها البند، لذا لا يمكن إصدار هذا الإشعار من الصفحة حاليًا. لم يتغيّر شيء.");
    const note = await createNote(inv.ZE, [{ unitPrice: 100, taxCategoryCode: "E" }]);
    expect(await linesOf(note.id)).toEqual([{ cat: "E", rate: 0, reason: "VATEX-SA-29", net: 100, vat: 0 }]);
  });

  it("🔴 a category, rate or reason NOT on the invoice is refused, never overridden", async () => {
    expectRefused(await caught(createNote(inv.S, [{ unitPrice: 100, vatRate: 5 }])), 422, "note_line_treatment_not_on_original");
    expectRefused(await caught(createNote(inv.SZ, [{ unitPrice: 100, vatRate: 0, taxCategoryCode: "E" }])), 422, "note_line_treatment_not_on_original");
    expectRefused(await caught(createNote(inv.Z, [{ unitPrice: 100, vatRate: 0, taxCategoryCode: "Z", taxExemptionReasonCode: "VATEX-SA-33" }])), 422, "note_line_treatment_not_on_original");
    expectRefused(await caught(createNote(inv.Z, [{ unitPrice: 100, vatRate: 15 }], cust, "debit_note")), 422, "note_line_treatment_not_on_original");
  });

  it("🔴 D2 — a credit note is capped PER CATEGORY: S 900 against S 100 + Z 1,000 is refused though its total (1,035) is under the invoice's (1,115); Z above 1,000 too", async () => {
    const before = await noteCount(inv.SZcap);
    const over = expectRefused(await caught(createNote(inv.SZcap, [{ unitPrice: 900, vatRate: 15 }])), 409, "note_over_credit_category");
    // Owner M3 (2026-12-10): the approved wording, both languages, around the invoice's number.
    expect(over.error).toContain("This credit note reduces 900.00 before VAT and 135.00 VAT in the standard-rated category, but invoice ");
    expect(over.error).toContain(
      " charged 100.00 before VAT and 15.00 VAT in it, of which 100.00 and 15.00 VAT are left to credit. A credit note cannot reduce more than the invoice charged in the same category. Nothing was changed.");
    expect(over.errorAr).toContain("يخفّض هذا الإشعار الدائن 900.00 قبل الضريبة وضريبةً قدرها 135.00 في فئة «خاضع للنسبة الأساسية»، بينما حمّلت الفاتورة ");
    expect(over.errorAr).toContain(
      " في هذه الفئة 100.00 قبل الضريبة وضريبةً قدرها 15.00، والمتبقي منها للإشعارات الدائنة 100.00 قبل الضريبة وضريبةً قدرها 15.00. ولا يخفّض الإشعار الدائن أكثر مما حمّلته الفاتورة في الفئة نفسها. لم يتغيّر شيء.");
    expectRefused(await caught(createNote(inv.SZcap, [{ unitPrice: 1001, vatRate: 0 }])), 409, "note_over_credit_category");
    expect(await noteCount(inv.SZcap)).toBe(before);
    // within each category: accepted; once S is fully credited, a further S credit is refused while Z remains open
    const s = await createNote(inv.SZcap, [{ unitPrice: 100, vatRate: 15 }]);
    await asX(() => invoicesService.approve(s.id, uid));
    expectRefused(await caught(createNote(inv.SZcap, [{ unitPrice: 1, vatRate: 15 }])), 409, "note_over_credit_category");
    await createNote(inv.SZcap, [{ unitPrice: 500, vatRate: 0 }]);
  });

  it("🔴 D2 at APPROVAL: two drafts each within S, together above it, totals well under the invoice's — the second approval is refused", async () => {
    const a = await createNote(inv.SZrace, [{ unitPrice: 60, vatRate: 15 }]);
    const b = await createNote(inv.SZrace, [{ unitPrice: 60, vatRate: 15 }]);
    await asX(() => invoicesService.approve(a.id, uid));
    expectRefused(await caught(asX(() => invoicesService.approve(b.id, uid))), 409, "note_over_credit_category");
    expect((await pool.query(`SELECT status, icv FROM invoices WHERE id = $1`, [b.id])).rows[0]).toEqual({ status: "draft", icv: null });
  });

  it("🔴 D2 and the treatment at a draft's EDIT: lines edited to a rate not on the invoice, or above a category, are refused and the draft keeps its lines", async () => {
    const d = await createNote(inv.SZedit, [{ unitPrice: 100, vatRate: 0 }]);
    const edit = (items: Line[]) => api("x", "PATCH", `/invoices/${d.id}`, { items: items.map((l) => ({ description: "Adjustment", quantity: 1, unitCode: "PCE", ...l })) });
    const r1 = await edit([{ unitPrice: 100, vatRate: 5 }]);
    expect([r1.status, r1.body?.code]).toEqual([422, "note_line_treatment_not_on_original"]);
    const r2 = await edit([{ unitPrice: 1001, vatRate: 0 }]);
    expect([r2.status, r2.body?.code]).toEqual([409, "note_over_credit_category"]);
    expect(await linesOf(d.id)).toEqual([{ cat: "Z", rate: 0, reason: "VATEX-SA-32", net: 100, vat: 0 }]);
    ok(await edit([{ unitPrice: 300, vatRate: 0 }]), "an edit within the invoice's treatment");
    expect(await linesOf(d.id)).toEqual([{ cat: "Z", rate: 0, reason: "VATEX-SA-32", net: 300, vat: 0 }]);
  });

  it("🔴 APPROVAL: a draft written before the rule (S 15 % against the zero-rated invoice, planted with triggers off) is refused before anything is issued", async () => {
    const c = await pool.connect();
    let legacy = 0;
    try {
      await c.query("BEGIN");
      await c.query("SET LOCAL session_replication_role = replica");
      legacy = (await c.query(
        `INSERT INTO invoices (organization_id, company_id, invoice_number, date, status, document_type, original_invoice_id, note_reason, customer_id, subtotal, vat_amount, total)
         VALUES ($1, $2, $3, $4, 'draft', 'credit_note', $5, 'Goods returned', $6, 100, 15, 115) RETURNING id`,
        [org, co, `ARNT-LEGACY${next()}`, TODAY, inv.Z, cust])).rows[0].id;
      await c.query(`INSERT INTO invoice_items (organization_id, company_id, invoice_id, description, quantity, unit_price, vat_rate, vat_amount, total, tax_category_code)
                     VALUES ($1, $2, $3, 'Returned', 1, 100, 15, 15, 115, 'S')`, [org, co, legacy]);
      await c.query("COMMIT");
    } catch (e) { await c.query("ROLLBACK"); throw e; } finally { c.release(); }
    expectRefused(await caught(asX(() => invoicesService.approve(legacy, uid))), 422, "note_line_treatment_not_on_original");
    expect((await pool.query(`SELECT status, icv FROM invoices WHERE id = $1`, [legacy])).rows[0]).toEqual({ status: "draft", icv: null });
    expect(await glOf(legacy), "nothing posted").toEqual([]);
  });

  it("🔴 D3 — an OPENING invoice whose migration recorded its VAT: the note must match the record (Z: 15 % refused, 0 % is Z; S 15 %: 5 % refused, 15 % is S)", async () => {
    const z = opening.z;
    expectRefused(await caught(createNote(z.id, [{ unitPrice: 100, vatRate: 15 }], z.customerId)), 422, "note_line_treatment_not_on_original");
    const nz = await createNote(z.id, [{ unitPrice: 100, vatRate: 0 }], z.customerId);
    expect((await linesOf(nz.id)).map((l: any) => [l.cat, l.rate])).toEqual([["Z", 0]]);
    const s = opening.s;
    expectRefused(await caught(createNote(s.id, [{ unitPrice: 100, vatRate: 5 }], s.customerId)), 422, "note_line_treatment_not_on_original");
    const ns = await createNote(s.id, [{ unitPrice: 100, vatRate: 15 }], s.customerId);
    expect((await linesOf(ns.id)).map((l: any) => [l.cat, l.rate])).toEqual([["S", 15]]);
  });

  it("D3 — an OPENING invoice with NO recorded VAT: the note states its own category under today's rule (AR-2-Q1)", async () => {
    const o = opening.none;
    const s = await createNote(o.id, [{ unitPrice: 100, vatRate: 15 }], o.customerId);
    expect((await linesOf(s.id)).map((l: any) => [l.cat, l.rate])).toEqual([["S", 15]]);
    const e = await createNote(o.id, [{ unitPrice: 100, vatRate: 0, taxCategoryCode: "E", taxExemptionReasonCode: "VATEX-SA-29" }], o.customerId);
    expect((await linesOf(e.id)).map((l: any) => [l.cat, l.rate, l.reason])).toEqual([["E", 0, "VATEX-SA-29"]]);
  });
});
