/**
 * 🔴 19B 19.17 — words an Arabic reader of the 19A and 19B screens was shown in English (owner, 2026-11-29: "fix the
 * weekly run key, 'Other browser', and refusals with no Arabic written").
 */
import { userMessage } from "./userMessage";

type T = (en: string, ar: string) => string;

/**
 * The period a schedule's run is for: a week (stored `W<its Sunday>`) in words; a day or a month as it is. The Arabic
 * says the date is the week's FIRST day (owner, 2026-12-03, review table B3: "الأسبوع من" read unfinished).
 */
export function periodKeyText(key: string, t: T): string {
  const week = /^W(\d{4}-\d{2}-\d{2})$/.exec(key);
  return week ? t(`the week from ${week[1]}`, `الأسبوع الذي يبدأ في ${week[1]}`) : key;
}

/**
 * A session's device. The server keeps a coarse "browser · system" (lib/sessionClient.ts), and for one it does not know
 * it writes "Other browser" / "Other system": those words read in the reader's language. A product's own name stays.
 * "System" is the OPERATING system (owner, 2026-12-03, review table B2; B1 approved as written).
 */
export function clientText(client: string | null | undefined, t: T): string | null {
  if (!client) return null;
  return client
    .split(" · ")
    .map((part) => (part === "Other browser" ? t("Other browser", "متصفح آخر") : part === "Other system" ? t("Other system", "نظام تشغيل آخر") : part))
    .join(" · ");
}

/**
 * A refusal shown inline on a report screen: the server's sentence in the reader's language, or — where none was
 * written in it — the platform's own sentence for that status (`userMessage`), never the English beside an Arabic page.
 * The body is `data` on the generated client's error and `body` on apiFetch's (19B exit: the audit trail's refusal lost
 * the server's next step, read as no body at all).
 */
export function refusalWords(error: unknown): string {
  const e = error as { status?: number; data?: unknown; body?: unknown; message?: string } | null;
  if (e && typeof e.status === "number") return userMessage(e.status, e.data ?? e.body);
  return e?.message ?? String(error);
}
