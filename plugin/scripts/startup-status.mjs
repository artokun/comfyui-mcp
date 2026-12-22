// Local evidence for /comfy:status when the plugin has no MCP tools (#2292).
// Never store a command, environment, path, stderr text or MCP message here.
import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";

const KNOWN_ERRORS = /\b(ENOENT|EACCES|EPERM|ENOSPC|ENOTFOUND|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EAI_AGAIN|EINTEGRITY|EBADENGINE|CERT_HAS_EXPIRED|UNABLE_TO_GET_ISSUER_CERT_LOCALLY|SELF_SIGNED_CERT_IN_CHAIN|ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND)\b/;

/** A last launch record, never authority for the tools in any particular chat. */
export function createStartupStatus(directory = process.env.CLAUDE_PLUGIN_DATA) {
  if (!directory || !isAbsolute(directory)) return null;
  const path = join(directory, "comfyui-startup.json");
  const attempt = randomUUID();
  const startedAt = new Date().toISOString();
  let source;
  let initialized = false;
  let terminal = false;
  let lastError;
  let scanned = 0;
  let carry = "";

  function publish(stage, extra = {}) {
    if (terminal) return;
    const tmp = join(directory, "." + attempt + ".tmp");
    let created = false;
    try {
      // A prior session can exit after a newer launcher has taken over.
      if (stage !== "checking") {
        const file = lstatSync(path);
        if (!file.isFile() || file.size > 1024 || JSON.parse(readFileSync(path, "utf8")).attempt !== attempt) {
          terminal = true;
          return;
        }
      }
      const record = {
        attempt, startedAt, updatedAt: new Date().toISOString(),
        node: process.versions.node, source, stage, ...extra,
      };
      writeFileSync(tmp, JSON.stringify(record) + "\n", { flag: "wx", mode: 0o600 });
      created = true;
      renameSync(tmp, path);
    } catch {
      // Read-only or unavailable plugin data must never block a connection.
      if (created) {
        try { unlinkSync(tmp); } catch { /* best effort */ }
      }
      terminal = true;
    }
  }

  try {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
  } catch {
    return null;
  }
  publish("checking");
  if (terminal) return null;

  return {
    starting(globalInstall) {
      source = globalInstall ? "global" : "npx";
      publish("starting");
    },
    installing() { publish("installing"); },
    handshake(ok) {
      initialized = ok;
      publish(ok ? "initialized" : "initialize_failed");
      if (!ok) terminal = true;
    },
    // Keep only an allowlisted code from early startup. Forward the original
    // stream to the host separately. Never persist a line even on failure.
    observeStderr(chunk) {
      const remaining = 65536 - scanned;
      if (initialized || terminal || remaining <= 0) return;
      const part = chunk.subarray(0, remaining);
      scanned += part.length;
      const sample = carry + part.toString("utf8");
      lastError = sample.match(KNOWN_ERRORS)?.[1] ?? lastError;
      carry = sample.slice(-48).match(/[A-Z_]+$/)?.[0] ?? "";
    },
    spawnFailed(code) {
      publish("spawn_failed", { error: String(code).match(KNOWN_ERRORS)?.[1] });
      terminal = true;
    },
    exited(code, signal) {
      const failed = !signal && typeof code === "number" && code !== 0;
      publish(failed ? "failed" : "stopped", {
        exitCode: Number.isInteger(code) ? code : null,
        ...(failed && !initialized ? { error: lastError } : {}),
      });
      terminal = true;
    },
  };
}
