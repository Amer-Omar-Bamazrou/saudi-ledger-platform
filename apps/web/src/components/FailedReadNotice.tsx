/**
 * 🔴 THE FAILED-READ NOTICE — one banner at the top of every page whose data did not load
 * (FAILED-READ-NOTICE-PLAN.md; what each line says: `lib/failedRead.ts`).
 *
 * Derived from the query cache, not set by pages: every MOUNTED read in an error state, so the banner clears itself
 * when the read succeeds or the page unmounts it. `role="alert"`, not a toast: it stays while the page still has the
 * gap. Saves surface their failures the same way, once, at the mutation cache (App.tsx).
 */
import { useCallback, useMemo, useSyncExternalStore } from "react";
import { useQueryClient, type Query } from "@tanstack/react-query";
import { useLanguage } from "@/contexts/LanguageContext";
import { refusalWords } from "@/lib/readerWords";
import { FAILED_READ_TITLES, failedReadLines, type FailedReadQuery } from "@/lib/failedRead";

const asFailedRead = (q: Query): FailedReadQuery => ({
  key: q.queryHash,
  status: q.state.status,
  error: q.state.error,
  hasData: q.state.data !== undefined,
  observed: q.getObserversCount() > 0,
  refusalShownBy: q.meta?.refusalShownBy,
});

/** A string that changes exactly when a line could: the failed reads, their observers, their data, their errors. */
const signatureOf = (queries: Query[]) =>
  queries
    .filter((q) => q.state.status === "error")
    .map((q) => `${q.queryHash}|${q.getObserversCount() > 0}|${q.state.data !== undefined}|${q.state.errorUpdatedAt}|${q.meta?.refusalShownBy ?? ""}`)
    .join(";");

export function FailedReadNotice() {
  const cache = useQueryClient().getQueryCache();
  const { t, lang } = useLanguage();
  const subscribe = useCallback((onChange: () => void) => cache.subscribe(onChange), [cache]);
  const signature = useSyncExternalStore(subscribe, () => signatureOf(cache.getAll()));
  // the signature IS the cache's state (it changes exactly when a line could); `lang` re-reads the words
  const lines = useMemo(() => failedReadLines(cache.getAll().map(asFailedRead), refusalWords), [signature, lang, cache]);
  if (lines.length === 0) return null;
  return (
    <div role="alert" data-testid="failed-read-notice" className="mb-4 space-y-2 rounded-lg border border-attention/40 bg-attention-surface/10 px-4 py-3 text-sm">
      {lines.map((line) => (
        <div key={line.key} data-testid={`failed-read-${line.kind}`}>
          <p className="font-medium text-foreground">{t(...FAILED_READ_TITLES[line.kind])}</p>
          {line.words && <p className="mt-1 text-muted-foreground">{line.words}</p>}
        </div>
      ))}
    </div>
  );
}
