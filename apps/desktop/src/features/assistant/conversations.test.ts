import { describe, expect, it } from "vitest";
import type { Thread } from "@/ipc/types";
import { clearsLine, conversationSub, retentionLine, sectionConversations } from "./conversations";

const now = new Date(2026, 10, 12, 15, 0);
const thread = (id: string, updated: Date, patch: Partial<Thread> = {}): Thread => ({
  id,
  title: id,
  created_at: updated.toISOString(),
  updated_at: updated.toISOString(),
  message_count: 4,
  last_reply: "",
  kept: false,
  ...patch,
});

describe("sectionConversations", () => {
  const threads = [
    thread("a", now),
    thread("b", now, { kept: true }),
    thread("c", now, { last_reply: "Sam owns staging" }),
  ];

  it("puts running conversations first and kept ones in their own section", () => {
    const s = sectionConversations(threads, new Set(["c"]));
    expect(s.working.map((t) => t.id)).toEqual(["c"]);
    expect(s.recent.map((t) => t.id)).toEqual(["a"]);
    expect(s.kept.map((t) => t.id)).toEqual(["b"]);
  });

  it("searches titles and last replies", () => {
    const s = sectionConversations(threads, new Set(), "staging");
    expect([...s.working, ...s.recent, ...s.kept].map((t) => t.id)).toEqual(["c"]);
  });
});

describe("clearsLine", () => {
  it("counts the days left and warns on the last one", () => {
    expect(clearsLine(thread("x", new Date(2026, 10, 9, 10, 0)), 7, now)).toEqual({
      text: "clears in 4 days",
      soon: false,
    });
    expect(clearsLine(thread("x", new Date(2026, 10, 6, 10, 0)), 7, now)?.text).toBe(
      "clears tomorrow",
    );
    expect(clearsLine(thread("x", new Date(2026, 10, 5, 18, 0)), 7, now)).toEqual({
      text: "clears today",
      soon: true,
    });
  });

  it("says nothing when conversations stay", () => {
    expect(clearsLine(thread("x", now), 0, now)).toBeNull();
    expect(clearsLine(thread("x", now, { kept: true }), 7, now)).toBeNull();
  });
});

describe("conversationSub", () => {
  it("joins the message count and when it clears", () => {
    expect(conversationSub(thread("x", now), 7, now).text).toBe("4 messages · clears in 7 days");
    expect(conversationSub(thread("x", now, { message_count: 1 }), 0, now).text).toBe("1 message");
    expect(conversationSub(thread("x", now, { kept: true }), 7, now).text).toBe(
      "4 messages · stays until you remove it",
    );
  });
});

describe("retentionLine", () => {
  it("names the setting in days", () => {
    expect(retentionLine(7)).toBe("Conversations clear after 7 days. Kept answers stay.");
    expect(retentionLine(1)).toBe("Conversations clear after 1 day. Kept answers stay.");
    expect(retentionLine(0)).toBe("Conversations stay until you delete them.");
  });
});
