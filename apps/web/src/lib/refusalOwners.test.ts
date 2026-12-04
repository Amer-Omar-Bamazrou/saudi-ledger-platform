/**
 * 🔴 THE OPT-OUT REGISTRY, BOTH DIRECTIONS (FAILED-READ-NOTICE-PLAN.md, test 1; addition c).
 *
 * A read keeps its failure off the global notice only by `meta: { refusalShownBy: "<data-testid>" }`. Every such name in
 * the web source must be in `e2e/refusalOwners.ts` (so a browser test proves the element really shows the refusal), and
 * every registry entry must still be in the source (so the registry cannot describe opt-outs that no longer exist).
 * The scan reads `.ts` as well as `.tsx` (custom hooks live in `.ts`), skips `generated/` and tests, and must find a
 * PLANTED opt-out in a `.ts` file before its answer counts — an empty scan is an unread instrument, not a clean bill.
 */
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { REFUSAL_OWNERS } from "../../e2e/refusalOwners";

/** Every `refusalShownBy: "<name>"` under `dir`, in `.ts` and `.tsx`, outside `generated/` and test files. */
export function scanOptOuts(dir: string): { file: string; testid: string }[] {
  const out: { file: string; testid: string }[] = [];
  const walk = (d: string) => {
    for (const n of readdirSync(d)) {
      const p = join(d, n);
      if (statSync(p).isDirectory()) { if (n !== "generated" && n !== "node_modules") walk(p); continue; }
      if (!/\.(ts|tsx)$/.test(n) || /\.test\./.test(n)) continue;
      // a comment may show the form (`refusalShownBy: "<data-testid>"`); only code opts out
      const code = readFileSync(p, "utf8").split(/\r?\n/).filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join("\n");
      for (const m of code.matchAll(/refusalShownBy\s*:\s*(["'`])([^"'`]+)\1/g)) out.push({ file: p, testid: m[2]! });
    }
  };
  walk(dir);
  return out;
}

describe("the failed-read notice's opt-outs — the source and the registry agree, both ways", () => {
  it("🔴 the planted case: the scan finds an opt-out written in a .ts file (and in a .tsx one), and skips tests and generated code", () => {
    const root = mkdtempSync(join(tmpdir(), "refusal-owners-"));
    mkdirSync(join(root, "hooks"));
    mkdirSync(join(root, "generated"));
    writeFileSync(join(root, "hooks", "useThing.ts"), `useQuery({ queryKey: ["x"], meta: { refusalShownBy: "planted-ts" } });`);
    writeFileSync(join(root, "Page.tsx"), `useQuery({ queryKey: ["y"], meta: { refusalShownBy: 'planted-tsx' } });`);
    writeFileSync(join(root, "generated", "api.ts"), `meta: { refusalShownBy: "in-generated" }`);
    writeFileSync(join(root, "Page.test.tsx"), `meta: { refusalShownBy: "in-a-test" }`);
    writeFileSync(join(root, "doc.ts"), "/**\n * A read opts out by `meta: { refusalShownBy: \"in-a-comment\" }`.\n */\nexport {};\n");
    expect(scanOptOuts(root).map((o) => o.testid).sort()).toEqual(["planted-ts", "planted-tsx"]);
  });

  it("🔴 every opt-out in the web source is in the registry, and every registry entry is in the source", () => {
    const found = scanOptOuts(join(__dirname, ".."));
    // known-present: the audit trail's refusal (#418) is an opt-out — without it the scan is not reading the source
    expect(found.map((o) => o.testid)).toContain("audit-trail-refusal");
    const inSource = new Set(found.map((o) => o.testid));
    const inRegistry = new Set(REFUSAL_OWNERS.map((o) => o.testid));
    expect([...inSource].filter((t) => !inRegistry.has(t)), "opt-outs the registry does not list").toEqual([]);
    expect([...inRegistry].filter((t) => !inSource.has(t)), "registry entries with no opt-out in the source").toEqual([]);
    expect(REFUSAL_OWNERS.length).toBeGreaterThan(0);
  });

  it("each registry entry names a page, an endpoint glob and an element the page renders", () => {
    const sources = scanOptOuts(join(__dirname, "..")).map((o) => o.file);
    const web = [...new Set(sources)].map((f) => readFileSync(f, "utf8")).join("\n");
    for (const o of REFUSAL_OWNERS) {
      expect([o.testid, o.page.startsWith("/"), o.endpoint.includes("/api/")]).toEqual([o.testid, true, true]);
      // the element is in the code: as a literal test id, or as the dataset view's `${slug}-refusal`
      const literal = web.includes(`"${o.testid}"`) || web.includes(`testId="${o.testid}"`);
      const datasetView = /-documents-refusal$|^(cash-movements|vat-lines)-refusal$/.test(o.testid);
      expect([o.testid, literal || datasetView]).toEqual([o.testid, true]);
    }
  });
});
