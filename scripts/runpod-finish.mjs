#!/usr/bin/env node
// Finish a RunPod image release with one command, from the Mac.
//
//   node scripts/runpod-finish.mjs <X.Y> --name "<template name>" --cuda-versions 13.0,13.1,... --check
//   node scripts/runpod-finish.mjs <X.Y> --name "<template name>" --cuda-versions 13.0,13.1,...
//
//   push       build PC   Docker Hub :<X.Y>
//   floor      here       the published comfyui-mcp must keep one-tap deploys off old hosts
//   pod-test   here       paid pods on this Mac's RunPod account, one at a time, always
//                         deleted: the image itself; from 1.16 on, also its idle stop;
//                         with --small-disk-test, also the disk that the published
//                         comfyui-mcp still asks for. All runs together: at most $2.50
//   latest     build PC   Docker Hub :latest
//   template   build PC   the live template, with the owner's key, which never leaves that PC
//
// It asks for a "yes" before :latest and again before the template; --yes skips both.
//
// A tag that is already on Docker Hub is never pushed again: its digest must match
// the build PC's image. The same command works for 1.15 and for 1.16.
//
// It adds no way around a gate: each stage is the same script a person would
// run. It stops at the first failure. Run the same command again to resume:
// what is already done is recognised from Docker Hub, RunPod and the receipt,
// so a second run never pays for a second passing pod test.
//
// Docker's login is kept in the Windows credential store, which an ssh session
// can't open. So push and latest run in the desktop session of the build PC,
// through a temporary task (runpod-4090/console.ps1). Someone who may push must
// have signed in to Docker Desktop there, and must still be signed in to Windows.
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual, parseArgs } from "node:util";
import {
  CTX, IDLE, REPO, ROOT, TEMPLATE_DISK_GB, TEMPLATE_ID, TEMPLATE_VOLUME_GB, TOTAL_USD, assertTag, confirm, cudaAtLeast, diskProblem, hasIdleStop, minCudaOf, parseCudaVersions,
  podRuns, portsFor, readReceipt, receiptName, registryDigest, requirePodTest, spentUsd, stateDir, testsFor,
} from "./lib/runpod-release.mjs";
import { expectedFromDockerfile } from "./runpod-pod-test.mjs";

const PC = { host: "4090", dir: "C:\\Users\\Artokun\\code\\comfyui-mcp-runpod-release" };
const LOGIN = "sign in to Docker Desktop on the 4090 with an account that can push";
/** Everything the build PC runs, as [path here, path there]. */
const FILES = [
  ["scripts/runpod-4090/rel.cmd", "rel.cmd"],
  ...["scripts/runpod-release.mjs", "scripts/runpod-pod-test.mjs", "scripts/lib/runpod-release.mjs", "scripts/lib/runpod-image-gate.mjs", "scripts/lib/runpod-idle-proof.mjs"].map((f) => [f, f]),
  ...readdirSync(CTX, { withFileTypes: true }).filter((f) => f.isFile() && !/^\.|\.md$/.test(f.name))
    .map((f) => [`docker/runpod/${f.name}`, `docker/runpod/${f.name}`]),
];

const quote = (s) => `'${s.replaceAll("'", "''")}'`; // PowerShell

/** Run a program, showing its output and returning it. Ctrl-C reaches the child
 *  too; wait for it, because the pod test still has a pod to delete. */
function stream(cmd, args, { keepAwake = false, quiet = false, after } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"], cwd: ROOT });
    if (keepAwake && process.platform === "darwin" && child.pid) {
      spawn("caffeinate", ["-i", "-w", String(child.pid)], { stdio: "ignore" }).on("error", () => {}).unref();
    }
    let text = "";
    const show = (to, d) => { text += d; if (!quiet) to.write(d); };
    child.stdout.setEncoding("utf8").on("data", (d) => show(process.stdout, d));
    // Hold back what the PC's login shell complains about before our script starts.
    let held = after ? "" : null;
    child.stderr.setEncoding("utf8").on("data", (d) => {
      if (held === null) return show(process.stderr, d);
      held += d;
      const at = held.indexOf(after);
      if (at < 0) return;
      const rest = held.slice(at + after.length).trimStart();
      held = null;
      if (rest) show(process.stderr, rest);
    });
    const forward = (sig) => child.kill(sig);
    const signals = ["SIGINT", "SIGTERM", "SIGHUP"];
    for (const s of signals) process.on(s, forward);
    const done = (fn, v) => { for (const s of signals) process.off(s, forward); fn(v); };
    child.on("error", (err) => done(reject, err));
    child.on("close", (code) => { if (held) show(process.stderr, held); done(resolve, { code: code ?? 1, text }); });
  });
}

const STARTED = "comfyui-mcp-release-started";
const sshArgs = (script) => [
  "-o", "BatchMode=yes", "-o", "ConnectTimeout=15", "-o", "ServerAliveInterval=30", "-o", "LogLevel=ERROR", PC.host,
  // -EncodedCommand: no quoting layer can split the CUDA list or the name.
  `powershell -NoProfile -NonInteractive -OutputFormat Text -EncodedCommand ${Buffer.from(`$ProgressPreference='SilentlyContinue'\n[Console]::Error.WriteLine('${STARTED}')\nSet-Location ${quote(PC.dir)}\n${script}`, "utf16le").toString("base64")}`,
];

export const realDeps = {
  log: console.log,
  confirm,
  digestOf: registryDigest,
  /** rel.cmd on the build PC, live output. */
  pc: (args) => stream("ssh", sshArgs(`& .\\rel.cmd ${args.map(quote).join(" ")}\nexit $LASTEXITCODE`), { after: STARTED }),
  /** The same, in the desktop session, for stages that need Docker's login. */
  pcDesktop: (args, opts) => {
    if (args.some((a) => !/^[\w.:/-]+$/.test(a))) throw new Error("unexpected characters in a desktop stage");
    const script = readFileSync(join(ROOT, "scripts/runpod-4090/console.ps1"), "utf8").replace(/^#.*\n/gm, "");
    return stream("ssh", sshArgs(`$Stage = ${quote(args.join(" "))}\n${script}`), { ...opts, after: STARTED });
  },
  pcQuiet: (script) => execFileSync("ssh", sshArgs(script), { encoding: "utf8", timeout: 120_000, stdio: ["ignore", "pipe", "pipe"] }),
  copyToPc: (from, to) => execFileSync("scp", ["-q", "-o", "BatchMode=yes", "-o", "LogLevel=ERROR", from, `${PC.host}:${`${PC.dir}\\${to}`.replaceAll("\\", "/")}`]),
  /** The Mac must stay awake while a paid pod runs. */
  podTest: (args) => stream(process.execPath, [join(ROOT, "scripts/runpod-pod-test.mjs"), ...args], { keepAwake: true }),
  /** The lowest host CUDA version and the container disk of a one-tap deploy from npm's latest. */
  publishedFloor: async () => {
    const get = async (url) => {
      const res = await fetch(url, { signal: AbortSignal.timeout(30_000) });
      if (!res.ok) throw new Error(`${url} answered HTTP ${res.status}`);
      return res;
    };
    const { version } = await (await get("https://registry.npmjs.org/comfyui-mcp/latest")).json();
    const code = await (await get(`https://cdn.jsdelivr.net/npm/comfyui-mcp@${version}/dist/services/runpod-client.js`)).text();
    const [major, minor] = ["MAJOR", "MINOR"].map((p) => new RegExp(`STOCK_MIN_CUDA_${p} = (\\d+)`).exec(code)?.[1]);
    const disk = Number(/STOCK_CONTAINER_DISK_GB = (\d+)/.exec(code)?.[1]);
    if (!major || !minor || !disk) throw new Error(`cannot find the CUDA floor and container disk in comfyui-mcp ${version}`);
    return { version, floor: `${major}.${minor}`, disk };
  },
};

function probePc(deps, image) {
  const out = deps.pcQuiet(`& .\\rel.cmd probe --image ${quote(image)}\nexit $LASTEXITCODE`);
  const line = out.split(/\r?\n/).find((l) => l.startsWith("PROBE "));
  if (!line) throw new Error("the build PC gave no answer to the probe");
  return JSON.parse(line.slice(6));
}

async function pushAccess(deps) {
  const { text } = await deps.pcDesktop(["push-access"], { quiet: true });
  const line = text.split(/\r?\n/).find((l) => l.startsWith("PUSH "));
  return line ? JSON.parse(line.slice(5)) : { ok: false, detail: `cannot check the login: ${text.trim().split("\n").at(-1) || "no answer"}` };
}

const sha = (file) => createHash("sha256").update(readFileSync(join(ROOT, file))).digest("hex");

/** Files whose copy on the build PC is missing or different. */
function staleFiles(deps) {
  const there = deps.pcQuiet("Get-ChildItem -Recurse -File -Path rel.cmd,scripts,docker -ErrorAction SilentlyContinue | ForEach-Object { (Get-FileHash -Algorithm SHA256 $_.FullName).Hash.ToLower() + ' ' + $_.FullName.Substring($PWD.Path.Length + 1).Replace('\\','/') }\nexit 0");
  const have = new Set(there.split(/\r?\n/).map((l) => l.trim()));
  return FILES.filter(([here, to]) => !have.has(`${sha(here)} ${to}`));
}

const unfinishedPods = () => podRuns().filter(({ run }) => run.state !== "deleted");

/** Before the push the only copy is :build-<tag>; afterwards the tag names the image. */
const localImage = (o, served) => o.image ?? `${REPO}:${served ? o.tag : `build-${o.tag}`}`;

/** The candidate may still be the previous release. Pushing it as a new tag can't be undone. */
async function requireNewBuild(o, id, deps) {
  if (!o.digest) throw new Error(`the build PC has ${id}. Pass --digest with the digest its builder calls final; an unfinished image must not take the tag`);
  if (o.digest !== id) throw new Error(`the build PC has ${id}, not the final ${o.digest}`);
  const [major, minor] = o.tag.split(".").map(Number);
  for (const old of ["latest", `${major}.${minor - 1}`]) {
    if ((await deps.digestOf(old)) === id) throw new Error(`the image on the build PC is the one already published as ${old}, not a new ${o.tag}`);
  }
}

/** Why a one-tap deploy from npm's latest might not start this image, or null. */
const oldClientDisk = (published, bytes) => (diskProblem(published.disk, bytes) ? published.disk : null);

/** Why the saved pod test doesn't count for this release, or null when it does. */
async function podTestMissing(o, deps, kind = "full", wantDisk = TEMPLATE_DISK_GB) {
  try {
    await requirePodTest(o.tag, { kind, digestOf: deps.digestOf });
  } catch (err) {
    return err.message;
  }
  const { cudaVersions, disk } = readReceipt(o.tag, kind);
  if (!isDeepStrictEqual(cudaVersions, o.cuda)) return "blocked: the saved pod test used another CUDA list";
  return disk === wantDisk ? null : "blocked: the saved pod test used another container disk size";
}

const first = (err) => String(err.stderr || err.message).trim().split("\n")[0];

/** Read-only. Returns true when nothing is missing for a full run. */
export async function check(o, deps) {
  let ready = true;
  const row = (state, name, detail) => { if (state === "MISSING") ready = false; deps.log(`${state.padEnd(8)}${name}: ${detail}`); };
  const test = async (name, fn) => {
    try { const [state, detail] = await fn(); row(state, name, detail); } catch (err) { row("MISSING", name, first(err)); }
  };
  const served = await deps.digestOf(o.tag).catch((err) => ({ error: err.message }));
  const image = localImage(o, served && !served.error);
  let pc, published;
  await test("build PC", () => {
    const stale = staleFiles(deps);
    if (stale.length === FILES.length) throw new Error("the release folder is empty");
    pc = probePc(deps, image);
    return ["ready", stale.length ? `reachable; the run will first update ${stale.length} file(s) there` : "reachable, scripts up to date"];
  });
  await test(`image ${o.tag}`, async () => {
    if (served?.error) throw new Error(served.error);
    if (!pc) throw new Error("unknown, the build PC did not answer");
    if (pc.image.error) throw new Error(`${image} is not on the build PC: ${pc.image.error}`);
    if (!served) await requireNewBuild(o, pc.image.id, deps);
    if (!served) return ["ready", `built (${pc.image.id.slice(0, 19)}), not on Docker Hub yet`];
    if (served !== pc.image.id) throw new Error(`Docker Hub serves ${served}, but the build PC has ${pc.image.id}`);
    return ["done", "on Docker Hub, same digest as the local build"];
  });
  await test("Docker Hub login", async () => {
    if (!pc) throw new Error("unknown, the build PC did not answer");
    const push = await pushAccess(deps);
    if (push.ok) return ["ready", push.detail];
    throw new Error(`${push.detail}. To fix: ${LOGIN}`);
  });
  await test("comfyui-mcp on npm", async () => {
    const p = published = await deps.publishedFloor();
    if (!cudaAtLeast(p.floor, o.minimum)) throw new Error(`${p.version} still deploys to CUDA ${p.floor} hosts; publish the fix first`);
    return ["ready", `${p.version} asks for CUDA ${p.floor} or newer`];
  });
  await test("pod tests", () => {
    if (unfinishedPods().length) throw new Error("an earlier run may have left a pod; run: node scripts/runpod-pod-test.mjs cleanup");
    execFileSync("python3", ["--version"], { stdio: "ignore" });
    return ["ready", `$${spentUsd().toFixed(2)} of $${TOTAL_USD} used so far`];
  });
  let kinds = ["full"];
  await test("idle stop", () => {
    if (!hasIdleStop(o.tag)) return ["ready", `image ${o.tag} has none; a forgotten website pod bills until it is stopped`];
    kinds = testsFor(o.tag);
    return ["ready", `the template stage sets ${IDLE.env}=${IDLE.minutes}`];
  });
  for (const kind of kinds) {
    if (!(await podTestMissing(o, deps, kind))) {
      row("done", `${kind} pod test`, `passed, cost about $${readReceipt(o.tag, kind).cost.toFixed(2)}`);
      continue;
    }
    row("ready", `${kind} pod test`, "to run; the plan follows");
    const plan = await deps.podTest([o.tag, "--cuda-versions", o.cuda.join(","), "--test", kind, "--plan"]);
    if (plan.code !== 0) row("MISSING", `${kind} pod test plan`, "see the message above");
  }
  await test("disk of one-tap deploys", async () => {
    if (!published || !pc || pc.image.error) throw new Error("unknown, see above");
    const disk = oldClientDisk(published, pc.image.unpacked);
    if (!disk) return ["done", `comfyui-mcp ${published.version} asks for ${published.disk} GB`];
    if (!(await podTestMissing(o, deps, "small-disk", disk))) return ["done", `a pod with ${disk} GB started and installed a node pack`];
    if (o.smallDiskTest) return ["ready", `comfyui-mcp ${published.version} asks for only ${disk} GB; the small-disk test will try that`];
    throw new Error(`comfyui-mcp ${published.version} asks for only ${disk} GB; add --small-disk-test, or publish a version that asks for ${TEMPLATE_DISK_GB}`);
  });
  await test("live template", () => {
    if (!pc) throw new Error("unknown, the build PC did not answer");
    if (pc.account.error) throw new Error(pc.account.error);
    if (!pc.account.owns) throw new Error(`the key on the build PC does not own ${TEMPLATE_ID}`);
    const t = pc.account.template;
    const done = t.image === `${REPO}:${o.tag}` && t.name === o.name && isDeepStrictEqual(t.allowedCudaVersions, o.cuda)
      && (!hasIdleStop(o.tag) || t.idle === IDLE.minutes) && t.volume === TEMPLATE_VOLUME_GB && !t.sharedPassword
      && isDeepStrictEqual(t.ports, portsFor(o.tag, t.ports));
    return done ? ["done", `already on ${o.tag}`] : ["ready", `the key owns it; now on ${t.image}`];
  });
  await test("container disk", () => {
    if (!pc?.account?.template || pc.image.error) throw new Error("unknown, see above");
    const planned = diskProblem(TEMPLATE_DISK_GB, pc.image.unpacked);
    if (planned) throw new Error(`the template stage would set too little: ${planned}`);
    const { disk, image } = pc.account.template;
    const now = diskProblem(disk, pc.image.unpacked);
    if (!now) return [disk === TEMPLATE_DISK_GB ? "done" : "ready", `the live template has ${disk} GB, enough for ${o.tag}`];
    // Customers get this combination today, so it is a fault and not a to-do.
    if (image === `${REPO}:${o.tag}`) throw new Error(`live now with ${now}. To fix: run the template stage`);
    return ["ready", `for ${o.tag}, ${now}. The template stage sets ${TEMPLATE_DISK_GB} GB together with the image`];
  });
  await test("volume and access", () => {
    if (!pc?.account?.template) throw new Error("unknown, see above");
    const t = pc.account.template;
    if (!t.ports) return ["ready", "unknown until the run has updated the scripts on the build PC"];
    const planned = portsFor(o.tag, t.ports);
    const todo = [
      t.volume !== TEMPLATE_VOLUME_GB && `volume ${t.volume} -> ${TEMPLATE_VOLUME_GB} GB`,
      t.sharedPassword && "remove the shared Jupyter password",
      !isDeepStrictEqual(t.ports, planned) && `ports ${t.ports.join(",")} -> ${planned.join(",")}`,
    ].filter(Boolean);
    return todo.length ? ["ready", `the template stage will change: ${todo.join("; ")}`] : ["done", `${TEMPLATE_VOLUME_GB} GB volume, no shared password`];
  });
  if (pc?.account?.throwaways?.length) deps.log(`note    throwaway templates still there: ${pc.account.throwaways.join(", ")}`);
  deps.log(ready ? "READY: run the same command without --check" : "NOT READY: fix the MISSING lines");
  return ready;
}

export async function finish(o, deps) {
  const { log } = deps;
  let stage = "setup";
  let undoLatest, image;
  const start = (name) => { stage = name; log(`\n=== ${name}`); };
  const pc = async (via, ...args) => {
    const r = await deps[via](args);
    if (r.code !== 0) throw new Error("the message above says why");
    return r;
  };
  const summary = (failed) => {
    log("\n=== summary");
    for (const kind of ["full", "idle", "small-disk"]) {
      let receipt;
      try { receipt = readReceipt(o.tag, kind); } catch { continue; /* not run, or no pass yet */ }
      log(`${kind} pod test: passed on ${receipt.gpu}, cost about $${receipt.cost.toFixed(2)}`);
    }
    log(`all pod tests on this machine, failed ones included: about $${spentUsd().toFixed(2)} of $${TOTAL_USD}`);
    if (undoLatest) log(`:latest rollback (on the build PC, needs a Docker login): ${undoLatest}`);
    // The file from before the switch, even when a retry saved a newer one.
    let files;
    try { files = probePc(deps, image).rollbacks; } catch (err) { files = { error: first(err) }; }
    const file = Array.isArray(files) ? files.filter((r) => r.image !== `${REPO}:${o.tag}`).at(-1)?.file : undefined;
    if (file) log(`template rollback: ssh ${PC.host} '${PC.dir}\\rel.cmd rollback ${file}'`);
    else if (files.error || !failed) log(`template rollback: no file found${files.error ? ` (${files.error})` : ""}; look in ${PC.dir}\\state`);
    else log("template rollback: not needed, the live template was not written");
  };
  try {
    start("setup");
    const kinds = testsFor(o.tag);
    let served = await deps.digestOf(o.tag);
    image = localImage(o, served);
    const stale = staleFiles(deps);
    for (const [here, to] of stale) deps.copyToPc(join(ROOT, here), to);
    log(stale.length ? `updated ${stale.length} file(s) on the build PC` : "the build PC is up to date");
    const now = probePc(deps, image);
    if (!now.account.owns) throw new Error(now.account.error ?? `the key on the build PC does not own ${TEMPLATE_ID}`);
    if (now.image.error) throw new Error(`${image} is not on the build PC: ${now.image.error}`);
    const small = diskProblem(TEMPLATE_DISK_GB, now.image.unpacked);
    if (small) throw new Error(`${small}. Raise TEMPLATE_DISK_GB in scripts/lib/runpod-release.mjs`);

    start("push");
    if (!served) await requireNewBuild(o, now.image.id, deps);
    const needsLogin = !served || (await deps.digestOf("latest")) !== served;
    if (needsLogin) {
      const push = await pushAccess(deps);
      if (!push.ok) throw new Error(`${push.detail}. To fix: ${LOGIN}`);
    }
    if (!served) {
      await pc("pcDesktop", "push", o.tag, "--image", image);
      served = await deps.digestOf(o.tag);
    } else log(`${o.tag} is already on Docker Hub`);
    // Also catches a tag that someone else pushed.
    if (served !== now.image.id) throw new Error(`Docker Hub serves ${served}, but the build PC has ${now.image.id}`);

    start("floor");
    const p = await deps.publishedFloor();
    if (!cudaAtLeast(p.floor, o.minimum)) throw new Error(`comfyui-mcp ${p.version} on npm still deploys to CUDA ${p.floor} hosts, where this image does not start. Publish the fix first`);
    log(`comfyui-mcp ${p.version} asks for CUDA ${p.floor} or newer and a ${p.disk} GB container disk`);
    const oldDisk = oldClientDisk(p, now.image.unpacked);
    const tests = kinds.map((kind) => [kind, TEMPLATE_DISK_GB]);
    if (oldDisk) {
      // Before any paid pod: without this test the switch can't happen anyway.
      if (!o.smallDiskTest && (await podTestMissing(o, deps, "small-disk", oldDisk))) {
        throw new Error(`that disk may be too small for this image. Add --small-disk-test to try it on a pod, or first publish a version that asks for ${TEMPLATE_DISK_GB} GB`);
      }
      tests.push(["small-disk", oldDisk]);
    }

    for (const [kind, disk] of tests) {
      start(kind === "full" ? "pod-test" : `pod-test ${kind}`);
      if (unfinishedPods().length) throw new Error("an earlier run may have left a pod. Run: node scripts/runpod-pod-test.mjs cleanup");
      if (await podTestMissing(o, deps, kind, disk)) {
        const r = await deps.podTest([o.tag, "--cuda-versions", o.cuda.join(","), "--test", kind, ...(kind === "small-disk" ? ["--disk-gb", String(disk)] : [])]);
        if (r.code === 3) throw new Error("THE POD MAY STILL EXIST. Run: node scripts/runpod-pod-test.mjs cleanup");
        if (r.code !== 0 && kind === "small-disk") {
          throw new Error(`a ${disk} GB pod was not proven to work (see above), so the switch waits for a comfyui-mcp that asks for ${TEMPLATE_DISK_GB} GB. The other tests keep their pass`);
        }
        if (r.code !== 0) throw new Error("the message above says why");
        const missing = await podTestMissing(o, deps, kind, disk);
        if (missing) throw new Error(missing);
      } else log("already passed for this digest, CUDA list and disk");
      deps.copyToPc(join(stateDir(), receiptName(o.tag, kind)), `state\\${receiptName(o.tag, kind)}`);
    }

    start("latest");
    // Asked on its own: from here on, everyone who pulls :latest gets this image.
    const latest = await deps.digestOf("latest");
    if (!o.yes && latest !== served) {
      log(`${REPO}:latest: ${latest ?? "(none)"} -> ${served} (${o.tag})`);
      if (!(await deps.confirm(`Every test passed. This moves :latest to ${o.tag} for everyone.`))) throw new Error("moving :latest was not confirmed");
    }
    undoLatest = /to undo: (docker .+)/.exec((await pc("pcDesktop", "latest", o.tag)).text)?.[1].trim();

    start("template");
    if (!o.yes) {
      const { template: t } = probePc(deps, image).account;
      log(`image: ${t.image} -> ${REPO}:${o.tag}\nname: ${t.name} -> ${o.name}\nCUDA: ${t.allowedCudaVersions.join(",")} -> ${o.cuda.join(",")}\ncontainer disk: ${t.disk} GB -> ${TEMPLATE_DISK_GB} GB\nvolume: ${t.volume} GB -> ${TEMPLATE_VOLUME_GB} GB\nports: ${t.ports.join(",")} -> ${portsFor(o.tag, t.ports).join(",")}\nshared Jupyter password: ${t.sharedPassword ? "in the template -> removed" : "already gone"}${hasIdleStop(o.tag) ? `\nidle stop: ${IDLE.env}=${t.idle ?? "(not set)"} -> ${IDLE.minutes}` : ""}`);
      if (!(await deps.confirm(`This changes the LIVE template ${TEMPLATE_ID}.`))) throw new Error("the live template switch was not confirmed");
    }
    await pc("pc", "template", "--yes", o.tag, "--template-id", TEMPLATE_ID, "--name", o.name, "--cuda-versions", o.cuda.join(","));
  } catch (err) {
    log(`\nSTOPPED at ${stage}: ${first(err)}. No later stage ran. After fixing it, run the same command again.`);
    if (stage === "template" || stage === "latest") summary(true);
    return false;
  }
  summary(false);
  log(`DONE: ${o.tag} is live`);
  return true;
}

const USAGE = `usage: node scripts/runpod-finish.mjs <X.Y> --name "<template name>" --cuda-versions 13.0,13.1,... [--image <ref on the build PC>] [--digest sha256:... (to push a new image)] [--small-disk-test] [--check | --yes]`;

async function main(argv) {
  let o, checkOnly;
  try {
    const text = { type: "string" };
    const { values: v, positionals } = parseArgs({
      args: argv, allowPositionals: true, options: { name: text, "cuda-versions": text, image: text, check: { type: "boolean" }, yes: { type: "boolean" }, "small-disk-test": { type: "boolean" }, digest: text },
    });
    if (positionals.length !== 1) throw new Error("give exactly one version tag (and quote the template name)");
    assertTag(positionals[0]);
    if (!v.name?.trim()) throw new Error("--name is required");
    const minimum = minCudaOf(expectedFromDockerfile(readFileSync(join(CTX, "Dockerfile"), "utf8")).torch);
    o = { tag: positionals[0], name: v.name, minimum, cuda: parseCudaVersions(v["cuda-versions"], minimum), image: v.image, smallDiskTest: v["small-disk-test"], digest: v.digest };
    if (o.digest && !/^sha256:[0-9a-f]{64}$/.test(o.digest)) throw new Error("--digest must be a full sha256:... digest");
    checkOnly = v.check;
    o.yes = v.yes;
    // Say so now, not after a paid pod test.
    if (!checkOnly && !o.yes && !process.stdin.isTTY) throw new Error("no terminal to confirm the live changes on; pass --yes");
  } catch (err) {
    console.error(`${err.message}\n${USAGE}`);
    return 2;
  }
  return (await (checkOnly ? check : finish)(o, realDeps)) ? 0 : 1;
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  process.exitCode = await main(process.argv.slice(2));
}
