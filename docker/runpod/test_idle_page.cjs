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
//
// "Stay" and "stop" are read from the pod's own pod.json. Needs playwright.
const { chromium } = require("playwright");
const [url, what, executablePath] = process.argv.slice(2);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function pod() {
  try { return (await (await fetch(url + "/comfyui-mcp/pod.json")).json()).idle_stop; } catch { return { state: "gone" }; }
}
const ended = (s) => ["stopping", "gone"].includes(s.state);

(async () => {
  const start = await pod();
  if (!(start.minutes > 0) || !start.armed) throw new Error("the pod is not armed: " + JSON.stringify(start));
  const limit = start.minutes * 60000;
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
