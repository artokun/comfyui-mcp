// The keys for Ollama (as an OpenAI-compatible endpoint), the Custom endpoint and OpenRouter,
// and what the person is told about where a key goes. Whether a key may go to an address is
// decided in credential-addresses.ts.

import { isShellProvided } from "../env-file.js";
import { trFor } from "../i18n/index.js";
import {
  OPENROUTER_ORIGIN,
  isSetFor,
  mayCarry,
  originOf,
  setCurrentAddress,
  COMFYUI_PAIRING,
  startIsUnknown,
  takeUntold,
  type AddressedCredential,
} from "./credential-addresses.js";
import { podAnswerIsMissing } from "./own-pods.js";
import { hasKeyEntry, modelServerKey, noteModelServerKey } from "./model-server-keys.js";
import { scanModelServer, type ModelServerScan } from "./model-server-scan.js";
import { ollamaAddress } from "./ollama-address.js";
import { getAgentSettings } from "./panel-settings.js";

export const OPENROUTER_BASE_URL = `${OPENROUTER_ORIGIN}/api/v1`;

export type KeyedEndpoint = "ollama" | "custom";
export const KEY_NAME = {
  ollama: "COMFYUI_MCP_OLLAMA_API_KEY",
  custom: "COMFYUI_MCP_CUSTOM_API_KEY",
} as const;

/** The address in use. `saved` is the one from the panel's settings. */
export function endpointAddress(provider: KeyedEndpoint, saved: string | undefined): string {
  return provider === "ollama"
    ? ollamaAddress(process.env.COMFYUI_MCP_OLLAMA_BASE_URL?.trim() || saved?.trim())
    : process.env.COMFYUI_MCP_CUSTOM_BASE_URL || (saved ?? "");
}

for (const provider of ["ollama", "custom"] as const) {
  setCurrentAddress([KEY_NAME[provider]], () => endpointAddress(provider, getAgentSettings()[provider]?.baseUrl));
}

/** The key to send to this address, if one may go there. */
export function endpointKey(provider: KeyedEndpoint, address: string): string | undefined {
  // Entered for exactly this server.
  const own = provider === "ollama" ? modelServerKey(address) : undefined;
  if (own) return own;
  const names: AddressedCredential[] = provider === "ollama" ? [KEY_NAME.ollama, "OPENROUTER_API_KEY"] : [KEY_NAME.custom];
  for (const name of names) {
    const key = process.env[name];
    if (key && mayCarry(name, address)) return key;
  }
  return undefined;
}

/** The key for a server that is only being looked at. The one from the environment goes to the
 *  address it was set for, and not to whatever else runs on this computer. */
export function scanKey(address: string): string | undefined {
  const inUse = originOf(address) === originOf(endpointAddress("ollama", getAgentSettings().ollama?.baseUrl));
  return modelServerKey(address) ?? (inUse || isSetFor(KEY_NAME.ollama, address) || originOf(address) === OPENROUTER_ORIGIN ? endpointKey("ollama", address) : undefined);
}

/** What the server at this address has. That changes nothing here, except in an entry that
 *  is under API Keys already: it says how the server took its key. */
export async function scanOllamaServer(typed: string, signal?: AbortSignal): Promise<ModelServerScan> {
  const scan = await scanModelServer(typed, { keyFor: scanKey, signal });
  if (hasKeyEntry(scan.address)) {
    if (scan.status === "needs_key") noteModelServerKey(scan.address, scan.keySent ? "refused" : "missing");
    else if (scan.keySent) noteModelServerKey(scan.address, "accepted");
  }
  return scan;
}

/** The key for OpenRouter itself. Ollama's key counts while Ollama's address is OpenRouter. */
export function openrouterKey(ollamaAt: string): string | undefined {
  return (
    process.env.OPENROUTER_API_KEY ||
    (originOf(ollamaAt) === OPENROUTER_ORIGIN ? process.env[KEY_NAME.ollama] || undefined : undefined)
  );
}

/** Does this panel say which address the person confirmed? 1.3.0 is the first. */
export function panelConfirmsAddresses(version: string): boolean {
  const [, major, minor] = /^(\d+)\.(\d+)\./.exec(version) ?? [];
  return Number(major) > 1 || (Number(major) === 1 && Number(minor) >= 3);
}

// ── What the person is told ─────────────────────────────────────────────────

const code = (names: readonly string[]) => names.map((name) => `\`${name}\``).join(", ");

/** Keys that the panel can save. The others are set where ComfyUI-MCP is started. */
const canEnter = (name: string) => name !== KEY_NAME.ollama && name !== "COMFY_API_KEY" && !isShellProvided(name);

/** Said once per address. */
export function heldSay(names: readonly AddressedCredential[], address: string, locale = "en"): string | undefined {
  const untold = takeUntold(names, address);
  return untold.length ? heldText(untold, address, locale) : undefined;
}

export function heldText(names: readonly AddressedCredential[], address: string, locale = "en"): string {
  const vars = { key: code(names), to: originOf(address) ?? "" };
  return `⚠️ ${
    names.every(canEnter)
      ? trFor(
          locale,
          "say.key_address.held",
          "Not sent to {to}, because this address isn't confirmed: {key}. To use it there, update the ComfyUI-MCP panel and confirm the address, or enter the key again. If you didn't set this address, correct it in the settings.",
          vars,
        )
      : trFor(
          locale,
          "say.key_address.held_env",
          "Not sent to {to}, because this address isn't confirmed: {key}. To use it there, update the ComfyUI-MCP panel and confirm the address, or set the address where you set the key and restart ComfyUI-MCP. If you didn't set this address, correct it in the settings.",
          vars,
        )
  }`;
}

const podsOpenTold = new Set<string>();
/** The same for the login of ComfyUI, and for COMFYUI_PAIRING, the connection to its page. */
export function heldLoginSay(names: readonly AddressedCredential[], address: string, locale = "en"): string | undefined {
  if (podAnswerIsMissing(address)) {
    // Not counted as told: once RunPod has answered, there may be another reason.
    const to = originOf(address)!;
    if (names.every((name) => mayCarry(name, address)) || podsOpenTold.has(to)) return undefined;
    podsOpenTold.add(to);
    return `⚠️ ${trFor(
      locale,
      "say.key_address.runpod_open",
      "RunPod hasn't answered yet whether the pod at {to} is yours. Until then, the agent sends no login there and opens no secure connection for its panel. It keeps asking and goes on by itself.",
      { to },
    )}`;
  }
  const untold = takeUntold(names, address);
  if (!untold.length) return undefined;
  const login = untold.filter((name) => name !== COMFYUI_PAIRING);
  const url = new URL(address);
  const at = `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
  const vars = { key: code(login), to: url.origin, command: `\`comfyui-mcp connect ${at}\``, variable: "`COMFYUI_URL`" };
  const restart = startIsUnknown(address);
  const parts: string[] = [];
  if (login.length) {
    parts.push(
      trFor(locale, "say.key_address.held_login", "Not sent to {to}, because this address isn't confirmed: {key}.", vars),
    );
  }
  if (login.length < untold.length) {
    parts.push(
      trFor(
        locale,
        "say.key_address.pairing",
        "This agent opens no secure connection for the Agent panel on {to}, because the address isn't confirmed.",
        vars,
      ),
    );
  }
  parts.push(
    restart
      ? trFor(
          locale,
          "say.key_address.restart",
          "After its update, ComfyUI-MCP can't tell whether it was started with this address. If it was, restart ComfyUI-MCP once.",
          vars,
        )
      : trFor(
          locale,
          "say.key_address.comfyui_how",
          "If this is your ComfyUI, confirm the address in the panel (1.3.0 or newer), choose it in the ComfyUI MCP app, or start the agent with {command} or with {variable} set to this address.",
          vars,
        ),
  );
  if (!restart && login.length && login.every(canEnter)) {
    parts.push(trFor(locale, "say.key_address.enter_login", "You can also enter the login again.", vars));
  }
  return `⚠️ ${parts.join(" ")}`;
}

/** For Ollama or Custom: a key is there, but none goes to this address. Said once per address. */
export function heldKeySay(provider: KeyedEndpoint, address: string, locale = "en"): string | undefined {
  if (endpointKey(provider, address)) return undefined;
  if (process.env[KEY_NAME[provider]]) return heldSay([KEY_NAME[provider]], address, locale);
  // OpenRouter's key can't be confirmed for another server. On this computer none is expected.
  if (provider !== "ollama" || !process.env.OPENROUTER_API_KEY || mayCarry(KEY_NAME.ollama, address)) return undefined;
  if (!takeUntold(["OPENROUTER_API_KEY"], address).length) return undefined;
  return `⚠️ ${trFor(
    locale,
    "say.key_address.openrouter",
    "{key} is only for {openrouter} and isn't sent to {to}. If this server needs a key, set {own} where you set {key}, and restart ComfyUI-MCP.",
    { key: "`OPENROUTER_API_KEY`", own: `\`${KEY_NAME.ollama}\``, openrouter: OPENROUTER_ORIGIN, to: originOf(address) ?? "" },
  )}`;
}

/** After a key was entered: where it goes. `origin` is "" when no address is set. */
export function keySavedSay(name: string, origin: string, locale = "en"): string {
  return origin
    ? `🔒 ${trFor(
        locale,
        "say.key_address.saved",
        "{key} was saved for {to}. If this isn't the address you meant, correct the address and enter the key again.",
        { key: code([name]), to: origin },
      )}`
    : `⚠️ ${trFor(
        locale,
        "say.key_address.saved_none",
        "{key} was saved, but no address is set for it yet. Set the address, then enter the key again.",
        { key: code([name]) },
      )}`;
}

/** ComfyUI forwards to another address, where its login doesn't go along. */
export function heldAtRedirectSay(names: readonly string[], from: string, to: string, signIn: boolean, locale = "en"): string {
  if (signIn) {
    return `⚠️ ${trFor(
      locale,
      "say.key_address.redirect_signin",
      "{from} asks for a sign-in, so the login that was sent wasn't accepted. Check {key}.",
      { from, key: code(names) },
    )}`;
  }
  return `⚠️ ${trFor(
    locale,
    "say.key_address.redirect",
    "{from} forwards to {to}. Not sent along: {key}. If {to} is the right address, set it as the address of ComfyUI.",
    { from, to, key: code(names) },
  )}`;
}
