// comfyui-mcp-panel#2217 — the bridge carries a failed fetch_image reply's typed
// `fetch_image_code` onto the rejection, so the image relay can map a size
// refusal without reading the panel's prose.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createServer } from "node:net";
import WebSocket from "ws";

import { UiBridge } from "../../services/ui-bridge.js";
import { panelFetchImageCodeOf } from "../../services/panel-fetch-image-code.js";
import { waitFor } from "../helpers/wait-for.js";

const TAB = "wf:route1:workflows/a.json";

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = address && typeof address === "object" ? address.port : 0;
      server.close((error) => (error ? reject(error) : resolve(port)));
    });
  });
}

describe("fetch_image typed failure code on the bridge rejection (panel#2217)", () => {
  let bridge: UiBridge;
  let socket: WebSocket;
  let reply: Record<string, unknown>;

  beforeEach(async () => {
    let port = 0;
    for (let attempt = 0; attempt < 6; attempt++) {
      port = await freePort();
      bridge = new UiBridge(port);
      bridge.start();
      if (await bridge.whenReady()) break;
      await bridge.stop();
      if (attempt === 5) throw new Error("could not bind a free bridge port");
    }
    socket = new WebSocket(`ws://127.0.0.1:${port}`);
    await new Promise<void>((resolve, reject) => {
      socket.once("open", resolve);
      socket.once("error", reject);
    });
    socket.send(JSON.stringify({ type: "hello", tab_id: TAB, title: TAB }));
    await waitFor(() => expect(bridge.tabs().map((tab) => tab.tab_id)).toContain(TAB));
    socket.on("message", (raw) => {
      const message = JSON.parse(raw.toString()) as Record<string, unknown>;
      if (typeof message.rid !== "string" || typeof message.cmd !== "string") return;
      socket.send(JSON.stringify({ rid: message.rid, ...reply }));
    });
  });

  afterEach(async () => {
    try {
      socket?.close();
    } catch {
      // already closed
    }
    await bridge?.stop();
  });

  const send = (cmd: string) =>
    bridge
      .send({ cmd, filename: "huge.png", subfolder: "", type: "output" } as never, { tabId: TAB, timeoutMs: 3000 })
      .then(() => null, (err: unknown) => err);

  it("attaches too_large with its size", async () => {
    reply = {
      ok: false,
      error: "fetch_image response exceeds the 33554432-byte limit",
      fetch_image_code: "too_large",
      fetch_image_bytes: 40_000_000,
      fetch_image_max_bytes: 33_554_432,
    };
    const error = await send("fetch_image");
    expect(error).toBeInstanceOf(Error);
    expect(panelFetchImageCodeOf(error)).toEqual({ code: "too_large", bytes: 40_000_000, maxBytes: 33_554_432 });
  });

  it("attaches nothing for an older panel that sends prose only", async () => {
    reply = { ok: false, error: "fetch_image response exceeds the 33554432-byte limit" };
    expect(panelFetchImageCodeOf(await send("fetch_image"))).toBeNull();
  });

  it("ignores the field on any other command", async () => {
    reply = { ok: false, error: "nope", fetch_image_code: "too_large" };
    expect(panelFetchImageCodeOf(await send("graph_outline"))).toBeNull();
  });
});
