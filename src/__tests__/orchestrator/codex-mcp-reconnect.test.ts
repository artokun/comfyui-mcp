// #1524 — Codex lane. After panel_restart_comfyui the session resumes with the
// generic comfyui gateway and NO mcp__panel__* entries in ALL_TOOLS.
// tools.mcp__panel__panel_set_todo then throws TypeError: is not a function.
//
// Claude got reconnectMcpServer() in #1681. Codex's control plane is different:
// mcpServerStatus/list to see the drop, config/mcpServer/reload to re-init
// (applied on the NEXT turn). Codex does not auto-reconnect HTTP MCP
// (openai/codex#11489); stdio comfyui is respawned by the client, panel is not.
//
// These tests drive the live CodexBackend.run() path with a fake app-server
// client, same seam as the code-mode host-retry suite.

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { waitFor } from "../helpers/wait-for.js";
import type { AgentEvent } from "../../orchestrator/agent-backend.js";
import { QUEUE_BUSY_READ_TOOLS } from "../../services/panel-graph-cmd-tools.js";

vi.mock("../../utils/logger.js", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

type BackendModule = typeof import("../../orchestrator/codex-backend.js");
type Backend = InstanceType<BackendModule["CodexBackend"]>;

let CodexBackend: BackendModule["CodexBackend"];
let PANEL_OUTER_TRANSPORT_RETRY_SAFE_TOOLS: BackendModule["PANEL_OUTER_TRANSPORT_RETRY_SAFE_TOOLS"];
let PANEL_OUTER_TRANSPORT_RETRY_ARM_TOOLS: BackendModule["PANEL_OUTER_TRANSPORT_RETRY_ARM_TOOLS"];

beforeAll(async () => {
  vi.resetModules();
  ({
    CodexBackend,
    PANEL_OUTER_TRANSPORT_RETRY_SAFE_TOOLS,
    PANEL_OUTER_TRANSPORT_RETRY_ARM_TOOLS,
  } = await import("../../orchestrator/codex-backend.js"));
});

afterAll(() => vi.unstubAllEnvs());

/** Live `mcpServerStatus/list` tools field is a name→schema map, not an array. */
const CACHED_PANEL_TOOLS = { panel_graph_outline: {}, panel_set_todo: {} };
const PANEL_UP = [
  { name: "comfyui", runtimeStatus: "connected", tools: { list_tools: {}, call_tool: {} } },
  { name: "panel", runtimeStatus: "connected", tools: CACHED_PANEL_TOOLS },
];
/** Dropped HTTP panel: runtimeStatus failed, tools inventory still cached. */
const PANEL_GONE = [
  { name: "comfyui", runtimeStatus: "connected", tools: { list_tools: {}, call_tool: {} } },
  { name: "panel", runtimeStatus: "failed", tools: CACHED_PANEL_TOOLS },
];
const PANEL_MCP_URL = "http://127.0.0.1:9198/orchestrator%3A%3Acodex";
const MCP_SERVERS = {
  comfyui: { transport: "stdio" as const, command: "node", args: ["mcp.js"] },
  panel: { transport: "http" as const, url: PANEL_MCP_URL },
};
const MCP_SERVERS_WITH_UNRELATED_HTTP = {
  ...MCP_SERVERS,
  unrelated: { transport: "http" as const, url: "http://127.0.0.1:9198/unrelated" },
};
const MCP_SERVERS_WITH_UNRELATED_HTTP_UP = [
  ...PANEL_UP,
  { name: "unrelated", runtimeStatus: "connected", tools: { unrelated_tool: {} } },
];
const WORKER_TRANSPORT_FAILURE =
  "Transport send error: WorkerTransport<StreamableHttpClientWorker<...>> error: " +
  "HTTP request failed sending request to http://127.0.0.1:9198/orchestrator%3A%3Acodex";
const MUTATION_WORKER_TRANSPORT_FAILURE = `${WORKER_TRANSPORT_FAILURE} (mutation item)`;
// The exact wrapper reported by panel_save_workflow -> immediate panel_run on
// the affected EventNotificationTransport path. It is an outer HTTP-MCP client
// failure, not a panel tool result; handling it must not retry panel_run.
const EVENT_NOTIFICATION_TRANSPORT_FAILURE =
  "Transport send error: EventNotificationTransport WorkerTransport StreamableHttpClientWorker error: " +
  "Client error: HTTP request failed sending request to http://127.0.0.1:9198/orchestrator::codex";
const UNRELATED_TRANSPORT_FAILURE = EVENT_NOTIFICATION_TRANSPORT_FAILURE.replace(
  "http://127.0.0.1:9198/orchestrator::codex",
  "http://127.0.0.1:9198/unrelated",
);
// Older Codex/MCP combinations scrubbed the WorkerTransport wrapper and used a
// semicolon. This is an outer HTTP-MCP client error, not a UiBridge error from
// inside the panel MCP handler.
const SCRUBBED_TRANSPORT_FAILURE =
  "Transport send error; HTTP request failed sending request to " +
  "http://127.0.0.1:9198/orchestrator::codex";

const noticesOf = (events: AgentEvent[]) =>
  events.filter(
    (e): e is Extract<AgentEvent, { type: "error" }> =>
      e.type === "error" && (e as { sessionNotice?: boolean }).sessionNotice === true,
  );

type Listing =
  | Array<{
      name: string;
      runtimeStatus?: string;
      authStatus?: string;
      tools?: Record<string, unknown> | unknown[];
    }>
  | "throw";

async function waitUntil(pred: () => boolean, timeoutMs = 500): Promise<void> {
  const start = Date.now();
  while (!pred()) {
    if (Date.now() - start > timeoutMs) throw new Error("waitUntil timed out");
    await new Promise((r) => setTimeout(r, 5));
  }
}

interface Drive {
  events: AgentEvent[];
  reloadCalls: number;
  interruptCalls: number;
  polls: number;
  pollParams: unknown[];
  turnStarts: number;
  endTurn(
    kind?:
      | "completed"
      | "worker-transport"
      | "worker-transport-retry"
      | "scrubbed-transport"
      | "event-notification-transport"
      | "unrelated-transport"
      | "panel-read-retry-after-open-workflow-success"
      | "panel-read-retry-outline-success"
      | "panel-read-retry-query-success"
      | "panel-read-retry-find-success"
      | "panel-read-retry-after-run-find-success"
      | "panel-read-retry-enter-mutate-run-find-success"
      | "panel-read-retry-failure"
      | "panel-read-retry-amplified"
      | "panel-read-retry-inactive"
      | "panel-read-retry-interleaved"
      | "panel-read-retry-exit"
      | "panel-read-retry-timeout"
      | "panel-read-retry-cancelled"
      | "panel-mutation-no-retry"
      | "panel-mutation-before-read-no-retry"
      | "panel-read-retry-mutation-error"
      | "panel-unrelated-read-no-retry"
      | "panel-read-no-enter-no-retry"
      | "panel-run-no-retry"
      | "panel-run-worker-transport-no-retry",
  ): Promise<void>;
  releaseInterrupt(): void;
  waitForIdle(): Promise<void>;
  finish(): Promise<void>;
}

function startDrive(opts: {
  listings: Listing[];
  reloadThrows?: boolean;
  holdInterrupt?: boolean;
  requiredMcpTools?: Readonly<Record<string, readonly string[]>>;
  mcpServers?: typeof MCP_SERVERS | typeof MCP_SERVERS_WITH_UNRELATED_HTTP;
}): Drive {
  const listings = [...opts.listings];
  const events: AgentEvent[] = [];
  let polls = 0;
  let reloadCalls = 0;
  let interruptCalls = 0;
  let starts = 0;
  const turnWaiters: Array<() => void> = [];
  let waitingForTurn = false;
  let releaseInterrupt: (() => void) | null = null;
  let resolveExit: (() => void) | null = null;
  const exitPromise = new Promise<void>((resolve) => {
    resolveExit = resolve;
  });

  const client = {
    notificationHandler: null as ((msg: unknown) => void) | null,
    exitError: null as Error | null,
    exitPromise,
    request: vi.fn(async (method: string, params?: unknown) => {
      if (method === "thread/start" || method === "thread/resume") {
        return { thread: { id: "thread-1" }, model: "gpt-5.6-sol" };
      }
      if (method === "model/list") return { data: [{ id: "gpt-5.6-sol", hidden: false }] };
      if (method === "turn/start") {
        starts += 1;
        drive.turnStarts = starts;
        waitingForTurn = true;
        for (const w of turnWaiters.splice(0)) w();
        return { turn: { id: `turn-${starts}` } };
      }
      if (method === "mcpServerStatus/list") {
        // These scripts describe the inventories observed after each turn.
        // Startup discovery has its own timing tests in codex-catalog-resume.
        if (starts === 0) return { data: PANEL_UP, nextCursor: null };
        polls += 1;
        drive.polls = polls;
        drive.pollParams.push(params);
        if (listings.length === 0) throw new Error("no listing scripted");
        const next = listings.length > 1 ? listings.shift()! : listings[0];
        if (next === "throw") throw new Error("mcpServerStatus/list unavailable");
        return { data: next, nextCursor: null };
      }
      if (method === "config/mcpServer/reload") {
        reloadCalls += 1;
        drive.reloadCalls = reloadCalls;
        if (opts.reloadThrows) throw new Error("unknown method config/mcpServer/reload");
        return {};
      }
      if (method === "turn/interrupt") {
        interruptCalls += 1;
        drive.interruptCalls = interruptCalls;
        if (opts.holdInterrupt) {
          await new Promise<void>((resolve) => {
            releaseInterrupt = resolve;
          });
        }
        return {};
      }
      throw new Error(`unexpected request: ${method}`);
    }),
    close: vi.fn(async () => {}),
  };

  const turns: Array<{ text: string }> = [];
  let turnResolve: (() => void) | null = null;
  let finished = false;
  let idle = false;
  async function* channel() {
    for (;;) {
      idle = false;
      while (turns.length) yield turns.shift()!;
      if (finished) return;
      idle = true;
      await new Promise<void>((resolve) => {
        turnResolve = resolve;
      });
    }
  }

  const backend: Backend = new CodexBackend({
    model: "gpt-5.6-sol",
    mcpServers: opts.mcpServers ?? MCP_SERVERS,
    requiredMcpTools: opts.requiredMcpTools,
  });
  Object.assign(backend, { client, liveCatalog: [{ id: "gpt-5.6-sol", supportsEffort: true }] });

  const done = (async () => {
    for await (const ev of backend.run({ channel: channel() })) events.push(ev);
  })();

  const drive: Drive = {
    events,
    reloadCalls: 0,
    interruptCalls: 0,
    polls: 0,
    pollParams: [],
    turnStarts: 0,
    async endTurn(kind = "completed") {
      await waitFor(() => expect(events.some((e) => e.type === "session")).toBe(true));
      idle = false;
      turns.push({ text: "continue" });
      turnResolve?.();
      turnResolve = null;
      if (!waitingForTurn) {
        await new Promise<void>((resolve) => turnWaiters.push(resolve));
      }
      await waitUntil(() => waitingForTurn && starts > 0);
      waitingForTurn = false;
      const turnId = `turn-${starts}`;
      if (
        kind.startsWith("panel-read-retry-") ||
        kind === "panel-mutation-no-retry" ||
        kind === "panel-mutation-before-read-no-retry" ||
        kind === "panel-read-retry-mutation-error" ||
        kind === "panel-unrelated-read-no-retry" ||
        kind === "panel-read-no-enter-no-retry" ||
        kind === "panel-run-no-retry" ||
        kind === "panel-run-worker-transport-no-retry"
      ) {
        const notify = (method: string, params: Record<string, unknown>) =>
          client.notificationHandler?.({ method, params: { threadId: "thread-1", turnId, ...params } });
        const enter = { type: "mcpToolCall", id: "enter-1", server: "panel", tool: "panel_enter_subgraph" };
        const openWorkflow = {
          type: "mcpToolCall",
          id: "open-workflow-1",
          server: "panel",
          tool: "panel_open_workflow",
        };
        if (
          kind !== "panel-read-no-enter-no-retry" &&
          kind !== "panel-read-retry-after-open-workflow-success" &&
          kind !== "panel-read-retry-after-run-find-success" &&
          kind !== "panel-run-no-retry" &&
          kind !== "panel-run-worker-transport-no-retry"
        ) {
          notify("item/started", { item: enter });
          notify("item/completed", { item: { ...enter, status: "completed" } });
        }
        if (kind === "panel-read-retry-after-open-workflow-success") {
          notify("item/started", { item: openWorkflow });
          notify("item/completed", { item: { ...openWorkflow, status: "completed" } });
        }
        if (kind === "panel-mutation-no-retry") {
          const mutation = { type: "mcpToolCall", id: "mutation-1", server: "panel", tool: "panel_set_property" };
          notify("item/started", { item: mutation });
          notify("error", {
            itemId: mutation.id,
            error: { message: WORKER_TRANSPORT_FAILURE },
            willRetry: true,
          });
        } else if (kind === "panel-mutation-before-read-no-retry") {
          const mutation = { type: "mcpToolCall", id: "mutation-1", server: "panel", tool: "panel_set_property" };
          const read = { type: "mcpToolCall", id: "read-1", server: "panel", tool: "panel_graph_outline" };
          notify("item/started", { item: mutation });
          notify("item/started", { item: read });
          notify("error", {
            itemId: read.id,
            error: { message: WORKER_TRANSPORT_FAILURE },
            willRetry: true,
          });
        } else if (kind === "panel-read-retry-mutation-error") {
          const read = { type: "mcpToolCall", id: "read-1", server: "panel", tool: "panel_graph_outline" };
          const mutation = { type: "mcpToolCall", id: "mutation-1", server: "panel", tool: "panel_set_property" };
          notify("item/started", { item: read });
          notify("item/started", { item: mutation });
          notify("error", {
            itemId: read.id,
            error: { message: WORKER_TRANSPORT_FAILURE },
            willRetry: true,
          });
          notify("error", {
            itemId: mutation.id,
            error: { message: MUTATION_WORKER_TRANSPORT_FAILURE },
            willRetry: true,
          });
        } else if (kind === "panel-unrelated-read-no-retry") {
          const unrelated = { type: "mcpToolCall", id: "unrelated-1", server: "panel", tool: "panel_view_selected" };
          notify("item/started", { item: unrelated });
          notify("error", {
            itemId: unrelated.id,
            error: { message: WORKER_TRANSPORT_FAILURE },
            willRetry: true,
          });
        } else if (
          kind === "panel-run-no-retry" ||
          kind === "panel-run-worker-transport-no-retry"
        ) {
          const run = { type: "mcpToolCall", id: "run-1", server: "panel", tool: "panel_run" };
          notify("item/started", { item: run });
          notify("error", {
            itemId: run.id,
            error: {
              message:
                kind === "panel-run-no-retry"
                  ? EVENT_NOTIFICATION_TRANSPORT_FAILURE
                  : WORKER_TRANSPORT_FAILURE,
            },
            willRetry: true,
          });
        } else if (
          kind === "panel-read-retry-after-run-find-success" ||
          kind === "panel-read-retry-enter-mutate-run-find-success"
        ) {
          const mutation = { type: "mcpToolCall", id: "mutation-1", server: "panel", tool: "panel_set_widget" };
          const run = { type: "mcpToolCall", id: "run-1", server: "panel", tool: "panel_run" };
          const read = { type: "mcpToolCall", id: "read-1", server: "panel", tool: "panel_find_nodes" };
          notify("item/started", { item: mutation });
          notify("item/completed", { item: { ...mutation, status: "completed" } });
          notify("item/started", { item: run });
          notify("item/completed", { item: { ...run, status: "completed" } });
          notify("item/started", { item: read });
          notify("error", {
            itemId: read.id,
            error: { message: EVENT_NOTIFICATION_TRANSPORT_FAILURE },
            willRetry: true,
          });
          notify("item/completed", { item: { ...read, status: "completed" } });
          notify("turn/completed", { turn: { id: turnId, status: "completed" } });
        } else {
          const readTool =
            kind === "panel-read-retry-query-success"
              ? "panel_query_graph"
              : kind === "panel-read-retry-find-success"
                ? "panel_find_nodes"
                : "panel_graph_outline";
          const transportFailure =
            kind === "panel-read-retry-find-success"
              ? EVENT_NOTIFICATION_TRANSPORT_FAILURE
              : WORKER_TRANSPORT_FAILURE;
          const read = { type: "mcpToolCall", id: "read-1", server: "panel", tool: readTool };
          notify("item/started", { item: read });
          if (kind === "panel-read-retry-interleaved") {
            const mutation = { type: "mcpToolCall", id: "mutation-1", server: "panel", tool: "panel_set_property" };
            notify("item/started", { item: mutation });
            notify("error", {
              itemId: read.id,
              error: { message: WORKER_TRANSPORT_FAILURE },
              willRetry: true,
            });
            // The mutation's late completion must not satisfy the read retry.
            notify("item/completed", { item: { ...mutation, status: "completed" } });
            notify("item/completed", { item: { ...read, status: "completed" } });
            notify("turn/completed", { turn: { id: turnId, status: "completed" } });
          } else {
            if (kind === "panel-read-retry-inactive") client.exitError = new Error("app-server connection closed");
            notify("error", {
              itemId: read.id,
              error: { message: transportFailure },
              willRetry: true,
            });
            if (
              kind === "panel-read-retry-after-open-workflow-success" ||
              kind === "panel-read-retry-outline-success" ||
              kind === "panel-read-retry-query-success" ||
              kind === "panel-read-retry-find-success"
            ) {
              notify("item/completed", { item: { ...read, status: "completed" } });
              notify("turn/completed", { turn: { id: turnId, status: "completed" } });
            } else if (kind === "panel-read-retry-failure") {
              notify("error", {
                itemId: read.id,
                error: { message: WORKER_TRANSPORT_FAILURE + " (retry failed)" },
                willRetry: false,
              });
            } else if (kind === "panel-read-retry-amplified") {
              // A second willRetry signal must not arm a third attempt. The
              // backend fences the still-live turn and interrupts it once.
              notify("error", {
                itemId: read.id,
                error: { message: WORKER_TRANSPORT_FAILURE + " (retry failed)" },
                willRetry: true,
              });
            } else if (kind === "panel-read-retry-exit") {
              client.exitError = new Error("app-server connection closed during read retry");
              resolveExit?.();
            } else if (kind === "panel-read-retry-timeout") {
              await backend.interrupt();
            } else if (kind === "panel-read-retry-cancelled") {
              await backend.interrupt();
              notify("turn/completed", { turn: { id: turnId, status: "interrupted" } });
            }
          }
        }
        if (kind === "panel-read-retry-timeout") {
          await waitFor(() => expect(events.some((event) => event.type === "result")).toBe(true));
        } else {
          await waitFor(() => expect(idle).toBe(true));
        }
      } else if (
        kind === "worker-transport" ||
        kind === "worker-transport-retry" ||
        kind === "scrubbed-transport" ||
        kind === "event-notification-transport" ||
        kind === "unrelated-transport"
      ) {
        client.notificationHandler?.({
          method: "error",
          params: {
            threadId: "thread-1",
            turnId,
            error: {
              message:
                kind === "scrubbed-transport"
                  ? SCRUBBED_TRANSPORT_FAILURE
                  : kind === "event-notification-transport"
                    ? EVENT_NOTIFICATION_TRANSPORT_FAILURE
                    : kind === "unrelated-transport"
                      ? UNRELATED_TRANSPORT_FAILURE
                      : WORKER_TRANSPORT_FAILURE,
            },
            willRetry: kind === "worker-transport-retry",
          },
        });
        if (kind === "worker-transport-retry") {
          // Codex may still complete/retry the original turn after a
          // willRetry:true notification. The backend must fence this late
          // completion before it emits the local terminal error.
          client.notificationHandler?.({
            method: "turn/completed",
            params: { threadId: "thread-1", turn: { id: turnId, status: "completed" } },
          });
          return;
        }
      } else {
        client.notificationHandler?.({
          method: "turn/completed",
          params: { threadId: "thread-1", turn: { id: turnId, status: "completed" } },
        });
      }
      // The MCP watch runs AFTER the turn result, before the run loop waits
      // for the next channel item. Idle is the barrier that it finished.
      if (kind !== "panel-read-retry-timeout") await waitFor(() => expect(idle).toBe(true));
    },
    releaseInterrupt() {
      releaseInterrupt?.();
      releaseInterrupt = null;
    },
    async waitForIdle() {
      await waitFor(() => expect(idle).toBe(true));
    },
    async finish() {
      finished = true;
      turnResolve?.();
      await done;
    },
  };
  return drive;
}

describe("Codex mid-session MCP drop reconnects panel tools (#1524)", () => {
  it("pins the outer transport retry allowlist and arming tools (#2395)", () => {
    expect([...PANEL_OUTER_TRANSPORT_RETRY_SAFE_TOOLS].sort()).toEqual(
      [...QUEUE_BUSY_READ_TOOLS].sort(),
    );
    expect([...PANEL_OUTER_TRANSPORT_RETRY_ARM_TOOLS]).toEqual([
      "panel_enter_subgraph",
      "panel_open_workflow",
      "panel_run",
    ]);
  });

  it("retries a live panel_graph_outline once after panel_open_workflow (#2286)", async () => {
    const drive = startDrive({ listings: [PANEL_UP] });
    await drive.endTurn("panel-read-retry-after-open-workflow-success");

    expect(drive.reloadCalls).toBe(0);
    expect(drive.interruptCalls).toBe(0);
    expect(drive.events.filter((e) => e.type === "result")).toHaveLength(1);
    expect(
      drive.events.filter(
        (e) => e.type === "error" && !(e as { sessionNotice?: boolean }).sessionNotice,
      ),
    ).toHaveLength(0);

    await drive.finish();
  });

  it("retries a live panel_graph_outline once after panel_enter_subgraph (#2395)", async () => {
    const drive = startDrive({ listings: [PANEL_UP] });
    await drive.endTurn("panel-read-retry-outline-success");

    expect(drive.reloadCalls).toBe(0);
    expect(drive.interruptCalls).toBe(0);
    expect(
      drive.events.filter(
        (e) => e.type === "error" && !(e as { sessionNotice?: boolean }).sessionNotice,
      ),
    ).toHaveLength(0);
    expect(drive.events.filter((e) => e.type === "result")).toHaveLength(1);

    await drive.finish();
  });

  it("retries a live panel_query_graph once after panel_enter_subgraph (#2395)", async () => {
    const drive = startDrive({ listings: [PANEL_UP] });
    await drive.endTurn("panel-read-retry-query-success");

    expect(drive.reloadCalls).toBe(0);
    expect(drive.interruptCalls).toBe(0);
    expect(drive.events.filter((e) => e.type === "result")).toHaveLength(1);
    expect(
      drive.events.filter(
        (e) => e.type === "error" && !(e as { sessionNotice?: boolean }).sessionNotice,
      ),
    ).toHaveLength(0);

    await drive.finish();
  });

  it("retries a live panel_find_nodes once after panel_enter_subgraph (#2395)", async () => {
    const drive = startDrive({ listings: [PANEL_UP] });
    await drive.endTurn("panel-read-retry-find-success");

    expect(drive.reloadCalls).toBe(0);
    expect(drive.interruptCalls).toBe(0);
    expect(drive.events.filter((e) => e.type === "result")).toHaveLength(1);
    expect(
      drive.events.filter(
        (e) => e.type === "error" && !(e as { sessionNotice?: boolean }).sessionNotice,
      ),
    ).toHaveLength(0);

    await drive.finish();
  });

  it("retries panel_find_nodes once after mutations and a completed panel_run (#2395)", async () => {
    const drive = startDrive({ listings: [PANEL_UP] });
    await drive.endTurn("panel-read-retry-after-run-find-success");

    expect(drive.reloadCalls).toBe(0);
    expect(drive.interruptCalls).toBe(0);
    expect(drive.events.filter((e) => e.type === "result")).toHaveLength(1);
    expect(
      drive.events.filter(
        (e) => e.type === "error" && !(e as { sessionNotice?: boolean }).sessionNotice,
      ),
    ).toHaveLength(0);

    await drive.finish();
  });

  it("re-arms the read retry after enter is invalidated by mutations then panel_run (#2395)", async () => {
    const drive = startDrive({ listings: [PANEL_UP] });
    await drive.endTurn("panel-read-retry-enter-mutate-run-find-success");

    expect(drive.reloadCalls).toBe(0);
    expect(drive.interruptCalls).toBe(0);
    expect(drive.events.filter((e) => e.type === "result")).toHaveLength(1);
    expect(
      drive.events.filter(
        (e) => e.type === "error" && !(e as { sessionNotice?: boolean }).sessionNotice,
      ),
    ).toHaveLength(0);

    await drive.finish();
  });

  it("preserves the first read transport error when the one retry fails (#2395)", async () => {
    const drive = startDrive({ listings: [PANEL_UP] });
    await drive.endTurn("panel-read-retry-failure");

    const failures = drive.events.filter(
      (e): e is Extract<AgentEvent, { type: "error" }> =>
        e.type === "error" && !(e as { sessionNotice?: boolean }).sessionNotice,
    );
    expect(failures).toHaveLength(1);
    expect(failures[0].message).toContain(WORKER_TRANSPORT_FAILURE);
    expect(failures[0].message).toMatch(/retried this read once/i);
    expect(drive.reloadCalls).toBe(1);
    expect(drive.interruptCalls).toBe(0);

    await drive.finish();
  });

  it("does not amplify a repeated retry signal or retry when the app-server is inactive (#2395)", async () => {
    const amplified = startDrive({ listings: [PANEL_UP] });
    await amplified.endTurn("panel-read-retry-amplified");
    expect(amplified.interruptCalls).toBe(1);
    expect(amplified.reloadCalls).toBe(1);
    expect(amplified.events.filter((e) => e.type === "result")).toHaveLength(1);
    expect(
      amplified.events.filter(
        (e) => e.type === "error" && !(e as { sessionNotice?: boolean }).sessionNotice,
      ),
    ).toHaveLength(1);
    await amplified.finish();

    const inactive = startDrive({ listings: [PANEL_UP] });
    await inactive.endTurn("panel-read-retry-inactive");
    expect(inactive.interruptCalls).toBe(1);
    expect(inactive.reloadCalls).toBe(1);
    expect(inactive.events.filter((e) => e.type === "result")).toHaveLength(1);
    await inactive.finish();
  });

  it("correlates a read retry across parallel and late panel items (#2395)", async () => {
    const drive = startDrive({ listings: [PANEL_UP] });
    await drive.endTurn("panel-read-retry-interleaved");

    expect(drive.reloadCalls).toBe(0);
    expect(drive.interruptCalls).toBe(0);
    expect(drive.events.filter((e) => e.type === "result")).toHaveLength(1);
    expect(
      drive.events.filter(
        (e) => e.type === "error" && !(e as { sessionNotice?: boolean }).sessionNotice,
      ),
    ).toHaveLength(0);

    await drive.finish();
  });

  it("preserves the original read transport error when the app-server exits during retry (#2395)", async () => {
    const drive = startDrive({ listings: [PANEL_UP] });
    await drive.endTurn("panel-read-retry-exit");

    const failures = drive.events.filter(
      (e): e is Extract<AgentEvent, { type: "error" }> =>
        e.type === "error" && !(e as { sessionNotice?: boolean }).sessionNotice,
    );
    expect(failures).toHaveLength(1);
    expect(failures[0].message).toContain(WORKER_TRANSPORT_FAILURE);
    expect(failures[0].message).toMatch(/retried this read once/i);
    expect(failures[0].message).not.toMatch(/app-server connection closed during read retry/i);
    expect(drive.reloadCalls).toBe(1);
    expect(drive.interruptCalls).toBe(0);

    await drive.finish();
  });

  it("keeps cancellation semantics while a panel read retry is pending (#2395)", async () => {
    const drive = startDrive({ listings: [PANEL_UP] });
    await drive.endTurn("panel-read-retry-cancelled");

    expect(drive.interruptCalls).toBe(1);
    expect(drive.events.filter((e) => e.type === "result")).toContainEqual(
      expect.objectContaining({ type: "result", ok: false, subtype: "interrupted" }),
    );
    expect(
      drive.events.filter(
        (e) => e.type === "error" && !(e as { sessionNotice?: boolean }).sessionNotice,
      ),
    ).toHaveLength(0);

    await drive.finish();
  });

  it("keeps timeout cancellation semantics while a panel read retry is pending (#2395)", async () => {
    const drive = startDrive({ listings: [PANEL_UP], holdInterrupt: true });
    await drive.endTurn("panel-read-retry-timeout");

    expect(drive.interruptCalls).toBe(1);
    expect(drive.events.filter((e) => e.type === "result")).toContainEqual(
      expect.objectContaining({ type: "result", ok: true, subtype: "interrupted" }),
    );
    expect(
      drive.events.filter(
        (e) => e.type === "error" && !(e as { sessionNotice?: boolean }).sessionNotice,
      ),
    ).toHaveLength(0);

    await drive.finish();
  });

  it("does not retry a mutating panel tool after a transport failure (#2395)", async () => {
    const drive = startDrive({ listings: [PANEL_UP] });
    await drive.endTurn("panel-mutation-no-retry");

    expect(drive.interruptCalls).toBe(1);
    expect(drive.reloadCalls).toBe(1);
    expect(drive.events.filter((e) => e.type === "result")).toHaveLength(1);
    expect(
      drive.events.filter(
        (e) => e.type === "error" && !(e as { sessionNotice?: boolean }).sessionNotice,
      ),
    ).toHaveLength(1);

    await drive.finish();
  });

  it("invalidates the enter lifecycle when a mutation starts before the read (#2395)", async () => {
    const drive = startDrive({ listings: [PANEL_UP] });
    await drive.endTurn("panel-mutation-before-read-no-retry");

    const failures = drive.events.filter(
      (e): e is Extract<AgentEvent, { type: "error" }> =>
        e.type === "error" && !(e as { sessionNotice?: boolean }).sessionNotice,
    );
    expect(failures).toHaveLength(1);
    expect(failures[0].message).toMatch(/did not retry the request/i);
    expect(failures[0].message).not.toMatch(/retried this read once/i);
    expect(drive.interruptCalls).toBe(1);
    expect(drive.reloadCalls).toBe(1);
    expect(drive.events.filter((e) => e.type === "result")).toHaveLength(1);
    await drive.finish();
  });

  it("isolates a distinct mutation transport error from an armed read retry (#2395)", async () => {
    const drive = startDrive({ listings: [PANEL_UP] });
    await drive.endTurn("panel-read-retry-mutation-error");

    const failures = drive.events.filter(
      (e): e is Extract<AgentEvent, { type: "error" }> =>
        e.type === "error" && !(e as { sessionNotice?: boolean }).sessionNotice,
    );
    expect(failures).toHaveLength(1);
    expect(failures[0].message).toContain(WORKER_TRANSPORT_FAILURE);
    expect(failures[0].message).toContain(MUTATION_WORKER_TRANSPORT_FAILURE);
    expect(failures[0].message).toMatch(/did not retry the request/i);
    expect(failures[0].message).not.toMatch(/retried this read once/i);
    expect(drive.interruptCalls).toBe(1);
    expect(drive.reloadCalls).toBe(1);
    await drive.finish();
  });

  it("does not retry an unrelated panel read after panel_enter_subgraph (#2395)", async () => {
    const drive = startDrive({ listings: [PANEL_UP] });
    await drive.endTurn("panel-unrelated-read-no-retry");

    expect(drive.interruptCalls).toBe(1);
    expect(drive.reloadCalls).toBe(1);
    expect(drive.events.filter((e) => e.type === "result")).toHaveLength(1);
    await drive.finish();
  });

  it("does not retry an allowlisted read outside the panel_enter_subgraph lifecycle (#2395)", async () => {
    const drive = startDrive({ listings: [PANEL_UP] });
    await drive.endTurn("panel-read-no-enter-no-retry");

    expect(drive.interruptCalls).toBe(1);
    expect(drive.reloadCalls).toBe(1);
    expect(drive.events.filter((e) => e.type === "result")).toHaveLength(1);
    await drive.finish();
  });

  it("does not retry a failed panel_run after a transport failure (#2395)", async () => {
    const drive = startDrive({ listings: [PANEL_UP] });
    await drive.endTurn("panel-run-no-retry");

    expect(drive.interruptCalls).toBe(1);
    expect(drive.reloadCalls).toBe(1);
    expect(drive.events.filter((e) => e.type === "result")).toHaveLength(1);
    const failures = drive.events.filter(
      (e): e is Extract<AgentEvent, { type: "error" }> =>
        e.type === "error" && !(e as { sessionNotice?: boolean }).sessionNotice,
    );
    expect(failures).toHaveLength(1);
    expect(failures[0].message).toMatch(/did not retry the request/i);
    expect(failures[0].message).not.toMatch(/retried this read once/i);
    await drive.finish();
  });

  it("keeps the #2120 seed-stamp recovery boundary outside the outer WorkerTransport retry", async () => {
    // panel_run's inner graph_run result is not visible when the Codex HTTP MCP
    // client loses the outer tools/call response. The backend must fence this
    // mutation and reload the control plane, never replaying the whole panel_run.
    const drive = startDrive({ listings: [PANEL_UP] });
    await drive.endTurn("panel-run-worker-transport-no-retry");

    expect(drive.turnStarts).toBe(1);
    expect(drive.interruptCalls).toBe(1);
    expect(drive.reloadCalls).toBe(1);
    expect(drive.events.filter((e) => e.type === "result")).toHaveLength(1);
    const failures = drive.events.filter(
      (e): e is Extract<AgentEvent, { type: "error" }> =>
        e.type === "error" && !(e as { sessionNotice?: boolean }).sessionNotice,
    );
    expect(failures).toHaveLength(1);
    expect(failures[0].outcomeUnknown).toBe(true);
    expect(failures[0].message).toContain(WORKER_TRANSPORT_FAILURE);
    expect(failures[0].message).toMatch(/did not retry the request/i);

    await drive.finish();
  });

  it("a WorkerTransport send failure forces one panel reload without retrying the turn (#1777)", async () => {
    // Codex can report the HTTP send failure while its status inventory still
    // says `panel` is connected. The observed error is the recovery trigger;
    // the reload is control-plane only and must not re-run panel_run.
    const drive = startDrive({ listings: [PANEL_UP] });
    await drive.endTurn("worker-transport");

    expect(drive.reloadCalls).toBe(1);
    expect(drive.turnStarts).toBe(1);
    const failure = drive.events.find(
      (e): e is Extract<AgentEvent, { type: "error" }> =>
        e.type === "error" && !(e as { sessionNotice?: boolean }).sessionNotice,
    );
    expect(failure?.outcomeUnknown).toBe(true);
    expect(failure?.message).toMatch(/did not retry/i);
    expect(failure?.message).toMatch(/outcome as UNKNOWN/i);
    expect(noticesOf(drive.events)).toHaveLength(0);

    await drive.endTurn();
    await drive.finish();
    expect(drive.reloadCalls).toBe(1);
    expect(drive.turnStarts).toBe(2);
    expect(noticesOf(drive.events)).toHaveLength(1);
    expect(noticesOf(drive.events)[0].message).toMatch(/reconnect brought it back/);
  });

  it("recognizes the legacy scrubbed HTTP error without replaying the turn (#2286)", async () => {
    // This form is emitted by the outer Codex HTTP-MCP client. It never reaches
    // panel-mcp-http.ts or panel-tools.ts, so recovery must remain a reload/fence,
    // not an in-handler retry that could replay a mutation.
    const drive = startDrive({ listings: [PANEL_UP] });
    await drive.endTurn("scrubbed-transport");

    expect(drive.reloadCalls).toBe(1);
    expect(drive.turnStarts).toBe(1);
    const failure = drive.events.find(
      (e): e is Extract<AgentEvent, { type: "error" }> =>
        e.type === "error" && !(e as { sessionNotice?: boolean }).sessionNotice,
    );
    expect(failure?.outcomeUnknown).toBe(true);
    expect(failure?.message).toMatch(/did not retry/i);

    await drive.finish();
  });

  it("handles the EventNotificationTransport panel_run failure after a successful save (#2378)", async () => {
    // The reported save -> immediate run sequence loses the outer MCP response
    // before Codex can return a tool result. The wrapper must enter the same
    // bounded reload path as the plain WorkerTransport form; it must not let
    // Codex replay the mutation or claim that the render was not accepted.
    const drive = startDrive({ listings: [PANEL_UP] });
    await drive.endTurn("event-notification-transport");

    expect(drive.reloadCalls).toBe(1);
    expect(drive.turnStarts).toBe(1);
    const failure = drive.events.find(
      (e): e is Extract<AgentEvent, { type: "error" }> =>
        e.type === "error" && !(e as { sessionNotice?: boolean }).sessionNotice,
    );
    expect(failure?.outcomeUnknown).toBe(true);
    expect(failure?.message).toMatch(/did not retry/i);
    expect(failure?.message).toMatch(/outcome as UNKNOWN/i);

    await drive.finish();
  });

  it("does not map an unrelated HTTP MCP transport failure to panel recovery", async () => {
    const drive = startDrive({
      listings: [MCP_SERVERS_WITH_UNRELATED_HTTP_UP],
      mcpServers: MCP_SERVERS_WITH_UNRELATED_HTTP,
    });
    await drive.endTurn("unrelated-transport");

    expect(drive.reloadCalls).toBe(0);
    expect(drive.turnStarts).toBe(1);
    const failure = drive.events.find(
      (e): e is Extract<AgentEvent, { type: "error" }> =>
        e.type === "error" && !(e as { sessionNotice?: boolean }).sessionNotice,
    );
    expect(failure?.outcomeUnknown).not.toBe(true);
    expect(failure?.message).not.toMatch(/local panel MCP connection failed/i);

    await drive.finish();
  });

  it("fences a willRetry WorkerTransport turn before local recovery (#1777)", async () => {
    const drive = startDrive({ listings: [PANEL_UP], holdInterrupt: true });
    await drive.endTurn("worker-transport-retry");

    await waitUntil(() => drive.interruptCalls === 1);
    expect(drive.turnStarts).toBe(1);
    expect(drive.events.filter((e) => e.type === "error")).toHaveLength(0);

    // The app-server's late completion was delivered above, but the fenced
    // turn must remain open locally until turn/interrupt is accepted.
    drive.releaseInterrupt();
    await drive.waitForIdle();

    const failure = drive.events.find(
      (e): e is Extract<AgentEvent, { type: "error" }> =>
        e.type === "error" && !(e as { sessionNotice?: boolean }).sessionNotice,
    );
    expect(failure?.outcomeUnknown).toBe(true);
    expect(failure?.message).toMatch(/active app-server turn was interrupted/i);
    expect(failure?.message).toMatch(/did not retry/i);
    expect(drive.reloadCalls).toBe(1);
    expect(drive.interruptCalls).toBe(1);

    await drive.endTurn();
    await drive.finish();
    expect(drive.turnStarts).toBe(2);
    expect(drive.reloadCalls).toBe(1);
    expect(noticesOf(drive.events)).toHaveLength(1);
    expect(noticesOf(drive.events)[0].message).toMatch(/reconnect brought it back/);
  });

  it("a drop the reload fixes is narrated once, as fixed, on the next turn", async () => {
    // Reload is queued for the NEXT turn. Same-turn is silent; the following
    // poll is the verdict, and that is the only line the user gets.
    const drive = startDrive({ listings: [PANEL_GONE, PANEL_UP] });
    await drive.endTurn();
    expect(drive.reloadCalls).toBe(1);
    expect(drive.pollParams[0]).toMatchObject({
      detail: "toolsAndAuthOnly",
      threadId: "thread-1",
    });
    expect(noticesOf(drive.events)).toHaveLength(0);

    await drive.endTurn();
    await drive.finish();
    expect(drive.reloadCalls).toBe(1);
    const notices = noticesOf(drive.events);
    expect(notices).toHaveLength(1);
    expect(notices[0].message).toContain("panel");
    expect(notices[0].message).toMatch(/reconnect brought it back/);
  });

  it("a drop the reload does NOT fix is reported once — not fought every turn", async () => {
    const drive = startDrive({ listings: [PANEL_GONE] });
    await drive.endTurn();
    await drive.endTurn();
    await drive.endTurn();
    await drive.finish();

    expect(drive.reloadCalls).toBe(1);
    const notices = noticesOf(drive.events);
    expect(notices).toHaveLength(1);
    expect(notices[0].message).toContain("panel");
    expect(notices[0].message).toMatch(/reconnect did not bring it back/);
  });

  it("a healthy listing never reloads", async () => {
    const drive = startDrive({ listings: [PANEL_UP], requiredMcpTools: { comfyui: ["call_tool"] } });
    await drive.endTurn();
    await drive.endTurn();
    await drive.finish();
    expect(drive.reloadCalls).toBe(0);
    expect(noticesOf(drive.events)).toHaveLength(0);
  });

  it("reloads a connected server whose status inventory is a partial catalog", async () => {
    const drive = startDrive({
      listings: [
        [
          // Codex can keep the server runtime marked connected while its
          // independently-built aggregate omits the stable facade wrapper.
          { name: "comfyui", runtimeStatus: "connected", tools: { list_tools: {}, describe_tool: {} } },
          { name: "panel", runtimeStatus: "connected", tools: CACHED_PANEL_TOOLS },
        ],
        PANEL_UP,
      ],
      requiredMcpTools: { comfyui: ["call_tool"] },
    });
    await drive.endTurn();
    expect(drive.reloadCalls).toBe(1);
    expect(noticesOf(drive.events)).toHaveLength(0);

    await drive.endTurn();
    await drive.finish();
    expect(drive.reloadCalls).toBe(1);
    expect(noticesOf(drive.events)).toHaveLength(1);
    expect(noticesOf(drive.events)[0].message).toMatch(/reconnect brought it back/);
  });

  it("does not report partial-catalog recovery when reload omits the inventory", async () => {
    const drive = startDrive({
      listings: [
        [
          { name: "comfyui", runtimeStatus: "connected", tools: { list_tools: {}, describe_tool: {} } },
          { name: "panel", runtimeStatus: "connected", tools: CACHED_PANEL_TOOLS },
        ],
        [
          { name: "comfyui", runtimeStatus: "connected" },
          { name: "panel", runtimeStatus: "connected", tools: CACHED_PANEL_TOOLS },
        ],
        [
          { name: "comfyui", runtimeStatus: "connected", tools: {} },
          { name: "panel", runtimeStatus: "connected", tools: CACHED_PANEL_TOOLS },
        ],
        PANEL_UP,
      ],
      requiredMcpTools: { comfyui: ["call_tool"] },
    });
    await drive.endTurn();
    expect(drive.reloadCalls).toBe(1);
    expect(noticesOf(drive.events)).toHaveLength(0);

    await drive.endTurn();
    expect(drive.reloadCalls).toBe(1);
    expect(noticesOf(drive.events)).toHaveLength(0);

    await drive.endTurn();
    expect(drive.reloadCalls).toBe(1);
    expect(noticesOf(drive.events)).toHaveLength(0);

    await drive.endTurn();
    await drive.finish();
    expect(drive.reloadCalls).toBe(1);
    expect(noticesOf(drive.events)).toHaveLength(1);
    expect(noticesOf(drive.events)[0].message).toMatch(/reconnect brought it back/);
  });

  it("keeps connected absent or empty inventories from triggering a reload", async () => {
    const drive = startDrive({
      listings: [
        [
          { name: "comfyui", runtimeStatus: "connected" },
          { name: "panel", runtimeStatus: "connected", tools: CACHED_PANEL_TOOLS },
        ],
        [
          { name: "comfyui", runtimeStatus: "connected", tools: {} },
          { name: "panel", runtimeStatus: "connected", tools: CACHED_PANEL_TOOLS },
        ],
      ],
      requiredMcpTools: { comfyui: ["call_tool"] },
    });
    await drive.endTurn();
    await drive.endTurn();
    await drive.finish();
    expect(drive.reloadCalls).toBe(0);
    expect(noticesOf(drive.events)).toHaveLength(0);
  });

  it("a poll that throws stays silent and never takes the turn down", async () => {
    const drive = startDrive({ listings: ["throw"] });
    await drive.endTurn();
    await drive.finish();
    expect(drive.reloadCalls).toBe(0);
    expect(noticesOf(drive.events)).toHaveLength(0);
    expect(drive.events.some((e) => e.type === "result")).toBe(true);
  });

  it("a reload that throws is reported as unverified, not as a failed reconnect", async () => {
    const drive = startDrive({ listings: [PANEL_GONE], reloadThrows: true });
    await drive.endTurn();
    await drive.finish();
    expect(drive.reloadCalls).toBe(1);
    const notices = noticesOf(drive.events);
    expect(notices).toHaveLength(1);
    expect(notices[0].message).toMatch(/reconnect was attempted/);
    expect(notices[0].message).toMatch(/could not be read back/);
    expect(notices[0].message).not.toMatch(/did not bring it back/);
  });

  it("a second drop after recovery is a new episode, with its own reload", async () => {
    const drive = startDrive({ listings: [PANEL_GONE, PANEL_UP, PANEL_UP, PANEL_GONE] });
    await drive.endTurn(); // drop → queue reload
    await drive.endTurn(); // up → recovered
    await drive.endTurn(); // still up — silent
    await drive.endTurn(); // drop again → queue reload
    await drive.finish();
    expect(drive.reloadCalls).toBe(2);
    const notices = noticesOf(drive.events);
    expect(notices).toHaveLength(1);
    expect(notices[0].message).toMatch(/reconnect brought it back/);
  });

  it("runtimeStatus=failed with omitted tools still reloads", async () => {
    // Deleting the runtimeStatus→failed branch leaves this green if the
    // mapper still keys on empty tools arrays — this fixture has neither.
    const drive = startDrive({
      listings: [
        [
          { name: "comfyui", runtimeStatus: "connected" },
          { name: "panel", runtimeStatus: "failed" },
        ],
      ],
    });
    await drive.endTurn();
    await drive.finish();
    expect(drive.reloadCalls).toBe(1);
    expect(drive.pollParams[0]).toMatchObject({ threadId: "thread-1", detail: "toolsAndAuthOnly" });
  });

  it("runtimeStatus=starting does not reload even with an empty tools map", async () => {
    const drive = startDrive({
      listings: [
        [
          { name: "comfyui", runtimeStatus: "connected", tools: { list_tools: {} } },
          { name: "panel", runtimeStatus: "starting", tools: {} },
        ],
      ],
    });
    await drive.endTurn();
    await drive.finish();
    expect(drive.reloadCalls).toBe(0);
  });

  it("a needs-auth server is reported but never reloaded", async () => {
    const drive = startDrive({
      listings: [
        [
          { name: "comfyui", runtimeStatus: "connected", tools: { list_tools: {} } },
          { name: "panel", runtimeStatus: "authenticationRequired", tools: CACHED_PANEL_TOOLS },
        ],
      ],
    });
    await drive.endTurn();
    await drive.endTurn();
    await drive.finish();
    expect(drive.reloadCalls).toBe(0);
    const notices = noticesOf(drive.events);
    expect(notices).toHaveLength(1);
    expect(notices[0].message).toMatch(/cannot clear this status/);
  });

  it("does not poll when this session was given no MCP servers", async () => {
    const client = {
      notificationHandler: null as ((msg: unknown) => void) | null,
      exitError: null,
      exitPromise: new Promise<void>(() => {}),
      request: vi.fn(async (method: string) => {
        if (method === "thread/start") return { thread: { id: "thread-1" } };
        if (method === "model/list") return { data: [] };
        if (method === "turn/start") return { turn: { id: "turn-1" } };
        throw new Error(`unexpected request: ${method}`);
      }),
      close: vi.fn(async () => {}),
    };
    const backend: Backend = new CodexBackend({ model: "gpt-5.6-sol" });
    Object.assign(backend, { client, liveCatalog: [{ id: "gpt-5.6-sol" }] });
    async function* channel() {
      yield { text: "hello" };
    }
    const iterator = backend.run({ channel: channel() });
    await iterator.next(); // session
    const pending = iterator.next();
    await waitUntil(() => (backend as Backend & { turnId?: string }).turnId === "turn-1");
    client.notificationHandler?.({
      method: "turn/completed",
      params: { threadId: "thread-1", turn: { id: "turn-1", status: "completed" } },
    });
    await pending;
    const rest: unknown[] = [];
    for await (const ev of iterator) rest.push(ev);
    expect(client.request.mock.calls.some((c) => c[0] === "mcpServerStatus/list")).toBe(false);
    expect(client.request.mock.calls.some((c) => c[0] === "config/mcpServer/reload")).toBe(false);
    void rest;
  });
});
