import { describe, expect, it, vi } from "vitest";
import { SessionEventStore } from "../../transport/session-event-store.js";

const event = (label: string) => ({ jsonrpc: "2.0" as const, method: "notifications/message", params: { data: label } });

describe("per-session SSE replay", () => {
  it("resumes strictly after the cursor, preserving stream order and event IDs", async () => {
    const store = new SessionEventStore();
    const cursor = await store.storeEvent("get", event("seen"));
    const first = await store.storeEvent("get", event("one"));
    await store.storeEvent("post", event("private"));
    const second = await store.storeEvent("get", event("two"));
    const send = vi.fn(async () => {});
    expect(await store.replayEventsAfter(cursor, { send })).toBe("get");
    expect(send.mock.calls).toEqual([[first, event("one")], [second, event("two")]]);
    expect(await new SessionEventStore().getStreamIdForEventId(cursor)).toBeUndefined();
  });

  it("bounds the event count across distinct POST streams", async () => {
    const store = new SessionEventStore();
    const first = await store.storeEvent("a", event("first"));
    for (let i = 0; i < 127; i++) await store.storeEvent(String(i), event("small"));
    expect(await store.getStreamIdForEventId(first)).toBe("a");
    const last = await store.storeEvent("b", event("last"));
    expect(await store.getStreamIdForEventId(first)).toBeUndefined();
    expect(await store.getStreamIdForEventId(last)).toBe("b");
  });

  it("bounds UTF-8 bytes and invalidates only the affected stream on an oversized result", async () => {
    const store = new SessionEventStore();
    const large = event("é".repeat(300_000));
    const early = await store.storeEvent("post", large);
    const other = await store.storeEvent("get", large);
    expect(await store.getStreamIdForEventId(early)).toBeUndefined();
    const cursor = await store.storeEvent("post", event("before"));
    const tooBig = await store.storeEvent("post", event("x".repeat(1024 * 1024)));
    expect(await store.getStreamIdForEventId(cursor)).toBeUndefined();
    expect(await store.getStreamIdForEventId(tooBig)).toBeUndefined();
    expect(await store.getStreamIdForEventId(other)).toBe("get");
  });
});
