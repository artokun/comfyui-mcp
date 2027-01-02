#!/usr/bin/env node
// Validate the model behind each source page WITHOUT downloading the file.
// Build first to use the same URL handling and policy as apply_manifest.
//  - the link resolves (HTTP 200 via HEAD, or 206 via a 1-byte ranged GET)
//  - Content-Length falls in a sane band for the model type (folder), so a dead
//    link returning a small HTML error page is caught as "too small".
//
//   node scripts/check-model-urls.mjs            # all packs
//   node scripts/check-model-urls.mjs packs/anima
//
// Exit non-zero if any URL is unreachable or implausibly sized.

import { readFileSync, readdirSync, statSync, existsSync } from "node:fs";
import { join, basename, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { category, minimumModelBytes } from "./model-size.mjs";
import { assertModelDownloadAllowed, resolveModelDownloadUrl } from "../dist/services/model-download-policy.js";

const MB = 1024 * 1024;
const GB = 1024 * MB;

const CEILING = 80 * GB;
const CONCURRENCY = 8;
const TIMEOUT_MS = 30_000;

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const packsRoot = join(repoRoot, "packs");

function packDirs() {
  const arg = process.argv[2];
  if (arg) return [resolve(repoRoot, arg)];
  return readdirSync(packsRoot)
    .map((n) => join(packsRoot, n))
    .filter((p) => statSync(p).isDirectory() && existsSync(join(p, "manifest.yaml")));
}

function human(n) {
  if (!Number.isFinite(n)) return "?";
  if (n >= GB) return (n / GB).toFixed(2) + "GB";
  if (n >= MB) return (n / MB).toFixed(1) + "MB";
  return (n / 1024).toFixed(0) + "KB";
}

const RETRIES = 4;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Fetch with retries: transient network errors, timeouts, 429s and 5xx are
// retried with linear backoff so one hiccup against a CDN doesn't fail CI.
async function fetchRetry(url, opts) {
  let lastErr;
  for (let attempt = 0; attempt < RETRIES; attempt++) {
    const ac = new AbortController();
    const t = setTimeout(() => ac.abort(), TIMEOUT_MS);
    try {
      const r = await fetch(url, { ...opts, signal: ac.signal });
      if (r.status === 429 || r.status >= 500) {
        try { await r.body?.cancel(); } catch { /* ignore */ }
        lastErr = new Error(`HTTP ${r.status}`);
      } else {
        return r;
      }
    } catch (e) {
      lastErr = new Error(e?.name === "AbortError" ? "timeout" : e?.message ?? String(e));
    } finally {
      clearTimeout(t);
    }
    if (attempt < RETRIES - 1) await sleep(600 * (attempt + 1));
  }
  throw lastErr ?? new Error("request failed");
}

async function probe(page) {
  try {
    const url = resolveModelDownloadUrl(page);
    assertModelDownloadAllowed(page, url);
    const r = await fetchRetry(url, { method: "HEAD", redirect: "follow" });
    // The public pack catalog requires files available without credentials.
    // Some repositories reject HEAD while supporting a ranged GET.
    const len = r.headers.get("content-length");
    if (r.ok && len) return { ok: true, status: r.status, size: Number(len) };
    // Fallback: a 1-byte ranged GET yields the total via Content-Range, no download.
    const g = await fetchRetry(url, { headers: { Range: "bytes=0-0" }, redirect: "follow" });
    try { await g.body?.cancel(); } catch { /* ignore */ }
    const cr = g.headers.get("content-range"); // "bytes 0-0/12345"
    if (g.ok && cr && cr.includes("/")) {
      const total = Number(cr.split("/").pop());
      if (Number.isFinite(total)) return { ok: true, status: g.status, size: total };
    }
    const len2 = g.headers.get("content-length");
    return { ok: g.ok, status: g.status, size: len2 ? Number(len2) : NaN };
  } catch (e) {
    return { ok: false, status: 0, size: NaN, error: e?.message ?? String(e) };
  }
}

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let i = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) {
      const idx = i++;
      out[idx] = await fn(items[idx], idx);
    }
  });
  await Promise.all(workers);
  return out;
}

const tasks = [];
for (const dir of packDirs()) {
  const manifest = parse(readFileSync(join(dir, "manifest.yaml"), "utf8")) || {};
  for (const m of manifest.models || []) {
    tasks.push({ pack: basename(dir), model: m, cat: category(m) });
  }
}

console.log(`Checking ${tasks.length} model URLs across ${new Set(tasks.map((t) => t.pack)).size} packs...\n`);

let bad = 0;
const urls = [...new Set(tasks.map((t) => t.model.url))];
const responses = await mapLimit(urls, CONCURRENCY, probe);
const byUrl = new Map(urls.map((url, index) => [url, responses[index]]));
const results = tasks.map((t) => {
  const r = byUrl.get(t.model.url);
  const floor = minimumModelBytes(t.model);
  let verdict = "OK";
  if (!r.ok) verdict = `BAD LINK (${r.error || "HTTP " + r.status})`;
  else if (!Number.isFinite(r.size)) verdict = "NO SIZE (server gave no length)";
  else if (r.size < floor) verdict = `TOO SMALL (${human(r.size)} < floor ${human(floor)} for ${t.cat})`;
  else if (r.size > CEILING) verdict = `TOO BIG (${human(r.size)})`;
  if (verdict !== "OK") bad++;
  return { ...t, ...r, verdict };
});

let curPack = "";
for (const r of results) {
  if (r.pack !== curPack) { curPack = r.pack; console.log(`# ${curPack}`); }
  const name = r.model.local_path ? basename(r.model.local_path) : basename(new URL(r.model.url).pathname);
  const mark = r.verdict === "OK" ? "ok " : "ERR";
  console.log(`  [${mark}] ${name.padEnd(48)} ${human(r.size).padStart(8)}  ${r.verdict === "OK" ? "" : "<- " + r.verdict}`);
}

console.log(`\n${results.length - bad}/${results.length} OK`);
if (bad) { console.error(`${bad} model URL(s) failed validation.`); process.exit(1); }
