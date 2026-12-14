/**
 * 🔴 THE ASSET FORM STATES THE INPUT-VAT RECOVERY — driven through the CLIENT'S OWN SUBMIT PATH (owner, 2026-12-14;
 * Stage 1c P-1, A07-G01). The pattern is e2e/form-optional-blank.spec.ts.
 *
 * VAT IR Art. 50(1)(d) and 50(2): a restricted motor vehicle's input VAT is not deductible. The register form sent no
 * recovery %, and the server assumed 100, so a bill that capitalised a restricted car claimed its VAT in full. A server
 * test builds its request the way the server expects and cannot see what the form actually sends; this spec reads
 * the request the form fires and then follows it into the books:
 *   · the form registers nothing until a recovery is chosen, and at 0 % until the Art. 50 reason is given;
 *   · the request carries vatInitialRecoveryPct 0 and the reason the user typed, and the server stores them;
 *   · a tax-invoice bill that capitalises the car adds its VAT to the cost: Dr cost 115,000 / Cr AP 115,000, and
 *     no input-VAT line.
 */
import { test, expect } from "./fixtures";
import type { APIRequestContext, APIResponse } from "@playwright/test";
import { E2E } from "./global-setup";
import { businessToday } from "@workspace/shared";

test.use({ storageState: E2E.storageState });

async function json<T>(r: Promise<APIResponse>, what: string): Promise<T> {
  const res = await r;
  expect(res.ok(), `${what}: ${res.status()} ${await res.text()}`).toBe(true);
  return (await res.json()) as T;
}
const entryLines = async (request: APIRequestContext, id: number) => {
  const je = await json<{ lines: Array<{ accountName: string; debitAmount: number; creditAmount: number }> }>(request.get(`/api/journal-entries/${id}`), "entry");
  return je.lines.map((l) => [l.accountName, Number(l.debitAmount), Number(l.creditAmount)] as const);
};

test("🔴 a restricted car registered through the form at 0 % sends its recovery and reason, and its bill capitalises the VAT — no input VAT is claimed", async ({ page, request }) => {
  test.setTimeout(120_000);
  const stamp = Date.now();
  const today = businessToday();
  const categoryName = `E2E restricted vehicles ${stamp}`;
  // 🔴 Its OWN cost account. The fixed-asset report compares each category's register with its WHOLE cost account, so a
  // category on the default FIXED_ASSETS account would put this car's cost into what another category's control reads
  // (fixed-asset-report.spec.ts breaks that control on purpose and expects a known difference).
  const costAccountName = `E2E restricted vehicles cost ${stamp}`;
  const costAccount = await json<{ id: number }>(request.post("/api/categories", { data: { name: costAccountName, nameAr: "تكلفة المركبات المقيدة (اختبار)", type: "asset", vatApplicable: false, liquidityClass: "non_current" } }), "cost account");
  await json(request.post("/api/asset-categories", { data: { name: categoryName, defaultUsefulLifeMonths: 60, incomeTaxGroup: 3, vatCapitalAssetClass: "movable", costAccountId: costAccount.id } }), "category");

  const sent: Array<Record<string, unknown>> = [];
  const statuses: number[] = [];
  page.on("request", (r) => { if (r.method() === "POST" && new URL(r.url()).pathname === "/api/assets") sent.push(r.postDataJSON() as Record<string, unknown>); });
  page.on("response", (r) => { if (r.request().method() === "POST" && new URL(r.url()).pathname === "/api/assets") statuses.push(r.status()); });

  await page.goto("/assets", { waitUntil: "networkidle" });
  await page.getByTestId("new-asset").click();
  const dlg = page.getByTestId("asset-dialog");
  await dlg.getByTestId("asset-category").click();
  await page.getByRole("option", { name: categoryName }).click();
  const name = `E2E staff saloon ${stamp}`;
  await dlg.getByTestId("asset-name").fill(name);
  await dlg.getByTestId("asset-acquired").fill(today);
  await dlg.getByTestId("asset-available").fill(today);
  await dlg.getByTestId("asset-cost").fill("115000"); // at 0 % the VAT is part of the cost: 100,000 + 15,000

  // nothing is registered until the recovery is chosen…
  await expect(dlg.getByTestId("asset-submit")).toBeDisabled();
  await dlg.getByTestId("asset-vat-recovery").click();
  await page.getByRole("option", { name: /^0 % — not deductible \(VAT IR Art\. 50\)/ }).click();
  // …and, at 0 %, until the Art. 50 reason is given
  await expect(dlg.getByTestId("asset-vat-reason")).toBeVisible();
  await expect(dlg.getByTestId("asset-submit")).toBeDisabled();
  const reason = "Restricted motor vehicle, VAT IR Art. 50(1)(d)";
  await dlg.getByTestId("asset-vat-reason").fill(reason);
  await dlg.getByTestId("asset-submit").click();
  await expect(dlg).toBeHidden();

  // the request the CLIENT built, not one built the way the server expects
  await expect.poll(() => statuses.length, { message: "the create request must fire" }).toBeGreaterThan(0);
  expect(statuses[0], "the stated recovery is accepted").toBe(201);
  expect(sent[0]!.vatInitialRecoveryPct, "the form sends the recovery the user chose").toBe(0);
  expect(sent[0]!.vatNonDeductibleReason, "and the reason the user typed").toBe(reason);

  const list = await json<{ items: Array<{ id: number; name: string }> }>(request.get("/api/assets?limit=200&status=draft"), "assets");
  const assetId = list.items.find((a) => a.name === name)!.id;
  const stored = await json<{ vatInitialRecoveryPct: number; vatNonDeductibleReason: string | null }>(request.get(`/api/assets/${assetId}`), "asset");
  expect([stored.vatInitialRecoveryPct, stored.vatNonDeductibleReason]).toEqual([0, reason]);

  // the bill the dealer issued: a tax invoice with 15,000 VAT, naming the car
  const vendors = await json<{ items: Array<{ id: number; name: string }> }>(request.get("/api/vendors?limit=200"), "vendors");
  const vendor = vendors.items.find((v) => /E2E Vendor/.test(v.name))!;
  const bill = await json<{ id: number }>(request.post("/api/bills", {
    data: {
      vendorId: vendor.id, billNumber: `P1-CAR-${stamp}`, supplierDocumentKind: "tax_invoice", vendorReference: `P1-SUP-${stamp}`,
      date: today, subtotal: 100000, vatAmount: 15000, total: 115000, items: [], capitalisesAssetId: assetId,
    },
  }), "capitalising bill");
  await json(request.post(`/api/bills/${bill.id}/approve`, { data: {} }), "approve bill");
  await expect.poll(async () => (await json<{ status: string }>(request.get(`/api/assets/${assetId}`), "asset")).status, { timeout: 20_000 }).toBe("in_service");
  const after = await json<{ capitalisationJournalEntryId: number | null }>(request.get(`/api/assets/${assetId}`), "asset");
  const lines = await entryLines(request, after.capitalisationJournalEntryId!);
  expect(lines, "two lines: the cost, VAT included, and the payable").toHaveLength(2);
  expect(lines.filter(([, d]) => d === 115000), "the cost carries the VAT").toHaveLength(1);
  expect(lines.find(([n]) => n === costAccountName), "on the category's own cost account").toEqual([costAccountName, 115000, 0]);
  expect(lines.find(([n]) => n === "Accounts Payable"), "the payable").toEqual(["Accounts Payable", 0, 115000]);
  expect(lines.some(([n]) => /Input VAT/.test(n)), "no input VAT is claimed").toBe(false);
});
