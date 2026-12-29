// Who may have the bridge look at a model server, how often, and where it never looks.
//
// The bridge asks from this computer's place in the network, and a page of any site on this
// computer can open a connection to it. So only the panel gets an answer that says anything.

import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import type { ModelServerScan } from "./model-server-scan.js";

/** The frames that only the panel may send. ui-bridge.ts stamps them with their sender. */
export const MODEL_SERVER_FRAMES: ReadonlySet<string> = new Set([
  "scan_model_server",
  "cancel_model_server_scan",
  "want_model_server_key",
  "save_model_server_key",
  "forget_model_server",
  "restore_model_server",
]);

/** What everybody else is told, about every address. Nothing is asked for it. */
export const NO_ANSWER: ModelServerScan = { status: "unreachable", address: "", api: "ollama", models: [] };

/** `http://localhost:8188` and `http://127.0.0.1:8188` are the same ComfyUI. */
function pageOf(address: string | undefined): string | undefined {
  try {
    const { protocol, hostname, port } = new URL(address ?? "");
    if (!/^https?:$/.test(protocol)) return undefined;
    const host = /^(?:localhost|127\.0\.0\.1|\[::1\])$/.test(hostname) ? "localhost" : hostname;
    return `${protocol}//${host}:${port || (protocol === "https:" ? 443 : 80)}`;
  } catch {
    return undefined;
  }
}

/** The ComfyUIs this bridge has worked with. Their pages are the panel's. */
export class PanelPages {
  private readonly pages = new Set<string>();
  add(comfyui: string | undefined): void {
    const page = pageOf(comfyui);
    if (page) this.pages.add(page);
  }
  /** `sender` as ui-bridge.ts stamped it. */
  has(sender: unknown): boolean {
    if (sender === "panel") return true;
    const page = typeof sender === "string" ? pageOf(sender) : undefined;
    return page !== undefined && this.pages.has(page);
  }
}

// Addresses that work on one network cable only, and those where a cloud machine gets its
// own credentials. BlockList also sees an IPv4 address that is written as an IPv6 one.
const never = new BlockList();
never.addSubnet("169.254.0.0", 16, "ipv4");
never.addSubnet("fe80::", 10, "ipv6");
never.addSubnet("64:ff9b::a9fe:0", 112, "ipv6");
never.addAddress("fd00:ec2::254", "ipv6");
never.addAddress("100.100.100.200", "ipv4");
never.addAddress("168.63.129.16", "ipv4");
never.addAddress("192.0.0.192", "ipv4");
const NEVER_NAMES = /^(?:metadata|instance-data)(?:\.(?:google\.internal|goog|ec2\.internal|azure\.internal|azure\.com|tencentyun\.com))?$/i;

const isNever = (ip: string): boolean => {
  const family = isIP(ip);
  return family !== 0 && never.check(ip, family === 6 ? "ipv6" : "ipv4");
};

/** Is this host one that the bridge doesn't ask? A name counts by what it stands for: a home
 *  computer's ".local" name also has a link-local address, and then its other one decides. */
export async function isRefusedHost(hostname: string, resolve: (name: string) => Promise<string[]> = addressesOf): Promise<boolean> {
  const host = hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (isIP(host)) return isNever(host);
  if (NEVER_NAMES.test(host)) return true;
  // unknown-ok: a name that can't be looked up isn't called safe here. The request that
  // follows looks it up again, fails the same way, and reports that the host isn't found.
  const ips = await resolve(host).catch(() => []);
  return ips.some((ip) => isNever(ip) && !/^fe[89ab]/i.test(ip)) || (ips.length > 0 && ips.every(isNever));
}
const addressesOf = async (name: string): Promise<string[]> => (await lookup(name, { all: true })).map((a) => a.address);

const AT_ONCE = 8;
const WAITING = 40;
const PER_TEN_SECONDS = 60;

/** Lets a few scans run at once and the others wait, the newest first: that is the address
 *  the person has just typed, and the rest are servers the picker only looks after. */
export class ScanQueue {
  private running = 0;
  private started: number[] = [];
  private waiting: Array<{ go: () => void; drop: () => void }> = [];
  private timer: NodeJS.Timeout | undefined;

  /** Undefined when too many wait already, or `signal` ended it before its turn. */
  async run<T>(job: () => Promise<T>, signal?: AbortSignal): Promise<T | undefined> {
    const turn = await new Promise<boolean>((decide) => {
      const entry = { go: () => decide(true), drop: () => decide(false) };
      this.waiting.push(entry);
      signal?.addEventListener("abort", () => {
        this.waiting = this.waiting.filter((other) => other !== entry);
        entry.drop();
      }, { once: true });
      if (this.waiting.length > WAITING) this.waiting.shift()!.drop();
      this.next();
    });
    if (!turn) return undefined;
    try {
      return await job();
    } finally {
      this.running--;
      this.next();
    }
  }

  private next(): void {
    const now = Date.now();
    this.started = this.started.filter((at) => now - at < 10_000);
    while (this.waiting.length && this.running < AT_ONCE && this.started.length < PER_TEN_SECONDS) {
      this.running++;
      this.started.push(now);
      this.waiting.pop()!.go();
    }
    clearTimeout(this.timer);
    if (this.waiting.length && this.started.length >= PER_TEN_SECONDS) {
      this.timer = setTimeout(() => this.next(), 10_000 - (now - this.started[0]) + 1).unref();
    }
  }
}
