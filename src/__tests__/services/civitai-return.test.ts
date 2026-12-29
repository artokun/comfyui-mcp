import { request } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { CivitaiReturnListener } from "../../services/civitai-return.js";

const PATH = "/comfyui_mcp_panel/civitai/oauth/callback";
let listener: CivitaiReturnListener;
afterEach(() => listener.close());

function hit(port: number, path: string, init: { host?: string; method?: string } = {}) {
  return new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = request(
      { host: "127.0.0.1", port, path, method: init.method ?? "GET", headers: init.host ? { host: init.host } : {} },
      (res) => {
        let body = "";
        res.on("data", (c) => (body += c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
      },
    );
    req.on("error", reject);
    req.end();
  });
}

async function open(cid = "cr-1", ttl?: number) {
  listener ??= new CivitaiReturnListener(ttl);
  const frames: Array<Record<string, unknown>> = [];
  await listener.open(cid, (f) => frames.push(f));
  return { frames, port: frames[0]?.port as number };
}

describe("CivitaiReturnListener", () => {
  it("hands the exact return address back under the request's id, without showing the code", async () => {
    listener = new CivitaiReturnListener();
    const { frames, port } = await open();
    expect(frames).toEqual([{ type: "civitai_return_ready", cid: "cr-1", ok: true, port }]);
    const reply = await hit(port, `${PATH}?code=fixture-code&state=s%2B1`);
    expect(reply.status).toBe(200);
    expect(reply.body).not.toContain("fixture-code");
    expect(frames[1]).toEqual({
      type: "civitai_return_address",
      cid: "cr-1",
      address: `http://127.0.0.1:${port}${PATH}?code=fixture-code&state=s%2B1`,
    });
    // A refusal by the user is a return too.
    await hit(port, `${PATH}?error=access_denied&state=s`);
    expect(frames).toHaveLength(3);
  });

  it("forwards nothing that is not a sign-in return to this port", async () => {
    listener = new CivitaiReturnListener();
    const { frames, port } = await open();
    const good = `${PATH}?code=a&state=b`;
    expect((await hit(port, good, { host: `example.org:${port}` })).status).toBe(400);
    expect((await hit(port, good, { method: "POST" })).status).toBe(400);
    for (const path of ["/", PATH, `${PATH}?code=a`, `${PATH}?state=b`, `/other?code=a&state=b`]) {
      expect((await hit(port, path)).status, path).toBe(400);
    }
    expect(frames).toHaveLength(1);
  });

  it("closes on stop, on replacement, on expiry and after repeated returns", async () => {
    listener = new CivitaiReturnListener();
    const first = await open("a");
    const second = await open("b");
    await expect(hit(first.port, "/")).rejects.toThrow();
    listener.close("a"); // a stale stop must not end the newer sign-in
    expect((await hit(second.port, "/")).status).toBe(400);
    listener.close("b");
    await expect(hit(second.port, "/")).rejects.toThrow();
    const many = await open("c");
    for (let i = 0; i < 5; i++) await hit(many.port, `${PATH}?code=${i}&state=s`);
    await expect(hit(many.port, "/")).rejects.toThrow();
    listener = new CivitaiReturnListener(20);
    const brief = await open("d");
    await new Promise((r) => setTimeout(r, 60));
    await expect(hit(brief.port, "/")).rejects.toThrow();
  });

  it("answers a request that a newer one replaced before its port was open", async () => {
    listener = new CivitaiReturnListener();
    const frames: Array<Record<string, unknown>> = [];
    await Promise.all(["a", "b"].map((cid) => listener.open(cid, (f) => frames.push(f))));
    expect(frames).toContainEqual({ type: "civitai_return_ready", cid: "a", ok: false });
    expect(frames).toContainEqual(expect.objectContaining({ cid: "b", ok: true }));
  });

  it("ignores a request with no id to answer", async () => {
    listener = new CivitaiReturnListener();
    const frames: unknown[] = [];
    await listener.open(5, (f) => frames.push(f));
    expect(frames).toEqual([]);
  });
});
