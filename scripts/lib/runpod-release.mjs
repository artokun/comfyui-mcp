// Shared pieces of the RunPod image release: the API client, the registry
// digest lookup and the pod-test receipt that gates promotion.
//
// The API key travels ONLY in the Authorization header. It is never put in a
// URL, and every error string is scrubbed of it before it can reach a log.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { createInterface } from "node:readline/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const REPO = "artokun/comfyui-mcp-runpod";
export const TEMPLATE_ID = process.env.RUNPOD_TEMPLATE_ID || "bnqtkvcer3";
export const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
export const CTX = join(ROOT, "docker", "runpod");

/** Container disk in GB that the template gets. RunPod doesn't document whether
 *  the unpacked image counts against it, so it has room for the image and more. */
export const TEMPLATE_DISK_GB = 50;
/** What the pod writes next to the image: updates, caches, node installs. */
const DISK_SPARE_GB = 10;

/** The image's own idle stop: the pod stops itself after this many minutes
 *  without a user and with an idle GPU; 0 turns it off. Written into the
 *  template's environment, where people see it on the deploy page.
 *  See docker/runpod/idle_watch.py. */
export const IDLE = { env: "IDLE_STOP_MINUTES", minutes: "10" };

const since = (minor) => (tag) => {
  const [major, m] = tag.split(".").map(Number);
  return major > 1 || (major === 1 && m >= minor);
};
export const hasIdleStop = since(16);
/** From here on the image ships Manager's pack list, so installs work at once. */
export const hasPackList = since(17);

/** The same image also makes its own passwords for Jupyter, VS Code and File Browser. */
export const hasOwnPasswords = hasIdleStop;

/** Templates up to 1.14 gave every pod this one password, readable by anyone. */
export const SHARED_PASSWORD = "JUPYTER_PASSWORD";

/** The template's environment for `tag`. The API replaces the whole set. */
export function envFor(tag, env, minutes = IDLE.minutes) {
  const { [SHARED_PASSWORD]: _dropped, ...rest } = env ?? {};
  return hasIdleStop(tag) ? { ...rest, [IDLE.env]: String(minutes) } : rest;
}

/** Jupyter, File Browser and VS Code. Without passwords per pod, Jupyter stays off
 *  (its port would only show an error) and the other two would be open to anyone. */
const TOOL_PORTS = ["8888/http", "8083/http", "8081/http"];
export const portsFor = (tag, ports = []) => (hasOwnPasswords(tag)
  ? [...ports, ...TOOL_PORTS.filter((p) => !ports.includes(p))]
  : ports.filter((p) => !TOOL_PORTS.includes(p)));

/** The template's default volume disk. People can enlarge it, never shrink it. */
export const TEMPLATE_VOLUME_GB = 100;

/** Everything the template stage sets. `now` is the template as it is. */
export const templateFor = (tag, { name, allowedCudaVersions, now }) => ({
  image: `${REPO}:${tag}`, name, allowedCudaVersions, disk: TEMPLATE_DISK_GB,
  env: envFor(tag, now.env), ports: portsFor(tag, now.ports),
  mounts: { persistent: { path: now.mounts?.persistent?.path ?? "/workspace", size: TEMPLATE_VOLUME_GB } },
});

/** The pod tests that a release needs. `small-disk` is about old clients, not the image. */
export const testsFor = (tag) => (hasIdleStop(tag) ? ["full", "idle"] : ["full"]);

/** Every pod test on this machine shares this budget. */
export const TOTAL_USD = 2.5;
const RUN_FILE = /^pod-run-.+\.json$/;
export const podRuns = () =>
  (existsSync(stateDir()) ? readdirSync(stateDir()) : []).filter((f) => RUN_FILE.test(f))
    .map((file) => ({ file, run: JSON.parse(readFileSync(join(stateDir(), file), "utf8")) }));
/** A run that never reported its cost counts with its limit. */
export const spentUsd = () => podRuns().reduce((sum, { run }) => sum + (run.cost ?? run.maxCost ?? 0), 0);

/** Why `disk` GB is too small for an image of `bytes` unpacked, or null. */
export function diskProblem(disk, bytes) {
  if (!(bytes > 0)) return "the unpacked size of the image is unknown";
  const need = Math.ceil(bytes / 1e9) + DISK_SPARE_GB;
  return disk >= need ? null : `a ${disk} GB container disk is too small: the image is ${(bytes / 1e9).toFixed(1)} GB unpacked and needs at least ${need} GB`;
}

/** Rollback files, receipts and pod logs. Outside the repo: a rollback file
 *  holds the template's env VALUES, so it must never be committable. */
export const stateDir = () =>
  process.env.RUNPOD_RELEASE_DIR || join(homedir(), ".comfyui-mcp", "runpod-release");

/** Write a private (0600) file. `exclusive` refuses to replace an existing one. */
export function savePrivate(name, data, { exclusive = false } = {}) {
  mkdirSync(stateDir(), { recursive: true, mode: 0o700 });
  const path = join(stateDir(), name);
  const body = typeof data === "string" || Buffer.isBuffer(data) ? data : `${JSON.stringify(data, null, 2)}\n`;
  writeFileSync(path, body, { mode: 0o600, flag: exclusive ? "wx" : "w" });
  return path;
}

export function assertTag(tag) {
  if (!/^\d+\.\d+$/.test(tag ?? "")) throw new Error(`expected a version tag like 1.15, got "${tag ?? ""}"`);
  return tag;
}

/** The CUDA version a torch build needs from the host: 2.14.1+cu130 -> 13.0. */
export function minCudaOf(torch) {
  const m = /\+cu(\d+)(\d)$/.exec(torch ?? "");
  if (!m) throw new Error(`cannot tell which CUDA version torch "${torch}" needs`);
  return `${m[1]}.${m[2]}`;
}

/** Ask on the terminal. Only the full word counts, so a stray Enter is a no. */
export async function confirm(question) {
  if (!process.stdin.isTTY) return false;
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return (await rl.question(`${question}\nType "yes" to go ahead: `)).trim().toLowerCase() === "yes";
  } finally {
    rl.close();
  }
}

export const cudaAtLeast = (version, floor) => {
  const [a, b] = version.split(".").map(Number);
  const [c, d] = floor.split(".").map(Number);
  return a > c || (a === c && b >= d);
};

/** Parse --cuda-versions and refuse any host the image can't run on. RunPod
 *  matches this list EXACTLY: a host on 13.2 is not covered by "13.0". */
export function parseCudaVersions(text, minimum) {
  if (!text) throw new Error("--cuda-versions is required, for example 13.0,13.1,13.2");
  const list = text.split(",").map((s) => s.trim());
  const bad = list.filter((v) => !/^\d+\.\d+$/.test(v));
  if (bad.length) throw new Error(`not a CUDA version: "${bad.join('", "')}"`);
  if (new Set(list).size !== list.length) throw new Error("--cuda-versions lists a version twice");
  const low = list.filter((v) => !cudaAtLeast(v, minimum));
  if (low.length) throw new Error(`refusing CUDA ${low.join(", ")}: the image needs ${minimum} or newer`);
  return list;
}

/** RUNPOD_API_KEY, else runpodctl's config, else an untracked .env. */
export function readApiKey(envFile) {
  if (envFile) {
    // The caller named an account. Never fall back to another one's key.
    const key = /^\s*(?:export\s+)?RUNPOD_API_KEY\s*=\s*(.+)$/m.exec(readFileSync(envFile, "utf8"))?.[1]
      .trim().replace(/^(["'])(.*)\1$/, "$2");
    if (!key) throw new Error(`${envFile} has no RUNPOD_API_KEY`);
    return key;
  }
  const fromEnv = process.env.RUNPOD_API_KEY?.trim();
  if (fromEnv) return fromEnv;
  const sources = [
    [join(homedir(), ".runpod", "config.toml"), /^\s*api_?key\s*=\s*['"]([^'"]+)['"]/im],
    [join(ROOT, ".env"), /^RUNPOD_API_KEY=(.+)$/m],
  ];
  try {
    // .env lives only in the primary checkout when this runs from a worktree (#145).
    const common = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], {
      cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    sources.push([join(common, "..", ".env"), /^RUNPOD_API_KEY=(.+)$/m]);
  } catch { /* not a git checkout */ }
  for (const [path, re] of sources) {
    const key = existsSync(path) && re.exec(readFileSync(path, "utf8"))?.[1]?.trim();
    if (key) return key;
  }
  throw new Error("no RunPod API key: set RUNPOD_API_KEY or run `runpodctl config`");
}

/** Tests point the client at a loopback mock. Nothing else is accepted, so a
 *  stray environment variable can never send the key to another host. */
export function apiBase() {
  const override = process.env.RUNPOD_TEST_API_BASE;
  if (!override) return "https://api.runpod.io";
  if (new URL(override).hostname !== "127.0.0.1") throw new Error("RUNPOD_TEST_API_BASE must be on 127.0.0.1");
  return override.replace(/\/$/, "");
}

/** Fetch a whole answer within `ms`, or throw. A signal alone can't promise that:
 *  once the headers are in, Node may drop the link between the signal and the body,
 *  and a body that never ends would then block the delete of a paid pod. */
export async function fetchWithin(ms, url, { signal, ...init } = {}, fetchImpl = fetch) {
  const limit = new AbortController();
  let timer;
  let onAbort;
  const over = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new DOMException(`no complete answer within ${ms / 1000}s`, "TimeoutError")), ms);
    onAbort = () => reject(signal.reason);
    if (signal?.aborted) onAbort();
    else signal?.addEventListener("abort", onAbort);
  });
  try {
    const whole = (async () => {
      const res = await fetchImpl(url, { ...init, signal: limit.signal });
      const bytes = await res.arrayBuffer();
      const copy = new Response(bytes.byteLength ? bytes : null, { status: res.status, headers: res.headers });
      return Object.defineProperty(copy, "url", { value: res.url });
    })();
    return await Promise.race([whole, over]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
    limit.abort();
  }
}

export function createApi({ key, base = apiBase(), fetchImpl = fetch } = {}) {
  const scrub = (text) => String(text).split(key).join("<redacted>");
  const request = async (path, { method = "GET", body, headers = {}, timeoutMs = 30_000, anonymous = false, stream = false } = {}) => {
    try {
      const send = stream ? fetchImpl : (url, init) => fetchWithin(timeoutMs, url, init, fetchImpl);
      return await send(`${base}${path}`, {
        method,
        redirect: "error",
        headers: {
          ...(anonymous ? {} : { authorization: `Bearer ${key}` }),
          ...(body === undefined ? {} : { "content-type": "application/json" }),
          ...headers,
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        ...(stream ? { signal: AbortSignal.timeout(timeoutMs) } : {}),
      });
    } catch (err) {
      throw new Error(scrub(`RunPod ${method} ${path} got no response: ${err.cause?.code ?? err.message}`));
    }
  };
  /** Any HTTP answer resolves; only a missing or cut-off answer throws. */
  const rest = async (method, path, opts = {}) => {
    const res = await request(path, { ...opts, method });
    let text;
    try {
      text = await res.text();
    } catch (err) {
      throw new Error(scrub(`RunPod ${method} ${path} answer was cut off: ${err.message}`));
    }
    let json = null;
    try { json = JSON.parse(text); } catch { /* 204, or a proxy's HTML error page */ }
    return { status: res.status, body: json };
  };
  const explain = ({ status, body }) => {
    const extra = Array.isArray(body?.errors) ? ` (${body.errors.join("; ")})` : "";
    return scrub(`HTTP ${status}${body?.detail ? `: ${body.detail}` : ""}${extra}`).slice(0, 500);
  };
  const get = async (path) => {
    const r = await rest("GET", path);
    if (r.status !== 200 || r.body === null) throw new Error(`RunPod GET ${path} failed: ${explain(r)}`);
    return r.body;
  };
  const listPods = async () => {
    const pods = [];
    let cursor = "";
    do {
      const page = await get(`/v2/pods${cursor}`);
      // An unexpected shape must never read as "no pods left".
      if (!Array.isArray(page.pods)) throw new Error("RunPod GET /v2/pods returned no pod list");
      pods.push(...page.pods);
      cursor = page.pagination?.hasNextPage ? `?cursor=${encodeURIComponent(page.pagination.nextCursor)}` : "";
    } while (cursor);
    return pods;
  };
  /** The account's own templates. GraphQL's podTemplates leaves private ones out. */
  const listTemplates = async () => {
    const templates = [];
    let cursor = "";
    do {
      const page = await get(`/v2/templates${cursor}`);
      if (!Array.isArray(page.templates)) throw new Error("RunPod GET /v2/templates returned no template list");
      templates.push(...page.templates);
      cursor = page.pagination?.hasNextPage ? `?cursor=${encodeURIComponent(page.pagination.nextCursor)}` : "";
    } while (cursor);
    return templates;
  };
  const gql = async (query, variables, { anonymous } = {}) => {
    const r = await rest("POST", "/graphql", { body: { query, variables }, anonymous });
    if (r.body?.errors) {
      throw new Error(scrub(`RunPod GraphQL error: ${r.body.errors.map((e) => e.message).join("; ")}`).slice(0, 500));
    }
    if (r.status !== 200 || !r.body?.data) throw new Error(`RunPod GraphQL failed: HTTP ${r.status}`);
    return r.body.data;
  };
  return { rest, get, gql, listPods, listTemplates, request, explain };
}

/** The login that `docker push` would use, from wherever Docker keeps it. The
 *  secret stays in memory: it is never logged or passed on a command line. */
function dockerLogin(run = execFileSync) {
  const server = "https://index.docker.io/v1/";
  const dir = process.env.DOCKER_CONFIG || join(homedir(), ".docker");
  const config = existsSync(join(dir, "config.json")) ? JSON.parse(readFileSync(join(dir, "config.json"), "utf8")) : {};
  const helper = config.credHelpers?.[server] ?? config.credsStore;
  if (helper) {
    let out;
    try {
      out = run(`docker-credential-${helper}`, ["get"], { input: server, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"], timeout: 30_000 });
    } catch (err) {
      if (/logon session/i.test(`${err.stdout}${err.stderr}`)) throw new Error("this session cannot open the Windows credential store");
      if (/not found/i.test(`${err.stdout}`)) return null;
      throw new Error(`docker-credential-${helper} failed`);
    }
    const { Username, Secret } = JSON.parse(out);
    return Secret ? { user: Username, secret: Secret } : null;
  }
  const auth = config.auths?.[server]?.auth;
  if (!auth) return null;
  const [user, ...rest] = Buffer.from(auth, "base64").toString("utf8").split(":");
  return { user, secret: rest.join(":") };
}

/** Can Docker's login push? Asks Docker's token server what it would grant, the
 *  first step of any push, and uploads nothing. */
export async function dockerPushAccess({ fetchImpl = fetch, run } = {}) {
  const login = dockerLogin(run);
  if (!login) return { ok: false, detail: "no login: nobody is signed in to Docker Hub in this Windows session" };
  const ask = { service: "registry.docker.io", scope: `repository:${REPO}:pull,push` };
  const signal = AbortSignal.timeout(30_000);
  // "<token>" marks an identity token, which is exchanged with a POST instead.
  const res = login.user === "<token>"
    ? await fetchImpl("https://auth.docker.io/token", {
        method: "POST", redirect: "error", signal,
        body: new URLSearchParams({ ...ask, grant_type: "refresh_token", client_id: "docker", refresh_token: login.secret }),
      })
    : await fetchImpl(`https://auth.docker.io/token?${new URLSearchParams(ask)}`, {
        redirect: "error", signal, headers: { authorization: `Basic ${Buffer.from(`${login.user}:${login.secret}`).toString("base64")}` },
      });
  if (!res.ok) return { ok: false, detail: `no usable login: Docker Hub rejected the saved one (HTTP ${res.status}), so it is expired or revoked` };
  const answer = await res.json();
  const claims = JSON.parse(Buffer.from((answer.token ?? answer.access_token).split(".")[1], "base64url").toString("utf8"));
  const ok = (claims.access ?? []).some((a) => a.name === REPO && a.actions.includes("push"));
  return { ok, detail: ok ? `the login can push to ${REPO}` : `no push rights: signed in, but this account or token may not push to ${REPO}` };
}

/** The digest Docker Hub serves for a tag, or null when the tag doesn't exist.
 *  Anonymous, and needs no Docker. */
export async function registryDigest(tag, { fetchImpl = fetch } = {}) {
  const auth = await fetchImpl(
    `https://auth.docker.io/token?service=registry.docker.io&scope=repository:${REPO}:pull`,
    { signal: AbortSignal.timeout(30_000) },
  );
  if (!auth.ok) throw new Error(`Docker Hub token request failed: HTTP ${auth.status}`);
  const res = await fetchImpl(`https://registry-1.docker.io/v2/${REPO}/manifests/${tag}`, {
    method: "HEAD",
    headers: {
      authorization: `Bearer ${(await auth.json()).token}`,
      accept: [
        "application/vnd.oci.image.index.v1+json",
        "application/vnd.docker.distribution.manifest.list.v2+json",
        "application/vnd.oci.image.manifest.v1+json",
        "application/vnd.docker.distribution.manifest.v2+json",
      ].join(", "),
    },
    signal: AbortSignal.timeout(30_000),
  });
  if (res.status === 404) return null;
  const digest = res.headers.get("docker-content-digest");
  if (!res.ok || !/^sha256:[0-9a-f]{64}$/.test(digest ?? "")) {
    throw new Error(`Docker Hub manifest lookup for ${tag} failed: HTTP ${res.status}`);
  }
  return digest;
}

/** Re-check what the registry serves. Needs python3, not Docker. */
export function verifyRemote(tag) {
  execFileSync("python3", [join(CTX, "verify_image_remote.py"), `docker.io/${REPO}:${tag}`], { stdio: "inherit" });
}

export const readReceipt = (tag, kind) => JSON.parse(readFileSync(join(stateDir(), receiptName(tag, kind)), "utf8"));

export const receiptName = (tag, kind = "full") => `pod-test-${tag}${kind === "full" ? "" : `-${kind}`}.json`;

/** Promotion's gate: a passing pod test of exactly the bits the tag serves now.
 *  The receipt lives on the machine that ran the pod test. Another machine (the
 *  build PC, which holds the Docker Hub login) passes the digest that the pod
 *  test printed when it passed. */
export async function requirePodTest(tag, { kind = "full", testedDigest, digestOf = registryDigest } = {}) {
  if (!testedDigest) {
    const path = join(stateDir(), receiptName(tag, kind));
    if (!existsSync(path)) throw new Error(`blocked: no passing ${kind === "full" ? "" : `${kind} `}pod test for ${tag} (${path} is missing)`);
    const receipt = JSON.parse(readFileSync(path, "utf8"));
    if (receipt.passed !== true || receipt.tag !== tag || (receipt.kind ?? "full") !== kind) throw new Error(`blocked: ${path} is not a pass for ${tag}`);
    testedDigest = receipt.digest;
  }
  const served = await digestOf(tag);
  if (!served || served !== testedDigest) {
    throw new Error(`blocked: the pod test covered ${testedDigest}, but ${REPO}:${tag} now serves ${served}`);
  }
  return served;
}
