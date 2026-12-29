// What a host name stands for, for questions that can't wait for the answer: the last lookup
// is used, and a new one runs in the background.

import { lookup as dnsLookup } from "node:dns/promises";

const LIMIT_MS = 1500;
/** A laptop can move to another network, so an answer is looked up again after a while. */
const FRESH_MS = 60_000;
const RETRY_MS = 5000;

type Lookup = (name: string) => Promise<Array<{ address: string }>>;
const system: Lookup = (name) => dnsLookup(name, { all: true });
let lookup = system;

interface Known {
  addresses?: string[];
  until: number;
  running?: Promise<void>;
}
const known = new Map<string, Known>();

/** The IP addresses of a name as far as they are known now, or undefined. */
export function knownAddresses(name: string): string[] | undefined {
  const entry = known.get(name);
  if (!entry || entry.until < Date.now()) void lookUp(name);
  return entry?.addresses;
}

/** Looks a name up now, once at a time. A failed lookup also drops the earlier answer. */
export function lookUp(name: string): Promise<void> {
  const entry: Known = known.get(name) ?? { until: 0 };
  known.set(name, entry);
  return (entry.running ??= ask(name).then((addresses) => {
    entry.addresses = addresses;
    entry.until = Date.now() + (addresses ? FRESH_MS : RETRY_MS);
    entry.running = undefined;
  }));
}

async function ask(name: string): Promise<string[] | undefined> {
  let timer: NodeJS.Timeout | undefined;
  try {
    const late = new Promise<never>((_, fail) => {
      timer = setTimeout(() => fail(new Error("no answer in time")), LIMIT_MS);
      timer.unref();
    });
    const found = await Promise.race([lookup(name), late]);
    // A link-local IPv6 address carries its network card's name: fe80::1%en0.
    return found.length ? [...new Set(found.map(({ address }) => address.replace(/%.*$/, "")))].sort() : undefined;
  } catch {
    return undefined; // unknown-ok: the caller treats a name without an answer as unclear
  } finally {
    clearTimeout(timer);
  }
}

export function __setLookupForTest(fake?: Lookup): void {
  lookup = fake ?? system;
  known.clear();
}
