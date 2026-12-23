// The one place that decides where Ollama is. The provider list, the readiness
// check, the chat and the VRAM handoff all ask here, so they can't disagree.

export const DEFAULT_OLLAMA_ADDRESS = "http://127.0.0.1:11434";

/** Reads an address the way Ollama reads OLLAMA_HOST: the scheme and the port may be
 *  missing, and the port is 11434 only when the scheme is missing too. 0.0.0.0 and ::
 *  mean "listen everywhere" to the server, and a client can't connect to them on Windows. */
export function normalizeOllamaAddress(value: string): string {
  const raw = value.trim().replace(/^["']+|["']+$/g, "");
  let address = raw;
  if (raw === "ollama.com") address = "https://ollama.com";
  else if (raw && !raw.includes("://")) {
    const [, given, path] = /^([^/]*)(.*)$/s.exec(raw)!;
    let host = given;
    if (/^(:\d+)?$/.test(host)) host = `127.0.0.1${host}`;
    else if (!host.startsWith("[") && host.split(":").length > 2) host = `[${host}]`; // a bare IPv6 address
    address = `http://${host}${/:\d+$/.test(host) ? "" : ":11434"}${path}`;
  }
  try {
    const url = new URL(address);
    if (url.hostname === "0.0.0.0") url.hostname = "127.0.0.1";
    else if (url.hostname === "[::]") url.hostname = "[::1]";
    return url.href.replace(/\/+$/, "");
  } catch {
    return raw.replace(/\/+$/, ""); // let the request fail on what the person wrote
  }
}

/** `explicit` (the address saved in the panel, or one passed in), then
 *  COMFYUI_MCP_OLLAMA_BASE_URL, then OLLAMA_HOST, then the default. */
export function ollamaAddress(explicit?: string): string {
  const configured = [explicit, process.env.COMFYUI_MCP_OLLAMA_BASE_URL, process.env.OLLAMA_HOST].find((v) => v?.trim());
  return normalizeOllamaAddress(configured ?? DEFAULT_OLLAMA_ADDRESS);
}

/** The person's own choice. COMFYUI_MCP_OLLAMA_BASE_URL wins over the address saved in
 *  the panel, as it always has, so a launcher can pin it. */
export function chosenOllamaBaseUrl(saved: string | undefined): string | undefined {
  return process.env.COMFYUI_MCP_OLLAMA_BASE_URL?.trim() || saved?.trim() || undefined;
}
