import { randomUUID } from "node:crypto";
import type { EventStore } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";

const MAX_EVENTS = 128;
const MAX_BYTES = 1024 * 1024;

/**
 * Give each HTTP session its own short replay window. The SDK also stores
 * responses, using a new stream for each POST. Bound the whole session so
 * long-running clients can't retain an unlimited number of tool results.
 */
export class SessionEventStore implements EventStore {
  private readonly events = new Map<string, { streamId: string; data: Buffer }>();
  private bytes = 0;

  async storeEvent(streamId: string, message: JSONRPCMessage): Promise<string> {
    const id = randomUUID();
    const json = JSON.stringify(message);
    if (Buffer.byteLength(json) > MAX_BYTES) {
      // Deliver large results live. Invalidate earlier cursors on this stream
      // so replay never silently skips a result, preserving unrelated streams.
      for (const [key, event] of this.events) {
        if (event.streamId === streamId) this.drop(key, event.data.length);
      }
      return id;
    }
    const data = Buffer.from(json);
    this.events.set(id, { streamId, data });
    this.bytes += data.length;
    for (const [key, event] of this.events) {
      if (this.events.size <= MAX_EVENTS && this.bytes <= MAX_BYTES) break;
      this.drop(key, event.data.length);
    }
    return id;
  }

  private drop(id: string, size: number): void {
    this.events.delete(id);
    this.bytes -= size;
  }

  // The SDK checks this before opening a stream, returning 400 for an unknown,
  // evicted or foreign cursor and 409 for a stream that is still connected.
  async getStreamIdForEventId(id: string): Promise<string | undefined> {
    return this.events.get(id)?.streamId;
  }

  async replayEventsAfter(id: string, { send }: Parameters<EventStore["replayEventsAfter"]>[1]): Promise<string> {
    const streamId = this.events.get(id)?.streamId;
    if (!streamId) throw new Error("Unknown or expired event ID");
    let after = false;
    for (const [key, event] of this.events) {
      if (key === id) after = true;
      else if (after && event.streamId === streamId) await send(key, JSON.parse(event.data.toString()));
    }
    return streamId;
  }
}
