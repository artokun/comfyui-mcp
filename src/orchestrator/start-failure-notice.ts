/**
 * PER-TAB start-failure notice (issue #250, extracted for testability — issue
 * #255 review finding 5): when a tab's agent backend rejects at
 * prepare()/first-connect (an invalid API key 401ing on an OpenAI-dialect
 * provider, an unreachable endpoint), the orchestrator degrades THAT tab only.
 * This module builds the exact bridge frames the orchestrator pushes:
 *
 *   1. an honest `say` naming the provider, with check-your-key guidance
 *      (hint selected via the OpenAI-key provider registry when the backend is
 *      a registered key provider, with openrouter/custom/generic fallbacks);
 *   2. a degraded `ack` so the panel shows the real state;
 *   3. `turn: done` — the user_message path already pushed turn:"working", and
 *      the panel clears its thinking spinner ONLY on turn:"done"; without this
 *      the degraded tab sits on a live spinner for the 120s safety timeout
 *      (adversarial review of #253, finding 1).
 *
 * The manager reports failures under the COMPOSITE agent key
 * (`panelTabId::backend`); frames must go to the PANEL tab, so the composite
 * key is split here on its LAST separator (a panel tab id never contains "::";
 * backend names never do).
 *
 * The `say` is HUMAN-facing and names panel controls ("Settings → Custom
 * endpoint", "the API Keys card"), so it renders in the DESTINATION TAB's panel
 * language rather than the process's. There is usually more than one destination
 * — #884's conversation spans every tab on the failed backend, and those panels
 * can be in different languages — so the sentence also lives on its own in
 * `startFailureSay()`, which the orchestrator calls once per recipient. `locale`
 * defaults to English throughout, so every existing caller and test keeps its
 * exact current output. The `ack` and `turn` frames beside it are machine state
 * and stay untranslated.
 */
import { trFor } from "../i18n/index.js";
import { remoteServerName } from "../services/credential-addresses.js";
import { openAiKeyProvider } from "../services/openai-provider-registry.js";
import type { NeededModel } from "./agent-backend.js";

export const AGENT_KEY_SEP = "::";

/** The panel tab id half of a composite agent key (the whole key when bare). */
export function panelTabOfKey(key: string): string {
  const i = key.lastIndexOf(AGENT_KEY_SEP);
  return i >= 0 ? key.slice(0, i) : key;
}

/** The backend half of a composite agent key (`fallback` when bare). */
export function backendOfKey(key: string, fallback: string): string {
  const i = key.lastIndexOf(AGENT_KEY_SEP);
  return i >= 0 ? key.slice(i + AGENT_KEY_SEP.length) : fallback;
}

/** Check-your-credentials guidance for a backend that failed to start, in `locale`.
 *  The provider label and env-var name are interpolated, never translated: they are the
 *  literal strings the user has to find in the API Keys card and in their shell. */
export function startFailureHint(backend: string, locale = "en"): string {
  const reg = openAiKeyProvider(backend);
  if (reg) {
    return trFor(
      locale,
      "say.start_failure.hint.key_provider",
      "Check your {provider} API key in the API Keys card ({env}), then Disconnect → Connect to retry.",
      { provider: reg.slotLabel, env: reg.envKeys[0] },
    );
  }
  if (backend === "openrouter") {
    return trFor(
      locale,
      "say.start_failure.hint.openrouter",
      "Check your OpenRouter API key in the API Keys card (OPENROUTER_API_KEY), then Disconnect → Connect to retry.",
    );
  }
  if (backend === "custom") {
    return trFor(
      locale,
      "say.start_failure.hint.custom",
      "Check the base URL and API key in Settings → Custom endpoint, then Disconnect → Connect to retry.",
    );
  }
  // Its own message says what to do about the server.
  if (backend === "ollama") return trFor(locale, "say.start_failure.hint.ollama", "Then send a message to try again.");
  return trFor(
    locale,
    "say.start_failure.hint.generic",
    "Check the provider's credentials/login, then Disconnect → Connect to retry.",
  );
}

/** A server for local models wants a key. The panel puts a button for it below this. */
export function missingKeySay({ address, refused }: { address: string; refused: boolean }, locale = "en"): string {
  const server = remoteServerName(address) ?? new URL(address).host;
  return `⚠️ ${
    refused
      ? trFor(locale, "say.server_key.refused", "{server} doesn't accept the saved key. Enter the right one under API Keys.", { server })
      : trFor(locale, "say.server_key.missing", "{server} asks for a key. Add it under API Keys.", { server })
  }`;
}

/** Only models that Auto doesn't load by itself. The panel puts a button for `model` below this. */
export function needsModelSay({ address, model, size, only }: NeededModel, locale = "en"): string {
  const server = remoteServerName(address) ?? "Ollama";
  const gb = size === undefined ? "" : `${(size / 1e9).toFixed(1)} GB`;
  return `⚠️ ${
    !model
      ? trFor(locale, "say.large_model.unknown_sizes", "{server} doesn't say how large its models are, so Auto doesn't load one. Pick one in the model menu.", { server })
      : !gb
      ? trFor(locale, "say.large_model.only_unknown", "{server} has only one model for the agent, {model}, and doesn't say how large it is. Auto doesn't load it unless you pick it.", { server, model })
      : only
      ? trFor(locale, "say.large_model.only", "{server} has only one model for the agent, {model} ({size}). Auto doesn't load one above 20 GB unless you pick it.", { server, model, size: gb })
      : trFor(locale, "say.large_model.smallest", "{server} has only models that Auto doesn't load, because they are above 20 GB or don't show their size. The smallest is {model} ({size}). Pick one to use it.", { server, model, size: gb })
  }`;
}

/** An agent waits because npm is replacing our files. */
export function updateWaitSay(locale = "en"): string {
  return `⏳ ${trFor(
    locale,
    "say.update.waiting",
    "An update of ComfyUI-MCP is being installed. Your message is kept and sent as soon as it's done, usually in less than a minute.",
  )}`;
}

/** The files are still incomplete after the wait. The usual hint about logins would be wrong here. */
export function updateIncompleteSay(locale = "en"): string {
  return `⚠️ ${trFor(
    locale,
    "say.update.incomplete",
    "An update of ComfyUI-MCP isn't finished after a minute, so the agent couldn't start. Your message is kept and sent together with your next one. Wait a little and write again. If this stays, install ComfyUI-MCP again and restart it.",
  )}`;
}

/** The provider was changed before these messages were answered. They are not passed on, and not
 *  quoted: this line lands in the new provider's chat, and what was written to a local model must not
 *  reach a cloud provider without the user's doing. */
export function unansweredSay(provider: string, locale = "en"): string {
  return `⚠️ ${trFor(
    locale,
    "say.switch.unanswered",
    "What you last wrote to {provider} got no answer, because the provider was changed first. You'll find it in your chat with {provider}. Send it again if you still want an answer.",
    { provider },
  )}`;
}

/** The turn failed after it had begun an action. Whether to run it again is the user's choice. */
export function stoppedMidActionSay(provider: string, locale = "en", error?: string): string {
  return `⚠️ ${trFor(
    locale,
    "say.stopped_mid_action",
    "The {provider} agent stopped unexpectedly after it had begun an action. It isn't sent the task again by itself, because the action could then run twice. Check what has already happened, for example on the canvas and in the queue. Then send your message again, or write how to go on.",
    { provider },
  )}${error ? `\n\n${error}` : ""}`;
}

const QUOTE_CHARS = 300;

/** Two sessions ended while they worked on these messages. They are quoted, since the user may have
 *  written others in the meantime. None: it was a notice of the panel's own, which the user never saw. */
export function messageDroppedSay(
  provider: string,
  said: string[],
  opts: { error?: string; fresh: boolean },
  locale = "en",
): string {
  const note = !said.length
    ? trFor(
        locale,
        "say.message_dropped_notice",
        "The {provider} agent stopped unexpectedly twice on a notice that the panel had sent it by itself, for example about a finished run. You can go on writing here.",
        { provider },
      )
    : trFor(
        locale,
        "say.message_dropped",
        "The {provider} agent stopped unexpectedly twice on the message below. It isn't sent again, not even together with your next one. You can go on writing here. If you still need an answer, send it again. If the agent stops again, write the message differently or leave out its attachments.",
        { provider },
      );
  const fresh = trFor(
    locale,
    "say.message_dropped_fresh",
    "The agent now also starts a new conversation, because the old one made it stop. It no longer knows what was said here before.",
  );
  const quotes = said.map((text) => {
    const line = text.replace(/\s+/g, " ").trim();
    return `> ${line.length > QUOTE_CHARS ? `${line.slice(0, QUOTE_CHARS)}…` : line}`;
  });
  return [`⚠️ ${note}`, ...(opts.fresh ? [fresh] : []), ...quotes, ...(opts.error ? [opts.error] : [])].join("\n\n");
}

export interface StartFailureNotice {
  /** The PANEL tab the frames must be pushed to (composite key split). */
  panelTab: string;
  /** The backend half of the composite key (names the provider in the say). */
  backend: string;
  /** Bridge frames, in push order: say → degraded ack → turn done. */
  frames: Array<Record<string, unknown>>;
}

/**
 * The HUMAN-facing bubble for a start failure, in `locale`.
 *
 * Exported separately from the notice below because the conversation this is announced to
 * can span several tabs whose panels are in DIFFERENT languages: the orchestrator renders
 * this once per recipient, while the `ack`/`turn` frames beside it are machine state and fan
 * out unchanged. This IS the sentence — `buildStartFailureNotice` calls it too rather than
 * holding a second copy, so the delivered text and the tested text cannot drift apart.
 */
export function startFailureSay(backend: string, message: string, locale = "en"): string {
  // ⚠️ outside the translated span — a status marker, not prose, and the same in every
  // language. `message` is the provider's own error text and is passed through verbatim;
  // trFor interpolates in ONE pass, so a `{hint}`-looking sequence inside it stays literal.
  return `⚠️ ${trFor(
    locale,
    "say.start_failure.notice",
    "The {backend} agent could not start: {message} — {hint}",
    { backend, hint: startFailureHint(backend, locale), message },
  )}`;
}

/**
 * Build the per-tab degradation frames for a start failure on `key`.
 *
 * The `say` here is ENGLISH, deliberately and always. The orchestrator does not deliver this
 * copy of it — it re-renders the sentence per recipient through `startFailureSay`, because one
 * conversation can span panels in different languages. A `locale` parameter on this function
 * would therefore be exercised only by its own tests, pinning a path production never takes;
 * the two could then drift apart with everything still green.
 */
export function buildStartFailureNotice(
  key: string,
  message: string,
  defaultBackend: string,
): StartFailureNotice {
  const backend = backendOfKey(key, defaultBackend);
  return {
    panelTab: panelTabOfKey(key),
    backend,
    frames: [
      { type: "say", text: startFailureSay(backend, message) },
      { type: "ack", ok: false, kind: "degraded" },
      { type: "turn", state: "done" },
    ],
  };
}
