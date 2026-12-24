// The last check before a version tag is pushed, because a pushed tag can't be
// taken back. It starts two fresh containers the way RunPod would and asks them:
//   - does the pod stop itself after 10 idle minutes without any setting?
//   - do Jupyter, VS Code and File Browser refuse a visitor without a password?
//   - does every container have passwords of its own, and keep them out of its logs?
// Images before 1.16 have none of this, so they skip it.
//
// Passwords go in and out through pipes only. No message, argument or file holds one.

import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { IDLE, hasOwnPasswords } from "./runpod-release.mjs";

const PASSWORD_FILE = "/var/lib/comfyui-mcp/passwords.env";
const BOOT_MS = 8 * 60_000;
const ANSWER_MS = 90_000;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function docker(args, input = "") {
  const r = spawnSync("docker", args, { input, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: 120_000 });
  if (r.error) throw new Error(`docker ${args[0]}: ${r.error.message}`);
  return { code: r.status, out: r.stdout, err: r.stderr };
}

/** One request, as curl's config on stdin, so a password is never an argument. */
const quoted = (s) => `"${s.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
const curl = (port, path, lines = []) => [
  "silent", "max-time = 10", 'output = "/dev/null"', 'write-out = "%{http_code} %{redirect_url}"', `url = "http://127.0.0.1:${port}${path}"`, ...lines,
].join("\n");
const json = (body) => ['header = "content-type: application/json"', `data = ${quoted(JSON.stringify(body))}`];

const refused = (a) => /^40[13]\b/.test(a);
/** Each service: how to knock, and how to read the answer. */
export const SERVICES = {
  Jupyter: {
    key: "JUPYTER_PW",
    visitor: () => curl(8888, "/api/contents"),
    locked: refused,
    login: (pw) => curl(8888, "/api/contents", [`header = ${quoted(`Authorization: token ${pw}`)}`]),
    accepted: (a) => a.startsWith("200"),
  },
  "VS Code": {
    key: "CODE_SERVER_PW",
    visitor: () => curl(8081, "/"),
    locked: (a) => refused(a) || /^30\d .*\/login\b/.test(a),
    login: (pw) => curl(8081, "/login", [`data-urlencode = ${quoted(`password=${pw}`)}`]),
    accepted: (a) => /^30\d\b/.test(a) && !/\/login\b/.test(a),
  },
  "File Browser": {
    key: "FILEBROWSER_PW",
    visitor: () => curl(8083, "/api/login", json({ username: "", password: "" })),
    locked: refused,
    login: (pw) => curl(8083, "/api/login", json({ username: "admin", password: pw })),
    accepted: (a) => a.startsWith("200"),
  },
};

/** Throws with every problem it found. Always removes its own containers. */
export async function imageGate({ tag, image, run = docker, log = console.log, pause = sleep, now = Date.now }) {
  if (!hasOwnPasswords(tag)) return log(`image gate: not needed for ${tag}`);
  const problems = [];
  const id = randomBytes(4).toString("hex");
  const names = [`cmcp-gate-${id}-a`, `cmcp-gate-${id}-b`];
  const ok = (good, what) => { log(`image gate: ${good ? "PASS" : "FAIL"}  ${what}`); if (!good) problems.push(what); };
  const ask = (name, config) => run(["exec", "-i", name, "curl", "--config", "-"], config).out.trim();
  /** Ask until `done` accepts the answer, or time is up; returns the last answer. */
  const until = async (ms, get, done) => {
    const end = now() + ms;
    for (;;) {
      const answer = get();
      if (done(answer) || now() >= end) return answer;
      await pause(3_000);
    }
  };
  const answered = (a) => /^[1-4]\d\d\b/.test(a); // 000 and 5xx: not up yet

  try {
    for (const name of names) {
      // No RUNPOD_API_KEY, so it can't stop anything; no password or limit given.
      const r = run(["run", "-d", "--pull", "never", "--name", name, "-e", "RUNPOD_POD_ID=cmcpgate", "-e", "MIN_DRIVER=0", "-e", "COMFY_EXTRA_ARGS=--cpu", image]);
      if (r.code !== 0) throw new Error(`image gate: ${image} does not start: ${r.err.trim().split("\n")[0]}`);
    }
    const passwords = [];
    for (const [i, name] of names.entries()) {
      const label = `container ${"AB"[i]}`;
      const output = () => { const r = run(["logs", name]); return r.out + r.err; };
      const booted = await until(BOOT_MS, output, (text) => text.includes("ComfyUI started (pid="));
      ok(booted.includes("ComfyUI started (pid="), `${label}: starts up to the ComfyUI launch`);

      const status = await until(ANSWER_MS, () => {
        try { return JSON.parse(run(["exec", name, "curl", "-s", "-m", "10", "http://127.0.0.1:3000/comfyui-mcp/idle-stop"]).out); } catch { return null; }
      }, (s) => typeof s?.idle_stop_minutes === "number");
      ok(status?.idle_stop_minutes === Number(IDLE.minutes), `${label}: idle stop defaults to ${IDLE.minutes} minutes (it says ${status?.idle_stop_minutes ?? "nothing"})`);

      for (const [service, s] of Object.entries(SERVICES)) {
        const a = await until(ANSWER_MS, () => ask(name, s.visitor()), answered);
        ok(s.locked(a), `${label}: ${service} refuses a visitor without a password (HTTP ${a.slice(0, 3) || "none"})`);
      }
      const file = run(["exec", name, "cat", PASSWORD_FILE]);
      const found = Object.fromEntries((file.code === 0 ? file.out : "").split("\n").map((l) => /^(\w+)=(.*?)\r?$/.exec(l)).filter(Boolean).map((m) => [m[1], m[2]]));
      passwords.push(found);
      for (const [service, s] of Object.entries(SERVICES)) {
        const pw = found[s.key] ?? "";
        if (pw.length < 12) { ok(false, `${label}: ${service} has a password of its own in ${PASSWORD_FILE}`); continue; }
        ok(s.accepted(ask(name, s.login(pw))), `${label}: ${service} accepts its own password`);
      }
    }
    for (const [service, s] of Object.entries(SERVICES)) {
      const [a, b] = passwords.map((p) => p[s.key]);
      if (!a || !b) { ok(false, `${service}: two containers have different passwords (there are none to compare)`); continue; }
      ok(a !== b, `${service}: two containers have different passwords`);
      const crossed = ask(names[1], s.login(a));
      ok(answered(crossed) && !s.accepted(crossed), `${service}: container B refuses container A's password`);
    }
    // Last, so that everything above had its chance to be logged.
    for (const [i, name] of names.entries()) {
      const own = [...new Set(Object.values(passwords[i]).filter((p) => p.length >= 12))];
      const r = run(["logs", name]);
      const inOutput = own.some((p) => (r.out + r.err).includes(p));
      const files = own.length ? run(["exec", "-i", name, "bash", "-c", "grep -rqsF -f - /var/log /jupyter.log; echo $?"], own.join("\n")).out.trim() : "";
      ok(own.length > 0 && !inOutput && files !== "0" && files !== "", `container ${"AB"[i]}: no password in its output or log files${own.length ? "" : " (there are none to look for)"}`);
    }
  } finally {
    for (const name of names) run(["rm", "-f", "-v", name]);
    const left = run(["ps", "-aq", "--filter", `name=cmcp-gate-${id}`]).out.trim();
    if (left) log(`image gate: could not remove its containers ${names.join(", ")}`);
  }
  if (problems.length) throw new Error(`image gate: ${problems.length} check(s) failed, so ${image} must not be pushed as ${tag}`);
  log(`image gate: ${image} may be pushed as ${tag}`);
}
