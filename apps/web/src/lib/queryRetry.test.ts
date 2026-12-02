/**
 * 🔴 19B exit (walk defects 1 and 2): a READ the server refused was retried three times — ~7 s of "Loading…" before a
 * refused screen said anything (the audit trail, cash movements, VAT lines). A 4xx is the server's answer, not a fault
 * that passes: asking again gets the same answer later. A network failure or a 5xx may pass, and keeps its retries.
 */
import { describe, expect, it } from "vitest";
import { retryRead } from "./queryRetry";

const err = (status: number, body: unknown = {}) => Object.assign(new Error("HTTP"), { status, body, data: body });

describe("retryRead — which failed reads are asked again", () => {
  it("🔴 a refusal (any 4xx) is never retried", () => {
    for (const s of [400, 401, 403, 404, 409, 410, 422, 423]) expect(retryRead(0, err(s)), String(s)).toBe(false);
  });

  it("🔴 a rate limit is never retried (the window that refused it would refuse the retry too)", () => {
    expect(retryRead(0, err(429, { code: "rate_limited", retryAfterSeconds: 30 }))).toBe(false);
  });

  it("a network failure and a 5xx keep three retries", () => {
    for (const s of [0, 500, 502, 503]) {
      expect(retryRead(0, err(s)), String(s)).toBe(true);
      expect(retryRead(2, err(s)), String(s)).toBe(true);
      expect(retryRead(3, err(s)), String(s)).toBe(false);
    }
  });

  it("an error with no status (a thrown exception in the reader) keeps three retries, as before", () => {
    expect(retryRead(0, new Error("boom"))).toBe(true);
    expect(retryRead(3, new Error("boom"))).toBe(false);
  });
});
