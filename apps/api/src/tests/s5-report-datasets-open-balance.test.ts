/**
 * 🔴 19B report datasets, GAP B (owner, 2026-11-30) — THE PURCHASE "OPEN BALANCE": what is owed to each supplier net of
 * the credit they have given us.
 *
 * `outstanding` stays what it is — what is left to pay on each bill (a credit note owes nothing). Beside it, a SIGNED
 * `openBalance` with a total: a bill or debit note its outstanding; a supplier credit note MINUS its unapplied remainder.
 * One definition (`repositories/billPosition`), never a second.
 *
 * Basis: ERPNext accounts_receivable.py:258–268 and 797–818 net a submitted return into payables; Odoo keeps a refund's
 * residual on the payable account.
 *
 *  - The 1,150 bill and the unapplied 230 note: outstanding 1,150, open balance 920. Apply the note: outstanding 920,
 *    open balance STILL 920 — the one moved, the other did not.
 *  - Per supplier, the open-balance subtotal equals the AP control balance — the tie of scripts/ledgerInvariants.ts
 *    (ap_gl_vs_subledger_by_vendor: GL AP lines by vendor, credit − debit, entries in the books) — across the supplier
 *    flows: a part payment, a debit note, an advance allocated (and its unspent remainder refunded), a note applied in part.
 * DB-backed; skips on the placeholder.
 */
process.env.PORT ??= "3246";
process.env.SESSION_SECRET ??= "s5-report-datasets-open-balance1";
process.env.CORS_ALLOWED_ORIGINS ??= "http://localhost:5173";

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { pool, PERMISSION_MATRIX } from "@workspace/db";
import { primePermissionCache } from "../lib/rbac";
import { g04Harness } from "./helpers/g04Harness";

const url = process.env.DATABASE_URL;
const describeDb = !!url && !url.includes("placeholder") ? describe : describe.skip;
const PW = "s5-report-datasets-open-bal-pw-26";
const h = g04Harness("s5ob");
const WINDOW = "date_from=2026-10-01&date_to=2026-10-31";
const PAID_AT = "2026-10-20";
const r2 = (n: number) => Math.round(n * 100) / 100;
type Row = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

describeDb("19B GAP B — the purchase open balance: bills less unapplied supplier credit, tied per supplier to AP", () => {
  let orgId = "", bankId = 0;
  const vendor: Record<string, number> = {};
  const doc: Record<string, number> = {};

  const ok = (r: { status: number; text: string; body: any }, status = 200) => { expect(r.status, r.text).toBe(status); return r.body; }; // eslint-disable-line @typescript-eslint/no-explicit-any
  const rows = async (extra = "") => ok(await h.api("admin", "GET", `/reports/datasets/purchase_documents/rows?${WINDOW}&limit=500${extra}`));
  async function purchase(key: string, vendorKey: string, unitPrice: number, extra: Record<string, unknown> = {}) {
    const d = ok(await h.api("admin", "POST", "/bills", {
      supplierDocumentKind: "tax_invoice", vendorReference: `S5OB-${key}`, date: "2026-10-05", dueDate: "2026-11-04", vendorId: vendor[vendorKey],
      items: [{ description: `S5OB ${key}`, quantity: 1, unitPrice, vatRate: 15 }], ...extra,
    }), 201);
    ok(await h.api("admin", "POST", `/bills/${d.id}/approve`, {}));
    doc[key] = d.id;
  }
  const byId = (d: { rows: Row[] }, key: string) => d.rows.find((r) => r.documentId === doc[key])!;
  const subtotal = (g: Row, vendorName: string, column: string) =>
    g.groups.find((x: Row) => x.key === vendorName)?.totals.find((t: Row) => t.column === column)?.total as number | undefined;
  /** The AP control balance by supplier — the ledger-invariant tie: AP lines carrying the vendor, credit − debit, in the books. */
  const apByVendor = async (vendorId: number) => Number((await pool.query(
    `SELECT coalesce(sum(l.credit_amount - l.debit_amount), 0)::text AS v
       FROM journal_entry_lines l JOIN journal_entries e ON e.id = l.journal_entry_id JOIN categories c ON c.id = l.account_id
      WHERE e.organization_id = $1 AND c.system_code = 'AP' AND e.status IN ('posted', 'reversed') AND l.vendor_id = $2`, [orgId, vendorId])).rows[0].v);

  beforeAll(async () => {
    await h.cleanup();
    await h.start();
    primePermissionCache(PERMISSION_MATRIX);
    orgId = await h.mkOrg("org");
    await h.mkCompany(orgId, "S5 Open Balance Co", "310999999999993");
    await h.mkUser("admin", PW, orgId, "admin");
    expect(await h.login("admin", h.email("admin"), PW)).toBe(200);
    bankId = ok(await h.api("admin", "POST", "/bank-accounts", { name: "S5ob Main", bankName: "SNB", currency: "SAR" }), 201).id;
    vendor.one = ok(await h.api("admin", "POST", "/vendors", { name: "S5ob Supplier One", taxNumber: "300000000000003" }), 201).id;
    vendor.two = ok(await h.api("admin", "POST", "/vendors", { name: "S5ob Supplier Two", taxNumber: "311111111111113" }), 201).id;
    // supplier one: a bill of 1,150 and a credit note of 230 against it, not yet applied
    await purchase("bill1", "one", 1000);
    await purchase("cn1", "one", 200, { documentType: "credit_note", creditNoteAgainstBillId: doc.bill1 });
  }, 180_000);
  afterAll(async () => { primePermissionCache(PERMISSION_MATRIX); await h.stop(); await h.cleanup(); });

  it("🔴 the 1,150 bill and the unapplied 230 note: outstanding 1,150, open balance 920 — the note counted minus its remainder", async () => {
    const d = await rows();
    expect([byId(d, "bill1").outstanding, byId(d, "bill1").openBalance]).toEqual([1150, 1150]);
    expect([byId(d, "cn1").outstanding, byId(d, "cn1").openBalance]).toEqual([0, -230]);
    expect(r2(d.rows.reduce((s: number, r: Row) => s + r.outstanding, 0))).toBe(1150);
    expect(r2(d.rows.reduce((s: number, r: Row) => s + r.openBalance, 0))).toBe(920);
    const g = await rows("&group=vendorName");
    expect([subtotal(g, "S5ob Supplier One", "outstanding"), subtotal(g, "S5ob Supplier One", "openBalance")]).toEqual([1150, 920]);
    expect(g.grandTotal.totals.find((t: Row) => t.column === "openBalance")?.total).toBe(920);
    expect(await apByVendor(vendor.one)).toBe(920);
  });

  it("🔴 apply the note: outstanding moves to 920, the open balance does NOT move (920)", async () => {
    const before = await rows("&group=vendorName");
    ok(await h.api("admin", "POST", `/supplier-credit-notes/${doc.cn1}/apply`, { allocations: [{ billId: doc.bill1, amount: 230 }] }));
    const after = await rows("&group=vendorName");
    const one = (g: Row, c: string) => subtotal(g, "S5ob Supplier One", c);
    // the one that moved…
    expect([one(before, "outstanding"), one(after, "outstanding")]).toEqual([1150, 920]);
    // …and the one that did not
    expect([one(before, "openBalance"), one(after, "openBalance")]).toEqual([920, 920]);
    const d = await rows();
    expect([byId(d, "bill1").outstanding, byId(d, "bill1").openBalance, byId(d, "cn1").openBalance]).toEqual([920, 920, 0]);
    expect(await apByVendor(vendor.one)).toBe(920); // applying a note posts nothing
  });

  it("🔴 per supplier, the open-balance subtotal equals the AP control balance — across a part payment, a debit note, an advance allocated and refunded, a note applied in part", async () => {
    await purchase("bill2", "two", 2000); // 2,300
    ok(await h.api("admin", "POST", `/bills/${doc.bill2}/pay`, { amount: 500, paidAt: PAID_AT, bankAccountId: bankId }));
    await purchase("dn2", "two", 100, { documentType: "debit_note", creditNoteAgainstBillId: doc.bill2 }); // 115
    const advance = ok(await h.api("admin", "POST", "/supplier-payments", { vendorId: vendor.two, bankAccountId: bankId, amount: 1000, paidAt: PAID_AT, classification: "advance" }), 201);
    ok(await h.api("admin", "POST", `/supplier-payments/${advance.id}/allocate`, { allocations: [{ billId: doc.bill2, amount: 600 }] }));
    ok(await h.api("admin", "POST", `/supplier-payments/${advance.id}/refund`, { amount: 400, refundedAt: PAID_AT, bankAccountId: bankId, reason: "unspent advance returned" }));
    await purchase("cn2", "two", 100, { documentType: "credit_note", creditNoteAgainstBillId: doc.bill2 }); // 115
    ok(await h.api("admin", "POST", `/supplier-credit-notes/${doc.cn2}/apply`, { allocations: [{ billId: doc.bill2, amount: 50 }] }));

    const d = await rows();
    // bill 2: 2,300 − 500 paid − 600 advance − 50 note = 1,150; the debit note 115; the note's remainder 65, minus
    expect([byId(d, "bill2").openBalance, byId(d, "dn2").openBalance, byId(d, "cn2").openBalance]).toEqual([1150, 115, -65]);
    const g = await rows("&group=vendorName");
    for (const [name, key] of [["S5ob Supplier One", "one"], ["S5ob Supplier Two", "two"]] as const) {
      const ap = await apByVendor(vendor[key]!);
      expect([name, subtotal(g, name, "openBalance")]).toEqual([name, ap]);
    }
    expect(await apByVendor(vendor.two)).toBe(1200);
    // and the grand total is the AP control balance over both
    expect(g.grandTotal.totals.find((t: Row) => t.column === "openBalance")?.total).toBe(r2((await apByVendor(vendor.one)) + (await apByVendor(vendor.two))));
  });

  it("🔴 the column is named in both languages and is one of the totals", async () => {
    const list = ok(await h.api("admin", "GET", "/reports/datasets"));
    const ds = list.items.find((i: Row) => i.name === "purchase_documents");
    const col = ds.columns.find((c: Row) => c.key === "openBalance");
    expect([col?.label, col?.labelAr, col?.kind]).toEqual(["Open balance (credit notes negative)", "الرصيد المفتوح (إشعارات الدائن بالسالب)", "money"]);
    expect(ds.totals).toContain("openBalance");
    expect(ds.totals).toContain("outstanding"); // outstanding stays as it is
  });
});
