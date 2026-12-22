import { PassThrough } from "node:stream";
import { EventEmitter } from "node:events";
import type { ServerResponse } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { describe, expect, it, vi } from "vitest";
import { waitForChildExit } from "../../orchestrator/stop-windows.js";
import { StopAdmission, createGuardedStop, serveStopControl, type StopControlDeps } from "../../orchestrator/stop-control.js";

const empty = () => ({ queue_running: [], queue_pending: [] });
function fixture(overrides: Partial<StopControlDeps> = {}) {
  const admission = new StopAdmission();
  const teardown = vi.fn(async () => { expect(admission.stopping).toBe(true); });
  const queue = vi.fn(async () => empty());
  const deps: StopControlDeps = {
    admission, teardown, queue, blockers: () => [], targetGeneration: () => 1, ...overrides,
  };
  return { deps, admission, teardown, queue, stop: createGuardedStop(deps) };
}

describe("guarded stop for the owning process (#3021)", () => {
  it("refuses an unverified child snapshot and leaves the running instance usable", async () => {
    const f = fixture({ observeChildren: async () => { throw new Error("unavailable"); } });
    expect(await f.stop()).toEqual({ status: "refused", reasons: ["children_unverified"] });
    expect(f.admission.stopping).toBe(false);
    expect(f.teardown).not.toHaveBeenCalled();
    expect(f.queue).not.toHaveBeenCalled();
  });

  it("rechecks admission after the Windows snapshot before reading the queue", async () => {
    const f = fixture({ observeChildren: async () => {
      f.admission.noteWork();
      return async () => true;
    } });
    expect(await f.stop()).toEqual({ status: "refused", reasons: ["work_arrived"] });
    expect(f.queue).not.toHaveBeenCalled();
    expect(f.teardown).not.toHaveBeenCalled();
  });

  it.each([true, false])("acknowledges only after child teardown has settled (%s)", async exited => {
    const steps: string[] = [];
    const f = fixture({
      observeChildren: async () => {
        steps.push("observe");
        return async () => { steps.push("verify"); return exited; };
      },
      teardown: async () => { steps.push("teardown"); },
    });
    expect(await f.stop()).toEqual(exited ? { status: "stopped" } :
      { status: "failed", reasons: ["children_still_running"] });
    expect(steps).toEqual(["observe", "teardown", "verify"]);
    expect(f.admission.stopping).toBe(true);
  });

  it("waits only for children still present and never signals them", async () => {
    const present = vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(true).mockReturnValue(false);
    expect(await waitForChildExit([9, 12], 500, present)).toBe(true);
    expect(present.mock.calls.map(c => c[0])).toEqual([9, 12, 12]);
    expect(await waitForChildExit([process.pid], 0)).toBe(false);
  });

  it("seals admission before teardown, and never tears down twice", async () => {
    const f = fixture();
    expect(await f.stop()).toEqual({ status: "stopped" });
    expect(() => f.admission.begin()).toThrow("stopping");
    expect(await f.stop()).toEqual({ status: "refused", reasons: ["already_stopping"] });
    expect(f.teardown).toHaveBeenCalledOnce();
  });

  it("keeps all work intact when held mail or an outstanding turn prevents shutdown", async () => {
    const blockers = vi.fn(() => ["held_messages", "undelivered_run"]);
    const f = fixture({ blockers });
    expect(await f.stop()).toEqual({ status: "refused", reasons: blockers() });
    expect(f.queue).not.toHaveBeenCalled();
    expect(f.admission.stopping).toBe(false);
    expect(f.teardown).not.toHaveBeenCalled();
    blockers.mockReturnValue([]);
    expect(await f.stop()).toEqual({ status: "stopped" });
  });

  it.each(["queue_running", "queue_pending"])("refuses nonempty %s even with a quiet WebSocket", async key => {
    const f = fixture({ queue: async () => ({ ...empty(), [key]: [[1, "prompt"]] }) });
    expect(await f.stop()).toEqual({ status: "refused", reasons: ["comfyui_queue_busy"] });
    expect(f.teardown).not.toHaveBeenCalled();
  });

  it("does not interpret a missing, malformed or timed out queue as empty", async () => {
    for (const queue of [
      async () => { throw new Error("unreachable with private data"); },
      async () => ({ queue_running: "not an array", queue_pending: null } as any),
      async () => new Promise<never>(() => {}),
    ]) {
      const f = fixture({ queue, timeoutMs: 15 });
      expect(await f.stop()).toEqual({ status: "refused", reasons: ["queue_unverified"] });
      expect(f.teardown).not.toHaveBeenCalled();
    }
  });

  it("refuses a retarget or a busy second snapshot", async () => {
    let generation = 0;
    const moved = fixture({ targetGeneration: () => generation++ });
    expect(await moved.stop()).toEqual({ status: "refused", reasons: ["target_changed"] });
    const busy = fixture({ blockers: vi.fn().mockReturnValueOnce([]).mockReturnValue(["agent_busy"]) });
    expect(await busy.stop()).toEqual({ status: "refused", reasons: ["agent_busy"] });
    expect(moved.teardown).not.toHaveBeenCalled();
    expect(busy.teardown).not.toHaveBeenCalled();
  });

  it("recognizes a short-lived action while checking and serializes competing stop requests", async () => {
    let resolve!: (v: ReturnType<typeof empty>) => void;
    const f = fixture({ queue: () => new Promise(r => { resolve = r; }) });
    const first = f.stop();
    const done = f.admission.begin();
    done();
    expect(await f.stop()).toEqual({ status: "refused", reasons: ["check_in_progress"] });
    resolve(empty());
    expect(await first).toEqual({ status: "refused", reasons: ["work_arrived"] });
    expect(f.admission.stopping).toBe(false);
    expect(f.teardown).not.toHaveBeenCalled();
  });

  it("protects POSTs until completion, ignores idle GET streams and refuses both once sealed", async () => {
    const f = fixture();
    const response = Object.assign(new EventEmitter(), { writeHead: vi.fn(), end: vi.fn() });
    const res = response as unknown as ServerResponse;
    expect(f.admission.admitHttp("POST", res)).toBe(true);
    expect(await f.stop()).toEqual({ status: "refused", reasons: ["request_in_progress"] });
    res.emit("finish");
    res.emit("close");
    expect(f.admission.admitHttp("GET", res)).toBe(true);
    expect(await f.stop()).toEqual({ status: "stopped" });
    expect(f.admission.admitHttp("POST", res)).toBe(false);
    expect(f.admission.admitHttp("GET", res)).toBe(false);
    expect(response.writeHead).toHaveBeenCalledWith(503, expect.anything());
  });

  it("returns a terminal failure if an idle provider hangs during cleanup", async () => {
    const f = fixture({ teardown: () => new Promise(() => {}), teardownTimeoutMs: 10 });
    expect(await f.stop()).toEqual({ status: "failed", reasons: ["teardown_failed"] });
    expect(f.admission.stopping).toBe(true);
  });

  it("does not claim success when a provider fails to close", async () => {
    const f = fixture({ teardown: async () => { throw new Error("private process details"); } });
    expect(await f.stop()).toEqual({ status: "failed", reasons: ["teardown_failed"] });
    expect(f.admission.stopping).toBe(true);
  });
});

function controller(f: ReturnType<typeof fixture>) {
  const input = new PassThrough();
  const output = new PassThrough();
  const exit = vi.fn();
  const replies: any[] = [];
  output.on("data", b => replies.push(JSON.parse(b.toString())));
  serveStopControl(f.deps, 9199, { input, output, exit });
  return { input, exit, replies };
}

describe("owner pipe framing", () => {
  it("never treats EOF, unsupported actions, oversized lines or a force option as consent", async () => {
    const f = fixture();
    const { input, exit, replies } = controller(f);
    input.write('{"action":"restart"}\n{"action":"stop","force":true}\n');
    input.write('{"action":"stop","id":"bad\\nid"}\n');
    input.write(" ".repeat(2048));
    input.write('{"action":"stop"}\nnot json\n');
    input.end('{"action":"stop"}');
    await delay(10);
    expect(replies[0]).toMatchObject({ type: "orchestrator_control", status: "ready", port: 9199, pid: process.pid });
    expect(replies).toHaveLength(6);
    expect(replies.slice(1).every(r => r.reasons[0] === "invalid_request")).toBe(true);
    expect(f.queue).not.toHaveBeenCalled();
    expect(f.teardown).not.toHaveBeenCalled();
    expect(exit).not.toHaveBeenCalled();
  });

  it("supports split records, a refusal and a successful retry with CRLF", async () => {
    const f = fixture();
    const { input, exit, replies } = controller(f);
    const release = f.admission.begin();
    input.write('{"action":"st');
    input.write('op","id":"one"}\r\n');
    await delay(5);
    expect(replies[1]).toMatchObject({ id: "one", status: "refused" });
    expect(exit).not.toHaveBeenCalled();
    release();
    input.write('{"action":"stop","id":"two"}\r\n');
    await delay(5);
    expect(replies[2]).toMatchObject({ id: "two", status: "stopped" });
    expect(exit).toHaveBeenCalledWith(0);
  });
});
