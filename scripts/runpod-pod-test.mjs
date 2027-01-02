#!/usr/bin/env node
// Prove a pushed RunPod image on ONE real, paid pod, then delete that pod.
//
//   node scripts/runpod-pod-test.mjs 1.15 --cuda-versions 13.0,13.1,13.2 --plan   # read-only
//   node scripts/runpod-pod-test.mjs 1.15 --cuda-versions 13.0,13.1,13.2          # paid pod
//   node scripts/runpod-pod-test.mjs cleanup          # finish an interrupted cleanup
//
// The pod gets the ports, env and container disk that the template stage will set,
// with a smaller volume. Pass the CUDA list the template will get: the template
// stage refuses any other.
//
// KINDS (--test)
//   full        the default: versions, panel, a node pack install, checkpoint, one
//               real image, and an answer on every port of the template
//   idle        a short idle limit: a render, an open page, typing in a terminal and
//               a download must each outlive it, and 0 must turn it off. Then the pod
//               must stop itself, and start again with its files and passwords.
//               --short skips what 1.16 has shown on a real pod: page, terminal,
//               download and the limit of 0.
//               Needs PLAYWRIGHT_FROM, a folder whose node_modules has playwright.
//               --keep leaves the stopped pod on the account until `cleanup`.
//   small-disk  the disk size that released clients still ask for (--disk-gb):
//               the pod must start and install a node pack
//   template    verify the live template, panel, password checks and idle stop
//               without a render, model transfer or release receipt
// Images with an idle stop get its variable too, as the template will set it.
//
// SPENDING AND CLEANUP
//   * All runs on this machine together may cost TOTAL_USD. The next run gets
//     at most what is left.
//   * A run has a time limit and a cost limit; whichever comes first ends it.
//   * The pod carries RunPod's own `stopAt`, so its GPU billing ends even if
//     this machine dies. A stopped pod still bills for its volume: `cleanup`
//     deletes it.
//   * Success, failure, timeout, Ctrl-C, SIGTERM and a closed terminal all go
//     through the same delete-and-confirm step. A second Ctrl-C doesn't skip it.
//   * Only a pod with this run's random name that was NOT on the account before
//     the run can be deleted.
//
// Exit codes: 0 pass, 1 failed (pod gone), 2 usage, 3 POD MAY STILL EXIST,
// 130 interrupted (pod gone).
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
  CTX, IDLE, REPO, TEMPLATE_DISK_GB, TEMPLATE_ID, TOTAL_USD, assertTag, createApi, envFor, hasIdleStop, hasOwnPasswords, hasPackList, minCudaOf, parseCudaVersions, podRuns, portsFor, readApiKey,
  receiptName, registryDigest, savePrivate, spentUsd, stateDir,
  fetchWithin, verifyRemote,
} from "./lib/runpod-release.mjs";
import { idleProof, realBrowser } from "./lib/runpod-idle-proof.mjs";

const CHECKPOINT = "cmcp-private-test.safetensors";
const PANEL_MAIN = "/extensions/comfyui-mcp-panel/js/comfyui-mcp-panel.js";
const NAME_PREFIX = "comfyui-mcp-image-test-";
const POLL_MS = 10_000;
// RunPod bills container and volume disk at about $0.10 per GB-month while running.
const DISK_USD_PER_GB_HOUR = 0.1 / 730;

export const DEFAULTS = {
  cloud: "SECURE", minVramGb: 20, maxMinutes: 45, maxCost: 1, bootMinutes: 15, volumeGb: 20, kind: "full", diskGb: TEMPLATE_DISK_GB,
};
const PORT_MS = 2 * 60_000;
const MANAGER_LIST_MS = 5 * 60_000;
/** Most of a small-disk run is the image download, which RunPod bills too. */
export const KIND_DEFAULTS = { full: {}, idle: { maxMinutes: 75 }, "small-disk": { maxMinutes: 20, bootMinutes: 6, maxCost: 0.5 }, template: { maxMinutes: 45, maxCost: 0.25, volumeGb: 100 } };
const IDLE_TEST_MINUTES = 2;
/** What the live template promises its users. */
const TEMPLATE_IDLE_MINUTES = 10;
// Manager loads its catalogue after every start, and that traffic counts as use.
const CATALOGUE_MS = 5 * 60_000;
const STOPPED_USD_PER_GB_HOUR = 0.2 / 730;
const NODE_PACK = "comfyui-impact-pack";

// Only the paid test driver can stage weights. RunPod exec receives a short-lived
// URL. Keep it out of pod configuration, curl's argv, logs and release receipts.
function testFixture(o) {
  if (o.plan || o.pageOnly || o.kind === "small-disk" || o.kind === "template") return null;
  const { fixtureUrl: url, fixtureSha256: sha } = o;
  let parsed;
  try { parsed = new URL(url); } catch { /* never echo a signed URL */ }
  if (parsed?.protocol !== "https:" || parsed.username || parsed.password || /[\s"\\]/.test(url)) {
    throw new Error("set RUNPOD_TEST_CHECKPOINT_URL to a direct, short-lived HTTPS link for the private SDXL test fixture");
  }
  if (!/^[0-9a-f]{64}$/i.test(sha ?? "")) throw new Error("set RUNPOD_TEST_CHECKPOINT_SHA256 to the private fixture's SHA-256");
  if (o.volumeGb < 12) throw new Error("volumeGb must be at least 12 for the private test checkpoint");
  return { url, sha };
}

// Launch in the background as the transfer can outlast a RunPod exec request.
// No redirects, shell interpolation of user input, or partially visible models.
const STAGE_FIXTURE = `
set -eu
umask 077
trap 'touch /tmp/cmcp-fixture-failed' EXIT
cd /workspace/models/checkpoints
test ! -e "$2"
tmp=$(mktemp .fixture-XXXXXXXX)
trap 'rm -f "$tmp"; touch /tmp/cmcp-fixture-failed' EXIT
curl -q -fs --max-time 600 --proto '=https' --config - -o "$tmp"
printf '%s  %s\\n' "$1" "$tmp" | sha256sum --check --status -
mv -n "$tmp" "$2"
test ! -e "$tmp"
touch /tmp/cmcp-fixture-ready
trap - EXIT
`;

export class CleanupError extends Error {}
class DefiniteError extends Error {}

/** Expected versions from the Dockerfile's pins; null where it isn't pinned. */
export function expectedFromDockerfile(text) {
  const comfy = /^ARG COMFYUI_REF=v?(\d+\.\d+\.\d+)\s*$/m.exec(text)?.[1] ?? null;
  const torch = /^ARG TORCH_SPEC=.*?\btorch==([\w.+]+)/m.exec(text)?.[1];
  const cu = /^ARG TORCH_INDEX_URL=\S*\/(cu\d+)\/?\s*$/m.exec(text)?.[1];
  return { comfyui: comfy, torch: torch ? (torch.includes("+") || !cu ? torch : `${torch}+${cu}`) : null };
}

/** What people pick, so what the full test should prove. */
const PREFERRED = ["NVIDIA GeForce RTX 4090", "NVIDIA GeForce RTX 5090"];

/** Full NVIDIA cards that have stock on an allowed CUDA host now, cheapest first. */
export function pickGpus(gpus, { cloud, cudaVersions, minVramGb, maxHourly, only = [], prefer = [] }) {
  const rank = (id) => (prefer.includes(id) ? prefer.indexOf(id) : prefer.length);
  const clouds = cloud === "ANY" ? ["COMMUNITY", "SECURE"] : [cloud];
  return gpus
    .filter((g) => g.manufacturer === "NVIDIA" && !/\bMIG\b/.test(g.id) && g.memory >= minVramGb)
    .filter((g) => g.availability !== "NONE")
    .filter((g) => only.length === 0 || only.includes(g.id))
    .filter((g) => (g.cudaVersions ?? []).some((v) => v.available && cudaVersions.includes(v.version)))
    .flatMap((g) => clouds.map((c) => ({
      id: g.id, cloud: c, memory: g.memory, hourly: g.price?.[c.toLowerCase()] ?? 0, offered: g[c.toLowerCase()],
    })))
    .filter((c) => c.offered && c.hourly > 0 && c.hourly <= maxHourly)
    .sort((a, b) => rank(a.id) - rank(b.id) || a.hourly - b.hourly);
}

export function sdxlPrompt(seed, steps = 12) {
  return {
    1: { class_type: "CheckpointLoaderSimple", inputs: { ckpt_name: CHECKPOINT } },
    2: { class_type: "CLIPTextEncode", inputs: { clip: ["1", 1], text: "a red fox in a snowy forest, photo" } },
    3: { class_type: "CLIPTextEncode", inputs: { clip: ["1", 1], text: "blurry, text" } },
    4: { class_type: "EmptyLatentImage", inputs: { width: 768, height: 768, batch_size: 1 } },
    5: {
      class_type: "KSampler",
      inputs: {
        model: ["1", 0], positive: ["2", 0], negative: ["3", 0], latent_image: ["4", 0],
        seed, steps, cfg: 6, sampler_name: "euler", scheduler: "normal", denoise: 1,
      },
    },
    6: { class_type: "VAEDecode", inputs: { samples: ["5", 0], vae: ["1", 2] } },
    7: { class_type: "SaveImage", inputs: { images: ["6", 0], filename_prefix: "image-test" } },
  };
}

/** Throws unless `bytes` is a 768x768 PNG with real content. A solid black
 *  frame (the usual NaN failure) compresses to a few KB. */
export function checkPng(bytes) {
  const buf = Buffer.from(bytes);
  if (buf.length < 24 || buf.readUInt32BE(0) !== 0x89504e47) throw new Error("generated file is not a PNG");
  const [w, h] = [buf.readUInt32BE(16), buf.readUInt32BE(20)];
  if (w !== 768 || h !== 768) throw new Error(`generated image is ${w}x${h}, expected 768x768`);
  if (buf.length < 50_000) throw new Error(`generated image is only ${buf.length} bytes, so it is probably blank`);
  return buf;
}

/** Delete every pod this run made and prove it. Never aborts early on a signal. */
export async function deleteOwnPods({ api, name, before, ids, ambiguous, log, sleep, now, budgetMs = 10 * 60_000 }) {
  const deadline = now() + budgetMs;
  const known = new Set(ids);
  // A create whose answer was lost can surface a little later.
  const quietUntil = ambiguous ? now() + 2 * 60_000 : 0;
  let last = "";
  for (;;) {
    let gone = true;
    for (const id of known) {
      if (before.has(id)) throw new CleanupError(`refusing to delete ${id}: it was on the account before this run`);
      try {
        const got = await api.rest("GET", `/v2/pods/${id}`);
        if (got.status === 404 || (got.status === 200 && got.body?.status === "TERMINATED")) continue;
        gone = false;
        if (got.status === 200 && got.body?.name !== name) {
          throw new CleanupError(`refusing to delete ${id}: its name is not this run's ${name}`);
        }
        const res = await api.rest("DELETE", `/v2/pods/${id}`);
        last = `delete of ${id} answered ${api.explain(res)}`;
        log(last);
      } catch (err) {
        if (err instanceof CleanupError) throw err;
        gone = false;
        last = err.message;
        log(`cleanup will retry: ${last}`);
      }
    }
    try {
      for (const p of await api.listPods()) {
        if (p.name !== name || before.has(p.id) || p.status === "TERMINATED") continue;
        known.add(p.id);
        gone = false;
      }
    } catch (err) {
      gone = false;
      last = err.message;
      log(`cleanup will retry: ${last}`);
    }
    if (gone && now() >= quietUntil) return [...known];
    if (now() >= deadline) {
      throw new CleanupError(
        `could not confirm that this run's pod is gone (name ${name}, id ${[...known].join(", ") || "unknown"}). ` +
          `Last answer: ${last || "none"}. It may still be billing. Delete it at https://console.runpod.io/pods, ` +
          "or run: node scripts/runpod-pod-test.mjs cleanup",
      );
    }
    await sleep(5_000);
  }
}

/** How a template or pod differs from what the live template should give a user. */
function unlike(want, got) {
  const has = { image: got.image, disk: got.disk, volume: got.mounts?.persistent?.size, path: got.mounts?.persistent?.path, ports: [...(got.ports ?? [])].sort().join() };
  return Object.entries({ ...want, ports: [...want.ports].sort().join() })
    .filter(([k, v]) => has[k] !== v).map(([k, v]) => `${k} is ${has[k]}, not ${v}`);
}

/** Run the whole test. Everything that touches the outside world is injectable. */
export async function runPodTest(options, deps) {
  if (!KIND_DEFAULTS[options.kind ?? "full"]) throw new Error("--test must be full, idle, small-disk or template");
  const o = { ...DEFAULTS, ...KIND_DEFAULTS[options.kind ?? "full"], gpus: [], ...options };
  const {
    api, digestOf = registryDigest, verify = verifyRemote, proxyFetch = fetch, log = console.log, now = Date.now,
    signal = new AbortController().signal, proxyUrl = (id, port = 3000) => `https://${id}-${port}.proxy.runpod.net`,
    pause = (ms, sig) => new Promise((resolve) => {
      if (sig?.aborted) return resolve();
      const done = () => { clearTimeout(timer); sig?.removeEventListener("abort", done); resolve(); };
      const timer = setTimeout(done, ms);
      sig?.addEventListener("abort", done);
    }),
  } = deps;
  for (const k of ["maxMinutes", "maxCost", "bootMinutes", "volumeGb", "minVramGb", "diskGb"]) {
    if (!(Number.isFinite(o[k]) && o[k] > 0)) throw new Error(`${k} must be a positive number`);
  }
  if (!o.expectComfyui || !o.expectTorch) throw new Error("expected ComfyUI and torch versions are required");
  if (!o.cudaVersions?.length) throw new Error("cudaVersions is required");
  if (!["SECURE", "COMMUNITY", "ANY"].includes(o.cloud)) throw new Error("cloud must be SECURE, COMMUNITY or ANY");

  if (o.kind === "small-disk" ? o.diskGb >= TEMPLATE_DISK_GB : o.diskGb !== TEMPLATE_DISK_GB) {
    throw new Error(`--disk-gb is for the small-disk test, and must be below ${TEMPLATE_DISK_GB}`);
  }
  if (o.keep && o.kind !== "idle") throw new Error("--keep is for the idle test");
  if (o.hold !== undefined && (o.kind !== "full" || !(o.hold > 0))) throw new Error("--hold is for the full test, in minutes");
  if (o.visit !== undefined && (o.kind !== "idle" || !(o.visit > 0))) throw new Error("--visit is for the idle test, in minutes");
  if (o.pageOnly && (o.kind !== "idle" || o.short || o.keep || o.visit)) throw new Error("--page-only is for the idle test, on its own");
  if (o.short && o.kind !== "idle") throw new Error("--short is for the idle test");
  if (["idle", "template"].includes(o.kind) && !hasIdleStop(o.tag)) throw new Error(`image ${o.tag} has no idle stop to test`);
  const fixture = testFixture(o);
  // Before anything is paid for: fails when there is no browser.
  const browser = ["idle", "template"].includes(o.kind) && !o.plan ? deps.browser ?? realBrowser() : null;
  await browser?.ready?.();
  const left = TOTAL_USD - spentUsd();
  if (left < 0.2) throw new Error(`blocked: the pod tests on this machine have used $${spentUsd().toFixed(2)} of $${TOTAL_USD}`);
  o.maxCost = Math.min(o.maxCost, left);

  const image = `${REPO}:${o.tag}`;
  const digest = await digestOf(o.tag);
  if (!digest) {
    if (!o.plan) throw new Error(`blocked: ${image} is not on Docker Hub, so the push stage has not finished`);
    log(`note: ${image} is not on Docker Hub yet`);
  } else if (!o.plan) {
    verify(o.tag);
  }
  const template = await api.get(`/v2/templates/${TEMPLATE_ID}`);
  const live = { image, disk: o.diskGb, volume: o.volumeGb, path: "/workspace", ports: portsFor(o.tag, template.ports) };
  if (o.kind === "template") {
    const wrong = unlike(live, template);
    if (template.env?.[IDLE.env] !== String(TEMPLATE_IDLE_MINUTES)) wrong.push(`${IDLE.env} is not ${TEMPLATE_IDLE_MINUTES}`);
    if (wrong.length) throw new Error(`the live template is not as expected: ${wrong.join("; ")}`);
  }
  const pods = await api.listPods();
  const before = new Map(pods.map((p) => [p.id, p.status]));
  const { gpus } = await api.get("/v2/catalog/gpus?include=AVAILABILITY&product=POD");
  const diskHourly = (o.diskGb + o.volumeGb) * DISK_USD_PER_GB_HOUR;
  const maxHourly = o.maxCost / (o.maxMinutes / 60) - diskHourly;
  const candidates = pickGpus(gpus, { ...o, maxHourly, only: o.gpus, prefer: o.kind === "full" ? PREFERRED : [] });
  if (candidates.length === 0) {
    throw new Error(`no GPU in stock with CUDA ${o.cudaVersions.join("/")}, ${o.minVramGb} GB and at most $${maxHourly.toFixed(2)}/h`);
  }
  log(`expecting ComfyUI ${o.expectComfyui}, torch ${o.expectTorch}`);
  log(`${o.kind} test, limits: ${o.maxMinutes} min, $${o.maxCost.toFixed(2)} ($${left.toFixed(2)} of $${TOTAL_USD} left). ${before.size} existing pod(s) will not be touched.`);
  for (const c of candidates) {
    const worst = (c.hourly + diskHourly) * (o.maxMinutes / 60);
    log(`  candidate: ${c.id} (${c.cloud}, ${c.memory} GB) $${c.hourly}/h, at most $${worst.toFixed(2)}`);
  }

  const name = NAME_PREFIX + randomBytes(6).toString("hex");
  const t0 = now();
  // A little after our own limit, so it only ever acts when this process is dead.
  const stopAt = new Date(t0 + (o.maxMinutes + 5) * 60_000).toISOString();
  const env = o.kind === "template" ? template.env : envFor(o.tag, template.env, o.kind === "idle" ? IDLE_TEST_MINUTES : undefined);
  // Without templateId: RunPod would merge the live template's env into the pod's,
  // and with it settings that the new template no longer has.
  // The template test is the exception: like a user, it takes everything from the
  // template, and stopAt is only our safety net.
  const bodyFor = (c) => o.kind === "template" ? {
    name, templateId: TEMPLATE_ID, cloud: c.cloud, gpu: { id: c.id, count: 1 }, stopAt,
  } : ({
    name,
    image,
    ...(template.args ? { args: template.args } : {}),
    ports: portsFor(o.tag, template.ports),
    startSsh: template.startSsh ?? false,
    startJupyter: template.startJupyter ?? false,
    disk: o.diskGb,
    env,
    cloud: c.cloud,
    gpu: { id: c.id, count: 1, allowedCudaVersions: o.cudaVersions },
    mounts: { persistent: { size: o.volumeGb, path: "/workspace" } },
    stopAt,
  });
  if (o.plan) {
    log(`would create: ${JSON.stringify({ ...bodyFor(candidates[0]), env: Object.keys(env) })}`);
    return { planned: true, candidates };
  }

  const timings = {};
  const mark = (label) => {
    timings[label] = Math.round((now() - t0) / 1000);
    log(`[${timings[label]}s] ${label}`);
  };
  let deadline = t0 + o.maxMinutes * 60_000;
  const check = () => {
    if (signal.aborted) throw new Error("interrupted");
    if (now() >= deadline) throw new Error("time or cost limit reached");
  };
  const wait = async (ms) => { check(); await pause(ms, signal); check(); };

  const runFile = `pod-run-${name}.json`;
  const record = (state, extra = {}) =>
    savePrivate(runFile, { name, state, kind: o.kind, tag: o.tag, maxCost: o.maxCost, before: [...before.keys()], startedAt: new Date(t0).toISOString(), ...extra });
  record("creating"); // Before the create: `cleanup` can then find the pod by name.

  for (const f of ["visit.txt", "visit-1-done", "visit-2-done"]) rmSync(join(stateDir(), f), { force: true });
  let pod = null;
  let ambiguous = false;
  const redactFixture = (text) => fixture ? text.split(fixture.url).join("<private fixture>") : text;
  let hide = redactFixture;
  let failure = null;
  let result = null;

  const create = async (c, index) => {
    const body = bodyFor(c);
    for (let attempt = 0; attempt < 3; attempt++) {
      check();
      let res;
      try {
        // Same key and body: RunPod returns the first pod instead of a second one.
        res = await api.rest("POST", "/v2/pods", {
          body, headers: { "idempotency-key": `${name}-${index}` }, timeoutMs: 90_000,
        });
      } catch (err) {
        ambiguous = true;
        log(`create got no usable answer (${err.message})`);
        await wait(5_000);
        continue;
      }
      if (res.status === 201 && res.body?.id) return res.body;
      const why = api.explain(res);
      if (res.status === 400 || res.status === 403) {
        log(`${c.id} (${c.cloud}) was refused: ${why}`);
        return null;
      }
      if (res.status === 429) {
        await wait(15_000);
        continue;
      }
      if ([401, 402, 404, 413, 422].includes(res.status)) throw new DefiniteError(`RunPod refused the pod: ${why}`);
      ambiguous = true;
      log(`create answered ${why}`);
      await wait(5_000);
    }
    // Never move on to another GPU here: that could make a second paid pod.
    throw new Error("could not tell whether RunPod created the pod");
  };

  const probe = async (path, init = {}) => {
    return fetchWithin(60_000, `${proxyUrl(pod.id)}${path}`, { ...init, signal }, proxyFetch);
  };
  const probeJson = async (path, init) => {
    const res = await probe(path, init);
    const text = await res.text();
    if (!res.ok) throw new Error(`${path} answered HTTP ${res.status}: ${text.slice(0, 300)}`);
    try {
      return JSON.parse(text);
    } catch {
      // nginx serves its "starting" page with HTTP 200 while ComfyUI is down.
      throw new Error(`${path} answered with a page instead of JSON (ComfyUI is not up)`);
    }
  };

  /** Real answers for the app's tests: RunPod's about the pod and the pod's own
   *  pod.json, whenever something other than a counter changes. Only fields named
   *  here are kept, so no environment and no key can get in. */
  const KEEP = ["id", "status", "actions", "runtime", "cudaVersion", "disk", "mounts", "ports", "stopAt", "title", "detail", "code", "errors"];
  const answers = [];
  const lastSeen = {};
  const keepAnswer = (what, { status, body }) => {
    const picked = body && what !== "pod.json" ? Object.fromEntries(KEEP.filter((k) => k in body).map((k) => [k, body[k]])) : body;
    const { runtime, ...rest } = picked ?? {};
    const shape = JSON.stringify([status, { ...rest, runtime: Boolean(runtime) }]).replace(/"(idle_seconds|seconds_left)":\d+/g, '"$1":0');
    if (lastSeen[what] === shape) return;
    lastSeen[what] = shape;
    answers.push({ at: new Date(now()).toISOString(), what, status, body: picked });
    savePrivate(`${name}-answers.json`, answers);
  };
  /** The pod's own state. Reading it doesn't count as using the pod. */
  const watchPodJson = async () => {
    if (!hasIdleStop(o.tag)) return;
    try {
      const res = await fetchWithin(15_000, `${proxyUrl(pod.id)}/comfyui-mcp/pod.json`, { signal }, proxyFetch);
      const text = await res.text();
      let body;
      try { body = JSON.parse(text); } catch { body = { text: text.slice(0, 200) }; }
      keepAnswer("pod.json", { status: res.status, body });
    } catch { /* no answer yet, or no longer */ }
  };

  const boot = async () => {
    let up = 0;
    let stats = null;
    let status = "";
    while (!stats) {
      check();
      const got = await api.rest("GET", `/v2/pods/${pod.id}`).catch((err) => ({ status: 0, error: err.message }));
      keepAnswer("GET pod", got);
      await watchPodJson();
      if (got.status === 404) throw new Error("the pod disappeared while it was starting");
      if (got.status === 200) {
        if (got.body.status !== status) mark(`pod status ${(status = got.body.status)}`);
        if (["EXITED", "ERROR", "TERMINATED"].includes(status)) throw new Error(`the pod went to ${status}`);
        if (got.body.runtime && !up) {
          up = now();
          const cuda = got.body.cudaVersion;
          if (cuda && !o.cudaVersions.includes(cuda)) throw new Error(`the pod landed on a CUDA ${cuda} host, outside the list`);
          mark(`container running (image pulled) on a CUDA ${got.body.cudaVersion ?? "unknown"} host`);
        }
      }
      stats = await probeJson("/system_stats").catch(() => null);
      if (stats) break;
      if (up && now() - up > o.bootMinutes * 60_000) {
        throw new Error(`ComfyUI did not answer within ${o.bootMinutes} minutes of the container starting`);
      }
      await wait(POLL_MS);
    }
    mark("ComfyUI answers through the proxy");

    const comfyui = stats.system?.comfyui_version;
    const torch = stats.system?.pytorch_version;
    const device = stats.devices?.find((d) => d.type === "cuda");
    log(`  ComfyUI ${comfyui}, torch ${torch}, device ${device?.name ?? "NONE"}`);
    const wrong = [];
    if (comfyui !== o.expectComfyui.replace(/^v/, "")) wrong.push(`ComfyUI is ${comfyui}, expected ${o.expectComfyui}`);
    const gotTorch = o.expectTorch.includes("+") ? torch : torch?.split("+")[0];
    if (gotTorch !== o.expectTorch) wrong.push(`torch is ${torch}, expected ${o.expectTorch}`);
    if (!device) wrong.push("system_stats lists no CUDA device");
    if (env[IDLE.env] !== undefined) {
      // Reading this address doesn't count as using the pod.
      const idle = await probeJson("/comfyui-mcp/idle-stop");
      if (idle.idle_stop_minutes !== Number(env[IDLE.env]) || idle.state === "cannot_stop") {
        wrong.push(`idle stop: ${env[IDLE.env]} minutes were set, but the pod reports ${JSON.stringify(idle)}`);
      }
    }
    if (wrong.length) throw new Error(wrong.join("; "));
    return { comfyui, torch, device: device.name };
  };

  const post = (path, body = {}) =>
    probe(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

  const execFixture = async (command) => {
    check();
    // The API response can reflect the full command. Never log it.
    const res = await api.rest("POST", `/v2/pods/${pod.id}/exec`, { body: { command, timeoutSeconds: 20 }, timeoutMs: 40_000 }).catch(() => null);
    if (res?.status !== 200 || res.body?.exitCode !== 0) throw new Error("private checkpoint transfer or SHA-256 verification failed");
    return res.body.stdout.trim();
  };
  const startFixtureTransfer = (script) =>
    execFixture(["sh", "-c", 'printf "%s\\n" "$1" | nohup setsid sh -c "$2" sh "$3" "$4" >/dev/null 2>&1 &',
      "sh", `url = "${fixture.url}"`, script, fixture.sha, CHECKPOINT]);
  const stageFixture = async () => {
    await startFixtureTransfer(STAGE_FIXTURE);
    const until = now() + 12 * 60_000;
    for (;;) {
      await wait(5_000);
      const state = await execFixture(["sh", "-c", `test ! -e /tmp/cmcp-fixture-failed && if test -f /tmp/cmcp-fixture-ready; then echo ready; fi`]);
      if (state === "ready") break;
      if (now() >= until) throw new Error("timed out staging private test checkpoint");
    }
    const info = await probeJson("/object_info/CheckpointLoaderSimple");
    const names = info.CheckpointLoaderSimple?.input?.required?.ckpt_name?.[0];
    if (!Array.isArray(names) || !names.includes(CHECKPOINT)) throw new Error("ComfyUI does not list the private test checkpoint");
    mark("private test checkpoint verified and visible");
  };

  const queueImage = async (steps) => {
    await stageFixture();
    const res = await post("/prompt", { prompt: sdxlPrompt(randomBytes(4).readUInt32BE(0), steps) });
    const text = await res.text();
    let id;
    try { id = res.ok && JSON.parse(text).prompt_id; } catch { /* reported below */ }
    if (!id) throw new Error(`ComfyUI did not queue the prompt: HTTP ${res.status} ${text.slice(0, 300)}`);
    return id;
  };

  /** RunPod's own word for the pod. Asking RunPod can't count as using the pod. */
  const podStatus = async () => {
    const got = await api.rest("GET", `/v2/pods/${pod.id}`).catch(() => null);
    if (got) keepAnswer("GET pod", got);
    await watchPodJson();
    if (got?.status === 404) throw new Error("the pod disappeared; an idle stop must keep it");
    return got?.status === 200 ? got.body.status : null;
  };

  const testIdle = async () => {
    const versions = await boot();
    const upAt = now();
    const limit = IDLE_TEST_MINUTES * 60_000;
    const proof = idleProof({ api, pod, startFixtureTransfer, mark, wait, now, probeJson, podStatus, limitMs: limit, url: (port) => proxyUrl(pod.id, port), signal }, browser);
    hide = (text) => proof.hide(redactFixture(text));
    await proof.start();
    // Only the last step: an open page that nobody touches. Proves too little for a receipt.
    if (o.pageOnly) return { ...versions, ...(await untilStopped(proof, limit, { restart: false })) };
    const id = await queueImage(10_000);
    mark(`render queued that outlasts the ${IDLE_TEST_MINUTES}-minute idle limit`);
    const renderUntil = Math.max(now() + 2 * limit + 60_000, upAt + CATALOGUE_MS);
    while (now() < renderUntil) {
      await wait(POLL_MS);
      const s = await podStatus();
      if (s && s !== "RUNNING") throw new Error(`the pod went to ${s} DURING A RENDER`);
    }
    const queue = await probeJson("/queue");
    if (!JSON.stringify(queue.queue_running ?? []).includes(id)) throw new Error("inconclusive: the render ended before the idle limit had passed twice");
    mark("the render outlived the idle limit");
    const res = await post("/interrupt");
    if (!res.ok) throw new Error(`/interrupt answered HTTP ${res.status}`);
    const seen = await proof.inUse({ short: o.short });
    await visit(1);
    return { ...versions, ...seen, ...(o.short ? { short: true } : {}), ...(await untilStopped(proof, limit, { restart: true })) };
  };

  /** The real stop, and unless it was a short test, with an open page that nobody touches. */
  const untilStopped = async (proof, limit, { restart, alone = o.short, graceMs = 5 * 60_000, idleFrom = now() }) => {
    // An open page that nobody touches must not keep the pod: leave one open for the real stop.
    const openPage = alone ? null : browser.page(proxyUrl(pod.id), "tab", signal).catch((err) => ({ ok: false, out: err.message }));
    // From here on, nothing may use the pod. Reading pod.json is not use (idle_watch.py).
    for (;;) {
      // Near the limit, follow the log: a stopped pod may no longer show its last lines.
      const near = now() - idleFrom >= limit / 2;
      await wait(near ? 2_000 : POLL_MS);
      if (near) await saveLogs("-stop", /\[comfyui-mcp\/pod\] (warning|stopping):/);
      const s = await podStatus();
      const idle = now() - idleFrom;
      if (s === "EXITED") {
        if (idle < limit - 15_000) throw new Error(`the pod stopped after ${Math.round(idle / 1000)}s, before its idle limit`);
        mark("the idle pod stopped itself");
        const page = await openPage;
        if (page && !page.ok) throw new Error(`the pod stopped, but the open, untouched page did not see it as it should: ${page.out}`);
        if (page) mark("with an open page that nobody touched, which showed the message first");
        const stopped = { idleMinutes: limit / 60_000, stoppedAfterSeconds: Math.round(idle / 1000) };
        if (!restart) return stopped;
        await proof.afterStop({ boot, stopAt, keepAnswer });
        await saveLogs("-restart");
        // Everything is proven by now, so nothing here may fail the test.
        await visit(2).catch((err) => mark(`visit 2 ended: ${err.message}`));
        if (o.keep) {
          const res = await api.rest("POST", `/v2/pods/${pod.id}/action`, { body: { action: "stop" } });
          if (res.status !== 200) throw new Error(`the pod to keep did not stop: ${api.explain(res)}`);
          while ((await podStatus()) !== "EXITED") await wait(5_000);
          mark("stopped again, to keep");
        }
        return stopped;
      }
      if (s && s !== "RUNNING") throw new Error(`the idle pod went to ${s}`);
      if (idle > limit + graceMs) throw new Error(`the idle pod did not stop itself within ${graceMs / 60_000} minutes of its limit`);
    }
  };

  /** What a new user does first: install a node pack on an empty volume. */
  const installPack = async () => {
    const asked = now();
    const install = async () => {
      const task = randomBytes(4).toString("hex");
      const queued = await post("/v2/manager/queue/task", {
        ui_id: task, client_id: "image-test", kind: "install",
        params: { id: NODE_PACK, version: "latest", selected_version: "latest", mode: "remote", channel: "default" },
      });
      if (!queued.ok) throw new Error(`Manager refused the install: HTTP ${queued.status}`);
      const started = await post("/v2/manager/queue/start");
      if (!started.ok) throw new Error(`Manager did not start its queue: HTTP ${started.status}`);
      for (;;) {
        await wait(3_000);
        const { history } = await probeJson(`/v2/manager/queue/history?ui_id=${task}`).catch(() => ({}));
        if (history?.ui_id === task) return history;
      }
    };
    // Without the list in the image, Manager answers every install with this one
    // error until it has downloaded it (4 minutes on a real pod).
    const until = now() + (hasPackList(o.tag) ? 0 : MANAGER_LIST_MS);
    let done = await install();
    while (/Cannot resolve install target/.test(done.result ?? "") && now() < until) {
      log("  Manager is still loading its pack list; trying again");
      await wait(15_000);
      done = await install();
    }
    if (done.status?.status_str !== "success") throw new Error(`${NODE_PACK} was not installed: ${done.status?.status_str} ${done.result ?? ""}`);
    if (!JSON.stringify(await probeJson("/v2/customnode/installed")).toLowerCase().includes(NODE_PACK)) throw new Error(`Manager does not list ${NODE_PACK} after the install`);
    const nodePackSeconds = Math.round((now() - asked) / 1000);
    mark(`node pack ${NODE_PACK} installed, ${nodePackSeconds}s after the first try`);
    return { nodePack: NODE_PACK, nodePackSeconds };
  };

  const testSmallDisk = async () => ({ ...(await boot()), ...(await installPack()) });

  /** The template publishes these ports because each pod makes its own passwords.
   *  "Not answering" is no proof, so only a visible refusal counts. */
  const checkLocks = async () => {
    const ask = (port, path, init = {}) =>
      fetchWithin(15_000, proxyUrl(pod.id, port) + path, { ...init, signal }, proxyFetch);
    const refused = (r) => r.status === 401 || r.status === 403;
    const locks = {
      Jupyter: async () => refused(await ask(8888, "/api/contents")),
      "VS Code": async () => { const r = await ask(8081, "/"); return refused(r) || /\/login\b/.test(r.url); },
      "File Browser": async () => refused(await ask(8083, "/api/login", {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username: "", password: "" }),
      })),
    };
    for (const [service, locked] of Object.entries(locks)) {
      let ok = false;
      for (let i = 0; i < 5 && !ok; i++) {
        if (i) await wait(5_000);
        ok = await locked().catch(() => false);
      }
      if (!ok) throw new Error(`${service} did not ask a visitor for a password`);
    }
    mark("Jupyter, VS Code and File Browser refuse visitors without a password");
  };

  const checkPanel = async () => {
    const listed = await probeJson("/extensions");
    if (!listed.includes(PANEL_MAIN)) throw new Error("ComfyUI does not list the panel's main script");
    const files = listed.filter((f) => /^\/extensions\/comfyui-mcp-panel\/js\/[^/]+\.js$/.test(f));
    for (const f of files) {
      const res = await probe(f);
      const text = await res.text();
      if (!res.ok || !/javascript/.test(res.headers.get("content-type") ?? "") || !text.trim()) {
        throw new Error(`panel file ${f} is not served correctly (HTTP ${res.status}, ${text.length} bytes)`);
      }
    }
    mark(`panel served (${files.length} scripts)`);
  };

  /** One pod as a user gets it from the template, left alone until it stops itself. */
  const testTemplate = async () => {
    const versions = await boot();
    const { body } = await api.rest("GET", `/v2/pods/${pod.id}`);
    const wrong = unlike(live, body);
    if (wrong.length) throw new Error(`the pod does not match its template: ${wrong.join("; ")}`);
    mark(`the pod took over image, ports, ${body.disk} GB disk and ${body.mounts.persistent.size} GB volume from the template`);
    await checkPanel();
    await checkLocks();
    const limit = TEMPLATE_IDLE_MINUTES * 60_000;
    const proof = idleProof({ api, pod, mark, wait, now, probeJson, podStatus, limitMs: limit, url: (port) => proxyUrl(pod.id, port), signal }, browser);
    hide = proof.hide;
    const { idle_stop_minutes: minutes } = await proof.idleStatus();
    if (minutes !== TEMPLATE_IDLE_MINUTES) throw new Error(`idle-stop status shows ${minutes} minutes, not ${TEMPLATE_IDLE_MINUTES}`);
    mark(`idle-stop status shows ${minutes} minutes`);
    const lastSteps = now();
    await proof.start();
    // The pod counts from the last real use. An open, untouched VS Code tab is none, so
    // its clock may already run, but not from before these last steps.
    const idleSeconds = (await probeJson("/comfyui-mcp/pod.json")).idle_stop?.idle_seconds ?? 0;
    const idleFrom = Math.max(lastSteps, now() - idleSeconds * 1000);
    mark(`left alone from here; the pod counts ${idleSeconds}s without use so far`);
    // Manager's list may still be loading, and that counts as use.
    return { ...versions, ...(await untilStopped(proof, limit, { restart: false, alone: true, graceMs: 2 * CATALOGUE_MS, idleFrom })) };
  };

  const testImage = async () => {
    const versions = await boot();
    await checkPanel();
    const pack = await installPack();

    const id = await queueImage();
    mark("generation queued");
    let entry;
    while (!entry) {
      await wait(3_000);
      entry = (await probeJson(`/history/${id}`).catch(() => ({})))[id];
      if (entry?.status?.completed === false && entry.status.status_str !== "error") entry = null;
    }
    if (entry.status?.status_str === "error") {
      const detail = entry.status.messages?.find(([type]) => type === "execution_error")?.[1]?.exception_message;
      throw new Error(`generation failed: ${detail ?? "no detail"}`);
    }
    const out = Object.values(entry.outputs ?? {}).flatMap((n) => n.images ?? [])[0];
    if (!out) throw new Error("generation finished without an image");
    const view = await probe(`/view?${new URLSearchParams({ filename: out.filename, subfolder: out.subfolder ?? "", type: out.type ?? "output" })}`);
    if (!view.ok) throw new Error(`the generated image answered HTTP ${view.status}`);
    const png = checkPng(await view.arrayBuffer());
    mark("image generated and downloaded");

    if (hasOwnPasswords(o.tag)) await checkLocks();
    for (const port of portsFor(o.tag, template.ports).map((p) => p.split("/")[0]).filter((p) => p !== "3000")) {
      // A service may still be starting. RunPod's proxy answers 502 until it listens.
      const until = now() + PORT_MS;
      for (;;) {
        const { status, error } = await fetchWithin(15_000, proxyUrl(pod.id, port), { signal }, proxyFetch)
          .catch((err) => ({ status: 0, error: err.message }));
        const works = status >= 200 && status < 500 && status !== 404;
        if (works) { mark(`template port ${port} answers (HTTP ${status})`); break; }
        if (now() >= until) throw new Error(`the template offers port ${port}, but nothing works there: ${error ?? `HTTP ${status}`}`);
        await wait(5_000);
      }
    }
    return { ...versions, ...pack, imagePath: savePrivate(`image-${o.tag}-${name}.png`, png) };
  };

  /** True when the command ran and succeeded. Never throws. */
  const ranInPod = async (...command) => {
    const r = await api.rest("POST", `/v2/pods/${pod.id}/exec`, { body: { command, timeoutSeconds: 20 }, timeoutMs: 40_000 }).catch(() => null);
    return r?.status === 200 && r.body?.exitCode === 0;
  };

  /** Lend the idle test's pod to someone else for a few minutes. They read the state
   *  from visit.txt (it never holds the address) and may end early with a file. */
  const visit = async (n) => {
    if (!o.visit) return;
    const done = join(stateDir(), `visit-${n}-done`);
    const until = Math.min(now() + o.visit * 60_000, deadline - 60_000);
    if (!(await ranInPod("idle-stop", "set", "120"))) throw new Error("idle-stop set failed before the visit");
    savePrivate("visit.txt", `${n} open until ${new Date(until).toISOString()}\n`);
    mark(`visit ${n} open; to end it: touch ${done}`);
    while (now() < until && !existsSync(done)) await wait(2_000);
    savePrivate("visit.txt", `${n} closed\n`);
    // A new limit does not restart the idle clock, so do that too.
    if (!(await ranInPod("idle-stop", "set", String(IDLE_TEST_MINUTES))) || !(await ranInPod("idle-stop", "keep"))) throw new Error("idle-stop set failed after the visit");
    mark(`visit ${n} closed`);
  };

  /** Leave the passed pod up for someone else's test. Always inside this run's own
   *  time and cost limits, and nothing in here can undo the pass or skip the delete. */
  const holdPod = async () => {
    const until = Math.min(now() + o.hold * 60_000, deadline - 2 * 60_000);
    const endFile = join(stateDir(), `end-hold-${name}`);
    // The shipped limit could stop the pod while the other test is being set up.
    const set = await ranInPod("idle-stop", "set", "120");
    mark(`HOLD: at most ${Math.max(0, Math.round((until - now()) / 60_000))} more minutes at $${(pod.cost + diskHourly).toFixed(2)}/h; idle stop at 120 minutes: ${set ? "set" : "NOT set, 10 minutes apply"}`);
    log(`to end it now: touch ${endFile}`);
    while (now() < until && !signal.aborted && !existsSync(endFile)) {
      await pause(POLL_MS, signal);
      try { await podStatus(); } catch (err) { return mark(`hold ended: ${err.message}`); }
    }
    mark("hold ended");
  };

  const saveLogs = async (label = "", only = /./) => {
    // The log is a live stream, so read the backlog for a few seconds. It is the
    // only evidence left after the pod is deleted.
    let text = "";
    const read = async () => {
      const res = await api.request(`/v2/pods/${pod.id}/logs?tail=2000`, { timeoutMs: 8_000, stream: true });
      if (!res.ok) return log(`pod logs are not available (HTTP ${res.status})`);
      for await (const chunk of res.body) text += Buffer.from(chunk).toString("utf8");
    };
    // The pod still costs money: whatever the stream does, go on to the delete.
    let timer;
    await Promise.race([read().catch(() => {}), new Promise((done) => { timer = setTimeout(done, deps.logMs ?? 10_000); })]);
    clearTimeout(timer);
    if (hide(text) !== text) {
      failure ??= new Error("the pod log shows one of the pod's passwords or a private fixture URL");
      text = hide(text);
      log(`FAILED: the pod log shows one of the pod's passwords or a private fixture URL`);
    }
    if (only.test(text)) log(`pod logs saved: ${savePrivate(`${name}${label}.log`, text)}`);
  };

  try {
    for (const [i, c] of candidates.entries()) {
      pod = await create(c, i);
      if (pod) break;
    }
    if (!pod) throw new Error("every candidate GPU was refused");
    if (before.has(pod.id)) throw new Error(`RunPod answered with an existing pod (${pod.id})`);
    record("created", { podId: pod.id });
    const hourly = pod.cost + diskHourly;
    if (!(hourly > 0)) throw new Error("RunPod did not report the pod's price");
    deadline = Math.min(deadline, t0 + (o.maxCost / hourly) * 3_600_000);
    mark(`created pod ${pod.id} on ${pod.gpu?.id} at $${pod.cost}/h`);
    // The steps watch the deadline between their waits. This also ends a step that hangs.
    let timer;
    const hung = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("a step hung past the time limit")), deps.hungMs ?? Math.max(0, deadline - now()) + 60_000);
    });
    const test = { full: testImage, idle: testIdle, "small-disk": testSmallDisk, template: testTemplate }[o.kind];
    const all = async () => {
      const passed = await test();
      if (o.hold) await holdPod();
      return passed;
    };
    try { result = await Promise.race([all(), hung]); } finally { clearTimeout(timer); }
  } catch (err) {
    failure = signal.aborted ? new Error("interrupted") : err;
    log(`FAILED: ${failure.message}`);
  }

  let deleted;
  try {
    if (pod && !before.has(pod.id) && !signal.aborted) await saveLogs();
    if (!(o.keep && result && !failure && !signal.aborted)) deleted = await deleteOwnPods({
      api, name, before, ids: pod ? [pod.id] : [], ambiguous: ambiguous && !pod, log, sleep: (ms) => pause(ms), now,
    });
  } catch (err) {
    try { record("cleanup-failed", { podId: pod?.id ?? null }); } catch { /* keep the warning that matters */ }
    if (failure) err.message += ` (The test itself also failed: ${failure.message})`;
    throw err;
  }
  const minutes = (now() - t0) / 60_000;
  const cost = pod ? (minutes / 60) * (pod.cost + diskHourly) : 0;
  record(deleted ? "deleted" : "kept", { podId: pod?.id ?? null, cost });
  if (!deleted) {
    log(`pod ${pod.id} is stopped and KEPT: its ${o.volumeGb} GB volume costs $${(o.volumeGb * STOPPED_USD_PER_GB_HOUR).toFixed(4)}/h. ` +
      "Delete it with: node scripts/runpod-pod-test.mjs cleanup");
  } else log(deleted.length ? `pod ${deleted.join(", ")} deleted and confirmed gone` : "no pod was created");
  log(`total ${minutes.toFixed(1)} min, estimated cost $${cost.toFixed(3)} (hourly rate x time since the create call)`);

  const after = new Map((await api.listPods().catch(() => [])).map((p) => [p.id, p.status]));
  for (const [id, s] of before) {
    if (after.size && after.get(id) !== s) log(`note: existing pod ${id} changed ${s} -> ${after.get(id) ?? "gone"}; this run did not do that`);
  }
  if (failure) throw failure;

  const served = await digestOf(o.tag);
  if (served !== digest) throw new Error(`the tag moved during the test (${digest} -> ${served}); run it again`);
  if (o.pageOnly || o.kind === "template") {
    log(`PASS (${o.pageOnly ? "open page only" : `template ${TEMPLATE_ID}`}, no receipt): ${image} (${digest})`);
    return { passed: true, ...(o.pageOnly ? { pageOnly: true } : { kind: o.kind }), digest, cost, timings, ...result };
  }
  const receipt = { passed: true, kind: o.kind, tag: o.tag, digest, at: new Date(now()).toISOString(), gpu: pod.gpu?.id, cudaVersions: o.cudaVersions, disk: o.diskGb, cost, timings, ...result };
  log(`PASS (${o.kind}): ${image} (${digest})`);
  log(`receipt: ${savePrivate(receiptName(o.tag, o.kind), receipt)}`);
  if (result.imagePath) log(`look at the image yourself: ${result.imagePath}`);
  return receipt;
}

/** Finish runs whose cleanup never completed (crash, power loss). */
export async function cleanupOldRuns({ api, log = console.log, now = Date.now, sleep }) {
  let open = 0;
  for (const { file: f, run } of podRuns()) {
    if (run.state === "deleted") continue;
    if (!run.name?.startsWith(NAME_PREFIX)) throw new CleanupError(`${f} is not a pod-test record`);
    open++;
    await deleteOwnPods({
      api, name: run.name, before: new Set(run.before), ids: run.podId ? [run.podId] : [], ambiguous: false, log, now, sleep,
    });
    savePrivate(f, { ...run, state: "deleted" });
    log(`${run.name}: confirmed gone`);
  }
  if (!open) log("no unfinished pod-test runs on this machine");
}

const USAGE = `usage: node scripts/runpod-pod-test.mjs <X.Y> --cuda-versions 13.0,13.1,... [--test full|idle|small-disk|template] [--keep] [--short] [--hold <minutes, full only>] [--visit <minutes, idle only>] [--page-only] [--disk-gb <GB, small-disk only>] [--plan] [--gpu <id>]... [--cloud SECURE|COMMUNITY|ANY]
         [--max-minutes 45] [--max-cost 1] [--boot-minutes 15] [--volume-gb 20]
         [--expect-comfyui <version>] [--expect-torch <version>] [--env-file <path>]
       node scripts/runpod-pod-test.mjs cleanup [--env-file <path>]`;

export async function main(argv) {
  let args;
  try {
    const text = { type: "string" };
    args = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        plan: { type: "boolean" }, keep: { type: "boolean" }, short: { type: "boolean" }, "page-only": { type: "boolean" }, gpu: { type: "string", multiple: true }, cloud: text, "max-minutes": text,
        "max-cost": text, "boot-minutes": text, "volume-gb": text, "cuda-versions": text, "expect-comfyui": text, "expect-torch": text,
        "env-file": text, test: text, hold: text, visit: text, "disk-gb": text,
      },
    });
    if (args.positionals.length !== 1) throw new Error("give exactly one version tag");
    if (args.positionals[0] !== "cleanup") assertTag(args.positionals[0]);
  } catch (err) {
    console.error(`${err.message}\n${USAGE}`);
    return 2;
  }
  // A closed terminal must not turn a log line into a crash during cleanup.
  for (const stream of [process.stdout, process.stderr]) stream.on("error", () => {});
  const stop = new AbortController();
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) {
    process.on(sig, () => {
      console.error(stop.signal.aborted ? "still deleting the pod, please wait" : `${sig}: stopping and deleting the pod`);
      stop.abort();
    });
  }
  try {
    const api = createApi({ key: readApiKey(args.values["env-file"]) });
    if (args.positionals[0] === "cleanup") {
      await cleanupOldRuns({ api, sleep: (ms) => new Promise((r) => setTimeout(r, ms)) });
      return 0;
    }
    const v = args.values;
    const pins = expectedFromDockerfile(readFileSync(join(CTX, "Dockerfile"), "utf8"));
    const num = (key) => (v[key] === undefined ? undefined : Number(v[key]));
    const options = {
      fixtureUrl: process.env.RUNPOD_TEST_CHECKPOINT_URL, fixtureSha256: process.env.RUNPOD_TEST_CHECKPOINT_SHA256,
      tag: args.positionals[0], plan: v.plan, keep: v.keep, short: v.short, pageOnly: v["page-only"], gpus: v.gpu, cloud: v.cloud, kind: v.test, diskGb: num("disk-gb"),
      maxMinutes: num("max-minutes"), maxCost: num("max-cost"), hold: num("hold"), visit: num("visit"), bootMinutes: num("boot-minutes"), volumeGb: num("volume-gb"),
      expectComfyui: v["expect-comfyui"] ?? pins.comfyui, expectTorch: v["expect-torch"] ?? pins.torch,
    };
    if (!options.expectTorch) throw new Error("torch is not pinned in the Dockerfile; pass --expect-torch");
    options.cudaVersions = parseCudaVersions(v["cuda-versions"], minCudaOf(options.expectTorch));
    for (const k of Object.keys(options)) if (options[k] === undefined) delete options[k];
    const testProxy = process.env.RUNPOD_TEST_API_BASE; // loopback only, see apiBase()
    await runPodTest(options, {
      api,
      signal: stop.signal,
      ...(testProxy ? { proxyUrl: (id) => `${testProxy}/proxy/${id}`, digestOf: async () => `sha256:${"0".repeat(64)}`, verify: () => {} } : {}),
    });
    return 0;
  } catch (err) {
    console.error(err instanceof CleanupError ? `POD MAY STILL EXIST: ${err.message}` : `pod test failed: ${err.message}`);
    if (err instanceof CleanupError) return 3;
    return stop.signal.aborted ? 130 : 1;
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  // Not exitCode: a hung step may still hold a connection or a browser open.
  process.exit(await main(process.argv.slice(2)));
}
