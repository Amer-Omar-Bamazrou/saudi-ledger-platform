/**
 * 🔴 The ledger invariant sweep's minimum counts (owner, 2026-12-09: "so a pass on an empty ledger is impossible").
 * CI runs the sweep after the browser suite with `--min` floors; these are the floors' own rules. No database.
 *
 * Presence, absence and movement: a count below its floor is reported with both figures; a count at or above it is
 * not; and a floor that cannot be honoured exactly (unknown name, no value, a fraction, zero, given twice) is REFUSED
 * rather than quietly becoming no floor.
 */
import { describe, expect, it } from "vitest";
import { COUNT_NAMES, COUNT_SQL, MinimumsRefused, parseMinimums, shortfalls, type Counts } from "../scripts/ledgerInvariantMinimums";

const counts = (over: Partial<Counts> = {}): Counts => ({ journal_entries: 40, invoices: 12, bills: 6, payments: 3, bill_payments: 2, ...over });

describe("ledger invariant minimum counts", () => {
  it("parses every --min floor, and none when none is given", () => {
    expect(parseMinimums(["--json", "out.json", "--min", "journal_entries=10", "--min", "payments=1"])).toEqual({ journal_entries: 10, payments: 1 });
    expect(parseMinimums(["--json", "out.json"])).toEqual({});
  });

  it("🔴 a floor that cannot be honoured is refused, never dropped", () => {
    for (const bad of [["--min"], ["--min", "bils=3"], ["--min", "bills"], ["--min", "bills=2.5"], ["--min", "bills=-1"], ["--min", "bills=0"], ["--min", "bills=1", "--min", "bills=2"]]) {
      expect(() => parseMinimums(bad), JSON.stringify(bad)).toThrow(MinimumsRefused);
    }
  });

  it("presence: a count below its floor is reported with what was measured and the floor", () => {
    expect(shortfalls(counts({ bills: 0 }), { bills: 1, invoices: 1 })).toEqual([{ count: "bills", measured: 0, minimum: 1 }]);
    // the empty ledger, which is what the floors exist to refuse
    const empty = Object.fromEntries(COUNT_NAMES.map((c) => [c, 0])) as Counts;
    expect(shortfalls(empty, { journal_entries: 1, invoices: 1, bills: 1, payments: 1 }).map((s) => s.count)).toEqual(["journal_entries", "invoices", "bills", "payments"]);
  });

  it("absence and movement: at or above every floor nothing is reported; one row fewer and it is", () => {
    expect(shortfalls(counts(), { journal_entries: 40, invoices: 12, bills: 6, payments: 3 })).toEqual([]);
    expect(shortfalls(counts({ payments: 2 }), { journal_entries: 40, invoices: 12, bills: 6, payments: 3 })).toEqual([{ count: "payments", measured: 2, minimum: 3 }]);
    expect(shortfalls(counts({ bills: 0 }), {}), "no floor given: nothing to fall short of").toEqual([]);
  });

  it("every count has its SQL, and the invoice count uses the definition it is given", () => {
    const sql = COUNT_SQL((a) => `${a}.MARK`);
    expect(Object.keys(sql).sort()).toEqual([...COUNT_NAMES].sort());
    expect(sql.invoices).toContain("i.MARK");
    expect(sql.journal_entries).toContain("'posted','reversed'");
  });

  it("🔴 only rows of an organization that exists are counted — orphans left by a teardown cannot meet a floor", () => {
    const sql = COUNT_SQL((a) => `${a}.MARK`);
    for (const name of COUNT_NAMES) expect(sql[name], name).toContain(".organization_id IN (SELECT id FROM organizations)");
  });
});
