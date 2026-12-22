import { randomUUID } from "node:crypto";
import { dshPrompt } from "./dsh-images.js";
import { isAbsolute } from "node:path";
import type {
  McpServer,
  SessionConfigOption,
  SessionNotification,
  RequestPermissionRequest,
  RequestPermissionResponse,
} from "@agentclientprotocol/sdk";
import type {
  AgentBackend,
  AgentCapabilities,
  AgentEvent,
  BackendStartOptions,
  ModelChoice,
  NeutralTurn,
} from "./agent-backend.js";
import { discoverDsh, type DshInstallation } from "./dsh-discovery.js";
import type { OfficialDshConnection } from "./dsh-transport.js";
import { turnErrorMessage } from "./dsh-errors.js";

const sessionOwners = new Map<string, DshBackend>();

export type DshMcpSpec =
  | {
      transport: "stdio";
      command: string;
      args?: string[];
      env?: Record<string, string>;
    }
  | { transport: "http"; url: string; headers?: Record<string, string> };

export function dshMcpServers(
  servers: Record<string, DshMcpSpec> = {},
): McpServer[] {
  return Object.entries(servers).map(([name, spec]) => {
    if (spec.transport === "stdio") {
      if (!isAbsolute(spec.command))
        throw new Error(`DSH MCP command must be absolute: ${name}`);
      return {
        name,
        command: spec.command,
        args: spec.args ?? [],
        env: Object.entries(spec.env ?? {}).map(([name, value]) => ({
          name,
          value,
        })),
      };
    }
    const url = new URL(spec.url);
    if (!["http:", "https:"].includes(url.protocol))
      throw new Error("Unsupported DSH MCP transport URL");
    return {
      name,
      type: "http",
      url: url.href,
      headers: Object.entries(spec.headers ?? {}).map(([name, value]) => ({
        name,
        value,
      })),
    };
  });
}

export interface DshBackendDeps {
  cwd?: string;
  comfyuiUrl?: string;
  mcpServers?: Record<string, DshMcpSpec>;
  systemAppend?: string;
  blind?: () => boolean;
  send?: (
    command: Record<string, unknown>,
    timeoutMs?: number,
  ) => Promise<unknown>;
  models?: (models: ModelChoice[], current?: string) => void;
  installation?: DshInstallation;
  connect?: typeof OfficialDshConnection.open;
  catalogProbe?: boolean;
  /** Last model actually advertised by a successful probe on this host. */
  initialRoute?: string;
  notice?: (message: string) => void;
}

/** ComfyUI-owned adapter for the official `dsh --profile acp` process. */
export class DshBackend implements AgentBackend {
  readonly id = "dsh" as const;
  readonly capabilities: AgentCapabilities = {
    persistentChannel: true,
    streamingDeltas: true,
    interruptMidTurn: true,
    forkAtAnchor: false,
    inProcessMcp: false,
    modelEnumeration: true,
    slashCommands: false,
    hooks: false,
    vision: false,
    audio: false,
    turnMarkers: true,
  };
  private connection?: OfficialDshConnection;
  private preparing?: Promise<void>;
  private disposed = false;
  private sessionId?: string;
  private config: SessionConfigOption[] = [];
  private pendingModel?: string;
  private pendingEffort?: string;
  private transportModel?: string;
  private active = false;
  private inTurn = false;
  private selectionTail: Promise<void> = Promise.resolve();
  private metadata?: Promise<void>;
  private firstPrompt = false;
  private turnAbort?: AbortController;
  private readonly approvals = new Map<
    string,
    { name: string; input: string; pending?: boolean }
  >();
  private promptInFlight = false;
  private previewBytes = 0;
  private readonly lifetime = new AbortController();
  private installationHome?: string;
  private leaseKey?: string;
  constructor(private readonly deps: DshBackendDeps = {}) {
    this.transportModel = deps.initialRoute;
  }
  automaticPreviewBytes(): number {
    return this.previewBytes;
  }

  currentModel() {
    const c = this.config.find((c) => c.id === "model");
    return c?.type === "select" ? c.currentValue : undefined;
  }
  currentEffort() {
    const c = this.config.find((c) => c.id === "reasoning_effort");
    return c?.type === "select" ? c.currentValue : undefined;
  }
  private effortOptions(): string[] {
    const c = this.config.find((c) => c.id === "reasoning_effort");
    if (c?.type !== "select") return [];
    return c.options
      .flatMap((o) =>
        "options" in o ? o.options.map((v) => v.value) : [o.value],
      )
      .filter(Boolean); // ACP uses "" for provider default, separate from explicit levels.
  }
  private modelsFromConfig(): ModelChoice[] {
    const c = this.config.find((c) => c.id === "model");
    if (c?.type !== "select") return [];
    const levels = this.effortOptions();
    return c.options
      .flatMap((group) =>
        "options" in group
          ? group.options.map((o) => ({
              id: o.value,
              label: `${group.name} · ${o.name}`,
            }))
          : [{ id: group.value, label: group.name }],
      )
      .map((m) => ({
        ...m,
        ...(m.id === c.currentValue
          ? { supportsEffort: levels.length > 0, supportedEffortLevels: levels }
          : {}),
      }));
  }
  private publishModels() {
    this.deps.models?.(this.modelsFromConfig(), this.currentModel());
  }

  async prepare(): Promise<void> {
    if (this.disposed) throw new Error("DSH backend is closed");
    if (this.deps.catalogProbe && this.modelsFromConfig().length) return;
    return (this.preparing ??= (async () => {
      const installation = this.deps.installation ?? discoverDsh();
      if (!installation)
        throw new Error(
          "DSH CLI was not found on the ComfyUI MCP host. Install DSH or configure COMFYUI_MCP_DSH_BIN.",
        );
      const connect =
        this.deps.connect ??
        (await import("./dsh-transport.js")).OfficialDshConnection.open;
      const c = await connect(
        installation,
        this.transportModel,
        this.permission.bind(this),
        this.lifetime.signal,
      );
      if (this.disposed) {
        await c.close();
        throw new Error("DSH backend closed during startup");
      }
      this.connection = c;
      this.installationHome = installation.home;
      this.capabilities.vision =
        c.info?.agentCapabilities?.promptCapabilities?.image === true;
    })().catch((error) => {
      this.preparing = undefined;
      throw error;
    }));
  }

  async listModels(): Promise<ModelChoice[]> {
    if (this.config.length) return this.modelsFromConfig();
    await (this.metadata ??= (async () => {
      await this.prepare();
      // ACP exposes configuration through a session, unlike Codex model/list.
      // This empty discovery session is reused by this adapter and never prompted.
      try {
        const result = await this.setup(
          this.connection!.rpc.newSession({
            cwd: this.deps.cwd ?? process.cwd(),
            mcpServers: [],
          }),
        );
        await this.setup(
          this.connection!.rpc.closeSession({ sessionId: result.sessionId }),
        );
        this.config = result.configOptions ?? [];
      } finally {
        if (this.deps.catalogProbe) await this.dropConnection();
      }
    })().catch((error) => {
      this.metadata = undefined;
      throw error;
    }));
    const models = this.modelsFromConfig();
    if (!models.length) {
      this.config = [];
      this.metadata = undefined;
    }
    return models;
  }

  setModel(model: string): Promise<void> {
    if (
      this.config.length &&
      !this.modelsFromConfig().some((m) => m.id === model)
    )
      return Promise.reject(
        new Error("DSH model is not in the advertised catalog"),
      );
    this.pendingModel = model;
    return this.serializeSelection(async () => {
      if (!this.sessionId || !this.connection || this.inTurn) return;
      await this.reconnectForModel();
      this.publishModels();
    });
  }
  setEffort(effort: string): Promise<void> {
    this.pendingEffort = effort;
    return this.serializeSelection(async () => {
      if (!this.sessionId || !this.connection || this.inTurn) return;
      await this.applyEffort();
      this.publishModels();
    });
  }
  private serializeSelection(task: () => Promise<void>) {
    const next = this.selectionTail.then(task);
    // unknown-ok: only reset the serialization tail; the caller receives the original rejecting promise below.
    this.selectionTail = next.catch(() => {});
    return next;
  }
  /** Bound control-plane operations only. Rendering can legitimately take hours. */
  private async setup<T>(operation: Promise<T>): Promise<T> {
    const connection = this.connection!;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        operation,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            void connection.close();
            reject(new Error("DSH session setup timed out"));
          }, 30_000);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async applyEffort() {
    if (
      this.pendingEffort &&
      this.pendingEffort !== this.currentEffort() &&
      this.effortOptions().includes(this.pendingEffort)
    ) {
      const result = await this.setup(
        this.connection!.rpc.setSessionConfigOption({
          sessionId: this.sessionId!,
          configId: "reasoning_effort",
          value: this.pendingEffort,
        }),
      );
      this.config = result.configOptions;
    }
  }
  private async dropConnection() {
    const previous = this.connection;
    this.connection = undefined;
    this.preparing = undefined;
    await previous?.close();
  }
  private async reconnectForModel() {
    const selected = this.pendingModel ?? this.currentModel();
    const dropped = !this.connection || this.connection.rpc.signal.aborted;
    if (
      !selected ||
      this.inTurn ||
      (!dropped &&
        selected === this.transportModel &&
        selected === this.currentModel())
    )
      return;
    if (!this.modelsFromConfig().some((m) => m.id === selected))
      throw new Error("DSH model is not in the advertised catalog");
    const sid = this.sessionId!;
    // A disconnect is ambiguous only for the previous prompt. Reopen its
    // session for the NEXT user turn and never replay the interrupted one.
    if (!dropped)
      await this.setup(this.connection!.rpc.closeSession({ sessionId: sid }));
    await this.dropConnection();
    this.transportModel = selected;
    await this.prepare();
    try {
      await this.resumeForModel(sid, selected);
    } catch (error) {
      // A live process is not evidence that the session was restored.
      await this.dropConnection();
      throw error;
    }
  }
  private async resumeForModel(sid: string, selected: string) {
    const resumed = await this.setup(
      this.connection!.rpc.resumeSession({
        sessionId: sid,
        cwd: this.deps.cwd ?? process.cwd(),
        mcpServers: dshMcpServers(this.deps.mcpServers),
      }),
    );
    this.config = resumed.configOptions ?? [];
    if (this.currentModel() !== selected) {
      const result = await this.setup(
        this.connection!.rpc.setSessionConfigOption({
          sessionId: sid,
          configId: "model",
          value: selected,
        }),
      );
      this.config = result.configOptions;
    }
    if (this.currentModel() !== selected)
      throw new Error("DSH could not activate the selected model");
    await this.applyEffort();
  }

  async *run(options: BackendStartOptions): AsyncGenerator<AgentEvent> {
    if (this.active) throw new Error("DSH session is already running");
    if (options.rewindAnchor)
      throw new Error("Installed DSH ACP does not support rewind");
    const requestedResume = options.resume ?? options.sessionId ?? undefined;
    if (requestedResume && this.deps.blind?.())
      throw new Error(
        "Blind mode requires a fresh DSH session; existing history may contain images",
      );
    if (options.model) this.pendingModel = options.model;
    this.pendingEffort = options.effort ?? this.pendingEffort;
    if (options.cwd) this.deps.cwd = options.cwd;
    const cwd = this.deps.cwd ?? process.cwd();
    if (!isAbsolute(cwd)) throw new Error("DSH workspace must be absolute");
    this.active = true;
    try {
      await this.metadata;
      await this.prepare();
      // A catalog probe is not the user's conversation. Close it before opening
      // the requested identity, and never turn a failed resume into a new session.
      if (this.sessionId) {
        await this.setup(
          this.connection!.rpc.closeSession({ sessionId: this.sessionId }),
        );
        this.sessionId = undefined;
      }
      const resume = options.resume ?? options.sessionId ?? undefined;
      if (resume) this.claimSession(resume);
      const params = { cwd, mcpServers: dshMcpServers(this.deps.mcpServers) };
      const response = resume
        ? await this.setup(
            this.connection!.rpc.resumeSession({
              ...params,
              sessionId: resume,
            }),
          )
        : await this.setup(this.connection!.rpc.newSession(params));
      this.sessionId =
        resume ??
        ("sessionId" in response ? (response.sessionId as string) : undefined);
      if (!this.sessionId) throw new Error("DSH returned no session identity");
      this.claimSession(this.sessionId);
      this.config = response.configOptions ?? [];
      this.firstPrompt = !resume;
      // Fresh sessions start on the CLI's initialized route. A resume may
      // point at a different route and must negotiate image support again.
      if (!resume) {
        this.transportModel = this.currentModel();
        this.previewBytes = 0;
      }
      await this.reconnectForModel();
      await this.applyEffort();
      this.publishModels();
      yield {
        type: "session",
        sessionId: this.sessionId,
        model: this.currentModel(),
      };
      let sequence = 0;
      for await (const turn of options.channel) {
        await this.serializeSelection(async () => {
          await this.reconnectForModel();
          await this.applyEffort();
          this.inTurn = true;
        });
        const marker = ++sequence;
        try {
          for await (const event of this.runTurn(turn, options.onActivity))
            yield { ...event, turn: marker };
        } finally {
          this.inTurn = false;
        }
      }
    } finally {
      this.active = false;
    }
  }

  private async *runTurn(
    turn: NeutralTurn,
    onActivity?: () => void,
  ): AsyncGenerator<AgentEvent> {
    const connection = this.connection!,
      sid = this.sessionId!;
    const events: AgentEvent[] = [];
    let wake: (() => void) | undefined,
      done = false,
      reply = "",
      started = false,
      id = "",
      hasThought = false;
    const calls = new Map<string, { name: string; started: number }>();
    const abort = new AbortController();
    this.turnAbort = abort;
    const signal = AbortSignal.any([
      abort.signal,
      connection.rpc.signal,
      this.lifetime.signal,
    ]);
    const push = (event: AgentEvent) => {
      events.push(event);
      wake?.();
      wake = undefined;
    };
    const start = () => {
      if (!started) {
        id = `dsh-${randomUUID()}`;
        started = true;
        push({ type: "stream_start", id });
      }
    };
    // A tool starts a new transcript segment. Reusing the first thought bubble's
    // id would fill that earlier bubble with a summary produced AFTER the tools.
    const finishSegment = (intermediate = false) => {
      if (!started) return;
      push({ type: "stream_end" });
      if (reply) {
        push({ type: "assistant", text: reply, id });
        if (intermediate) push({ type: "dsh_process", id });
      } else if (hasThought) push({ type: "dsh_thought_end", id });
      reply = "";
      started = false;
      id = "";
      hasThought = false;
    };
    connection.onUpdate = (notice: SessionNotification) => {
      if (notice.sessionId !== sid || done || signal.aborted) return;
      onActivity?.();
      const update = notice.update;
      if (
        update.sessionUpdate === "agent_message_chunk" &&
        update.content.type === "text"
      ) {
        start();
        reply += update.content.text;
        push({ type: "assistant_delta", text: update.content.text });
      } else if (
        update.sessionUpdate === "agent_thought_chunk" &&
        update.content.type === "text"
      ) {
        start();
        hasThought = true;
        push({
          type: "assistant_delta",
          text: update.content.text,
          thinking: true,
        });
      } else if (update.sessionUpdate === "config_option_update") {
        this.config = update.configOptions;
        this.publishModels();
      } else if (update.sessionUpdate === "usage_update") {
        if (
          Number.isFinite(update.used) &&
          update.used >= 0 &&
          Number.isFinite(update.size) &&
          update.size > 0
        ) {
          push({
            type: "session_usage",
            status: {
              sessionId: sid,
              used: update.used,
              contextWindow: update.size,
              contextPct: Math.min(1, update.used / update.size),
              model: this.currentModel(),
            },
          });
        }
      } else if (update.sessionUpdate === "tool_call") {
        finishSegment(true);
        const name = update.title ?? update.toolCallId;
        calls.set(update.toolCallId, { name, started: Date.now() });
        // A DSH permission request names only a call ID. Retain the matching
        // action just for this turn. Never offer an approval for an opaque,
        // truncated or credential-bearing action.
        this.approvals.delete(update.toolCallId);
        const input = JSON.stringify(update.rawInput);
        if (
          /^[a-z0-9_.:-]{1,128}$/i.test(name) &&
          input &&
          input.length <= 2048 &&
          !/password|authorization|bearer\s|api[_-]?key|secret|token|data:[^;]+;base64|[\u202a-\u202e\u2066-\u2069]/i.test(
            input,
          )
        ) {
          this.approvals.set(update.toolCallId, { name, input });
        }
        push({
          type: "tool_call",
          name,
          phase: "start",
          callId: update.toolCallId,
        });
      } else if (update.sessionUpdate === "tool_call_update") {
        if (update.status === "completed" || update.status === "failed") {
          const call = calls.get(update.toolCallId);
          push({
            type: "tool_call",
            name: call?.name ?? update.toolCallId,
            phase: "end",
            callId: update.toolCallId,
            elapsedMs: call ? Date.now() - call.started : undefined,
            ok: update.status === "completed",
          });
          calls.delete(update.toolCallId);
          this.approvals.delete(update.toolCallId);
        }
        // The panel owns previews and show_media. Do not reflect raw tool
        // bodies, file data, or third-party URLs into the transcript.
      }
    };
    const operation = (async () => {
      try {
        if (turn.audio?.length)
          throw new Error("DSH ACP does not support audio input");
        const text =
          this.firstPrompt && this.deps.systemAppend
            ? `${this.deps.systemAppend}\n\n${turn.text}`
            : turn.text;
        const { prompt, omitted, automaticBytes } = await dshPrompt(
          text,
          turn.images ?? [],
          {
            url: this.deps.comfyuiUrl,
            vision: this.capabilities.vision,
            blind: this.deps.blind,
            signal,
          },
        );
        if (omitted)
          this.deps.notice?.(
            `Sending ${omitted} attachment(s) to DSH as ComfyUI file references without inline previews.`,
          );
        signal.throwIfAborted();
        this.previewBytes += automaticBytes;
        this.firstPrompt = false;
        this.promptInFlight = true;
        const result = await connection.rpc.prompt({ sessionId: sid, prompt });
        finishSegment();
        push({
          type: "result",
          ok: result.stopReason === "end_turn",
          subtype: result.stopReason,
        });
      } catch (error) {
        finishSegment();
        if (abort.signal.aborted) {
          push({ type: "result", ok: false, subtype: "cancelled" });
          return;
        }
        push({
          type: "error",
          message: turnErrorMessage(error),
          outcomeUnknown: true,
        });
        push({ type: "result", ok: false, subtype: "error" });
      } finally {
        done = true;
        abort.abort();
        this.approvals.clear();
        this.turnAbort = undefined;
        this.promptInFlight = false;
        connection.onUpdate = undefined;
        wake?.();
      }
    })();
    while (!done || events.length) {
      if (events.length) yield events.shift()!;
      else
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
    }
    await operation;
  }

  private async permission(
    request: RequestPermissionRequest,
    signal: AbortSignal,
  ): Promise<RequestPermissionResponse> {
    if (
      !this.deps.send ||
      !this.promptInFlight ||
      !this.turnAbort ||
      this.sessionId !== request.sessionId ||
      signal.aborted ||
      this.disposed
    )
      return { outcome: { outcome: "cancelled" } };
    signal = AbortSignal.any([
      signal,
      this.turnAbort.signal,
      this.lifetime.signal,
      AbortSignal.timeout(285_000),
    ]);
    if (signal.aborted) return { outcome: { outcome: "cancelled" } };
    const id = request.toolCall.toolCallId;
    const action = this.approvals.get(id);
    const accept = request.options.find((o) => o.kind === "allow_once");
    const reject = request.options.find((o) => o.kind === "reject_once");
    if (
      !action ||
      action.pending ||
      !accept ||
      !reject ||
      accept.optionId === reject.optionId
    ) {
      return { outcome: { outcome: "cancelled" } };
    }
    action.pending = true;
    // Use the option description for the preview. It is rendered as plain
    // text, and the panel records only the question and the selected label.
    const choices = [
      { label: "Reject" },
      { label: "Allow once", description: action.input },
    ];
    let abort: (() => void) | undefined;
    try {
      const answer = await Promise.race([
        this.deps.send(
          {
            cmd: "ask_user",
            ask_id: `dsh-${randomUUID()}`,
            header: "DSH permission",
            question: `Allow DSH to run ${action.name} once?`,
            options: choices,
          },
          285000,
        ),
        new Promise<null>((resolve) => {
          abort = () => resolve(null);
          signal.addEventListener("abort", abort, { once: true });
        }),
      ]);
      const selected =
        answer === "Allow once"
          ? accept
          : answer === "Reject"
            ? reject
            : undefined;
      return !signal.aborted && selected && this.approvals.get(id) === action
        ? {
            outcome: {
              outcome: "selected",
              optionId: selected.optionId,
            },
          }
        : { outcome: { outcome: "cancelled" } };
    } catch {
      return { outcome: { outcome: "cancelled" } };
    } finally {
      if (abort) signal.removeEventListener("abort", abort);
      if (this.approvals.get(id) === action) this.approvals.delete(id);
    }
  }
  async interrupt() {
    this.turnAbort?.abort();
    if (
      this.promptInFlight &&
      this.connection &&
      this.sessionId &&
      !this.connection.rpc.signal.aborted
    )
      await this.connection.rpc.cancel({ sessionId: this.sessionId });
  }
  private claimSession(sid: string) {
    const key = JSON.stringify([this.installationHome, sid]);
    const owner = sessionOwners.get(key);
    if (owner && owner !== this)
      throw new Error(
        "DSH session is already owned by another ComfyUI connection",
      );
    if (
      this.leaseKey &&
      this.leaseKey !== key &&
      sessionOwners.get(this.leaseKey) === this
    )
      sessionOwners.delete(this.leaseKey);
    sessionOwners.set(key, this);
    this.leaseKey = key;
  }
  async close() {
    this.disposed = true;
    this.lifetime.abort();
    await this.preparing?.catch(() => {});
    await this.connection?.close();
    if (this.leaseKey && sessionOwners.get(this.leaseKey) === this)
      sessionOwners.delete(this.leaseKey);
  }
}
