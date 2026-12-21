import tls from "node:tls";
import { describeFetchFailure, ModelError } from "../utils/errors.js";

const trustFailures = new Set([
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "UNABLE_TO_GET_ISSUER_CERT",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "SELF_SIGNED_CERT_IN_CHAIN",
]);

// Report observations from the running MCP process. Never echo a path,
// NODE_OPTIONS, proxy URL, certificate, or raw error from the TLS provider.
export function nodeTrustSummary(): string {
  const env = process.env;
  const options = [...(env.NODE_OPTIONS ?? "").split(/\s+/), ...process.execArgv];
  const systemFlag = options.includes("--use-system-ca");
  const proxies = ["HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY", "NO_PROXY"]
    .filter(key => env[key] || env[key.toLowerCase()]);
  let extra = "unknown";
  // The minimum supported Node lacks this API. The env value alone cannot
  // establish that Node actually loaded any extra certificates at startup.
  try {
    if (typeof tls.getCACertificates === "function") {
      extra = String(tls.getCACertificates("extra").length);
    }
  } catch {
    // Leave the count unknown without exposing a loader error.
  }
  return [
    `Node ${process.version}`,
    `NODE_EXTRA_CA_CERTS is ${env.NODE_EXTRA_CA_CERTS ? "set" : "unset"} (extra CA count: ${extra})`,
    `--use-system-ca is ${systemFlag ? "present" : "absent"} in startup options`,
    `NODE_USE_SYSTEM_CA=1: ${env.NODE_USE_SYSTEM_CA === "1" ? "yes" : "no"}`,
    `proxy variables set: ${proxies.join(", ") || "none"}`,
  ].join(" | ");
}

export function modelTrustError(err: unknown, provider: string): ModelError | null {
  const { code } = describeFetchFailure(err);
  if (!code || !trustFailures.has(code)) return null;
  return new ModelError(
    `${provider} HTTPS certificate verification failed (${code}). ${nodeTrustSummary()}. ` +
      "These settings do not establish trust in the server certificate or identify its issuer. " +
      "Check the launcher's trusted CA configuration, then restart the launcher. " +
      "Keep certificate verification enabled.",
    { provider, network: true, tls: true, code },
  );
}
