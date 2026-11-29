/**
 * 🔴 THE ARABIC SWEEP (scripts/arabic-sweep.mjs) CANNOT REPORT A NEGATIVE IT DID NOT MEASURE (owner, 2026-11-29: "make it
 * fail when given no files, and build a known-present case into it so a run that can't find it fails").
 *
 * Two rounds reported "TOTAL: 0" from a run given no files: the script scanned nothing and printed a clean total
 * (CLAUDE.md §3, "a negative result from an unvalidated probe is not evidence"). Now:
 *  - no files → refused, non-zero, and no TOTAL line at all;
 *  - every run first scans its own KNOWN-PRESENT source — untranslated copy of each kind it claims to find — and a run
 *    that cannot find all of it fails before reading any file;
 *  - the TOTAL line names how many files it read.
 */
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = join(__dirname, "../../../..");
const SCRIPT = join(ROOT, "scripts/arabic-sweep.mjs");
const run = (...files: string[]) => {
  const r = spawnSync(process.execPath, [SCRIPT, ...files], { cwd: ROOT, encoding: "utf8" });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
};

describe("the Arabic sweep — a run that measured nothing says so", () => {
  it("🔴 given no files it refuses: a non-zero exit and no TOTAL line", () => {
    const r = run();
    expect(r.code).not.toBe(0);
    expect(r.out).toMatch(/REFUSED: no files/);
    expect(r.out).not.toMatch(/TOTAL/);
  });

  it("🔴 a run names its known-present case as found, and how many files it read", () => {
    const r = run("apps/web/src/lib/statusLabel.ts", "apps/web/src/components/reports/GroupTotals.tsx");
    expect(r.code, r.out).toBe(0);
    // all of it, as the check counted it
    expect(r.out).toMatch(/known-present case: found (\d+) of \1\b/);
    expect(r.out).not.toMatch(/found 0 of/);
    expect(r.out).toMatch(/TOTAL: \d+ in 2 files/);
  });

  it("🔴 an instrument that cannot see its known-present case fails before reading any file", async () => {
    const mod = (await import(SCRIPT)) as { KNOWN_PRESENT: { source: string; expect: string[] }; selfCheck: (scan: (src: string) => string[]) => void; scan: (src: string) => string[] };
    expect(mod.KNOWN_PRESENT.expect.length).toBeGreaterThan(2);
    // the real scanner sees every expected hit
    const hits = mod.scan(mod.KNOWN_PRESENT.source);
    for (const e of mod.KNOWN_PRESENT.expect) expect([e, hits.some((h) => h.includes(e))]).toEqual([e, true]);
    expect(() => mod.selfCheck(mod.scan)).not.toThrow();
    // a scanner blind to one kind fails the check by name
    expect(() => mod.selfCheck(() => [])).toThrow(/cannot see its known-present case/);
    expect(() => mod.selfCheck((src) => mod.scan(src).filter((h) => !h.startsWith("str:")))).toThrow(/cannot see its known-present case/);
  });
});
