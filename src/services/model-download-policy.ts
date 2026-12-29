import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { ModelError } from "../utils/errors.js";

const bundled: unknown = createRequire(import.meta.url)("../../scripts/model-download-policy.json");

// This list records reviewed source restrictions. It does not certify an
// unlisted model, inspect outputs, or send a user's model choices anywhere.
// Keep the scheme and matching rules in sync with the panel's Python route.
const HF = new Set(["huggingface.co", "www.huggingface.co", "hf.co", "www.hf.co", "hf-mirror.com", "www.hf-mirror.com"]);
const RULE = /^(?:hf:[\w.-]+\/[\w.-]+|civitai:[1-9]\d*|url:[a-z0-9._-]+\/[^?#\r\n]+)$/i;

function refusal(reason: string): ModelError {
  return new ModelError(
    "MODEL_DOWNLOAD_BLOCKED: " + reason + " Do not retry or switch sources. Contact the operator for review.",
    { code: "MODEL_DOWNLOAD_BLOCKED", retryable: false },
  );
}

function parsePolicy(input: unknown): string[] {
  if (input && typeof input === "object" && "version" in input && input.version === 1 &&
      "deny" in input && Array.isArray(input.deny) && Object.keys(input).length === 2 &&
      input.deny.every((rule) => typeof rule === "string" && RULE.test(rule))) {
    return input.deny.map((rule: string) => rule.toLowerCase().replace(/\/+$/, ""));
  }
  throw refusal("Invalid model download policy.");
}

function rules(): Set<string> {
  // Re-read operator changes on every decision, including after a long queue
  // wait. Never attach the source URL, the policy contents or a path to errors.
  const deny = new Set(parsePolicy(bundled));
  const path = process.env.COMFYUI_MCP_MODEL_POLICY_FILE;
  if (path) {
    try {
      for (const rule of parsePolicy(JSON.parse(readFileSync(path, "utf8")))) deny.add(rule);
    } catch {
      throw refusal("The operator's model download policy is unreadable or invalid.");
    }
  }
  return deny;
}

function hostname(u: URL): string {
  return u.hostname.toLowerCase().replace(/\.+$/, "");
}

// Keep the original spelling of signed URLs. Only a Hugging Face file page
// changes form, at the boundary of an explicit download or manifest install.
export function resolveModelDownloadUrl(value: string): string {
  let url: URL;
  try { url = new URL(value); } catch { return value; }
  if (!HF.has(hostname(url)) || !/^https?:$/.test(url.protocol)) return value;
  const path = url.pathname.replace(/^(\/(?:datasets\/)?[^/]+\/[^/]+)\/blob\/(?=[^/]+\/.)/, "$1/resolve/");
  if (path === url.pathname) return value;
  url.pathname = path;
  return url.href;
}

function checkSource(source: string, denied: Set<string>): void {
  let u: URL;
  try { u = new URL(source); } catch { return; } // transport validates other inputs
  const host = hostname(u);
  let path: string;
  try {
    path = decodeURIComponent(u.pathname).toLowerCase().replace(/\/+$/, "");
  } catch {
    throw refusal("Cannot identify the model source.");
  }
  const keys = ["url:" + host + path];
  let hf = HF.has(host);
  const mirror = process.env.HF_ENDPOINT?.trim();
  if (mirror && /^https?:\/\//i.test(mirror)) {
    try {
      const base = new URL(mirror);
      const prefix = decodeURIComponent(base.pathname).toLowerCase().replace(/\/+$/, "");
      if (base.origin === u.origin && path.startsWith(prefix + "/")) {
        hf = true;
        path = path.slice(prefix.length);
      }
    } catch { /* Same as an unconfigured mirror. */ }
  }
  if (hf) {
    const [owner, repo] = path.replace(/^\/datasets\//, "/").replace(/^\/+/, "").split("/");
    if (owner && repo) keys.push("hf:" + owner + "/" + repo);
    // The upstream page, resolved file and configured mirror identify the
    // same file. A file-specific restriction must apply to all three.
    const canonical = path.replace(/^(\/(?:datasets\/)?[^/]+\/[^/]+)\/blob\//, "$1/resolve/");
    keys.push("url:huggingface.co" + canonical,
      "url:huggingface.co" + canonical.replace(/^(\/(?:datasets\/)?[^/]+\/[^/]+)\/resolve\//, "$1/blob/"));
  }
  if (/(^|\.)civitai\.(com|red)$/.test(host)) {
    const id = /^\/api\/download\/models\/(\d+)(?:\/|$)/.exec(path)?.[1];
    if (id) keys.push("civitai:" + id.replace(/^0+/, ""));
    for (const [key, value] of u.searchParams) {
      if (key.toLowerCase() === "modelversionid") keys.push("civitai:" + value.replace(/^0+/, ""));
    }
  }
  if (keys.some((key) => denied.has(key))) throw refusal("This source is restricted.");
}

export function assertModelDownloadAllowed(...sources: string[]): void {
  const denied = rules();
  if (denied.size) for (const url of sources) checkSource(url, denied);
}

export function assertCivitaiVersionAllowed(id: number): void {
  assertModelDownloadAllowed("https://civitai.com/api/download/models/" + id);
}
