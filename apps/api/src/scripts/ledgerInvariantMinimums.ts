/**
 * 🔴 The ledger invariant sweep's MINIMUM COUNTS (owner, 2026-12-09): "print, and assert minimums for, the counts of
 * journal entries, invoices, bills and payments, so a pass on an empty ledger is impossible."
 *
 * An invariant over no rows holds vacuously: "all invariants hold" on an empty database is a true sentence that proves
 * nothing. The sweep therefore prints what it measured and, given `--min name=N`, refuses to pass on fewer.
 *
 * A floor that is mistyped must not quietly become no floor: an unknown name, a missing or non-integer value, or a
 * floor below 1 is REFUSED before anything is read (a floor of 0 would be the vacuous pass again, spelled differently).
 */
export const COUNT_NAMES = ["journal_entries", "invoices", "bills", "payments", "bill_payments"] as const;
export type CountName = (typeof COUNT_NAMES)[number];
export type Counts = Record<CountName, number>;

export class MinimumsRefused extends Error {}

/** Every `--min name=N` in argv, validated. Throws MinimumsRefused on anything it cannot honour exactly. */
export function parseMinimums(argv: readonly string[]): Partial<Counts> {
  const out: Partial<Counts> = {};
  argv.forEach((a, i) => {
    if (a !== "--min") return;
    const spec = argv[i + 1];
    const m = /^([a-z_]+)=(\d+)$/.exec(spec ?? "");
    if (!m) throw new MinimumsRefused(`--min needs name=N (a whole number), got ${JSON.stringify(spec ?? null)}`);
    const name = m[1] as CountName;
    if (!COUNT_NAMES.includes(name)) throw new MinimumsRefused(`--min ${name}: unknown count; known: ${COUNT_NAMES.join(", ")}`);
    const floor = Number(m[2]);
    if (floor < 1) throw new MinimumsRefused(`--min ${name}=${floor}: a floor below 1 asserts nothing`);
    if (out[name] !== undefined) throw new MinimumsRefused(`--min ${name} given twice`);
    out[name] = floor;
  });
  return out;
}

/** The floors the counts fall short of — empty when every floor is met. */
export function shortfalls(counts: Counts, minimums: Partial<Counts>): Array<{ count: CountName; measured: number; minimum: number }> {
  return COUNT_NAMES.flatMap((name) => {
    const minimum = minimums[name];
    return minimum !== undefined && counts[name] < minimum ? [{ count: name, measured: counts[name], minimum }] : [];
  });
}

/**
 * One SQL count per name, over every organization that EXISTS. "In the books" uses the sweep's own definitions.
 * 🔴 Only rows of a live organization count: a test teardown that deletes an organization with triggers off can leave
 * its rows behind (2026-12-09: an empty scratch ledger still held 34 payments and 36 bill payments of deleted
 * organizations), and a floor met by orphans would be the vacuous pass again.
 */
const LIVE_ORG = (alias: string) => `${alias}.organization_id IN (SELECT id FROM organizations)`;
export const COUNT_SQL = (invoiceIssuedOrOpening: (alias: string) => string): Record<CountName, string> => ({
  journal_entries: `SELECT count(*)::int AS n FROM journal_entries e WHERE e.status IN ('posted','reversed') AND ${LIVE_ORG("e")}`,
  invoices: `SELECT count(*)::int AS n FROM invoices i WHERE ${invoiceIssuedOrOpening("i")} AND ${LIVE_ORG("i")}`,
  bills: `SELECT count(*)::int AS n FROM bills b WHERE b.status NOT IN ('draft','submitted','rejected') AND ${LIVE_ORG("b")}`,
  payments: `SELECT count(*)::int AS n FROM payments p WHERE ${LIVE_ORG("p")}`,
  bill_payments: `SELECT count(*)::int AS n FROM bill_payments bp WHERE ${LIVE_ORG("bp")}`,
});
