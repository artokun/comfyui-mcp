// Bridge pairing: proves to a REMOTE pod's browser panel that an advertised
// wss:// bridge URL came from the comfyui-mcp the user paired with.
//
// Why this exists. `connect <https pod>` POSTs the secure bridge URL to the pod's
// `/comfyui_mcp_panel/advertise_bridge`, and the pod's browser panel then connects
// to it and sends the user's typed API keys over it (`set_secret`). That POST is
// unauthenticated — anyone who can reach the pod's ComfyUI port could advertise
// THEIR wss:// URL and receive the keys. The pod has no secret the orchestrator
// shares (a RunPod proxy port is public), and the bridge token can't help (an
// attacker mints their own tunnel + token just as easily). So the proof has to be
// checked where the secrets live — the browser — against a secret only the user
// carried there.
//
// The scheme:
//   - K: 32 random bytes (base64url), one per pod ORIGIN, persisted here in a
//     0600 JSON file so it survives orchestrator restarts.
//   - The user opens the pod once via the pairing link `<origin>/#cmcp-pair=<K>`
//     (or pastes K into the panel's "Pairing code" field). A URL fragment is never
//     sent to the server, so neither the pod nor anyone reaching it sees K. The
//     panel stores K in that origin's localStorage and strips the fragment.
//   - Every advertise of a wss:// URL carries `sig = HMAC-SHA256(K, MESSAGE)`. The
//     pod pack stores and serves `sig` verbatim (it cannot verify — it doesn't
//     have K). The panel recomputes it and refuses an advertised bridge whose sig
//     is missing or wrong, before connecting and before any secret is sent.

import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, closeSync, mkdirSync, openSync, readFileSync, renameSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { keepAddressShort, shortenAddresses } from "../utils/short-address.js";

/** The first panel that sends a proof. */
export const PROOF_PANEL_VERSION = "1.2.2";

/** Domain-separation prefix for the signed message. Must match the panel. */
export const BRIDGE_SIG_PREFIX = "cmcp-bridge-v1\n";
/** The URL-fragment parameter the panel reads K from. Must match the panel. */
export const PAIRING_FRAGMENT_PARAM = "cmcp-pair";

export function pairingFilePath(): string {
  return (
    process.env.COMFYUI_MCP_BRIDGE_PAIRING_FILE?.trim() ||
    join(homedir(), ".comfyui-mcp", "bridge-pairing.json")
  );
}

/** `scheme://host[:port]` of a ComfyUI URL (lowercased, default port dropped), or undefined. */
export function podOrigin(comfyuiUrl: string): string | undefined {
  try {
    const origin = new URL(comfyuiUrl).origin;
    return origin && origin !== "null" ? origin.toLowerCase() : undefined;
  } catch {
    return undefined;
  }
}

function readStore(path: string): Record<string, string> {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const keys = (parsed as { keys?: unknown }).keys;
    if (!keys || typeof keys !== "object" || Array.isArray(keys)) return {};
    const out: Record<string, string> = {};
    for (const [origin, k] of Object.entries(keys as Record<string, unknown>)) {
      if (typeof k === "string" && /^[A-Za-z0-9_-]{32,}$/.test(k)) out[origin] = k;
    }
    return out;
  } catch {
    return {};
  }
}

function writeStore(path: string, keys: Record<string, string>): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  // Created 0600 from the first byte — never briefly world-readable.
  const fd = openSync(tmp, "wx", 0o600);
  try {
    writeSync(fd, JSON.stringify({ version: 1, keys }, null, 2) + "\n");
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, path);
  try {
    chmodSync(path, 0o600); // no-op on Windows ACLs
  } catch {
    /* ignore */
  }
}

/**
 * The pairing key K for a pod origin, created (and persisted 0600) on first use.
 * Returns undefined when the URL has no usable origin or the store can't be written
 * — the caller then advertises with no sig, which a current panel refuses (fail
 * closed) rather than a key that would be lost on the next restart.
 */
export function pairingKeyFor(comfyuiUrl: string): string | undefined {
  const origin = podOrigin(comfyuiUrl);
  if (!origin) return undefined;
  const path = pairingFilePath();
  const keys = readStore(path);
  if (keys[origin]) return keys[origin];
  const fresh = randomBytes(32).toString("base64url");
  try {
    writeStore(path, { ...readStore(path), [origin]: fresh });
  } catch {
    return undefined;
  }
  // Re-read so two processes racing to create a key converge on the stored one.
  return readStore(path)[origin] ?? fresh;
}

/** HMAC-SHA256(K, prefix + url), lowercase hex. The panel verifies exactly this. */
export function signBridgeUrl(key: string, wssUrl: string): string {
  return createHmac("sha256", key).update(BRIDGE_SIG_PREFIX + wssUrl).digest("hex");
}

/** `<origin>/#cmcp-pair=<K>` — open once in the browser to pair the pod's panel. */
export function pairingLink(comfyuiUrl: string, key: string): string | undefined {
  const origin = podOrigin(comfyuiUrl);
  if (!origin) return undefined;
  return `${origin}/#${PAIRING_FRAGMENT_PARAM}=${key}`;
}

const announced = new Set<string>();

/**
 * Print the pairing link for a pod origin once per process. stderr, like the
 * secure-bridge banner, so it never lands in an MCP stdio stream.
 */
export function announcePairingOnce(comfyuiUrl: string, key: string): void {
  const origin = podOrigin(comfyuiUrl);
  const link = pairingLink(comfyuiUrl, key);
  if (!origin || !link || announced.has(origin)) return;
  announced.add(origin);
  // The desktop app opens the link itself, and what this process prints goes into a
  // log that people share.
  if (process.env.COMFYUI_MCP_QUIET_PAIRING === "1") {
    keepAddressShort(origin);
    process.stderr.write(`[secure-bridge] open ${shortenAddresses(origin)} from the ComfyUI MCP app to pair its panel\n`);
    return;
  }
  process.stderr.write(
    [
      "",
      "════════════════════════════════════════════════════════════════════",
      " ComfyUI MCP — pair this pod's panel (once per pod)",
      "════════════════════════════════════════════════════════════════════",
      ` Open this link in your browser to pair ${origin}:`,
      `   ${link}`,
      "",
      " Or paste this code into the pod's Agent Panel. Press the gear",
      " at the top of the panel: the pairing card is first in that",
      " menu. (Panel 0.15.189 and older: Settings → Advanced → Pairing",
      " code.)",
      `   ${key}`,
      "",
      " The panel only uses a bridge advertised by a paired comfyui-mcp, so",
      " nobody else who can reach the pod can redirect your API keys. Keep",
      " this code private.",
      "════════════════════════════════════════════════════════════════════",
      "",
    ].join("\n") + "\n",
  );
}

/** Test seam: forget which origins were announced and advertised to. */
export function resetPairingAnnouncementsForTests(): void {
  announced.clear();
  advertisedOrigins.clear();
}

/** Domain-separation prefix for the browser's proof. Must match the panel. */
export const BRIDGE_PROOF_PREFIX = "cmcp-bridge-proof-v1\n";

/**
 * What a paired browser sends in its hello: HMAC-SHA256(K, prefix + ticket).
 *
 * The pod serves the advertised URL to anyone who can reach it, so what that URL
 * carries is only a ticket. K never passes through the pod, so the proof shows the
 * connection comes from the browser the user paired.
 */
export function bridgeProof(key: string, ticket: string): string {
  return createHmac("sha256", key).update(BRIDGE_PROOF_PREFIX + ticket).digest("hex");
}

/** Pod origins this process has advertised to, with the pairing keys that may open the
 *  bridge. Kept here so that a stranger's bad proof costs no file read. */
const advertisedOrigins = new Map<string, string>();

export function noteAdvertisedTo(comfyuiUrl: string, key: string): void {
  const origin = podOrigin(comfyuiUrl);
  if (origin) advertisedOrigins.set(origin, key);
}

/** Is `proof` the one a browser paired with a pod we advertised to would send? */
export function bridgeProofOk(ticket: string, proof: unknown): boolean {
  if (typeof proof !== "string" || !/^[0-9a-f]{64}$/.test(proof)) return false;
  const given = Buffer.from(proof);
  for (const key of advertisedOrigins.values()) {
    if (timingSafeEqual(given, Buffer.from(bridgeProof(key, ticket)))) return true;
  }
  return false;
}
