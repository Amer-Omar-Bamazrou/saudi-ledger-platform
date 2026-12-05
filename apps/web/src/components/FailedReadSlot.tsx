/**
 * 🔴 Where a page's own read FAILED, and the failed-read notice says so (19C item 3, owner 2026-12-04).
 *
 * The notice (`FailedReadNotice`, at the top of the layout) states every failed read once: the kind (refused, not
 * found, could not be loaded) and the server's sentence. A page that ALSO printed its own "X could not be loaded" line
 * said the same thing twice. Each such line that added nothing was removed and replaced by this slot, which renders
 * nothing visible — but it keeps the page's failure BRANCH, so the empty state ("No statements yet", a zero) can never
 * render in its place and contradict the notice. That is the defect the notice exists for: a failed read drawn as no
 * data. Do not "simplify" a branch that returns this slot into the empty state.
 *
 * A line that says MORE than the notice (it names one failed part of a page whose other parts loaded, or offers a next
 * step) stays, and its read opts out of the notice with `meta: { refusalShownBy }` and a browser test
 * (`e2e/refusalOwners.ts`).
 */
export function FailedReadSlot() {
  return <div data-testid="failed-read-slot" aria-hidden="true" />;
}
