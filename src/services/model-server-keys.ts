// The keys for the servers in the panel's model picker, one per server. A key belongs to the
// address it was entered for and goes nowhere else: another port, scheme or path is another
// server. provider-keys.ts asks here before it looks at the key from the environment.
//
// The person enters them under API Keys, as an entry beside the others (`keyEntries`). They
// can't lie in .env with those: that holds one value per fixed name, and process.env, which
// child processes inherit, holds all of it. This file lies beside it, readable by its owner
// only. A key never goes into a log or the panel's settings.

import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { chmodSync, closeSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { comfyuiEnvFilePath } from "../env-file.js";
import { ValidationError } from "../utils/errors.js";
import { logger } from "../utils/logger.js";
import { assertNotWritingRealHomeInTests } from "./test-isolation-guard.js";

export function modelServerKeysPath(): string {
  return join(dirname(comfyuiEnvFilePath()), "model-server-keys.json");
}

/** Under this name or any other, such as a link. */
export function isKeyFile(path: string, keyFile = modelServerKeysPath()): boolean {
  const [a, b] = [path, keyFile].map((file) => statSync(file, { throwIfNoEntry: false }));
  return !!a && !!b && a.ino === b.ino && a.dev === b.dev;
}

/** For the tools that open a file the agent names: neither this file nor .env is one for it. */
export function refuseKeyFile(path: string): void {
  let held = false;
  try {
    held = isKeyFile(path) || isKeyFile(path, comfyuiEnvFilePath());
  } catch {
    /* it can't be opened either */
  }
  if (held) throw new ValidationError("That file holds the user's keys, so no tool opens it.");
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

/** How a server that asks for a key took the last one: "missing", none was sent. */
export type KeyState = "missing" | "refused" | "accepted";
const states = new Map<string, KeyState>();
const MAX_STATES = 50;
/** Removed with their server, for the "Undo" that the panel shows for a few seconds. */
const removed = new Map<string, { key: string; timer: NodeJS.Timeout }>();
/** The panel offers it for 8 seconds. */
const UNDO_MS = 10_000;
const changes = new EventEmitter();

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

/** Is the server under API Keys? */
export function hasKeyEntry(address: string): boolean {
  const id = modelServerId(address);
  return !!id && (states.has(id) || !!modelServerKey(id));
}

/** What a server said about its key. Then it has an entry under API Keys. */
export function noteModelServerKey(address: string, state: KeyState): void {
  const id = modelServerId(address);
  if (!id) return;
  states.delete(id);
  states.set(id, state);
  for (const oldest of [...states.keys()].slice(0, -MAX_STATES)) states.delete(oldest);
}

/** `cb` gets the address of a server whose key was entered or cleared. */
export function onModelServerKeyChanged(cb: (address: string) => void): () => void {
  changes.on("change", cb);
  return () => void changes.off("change", cb);
}

/** False when it is only kept until the bridge ends. */
export function saveModelServerKey(address: string, key: string): boolean {
  const id = modelServerId(address);
  if (!id || !key.trim()) return false;
  states.delete(id);
  const saved = change((keys) => void keys.set(id, key.trim()));
  logger.info(`[model-server-keys] a key was entered for ${id}`);
  changes.emit("change", id);
  return saved;
}

/** The server stays, so its entry does too. False when there was no key. */
export function clearModelServerKey(address: string): boolean {
  const id = modelServerId(address);
  if (!id || !modelServerKey(id)) return false;
  states.set(id, "missing");
  const cleared = change((keys) => void keys.delete(id));
  logger.info(`[model-server-keys] the key for ${id} was cleared`);
  changes.emit("change", id);
  return cleared;
}

/** The person removed the server from the picker: its key and its entry go too. */
export function forgetModelServer(address: string): void {
  const id = modelServerId(address);
  if (!id) return;
  states.delete(id);
  const key = modelServerKey(id);
  if (!key) return;
  clearTimeout(removed.get(id)?.timer);
  removed.set(id, { key, timer: setTimeout(() => removed.delete(id), UNDO_MS).unref() });
  change((keys) => void keys.delete(id));
  logger.info(`[model-server-keys] the key for ${id} was removed`);
}

/** The person took that back. */
export function restoreModelServer(address: string): void {
  const id = modelServerId(address);
  const gone = id && removed.get(id);
  if (!gone) return;
  clearTimeout(gone.timer);
  removed.delete(id);
  change((keys) => void keys.set(id, gone.key));
}

// ── The entries under API Keys ──────────────────────────────────────────────

const ENTRY = "ollama:";

export interface KeyEntry {
  id: string;
  label: string;
  set: boolean;
  masked: string | null;
  state?: KeyState;
}

/** The server an entry belongs to, or undefined for an entry of another kind. */
export function serverOfKeyEntry(entryId: string): string | undefined {
  return entryId.startsWith(ENTRY) ? modelServerId(entryId.slice(ENTRY.length)) : undefined;
}

/** One for each server that has a key or asked for one. */
export function keyEntries(mask: (key: string) => string): KeyEntry[] {
  let keys = new Map<string, string>();
  try {
    keys = read();
  } catch {
    /* shown as not set; a key entered now applies until the bridge ends */
  }
  return [...new Set([...keys.keys(), ...states.keys()])]
    .filter((id) => keys.has(id) || states.get(id) !== "accepted") // that one was from the environment
    .sort()
    .map((id) => {
      const { host, hostname, port, pathname } = new URL(id);
      const key = keys.get(id);
      const state = states.get(id);
      return {
        id: ENTRY + id,
        label: `Ollama · ${port === "11434" ? hostname : host}${pathname === "/" ? "" : pathname}`,
        set: !!key,
        masked: key ? mask(key) : null,
        ...(state ? { state } : {}),
      };
    });
}

export function resetModelServerKeysForTests(): void {
  unsaved = undefined;
  states.clear();
  for (const { timer } of removed.values()) clearTimeout(timer);
  removed.clear();
  changes.removeAllListeners();
}
