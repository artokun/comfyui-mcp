import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  comfyuiPort,
  comfyuiPortExposed,
  comfyuiUrl,
  getPod,
  listPods,
  resumePod,
  RunpodRefusedError,
  stopPod,
  type RunpodPod,
} from "../../services/runpod-client.js";
import { readPodIdleStop } from "../../services/runpod-idle.js";

/** A pod as REST v2 returns it (docs.runpod.io, "Get a pod"). */
const restPod = (over: Record<string, unknown> = {}) => ({
  id: "pod1",
  name: "my-pod",
  image: "x",
  status: "RUNNING",
  actions: ["stop", "restart", "terminate"],
  ports: ["3000/http", "22/tcp"],
  env: { SECRET_TOKEN: "hush" },
  ssh: { direct: { host: "1.2.3.4" } },
  gpu: { id: "NVIDIA GeForce RTX 4090", count: 1, vcpuCount: 16, memory: 64 },
  cost: 0.69,
  locked: false,
  // RunPod's own example lists only the TCP port here.
  runtime: { uptime: 60, ports: [{ private: 22, public: 34446, type: "tcp", ip: "195.26.233.3" }] },
  ...over,
});

type Call = { url: string; method: string; body: any };
let calls: Call[];
let savedKey: string | undefined;
let n = 0;

function answer(handler: (call: Call) => [number, unknown]) {
  global.fetch = vi.fn(async (url: unknown, init: RequestInit = {}) => {
    const call = { url: String(url), method: init.method ?? "GET", body: init.body ? JSON.parse(String(init.body)) : null };
    calls.push(call);
    const [status, body] = handler(call);
    return new Response(status === 204 ? null : JSON.stringify(body), { status });
  }) as unknown as typeof fetch;
}
const isGraphql = (c: Call) => c.url.endsWith("/graphql");
const problem = (status: number, detail: string, code?: string): [number, unknown] => [
  status,
  { title: "x", status, detail, ...(code ? { code } : {}) },
];

beforeEach(() => {
  calls = [];
  savedKey = process.env.RUNPOD_API_KEY;
  process.env.RUNPOD_API_KEY = `rest-test-key-${n++}`; // a refusal is remembered per key
});
afterEach(() => {
  if (savedKey === undefined) delete process.env.RUNPOD_API_KEY;
  else process.env.RUNPOD_API_KEY = savedKey;
  vi.restoreAllMocks();
});

describe("RunPod REST v2", () => {
  it("reads a pod and passes on neither its environment nor its SSH details", async () => {
    answer(() => [200, restPod()]);
    const pod = await getPod("pod1");
    expect(calls).toMatchObject([{ url: "https://api.runpod.io/v2/pods/pod1", method: "GET" }]);
    expect(pod).toMatchObject({ desiredStatus: "RUNNING", costPerHr: 0.69, machine: { gpuDisplayName: "RTX 4090" } });
    expect(JSON.stringify(pod)).not.toMatch(/hush|1\.2\.3\.4/);
  });

  it("lists a pod without the fields RunPod's spec marks as optional", async () => {
    const { ports: _ports, gpu: _gpu, ...bare } = restPod({ id: "cpu", runtime: {} });
    answer(() => [200, { pods: [bare, restPod()], pagination: { nextCursor: null, hasNextPage: false } }]);
    const pods = await listPods();
    expect(pods.map((p) => p.id)).toEqual(["cpu", "pod1"]);
    expect(comfyuiPort(pods[0])).toBeNull();
  });

  it("follows the pages of a long list", async () => {
    answer((c) =>
      c.url.includes("cursor=")
        ? [200, { pods: [restPod({ id: "b" })], pagination: { nextCursor: null, hasNextPage: false } }]
        : [200, { pods: [restPod({ id: "a", runtime: null })], pagination: { nextCursor: "n/1", hasNextPage: true } }],
    );
    expect((await listPods()).map((p) => p.id)).toEqual(["a", "b"]);
    expect(calls[1].url).toBe("https://api.runpod.io/v2/pods?cursor=n%2F1");
  });

  it("starts and stops with the documented request", async () => {
    answer((c) => [200, restPod({ status: c.body.action === "start" ? "PROVISIONING" : "EXITED", runtime: null })]);
    expect(await resumePod("pod1")).toEqual({ id: "pod1", desiredStatus: "RUNNING" });
    expect(await stopPod("pod1")).toEqual({ id: "pod1", desiredStatus: "EXITED" });
    expect(calls.map((c) => [c.method, c.url, c.body])).toEqual([
      ["POST", "https://api.runpod.io/v2/pods/pod1/action", { action: "start" }],
      ["POST", "https://api.runpod.io/v2/pods/pod1/action", { action: "stop" }],
    ]);
  });

  it("answers null only when the pod API itself says there is no such pod", async () => {
    answer(() => problem(404, "pod not found"));
    await expect(getPod("nope")).resolves.toBeNull();
    answer(() => [404, "<html>"]);
    await expect(getPod("nope")).rejects.toThrow(/HTTP 404/);
  });

  it.each([401, 403])("uses GraphQL for a key that REST refuses with %i, and remembers it for reading", async (status) => {
    answer((c) =>
      isGraphql(c)
        ? [200, { data: { pod: { id: "pod1", name: "g", desiredStatus: "RUNNING", costPerHr: 0.4, machine: null, runtime: null } } }]
        : problem(status, "no"),
    );
    expect((await getPod("pod1"))?.name).toBe("g");
    await getPod("pod1");
    expect(calls.map(isGraphql)).toEqual([false, true, true]);
  });

  it("says what the key lacks when both interfaces refuse it", async () => {
    answer((c) => (isGraphql(c) ? [200, { errors: [{ message: "Unauthorized" }] }] : problem(403, "no")));
    await expect(resumePod("pod1")).rejects.toMatchObject({
      name: "RunpodAuthError",
      reason: "forbidden",
      message: expect.stringContaining("read and write access to pods"),
    });
  });

  it("never sends a start twice when RunPod may already have acted", async () => {
    answer(() => [500, { title: "x", status: 500, detail: "boom" }]);
    await expect(resumePod("pod1")).rejects.toThrow(/500/);
    expect(calls).toHaveLength(1);
  });

  it("keeps RunPod's reason when the machine has no free card", async () => {
    answer(() => problem(400, "There are not enough free GPUs on the host machine to start this pod."));
    await expect(resumePod("pod1")).rejects.toBeInstanceOf(RunpodRefusedError);
    await expect(resumePod("pod1")).rejects.toThrow(/not enough free GPUs/);
  });

  it("changes the number of cards over GraphQL, which REST can't do", async () => {
    answer(() => [200, { data: { podResume: { id: "pod1", desiredStatus: "RUNNING" } } }]);
    await resumePod("pod1", 2);
    expect(calls).toMatchObject([{ body: { variables: { input: { podId: "pod1", gpuCount: 2 } } } }]);
  });
});

describe("ComfyUI's port on a pod", () => {
  const pod = (httpPorts: number[] | undefined, ports: number[] = []) =>
    ({ id: "p", httpPorts, runtime: { ports: ports.map((privatePort) => ({ privatePort, type: "http" })) } }) as unknown as RunpodPod;
  it.each([
    [pod([3000]), 3000],
    [pod([8188]), 8188],
    [pod([8188, 3000]), 3000],
    [pod([8888]), null],
    [pod(undefined, [8188]), 8188],
  ])("finds it (%#)", (p, port) => {
    expect(comfyuiPort(p)).toBe(port);
    expect(comfyuiPortExposed(p)).toBe(port !== null);
    expect(comfyuiUrl(p)).toBe(`https://p-${port ?? 3000}.proxy.runpod.net`);
  });
  it("isn't exposed while the pod is stopped", () => {
    expect(comfyuiPortExposed({ ...pod([3000]), runtime: null })).toBe(false);
  });
});

describe("a pod's own idle stop", () => {
  const pod = { id: "p", httpPorts: [8188] } as unknown as RunpodPod;
  // As docker/runpod/idle_watch.py answers.
  const own = (o: object) => ({
    idle_stop: { version: 1, minutes: 10, idle_seconds: 130, armed: true, state: "idle", seconds_left: 470, warning: false, warning_seconds: 180, ...o },
  });
  it.each([
    [200, own({}), { minutes: 10, idleSeconds: 130, secondsLeft: 470 }],
    [200, own({ state: "active", idle_seconds: 0, seconds_left: null }), { minutes: 10, idleSeconds: 0, secondsLeft: null }],
    [200, own({ minutes: 0, armed: false, state: "off", idle_seconds: null, seconds_left: null }), { minutes: 0, idleSeconds: null, secondsLeft: null }],
    // Real answers of image 1.16, from container-build's test runs.
    [200, own({ minutes: 0.0, idle_seconds: null, armed: false, state: "off", seconds_left: null, warning_seconds: null }), { minutes: 0, idleSeconds: null, secondsLeft: null }],
    [200, own({ minutes: 10.0, idle_seconds: 1035, state: "stopping", seconds_left: 0, warning: true }), { minutes: 10, idleSeconds: 1035, secondsLeft: 0 }],
    [200, own({ idle_seconds: 1035, state: "stop_failed", seconds_left: 0, warning: true }), { minutes: 10, idleSeconds: 1035, secondsLeft: 0, failed: true }],
    // Counting to 2 hours, because a check fails: only seconds_left says when.
    [200, own({ idle_seconds: 7050, state: "warning", seconds_left: 150, warning: true }), { minutes: 10, idleSeconds: 7050, secondsLeft: 150 }],
    // Image 1.17 says when a failing check changes the stop.
    [200, own({ state: "active", idle_seconds: 0, seconds_left: null, stops_after_minutes: 10, problem: null }), { minutes: 10, idleSeconds: 0, secondsLeft: null }],
    [200, own({ state: "active", idle_seconds: 0, seconds_left: null, stops_after_minutes: null, problem: { stops: false, text: "this pod cannot tell whether it is in use, so it does not stop by itself for now" } }), { minutes: 10, idleSeconds: 0, secondsLeft: null, unsure: "never" }],
    [200, own({ state: "active", idle_seconds: 0, seconds_left: null, stops_after_minutes: 120, problem: { stops: true, text: "an open ComfyUI page cannot report use, so it stops 2 hours after the last use it can see" } }), { minutes: 10, idleSeconds: 0, secondsLeft: null, unsure: "later", laterMinutes: 120 }],
    [503, { error: "starting" }, null],
    [200, own({ armed: false, state: "cannot_stop" }), "none"],
    [200, own({ minutes: -1 }), null],
    [200, own({ version: 2 }), null],
    [200, "<html>starting</html>", null],
    [502, {}, null],
    [404, {}, null],
  ])("reads it (%#)", async (status, body, want) => {
    answer(() => [status as number, body]);
    expect(await readPodIdleStop(pod)).toEqual(want);
    expect(calls[0].url).toBe("https://p-8188.proxy.runpod.net/comfyui-mcp/pod.json");
  });
});
