// The agent providers on this computer and what each still needs, for the desktop
// app. It runs before a bridge exists, so it is a command and not an endpoint.
import { BACKEND_LABELS } from "../services/env-capabilities.js";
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
   *  starting its local server, or an address. */
  needs: "key" | "install" | "login" | "start" | "address" | null;
}

const LOCAL_SERVERS = new Set(["ollama", "lmstudio", "llamacpp"]);
const KEY_SLOTS = new Set(CREDENTIAL_SLOTS.map((slot) => slot.id));

export function describeAgent(entry: BackendReadiness): AgentListing {
  const local = LOCAL_SERVERS.has(entry.backend);
  // Claude and the local servers report `ready` when they are merely installed.
  const ready = local || entry.backend === "claude" ? entry.available === true : entry.ready;
  const needs = ready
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
  const found = await discoverBackendAvailability(backends);
  // Copilot is experimental and only offered in the panel, behind its warning.
  return found.filter((entry) => !entry.experimental).map(describeAgent);
}
