/**
 * 🔴 19B exit (walk defect 1) — a page whose READ failed says so, in place of what it would have shown.
 *
 * The audit trail drew a refused read as "No entries match these filters": the server's refusal, which names the next
 * step, became an empty list (CLAUDE.md §3 — an empty page hides the result; explain a refusal). A 403 is titled as a
 * refusal for the reader's role; any other failure as data that could not be loaded. Beneath the title, the server's
 * own sentence in the reader's language (`refusalWords`), which for a permission refusal names who can grant it.
 */
import { useLanguage } from "@/contexts/LanguageContext";
import { refusalWords } from "@/lib/readerWords";
import { isRefusedRead } from "@/lib/queryRetry";

type Pair = readonly [en: string, ar: string];

export function ReadRefusal({ error, refused, failed, testId }: { error: unknown; refused: Pair; failed: Pair; testId: string }) {
  const { t } = useLanguage();
  const title = isRefusedRead(error) ? refused : failed;
  return (
    <div role="alert" data-testid={testId} className="rounded-lg border border-attention/40 bg-attention-surface/10 px-4 py-3 text-sm">
      <p className="font-medium text-foreground">{t(title[0], title[1])}</p>
      <p className="mt-1 text-muted-foreground">{refusalWords(error)}</p>
    </div>
  );
}
