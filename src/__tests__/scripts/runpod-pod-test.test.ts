// The pod test spends money and holds a delete permission on an account with
// other people's pods. These tests are mostly about that: every way out must
// delete the pod it made, and nothing else, and a create that can't be
// accounted for must never turn into a second paid pod.
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  CleanupError, checkPng, cleanupOldRuns, deleteOwnPods, expectedFromDockerfile, pickGpus, runPodTest,
} from "../../../scripts/runpod-pod-test.mjs";
import { createApi, spentUsd } from "../../../scripts/lib/runpod-release.mjs";

const FIXTURE = { fixtureUrl: "https://test.invalid/fixture?private=signed", fixtureSha256: "c".repeat(64) };
const KEY = "rpa_TESTKEY_never_print_me";
const DIGEST = `sha256:${"a".repeat(64)}`;
const FRIEND = { id: "friend1", name: "friend pod", status: "EXITED" };
const PANEL = "/extensions/comfyui-mcp-panel/js/comfyui-mcp-panel.js";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "podtest-"));
  process.env.RUNPOD_RELEASE_DIR = dir;
});
afterEach(() => {
  delete process.env.RUNPOD_RELEASE_DIR;
  rmSync(dir, { recursive: true, force: true });
});

const gpu = (id: string, secure: number, extra = {}) => ({
  id, manufacturer: "NVIDIA", memory: 24, availability: "HIGH", secure: true, community: false,
  price: { secure, community: 0.5 }, cudaVersions: [{ version: "13.2", available: true }], ...extra,
});

function png(size = 60_000) {
  const b = Buffer.alloc(size, 7);
  b.writeUInt32BE(0x89504e47, 0);
  b.writeUInt32BE(768, 16);
  b.writeUInt32BE(768, 20);
  return b;
}

type Pod = { id: string; name: string; status: string; cost?: number; runtime?: unknown; gpu?: { id: string } };
type Hook = (n: number, body: any) => Response | "drop" | "land-then-drop" | undefined;

/** A mock account. `hooks` replace single answers; everything else behaves. */
function world(hooks: { fixtureFails?: boolean; create?: Hook; del?: Hook; list?: Hook; pod?: Hook; proxy?: (path: string, url: string) => Response | undefined; exec?: (command: string[]) => string | undefined; stuckLogs?: boolean; logLine?: string; template?: any } = {}) {
  let time = 1_000_000;
  const pods: Pod[] = [{ ...FRIEND }];
  const calls: { method: string; path: string; body: any; url: string; headers: Record<string, string> }[] = [];
  const counts: Record<string, number> = {};
  const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status });
  const hook = (name: "create" | "del" | "list" | "pod", body?: any) => hooks[name]?.((counts[name] = (counts[name] ?? 0) + 1), body);

  const fetchImpl = (async (url: string, init: any) => {
    const u = new URL(url);
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ method: init.method, path: u.pathname, body, url, headers: init.headers });
    const drop = () => { throw new TypeError("fetch failed"); };
    if (u.pathname.endsWith("/logs") && hooks.stuckLogs) return new Response(new ReadableStream({}));
    if (u.pathname.endsWith("/logs")) return new Response(`data: ${hooks.logLine ?? "hello"}\n\n`);
    if (u.pathname.startsWith("/v2/templates/")) return hooks.template ? json(hooks.template) : json({ id: "bnqtkvcer3", disk: 20, env: { JUPYTER_PASSWORD: "template-secret" }, ports: ["3000/http", "8000/http"] });
    if (u.pathname === "/v2/catalog/gpus") return json({ gpus: [gpu("Pricey", 0.9), gpu("Cheap", 0.5)] });
    if (u.pathname === "/v2/pods" && init.method === "POST") {
      const h = hook("create", body);
      if (h === "drop") drop();
      if (h instanceof Response) return h;
      const pod = { id: `new${pods.length}`, name: body.name, status: "RUNNING", cost: 0.5, runtime: {}, gpu: body.gpu, ...(body.templateId ? hooks.template?.gives : {}), env: { ...body.env, X: "template-secret" } };
      const same = pods.find((p) => p.name === body.name); // Idempotency-Key replay
      if (!same) pods.push(pod);
      if (h === "land-then-drop") drop();
      return json(same ?? pod, 201);
    }
    if (u.pathname === "/v2/pods") {
      const h = hook("list");
      if (h === "drop") drop();
      return h instanceof Response ? h : json({ pods, pagination: { hasNextPage: false } });
    }
    const id = u.pathname.split("/")[3];
    const at = pods.findIndex((p) => p.id === id);
    if (init.method === "DELETE") {
      const h = hook("del");
      if (h === "drop") drop();
      if (h instanceof Response) return h;
      if (at >= 0) pods.splice(at, 1);
      return new Response(null, { status: 204 });
    }
    if (u.pathname.endsWith("/exec")) {
      const script = body.command[2] ?? "";
      if (script.includes("nohup setsid") && body.command[4]?.startsWith("url = ")) {
        return json({ stdout: "", exitCode: 0 });
      }
      if (script.startsWith("test ! -e /tmp/cmcp-fixture-failed")) {
        return json({ stdout: "ready", exitCode: hooks.fixtureFails ? 1 : 0, stderr: FIXTURE.fixtureUrl });
      }
      const out = hooks.exec?.(body.command);
      return json({ stdout: out ?? "", stderr: "", exitCode: out === undefined ? 1 : 0, timedOut: false });
    }
    if (u.pathname.endsWith("/action")) {
      pods[at].status = body.action === "start" ? "RUNNING" : "EXITED";
      if (body.action === "start") hooks.exec?.(["(a start is use too)"]);
      return json(pods[at]);
    }
    const h = hook("pod");
    if (h instanceof Response) return h;
    return at < 0 ? json({ title: "Not Found", status: 404, detail: "pod not found" }, 404) : json(pods[at]);
  }) as typeof fetch;

  const proxyCalls: { url: string; init: any }[] = [];
  const proxyFetch = (async (url: string, init: any) => {
    proxyCalls.push({ url, init });
    const path = new URL(url).pathname;
    const h = hooks.proxy?.(path, url);
    if (h) return h;
    if (url.includes("-8000.")) return new Response("app");
    if (path === "/system_stats") {
      return json({ system: { comfyui_version: "0.49.3", pytorch_version: "2.14.1+cu130" }, devices: [{ type: "cuda", name: "GPU" }] });
    }
    if (path === "/extensions") return json([PANEL, "/extensions/core/x.js"]);
    if (path === PANEL) return new Response("export {}", { headers: { "content-type": "text/javascript" } });
    if (path.startsWith("/object_info")) {
      return json({ CheckpointLoaderSimple: { input: { required: { ckpt_name: [["cmcp-private-test.safetensors"]] } } } });
    }
    if (path === "/v2/manager/queue/history") {
      const task = new URL(url).searchParams.get("ui_id");
      return json({ history: { ui_id: task, result: "success", status: { status_str: "success" } } });
    }
    if (path === "/v2/customnode/installed") return json({ "comfyui-impact-pack": {} });
    if (path === "/prompt") return json({ prompt_id: "p1" });
    if (path === "/history/p1") {
      return json({ p1: { status: { status_str: "success", completed: true }, outputs: { 7: { images: [{ filename: "a.png", type: "output" }] } } } });
    }
    return new Response(png());
  }) as typeof fetch;

  const lines: string[] = [];
  const stop = new AbortController();
  const deps = {
    api: createApi({ key: KEY, base: "https://api.runpod.io", fetchImpl }),
    proxyFetch, digestOf: async () => DIGEST, verify: () => {}, log: (l: string) => lines.push(l),
    now: () => time, pause: async (ms: number) => { time += ms; }, signal: stop.signal,
  };
  const options: any = { ...FIXTURE, tag: "1.15", expectComfyui: "0.49.3", expectTorch: "2.14.1+cu130", cudaVersions: ["13.0", "13.2"] };
  const deleted = () => calls.filter((c) => c.method === "DELETE").map((c) => c.path.split("/")[3]);
  const creates = () => calls.filter((c) => c.method === "POST" && c.path === "/v2/pods");
  const receipts = () => readdirSync(dir).filter((f) => f === "pod-test-1.15.json");
  return { pods, calls, lines, stop, deps, options, deleted, creates, receipts, proxyCalls, elapsed: () => time - 1_000_000 };
}

/** A 1.16 pod: its idle limit is 10, and its tools ask for a password. */
const own = (first: (url: string) => Response | undefined = () => undefined) => (path: string, url: string) => {
  const hit = first(url);
  if (hit) return hit;
  if (path === "/comfyui-mcp/idle-stop") return new Response(JSON.stringify({ state: "idle", idle_stop_minutes: 10 }));
  if (/-(8888|8083)\./.test(url)) return new Response("no", { status: 403 });
  if (url.includes("-8081.")) return Object.defineProperty(new Response("login"), "url", { value: `${url}login` });
  return undefined;
};

const starting = () => new Response("<html>starting</html>");

describe("weight-free RunPod images", () => {
  it("keeps model seeds and model URLs out of the Dockerfile, boot and release commands", () => {
    for (const file of ["docker/runpod/Dockerfile", "docker/runpod/post_start.sh", "scripts/runpod-release.mjs", "scripts/lib/runpod-idle-proof.mjs"]) {
      expect(readFileSync(file, "utf8"), file).not.toMatch(/BAKE_SPOTCHECK_MODEL|SEED_MODELS|seed-models|spotcheck-src|https?:\/\/[^\s]+\.(?:safetensors|ckpt|gguf|pth)/i);
    }
  });

  it("rejects invalid test sources and hashes before creating a paid pod", async () => {
    const w = world();
    for (const bad of [{ fixtureUrl: undefined }, { fixtureUrl: "http://test.invalid/fixture" }, { fixtureUrl: 'https://test.invalid/"' }, { fixtureSha256: "invalid" }]) {
      await expect(runPodTest({ ...w.options, ...bad }, w.deps)).rejects.toThrow(/RUNPOD_TEST_CHECKPOINT/);
    }
    expect(w.creates()).toHaveLength(0);
    await runPodTest({ ...w.options, plan: true, fixtureUrl: undefined, fixtureSha256: undefined }, w.deps);
  });

  it("passes private fixtures only to test exec, checks integrity before use and keeps credentials out of receipts", async () => {
    const w = world();
    await runPodTest(w.options, w.deps);
    const transfer = w.calls.find((c) => c.path.endsWith("/exec") && c.body.command.includes(`url = "${FIXTURE.fixtureUrl}"`));
    expect(transfer?.body.command).toContain(FIXTURE.fixtureSha256);
    expect(transfer?.body.command[5]).toMatch(/sha256sum[\s\S]*mv -n[\s\S]*touch \/tmp\/cmcp-fixture-ready/);
    expect(w.proxyCalls.find((c) => c.url.endsWith("/prompt"))?.init.body).toContain("cmcp-private-test.safetensors");
    expect(JSON.stringify([w.creates(), w.proxyCalls, w.lines])).not.toContain(FIXTURE.fixtureUrl);
    for (const f of readdirSync(dir)) expect(readFileSync(join(dir, f)).includes(FIXTURE.fixtureUrl)).toBe(false);
  });

  it("refuses generation and cleans up on a failed private fixture check", async () => {
    const w = world({ fixtureFails: true });
    await expect(runPodTest(w.options, w.deps)).rejects.toThrow(/SHA-256 verification failed/);
    expect(w.proxyCalls.some((c) => c.url.endsWith("/prompt"))).toBe(false);
    expect(w.lines.join("")).not.toContain(FIXTURE.fixtureUrl);
    expect(w.deleted()).toEqual(["new1"]);
    expect(w.receipts()).toHaveLength(0);
  });
});

describe("a passing run", () => {
  it("creates one pod, checks it, deletes it and records the digest", async () => {
    const w = world();
    const receipt = await runPodTest(w.options, w.deps);
    expect(receipt).toMatchObject({ passed: true, tag: "1.15", digest: DIGEST, gpu: "Cheap", cudaVersions: ["13.0", "13.2"], disk: 50, nodePack: "comfyui-impact-pack" });
    expect(w.creates()).toHaveLength(1);
    expect(w.creates()[0].body).toMatchObject({
      image: "artokun/comfyui-mcp-runpod:1.15", disk: 50,
      gpu: { id: "Cheap", count: 1, allowedCudaVersions: ["13.0", "13.2"] }, mounts: { persistent: { size: 20, path: "/workspace" } },
    });
    // RunPod merges a template's env into the pod's, so naming it would bring the old password back.
    expect(w.creates()[0].body).not.toHaveProperty("templateId");
    expect(w.creates()[0].body.env).toEqual({});
    expect(Date.parse(w.creates()[0].body.stopAt)).toBe(1_000_000 + 50 * 60_000);
    expect(w.pods).toEqual([FRIEND]);
    expect(w.deleted()).toEqual(["new1"]);
    expect(w.receipts()).toHaveLength(1);
  });

  it("--hold keeps the passed pod up for a while, within the run's limits, and then deletes it", async () => {
    const w = world({ exec: () => "ok" });
    const plain = world();
    await runPodTest(plain.options, plain.deps);
    await runPodTest({ ...w.options, hold: 10 }, w.deps);
    expect(w.elapsed() - plain.elapsed()).toBeGreaterThanOrEqual(10 * 60_000);
    expect(w.lines.join("\n")).toMatch(/HOLD: at most 10 more minutes at \$0\.\d\d\/h; idle stop at 120 minutes: set/);
    expect(w.pods).toEqual([FRIEND]);

    // Longer than the run may last; also without a working idle-stop command.
    const long = world();
    const receipt = await runPodTest({ ...long.options, hold: 600 }, long.deps);
    expect(receipt.passed).toBe(true);
    expect(long.elapsed()).toBeLessThan(45 * 60_000);
    expect(long.lines.join("\n")).toContain("NOT set");
    expect(long.pods).toEqual([FRIEND]);
  });

  it("--hold ends early on request, never follows a failure, and is for the full test", async () => {
    const w = world();
    const log = w.deps.log;
    (w.deps as any).log = (line: string) => {
      log(line);
      const file = /touch (.+)$/.exec(line)?.[1];
      if (file) writeFileSync(file, "");
    };
    await runPodTest({ ...w.options, hold: 30 }, w.deps);
    expect(w.elapsed()).toBeLessThan(20 * 60_000);
    expect(w.pods).toEqual([FRIEND]);

    const bad = world({ proxy: (_p, url) => (url.includes("-8000.") ? new Response("", { status: 502 }) : undefined) });
    await expect(runPodTest({ ...bad.options, hold: 30 }, bad.deps)).rejects.toThrow(/port 8000/);
    expect(bad.lines.join("\n")).not.toContain("HOLD");
    await expect(runPodTest({ ...w.options, kind: "small-disk", diskGb: 30, hold: 5 }, w.deps)).rejects.toThrow(/--hold is for/);
  });

  it("waits for a port that the template offers, and fails when nothing works there", async () => {
    let asked = 0;
    const late = world({ proxy: (_p, url) => (url.includes("-8000.") && ++asked < 4 ? new Response("", { status: 502 }) : undefined) });
    await runPodTest(late.options, late.deps);
    expect(late.lines.join("\n")).toMatch(/template port 8000 answers \(HTTP 200\)/);
    const dead = world({ proxy: (_p, url) => (url.includes("-8000.") ? new Response("", { status: 502 }) : undefined) });
    await expect(runPodTest(dead.options, dead.deps)).rejects.toThrow(/offers port 8000, but nothing works there: HTTP 502/);
    expect(dead.pods).toEqual([FRIEND]);
  });

  it.each([
    ["Jupyter", "8888"], ["VS Code", "8081"], ["File Browser", "8083"],
  ])("1.16 fails when %s is open, or not answering", async (service, port) => {
    for (const bad of [new Response("{}"), new Response("bad gateway", { status: 502 })]) {
      const w = world({ proxy: own((url) => (url.includes(`-${port}.`) ? bad.clone() : undefined)) });
      await expect(runPodTest({ ...w.options, tag: "1.16" }, w.deps)).rejects.toThrow(`${service} did not ask`);
      expect(w.pods).toEqual([FRIEND]);
      expect(readdirSync(dir)).not.toContain("pod-test-1.16.json");
    }
  });

  it("keeps the key out of URLs, output and files, and never sends it to the pod", async () => {
    const w = world();
    await runPodTest(w.options, w.deps);
    expect(w.calls.every((c) => !c.url.includes(KEY) && c.headers.authorization === `Bearer ${KEY}`)).toBe(true);
    expect(w.lines.join("\n")).not.toContain(KEY);
    for (const f of readdirSync(dir)) expect(readFileSync(join(dir, f)).includes(KEY)).toBe(false);
    expect(JSON.stringify(w.proxyCalls.map((c) => [c.url, c.init.headers]))).not.toContain(KEY);
  });

  it("--plan creates nothing", async () => {
    const w = world();
    await runPodTest({ ...w.options, plan: true }, w.deps);
    expect(w.calls.every((c) => c.method === "GET")).toBe(true);
    expect(readdirSync(dir)).toEqual([]);
    expect(w.lines.join("\n")).not.toContain("template-secret");
  });
});

it("deletes the pod even when its log stream never ends", async () => {
  const w = world({ stuckLogs: true });
  await runPodTest(w.options, { ...w.deps, logMs: 50 });
  expect(w.pods).toEqual([FRIEND]);
});

it("deletes the pod even when a step hangs for good", async () => {
  const w = world({ proxy: (path) => (path === "/extensions" ? (new Promise(() => {}) as never) : undefined) });
  await expect(runPodTest(w.options, { ...w.deps, hungMs: 100 })).rejects.toThrow(/a step hung/);
  expect(w.pods).toEqual([FRIEND]);
  expect(w.receipts()).toEqual([]);
});

describe("the idle test", () => {
  /** A pod that stops `after` ms after its last use. `obeysQueue` false: also during a render. */
  const PW = ["a1a1a1a1a1a1", "b2b2b2b2b2b2", "c3c3c3c3c3c3"];
  function idleWorld({
    after = 120_000, obeysQueue = true, renderMs = Infinity, status = { state: "idle", idle_stop_minutes: 2 } as object,
    gpu = 0, busy = ["terminals: x", "network: y"], leak = "", marker = "", passwords = () => PW, page = { ok: true, out: "" }, vscode = { opened: 2, dropped: 0 }, tab = { ok: true, out: "" },
    logLine = undefined as string | undefined,
  } = {}) {
    let limit = "2";
    // The real watcher takes over a new limit only some seconds later.
    let before = "2";
    let changed = -Infinity;
    const seenLimit = () => Number(w.deps.now() - changed < 8_000 ? before : limit);
    let w: ReturnType<typeof world>;
    let used = 0;
    let renderFrom = -1;
    const json = (b: unknown) => new Response(JSON.stringify(b));
    const rendering = () => renderFrom >= 0 && w.deps.now() - renderFrom < renderMs;
    w = world({
      logLine,
      proxy: (path) => {
        if (path === "/comfyui-mcp/idle-stop") return json(status);
        // Like the image: reading the state is not use.
        if (path === "/comfyui-mcp/pod.json") return json({ idle_stop: { ...status, minutes: seenLimit(), idle_seconds: w.deps.now() } });
        used = w.deps.now();
        if (path === "/prompt") renderFrom = used;
        if (path === "/interrupt") { renderFrom = -1; return json({}); }
        if (path === "/queue") return json({ queue_running: rendering() ? [[0, "p1"]] : [] });
        return undefined;
      },
      exec: (command) => {
        used = w.deps.now();
        const line = command.join(" ");
        if (line.includes("pod-passwords")) return passwords().map((p) => `x  password: ${p}`).join("\r\n");
        if (line.startsWith("nvidia-smi")) return `${gpu}\n`;
        if (line.startsWith("idle-stop set")) { before = limit; limit = command[2]; changed = w.deps.now(); return "ok"; }
        if (line === "idle-stop status") return JSON.stringify(limit === "0" ? { state: "off" } : { state: "active", busy_with: busy });
        if (line.startsWith("cat ")) return marker || w.pods.find((p) => p.name.startsWith("comfyui-mcp-image-test-"))!.id;
        if (line.includes("grep -rlF")) return leak;
        return "";
      },
      pod: () => {
        const pod = w.pods.find((p) => p.name.startsWith("comfyui-mcp-image-test-"));
        if (pod && renderFrom >= 0 && rendering() && obeysQueue) used = w.deps.now();
        if (pod && limit === "0") used = w.deps.now();
        if (pod && used && w.deps.now() - used >= after) pod.status = "EXITED";
        return undefined;
      },
    });
    w.options.tag = "1.16";
    w.options.kind = "idle";
    (w.deps as any).browser = {
      page: async (_url: string, what: string) => { 
        used = w.deps.now();
        // Like the image's page test, which gives up when the pod has no limit.
        if (what === "tab" && seenLimit() !== 2) return { ok: false, out: "the pod is not armed" };
        return what === "tab" ? tab : page;
      },
      vscode: async (_url: string, password: string) => { expect(password).toBe(PW[1]); return vscode; },
    };
    return w;
  }

  it("passes when the render survives and the idle pod then stops; the pod is deleted", async () => {
    const w = idleWorld();
    const r = await runPodTest(w.options, w.deps);
    expect(r).toMatchObject({ passed: true, kind: "idle", tag: "1.16", idleMinutes: 2 });
    expect(r.stoppedAfterSeconds).toBeGreaterThanOrEqual(110);
    expect(w.creates()[0].body.env).toEqual({ IDLE_STOP_MINUTES: "2" });
    expect(w.pods).toEqual([FRIEND]);
    expect(readdirSync(dir)).toContain("pod-test-1.16-idle.json");
    expect(readdirSync(dir).filter((f) => f.endsWith("-restart.log"))).toHaveLength(1);
    const saved = readFileSync(join(dir, readdirSync(dir).find((f) => f.endsWith("-answers.json"))!), "utf8");
    expect(JSON.parse(saved).map((a: any) => [a.what, a.status, a.body.status])).toEqual(expect.arrayContaining([["GET pod", 200, "EXITED"], ["start", 200, "RUNNING"]]));
    // Without a warning or stopping line there is no log of the stop.
    expect(readdirSync(dir).filter((f) => f.endsWith("-stop.log"))).toEqual([]);
    // A counter that moves is not a new answer; a new limit is.
    expect(JSON.parse(saved).filter((a: any) => a.what === "pod.json").map((a: any) => a.body.idle_stop.minutes)).toEqual([2, 0, 2]);
    for (const secret of [KEY, ...PW, "template-secret", "env"]) expect(saved).not.toContain(secret);
  });

  it.each([
    ["stops during the render", { obeysQueue: false }, /DURING A RENDER/],
    ["did not get the setting", { status: { state: "idle", idle_stop_minutes: 60 } }, /2 minutes were set/],
    ["has no key to stop itself", { status: { state: "cannot_stop", idle_stop_minutes: 2 } }, /cannot_stop/],
    ["never stops", { after: Infinity }, /did not stop itself/],
    ["stops too early", { after: 30_000 }, /before its idle limit/],
    ["finished the render too soon to prove anything", { renderMs: 200_000, after: Infinity }, /inconclusive/],
    ["has a GPU that never reads as idle", { gpu: 7 }, /idle GPU reads up to 7%/],
    ["does not hear an open page", { page: { ok: false, out: "FAIL canvas" } }, /open page did not keep.*FAIL canvas/],
    ["does not warn in an open, untouched page", { tab: { ok: false, out: "FAIL tab" } }, /open, untouched page.*FAIL tab/],
    ["does not notice typing", { busy: ["network: y"] }, /inconclusive.*typing in a terminal/],
    ["does not notice a download", { busy: ["terminals: x"] }, /inconclusive.*a long download/],
    ["drops VS Code's connection", { vscode: { opened: 2, dropped: 1 } }, /lost 1/],
    ["writes a password to a log", { leak: "/var/log/x.log\n" }, /a password is in \/var\/log\/x.log/],
    ["loses /workspace", { marker: "gone" }, /did not survive/],
    ["has one password for everything", { passwords: () => [PW[0], PW[0], PW[0]] }, /1 different/],
  ])("fails when the pod %s, and still deletes it", async (_n, how, message) => {
    const w = idleWorld(how);
    await expect(runPodTest(w.options, w.deps)).rejects.toThrow(message);
    expect(w.pods).toEqual([FRIEND]);
    expect(readdirSync(dir)).not.toContain("pod-test-1.16-idle.json");
    for (const p of PW) expect(w.lines.join("\n")).not.toContain(p);
  });

  it("--visit lends the pod twice, and the real stop still counts from the end of the visit", async () => {
    const w = idleWorld();
    const r = await runPodTest({ ...w.options, short: true, visit: 5 }, w.deps);
    expect(r.stoppedAfterSeconds).toBeGreaterThanOrEqual(110);
    const text = w.lines.join("\n");
    for (const n of [1, 2]) {
      const [open, closed] = [`visit ${n} open`, `visit ${n} closed`].map((m) => Number(new RegExp(`\\[(\\d+)s\\] ${m}`).exec(text)![1]));
      expect(closed - open).toBeGreaterThanOrEqual(300);
      expect(closed - open).toBeLessThan(310);
    }
    expect(text.indexOf("visit 1 closed")).toBeLessThan(text.indexOf("the idle pod stopped itself"));
    expect(readFileSync(join(dir, "visit.txt"), "utf8")).toBe("2 closed\n");
    expect(w.pods).toEqual([FRIEND]);
    await expect(runPodTest({ ...w.options, kind: "full", visit: 5 }, w.deps)).rejects.toThrow(/--visit is for/);
  });

  it("--page-only proves just the open page, and leaves no receipt", async () => {
    const w = idleWorld();
    const r = await runPodTest({ ...w.options, pageOnly: true }, w.deps);
    expect(r).toMatchObject({ passed: true, pageOnly: true });
    expect(w.lines.join("\n")).toContain("with an open page that nobody touched");
    expect(w.lines.join("\n")).not.toContain("render queued");
    expect(readdirSync(dir)).not.toContain("pod-test-1.16-idle.json");
    expect(w.pods).toEqual([FRIEND]);
    const bad = idleWorld({ tab: { ok: false, out: "FAIL tab" } });
    await expect(runPodTest({ ...bad.options, pageOnly: true }, bad.deps)).rejects.toThrow(/FAIL tab/);
    expect(bad.pods).toEqual([FRIEND]);
  });

  it("saves the log with the pod's last lines before it stops", async () => {
    const w = idleWorld({ logLine: "[comfyui-mcp/pod] stopping: x" });
    await runPodTest(w.options, w.deps);
    const file = readdirSync(dir).find((f) => f.endsWith("-stop.log"))!;
    expect(readFileSync(join(dir, file), "utf8")).toContain("stopping: x");
  });

  it("notices passwords that change after the restart", async () => {
    let n = 0;
    const w = idleWorld({ passwords: () => (n++ ? ["d4d4", "e5e5", "f6f6"] : PW) });
    await expect(runPodTest(w.options, w.deps)).rejects.toThrow(/passwords changed/);
    expect(w.pods).toEqual([FRIEND]);
  });

  it("--keep leaves the stopped pod until cleanup, but only after a pass", async () => {
    const w = idleWorld();
    await runPodTest({ ...w.options, keep: true }, w.deps);
    expect(w.pods).toHaveLength(2);
    expect(w.pods[1].status).toBe("EXITED");
    expect(w.lines.join("\n")).toMatch(/KEPT: its 20 GB volume costs \$0\.0055\/h/);
    await cleanupOldRuns({ api: w.deps.api, log: () => {}, now: w.deps.now, sleep: w.deps.pause });
    expect(w.pods).toEqual([FRIEND]);

    const bad = idleWorld({ gpu: 50 });
    await expect(runPodTest({ ...bad.options, keep: true }, bad.deps)).rejects.toThrow(/idle GPU/);
    expect(bad.pods).toEqual([FRIEND]);
    await expect(runPodTest({ ...w.options, kind: "full", keep: true }, w.deps)).rejects.toThrow(/--keep is for/);
  });

  it("--short skips the page, terminal, download and 0, but never the real stop", async () => {
    const w = idleWorld({ page: { ok: false, out: "not asked" }, busy: [] });
    const r = await runPodTest({ ...w.options, short: true }, w.deps);
    expect(r).toMatchObject({ passed: true, short: true, idleGpuPercent: 0 });
    const x = idleWorld({ after: Infinity });
    await expect(runPodTest({ ...x.options, short: true }, x.deps)).rejects.toThrow(/did not stop itself/);
    expect(x.pods).toEqual([FRIEND]);
  });

  it("makes no pod when there is no browser", async () => {
    const w = idleWorld();
    delete (w.deps as any).browser;
    delete process.env.PLAYWRIGHT_FROM;
    await expect(runPodTest(w.options, w.deps)).rejects.toThrow(/PLAYWRIGHT_FROM/);
    expect(w.creates()).toEqual([]);
  });

  it("refuses an image without an idle stop, and gives the full test the shipped limit", async () => {
    const w = world();
    await expect(runPodTest({ ...w.options, kind: "idle" }, w.deps)).rejects.toThrow(/no idle stop/);
    expect(w.creates()).toEqual([]);
    const x = world({ proxy: own() });
    await runPodTest({ ...x.options, tag: "1.16" }, x.deps);
    expect(x.creates()[0].body.env.IDLE_STOP_MINUTES).toBe("10");
  });
});

describe("the template test", () => {
  const settings = {
    image: "artokun/comfyui-mcp-runpod:1.17", disk: 50, mounts: { persistent: { path: "/workspace", size: 100 } },
    ports: ["3000/http", "8888/http", "8083/http", "8081/http", "8000/http"],
  };
  const PW = ["a1a1a1a1a1a1", "b2b2b2b2b2b2", "c3c3c3c3c3c3"];
  function templateWorld({ live = {}, gives = {}, minutes = 10, stopsAfter = 600_000, passwords = PW, panel = true } = {}) {
    let used = Infinity;
    const w: ReturnType<typeof world> = world({
      template: { id: "bnqtkvcer3", ...settings, env: { IDLE_STOP_MINUTES: "10" }, ...live, gives: { ...settings, ...gives } },
      proxy: (path, url) => {
        if (path === "/comfyui-mcp/pod.json") return new Response(JSON.stringify({ idle_stop: { idle_seconds: Math.round((w.deps.now() - used) / 1000) } }));
        used = w.deps.now();
        if (path === "/extensions" && !panel) return new Response("[]");
        return own()(path, url);
      },
      exec: (command) => {
        used = w.deps.now();
        const line = command.join(" ");
        if (line.includes("pod-passwords")) return passwords.map((x) => `x  password: ${x}`).join("\r\n");
        return line === "idle-stop status" ? JSON.stringify({ state: "idle", idle_stop_minutes: minutes }) : "";
      },
      pod: () => {
        const pod = w.pods.find((x) => x.name.startsWith("comfyui-mcp-image-test-"));
        if (pod && w.deps.now() - used >= stopsAfter) pod.status = "EXITED";
        return undefined;
      },
    });
    Object.assign(w.options, { tag: "1.17", kind: "template", maxCost: 1 });
    (w.deps as any).browser = { page: () => { throw new Error("nobody may open a page"); },
      // Its tab stays open for a minute, which is not use.
      vscode: async () => { await w.deps.pause(60_000); return { opened: 2, dropped: 0 }; } };
    return w;
  }

  it("takes everything from the template, waits for the real stop, deletes the pod, leaves no receipt", async () => {
    const w = templateWorld();
    const options = { ...w.options, fixtureUrl: undefined, fixtureSha256: undefined };
    expect(await runPodTest(options, w.deps)).toMatchObject({ passed: true, kind: "template", idleMinutes: 10 });
    expect(w.calls.some((c) => c.path.endsWith("/exec") && c.body.command[4]?.startsWith("url = "))).toBe(false);
    expect(w.proxyCalls.some(({ url }) => url.endsWith("/prompt"))).toBe(false);
    expect(w.creates()).toHaveLength(1);
    const { name, stopAt, ...body } = w.creates()[0].body;
    expect(name && stopAt).toBeTruthy();
    expect(body).toEqual({ templateId: "bnqtkvcer3", cloud: "SECURE", gpu: { id: "Cheap", count: 1 } });
    expect(w.calls.some((c) => JSON.stringify(c.body ?? "").includes('"idle-stop","set"'))).toBe(false);
    expect(w.pods).toEqual([FRIEND]);
    expect(readdirSync(dir).filter((f) => f.startsWith("pod-test-"))).toEqual([]);
    for (const secret of PW) expect(w.lines.join("\n")).not.toContain(secret);
  });

  it.each([
    ["another volume", { gives: { mounts: { persistent: { path: "/workspace", size: 20 } } } }, /does not match its template: volume is 20, not 100/],
    ["another limit", { minutes: 30 }, /shows 30 minutes, not 10/],
    ["no panel", { panel: false }, /panel's main script/],
    ["shared passwords", { passwords: [PW[0], PW[0], PW[1]] }, /3 passwords, 2 different/],
    ["a stop that comes too early", { stopsAfter: 300_000 }, /before its idle limit/],
    ["a stop that never comes", { stopsAfter: Infinity }, /did not stop itself within 10 minutes/],
  ])("fails on %s, and still deletes the pod", async (_what, change, message) => {
    const w = templateWorld(change as any);
    await expect(runPodTest(w.options, w.deps)).rejects.toThrow(message);
    expect(w.creates()).toHaveLength(1);
    expect(w.pods).toEqual([FRIEND]);
  });

  it("creates nothing when the live template is not the expected one", async () => {
    for (const live of [{ image: "artokun/comfyui-mcp-runpod:1.14" }, { env: {} }]) {
      const w = templateWorld({ live });
      await expect(runPodTest(w.options, w.deps)).rejects.toThrow(/live template is not as expected/);
      expect(w.creates()).toHaveLength(0);
    }
  });
});

describe("the small-disk test", () => {
  /** Manager answers `status`; for its first `loading` installs, that its list is not there yet. */
  const manager = (status: string, loading = 0) => {
    let task = "";
    let asked = 0;
    let w: ReturnType<typeof world>;
    w = world({ proxy: (path) => {
      const json = (b: unknown) => new Response(JSON.stringify(b));
      if (path === "/v2/manager/queue/task") { asked++; task = JSON.parse(w.proxyCalls.at(-1)!.init.body).ui_id; return json({}); }
      if (path === "/v2/manager/queue/start") return json({});
      if (path === "/v2/manager/queue/history") {
        return json({ history: asked <= loading
          ? { ui_id: task, result: "Cannot resolve install target: 'comfyui-impact-pack@latest'", status: { status_str: "error" } }
          : { ui_id: task, result: "x", status: { status_str: status } } });
      }
      if (path === "/comfyui-mcp/idle-stop") return json({ state: "idle", idle_stop_minutes: 10 });
      if (path === "/v2/customnode/installed") return json({ "ComfyUI-Impact-Pack": { cnr_id: "comfyui-impact-pack" } });
      return undefined;
    } });
    Object.assign(w.options, { kind: "small-disk", diskGb: 30 });
    return w;
  };

  it("creates a 30 GB pod, installs a node pack, deletes the pod", async () => {
    const w = manager("success");
    const r = await runPodTest(w.options, w.deps);
    expect(r).toMatchObject({ kind: "small-disk", disk: 30, nodePack: "comfyui-impact-pack" });
    expect(w.creates()[0].body.disk).toBe(30);
    expect(w.pods).toEqual([FRIEND]);
    expect(w.receipts()).toEqual([]); // not a pass for the image itself
  });

  it("tries again while Manager loads its pack list, but not forever", async () => {
    const w = manager("success", 9);
    await runPodTest(w.options, w.deps);
    expect(w.creates()).toHaveLength(1);
    expect(w.lines.join("\n")).toMatch(/node pack comfyui-impact-pack installed, 1[5-9]\d+s after the first try/);
    const never = manager("success", Infinity);
    await expect(runPodTest(never.options, never.deps)).rejects.toThrow(/was not installed: error Cannot resolve/);
    expect(never.elapsed()).toBeLessThan(10 * 60_000);
    expect(never.pods).toEqual([FRIEND]);
  });

  it("1.17 ships the list, so its first install must work at once", async () => {
    const w = manager("success", 1);
    w.options.tag = "1.17";
    await expect(runPodTest({ ...w.options, kind: "small-disk", diskGb: 30 }, w.deps)).rejects.toThrow(/Cannot resolve/);
    expect(w.pods).toEqual([FRIEND]);
  });

  it("fails when the install fails, or the container never starts, within its own time limit", async () => {
    const a = manager("error");
    await expect(runPodTest(a.options, a.deps)).rejects.toThrow(/was not installed/);
    expect(a.pods).toEqual([FRIEND]);
    const b = world({ proxy: starting, create: (_n, body) => {
      const pod = { id: "stuck", name: body.name, status: "RUNNING", cost: 0.5, runtime: null, gpu: body.gpu };
      b.pods.push(pod);
      return new Response(JSON.stringify(pod), { status: 201 });
    } });
    await expect(runPodTest({ ...b.options, kind: "small-disk", diskGb: 30 }, b.deps)).rejects.toThrow(/limit reached/);
    expect(b.elapsed()).toBeLessThan(22 * 60_000);
    expect(b.pods).toEqual([FRIEND]);
  });

  it("does not let the full test run on another disk than the template's", async () => {
    const w = world();
    await expect(runPodTest({ ...w.options, diskGb: 30 }, w.deps)).rejects.toThrow(/small-disk/);
    expect(w.creates()).toEqual([]);
  });
});

it("prefers a 4090, then a 5090, within the price limit; otherwise the cheapest", () => {
  const all = [gpu("Cheap", 0.3), gpu("NVIDIA GeForce RTX 5090", 1.0), gpu("NVIDIA GeForce RTX 4090", 0.9)];
  const ask = (maxHourly: number, prefer?: string[]) =>
    pickGpus(all, { cloud: "SECURE", cudaVersions: ["13.2"], minVramGb: 20, maxHourly, prefer }).map((c: any) => c.id.replace("NVIDIA GeForce ", ""));
  const prefer = ["NVIDIA GeForce RTX 4090", "NVIDIA GeForce RTX 5090"];
  expect(ask(2, prefer)).toEqual(["RTX 4090", "RTX 5090", "Cheap"]);
  expect(ask(0.95, prefer)).toEqual(["RTX 4090", "Cheap"]);
  expect(ask(2)).toEqual(["Cheap", "RTX 4090", "RTX 5090"]);
});

describe("the shared budget", () => {
  const spent = (run: object) => writeFileSync(join(dir, `pod-run-${Math.random()}.json`), JSON.stringify({ state: "deleted", ...run }));

  it("counts failed runs, and a run without a known cost at its limit", async () => {
    const w = world({ proxy: (p) => (p === "/extensions" ? new Response("[]") : undefined) });
    await expect(runPodTest(w.options, w.deps)).rejects.toThrow();
    expect(spentUsd()).toBeGreaterThan(0);
    const before = spentUsd();
    spent({ maxCost: 1 });
    expect(spentUsd()).toBeCloseTo(before + 1);
  });

  it("gives the next run only what is left, and starts none at the end", async () => {
    spent({ cost: 2.1 });
    const w = world();
    await runPodTest(w.options, w.deps);
    expect(w.lines.join("\n")).toContain("$0.40 ($0.40 of $2.5 left)");
    spent({ cost: 0.3 });
    const n = w.creates().length;
    await expect(runPodTest(w.options, w.deps)).rejects.toThrow(/have used/);
    expect(w.creates()).toHaveLength(n);
  });
});

describe("a failing run still deletes the pod and leaves no receipt", () => {
  const stats = (system: object, devices: object[]) => (p: string) =>
    p === "/system_stats" ? new Response(JSON.stringify({ system, devices })) : undefined;
  const good = { comfyui_version: "0.49.3", pytorch_version: "2.14.1+cu130" };
  const cuda = [{ type: "cuda", name: "GPU" }];
  const cases: [string, (p: string) => Response | undefined, RegExp][] = [
    ["wrong ComfyUI", stats({ ...good, comfyui_version: "0.40.0" }, cuda), /ComfyUI is 0\.40\.0/],
    ["wrong torch build", stats({ ...good, pytorch_version: "2.14.1+cu128" }, cuda), /torch is 2\.14\.1\+cu128/],
    ["no CUDA device", stats(good, [{ type: "cpu", name: "cpu" }]), /no CUDA device/],
    ["panel not listed", (p) => (p === "/extensions" ? new Response("[]") : undefined), /panel's main script/],
    ["panel file is the starting page", (p) => (p === PANEL ? starting() : undefined), /not served correctly/],
    ["checkpoint missing", (p) => (p.startsWith("/object_info") ? new Response("{}") : undefined), /private test checkpoint/],
    ["blank image", (p) => (p === "/view" ? new Response(png(3_000)) : undefined), /probably blank/],
    ["generation error", (p) => (p === "/history/p1"
      ? new Response(JSON.stringify({ p1: { status: { status_str: "error", completed: false, messages: [["execution_error", { exception_message: "CUDA oom" }]] } } }))
      : undefined), /CUDA oom/],
  ];
  it.each(cases)("%s", async (_name, proxy, message) => {
    const w = world({ proxy });
    await expect(runPodTest(w.options, w.deps)).rejects.toThrow(message);
    expect(w.pods).toEqual([FRIEND]);
    expect(w.receipts()).toEqual([]);
    expect(readdirSync(dir).some((f) => f.endsWith(".log"))).toBe(true);
  });

  it("treats the HTTP 200 starting page as not ready, and gives up after the boot limit", async () => {
    const w = world({ proxy: starting });
    await expect(runPodTest(w.options, w.deps)).rejects.toThrow(/within 15 minutes/);
    expect(w.pods).toEqual([FRIEND]);
  });

  it("stops at the cost limit when the real price is higher than the catalog's", async () => {
    const w = world({
      proxy: starting,
      create: (_n, body) => {
        const pod = { id: "dear", name: body.name, status: "STARTING", cost: 4, runtime: null, gpu: body.gpu };
        w.pods.push(pod);
        return new Response(JSON.stringify(pod), { status: 201 });
      },
    });
    await expect(runPodTest(w.options, w.deps)).rejects.toThrow(/cost limit/);
    // $1 at $4/h is 15 minutes, not the 45-minute time limit.
    expect(w.elapsed()).toBeGreaterThan(14 * 60_000);
    expect(w.elapsed()).toBeLessThan(17 * 60_000);
    expect(w.pods).toEqual([FRIEND]);
  });

  it("fails when RunPod places the pod outside the CUDA list", async () => {
    const w = world({ create: (_n, body) => {
      const pod = { id: "old", name: body.name, status: "RUNNING", cost: 0.5, runtime: {}, cudaVersion: "12.8", gpu: body.gpu };
      w.pods.push(pod);
      return new Response(JSON.stringify(pod), { status: 201 });
    } });
    await expect(runPodTest(w.options, w.deps)).rejects.toThrow(/CUDA 12\.8 host/);
    expect(w.pods).toEqual([FRIEND]);
  });

  it("does not pass when the tag moved during the test", async () => {
    const w = world();
    let n = 0;
    w.deps.digestOf = async () => (n++ ? `sha256:${"b".repeat(64)}` : DIGEST);
    await expect(runPodTest(w.options, w.deps)).rejects.toThrow(/tag moved/);
    expect(w.receipts()).toEqual([]);
  });

  it("creates nothing when the tag is not pushed or fails the registry check", async () => {
    const a = world();
    a.deps.digestOf = async () => null as any;
    await expect(runPodTest(a.options, a.deps)).rejects.toThrow(/not on Docker Hub/);
    const b = world();
    b.deps.verify = () => { throw new Error("registry copy is broken"); };
    await expect(runPodTest(b.options, b.deps)).rejects.toThrow(/broken/);
    expect([...a.creates(), ...b.creates()]).toEqual([]);
  });
});

describe("creating exactly one pod", () => {
  const refuse = (status: number) => new Response(JSON.stringify({ detail: "nope" }), { status });

  it("tries the next GPU only after a definite refusal", async () => {
    const w = world({ create: (n) => (n === 1 ? refuse(400) : undefined) });
    const r = await runPodTest(w.options, w.deps);
    expect(r.gpu).toBe("Pricey");
    expect(w.pods).toEqual([FRIEND]);
  });

  it("stops at once when no GPU could succeed", async () => {
    const w = world({ create: () => refuse(402) });
    await expect(runPodTest(w.options, w.deps)).rejects.toThrow(/refused the pod/);
    expect(w.creates()).toHaveLength(1);
  });

  it("replays the same key and body when the answer is lost, and deletes the one pod", async () => {
    const w = world({ create: (n) => (n === 1 ? "land-then-drop" : undefined) });
    await runPodTest(w.options, w.deps);
    const [a, b] = w.creates();
    expect(b.headers["idempotency-key"]).toBe(a.headers["idempotency-key"]);
    expect(b.body).toEqual(a.body);
    expect(w.pods).toEqual([FRIEND]);
  });

  it("finds and deletes a pod whose create never got an answer, without trying another GPU", async () => {
    const w = world({ create: () => "land-then-drop" });
    await expect(runPodTest(w.options, w.deps)).rejects.toThrow(/could not tell/);
    expect(new Set(w.creates().map((c) => c.body.gpu.id))).toEqual(new Set(["Cheap"]));
    expect(w.pods).toEqual([FRIEND]);
  });

  it("keeps looking for a lost pod that shows up late", async () => {
    const w = world({ create: () => "drop" });
    const listPods = w.deps.api.listPods;
    let n = 0;
    w.deps.api = { ...w.deps.api, listPods: async () => {
      if (++n === 6) w.pods.push({ id: "late", name: w.creates()[0].body.name, status: "RUNNING" });
      return listPods();
    } };
    await expect(runPodTest(w.options, w.deps)).rejects.toThrow(/could not tell/);
    expect(w.deleted()).toEqual(["late"]);
    expect(w.pods).toEqual([FRIEND]);
  });
});

describe("cleanup", () => {
  it("retries a delete that fails, and only then reports the pod gone", async () => {
    const w = world({ del: (n) => (n === 1 ? "drop" : n === 2 ? new Response("{}", { status: 500 }) : undefined) });
    await runPodTest(w.options, w.deps);
    expect(w.deleted()).toEqual(["new1", "new1", "new1"]);
    expect(w.pods).toEqual([FRIEND]);
  });

  it("does not believe a 204 while the pod is still listed, and says so loudly", async () => {
    const w = world({ del: () => new Response(null, { status: 204 }) });
    const err = await runPodTest(w.options, w.deps).catch((e: Error) => e);
    expect(err).toBeInstanceOf(CleanupError);
    expect((err as Error).message).toMatch(/new1.*may still be billing/s);
    expect(w.receipts()).toEqual([]);
  });

  it("does not take an unreadable pod list as proof", async () => {
    let bad = false;
    const w = world({ list: () => (bad ? new Response("{}") : undefined), create: () => { bad = true; return undefined; } });
    await expect(runPodTest(w.options, w.deps)).rejects.toBeInstanceOf(CleanupError);
  });

  it("never deletes a pod that was there before, or one with another name", async () => {
    const w = world();
    const base = { api: w.deps.api, log: () => {}, sleep: w.deps.pause, now: w.deps.now, ambiguous: false };
    await expect(deleteOwnPods({ ...base, name: "friend pod", before: new Map([["friend1", "EXITED"]]), ids: ["friend1"] })).rejects.toThrow(/refusing/);
    await expect(deleteOwnPods({ ...base, name: "x", before: new Map(), ids: ["friend1"] })).rejects.toThrow(/refusing/);
    expect(await deleteOwnPods({ ...base, name: "friend pod", before: new Map([["friend1", "EXITED"]]), ids: [] })).toEqual([]);
    expect(w.deleted()).toEqual([]);
  });

  it("`cleanup` finishes a run whose process died", async () => {
    const w = world();
    const name = "comfyui-mcp-image-test-abc";
    w.pods.push({ id: "orphan", name, status: "RUNNING" });
    writeFileSync(join(dir, `pod-run-${name}.json`), JSON.stringify({ name, state: "creating", before: ["friend1"] }));
    await cleanupOldRuns({ api: w.deps.api, log: () => {}, now: w.deps.now, sleep: w.deps.pause });
    expect(w.pods).toEqual([FRIEND]);
    expect(JSON.parse(readFileSync(join(dir, `pod-run-${name}.json`), "utf8")).state).toBe("deleted");
  });
});

describe("choosing a GPU and expected versions", () => {
  it("wants stock on a listed CUDA host, a full card, and a price inside the limit", () => {
    const gpus = [
      gpu("ok", 0.6), gpu("cheaper", 0.4), gpu("too dear", 3), gpu("small", 0.1, { memory: 8 }),
      gpu("none", 0.1, { availability: "NONE" }), gpu("PRO 6000 MIG 1g.24gb", 0.1),
      gpu("old", 0.1, { cudaVersions: [{ version: "12.10", available: true }, { version: "13.2", available: false }] }),
      gpu("unlisted", 0.1, { cudaVersions: [{ version: "13.4", available: true }] }),
      gpu("community only", 0, { secure: false }), gpu("amd", 0.1, { manufacturer: "AMD" }),
    ];
    const pick = { cloud: "SECURE", cudaVersions: ["13.0", "13.2"], minVramGb: 20, maxHourly: 1 };
    expect(pickGpus(gpus, pick).map((g: { id: string }) => g.id)).toEqual(["cheaper", "ok"]);
  });

  it("reads pins from the Dockerfile and rejects an unpinned ComfyUI", () => {
    const text = 'ARG COMFYUI_REF=v0.49.3\nARG TORCH_INDEX_URL=https://download.pytorch.org/whl/cu130\nARG TORCH_SPEC="torch==2.14.1 torchvision==1"\n';
    expect(expectedFromDockerfile(text)).toEqual({ comfyui: "0.49.3", torch: "2.14.1+cu130" });
    expect(expectedFromDockerfile("ARG COMFYUI_REF=master\n").comfyui).toBeNull();
  });

  it("rejects a non-PNG", () => {
    expect(() => checkPng(Buffer.from("<html>"))).toThrow(/not a PNG/);
  });
});

// Real process, real signals, real HTTP: what the injected tests above can't show.
describe.skipIf(process.platform === "win32")("signals", () => {
  let server: Server;
  afterEach(() => server?.close());

  it.each([["SIGINT", 2], ["SIGTERM", 1], ["SIGHUP", 1]] as const)("%s (sent %i time(s)) deletes the pod and exits 130", async (sig, times) => {
    const pods: Pod[] = [{ ...FRIEND }];
    let deletes = 0;
    let onCreate = () => {};
    const created = new Promise<void>((r) => { onCreate = r; });
    server = createServer((req, res) => {
      let raw = "";
      req.on("data", (c) => { raw += c; });
      req.on("end", () => {
        const path = req.url!.split("?")[0];
        const send = (status: number, body?: unknown) => { res.statusCode = status; res.end(body === undefined ? undefined : JSON.stringify(body)); };
        if (path.startsWith("/proxy/")) return res.end("<html>starting</html>");
        if (path.startsWith("/v2/templates/")) return send(200, { disk: 20 });
        if (path === "/v2/catalog/gpus") return send(200, { gpus: [gpu("Cheap", 0.5)] });
        if (path === "/v2/pods" && req.method === "POST") {
          const pod = { id: "mine", name: JSON.parse(raw).name, status: "RUNNING", cost: 0.5, runtime: {}, gpu: { id: "Cheap" } };
          pods.push(pod);
          onCreate();
          return setTimeout(() => send(201, pod), 300); // The signal arrives while the create is in flight.
        }
        if (path === "/v2/pods") return send(200, { pods });
        const at = pods.findIndex((p) => p.id === path.split("/")[3]);
        if (req.method === "DELETE") { deletes++; pods.splice(at, 1); return send(204); }
        return at < 0 ? send(404, {}) : send(200, pods[at]);
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const child = spawn(process.execPath, ["scripts/runpod-pod-test.mjs", "1.15", "--expect-comfyui", "1.0.0", "--expect-torch", "2.0.0+cu130", "--cuda-versions", "13.2"], {
      env: { ...process.env, RUNPOD_TEST_CHECKPOINT_URL: FIXTURE.fixtureUrl, RUNPOD_TEST_CHECKPOINT_SHA256: FIXTURE.fixtureSha256, RUNPOD_API_KEY: KEY, RUNPOD_TEST_API_BASE: `http://127.0.0.1:${(server.address() as AddressInfo).port}` },
    });
    let out = "";
    child.stdout.on("data", (c) => { out += c; });
    child.stderr.on("data", (c) => { out += c; });
    const exit = new Promise<number | null>((r) => child.on("exit", (code) => r(code)));
    await created;
    for (let i = 0; i < times; i++) {
      child.kill(sig);
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(await exit, out).toBe(130);
    expect(pods, out).toEqual([FRIEND]);
    expect(deletes).toBe(1);
    expect(out).toContain("confirmed gone");
    expect(out).not.toContain(KEY);
  });
});
