// What only a real pod can show about the image's idle stop: an open page, a
// terminal and a long download each keep it running through RunPod's proxy, 0
// means never, an idle cloud GPU reads as idle, and /workspace and the pod's own
// passwords survive the stop.
//
// Commands run through RunPod's exec API, so the pod needs no SSH key and keeps
// the passwords it made itself. Those stay in memory: never in a log or an error.
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { join } from "node:path";
import { CTX } from "./runpod-release.mjs";

const GPU_IDLE_BELOW = 5; // GPU_BUSY_PERCENT in idle_watch.py
const MARKER = "/workspace/cmcp-pod-test";
const DOWNLOAD = "https://huggingface.co/stabilityai/stable-diffusion-xl-base-1.0/resolve/main/sd_xl_base_1.0.safetensors";

/** Someone at a real terminal: a shell on its own pty that gets a key every 20 s. */
const typist = (seconds) => `
import os, pty, sys, time
pid, fd = pty.fork()
if pid == 0:
    os.execvp("bash", ["bash", "--norc"])
os.set_blocking(fd, False)
end = time.time() + ${seconds}
while time.time() < end:
    os.write(fd, b"#")
    time.sleep(20)
    try: os.read(fd, 65536)
    except BlockingIOError: pass
os.write(fd, b"\\x03exit\\n")
`;

/** Playwright isn't a dependency of this repo. PLAYWRIGHT_FROM names a folder that has
 *  it, PLAYWRIGHT_BROWSER a browser to use when that one's own isn't installed. */
export function realBrowser(from = process.env.PLAYWRIGHT_FROM, executablePath = process.env.PLAYWRIGHT_BROWSER || undefined) {
  if (!from) throw new Error("the idle test needs a browser: set PLAYWRIGHT_FROM to a folder whose node_modules has playwright");
  const { chromium } = createRequire(join(from, "package.json"))("playwright");
  return {
    /** Fails here, before a pod costs money. */
    ready: async () => (await chromium.launch({ executablePath })).close(),
    /** The image's own page test (test_idle_page.cjs), against the pod's public address. */
    page: (url, what, signal) => new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [join(CTX, "test_idle_page.cjs"), url, what, ...(executablePath ? [executablePath] : [])], {
        stdio: ["ignore", "pipe", "pipe"], signal, env: { ...process.env, NODE_PATH: join(from, "node_modules") },
      });
      let out = "";
      for (const s of [child.stdout, child.stderr]) s.on("data", (d) => { out += d; });
      child.on("error", reject);
      child.on("close", (code) => resolve({ ok: code === 0, out: out.trim().slice(-500) }));
    }),
    /** Log in to VS Code and stay for `holdMs`. Its connection must open and not drop. */
    vscode: async (url, password, holdMs) => {
      const browser = await chromium.launch({ executablePath });
      try {
        const page = await browser.newPage();
        let opened = 0;
        let dropped = 0;
        page.on("websocket", (ws) => { opened++; ws.on("close", () => { dropped++; }); });
        await page.goto(url, { timeout: 60_000 });
        await page.locator("input[type=password]").fill(password);
        await page.locator("input[type=submit], button[type=submit]").first().click();
        await page.locator(".monaco-workbench").waitFor({ timeout: 90_000 });
        await page.waitForTimeout(5_000);
        const before = dropped;
        await page.waitForTimeout(holdMs);
        return { opened, dropped: dropped - before };
      } finally {
        await browser.close();
      }
    },
  };
}

/** `t` is what the pod test lends: its pod, clock and log. */
export function idleProof(t, browser) {
  const { api, pod, mark, wait, now, probeJson, podStatus, limitMs, url, signal } = t;
  let secrets = [];
  const hide = (text) => secrets.reduce((s, p) => s.split(p).join("<password>"), String(text));

  const exec = async (command, { timeoutSeconds = 20 } = {}) => {
    for (let i = 0; ; i++) {
      const r = await api.rest("POST", `/v2/pods/${pod.id}/exec`, { body: { command, timeoutSeconds }, timeoutMs: 40_000 });
      // 409: the container is still starting. 429 and 503: later.
      if ([409, 429, 503].includes(r.status) && i < 12) { await wait(10_000); continue; }
      if (r.status !== 200) throw new Error(`running "${command[0]}" in the pod failed: ${api.explain(r)}`);
      return r.body;
    }
  };
  const must = async (command, opts) => {
    const r = await exec(command, opts);
    if (r.exitCode !== 0) throw new Error(`"${command.join(" ").slice(0, 60)}" in the pod ended with ${r.exitCode}: ${hide(r.stderr || r.stdout).slice(0, 300)}`);
    return r.stdout;
  };
  const detached = (...argv) => must(["sh", "-c", 'nohup setsid "$@" >/dev/null 2>&1 </dev/null &', "sh", ...argv]);
  /** Done when the pod's watcher uses the new limit; it reads it a few seconds later. */
  const setLimit = async (minutes) => {
    await must(["idle-stop", "set", String(minutes)]);
    for (const until = now() + 60_000; ; await wait(2_000)) {
      if ((await probeJson("/comfyui-mcp/pod.json")).idle_stop?.minutes === minutes) return;
      if (now() >= until) throw new Error(`the pod did not take over the new limit of ${minutes} minutes`);
    }
  };

  const readPasswords = async () => {
    // `script` gives it a terminal, as the web terminal does.
    // Its output is never quoted, not even when it fails.
    const { stdout, exitCode } = await exec(["script", "-qec", "pod-passwords", "/dev/null"]);
    const found = [...stdout.matchAll(/password: ([^\s]+)/g)].map((m) => m[1]);
    secrets = [...new Set([...secrets, ...found])];
    if (exitCode !== 0) throw new Error(`pod-passwords ended with ${exitCode}`);
    if (found.length !== 3 || new Set(found).size !== 3) throw new Error(`pod-passwords printed ${found.length} passwords, ${new Set(found).size} different`);
    return { jupyter: found[0], vscode: found[1], files: found[2] };
  };

  /** While `what` goes on, for twice the limit, the pod must run and name `reason`. */
  const staysUp = async (what, reason) => {
    const until = now() + 2 * limitMs + 30_000;
    let named = false;
    while (now() < until) {
      await wait(15_000);
      const s = await podStatus();
      if (s && s !== "RUNNING") throw new Error(`the pod went to ${s} during ${what}`);
      const status = JSON.parse(await must(["idle-stop", "status"]));
      if (["warning", "stopping", "stop_failed"].includes(status.state)) throw new Error(`the pod said "${status.state}" during ${what}`);
      if (reason === "off" ? status.state === "off" : (status.busy_with ?? []).some((b) => b.startsWith(`${reason}:`))) named = true;
    }
    if (!named) throw new Error(`inconclusive: the pod stayed up during ${what}, but not because of it`);
    mark(`${what}: the pod stayed up for twice its limit`);
  };

  return {
    hide,
    idleStatus: async () => JSON.parse(await must(["idle-stop", "status"])),

    async start() {
      await must(["sh", "-c", `echo ${pod.id} > ${MARKER}`]);
      const own = await readPasswords();
      mark("pod-passwords prints three different passwords in a terminal");
      const v = await browser.vscode(url(8081), own.vscode, 60_000);
      if (!v.opened || v.dropped) throw new Error(`VS Code opened ${v.opened} connection(s) through the proxy and lost ${v.dropped}`);
      mark("VS Code: login works through the proxy, and its connection held for 60 s");
      this.own = own;
    },

    async inUse({ short = false } = {}) {
      const readings = [];
      await wait(20_000);
      for (let i = 0; i < 10; i++) {
        readings.push(...(await must(["nvidia-smi", "--query-gpu=utilization.gpu", "--format=csv,noheader,nounits"])).trim().split(/\s+/).map(Number));
        await wait(3_000);
      }
      const idleGpuPercent = Math.max(...readings);
      if (!(idleGpuPercent < GPU_IDLE_BELOW)) throw new Error(`the idle GPU reads up to ${idleGpuPercent}%, so this pod would never stop`);
      mark(`idle GPU: at most ${idleGpuPercent}% in ${readings.length} readings`);

      if (!short) {
        const page = await browser.page(url(3000), "canvas", signal);
        if (!page.ok) throw new Error(`someone moving nodes in an open page did not keep the pod running: ${page.out}`);
        mark("open page: moving nodes without saving kept the pod running, through the proxy");

        await detached("python3", "-c", typist(2 * limitMs / 1000 + 60));
        await staysUp("typing in a terminal", "terminals");

        await detached("curl", "-sL", "--limit-rate", "3M", "--max-time", String(2 * limitMs / 1000 + 60), "-o", "/dev/null", DOWNLOAD);
        await staysUp("a long download", "network");

        await setLimit(0);
        await staysUp("a limit of 0", "off");
      }

      // No password may have reached a log. The search itself prints file names only.
      const leaks = await must(["bash", "-c",
        '. /var/lib/comfyui-mcp/passwords.env; for p in "$JUPYTER_PW" "$CODE_SERVER_PW" "$FILEBROWSER_PW"; do grep -rlF -- "$p" /var/log /jupyter.log /workspace/user 2>/dev/null; done; true']);
      if (leaks.trim()) throw new Error(`a password is in ${[...new Set(leaks.trim().split("\n"))].join(", ")}`);
      mark("no password in the pod's log files");
      await setLimit(limitMs / 60_000);
      return { idleGpuPercent };
    },

    /** The pod has stopped itself. Bring it back. */
    async afterStop({ boot, stopAt, keepAnswer }) {
      let r;
      for (let i = 0; i < 10; i++) {
        r = await api.rest("POST", `/v2/pods/${pod.id}/action`, { body: { action: "start", stopAt }, timeoutMs: 60_000 });
        keepAnswer("start", r);
        if (r.status === 200) break;
        await podStatus(); // what RunPod says about the pod after a refusal
        await wait(30_000);
      }
      if (r.status !== 200) throw new Error(`inconclusive: RunPod did not start the stopped pod again: ${api.explain(r)}`);
      // RunPod may still report the old state for a moment.
      for (let i = 0; i < 12 && (await podStatus()) === "EXITED"; i++) await wait(5_000);
      await boot();
      if ((await must(["cat", MARKER])).trim() !== pod.id) throw new Error("the file in /workspace did not survive the stop");
      const again = await readPasswords();
      if (JSON.stringify(again) !== JSON.stringify(this.own)) throw new Error("the pod's passwords changed when it was started again");
      const { idle_stop_minutes: minutes } = await probeJson("/comfyui-mcp/idle-stop");
      mark(`started again: /workspace and the passwords survived, limit ${minutes} minutes`);
    },
  };
}
