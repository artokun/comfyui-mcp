import { randomBytes } from "node:crypto";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

/**
 * Catches CivitAI's browser sign-in return on the user's own computer.
 *
 * CivitAI only returns to 127.0.0.1, which is this process's machine. Two callers:
 *
 * - civitai-panel-session.ts, which runs the CivitAI tab's sign-in itself.
 * - `civitai_return`, for older panels whose sign-in is run by ComfyUI. ComfyUI may
 *   be on another computer, so the panel hands it the address received here.
 *
 * The address carries a short-lived code. This listener cannot redeem it: whoever
 * started the sign-in holds the PKCE verifier and checks the state. It is never logged.
 */
export const CALLBACK_PATH = "/comfyui_mcp_panel/civitai/oauth/callback";
export const HOST = "127.0.0.1";
/** Matches how long either caller keeps a sign-in open. */
const TTL_MS = 600_000;
/** Any local page can hit the port, so one stray request must not end the wait. This
 *  counts returns that `accepts` let through, or all where nobody here knows the state. */
const MAX_RETURNS = 5;

type Push = (frame: Record<string, unknown>) => void;

function page(res: ServerResponse, status: number, text: string, close = false): void {
  const nonce = randomBytes(16).toString("base64");
  res.writeHead(status, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    "Referrer-Policy": "no-referrer",
    Connection: "close",
    "Content-Security-Policy": `default-src 'none'; frame-ancestors 'none'; base-uri 'none'; script-src 'nonce-${nonce}'`,
  });
  // Drops the code from the address bar and history. The panel cannot close this
  // window once it has been to another site, so it closes itself where allowed.
  res.end(
    `<!doctype html><meta charset=utf-8><title>CivitAI sign-in</title><p>${text}</p>` +
      `<script nonce="${nonce}">history.replaceState(null,"",location.pathname);${close ? "window.close()" : ""}</script>`,
  );
}

export class CivitaiReturnListener {
  private current: { cid: string; server: Server; timer: NodeJS.Timeout } | null = null;

  constructor(private readonly ttlMs = TTL_MS) {}

  /** Answer `civitai_return`. A newer request replaces an older one. Never throws.
   *  A return that `accepts` refuses changes nothing. */
  async open(cid: unknown, push: Push, accepts: (address: URL) => boolean = () => true): Promise<void> {
    if (typeof cid !== "string" || !cid) return;
    this.close();
    let port = 0;
    let returns = 0;
    const server = createServer((req, res) => {
      const authority = `${HOST}:${port}`;
      let url: URL | null = null;
      try {
        url = new URL(req.url ?? "", `http://${authority}`);
      } catch {
        /* refused below */
      }
      if (
        req.method !== "GET" || req.headers.host !== authority || !url ||
        url.host !== authority || url.pathname !== CALLBACK_PATH ||
        !url.searchParams.get("state") ||
        !(url.searchParams.get("code") || url.searchParams.get("error")) || !accepts(url)
      ) {
        page(res, 400, "This is not a CivitAI sign-in return.");
        return;
      }
      page(res, 200, "Finishing sign-in. Return to ComfyUI.", true);
      push({ type: "civitai_return_address", cid, address: url.href });
      if (++returns >= MAX_RETURNS) this.close(cid);
    });
    const timer = setTimeout(() => this.close(cid), this.ttlMs);
    timer.unref();
    server.unref();
    const entry = { cid, server, timer };
    this.current = entry;
    try {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.once("close", reject); // replaced before it was open: answer, don't wait on
        server.listen(0, HOST, resolve);
      });
      port = (server.address() as AddressInfo).port;
    } catch {
      if (this.current === entry) this.close(cid);
      push({ type: "civitai_return_ready", cid, ok: false });
      return;
    }
    server.on("error", () => this.close(cid));
    if (this.current !== entry) {
      server.close();
      return;
    }
    push({ type: "civitai_return_ready", cid, ok: true, port });
  }

  /** Stop listening. With a cid, only if that request is still the current one. */
  close(cid?: unknown): void {
    const entry = this.current;
    if (!entry || (cid !== undefined && cid !== entry.cid)) return;
    this.current = null;
    clearTimeout(entry.timer);
    entry.server.close();
    entry.server.closeIdleConnections();
  }
}
