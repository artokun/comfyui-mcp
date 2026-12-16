// 0.52.212 was uninstallable for four minutes after npm listed it.
//
// MEASURED, not inferred. The publish step finished at 02:02:28Z; the registry
// listed the version at 02:08:39Z. A release watcher had been requesting
// `/-/comfyui-mcp-0.52.212.tgz` every 30 seconds meanwhile, and the CDN caches a
// 404 for that URL for five minutes (`cache-control: public, max-age=300`). At
// 02:13:22Z the bare URL still answered 404 with `age: 296` — cached at
// 02:08:26Z, 13 seconds before the version went live — while the same URL with
// a query string answered 200. A real `npx -y comfyui-mcp@latest` at 02:12:42Z
// got E404.
//
// So the property worth pinning is an ORDER: the package file's real URL is
// never requested until the registry has been seen to hold the file. A test
// that only checked "eventually reports live" would pass with the bug back in.

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { listingUrl, probeUrl, waitForNpmRelease } from "../../scripts/lib/npm-live.mjs";

const NAME = "comfyui-mcp";
const VERSION = "0.52.212";
const TARBALL = `https://registry.npmjs.org/${NAME}/-/${NAME}-${VERSION}.tgz`;

type Reply = { status: number; body?: unknown };

/** A registry whose answers are scripted per URL kind; records every request. */
function registry(script: { listing: Reply[]; probe: Reply[]; real: Reply[] }) {
  const requests: string[] = [];
  const next = (queue: Reply[]): Reply => (queue.length > 1 ? queue.shift()! : queue[0]!);
  const fetchImpl = async (url: string) => {
    requests.push(url);
    const reply =
      url === listingUrl(NAME) ? next(script.listing) : url === TARBALL ? next(script.real) : next(script.probe);
    return { ok: reply.status >= 200 && reply.status < 300, status: reply.status, json: async () => reply.body };
  };
  return { fetchImpl, requests };
}

const listing = (tagged: string, versions: string[]): Reply => ({
  status: 200,
  body: {
    "dist-tags": { latest: tagged },
    versions: Object.fromEntries(
      versions.map((v) => [v, { dist: { tarball: `https://registry.npmjs.org/${NAME}/-/${NAME}-${v}.tgz` } }]),
    ),
  },
});

function clock() {
  let t = 0;
  return { now: () => t, sleep: async (ms: number) => void (t += ms) };
}

const run = (r: ReturnType<typeof registry>, extra: Record<string, unknown> = {}) =>
  waitForNpmRelease({ name: NAME, version: VERSION, nonce: "run", intervalMs: 1000, ...clock(), ...r, ...extra });

describe("waiting for npm to serve a release", () => {
  it("never asks for the package file while the version is unlisted", async () => {
    const r = registry({
      listing: [listing("0.52.211", ["0.52.211"]), listing("0.52.211", ["0.52.211"]), listing(VERSION, ["0.52.211", VERSION])],
      probe: [{ status: 200 }],
      real: [{ status: 200 }],
    });
    const result = await run(r);
    expect(result.live).toBe(true);
    const firstFile = r.requests.findIndex((u) => u.includes(".tgz"));
    // Three listing reads came first: two unlisted, then the one that listed it.
    expect(r.requests.slice(0, firstFile)).toEqual([listingUrl(NAME), listingUrl(NAME), listingUrl(NAME)]);
  });

  it("does not treat a listed version as live until the dist-tag names it", async () => {
    // Listed under another tag (or mid-publish): `@latest` still installs the old one.
    const r = registry({
      listing: [listing("0.52.211", ["0.52.211", VERSION]), listing(VERSION, ["0.52.211", VERSION])],
      probe: [{ status: 200 }],
      real: [{ status: 200 }],
    });
    await run(r);
    expect(r.requests.slice(0, 2)).toEqual([listingUrl(NAME), listingUrl(NAME)]);
    expect(r.requests[2]).toContain(".tgz?");
  });

  it("asks for the real URL only after a throwaway URL has answered 200", async () => {
    // The registry lists the version before it can serve the file. Every miss
    // must land on a URL no installer requests, and each on a DIFFERENT one —
    // a repeated probe URL would just read its own cached 404 for five minutes.
    const r = registry({
      listing: [listing(VERSION, [VERSION])],
      probe: [{ status: 404 }, { status: 404 }, { status: 200 }],
      real: [{ status: 200 }],
    });
    const result = await run(r);
    expect(result).toMatchObject({ live: true, tarball: TARBALL });
    const files = r.requests.filter((u) => u.includes(".tgz"));
    expect(files).toEqual([probeUrl(TARBALL, "run", 1), probeUrl(TARBALL, "run", 2), probeUrl(TARBALL, "run", 3), TARBALL]);
    expect(new Set(files).size).toBe(4);
    expect(probeUrl(TARBALL, "run", 1)).not.toBe(TARBALL);
  });

  it("waits out a 404 that someone else already planted on the real URL", async () => {
    const r = registry({
      listing: [listing(VERSION, [VERSION])],
      probe: [{ status: 200 }],
      real: [{ status: 404 }, { status: 404 }, { status: 200 }],
    });
    const lines: string[] = [];
    const result = await run(r, { log: (line: string) => lines.push(line) });
    expect(result.live).toBe(true);
    expect(lines.filter((l) => l.includes("cached miss"))).toHaveLength(2);
    // It does not go back to probing: the registry is already known to hold the file.
    expect(r.requests.filter((u) => u.includes("release-check"))).toHaveLength(1);
  });

  it("gives up with the reason and never touched the real URL when the version never lists", async () => {
    const r = registry({ listing: [listing("0.52.211", ["0.52.211"])], probe: [{ status: 200 }], real: [{ status: 200 }] });
    const result = await run(r, { timeoutMs: 5000 });
    expect(result).toMatchObject({ live: false, stage: "listing" });
    expect(result.live === false && result.reason).toContain("0.52.212 is not listed yet");
    expect(r.requests.some((u) => u.includes(".tgz"))).toBe(false);
  });

  it("keeps going through a registry error or a failed request", async () => {
    const r = registry({
      listing: [{ status: 503 }, listing(VERSION, [VERSION])],
      probe: [{ status: 200 }],
      real: [{ status: 200 }],
    });
    let thrown = false;
    const flaky = async (url: string) => {
      if (!thrown && url.includes("release-check")) {
        thrown = true;
        throw new Error("socket hang up");
      }
      return r.fetchImpl(url);
    };
    const result = await run(r, { fetchImpl: flaky });
    expect(result.live).toBe(true);
  });
});

describe("the release workflow waits for npm", () => {
  const workflow = readFileSync(new URL("../../.github/workflows/release.yml", import.meta.url), "utf8");
  const at = (needle: string) => workflow.indexOf(needle);

  it("runs the wait as its last step, on the dist-tag it published to", () => {
    const wait = at('run: node scripts/wait-npm-live.mjs --tag "${{ steps.disttag.outputs.value }}"');
    expect(wait).toBeGreaterThan(-1);
    expect(wait).toBeGreaterThan(at("- name: Publish to npm"));
    // After the GitHub Release, so a slow registry never holds that back.
    expect(wait).toBeGreaterThan(at("- name: Create GitHub Release"));
    expect(workflow.slice(wait)).not.toContain("- name:");
  });

  it("requests no package file anywhere else", () => {
    // The only code allowed to build that URL is the script that orders it safely.
    expect(workflow).not.toMatch(/\.tgz|npm pack comfyui-mcp@|npm view/);
  });
});
