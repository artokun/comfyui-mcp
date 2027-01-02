import { mkdtempSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { unmarkFileDerived } from "../../env-file.js";
import { answerPodsRequest, describePod, podsCommand } from "../../services/pods-command.js";

const KEY = "rpa_TESTKEY0123456789";
let dir: string;
let file: string;
let saved: Record<string, string | undefined>;
/** The stand-in for RunPod: its pods, and what it answers instead when set. */
let pods: Record<string, any>;
let refuse: ((path: string, method: string) => [number, unknown] | "lost" | null) | null;
let actions: string[];
let n = 0;

const pod = (over: object = {}) => ({
  id: "pod1", name: "my-pod", status: "EXITED", actions: ["start", "terminate"], ports: ["3000/http"],
  env: { TOKEN: "hush" }, gpu: { id: "NVIDIA GeForce RTX 4090", count: 1 }, cost: 0.69, locked: false, runtime: null, ...over,
});
const problem = (status: number, detail: string, code?: string): [number, unknown] => [status, { title: "t", status, detail, code }];

beforeEach(() => {
  saved = { RUNPOD_API_KEY: process.env.RUNPOD_API_KEY, COMFYUI_MCP_ENV_FILE: process.env.COMFYUI_MCP_ENV_FILE };
  delete process.env.RUNPOD_API_KEY;
  dir = mkdtempSync(join(tmpdir(), "pods-"));
  file = join(dir, ".env");
  process.env.COMFYUI_MCP_ENV_FILE = file;
  pods = { pod1: pod() };
  refuse = null;
  actions = [];
  n++;
  global.fetch = vi.fn(async (url: unknown, init: RequestInit = {}) => {
    const u = new URL(String(url));
    if (u.hostname !== "api.runpod.io") return new Response("", { status: 404 });
    if (u.pathname === "/graphql") return new Response(JSON.stringify({ errors: [{ message: "Unauthorized" }] }));
    const path = u.pathname.slice("/v2/pods".length);
    const method = init.method ?? "GET";
    const other = refuse?.(path, method);
    const id = path.split("/")[1];
    if (method === "POST" && (!other || other === "lost")) {
      const { action } = JSON.parse(String(init.body));
      actions.push(`${action} ${id}`);
      Object.assign(pods[id], action === "start" ? { status: "STARTING", actions: ["stop"] } : { status: "EXITED", actions: ["start"], runtime: null });
    }
    if (other === "lost") throw new TypeError("fetch failed");
    const [status, body] = other ?? (id ? (pods[id] ? [200, pods[id]] : problem(404, "pod not found")) : [200, { pods: Object.values(pods) }]);
    return new Response(JSON.stringify(body), { status });
  }) as unknown as typeof fetch;
});
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

const ask = (request: object) => answerPodsRequest(JSON.stringify({ id: 1, ...request }));
const saveKey = () => ask({ do: "save_key", key: `${KEY}${n}` });

describe("the RunPod key", () => {
  it("is checked, saved in the bridge's store, and never sent back", async () => {
    expect(await ask({ do: "key" })).toEqual({ id: 1, ok: true, key: "none" });
    const answer = await saveKey();
    expect(answer).toMatchObject({ ok: true, key: "saved", pods: [{ id: "pod1", price: 0.69 }] });
    expect(readFileSync(file, "utf8")).toContain(KEY);
    expect(JSON.stringify([answer, await ask({ do: "key" })])).not.toContain("rpa_");
  });

  it.each([
    [401, "key_invalid"],
    [403, "key_forbidden"],
  ])("isn't saved when RunPod answers %i, and the one before stays", async (status, error) => {
    await saveKey();
    const before = readFileSync(file, "utf8");
    refuse = () => problem(status, "no");
    expect(await ask({ do: "save_key", key: `rpa_OTHER${n}` })).toEqual({ id: 1, ok: false, error });
    expect(readFileSync(file, "utf8")).toBe(before);
  });

  it("isn't saved when RunPod can't be reached", async () => {
    refuse = () => "lost";
    expect(await saveKey()).toMatchObject({ ok: false, error: "unreachable" });
    expect(existsSync(file)).toBe(false);
  });

  it("can be removed", async () => {
    await saveKey();
    expect(await ask({ do: "remove_key" })).toMatchObject({ ok: true, key: "none" });
    expect(readFileSync(file, "utf8")).not.toContain(KEY);
    expect(await ask({ do: "list" })).toMatchObject({ ok: false, error: "no_key" });
  });

  it("set outside the store can be used but not changed here", async () => {
    unmarkFileDerived("RUNPOD_API_KEY"); // left over from the saves above
    process.env.RUNPOD_API_KEY = `${KEY}-env-${n}`;
    expect(await ask({ do: "key" })).toMatchObject({ key: "environment" });
    expect(await saveKey()).toMatchObject({ error: "key_from_environment" });
    expect(await ask({ do: "remove_key" })).toMatchObject({ error: "key_from_environment" });
    expect(await ask({ do: "list" })).toMatchObject({ ok: true });
  });
});

describe("starting and stopping", () => {
  beforeEach(saveKey);

  it("answers with the pod as it is afterwards", async () => {
    expect(await ask({ do: "start", pod: "pod1" })).toMatchObject({ ok: true, pod: { state: "starting", can_stop: true } });
    expect(await ask({ do: "stop", pod: "pod1" })).toMatchObject({ ok: true, pod: { state: "stopped", can_start: true } });
    expect(actions).toEqual(["start pod1", "stop pod1"]);
  });

  it("finds out what happened when RunPod's answer is lost, and sends nothing twice", async () => {
    refuse = (_p, method) => (method === "POST" ? "lost" : null);
    expect(await ask({ do: "start", pod: "pod1" })).toMatchObject({ ok: true, pod: { state: "starting" } });
    expect(actions).toEqual(["start pod1"]);
  });

  it("doesn't call a stop done when nothing confirms it", async () => {
    pods.pod1 = pod({ status: "RUNNING", actions: ["stop"] });
    refuse = (_p, method) => (method === "POST" ? [500, {}] : null);
    expect(await ask({ do: "stop", pod: "pod1" })).toEqual({ id: 1, ok: false, error: "unconfirmed" });
  });

  it.each([
    [problem(400, "There are not enough free GPUs on the host machine to start this pod."), "no_gpu"],
    [problem(400, "not enough free vcpu on the host machine"), "no_room"],
    [problem(400, "not enough free memory on the host machine"), "no_room"],
    [problem(409, "limit", "GPU_CONCURRENCY_EXCEEDED"), "account_limit"],
    [problem(403, "no"), "key_forbidden"],
    [problem(404, "pod not found"), "no_pod"],
    [problem(422, "hm"), "refused"],
  ])("names the reason of a refused start (%#)", async (response, error) => {
    refuse = (_p, method) => (method === "POST" ? (response as [number, unknown]) : null);
    expect(await ask({ do: "start", pod: "pod1" })).toEqual({ id: 1, ok: false, error });
  });

  it("asks once when no GPU is free, and never again by itself", async () => {
    let starts = 0;
    refuse = (_p, method) => (method === "POST" ? (starts++, problem(400, "There are not enough free GPUs on the host machine to start this pod.")) : null);
    await ask({ do: "start", pod: "pod1" });
    expect(starts).toBe(1);
  });

  it.each([
    [{ persistent: { size: 20, path: "/workspace" } }, true],
    [{ network: [{ id: "v1", path: "/workspace" }] }, true],
    [{ global: [{ id: "g1" }] }, true],
    [{ network: [] }, false],
    [{}, false],
    [null, null],
  ])("says whether a stop leaves the files alone (%#)", async (mounts, keeps_files) => {
    pods.pod1 = pod({ mounts });
    expect(await ask({ do: "get", pod: "pod1" })).toMatchObject({ pod: { keeps_files } });
  });

  it("treats a start of a running pod as done", async () => {
    pods.pod1 = pod({ status: "RUNNING", actions: ["stop"] });
    refuse = (_p, method) => (method === "POST" ? problem(409, "not valid") : null);
    expect(await ask({ do: "start", pod: "pod1" })).toMatchObject({ ok: true, pod: { state: "running" } });
  });

  it("offers no way to create or delete", async () => {
    for (const what of ["create", "terminate", "delete", "restart"]) {
      expect(await ask({ do: what, pod: "pod1" })).toMatchObject({ error: "bad_request" });
    }
    expect(actions).toEqual([]);
  });
});

describe("what a listing says", () => {
  it("never carries the pod's environment", async () => {
    await saveKey();
    expect(JSON.stringify(await ask({ do: "list" }))).not.toContain("hush");
  });
  it("has no address when the pod opens no port for ComfyUI", () => {
    const p = { id: "p", name: null, desiredStatus: "EXITED", costPerHr: 0, machine: null, runtime: null };
    expect(describePod({ ...p, httpPorts: [8888] })).toMatchObject({ url: null, price: null, name: "p" });
    expect(describePod({ ...p, httpPorts: [8188] }).url).toBe("https://p-8188.proxy.runpod.net");
    expect(describePod(p).url).toBe("https://p-3000.proxy.runpod.net"); // unknown until it runs
  });
  it("can't stop a locked pod", () => {
    const p = { id: "p", name: "p", desiredStatus: "RUNNING", status: "RUNNING", costPerHr: 1, machine: null, runtime: null };
    expect(describePod({ ...p, actions: ["stop"], locked: true })).toMatchObject({ can_stop: false, locked: true });
  });
});

describe("the pipe", () => {
  it("greets, answers each line, survives nonsense, and ends when stdin closes", async () => {
    const input = new PassThrough();
    const out: any[] = [];
    const done = podsCommand(input, (line) => out.push(JSON.parse(line)));
    input.write(`{"id":1,"do":"key"}\nnot json ${KEY}\n`);
    input.end();
    await done;
    expect(out[0]).toEqual({ pods: 1 });
    expect(out).toContainEqual({ id: 1, ok: true, key: "none" });
    expect(out).toContainEqual({ id: null, ok: false, error: "bad_request" });
  });
});
