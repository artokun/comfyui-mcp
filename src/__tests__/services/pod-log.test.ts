import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanLogText, followPodLog, nextPhase, phaseOf, type PodLogEvent } from "../../services/pod-log.js";
import { describePod } from "../../services/pods-command.js";
import type { RunpodPod } from "../../services/runpod-client.js";

describe("what a starting pod is doing", () => {
  it.each([
    ["system", "create container artokun/comfyui-mcp-runpod:1.16", "image"],
    ["system", "1.16 Pulling from artokun/comfyui-mcp-runpod", "image"],
    ["system", "Status: Downloaded newer image for artokun/comfyui-mcp-runpod:1.16", "container"],
    ["system", "start container for artokun/comfyui-mcp-runpod:1.16: begin", "container"],
    ["container", "[comfyui-mcp/post_start] cron started", "setup"],
    ["container", "[comfyui-mcp/post_start] custom-node deps: installing impact-pack requirements…", "nodes"],
    ["container", "[comfyui-mcp/post_start] launching ComfyUI: python main.py", "comfyui"],
    ["container", "** ComfyUI startup time: 2026-12-23 10:00:00", "comfyui"],
    ["container", "[INFO] Starting server", "comfyui"],
    ["container", "FETCH ComfyRegistry Data: 15/110", "manager"],
    ["container", "FETCH ComfyRegistry Data [DONE]", "comfyui"],
    ["container", "FETCH DATA from: https://example.com/custom-node-list.json [DONE]", "comfyui"],
    ["system", "0123456789ab Downloading", "image"],
    ["system", "ab0123456789 Extracting", "image"],
    ["container", "0123456789ab Downloading", null],
    ["container", "[comfyui-mcp/pod] starting: the setup script started", "setup"],
    ["container", "[comfyui-mcp/pod] launching: ComfyUI is starting", "comfyui"],
    ["container", "[comfyui-mcp/pod] problem: anything", "problem"],
    ["container", "[comfyui-mcp/pod] problem: this machine's NVIDIA driver is too old for this image, deploy on another one", "problem"],
    ...["setting: this pod never stops by itself", "passwords: JupyterLab, VS Code and File Browser need a password. To see it, run pod-passwords in this pod's terminal", "ready: ComfyUI answers",
      "idle: idle for 6 of 10 minutes", "warning: stopping in 3 minutes because nobody is using this pod", "stopping: stopping now after 10 minutes without use", "download: a long download or upload is running",
      "download: ComfyUI Manager is loading the current list of node packs, this takes a few minutes. Installing by name already works with an older list",
      "download: ComfyUI Manager's list of node packs is ready",
      "active: the stop is put off, because this pod cannot tell whether it is in use",
      "stopping: stopping now, no use seen for 2 hours and an open ComfyUI page cannot report use",
      // Problems, but not with starting.
      "problem: an open ComfyUI page cannot report use, so it stops 2 hours after the last use it can see",
      "problem: this pod cannot check everything that shows use, so it stops 2 hours after the last use it can see",
      "problem: this pod cannot tell whether it is in use, so it does not stop by itself for now",
      "problem: this pod cannot stop itself, stop it by hand",
    ].map((l) => ["container", `[comfyui-mcp/pod] ${l}`, null] as const),
    ["container", "echo [comfyui-mcp/pod] problem: not at the start", null],
    // Two programs write to one log, so a progress bar can run into such a line.
    ["container", "  1%| | 9/900 [00:01]\r  2%| | 18/900 [00:02<01:38,  9.00it/s][comfyui-mcp/pod] problem: anything", "problem"],
    ["container", "  2%| | 18/900 [00:02]\r[comfyui-mcp/pod] launching: ComfyUI is starting\r  3%| | 27/900", "comfyui"],
    ["container", "something nobody has seen before", null],
    ["container", "create container x", null],
  ] as const)("%s: %s", (source, line, phase) => expect(phaseOf({ ts: null, source, line })).toBe(phase));
});

// The order in which image 1.16 starts.
it("doesn't go back a stage for a line that comes late", () => {
  const seen: string[] = [];
  let phase: ReturnType<typeof nextPhase> = null;
  for (const [source, line] of [
    ["system", "ab0123456789 Extracting"],
    ["system", "create container artokun/comfyui-mcp-runpod:1.16"],
    ["system", "Status: Downloaded newer image for artokun/comfyui-mcp-runpod:1.16"],
    ["system", "create container artokun/comfyui-mcp-runpod:1.16"],
    ["system", "start container for artokun/comfyui-mcp-runpod:1.16: begin"],
    ["container", "[comfyui-mcp/pod] starting: the setup script started"],
    ["container", "[comfyui-mcp/pod] launching: ComfyUI is starting"],
    ["container", "[comfyui-mcp/post_start]   software   : /opt/ComfyUI"],
    ["container", "** ComfyUI startup time: 2026-12-23 10:00:00"],
    // The container starts again.
    ["container", "[comfyui-mcp/pod] starting: the setup script started"],
  ] as const) {
    const now = nextPhase(phase, { ts: null, source, line });
    if (now && now !== phase) seen.push((phase = now));
  }
  expect(seen).toEqual(["image", "container", "setup", "comfyui", "setup"]);
});

describe("log text", () => {
  it.each([
    "RUNPOD_API_KEY=rpa_ABCDEFGH12345678",
    "using hf_ABCDEFGHIJKLMNOPQRST for downloads",
    "open https://pod-3000.proxy.runpod.net/#cmcp-pair=QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVo0123456",
    "Authorization: Bearer eyJhbGciOi.QUJDREVG.c2lnbmF0dXJl",
    'JUPYTER_PASSWORD="hunter2 hunter3"',
    // Each format on its own, in plain text without a name in front of it.
    ...["rpa_", "hf_", "ghp_", "gho_", "ghu_", "ghs_", "ghr_", "github_pat_", "sk-", "xai-", "AIza", "AKIA", "ya29."].map((p) => `found ${p}ABCDEFGH1234 here`),
    ...["secret", "token", "api_key", "apikey", "credential", "passwd"].map((n) => `my_${n}: ABCDEFGH1`),
    "GET https://civitai.com/api/download/models/1?token=0123456789abcdef0123456789abcdef",
    "\u001b[32mapi_key\u001b[0m: \u001b[33mABCDEF123456\u001b[0m",
  ])("loses its secret: %s", (line) => {
    const out = cleanLogText(line);
    expect(out).not.toMatch(/ABCDEFGH|QUJDREVG|hunter|0123456789abcdef|ABCDEF123456|eyJ/);
    expect(out).toMatch(/redacted/i);
  });

  it("shortens the addresses at which the pod can be reached", () => {
    expect(cleanLogText("connect https://abcd1234efgh56-3000.proxy.runpod.net now")).toBe("connect https://abcd…-3000.proxy.runpod.net now");
    expect(cleanLogText("secure bridge advertised: wss://made-up-words-here.trycloudflare.com/")).toBe("secure bridge advertised: wss://made….trycloudflare.com/");
  });
  it("stays readable otherwise", () => {
    const where = "[comfyui-mcp/pod] passwords: JupyterLab, VS Code and File Browser need a password. To see it, run pod-passwords in this pod's terminal";
    expect(cleanLogText(where)).toBe(where);
    expect(cleanLogText("\u001b[32mFETCH ComfyRegistry Data: 15/110\u001b[0m")).toBe("FETCH ComfyRegistry Data: 15/110");
    expect(cleanLogText("10%\r50%\r100% done")).toBe("100% done");
    expect(cleanLogText("a\u202eb<b>c</b>")).toBe("ab<b>c</b>"); // text; the window never reads it as HTML
    expect(cleanLogText("x ".repeat(5000)).length).toBeLessThanOrEqual(2000);
  });
});

describe("following a log", () => {
  let end: AbortController;
  let saved: string | undefined;
  beforeEach(() => { end = new AbortController(); saved = process.env.RUNPOD_API_KEY; process.env.RUNPOD_API_KEY = "rpa_KEYKEYKEY1"; });
  afterEach(() => { end.abort(); if (saved === undefined) delete process.env.RUNPOD_API_KEY; else process.env.RUNPOD_API_KEY = saved; vi.restoreAllMocks(); });
  const event = (id: string, source: string, line: string) => `id: ${id}\ndata: ${JSON.stringify({ ts: id, source, line })}\n\n`;
  const stream = (...pieces: string[]) => new Response(new ReadableStream({ start(c) { for (const p of pieces) c.enqueue(new TextEncoder().encode(p)); c.close(); } }));

  it("reads events split anywhere, tells the phase once, and goes on where it broke off", async () => {
    const all = event("t1", "system", "create container x") + ": keep-alive\n\n" + event("t2", "container", "[comfyui-mcp/post_start] ünïcode token=abcdefgh12345");
    const seen: PodLogEvent[] = [];
    const asked: [string, Record<string, string>][] = [];
    global.fetch = vi.fn(async (url: unknown, init: RequestInit = {}) => {
      asked.push([String(url), init.headers as Record<string, string>]);
      if (asked.length === 1) return stream(all.slice(0, 25), all.slice(25, 90), all.slice(90));
      end.abort();
      return stream();
    }) as unknown as typeof fetch;
    await followPodLog("p/1", "2026-12-23T10:00:00Z", (e) => seen.push(e), end.signal, 1);
    expect(asked[0][0]).toBe("https://api.runpod.io/v2/pods/p%2F1/logs?since=2026-12-23T10%3A00%3A00Z");
    expect(asked[0][1]["last-event-id"]).toBeUndefined();
    expect(asked[1][1]["last-event-id"]).toBe("t2");
    expect(seen.flatMap((e) => ("phase" in e ? [e.phase] : []))).toEqual(["image", "setup"]);
    expect(seen.flatMap((e) => ("log" in e ? e.log.map((l) => l.line) : []))).toEqual(["create container x", "[comfyui-mcp/post_start] ünïcode token=«redacted»"]);
    expect(seen.flatMap((e) => ("log_state" in e ? [e.log_state] : []))).toEqual(["open", "lost"]);
    expect(JSON.stringify(seen)).not.toMatch(/abcdefgh|rpa_/);
  });

  it("passes on what the pod says is wrong, without secrets", async () => {
    const seen: PodLogEvent[] = [];
    global.fetch = vi.fn(async () => stream(event("t1", "container", "[comfyui-mcp/pod] problem: driver too old, token=abcdefgh12345"))) as unknown as typeof fetch;
    await followPodLog("p", null, (e) => { seen.push(e); if ("log" in e) end.abort(); }, end.signal, 1);
    expect(seen).toContainEqual({ pod: "p", phase: "problem", problem: "driver too old, token=«redacted»" });
  });

  it.each([[401], [403]])("stops asking when the key is refused (%i)", async (status) => {
    const seen: PodLogEvent[] = [];
    global.fetch = vi.fn(async () => new Response("", { status })) as unknown as typeof fetch;
    await followPodLog("p", null, (e) => seen.push(e), end.signal, 1);
    expect(seen).toEqual([{ pod: "p", log_state: "refused" }]);
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });
});

describe("costs and load", () => {
  const pod = (o: object) => ({ id: "p", name: "n", desiredStatus: "EXITED", status: "EXITED", ...o }) as unknown as RunpodPod;
  it("knows a volume's price only with its size", () => {
    expect(describePod(pod({ volumeGb: 100 })).storage).toBe(20);
    expect(describePod(pod({})).storage).toBeNull();
  });
  it("tells how long an idle pod has left, and nothing while it is in use or stays on", () => {
    expect(describePod(pod({}), { minutes: 10, idleSeconds: 150, secondsLeft: 450 })).toMatchObject({ idle_stop_minutes: 10, stops_in_minutes: 7.5 });
    expect(describePod(pod({}), { minutes: 10, idleSeconds: 0, secondsLeft: null })).toMatchObject({ idle_stop_minutes: 10, stops_in_minutes: null });
    expect(describePod(pod({}), { minutes: 0, idleSeconds: null, secondsLeft: null })).toMatchObject({ idle_stop_minutes: 0, stops_in_minutes: null, stop_failed: false });
    expect(describePod(pod({}), { minutes: 10, idleSeconds: 1035, secondsLeft: 0, failed: true })).toMatchObject({ stops_in_minutes: 0, stop_failed: true, stop_unsure: null });
    expect(describePod(pod({}), { minutes: 10, idleSeconds: 0, secondsLeft: null, unsure: "never" })).toMatchObject({ idle_stop_minutes: 10, stop_unsure: "never", stop_later_minutes: null });
    expect(describePod(pod({}), { minutes: 10, idleSeconds: 0, secondsLeft: null, unsure: "later", laterMinutes: 120 })).toMatchObject({ stop_unsure: "later", stop_later_minutes: 120 });
  });
  it("shows the busiest card", () => {
    const gpus = [{ gpuUtilPercent: 12, memoryUtilPercent: 30 }, { gpuUtilPercent: 97.4, memoryUtilPercent: null }];
    expect(describePod(pod({ runtime: { gpus } }))).toMatchObject({ gpu_use: 97, gpu_memory: 30 });
    expect(describePod(pod({ runtime: { gpus: [] } })).gpu_use).toBeNull();
  });
});
