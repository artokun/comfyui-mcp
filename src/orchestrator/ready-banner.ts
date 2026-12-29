// Ready-banner text (#376) — extracted as a PURE builder so the connect handler
// and the later "real model learned" correction render the SAME phrasing, and so
// it is unit-testable.
//
// The bug (#376): the greeting is sent at HELLO time, before the SDK's init
// message reports the actually-resolved model — so the Claude/default path's
// label was the pre-init env default (COMFYUI_MCP_PANEL_MODEL ?? "claude-opus-5"),
// not the model the agent actually runs. Threading the resolved model through
// onSession lets us RE-SEND a corrected banner (bannerCorrection below) once the
// real model is known.

import { openAiKeyProvider } from "../services/openai-provider-registry.js";
import { processLocale, trFor } from "../i18n/index.js";
import { remoteServerName } from "../services/credential-addresses.js";

/**
 * The "🟢 comfyui-mcp agent ready — <label> …" greeting for a given backend, with
 * `label` (the model/agent name) substituted in. `customBaseUrl` is the
 * address of the server, for the custom-endpoint and the Ollama backend. Mirrors the connect-handler's provider phrasing
 * exactly so an initial banner and a later correction are identical but for the
 * model name.
 *
 * LOCALE. This text is pushed as a `say` frame, so it lands in a chat bubble inside a
 * specific panel tab and belongs in THAT reader's language — hence `trFor`, not `tr`.
 * `locale` is what the panel said in its hello. An older panel says nothing, and then we
 * fall back to the process locale (`--lang` / `COMFYUI_MCP_LANG` / `LANG`), which on a
 * loopback install is the same person's own setting and is a far better guess than
 * hard-coding English.
 *
 * The 🟢/⚠️ markers are NOT translated. They are the status signal a reader scans for
 * before reading a word, they mean the same thing in every language, and a catalog
 * that drops or swaps one changes what the line asserts — so each fallback carries
 * its marker and every translation is expected to reproduce it verbatim.
 */
export function readyBannerText(
  backend: string,
  label: string,
  customBaseUrl = "",
  locale?: string,
): string {
  // `||`, not `??`: an unset panel language serializes as "" far more often than as
  // undefined, and an empty string is not a locale — it would resolve to English and
  // quietly skip the `--lang` the user actually set.
  const loc = locale || processLocale();
  const t = (key: string, fallback: string) => trFor(loc, key, fallback, { label, url: customBaseUrl });
  const reg = openAiKeyProvider(backend);
  if (reg) return reg.readyMessage(label, loc);
  switch (backend) {
    case "dsh": {
      try {
        const route: unknown = JSON.parse(label);
        if (Array.isArray(route) && route.length === 2 && route.every((s) => typeof s === "string")) {
          label = route.join(" · ");
        }
      } catch { /* A human-readable label already needs no decoding. */ }
      return t("banner.ready.dsh", "Connected to DeepSeek Harness (DSH) with {label}.");
    }
    case "codex":
      return t("banner.ready.codex", "🟢 comfyui-mcp agent ready — {label} on your Codex (ChatGPT) account. Ask away.");
    case "chatgpt":
      return t("banner.ready.chatgpt", "🟢 comfyui-mcp agent ready — {label} on your ChatGPT subscription (direct OAuth). Ask away.");
    case "gemini":
      return t("banner.ready.gemini", "🟢 comfyui-mcp agent ready — {label} on your Google account (Gemini Code Assist). Ask away.");
    case "antigravity":
      return t("banner.ready.antigravity", "🟢 comfyui-mcp agent ready — {label} on your Google AI subscription via Antigravity CLI. Note: agy turns show final answers only (no live tool progress). Ask away.");
    case "pi":
      // Deliberately hedged: readiness for pi is a DISK check (a well-formed,
      // present credential), never a proven-working one — a revoked key or a
      // spent quota only shows up on the first real turn, so don't promise more
      // than "we found a credential" (#491). The hedge is the POINT of this
      // string, so it has to survive translation — keep it in every catalog.
      return t("banner.ready.pi", "🟢 comfyui-mcp agent ready — {label} via the pi CLI on your own provider credential (found on this machine; pi checks it on your first message). Note: pi has no ComfyUI tools (no MCP) — it works with its own coding tools on the local workspace, not the panel canvas. Ask away.");
    case "grok":
      return t("banner.ready.grok", "🟢 comfyui-mcp agent ready — {label} on your Grok (xAI) account. Ask away.");
    case "ollama": {
      const server = remoteServerName(customBaseUrl);
      if (server) {
        return trFor(loc, "banner.ready.ollama_remote", "🟢 comfyui-mcp agent ready — {label} on {server}. Small open models are slower and simpler than frontier ones — expect fewer frills. Ask away.", { label, server });
      }
      return t("banner.ready.ollama", "🟢 comfyui-mcp agent ready — {label} on this computer via Ollama (no account, no API key). Small local models are slower and simpler than frontier ones — expect fewer frills. Ask away.");
    }
    case "lmstudio":
      return t("banner.ready.lmstudio", "🟢 comfyui-mcp agent ready — {label} running locally via LM Studio (no account, no API key). Small local models are slower and simpler than frontier ones — expect fewer frills. Ask away.");
    case "llamacpp":
      return t("banner.ready.llamacpp", "🟢 comfyui-mcp agent ready — {label} running locally via llama.cpp (no account, no API key). Small local models are slower and simpler than frontier ones — expect fewer frills. Ask away.");
    case "custom":
      return t("banner.ready.custom", "🟢 comfyui-mcp agent ready — {label} via your custom endpoint ({url}). Ask away.");
    case "openrouter":
      return t("banner.ready.openrouter", "🟢 comfyui-mcp agent ready — {label} via OpenRouter (hosted API, your OPENROUTER_API_KEY). Ask away.");
    case "copilot":
      return t("banner.ready.copilot", "🟢 comfyui-mcp agent ready — {label} on your GitHub Copilot subscription (⚠️ experimental, ToS risk — you opted in). Ask away.");
    default:
      return t("banner.ready.claude", "🟢 comfyui-mcp agent ready — {label} on your Claude subscription. Ask away.");
  }
}

/**
 * The model name a fresh greeting advertises. A model the SDK already resolved
 * for this tab wins (#376: init can race ahead of the greeting), but only when it
 * was resolved by the backend the tab is greeting for NOW. The map outlives a
 * backend switch, so without that check a tab that ran Claude and then switched
 * to Ollama greeted with "claude-opus-5-5 running locally via Ollama".
 */
export function greetingLabel(
  resolved: { backend: string; model: string } | undefined,
  backend: string,
  fallback: string,
): string {
  return resolved && resolved.backend === backend ? resolved.model : fallback;
}

/**
 * Decide the CORRECTED ready banner to re-send once the SDK reports the real model
 * (#376), or `null` when no correction is warranted. Returns a banner ONLY when:
 *   - a banner WAS actually advertised for this tab (`advertisedLabel` is a
 *     non-empty string) — a resume/reconnect never greeted, so an EMPTY map must
 *     NOT be read as a mismatch and produce a spurious banner; and
 *   - the resolved model is a non-empty string that DIFFERS from that label.
 * So a correct initial banner never duplicates, and a resumed session with no
 * prior greeting is never corrected.
 */
export function bannerCorrection(opts: {
  backend: string;
  advertisedLabel: string | undefined;
  resolvedModel: string | undefined;
  customBaseUrl?: string;
  /** Language of the tab this correction is destined for — see readyBannerText. */
  locale?: string;
}): string | null {
  const { backend, advertisedLabel, resolvedModel, customBaseUrl = "", locale } = opts;
  if (typeof advertisedLabel !== "string" || !advertisedLabel) return null;
  if (typeof resolvedModel !== "string" || !resolvedModel.trim()) return null;
  if (resolvedModel === advertisedLabel) return null;
  return readyBannerText(backend, resolvedModel, customBaseUrl, locale);
}

interface Greeting {
  backend: string;
  advertised?: string;
  resolved?: { backend: string; model: string };
  chosen?: boolean;
  probe?: { route: string; at: number };
}

/** Readiness belongs to a socket and provider. Saving or switching a workflow
 * changes the route on the same socket. A reconnect can reuse the same route
 * on a completely different socket and needs its own acknowledgment. */
export class ReadyBanners {
  private readonly states = new WeakMap<object, Greeting>();

  begin(socket: object, route: string, backend: string, now = Date.now()) {
    const previous = this.states.get(socket);
    const state: Greeting = previous?.backend === backend ? previous : { backend };
    if (state.probe?.route === route && now - state.probe.at < 4_000) return;
    const probe = { route, at: now };
    state.probe = probe;
    this.states.set(socket, state);
    return {
      current: (owner: object | undefined, selected: string) =>
        owner === socket && selected === backend && this.states.get(socket)?.probe === probe,
      greeting: (fallback: string) => {
        if (state.advertised !== undefined) return;
        const label = greetingLabel(state.resolved, backend, fallback);
        state.advertised = label;
        return label;
      },
    };
  }

  resolve(socket: object, backend: string, model: string | undefined, customBaseUrl: string, locale?: string) {
    const state = this.states.get(socket);
    if (!state || state.backend !== backend || !model?.trim()) return null;
    state.resolved = { backend, model };
    if (state.chosen) return null;
    const corrected = bannerCorrection({ backend, advertisedLabel: state.advertised, resolvedModel: model, customBaseUrl, locale });
    if (corrected) state.advertised = model;
    return corrected;
  }

  /** The person chose a model themselves, and the panel says so in the chat: from here on
   *  the greeting needs no correction. */
  chosen(socket: object | undefined): void {
    const state = socket && this.states.get(socket);
    if (state) state.chosen = true;
  }

  forget(socket: object | undefined): void {
    if (socket) this.states.delete(socket);
  }
}

/** The answer of the server that is in use when it comes: asks again when `address` has
 *  changed meanwhile. */
export async function whileInUse<T>(address: () => string, ask: () => Promise<T>): Promise<T> {
  for (;;) {
    const asked = address();
    const answer = await ask();
    if (address() === asked) return answer;
  }
}
