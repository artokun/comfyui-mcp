#!/usr/bin/env node
// Browser test for the idle shutdown's page part (idle_page.js) — NOT shipped.
//
//   node test_idle_page.cjs <ComfyUI address> <case> [browser executable]
//
// Run it against a pod or container started with IDLE_STOP_MINUTES=2 (and, off
// Runpod, a stand-in for the stop call: see boot 5 in test_image.sh). Real browser,
// real mouse and keyboard. One case per run, because "stops" ends the pod:
//
//   canvas   moves a node for 2x the limit, never saves or queues: must stay
//   chat     types into the panel's message box for 2x the limit:  must stay
//   agent    nodes appear, moved by the agent, nobody at the page:  must stay
//   working  the panel shows a running agent turn:                  must stay
//   tab      page open, untouched: the message must appear, then it stops
//   cancel   page open: waits for the message, clicks the button:   must stay
//   closed   uses the page, closes it:                              must stop
//   website  another website open in the browser sends everything it can to the
//            pod, over and over: all refused, and the pod must stop anyway
//
// These three hide the tab behind another one. Playwright shows every tab as visible,
// so they drive the browser themselves (Chrome or Firefox, no window):
//
//   hidden   untouched in the background: the tab's title warns, then it stops
//   back     switching back during the warning: one signal, title and pod as before,
//            the message never flashes up; left visible but untouched, it stops
//   hidden-agent   an agent turn in a background tab with slowed timers: must stay (12 minutes)
//
// "Stay" and "stop" are read from the pod's own pod.json. Needs playwright.
const { chromium } = require("playwright");
const [url, what, executablePath] = process.argv.slice(2);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function pod() {
  try { return (await (await fetch(url + "/comfyui-mcp/pod.json")).json()).idle_stop; } catch { return { state: "gone" }; }
}
/** A website that knows the pod's address, on another host name, in a real browser. */
async function website() {
  const server = require("http").createServer((q, r) => r.setHeader("content-type", "text/html").end("<!doctype html><title>other</title>"));
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const browser = await chromium.launch({ executablePath });
  const page = await browser.newPage();
  const answers = {};
  page.on("response", (r) => {
    if (!r.url().startsWith(url)) return;
    const what = `${r.request().method()} ${new URL(r.url()).pathname}`;
    (answers[what] ||= new Set()).add(r.status());
  });
  const from = `http://localhost:${server.address().port}`;      // the pod is at 127.0.0.1: another site
  await page.goto(from);
  const attack = () => page.evaluate(async (pod) => {
    const out = {};
    const go = async (name, path, options) => {
      try {
        const r = await fetch(pod + path, options);
        out[name] = r.type === "opaque" ? "sent, answer hidden" : "READ " + r.status;
      } catch { out[name] = "blocked"; }
    };
    const use = "/comfyui-mcp/in-use", header = { "x-cmcp-in-use": "input" };
    await go("signal with the header", use, { method: "POST", headers: header });
    await go("the same, with credentials", use, { method: "POST", headers: header, credentials: "include" });
    await go("signal, no-cors", use, { method: "POST", headers: header, mode: "no-cors" });
    await go("signal without the header", use, { method: "POST" });
    await go("read pod.json", "/comfyui-mcp/pod.json", {});
    await go("pose as the page", "/comfyui-mcp/pod.json", { headers: { "x-cmcp-page": "1" } });
    await go("keep-running", "/comfyui-mcp/idle-stop/keep-running", { method: "POST", headers: { authorization: "Bearer x" } });
    await go("keep-running, no-cors", "/comfyui-mcp/idle-stop/keep-running", { method: "POST", mode: "no-cors" });
    out.beacon = navigator.sendBeacon(pod + use, "x-cmcp-in-use=input") ? "sent, answer hidden" : "blocked";
    new Image().src = pod + use + "?" + Math.random();
    const frame = document.createElement("iframe"); frame.name = "f" + Math.random(); document.body.append(frame);
    const form = document.createElement("form");
    Object.assign(form, { action: pod + use, method: "POST", target: frame.name });
    const field = document.createElement("input"); field.name = "x-cmcp-in-use"; field.value = "input"; form.append(field);
    document.body.append(form); form.submit();
    await new Promise((r) => setTimeout(r, 1000));
    form.remove(); frame.remove();
    return out;
  }, url);
  const start = await pod();
  const states = new Set(), got = {};
  let accepted = false, rounds = 0;
  for (const end = Date.now() + start.minutes * 60000 * 1.6 + 180000; Date.now() < end; rounds++) {
    for (const [k, v] of Object.entries(await attack())) (got[k] ||= new Set()).add(v);
    const s = await pod();
    states.add(s.state);
    if (ended(s)) break;
    await sleep(2000);
  }
  for (const [k, v] of Object.entries(got)) console.log("  website:", k, "->", [...v].join(", "));
  for (const [k, v] of Object.entries(answers)) {
    console.log("  pod answered:", k, [...v].join(","));
    if (/^POST .*(in-use|keep-running)$/.test(k) && v.has(200)) accepted = true;
  }
  const must = ["signal with the header", "the same, with credentials", "signal without the header", "read pod.json", "pose as the page", "keep-running"];
  const ok = !accepted && must.every((k) => [...got[k]].join() === "blocked") && answers["POST /comfyui-mcp/in-use"]?.has(400)
    && [...states].some((s) => s === "stopping" || s === "gone");
  console.log(ok ? "ok   " : "FAIL ", what, "states:", [...states].join(" "), "rounds:", rounds);
  await browser.close();
  server.close();
  process.exit(ok ? 0 : 1);
}
/** Tabs that really get hidden: Chrome's and Firefox's own protocols, without Playwright. */
async function openBrowser(path) {
  const { spawn } = require("child_process");
  const firefox = /firefox/i.test(path);
  const dir = require("fs").mkdtempSync(require("path").join(require("os").tmpdir(), "idle-page-"));
  const proc = spawn(path, firefox
    ? ["--headless", "--no-remote", "--profile", dir, "--remote-debugging-port", "0", "about:blank"]
    : ["--headless=new", "--remote-debugging-port=0", "--user-data-dir=" + dir, "--no-first-run", "--use-mock-keychain", "--window-size=1400,900", "about:blank"]);
  process.on("exit", () => {
    proc.kill("SIGKILL");
    try { require("fs").rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); } catch { /* still in use: the system clears it */ }
  });
  const address = await new Promise((done, no) => {
    let out = "";
    const read = (d) => { out += d; const m = out.match(/ws:\S+/); if (m) done(m[0]); };
    proc.stderr.on("data", read); proc.stdout.on("data", read);
    setTimeout(() => no(new Error("the browser did not start: " + out.slice(0, 300))), 30000).unref();
  });
  const ws = new WebSocket(address + (firefox ? "/session" : ""));
  await new Promise((done, no) => { ws.onopen = done; ws.onerror = () => no(new Error("no connection to the browser")); });
  let n = 0;
  const open = new Map();
  ws.onmessage = (e) => {
    const d = JSON.parse(e.data), p = open.get(d.id);
    open.delete(d.id);
    if (p) d.error ? p[1](new Error(JSON.stringify(d))) : p[0](d.result);
  };
  const call = (method, params = {}, more = {}) => new Promise((...p) => { open.set(++n, p); ws.send(JSON.stringify({ id: n, method, params, ...more })); });
  if (firefox) await call("session.new", { capabilities: {} });
  return async (address) => {
    if (firefox) {
      const { context } = await call("browsingContext.create", { type: "tab" });
      await call("browsingContext.navigate", { context, url: address, wait: "complete" });
      return {
        front: () => call("browsingContext.activate", { context }),
        run: async (code) => {
          const r = await call("script.evaluate", { expression: `(async () => JSON.stringify((await (${code})) ?? null))()`, target: { context }, awaitPromise: true });
          if (r.type !== "success") throw new Error(JSON.stringify(r).slice(0, 400));
          return JSON.parse(r.result.value);
        },
      };
    }
    const { targetId } = await call("Target.createTarget", { url: address });
    const { sessionId } = await call("Target.attachToTarget", { targetId, flatten: true });
    return {
      front: () => call("Target.activateTarget", { targetId }),
      run: async (code) => {
        const r = await call("Runtime.evaluate", { expression: code, awaitPromise: true, returnByValue: true }, { sessionId });
        if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails).slice(0, 400));
        return r.result.value;
      },
    };
  };
}
async function background(limit) {
  const tab = await openBrowser(executablePath);
  const page = await tab(url);
  await page.front();
  for (let i = 0; !(await page.run("Boolean(window.app?.graph?._nodes)")); i++) {
    if (i > 90) throw new Error("ComfyUI did not load");
    await sleep(1000);
  }
  await sleep(8000);
  await page.run(`(() => {
    const t = window.idleTest = { signals: [], boxes: 0, titles: [], turns: [] }, real = window.fetch;
    window.fetch = (u, o) => { if (String(u).endsWith("/comfyui-mcp/in-use")) t.signals.push(o.headers["x-cmcp-in-use"]); return real(u, o); };
    document.addEventListener("visibilitychange", () => t.turns.push(document.visibilityState));
    new MutationObserver(() => { if (document.getElementById("cmcp-idle-stop")) t.boxes++; }).observe(document.body, { childList: true });
    new MutationObserver(() => t.titles.push(document.querySelector("title").textContent)).observe(document.head, { childList: true, subtree: true, characterData: true });
  })()`);
  const other = await tab("about:blank");
  const test = () => page.run("({ ...idleTest, bar: document.querySelector('title').textContent, title: document.title, now: document.visibilityState })");
  const states = new Set(), problems = [];
  const must = (yes, text) => { if (!yes) problems.push(text); };
  const until = async (ms, done) => {
    for (const end = Date.now() + ms; Date.now() < end; await sleep(1000)) {
      const s = await pod();
      states.add(s.state);
      if (await done(s)) return true;
    }
    return false;
  };
  const title = (await test()).title;
  if (what === "hidden-agent") await page.run(`document.body.append(Object.assign(document.createElement("div"), { className: "cmcp-thinking" }))`);
  await other.front();
  await sleep(1000);
  must((await test()).now === "hidden", "the tab was not hidden, so this proves nothing");

  if (what === "hidden-agent") {
    await until(330000 + limit * 3, ended);       // Chrome slows the timers down after 5 minutes
    must(![...states].some((s) => s !== "active" && s !== "idle"), "the agent's work in a background tab was missed");
  } else {
    must(await until(limit * 1.6 + 180000, async (s) => s.warning && /^Stops in/.test((await test()).bar)), "the title did not warn");
    must((await test()).title === title, "scripts in the page see the warning as ComfyUI's title");
  }
  if (what === "hidden") {
    await page.run(`void (document.title = "renamed - ComfyUI")`);
    const t = await test();
    must(t.title === "renamed - ComfyUI" && /^Stop/.test(t.bar), "a title set by ComfyUI got lost or replaced the warning");
    must(await until(limit * 1.6 + 180000, ended), "did not stop");
    must((await test()).signals.length === 0, "a background tab reported use");
    must((await test()).boxes === 0, "the message was put into a hidden page");
  } else if (what === "back") {
    await page.front();
    await sleep(1500);
    let t = await test();
    const s = await pod();
    must(!s.warning && s.idle_seconds < 10, "coming back did not cancel the stop");
    must(t.bar === title && t.title === title, `the title is not back: ${t.bar}`);
    must(t.signals.join() === "input", "coming back must send one signal, sent: " + t.signals.join());
    for (let i = 0; i < 5; i++) { await other.front(); await sleep(500); await page.front(); await sleep(500); }
    t = await test();
    must(t.turns.length >= 12, "the quick switches did not happen");
    must(t.signals.length === 1, "quick switching sent more signals than input would");
    must(t.boxes === 0, "the message flashed up");
    must(await until(limit * 3 + 180000, ended), "a visible, untouched tab kept the pod running");
    t = await test();
    must(t.signals.length <= 2, "a visible, untouched tab reported use");
    must(t.boxes > 0 && t.bar === title, "with the tab visible, the message belongs in the page and not in the title");
  }
  const t = await test();
  console.log("  titles:", [...new Set(t.titles)].join(" | "), " signals:", t.signals.join() || "none");
  console.log(problems.length ? "FAIL " : "ok   ", what, "states:", [...states].join(" "), problems.join("; "));
  process.exit(problems.length ? 1 : 0);
}
const ended = (s) => ["stopping", "gone"].includes(s.state);

(async () => {
  const start = await pod();
  if (!(start.minutes > 0) || !start.armed) throw new Error("the pod is not armed: " + JSON.stringify(start));
  if (what === "website") return website();
  const limit = start.minutes * 60000;
  if (["hidden", "back", "hidden-agent"].includes(what)) return background(limit);
  const browser = await chromium.launch({ executablePath });
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
  const signals = [];
  page.on("request", (r) => {
    if (r.url().endsWith("/comfyui-mcp/in-use")) signals.push(r.headers()["x-cmcp-in-use"]);
  });
  await page.goto(url);
  await page.waitForFunction(() => window.app?.graph?._nodes, null, { timeout: 90000 });
  await sleep(8000);
  // ComfyUI's first-run templates window. "cancel" leaves it open: it must not cover the button.
  if (what !== "cancel") await page.keyboard.press("Escape");
  await sleep(1000);
  const box = page.locator("#cmcp-idle-stop");
  const add = (n) => page.evaluate((k) => {
    const x = window.LiteGraph.createNode("EmptyImage");
    x.pos = [100 + 20 * k, 100 + 20 * k];
    window.app.graph.add(x);
  }, n);
  const during = async (ms, step) => {
    const seen = new Set();
    for (const end = Date.now() + ms; Date.now() < end;) {
      if (step) await step();
      const s = await pod();
      seen.add(s.state);
      if (ended(s)) break;
      await sleep(3000);
    }
    return [...seen];
  };
  let states, ok;
  const untilStop = () => during(limit * 1.6 + 180000);

  if (what === "canvas") {
    await add(1);
    let k = 0;
    states = await during(limit * 2, async () => {
      const x = 500 + 40 * (k++ % 5);
      await page.mouse.move(x, 400); await page.mouse.down(); await page.mouse.move(x + 60, 440, { steps: 4 }); await page.mouse.up();
    });
    ok = !states.some((s) => s === "warning" || s === "stopping" || s === "gone");
  } else if (what === "chat") {
    const tab = page.locator('[data-testid*="mcp"][data-testid*="tab-button"], [class*="mcp"][class*="tab-button"]').first();
    if (!(await page.locator(".cmcp-root textarea, .cmcp-root [contenteditable=true]").first().isVisible().catch(() => false))) await tab.click();
    const input = page.locator(".cmcp-root textarea, .cmcp-root [contenteditable=true]").first();
    await input.waitFor({ timeout: 30000 });
    await input.click();
    states = await during(limit * 2, () => page.keyboard.type("hi "));
    ok = !states.some((s) => s === "warning" || s === "stopping" || s === "gone");
  } else if (what === "agent" || what === "working") {
    let k = 0;
    if (what === "working") await page.evaluate(() => {
      const d = document.createElement("div"); d.className = "cmcp-thinking"; document.body.append(d);
    });
    states = await during(limit * 2, what === "agent" ? () => add(k++) : null);
    ok = !states.some((s) => s === "warning" || s === "stopping" || s === "gone") && signals.length > 4 && signals.slice(-4).every((x) => x === "agent");
    signals.length = Math.min(signals.length, 20);
    await page.evaluate(() => document.querySelector("body > .cmcp-thinking")?.remove());
    const after = await untilStop();
    states.push("then:", ...after);
    ok = ok && after.some((s) => s === "stopping" || s === "gone");
  } else if (what === "tab") {
    let shown = "";
    const before = signals.length;
    states = await during(limit * 1.6 + 180000, async () => {
      if (!shown && await box.isVisible()) {
        shown = await box.innerText();
        await page.screenshot({ path: process.env.SHOT || "idle-page.png" });
      }
    });
    console.log("message:", JSON.stringify(shown), "signals from an untouched tab:", signals.length - before);
    ok = states.some((s) => s === "stopping" || s === "gone") && shown.includes("because nobody is using it") && signals.length === before;
  } else if (what === "cancel") {
    await box.waitFor({ timeout: limit * 1.6 + 180000 });
    await box.getByRole("button", { name: "Keep it running" }).click();
    await box.waitFor({ state: "detached", timeout: 15000 });
    const s = await pod();
    states = [s.state, ...(await during(limit * 0.4))];
    ok = s.state === "active" && !states.some((x) => ended({ state: x }));
  } else if (what === "closed") {
    await page.mouse.move(500, 400); await page.mouse.click(600, 450);
    await sleep(3000);
    await browser.close();
    states = await untilStop();
    ok = states.some((s) => s === "stopping" || s === "gone");
  } else throw new Error("unknown case " + what);

  console.log(ok ? "ok   " : "FAIL ", what, "states:", states.join(" "), "signals:", signals.length, [...new Set(signals)].join(","));
  await browser.close().catch(() => {});
  process.exit(ok ? 0 : 1);
})().catch((e) => { console.log("FAIL ", what, e.message); process.exit(1); });
