/**
 * 🔴 19B exit (walk defect 16): the English pages showed a document's status as its stored code ("draft", "paid") while
 * the Arabic pages read words. Each status reads as words in both languages; an unknown one is shown as stored.
 */
import { describe, expect, it } from "vitest";
import { statusLabel } from "./statusLabel";

describe("statusLabel — a document status in the reader's language", () => {
  it("🔴 English: words, never the stored code", () => {
    for (const [code, words] of [["draft", "Draft"], ["submitted", "Awaiting approval"], ["sent", "Sent"], ["received", "Received"], ["approved", "Approved"], ["paid", "Paid"], ["overdue", "Overdue"], ["rejected", "Rejected"], ["converted", "Converted"], ["expired", "Expired"], ["pending", "Awaiting approval"], ["planned", "Planned"]] as const) {
      expect([code, statusLabel(code, "en")]).toEqual([code, words]);
    }
  });
  it("Arabic unchanged; an unknown status is shown as stored in both", () => {
    expect(statusLabel("draft", "ar")).toBe("مسودة");
    expect(statusLabel("paid", "ar")).toBe("مدفوعة");
    expect(statusLabel("nobody_named_me", "en")).toBe("nobody_named_me");
    expect(statusLabel("nobody_named_me", "ar")).toBe("nobody_named_me");
  });
});
