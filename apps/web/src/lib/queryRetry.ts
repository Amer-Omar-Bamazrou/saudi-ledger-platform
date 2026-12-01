/**
 * 🔴 19B exit (walk defects 1 and 2) — which failed READS are asked again.
 *
 * React Query retries a failed read three times by default (1 s, 2 s, 4 s). For a refusal that is ~7 s of "Loading…"
 * on a screen the role may not open, ending in the same answer: a 4xx is the server's decision about this request, and
 * asking again does not change it. A network failure or a 5xx may pass, so those keep their three retries. A rate limit
 * (429) never retries: the window that refused it would refuse the retry too, and spend the budget it is waiting on.
 */
import { rateLimitedSecondsOf } from "./rateLimit";

const statusOf = (error: unknown): number | undefined => {
  const s = (error as { status?: unknown } | null)?.status;
  return typeof s === "number" ? s : undefined;
};

export function retryRead(failureCount: number, error: unknown): boolean {
  if (rateLimitedSecondsOf(error) !== null) return false;
  const status = statusOf(error);
  if (status !== undefined && status >= 400 && status < 500) return false;
  return failureCount < 3;
}

/** True when the server refused this read for the caller's role (403) — the page says so instead of drawing it empty. */
export const isRefusedRead = (error: unknown): boolean => statusOf(error) === 403;
