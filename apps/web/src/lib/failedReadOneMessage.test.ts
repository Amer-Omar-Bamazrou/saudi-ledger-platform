/**
 * 🔴 19C item 3 (owner, 2026-12-04) — a failed read is said ONCE, by the failed-read notice.
 *
 * Every page that printed its own read-failure line was listed (frame: the `README.md` of the item's evidence) and each
 * line went one of two ways:
 *  - REMOVED: it said what the notice says ("X could not be loaded" and/or the server's sentence). The failure branch
 *    stays and renders `FailedReadSlot`, so the empty state cannot appear in its place;
 *  - KEPT and opted out (`meta.refusalShownBy`): it says more — a part of a page whose other parts loaded, a next step,
 *    or a dialog. Those are proven in the browser through `e2e/refusalOwners.ts`.
 * This holds the removals at the source, including the ones a browser reaches only after an act (the general ledger
 * after Apply, bank reconciliation after picking an account, Treasury's other tabs, a credit note's details).
 * `e2e/failed-read-one-message.spec.ts` walks the ones a browser reaches by opening a page.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const SRC = join(__dirname, "..");
const SLOT = "<FailedReadSlot />";

/** [file under src/, the removed line's English (null: it printed only the server's sentence), slots expected] */
const REMOVED: [string, string | null, number][] = [
  ["components/migration/AdvancesSection.tsx", "The advances could not be loaded.", 1],
  ["components/migration/AssetsSection.tsx", "The assets could not be loaded.", 1],
  ["components/migration/BalancesSections.tsx", "The opening position could not be loaded.", 3],
  ["components/migration/ChartSection.tsx", "The chart could not be loaded.", 1],
  ["components/migration/OpenItemsSection.tsx", "The open items could not be loaded.", 1],
  ["components/migration/PartiesSection.tsx", "The parties could not be loaded.", 1],
  ["components/payments/CreditNoteDetail.tsx", "Could not load this credit note's applications.", 1],
  ["pages/AssetDetail.tsx", "The asset could not be loaded.", 1],
  ["pages/BankMatching.tsx", "Statement rows could not be loaded.", 1],
  ["pages/CustomerStatement.tsx", "The statement could not be loaded.", 1],
  ["pages/FixedAssetReport.tsx", "The report could not be loaded.", 1],
  ["pages/IncomeTaxPool.tsx", "The pool could not be loaded.", 1],
  ["pages/Migration.tsx", "Migrations could not be loaded.", 1],
  ["pages/MigrationWorkspace.tsx", "This migration could not be loaded.", 1],
  ["pages/Payments.tsx", "Payments could not be loaded.", 1],
  ["pages/VatCapitalAssets.tsx", "The adjustments could not be loaded.", 1],
  ["pages/ZatcaOnboarding.tsx", "Unable to load onboarding status.", 1],
  ["pages/ApAging.tsx", "Could not load accounts payable.", 1],
  ["pages/reports/GeneralLedger.tsx", "The ledger could not be produced:", 1],
  ["pages/Approvals.tsx", null, 1],
  ["pages/BankReconciliation.tsx", "Could not load the lines.", 1],
  ["pages/BankStatements.tsx", "Could not load the statements.", 1],
  ["pages/BankTransfers.tsx", "Could not load transfers.", 1],
  ["pages/CashPosition.tsx", "Could not load the cash position.", 1],
  ["pages/SupplierStatements.tsx", "Could not load supplier positions.", 1],
  ["pages/UnclassifiedEntries.tsx", null, 1],
  ["pages/SecurityTwoStep.tsx", "The status could not be loaded.", 1],
  ["pages/SecuritySettings.tsx", "The settings could not be loaded.", 1],
  ["pages/Treasury.tsx", "The server refused this: ", 7],
  // a not-found screen keeps its sentence for an id no request was made for; a FAILED read is the notice's
  ["pages/InvoiceDetail.tsx", null, 1],
  ["pages/BudgetDetail.tsx", null, 1],
  ["pages/TaxComputationDetail.tsx", null, 1],
];

/** [file, the kept line's English, its opt-out test id] — each must still be there, and opted out. */
const KEPT: [string, string, string][] = [
  ["pages/CustomerDetail.tsx", "Payments could not be loaded.", "customer-payments-error"],
  ["components/SecurityEventsCard.tsx", "The security events could not be loaded.", "security-events-error"],
  ["pages/SecuritySessions.tsx", "Your sessions could not be loaded.", "my-sessions-error"],
  ["pages/SecuritySessions.tsx", "The members' sessions could not be loaded.", "member-sessions-error"],
  ["pages/SupplierStatements.tsx", "Could not load this statement.", "statement-error"],
  ["components/invoices/IssueConfirmDialog.tsx", "The invoice could not be read. Close this and try again.", "issue-confirm-read-error"],
  ["components/payments/WhtFields.tsx", "wht-preview-error", "wht-preview-error"],
];

const read = (rel: string) => readFileSync(join(SRC, rel), "utf8");
const count = (text: string, s: string) => text.split(s).length - 1;

function sources(dir: string, out: string[] = []): string[] {
  for (const n of readdirSync(dir)) {
    const p = join(dir, n);
    if (statSync(p).isDirectory()) { if (n !== "generated" && n !== "node_modules") sources(p, out); }
    else if (/\.(ts|tsx)$/.test(n) && !/\.test\./.test(n)) out.push(p);
  }
  return out;
}
const codeLines = (text: string) => text.split(/\r?\n/).filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l));

describe("19C item 3 — a failed read is said once", () => {
  it("🔴 every removed line is gone from its file, and its failure branch renders the slot", () => {
    for (const [file, line, slots] of REMOVED) {
      const text = read(file);
      if (line) expect([file, line, text.includes(line)]).toEqual([file, line, false]);
      expect([file, "slots", count(text, SLOT)]).toEqual([file, "slots", slots]);
    }
  });

  it("🔴 no web source prints a removed line again — the sweep sees the whole source (a kept line is the known-present case)", () => {
    const files = sources(SRC);
    expect(files.length).toBeGreaterThan(250); // 294 non-test sources on 2026-12-05
    const unique = REMOVED.map(([, l]) => l).filter((l): l is string => l != null && !KEPT.some(([, k]) => k === l));
    const hits: string[] = [];
    let keptSeen = 0;
    for (const f of files) {
      const code = codeLines(readFileSync(f, "utf8")).join("\n");
      for (const l of unique) if (code.includes(l)) hits.push(`${f.slice(SRC.length + 1)}: ${l}`);
      if (code.includes(KEPT[0][1])) keptSeen += 1;
    }
    expect(keptSeen, "the sweep finds a kept line, so it is reading the source").toBeGreaterThan(0);
    expect(hits).toEqual([]);
  });

  it("every kept line is still there, with its test id, and its read opts out of the notice", () => {
    for (const [file, line, testid] of KEPT) {
      const text = read(file);
      expect([file, line, text.includes(line)]).toEqual([file, line, true]);
      expect([file, testid, text.includes(`data-testid="${testid}"`)]).toEqual([file, testid, true]);
      expect([file, testid, text.includes(`refusalShownBy: "${testid}"`)]).toEqual([file, testid, true]);
    }
  });
});
