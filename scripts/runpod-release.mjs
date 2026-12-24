#!/usr/bin/env node
// Staged release of the RunPod template image. Each stage runs on its own and
// refuses to start until the stage before it has demonstrably passed.
//
//   node scripts/runpod-release.mjs <stage> ...
//
//   STAGE                        WHERE       CHANGES
//   status                       anywhere    nothing
//   build <X.Y>                  build PC    local image :build-<X.Y>
//   push <X.Y>                   build PC    Docker Hub :<X.Y> only
//   pod-test <X.Y>               key holder  one paid pod, deleted afterwards
//   latest <X.Y>                 build PC    Docker Hub :latest
//   template <X.Y> ...           key holder  a template's image, name, CUDA list + disk
//   rollback <file>              key holder  puts that template back
//   clone-template               key holder  a private throwaway copy of the live one
//   compare-template <id>        key holder  nothing; copy vs live, and privacy
//   delete-template <id>         key holder  deletes such a copy
//   throwaways                   key holder  nothing; lists leftover copies
//
// The template stages need the key of the account that OWNS the template. The
// pod test works from any account: copy its receipt, pod-test-<X.Y>.json, into
// RUNPOD_RELEASE_DIR on the machine that runs `latest` and `template`.
//
// HOW A FAILURE BLOCKS LATER STAGES. The stages run on two machines, so the
// gates rest on what Docker Hub serves, not on local flags:
//   push      needs :build-<X.Y>, which `build` removes first and only tags on
//             success, and test_image.sh must pass. An existing tag is refused.
//   pod-test  re-verifies the registry's copy, then tests it on a GPU. A pass is
//             recorded against the image DIGEST.
//   latest    needs that digest to still be what :<X.Y> serves. On a machine
//             without the receipt, pass --tested-digest from the pod test.
//   template  needs the receipt, :latest at the same digest, and the CUDA list
//             and container disk that the pod test used. From 1.16 on it also needs
//             the idle test's receipt, and it sets the idle-stop variable. Only a private copy from `clone-template`
//             skips this, so that the write can be rehearsed.
//
// pod-test, template and rollback need no Docker. `latest` copies the manifest
// inside the registry, so it needs a Docker Hub login but no local image.
//
// The template is written with REST v2 `PATCH /v2/templates/{id}`, which leaves
// omitted fields alone. GraphQL's saveTemplate replays a whole field set
// instead, and this script's old query did not fetch isPublic, isServerless,
// category, allowedCudaVersions, startSsh, startJupyter, startScript,
// advancedStart, config or containerRegistryAuthId.
//
// Env knobs: RUNPOD_DONOR (extras donor image; aitrepreneur/comfyui:2.3.5 for a
// from-scratch bootstrap), RUNPOD_API_KEY (else runpodctl's
// config, else .env), RUNPOD_RELEASE_DIR (receipts and rollback files).
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual, parseArgs } from "node:util";
import {
  CTX, REPO, TEMPLATE_DISK_GB, TEMPLATE_ID, assertTag, createApi, minCudaOf, parseCudaVersions, readApiKey, readReceipt, registryDigest,
  IDLE, SHARED_PASSWORD, confirm, dockerPushAccess, requirePodTest, templateFor, testsFor, savePrivate, stateDir,
} from "./lib/runpod-release.mjs";
import { imageGate } from "./lib/runpod-image-gate.mjs";
import { expectedFromDockerfile, main as podTest } from "./runpod-pod-test.mjs";

const run = (cmd, args) => execFileSync(cmd, args, { stdio: "inherit" });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---- template ---------------------------------------------------------------

// Every field PodTemplate exposes except the owner id and the counters that move
// by themselves (earned, runtimeInMin). Probed on the live API 2026-12-22.
const GQL_FIELDS = `id name imageName isPublic isServerless isRunpod category config advancedStart
  allowedCudaVersions boundEndpointId containerDiskInGb containerRegistryAuthId createdAt dockerArgs
  env { key value } ports readme startJupyter startScript startSsh volumeInGb volumeMountPath`;
/** The fields PATCH accepts (UpdateTemplateRequest). */
const PATCHABLE = [
  "name", "image", "args", "disk", "ports", "env", "registry", "mounts", "serverless", "public", "category",
  "startSsh", "startJupyter", "allowedCudaVersions",
];

/** Read the template through both APIs: REST has the PATCH shape, and GraphQL
 *  shows fields that REST leaves out (readme, startScript, advancedStart). */
export async function readTemplate(api, id) {
  const rest = await api.get(`/v2/templates/${id}`);
  const { podTemplate: graphql } = await api.gql(`query { podTemplate(id: ${JSON.stringify(id)}) { ${GQL_FIELDS} } }`);
  if (graphql?.id !== id || rest.id !== id) throw new Error(`template ${id} was not found`);
  graphql.env = [...(graphql.env ?? [])].sort((a, b) => a.key.localeCompare(b.key));
  return sameEmpty({ rest, graphql });
}

/** RunPod returns an unset field as "" or null, depending on how the template was made. */
function sameEmpty(t) {
  t.rest.registry ||= null;
  t.graphql.containerRegistryAuthId ||= null;
  t.graphql.startScript ||= null;
  return t;
}

/** RunPod answers 422 for an image that the registry doesn't have. */
async function requireImage(image, digestOf) {
  if (!image.startsWith(`${REPO}:`)) return;
  if (!(await digestOf(image.slice(REPO.length + 1)))) throw new Error(`blocked: ${image} is not on Docker Hub, and RunPod refuses a template whose image does not exist`);
}

/** Anyone can read a public template, but only its owner can change it. */
async function requireOwner(api, id) {
  if (!(await api.listTemplates()).some((t) => t.id === id)) {
    throw new Error(`blocked: this API key's account does not own template ${id}, so RunPod will not let it write; use the owner's key`);
  }
}

/** Names of the fields that differ. Names only: env values are secrets. */
export function templateDiff(a, b) {
  return ["rest", "graphql"].flatMap((side) =>
    [...new Set([...Object.keys(a[side]), ...Object.keys(b[side])])]
      .filter((k) => !isDeepStrictEqual(a[side][k], b[side][k]))
      .map((k) => `${side}.${k}`));
}

/** What the template must look like after `patch`, and nothing else. */
function withPatch(before, patch) {
  const want = structuredClone(before);
  Object.assign(want.rest, patch);
  if ("name" in patch) want.graphql.name = patch.name;
  if ("image" in patch) want.graphql.imageName = patch.image;
  if ("allowedCudaVersions" in patch) want.graphql.allowedCudaVersions = patch.allowedCudaVersions;
  if ("env" in patch) {
    want.graphql.env = Object.entries(patch.env).map(([key, value]) => ({ key, value })).sort((a, b) => a.key.localeCompare(b.key));
  }
  if ("disk" in patch) want.graphql.containerDiskInGb = patch.disk;
  if ("ports" in patch) want.graphql.ports = patch.ports.join(",");
  if ("mounts" in patch) {
    want.graphql.volumeInGb = patch.mounts.persistent.size;
    want.graphql.volumeMountPath = patch.mounts.persistent.path;
  }
  return want;
}

async function patchTemplate(api, id, patch) {
  let problem = "";
  try {
    const res = await api.rest("PATCH", `/v2/templates/${id}`, { body: patch });
    if (res.status !== 200) problem = api.explain(res);
  } catch (err) {
    problem = err.message;
  }
  return problem; // The read-back decides: a lost answer may still have been applied.
}

async function settle(api, id, want, pause) {
  let left;
  for (let i = 0; i < 5; i++) {
    if (i) await pause(3_000);
    left = templateDiff(want, await readTemplate(api, id));
    if (left.length === 0) break;
  }
  return left;
}

export async function updateTemplate({ api, id, patch, dryRun = false, log = console.log, pause = sleep, now = new Date() }) {
  const before = await readTemplate(api, id);
  log(`template ${id} (${before.rest.public ? "PUBLIC" : "private"})`);
  const change = Object.fromEntries(Object.entries(patch).filter(([k, v]) => !isDeepStrictEqual(before.rest[k], v)));
  for (const [k, v] of Object.entries(change)) {
    // Env values are secrets. Only our own idle setting is shown.
    const show = (value) => (k === "env" ? `[${Object.keys(value ?? {}).map((n) => (n === IDLE.env ? `${n}=${value[n]}` : n)).join(", ")}]` : JSON.stringify(value));
    log(`  ${k}: ${show(before.rest[k])} -> ${show(v)}`);
  }
  log(`  unchanged: ${PATCHABLE.filter((k) => !(k in change)).join(", ")}, readme`);
  if (Object.keys(change).length === 0) {
    log("template already matches; nothing to do");
    return null;
  }
  try {
    await requireOwner(api, id);
  } catch (err) {
    if (!dryRun) throw err;
    log(`dry run: a real run would stop here: ${err.message}`);
  }
  if (dryRun) {
    log("dry run: nothing was written");
    return null;
  }
  const file = savePrivate(
    `template-${id}-${now.toISOString().replace(/[:.]/g, "-")}.json`,
    { savedAt: now.toISOString(), id, ...before },
    { exclusive: true },
  );
  log(`rollback file (holds env values, keep it private): ${file}`);
  const undo = `to undo: rollback ${file}`;
  const problem = await patchTemplate(api, id, change);
  let left;
  try {
    left = await settle(api, id, withPatch(before, change), pause);
  } catch (err) {
    throw new Error(`the template was sent an update but could not be read back (${err.message}). Check it, or ${undo}`);
  }
  if (left.length) {
    throw new Error(`template read-back does not match in: ${left.join(", ")}${problem ? ` (RunPod said: ${problem})` : ""}. ${undo}`);
  }
  log(`template ${id} updated; every other field read back unchanged`);
  log(undo);
  return file;
}

export async function rollbackTemplate({ api, file, dryRun = false, digestOf = registryDigest, log = console.log, pause = sleep }) {
  const saved = JSON.parse(readFileSync(file, "utf8"));
  const { id } = saved;
  if (!id || saved.rest?.id !== id || saved.graphql?.id !== id) throw new Error(`${file} is not a template rollback file`);
  const want = sameEmpty({ rest: saved.rest, graphql: saved.graphql });
  const shared = SHARED_PASSWORD in (want.rest.env ?? {});
  if (shared) {
    delete want.rest.env[SHARED_PASSWORD];
    want.graphql.env = want.graphql.env.filter((e) => e.key !== SHARED_PASSWORD);
    log(`NOT restored: ${SHARED_PASSWORD}. Every pod shared it and anyone could read it, so it stays out of the template. ` +
      `Jupyter does not start on images before 1.16 until a pod's owner sets one. The old value is only in ${file}`);
  }
  const current = await readTemplate(api, id);
  const patch = Object.fromEntries(
    PATCHABLE.filter((k) => !isDeepStrictEqual(want.rest[k], current.rest[k])).map((k) => [k, want.rest[k]]),
  );
  // One request, so the image, name and CUDA list go back together: 1.14 also
  // runs on the 12.x hosts that a newer image must not get.
  log(`template ${id}, fields to restore: ${Object.keys(patch).join(", ") || "none"}`);
  const reopened = (want.rest.ports ?? []).filter((p) => /^808[13]\//.test(p) && !(current.rest.ports ?? []).includes(p));
  if (reopened.length) log(`NOTE: this opens ${reopened.join(", ")} again, which images before 1.16 serve WITHOUT a password`);
  if (dryRun) return;
  await requireOwner(api, id);
  // An unreachable Docker Hub must not hold up a rollback; only a missing tag does.
  if ("image" in patch) await requireImage(patch.image, (t) => digestOf(t).catch(() => "unknown"));
  const problem = Object.keys(patch).length ? await patchTemplate(api, id, patch) : "";
  const left = await settle(api, id, want, pause);
  if (left.length) {
    throw new Error(`still different after the rollback: ${left.join(", ")}${problem ? ` (RunPod said: ${problem})` : ""}. The original values are in ${file}`);
  }
  log(`template ${id} matches ${file} again${shared ? `, except for ${SHARED_PASSWORD}` : ""}`);
}

// ---- throwaway copy -----------------------------------------------------------

// The name is the marker, so a copy can be found from any machine and after any
// crash. The template stage makes a copy keep the prefix when it renames it.
const THROWAWAY = "comfyui-mcp-throwaway-";
const isThrowaway = (t) => t.id !== TEMPLATE_ID && t.name.startsWith(THROWAWAY);
const findThrowaway = async (api, id) => (await api.listTemplates()).find((t) => t.id === id && isThrowaway(t));

export async function listThrowaways({ api, log = console.log }) {
  const found = (await api.listTemplates()).filter(isThrowaway);
  for (const t of found) log(`${t.id} ${t.name} (${t.public === false ? "private" : "PUBLIC, delete it now"})`);
  if (!found.length) log("no throwaway templates on this account");
}

/** A private copy of the live template, readme included, to rehearse on. */
export async function cloneTemplate({ api, log = console.log, pause = sleep }) {
  const live = await readTemplate(api, TEMPLATE_ID);
  const name = `${THROWAWAY}${randomBytes(4).toString("hex")}`;
  const g = live.graphql;
  // REST can't write a readme, and "the readme survives a PATCH" is one of the
  // things to prove, so create through GraphQL with its documented fields.
  const input = {
    name, imageName: g.imageName, containerDiskInGb: g.containerDiskInGb, volumeInGb: g.volumeInGb,
    volumeMountPath: g.volumeMountPath, dockerArgs: g.dockerArgs, ports: g.ports, env: g.env, readme: g.readme,
  };
  log(`creating ${name}`);
  let problem = "";
  try {
    await api.gql("mutation Save($input: SaveTemplateInput!) { saveTemplate(input: $input) { id } }", { input });
  } catch (err) {
    problem = err.message;
  }
  // Names are unique, so the list says whether it exists even if the answer was lost.
  let id;
  for (let i = 0; i < 5 && !id; i++) {
    if (i) await pause(3_000);
    id = (await api.listTemplates()).find((t) => t.name === name)?.id;
  }
  if (!id) throw new Error(`${name} is not on this account${problem ? ` (${problem})` : ""}; if it turns up later, throwaways lists it`);
  log(`created ${id} (${name})`);
  const undo = `delete it with: delete-template ${id}`;
  // saveTemplate's documented fields don't cover these, so PATCH sets them.
  const patch = {
    public: false, category: live.rest.category, startSsh: live.rest.startSsh, startJupyter: live.rest.startJupyter,
    allowedCudaVersions: live.rest.allowedCudaVersions,
  };
  problem = await patchTemplate(api, id, patch);
  const copy = await readTemplate(api, id);
  const want = structuredClone(live);
  Object.assign(want.rest, { id, name, public: false });
  Object.assign(want.graphql, { id, name, isPublic: false, createdAt: copy.graphql.createdAt });
  const left = await settle(api, id, want, pause);
  if (left.length) throw new Error(`the copy differs from the live template in: ${left.join(", ")}${problem ? ` (RunPod said: ${problem})` : ""}; ${undo}`);
  await compareTemplate({ api, id, log });
  if (await readableByAnyone(api, id)) throw new Error(`${id} can be read without an API key; ${undo}`);
  log(undo);
  return id;
}

/** Asks without the API key. The live template must be readable that way, or a
 *  "no" for the copy would prove nothing. */
async function readableByAnyone(api, id) {
  const read = async (t) =>
    (await api.gql(`query { podTemplate(id: ${JSON.stringify(t)}) { id } }`, undefined, { anonymous: true })).podTemplate?.id === t;
  if (!(await read(TEMPLATE_ID))) throw new Error("cannot check privacy: the public template is not readable without a key either");
  return read(id);
}

/** Read-only: where a template stands against the live one, and who can see it. */
export async function compareTemplate({ api, id, log = console.log }) {
  const [live, copy] = [await readTemplate(api, TEMPLATE_ID), await readTemplate(api, id)];
  log(`${id}: REST public=${copy.rest.public}, GraphQL isPublic=${copy.graphql.isPublic}, readable without a key: ${(await readableByAnyone(api, id)) ? "YES" : "no"}`);
  log(`fields that differ from ${TEMPLATE_ID}: ${templateDiff(live, copy).join(", ") || "none"}`);
  for (const k of ["name", "image", "allowedCudaVersions"]) log(`  ${k}: ${JSON.stringify(copy.rest[k])}`);
}

/** Its rollback files hold env values and are useless without the copy. */
function deleteCopysFiles(id, log) {
  for (const f of existsSync(stateDir()) ? readdirSync(stateDir()) : []) {
    if (!f.startsWith(`template-${id}-`)) continue;
    const saved = JSON.parse(readFileSync(join(stateDir(), f), "utf8"));
    if (saved.id !== id || !saved.rest.name.startsWith(THROWAWAY)) continue;
    rmSync(join(stateDir(), f));
    log(`deleted its rollback file ${f}`);
  }
}

export async function deleteTemplate({ api, id, log = console.log, pause = sleep }) {
  if (id === TEMPLATE_ID) throw new Error(`refusing: ${id} is the live template`);
  const exists = async () => {
    const res = await api.rest("GET", `/v2/templates/${id}`);
    if (res.status !== 200 && res.status !== 404) throw new Error(`cannot tell whether ${id} still exists: ${api.explain(res)}`);
    return res.status === 200;
  };
  if (await exists()) {
    if (!(await findThrowaway(api, id))) throw new Error(`refusing: ${id} is not a ${THROWAWAY}* template on this account`);
    const res = await api.rest("DELETE", `/v2/templates/${id}`);
    for (let i = 0; i < 5 && (await exists()); i++) await pause(3_000);
    if (await exists()) throw new Error(`${id} still exists: ${api.explain(res)}`);
  }
  log(`template ${id} is gone`);
  deleteCopysFiles(id, log);
}

/** What must hold before a template may be written. Returns the checked list. */
export async function requireTemplateGate({ api, id, tag, name, cudaVersions, digestOf = registryDigest, log = console.log }) {
  await requireImage(`${REPO}:${tag}`, digestOf);
  const copy = await findThrowaway(api, id);
  if (copy) {
    if (copy.public !== false) throw new Error(`blocked: ${id} is not private`);
    if (!name.startsWith(THROWAWAY)) throw new Error(`blocked: name a throwaway copy ${THROWAWAY}..., so that it can still be found and deleted`);
    log(`${id} is a private throwaway copy: the pod-test and :latest gates are skipped`);
    return parseCudaVersions(cudaVersions, minCudaOf(expectedFromDockerfile(readFileSync(join(CTX, "Dockerfile"), "utf8")).torch));
  }
  await requireLatest(tag, { digestOf });
  for (const kind of testsFor(tag)) await requirePodTest(tag, { kind, digestOf });
  // The torch build that the pod really reported, not what the Dockerfile says today.
  const receipt = readReceipt(tag);
  const list = parseCudaVersions(cudaVersions, minCudaOf(receipt.torch));
  if (!isDeepStrictEqual(list, receipt.cudaVersions)) {
    throw new Error(`blocked: the pod test used CUDA ${receipt.cudaVersions?.join(",")}, not ${list.join(",")}`);
  }
  if (receipt.disk !== TEMPLATE_DISK_GB) throw new Error(`blocked: the pod test used a ${receipt.disk} GB container disk, not ${TEMPLATE_DISK_GB}`);
  return list;
}

// ---- docker stages ----------------------------------------------------------

function build(tag) {
  const candidate = `${REPO}:build-${tag}`;
  // Drop an older candidate first, so a failed build leaves nothing to push.
  try {
    execFileSync("docker", ["image", "rm", candidate], { stdio: "ignore" });
  } catch { /* there was none */ }
  // Cache-busts the panel clone layer; no local clone needed.
  const sha = execFileSync("git", ["ls-remote", "https://github.com/artokun/comfyui-mcp-panel.git", "refs/heads/main"], {
    encoding: "utf8",
  }).split(/\s+/)[0];
  if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error("could not resolve the panel's main commit");
  const donor = process.env.RUNPOD_DONOR || `${REPO}:latest`;
  console.log(`building ${candidate}: panel ${sha.slice(0, 8)}, extras donor ${donor}`);
  run("docker", [
    "build",
    "--build-arg", `PANEL_CACHEBUST=${sha}`,
    "--build-arg", `RUNPOD_SRC_IMAGE=${donor}`,
    "--build-arg", "INCLUDE_RUNPOD_EXTRAS=1",
    "--build-arg", "BAKE_SPOTCHECK_MODEL=1",
    "-t", candidate, CTX,
  ]);
}

/** On Windows, plain `bash` is usually WSL, which can't see Docker Desktop's paths. */
function bash() {
  const git = "C:\\Program Files\\Git\\bin\\bash.exe";
  return process.platform === "win32" && existsSync(git) ? git : "bash";
}

async function push(tag, image) {
  if (await registryDigest(tag)) throw new Error(`refusing: ${REPO}:${tag} already exists on Docker Hub`);
  run(bash(), [join(CTX, "deploy-dockerhub.sh").replaceAll("\\", "/"), tag, image ?? `${REPO}:build-${tag}`]);
}

/** Copy the tested manifest to :latest, by digest, inside the registry. */
export async function moveLatest(tag, { testedDigest, digestOf = registryDigest, exec = run, log = console.log, pause = sleep } = {}) {
  const digest = await requirePodTest(tag, { testedDigest, digestOf });
  const old = await digestOf("latest");
  if (old === digest) return log(`:latest already serves ${tag}`);
  const copy = (d) => ["buildx", "imagetools", "create", "--prefer-index=false", "-t", `${REPO}:latest`, `${REPO}@${d}`];
  log(`:latest: ${old} -> ${digest}`);
  if (old) log(`to undo: docker ${copy(old).join(" ")}`);
  exec("docker", copy(digest));
  for (let i = 0; i < 5; i++) {
    if (i) await pause(3_000);
    if ((await digestOf("latest")) === digest) return log(`:latest now serves ${tag}`);
  }
  throw new Error(":latest does not serve the tested image after the copy");
}

export async function requireLatest(tag, { digestOf = registryDigest } = {}) {
  const digest = await requirePodTest(tag, { digestOf });
  const latest = await digestOf("latest");
  if (latest !== digest) throw new Error(`blocked: :latest serves ${latest}, not the tested ${digest}; run the latest stage first`);
}

async function status(wanted, envFile) {
  for (const tag of ["latest", wanted].filter(Boolean)) {
    console.log(`${REPO}:${tag} -> ${(await registryDigest(tag)) ?? "not on Docker Hub"}`);
  }
  const api = createApi({ key: readApiKey(envFile) });
  const { rest } = await readTemplate(api, TEMPLATE_ID);
  const owned = (await api.listTemplates()).some((t) => t.id === TEMPLATE_ID);
  console.log(`this API key ${owned ? "owns" : "does NOT own"} template ${TEMPLATE_ID}`);
  const { env, ...shown } = rest;
  console.log(`template ${TEMPLATE_ID}: ${JSON.stringify(shown, null, 2)}\nenv keys: ${Object.keys(env ?? {}).join(", ")}`);
}

/** Read-only facts about this machine and account, as one JSON line. The driver
 *  (scripts/runpod-finish.mjs) asks for them over ssh. */
async function probe(image, envFile) {
  const attempt = async (fn) => { try { return await fn(); } catch (err) { return { error: err.message.split("\n")[0] }; } };
  const docker = (...args) => execFileSync("docker", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const out = {
    account: await attempt(async () => {
      const api = createApi({ key: readApiKey(envFile) });
      const mine = await api.listTemplates();
      const { image: now, name, allowedCudaVersions, disk, env, ports, mounts } = await api.get(`/v2/templates/${TEMPLATE_ID}`);
      return { owns: mine.some((t) => t.id === TEMPLATE_ID), template: { image: now, name, allowedCudaVersions, disk, ports, volume: mounts?.persistent?.size ?? null, sharedPassword: SHARED_PASSWORD in (env ?? {}), idle: env?.[IDLE.env] ?? null }, throwaways: mine.filter(isThrowaway).map((t) => t.id) };
    }),
    // The layers' sizes, unpacked. `docker images` adds the compressed copy to that.
    image: await attempt(() => ({
      id: docker("image", "inspect", image, "--format", "{{.Id}}"),
      unpacked: docker("history", "--human=false", "--format", "{{.Size}}", image).split(/\s+/).reduce((sum, n) => sum + Number(n), 0),
    })),
    rollbacks: await attempt(() => (existsSync(stateDir()) ? readdirSync(stateDir()) : [])
      .filter((f) => f.startsWith(`template-${TEMPLATE_ID}-`)).sort()
      .map((f) => ({ file: join(stateDir(), f), image: JSON.parse(readFileSync(join(stateDir(), f), "utf8")).rest.image }))),
  };
  console.log(`PROBE ${JSON.stringify(out)}`);
}

/** Needs the session that holds Docker's login, so it is not part of `probe`. */
async function pushAccess() {
  let answer;
  try { answer = await dockerPushAccess(); } catch (err) { answer = { ok: false, detail: err.message.split("\n")[0] }; }
  console.log(`PUSH ${JSON.stringify(answer)}`);
}

// ---- CLI --------------------------------------------------------------------

const USAGE = `usage: node scripts/runpod-release.mjs <stage>
  status [X.Y]
  build <X.Y>
  image-gate <X.Y> [--image <local ref>]   (local containers only; deploy-dockerhub.sh runs it before a push)
  push <X.Y> [--image <local ref>]
  pod-test <X.Y> [pod test options; --plan is read-only]
  latest <X.Y> [--tested-digest sha256:...]
  template <X.Y> --template-id <id> --name "<template name>" --cuda-versions 13.0,13.1,... [--dry-run] [--yes]
  rollback <file> [--dry-run]
  clone-template
  compare-template <id>
  delete-template <id>
  throwaways
  probe [--image <local ref>]    (JSON for runpod-finish.mjs)
  push-access                    (asks what the Docker login may do; pushes nothing)
Every stage that talks to RunPod takes --env-file <path>: the key comes from that
file only. Without it: RUNPOD_API_KEY, then runpodctl's config, then .env.`;

async function main(argv) {
  const [stage, ...rest] = argv;
  if (stage === "pod-test") return podTest(rest);
  let v, target;
  try {
    const text = { type: "string" };
    const parsed = parseArgs({
      args: rest, allowPositionals: true,
      options: { image: text, "tested-digest": text, name: text, "cuda-versions": text, "template-id": text, "env-file": text, "dry-run": { type: "boolean" }, yes: { type: "boolean" } },
    });
    v = parsed.values;
    target = parsed.positionals[0];
    if (!["status", "build", "image-gate", "push", "latest", "template", "rollback", "clone-template", "compare-template", "delete-template", "throwaways", "probe", "push-access"].includes(stage)) throw new Error(`unknown stage "${stage ?? ""}"`);
    if (parsed.positionals.length > 1) throw new Error("too many arguments (quote the template name)");
    if (stage === "rollback" && !target) throw new Error("rollback needs the file that the template stage printed");
    if (["compare-template", "delete-template"].includes(stage) && !/^\w+$/.test(target ?? "")) throw new Error(`${stage} needs a template id`);
    if (["build", "image-gate", "push", "latest", "template"].includes(stage)) assertTag(target);
    if (stage === "template") {
      for (const k of ["template-id", "name", "cuda-versions"]) if (!v[k]?.trim()) throw new Error(`the template stage needs --${k}`);
      if (!/^\w+$/.test(v["template-id"])) throw new Error("--template-id is not a template id");
    }
  } catch (err) {
    console.error(`${err.message}\n${USAGE}`);
    return 2;
  }
  try {
    if (stage === "status") await status(target, v["env-file"]);
    if (stage === "probe") await probe(v.image ?? `${REPO}:build`, v["env-file"]);
    if (stage === "push-access") await pushAccess();
    if (stage === "build") build(target);
    if (stage === "image-gate") await imageGate({ tag: target, image: v.image ?? `${REPO}:build-${target}` });
    if (stage === "push") await push(target, v.image);
    if (stage === "latest") await moveLatest(target, { testedDigest: v["tested-digest"] });
    if (!["rollback", "clone-template", "compare-template", "delete-template", "throwaways", "template"].includes(stage)) return 0;
    const api = createApi({ key: readApiKey(v["env-file"]) });
    if (stage === "throwaways") await listThrowaways({ api });
    if (stage === "rollback") await rollbackTemplate({ api, file: target, dryRun: v["dry-run"] });
    if (stage === "clone-template") await cloneTemplate({ api });
    if (stage === "compare-template") await compareTemplate({ api, id: target });
    if (stage === "delete-template") await deleteTemplate({ api, id: target });
    if (stage === "template") {
      const id = v["template-id"];
      // Refused in a dry run too: this check needs no earlier stage.
      const torch = expectedFromDockerfile(readFileSync(join(CTX, "Dockerfile"), "utf8")).torch;
      let allowedCudaVersions = parseCudaVersions(v["cuda-versions"], minCudaOf(torch));
      try {
        allowedCudaVersions = await requireTemplateGate({ api, id, tag: target, name: v.name, cudaVersions: v["cuda-versions"] });
      } catch (err) {
        if (!v["dry-run"]) throw err;
        console.log(`dry run: a real run would stop here: ${err.message}`);
      }
      const patch = templateFor(target, { name: v.name, allowedCudaVersions, now: await api.get(`/v2/templates/${id}`) });
      if (id === TEMPLATE_ID && !v["dry-run"] && !v.yes) {
        await updateTemplate({ api, id, patch, dryRun: true });
        if (!(await confirm("This changes the LIVE template."))) throw new Error("not confirmed; answer yes on a terminal, or pass --yes");
      }
      await updateTemplate({ api, id, patch, dryRun: v["dry-run"] });
    }
    return 0;
  } catch (err) {
    console.error(`${stage} failed: ${err.message}`);
    return 1;
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  process.exitCode = await main(process.argv.slice(2));
}
