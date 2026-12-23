// The agent providers on this computer and what each still needs, for the desktop
// app. It runs before a bridge exists, so it is a command and not an endpoint.
import { BACKEND_LABELS } from "../services/env-capabilities.js";
import { chosenOllamaBaseUrl } from "../services/ollama-address.js";
import { getAgentSettings } from "../services/panel-settings.js";
import { CREDENTIAL_SLOTS, hydrateAgentSecretsIntoEnv } from "../services/panel-secrets.js";
import {
  allBackendReadiness,
  discoverBackendAvailability,
  KNOWN_BACKENDS,
  type BackendReadiness,
} from "./backend-readiness.js";

export interface AgentListing {
  id: string;
  label: string;
  ready: boolean;
  /** What is missing when it isn't ready: an API key, the program, a sign-in,
   *  starting its local server, or an address.
   *  "model" comes with `ready: true`: the local server runs and can be started with,
   *  but the person still has to install or pick a model. Older apps would read an
   *  unknown value on a provider that isn't ready as "not signed in" and refuse it. */
  needs: "key" | "install" | "login" | "start" | "address" | "model" | null;
}

const LOCAL_SERVERS = new Set(["ollama", "lmstudio", "llamacpp"]);
const KEY_SLOTS = new Set(CREDENTIAL_SLOTS.map((slot) => slot.id));

export function describeAgent(entry: BackendReadiness): AgentListing {
  const local = LOCAL_SERVERS.has(entry.backend);
  // Claude and the local servers report `ready` when they are merely installed.
  const needsModel = entry.needs === "model";
  const ready = local || entry.backend === "claude" ? entry.available === true || needsModel : entry.ready;
  const needs = needsModel
    ? "model"
    : ready
    ? null
    : entry.backend === "custom"
      ? "address"
      : KEY_SLOTS.has(entry.backend)
        ? "key"
        : !entry.cli
          ? "install"
          : local
            ? "start"
            : "login";
  return { id: entry.backend, label: BACKEND_LABELS[entry.backend] ?? entry.backend, ready, needs };
}

export async function listAgents(): Promise<AgentListing[]> {
  hydrateAgentSecretsIntoEnv();
  const { backends } = allBackendReadiness(KNOWN_BACKENDS);
  // The same addresses the bridge will use, or a server on another port or computer
  // is listed as not set up.
  const settings = getAgentSettings();
  const saved = settings.ollama;
  const found = await discoverBackendAvailability(backends, {
    ollamaBaseUrl: chosenOllamaBaseUrl(saved?.baseUrl),
    ollamaApi: (process.env.COMFYUI_MCP_OLLAMA_API || saved?.api) === "openai" ? "openai" : "ollama",
    lmstudioBaseUrl: process.env.COMFYUI_MCP_LMSTUDIO_HOST,
    llamacppBaseUrl: process.env.COMFYUI_MCP_LLAMACPP_HOST,
    chosenModels: {
      ollama: process.env.COMFYUI_MCP_OLLAMA_MODEL || saved?.model,
      lmstudio: process.env.COMFYUI_MCP_LMSTUDIO_MODEL || settings.lmstudio?.model,
    },
    preferredModels: settings.preferredModels,
  });
  // Copilot is experimental and only offered in the panel, behind its warning.
  return found.filter((entry) => !entry.experimental).map(describeAgent);
}
