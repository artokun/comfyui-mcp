// The keys for the servers in the panel's model picker, one per server. A key belongs to the
// address it was entered for and goes nowhere else: another port, scheme or path is another
// server. provider-keys.ts asks here before it looks at the key from the environment.
//
// The file lies beside the other credentials, readable by its owner only. A key never goes
// into a log, the panel's settings or process.env, which child processes inherit.

import { randomBytes } from "node:crypto";
import { chmodSync, closeSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { comfyuiEnvFilePath } from "../env-file.js";
import { logger } from "../utils/logger.js";
import { scanModelServer, type ModelServerScan, type ScanOptions } from "./model-server-scan.js";
import { assertNotWritingRealHomeInTests } from "./test-isolation-guard.js";

export function modelServerKeysPath(): string {
  return join(dirname(comfyuiEnvFilePath()), "model-server-keys.json");
}

/** One server, with or without /v1. Undefined when it is no web address. */
export function modelServerId(address: string): string | undefined {
  try {
    const url = new URL(address);
    if (!/^https?:$/.test(url.protocol)) return undefined;
    return url.origin + url.pathname.replace(/\/+$/, "").replace(/\/v1$/i, "");
  } catch {
    return undefined;
  }
}

/** Used when the file can't be written: the keys apply until the bridge ends. */
let unsaved: Map<string, string> | undefined;

/** Throws when there is a file that can't be read, so that nothing writes over it. */
function read(): Map<string, string> {
  if (unsaved) return new Map(unsaved);
  let text: string;
  try {
    text = readFileSync(modelServerKeysPath(), "utf-8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return new Map();
    throw err;
  }
  const { keys } = JSON.parse(text) as { keys?: Record<string, unknown> };
  return new Map(Object.entries(keys ?? {}).filter((e): e is [string, string] => typeof e[1] === "string" && !!e[1]));
}

function write(keys: Map<string, string>): void {
  const path = modelServerKeysPath();
  assertNotWritingRealHomeInTests(path, "the keys of the model servers");
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    mkdirSync(dirname(path), { recursive: true });
    const fd = openSync(tmp, "wx", 0o600);
    try {
      writeSync(fd, `${JSON.stringify({ version: 1, keys: Object.fromEntries(keys) }, null, 2)}\n`);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, path);
    try {
      chmodSync(path, 0o600); // no-op on Windows ACLs
    } catch {
      /* the file was created with these permissions */
    }
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

function change(edit: (keys: Map<string, string>) => void): boolean {
  let keys = new Map<string, string>();
  try {
    keys = read();
    edit(keys);
    write(keys);
    unsaved = undefined;
    return true;
  } catch (err) {
    edit(keys);
    unsaved = keys;
    // Only the kind of error: a parser quotes the text it failed on, and that may be a key.
    const why = (err as NodeJS.ErrnoException).code ?? (err as Error).name;
    logger.warn(`[model-server-keys] ${modelServerKeysPath()} can't be changed (${why}). The change applies until the bridge ends.`);
    return false;
  }
}

/** The key that was entered for this server. */
export function modelServerKey(address: string): string | undefined {
  const id = modelServerId(address);
  if (!id) return undefined;
  try {
    return read().get(id);
  } catch {
    return undefined;
  }
}

/** False when it is only kept until the bridge ends. */
export function saveModelServerKey(address: string, key: string): boolean {
  const id = modelServerId(address);
  if (!id || !key.trim()) return false;
  logger.info(`[model-server-keys] a key was saved for ${id}`);
  return change((keys) => void keys.set(id, key.trim()));
}

export function forgetModelServerKey(address: string): void {
  const id = modelServerId(address);
  if (id && modelServerKey(address)) {
    change((keys) => void keys.delete(id));
    logger.info(`[model-server-keys] the key for ${id} was removed`);
  }
}

/** Scans, and saves the key that the person entered once the server accepts it. `keySaved` is
 *  there only then; false means it is kept until the bridge ends. */
export async function scanWithKey(typed: string, key: string, options: Omit<ScanOptions, "key"> = {}): Promise<ModelServerScan & { keySaved?: boolean }> {
  const scan = await scanModelServer(typed, { ...options, ...(key ? { key } : {}) });
  const accepted = !!key && scan.keySent === true && (scan.status === "found" || scan.status === "empty");
  return accepted ? { ...scan, keySaved: saveModelServerKey(scan.address, key) } : scan;
}

export function resetModelServerKeysForTests(): void {
  unsaved = undefined;
}
