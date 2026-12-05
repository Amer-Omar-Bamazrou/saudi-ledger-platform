/**
 * 🔴 19C B8 — THREE RULES THE SERVER AND THE WEB BOTH APPLY HAVE ONE DEFINITION, IN `@workspace/shared`.
 *
 * - the party-identifier rule: `partyIdentifierFailures`, and the VAT and CR number formats it explains
 *   (`VAT_NUMBER_RE`, `CR_NUMBER_RE`);
 * - `RECONCILE_TOLERANCE`: how far subtotal + VAT may sit from the total (SAR);
 * - `MATCH_DATE_WINDOW_DAYS`: the ± days between a bank line and the payment it may match.
 *
 * Before this, the tolerance was declared twice (the bill approval and the web's receipt check) and written as a bare
 * `0.02` in three more places (purchase evidence, the bill dialog's entry preview, the scan review's balance warning);
 * the VAT format was written out in five places and the CR format in two. Each copy agreed only because its literal
 * happened to match: the "two definitions with no forcing function" failure (CLAUDE.md §3).
 *
 * WHAT IS CHECKED, mechanically (no database), over every non-test source file in `apps/api/src`, `apps/web/src` and
 * `packages/shared/src`:
 * 1. each rule is DECLARED only in `packages/shared/src`;
 * 2. no file outside it writes the VAT format's regex, a CR-format regex constant, or compares a total against a bare
 *    `0.02`;
 * 3. every file outside it that USES one of the names imports that name from `@workspace/shared`.
 * Each detector is first run on a planted copy, so a pass cannot come from a detector that sees nothing.
 *
 * 🔴 WRITTEN RED FIRST: on main 77108d0d it failed, listing the declarations and copies above.
 */
import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { join, relative, sep } from "node:path";
import {
  CR_NUMBER_RE,
  MATCH_DATE_WINDOW_DAYS,
  RECONCILE_TOLERANCE,
  VAT_NUMBER_RE,
  partyIdentifierFailures,
} from "@workspace/shared";

const REPO = join(__dirname, "..", "..", "..", "..");
const ROOTS = ["apps/api/src", "apps/web/src", "packages/shared/src"];
const SHARED = "packages/shared/src/";
const NAMES = ["partyIdentifierFailures", "RECONCILE_TOLERANCE", "MATCH_DATE_WINDOW_DAYS", "VAT_NUMBER_RE", "CR_NUMBER_RE"] as const;

/** A declaration of one of the rules (a const, or the function). */
const DECLARES = new RegExp(`\\b(?:const|let|var)\\s+(${NAMES.join("|")})\\s*[:=]|\\bfunction\\s+(partyIdentifierFailures)\\b`);
/** The VAT number format written out: 15 digits, starting and ending with 3. */
const VAT_FORMAT_COPY = /3\\d\{13\}3/;
/** A CR-format regex kept under its own name (the CR rule is `CR_NUMBER_RE`, declared once). */
const CR_FORMAT_COPY = /\b(?:const|let|var)\s+\w*CR\w*_RE\s*=/;
/** A totals check against a bare 0.02 (subtotal + VAT ≈ total): a comparison to 0.02 on a line naming a total or VAT. */
const TOLERANCE_COPY = (line: string) => /[<>]=?\s*0\.02\b/.test(line) && /total|vat/i.test(line);

function sources(): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const e of readdirSync(join(REPO, dir), { withFileTypes: true })) {
      const rel = `${dir}/${e.name}`;
      if (e.isDirectory()) {
        if (e.name === "node_modules" || e.name === "generated" || e.name === "tests" || e.name === "__tests__") continue;
        walk(rel);
      } else if (/\.(ts|tsx)$/.test(e.name) && !/\.(test|spec)\.(ts|tsx)$/.test(e.name) && !e.name.endsWith(".d.ts")) {
        out.push(rel);
      }
    }
  };
  for (const r of ROOTS) walk(r);
  return out;
}

/** The names a file imports from `@workspace/shared` (named imports; `type` modifiers and aliases handled). */
function sharedImports(text: string): Set<string> {
  const names = new Set<string>();
  for (const m of text.matchAll(/import\s+(?:type\s+)?\{([^}]*)\}\s*from\s*["']@workspace\/shared["']/g)) {
    for (const part of m[1]!.split(",")) {
      const n = part.trim().replace(/^type\s+/, "").split(/\s+as\s+/)[0]!.trim();
      if (n) names.add(n);
    }
  }
  return names;
}

/** What one file does wrong against the rule; empty when it complies. */
function violations(path: string, text: string): string[] {
  const out: string[] = [];
  const inShared = path.startsWith(SHARED);
  const lines = text.split(/\r?\n/);
  lines.forEach((line, i) => {
    const at = `${path}:${i + 1}`;
    const d = DECLARES.exec(line);
    if (d && !inShared) out.push(`${at} declares ${d[1] ?? d[2]}`);
    if (inShared) return;
    if (VAT_FORMAT_COPY.test(line)) out.push(`${at} writes the VAT number format out`);
    if (CR_FORMAT_COPY.test(line)) out.push(`${at} keeps its own CR-format regex`);
    if (TOLERANCE_COPY(line)) out.push(`${at} compares a total against a bare 0.02`);
  });
  if (!inShared) {
    const imported = sharedImports(text);
    const code = text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
    for (const n of NAMES) {
      if (new RegExp(`\\b${n}\\b`).test(code) && !imported.has(n) && !DECLARES.test(code)) {
        out.push(`${path} uses ${n} without importing it from @workspace/shared`);
      }
    }
  }
  return out;
}

describe("19C B8 — the detectors see a copy (planted positives)", () => {
  it("each detector reports its planted copy, and a compliant file reports nothing", () => {
    const planted = [
      "const RECONCILE_TOLERANCE = 0.02;",
      "export const MATCH_DATE_WINDOW_DAYS = 3;",
      "export function partyIdentifierFailures(p: unknown) { return []; }",
      "const ZATCA_VAT_RE = /^3\\d{13}3$/;",
      "const CR_RE = /^\\d{10}$/;",
      "const ok = Math.abs(subtotal + vatAmount - total) <= 0.02;",
      "if (x.vat > MATCH_DATE_WINDOW_DAYS) {}",
    ].join("\n");
    const found = violations("apps/web/src/planted.ts", planted);
    expect(found).toEqual([
      "apps/web/src/planted.ts:1 declares RECONCILE_TOLERANCE",
      "apps/web/src/planted.ts:2 declares MATCH_DATE_WINDOW_DAYS",
      "apps/web/src/planted.ts:3 declares partyIdentifierFailures",
      "apps/web/src/planted.ts:4 writes the VAT number format out",
      "apps/web/src/planted.ts:5 keeps its own CR-format regex",
      "apps/web/src/planted.ts:6 compares a total against a bare 0.02",
    ]);
    // A user of a name that does not import it (and does not declare it) is reported.
    expect(violations("apps/api/src/planted.ts", "if (gap > MATCH_DATE_WINDOW_DAYS) {}")).toEqual([
      "apps/api/src/planted.ts uses MATCH_DATE_WINDOW_DAYS without importing it from @workspace/shared",
    ]);
    // The compliant shape: imported from shared, compared against the name.
    const compliant = 'import { RECONCILE_TOLERANCE, type PartyIdentifierFailure } from "@workspace/shared";\nconst ok = Math.abs(subtotal + vatAmount - total) <= RECONCILE_TOLERANCE;';
    expect(violations("apps/web/src/planted.ts", compliant)).toEqual([]);
    // The shared package itself may declare them.
    expect(violations(`${SHARED}planted.ts`, "export const RECONCILE_TOLERANCE = 0.02;")).toEqual([]);
  });

  it("the walk covers all three roots and finds the files this rule is about", () => {
    const files = sources();
    for (const r of ROOTS) expect(files.some((f) => f.startsWith(`${r}/`)), r).toBe(true);
    for (const f of [
      "apps/api/src/services/bills.approvable.ts",
      "apps/api/src/lib/saudiIdentifiers.ts",
      "apps/api/src/services/accounting/matchingPolicy.ts",
      "apps/web/src/lib/receiptValidator.ts",
      "apps/web/src/pages/Bills.tsx",
      "apps/web/src/pages/ScanReview.tsx",
    ]) {
      expect(files, f).toContain(f);
    }
  });
});

describe("19C B8 — one definition each, in @workspace/shared", () => {
  it("🔴 no file outside packages/shared declares, copies or bypasses the three rules", () => {
    const found = sources().flatMap((f) => violations(f.split(sep).join("/"), readFileSync(join(REPO, f), "utf8")));
    expect(found).toEqual([]);
  });

  it("the values did not move in the move", () => {
    expect(RECONCILE_TOLERANCE).toBe(0.02);
    expect(MATCH_DATE_WINDOW_DAYS).toBe(3);
    expect(VAT_NUMBER_RE.source).toBe("^3\\d{13}3$");
    expect(CR_NUMBER_RE.source).toBe("^\\d{10}$");
    // The rule's behaviour: a Saudi party's bad numbers fail with their reasons; a foreign party's are not judged.
    expect(partyIdentifierFailures({ taxNumber: "300000000000003", crNumber: "1010101010", country: "SA" })).toEqual([]);
    expect(partyIdentifierFailures({ taxNumber: "30000000000000", crNumber: "10101", country: null }).map((f) => [f.identifier, f.reason]))
      .toEqual([["vat_number", "wrong_length"], ["cr_number", "wrong_length"]]);
    expect(partyIdentifierFailures({ taxNumber: "abc", crNumber: "x", country: "AE" })).toEqual([]);
  });

  it("the shared package exports them (the web and the server read the same module)", () => {
    const index = readFileSync(join(REPO, SHARED, "index.ts"), "utf8");
    for (const n of NAMES) expect(index, n).toMatch(new RegExp(`\\b${n}\\b`));
    expect(relative(REPO, join(REPO, SHARED)).split(sep).join("/")).toBe("packages/shared/src");
  });
});
