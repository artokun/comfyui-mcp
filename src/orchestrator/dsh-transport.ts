import {
  spawn,
  spawnSync,
  type ChildProcessWithoutNullStreams,
} from "node:child_process";
import { once } from "node:events";
import { Readable, Writable } from "node:stream";
import { mkdtemp, writeFile, unlink, rmdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  client,
  methods,
  type CancelNotification,
  type CloseSessionRequest,
  type InitializeRequest,
  type NewSessionRequest,
  type PromptRequest,
  type ResumeSessionRequest,
  type SetSessionConfigOptionRequest,
  ndJsonStream,
  PROTOCOL_VERSION,
  type InitializeResponse,
  type SessionNotification,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
} from "@agentclientprotocol/sdk";
import type { DshInstallation } from "./dsh-discovery.js";
import { buildAgentSpawnEnv } from "../services/panel-secrets.js";

/** DSH gets provider credentials through its own profile and agent environment.
 * Do not transfer a parent CLI's elevated permissions to a panel conversation. */
export function dshEnvironment(
  home: string,
  base = process.env,
): NodeJS.ProcessEnv {
  const env = buildAgentSpawnEnv(base);
  for (const key of Object.keys(env)) {
    if (
      /^(?:DSH_COMFYUI_|DSH_BRIDGE_|COMFYUI_MCP_|DSH_(?:HOME|TELEMETRY_DISABLED|PERMISSION_MODE)$)/i.test(
        key,
      )
    )
      delete env[key];
  }
  env.DSH_HOME = home;
  env.DSH_TELEMETRY_DISABLED = "1";
  env.DSH_PERMISSION_MODE =
    base.DSH_PERMISSION_MODE === "workspace-write"
      ? "workspace-write"
      : "read-only";
  return env;
}

async function discardPatch(directory?: string) {
  if (!directory) return;
  await unlink(join(directory, "route.yml")).catch(() => {});
  await rmdir(directory).catch(() => {});
}

export function dshRoute(
  model?: string,
): { provider: string; model: string } | undefined {
  if (!model) return;
  let value: unknown;
  try {
    value = JSON.parse(model);
  } catch {
    throw new Error("DSH model must be an advertised provider/model ID");
  }
  if (
    !Array.isArray(value) ||
    value.length !== 2 ||
    value.some((x) => typeof x !== "string" || !x.trim())
  )
    throw new Error("DSH model must be an advertised provider/model ID");
  return { provider: value[0], model: value[1] };
}

/** Standard ACP only. No custom DSH plugin, socket, or private protocol fields. */
export class OfficialDshConnection {
  readonly rpc;
  readonly child: ChildProcessWithoutNullStreams;
  readonly exited: Promise<unknown>;
  info?: InitializeResponse;
  onUpdate?: (event: SessionNotification) => void;
  private closing?: Promise<void>;
  private stopped = false;
  private constructor(
    installation: DshInstallation,
    args: string[],
    private patchDir?: string,
    permission?: (
      request: RequestPermissionRequest,
      signal: AbortSignal,
    ) => Promise<RequestPermissionResponse>,
  ) {
    const env = dshEnvironment(installation.home);
    this.child = spawn(installation.command, [...installation.args, ...args], {
      cwd: process.cwd(),
      env,
      stdio: "pipe",
      shell: false,
      windowsHide: true,
      detached: process.platform !== "win32",
    });
    // Consume diagnostics so a verbose child cannot block ACP stdout. Do not
    // forward account data, provider bodies, or profile contents to the panel.
    this.child.stderr.resume(); // untrusted, may contain provider response bodies
    this.child.stdin.on("error", () => {}); // child may exit between two ACP writes

    this.exited = once(this.child, "exit")
      .then(() => {
        this.stopped = true;
      })
      .catch(() => {
        this.stopped = true;
      });
    // Keep one ACP v1 connection for the lifetime of the child. The SDK's
    // connectWith helper would close it when initialization returns.
    const { agent, signal } = client()
      .onNotification(methods.client.session.update, ({ params }) => {
        this.onUpdate?.(params);
      })
      .onRequest(methods.client.session.requestPermission, ({ params, signal }) =>
        permission
          ? permission(params, signal)
          : { outcome: { outcome: "cancelled" } },
      )
      .connect(
        ndJsonStream(
          Writable.toWeb(this.child.stdin),
          Readable.toWeb(this.child.stdout),
        ),
      );
    const { session } = methods.agent;
    this.rpc = {
      signal,
      initialize: (params: InitializeRequest) =>
        agent.request(methods.agent.initialize, params),
      newSession: (params: NewSessionRequest) =>
        agent.request(session.new, params),
      resumeSession: (params: ResumeSessionRequest) =>
        agent.request(session.resume, params),
      closeSession: (params: CloseSessionRequest) =>
        agent.request(session.close, params),
      setSessionConfigOption: (params: SetSessionConfigOptionRequest) =>
        agent.request(session.setConfigOption, params),
      prompt: (params: PromptRequest) => agent.request(session.prompt, params),
      cancel: (params: CancelNotification) => agent.notify(session.cancel, params),
    };
  }
  static async open(
    installation: DshInstallation,
    model?: string,
    permission?: (
      request: RequestPermissionRequest,
      signal: AbortSignal,
    ) => Promise<RequestPermissionResponse>,
    signal?: AbortSignal,
  ) {
    signal?.throwIfAborted();
    const args = ["--profile", "acp"];
    const route = dshRoute(model);
    let directory: string | undefined;
    let client: OfficialDshConnection;
    try {
      // Image support is negotiated at initialize for a single route. Supply a
      // process-local override only. The user's profiles remain DSH-owned.
      if (route) {
        directory = await mkdtemp(join(tmpdir(), "comfyui-dsh-"));
        const patch = join(directory, "route.yml");
        await writeFile(patch, JSON.stringify([{ id: "acp", config: route }]), {
          mode: 0o600,
        });
        args.push("--patch", patch);
      }
      signal?.throwIfAborted();
      client = new OfficialDshConnection(
        installation,
        args,
        directory,
        permission,
      );
    } catch (error) {
      await discardPatch(directory);
      throw error;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    try {
      signal?.throwIfAborted();
      client.info = await Promise.race([
        client.exited.then(() => {
          throw new Error("DSH closed during startup");
        }),
        client.rpc.initialize({
          protocolVersion: PROTOCOL_VERSION,
          clientCapabilities: {},
        }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error("DSH ACP initialization timed out")),
            30000,
          );
        }),
        new Promise<never>((_, reject) => {
          onAbort = () => {
            void client.close();
            reject(new Error("DSH startup cancelled"));
          };
          signal?.addEventListener("abort", onAbort, { once: true });
        }),
      ]);
      if (!client.info.agentCapabilities?.sessionCapabilities?.resume)
        throw new Error("Installed DSH does not advertise ACP session resume");

      return client;
    } catch (error) {
      await client.close();
      throw error;
    } finally {
      if (timer) clearTimeout(timer);
      if (onAbort) signal?.removeEventListener("abort", onAbort);
    }
  }
  close(): Promise<void> {
    return (this.closing ??= (async () => {
      this.onUpdate = undefined;
      if (!this.stopped && !this.child.killed) this.child.kill("SIGTERM");
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        this.exited,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, 5000);
        }),
      ]);
      if (timer) clearTimeout(timer);
      if (!this.stopped && this.child.pid) {
        if (process.platform === "win32")
          spawnSync("taskkill", ["/PID", String(this.child.pid), "/T", "/F"], {
            windowsHide: true,
            timeout: 5000,
          });
        else
          try {
            process.kill(-this.child.pid, "SIGKILL");
          } catch {
            this.child.kill("SIGKILL");
          }
        await Promise.race([
          this.exited,
          new Promise<void>((resolve) => {
            setTimeout(resolve, 1000).unref();
          }),
        ]);
      }
      await discardPatch(this.patchDir);
    })());
  }
}
