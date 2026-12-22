import type { ServerResponse } from "node:http";
import type { Readable, Writable } from "node:stream";

/** Private control plane for a parent that owns the orchestrator's pipes.
 * No socket, panel RPC, MCP tool or PID lookup can request this shutdown. */
export class StopAdmission {
  private active = 0;
  private revision = 0;
  private sealed = false;

  get stopping(): boolean { return this.sealed; }
  get pending(): boolean { return this.active > 0; }
  get epoch(): number { return this.revision; }

  /** Count even a short-lived operation that finishes during a queue check.
   * It might have queued a render after the server took its snapshot. */
  noteWork(): void { this.revision++; }

  begin(): () => void {
    if (this.sealed) throw new Error("The orchestrator is stopping");
    this.noteWork();
    this.active++;
    let done = false;
    return () => {
      if (done) return;
      done = true;
      this.active--;
    };
  }

  /** GET streams are idle client attachments. A POST can dispatch work. */
  admitHttp(method: string | undefined, res: ServerResponse): boolean {
    if (this.sealed) {
      res.writeHead(503, { "content-type": "application/json", connection: "close" });
      res.end(JSON.stringify({ error: "orchestrator_stopping" }));
      return false;
    }
    if (method === "POST") {
      const done = this.begin();
      res.once("finish", done);
      res.once("close", done);
    }
    return true;
  }

  seal(): void { this.sealed = true; }
}

export interface StopControlDeps {
  admission: StopAdmission;
  blockers: () => string[];
  targetGeneration: () => number;
  queue: (signal: AbortSignal) => Promise<{ queue_running: unknown[]; queue_pending: unknown[] }>;
  teardown: () => Promise<void>;
  observeChildren?: () => Promise<() => Promise<boolean>>;
  timeoutMs?: number;
  teardownTimeoutMs?: number;
}

export type StopDecision =
  | { status: "refused"; reasons: string[] }
  | { status: "stopped" }
  | { status: "failed"; reasons: string[] };

export function createGuardedStop(deps: StopControlDeps): () => Promise<StopDecision> {
  const gate = deps.admission;
  let checking = false;
  const refuse = (...reasons: string[]): StopDecision => ({ status: "refused", reasons });
  const inspect = () => {
    const reasons = deps.blockers();
    if (gate.pending) reasons.push("request_in_progress");
    return reasons;
  };
  return async () => {
    if (gate.stopping) return refuse("already_stopping");
    if (checking) return refuse("check_in_progress");
    checking = true;
    try {
      const before = inspect();
      if (before.length) return refuse(...before);
      const revision = gate.epoch;
      const target = deps.targetGeneration();
      let childrenExited: (() => Promise<boolean>) | undefined;
      if (deps.observeChildren) {
        try { childrenExited = await deps.observeChildren(); }
        catch { return refuse("children_unverified"); }
        if (revision !== gate.epoch) return refuse("work_arrived");
      }
      // A quiet WebSocket can mean a lost connection. Read a real queue.
      const timeout = AbortSignal.timeout(deps.timeoutMs ?? 5000);
      try {
        const state = await Promise.race([
          deps.queue(timeout),
          new Promise<never>((_, reject) => {
            timeout.addEventListener("abort", () => reject(timeout.reason), { once: true });
          }),
        ]);
        if (!Array.isArray(state.queue_running) || !Array.isArray(state.queue_pending))
          return refuse("queue_unverified");
        if (state.queue_running.length || state.queue_pending.length)
          return refuse("comfyui_queue_busy");
      } catch {
        return refuse("queue_unverified");
      }
      if (target !== deps.targetGeneration()) return refuse("target_changed");
      const after = inspect();
      if (after.length) return refuse(...after);
      if (revision !== gate.epoch) return refuse("work_arrived");
      // No await from the second snapshot to the admission fence. A refusal
      // leaves all connections and normal message delivery untouched.
      gate.seal();
      // A provider can hang during close. A terminal failure is different
      // from a refusal: admission is already closed and we must not resume.
      const deadline = AbortSignal.timeout(deps.teardownTimeoutMs ?? 30_000);
      await Promise.race([
        deps.teardown(),
        new Promise<never>((_, reject) => {
          deadline.addEventListener("abort", () => reject(deadline.reason), { once: true });
        }),
      ]);
      if (childrenExited && !(await childrenExited())) {
        return { status: "failed", reasons: ["children_still_running"] };
      }
      return { status: "stopped" };
    } catch {
      return gate.stopping ? { status: "failed", reasons: ["teardown_failed"] } : refuse("state_unverified");
    } finally {
      checking = false;
    }
  };
}

const MAX_REQUEST_BYTES = 1024;
type ControlPipes = { input: Readable; output: Writable; exit: (code: number) => void };

/** The launching process owns stdin. EOF, malformed or unterminated input
 * never imply a stop. Keep framing bounded even for a pipe with no newline. */
export function serveStopControl(
  deps: StopControlDeps,
  port: number,
  pipes: ControlPipes = { input: process.stdin, output: process.stdout, exit: code => process.exit(code) },
): void {
  const { input, output, exit } = pipes;
  const stop = createGuardedStop(deps);
  let outputLost = false;
  const write = (reply: Record<string, unknown>, exitCode?: number) => {
    const finish = () => { if (exitCode !== undefined) exit(exitCode); };
    if (outputLost || output.destroyed) return finish();
    output.write(JSON.stringify({ type: "orchestrator_control", pid: process.pid, ...reply }) + "\n", finish);
  };
  const invalid = () => write({ status: "refused", reasons: ["invalid_request"] });
  function onLine(line: Buffer) {
    if (deps.admission.stopping) return;
    let req: unknown;
    try { req = JSON.parse(line.toString("utf8")); } catch { return invalid(); }
    if (!req || typeof req !== "object" || Array.isArray(req)) return invalid();
    const { action, id } = req as Record<string, unknown>;
    if (action !== "stop" || Object.keys(req).some(k => k !== "action" && k !== "id") ||
        (id !== undefined && (typeof id !== "string" || !/^[\w.:-]{1,96}$/.test(id)))) return invalid();
    void stop().then(result => {
      if (result.status === "refused") {
        write({ id, ...result });
        return;
      }
      input.pause();
      write({ id, ...result }, result.status === "stopped" ? 0 : 1);
    });
  }
  let partial = Buffer.alloc(0);
  let oversized = false;
  input.on("data", (value: Buffer | string) => {
    const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value);
    let pos = 0;
    while (pos < chunk.length) {
      const nl = chunk.indexOf(10, pos);
      const end = nl === -1 ? chunk.length : nl;
      if (partial.length + end - pos > MAX_REQUEST_BYTES) oversized = true;
      if (!oversized) partial = Buffer.concat([partial, chunk.subarray(pos, end)]);
      if (nl === -1) break;
      if (oversized) invalid();
      else onLine(partial);
      partial = Buffer.alloc(0);
      oversized = false;
      pos = nl + 1;
    }
  });
  input.on("error", () => input.pause());
  output.on("error", () => { outputLost = true; input.pause(); });
  write({ status: "ready", port });
}
