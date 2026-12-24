// The browser half of the pod's idle shutdown (idle_watch.py).
//
// Moving nodes and chatting with the agent never reach the pod by themselves, so
// this tells it "someone is here": on real mouse, keyboard, wheel or touch input,
// and while the agent works in this page. At most once a minute, and never WHAT
// was typed or clicked. A tab nobody touches sends nothing.
//
// It also shows the pod's warning before a stop. Works without the Agent Panel.

const POD = "/comfyui-mcp/pod.json";
const IN_USE = "/comfyui-mcp/in-use";
// The panel shows these only while the agent works on a turn.
const AGENT = ".cmcp-thinking:not(.reconnecting), .cmcp-tab-spinner";

let gap = 60000;          // shortest time between two signals
let every = 30000;        // how often to look at the pod's state
let lastSent = -Infinity;
let owed = null;          // use that the pod has not been told about yet
let timer = 0;
let warning = false;
let graph = null;
let mouse = null;
let box = null;

async function send() {
  clearTimeout(timer);
  timer = 0;
  const why = owed;
  if (!why) return;
  owed = null;
  lastSent = performance.now();
  try {
    // The header keeps other websites out: a browser asks permission before
    // sending it across sites, and the pod never gives it.
    const r = await fetch(IN_USE, { method: "POST", headers: { "x-cmcp-in-use": why }, cache: "no-store" });
    if (!r.ok) throw new Error(String(r.status));
    warning = false;
    show(null);
  } catch {
    owed = owed || why;   // not delivered: try again soon
    if (!timer) timer = setTimeout(send, 5000);
    if (warning) note("Could not reach the pod. Trying again.");
  }
}

function inUse(why) {
  owed = why;
  const wait = warning ? 0 : lastSent + gap - performance.now();
  if (wait <= 0) return send();
  if (!timer) timer = setTimeout(send, wait);
}

function onInput(e) {
  if (!e.isTrusted) return;                       // made by a script, not by a person
  if (e.type === "pointermove") {
    // Browsers also report a "move" when the page changes under a resting mouse.
    const before = mouse;
    if (before && Math.hypot(e.screenX - before[0], e.screenY - before[1]) < 3) return;
    mouse = [e.screenX, e.screenY];
    if (!before) return;                          // the first one only says where it is
  }
  inUse("input");
}

const EVENTS = ["pointerdown", "pointermove", "keydown", "beforeinput", "wheel", "touchstart", "touchmove", "dragover", "drop", "paste"];
const seen = new WeakSet();
function listen(win) {
  try {
    if (seen.has(win.document)) return;
    for (const type of EVENTS) win.addEventListener(type, onInput, { capture: true, passive: true });
    seen.add(win.document);
  } catch {
    // another site's frame: its input is not visible from here
  }
}

/** What is on the canvas. Changes made for an agent leave no input behind. */
function canvasState() {
  const root = window.app?.rootGraph || window.app?.graph;
  if (!root) return null;
  const parts = [];
  for (const g of [root, ...(root.subgraphs?.values?.() || [])]) {
    for (const n of g._nodes || g.nodes || []) {
      parts.push(n.id, n.type, Math.round(n.pos?.[0]), Math.round(n.pos?.[1]), n.mode);
      for (const i of n.inputs || []) parts.push(i.link);
      for (const w of n.widgets || []) if (typeof w.value !== "object") parts.push(String(w.value).slice(0, 200));
    }
  }
  let hash = 0;
  for (const c of parts.join("|")) hash = (hash * 31 + c.codePointAt(0)) | 0;
  return `${parts.length}:${hash}`;
}

function agentWorking() {
  if (document.querySelector(AGENT)) return true;
  let now = null;
  try { now = canvasState(); } catch { /* an unknown frontend: input still counts */ }
  const changed = graph !== null && now !== null && now !== graph;
  if (now !== null) graph = now;
  return changed;
}

function note(text) {
  if (box) box.querySelector("[data-note]").textContent = text;
}

function show(s) {
  if (!s) {
    box?.remove();
    box = null;
    return;
  }
  const min = Math.ceil(s.seconds_left / 60 - 0.25);
  const title = s.state === "stopping" ? "This pod is stopping"
    : s.seconds_left < 45 ? "This pod stops in less than a minute because nobody is using it"
    : `This pod stops in ${min} minute${min === 1 ? "" : "s"} because nobody is using it`;
  if (!box) {
    box = document.createElement("div");
    box.id = "cmcp-idle-stop";
    box.setAttribute("role", "alert");
    box.style.cssText = "position:fixed;z-index:2147483647;pointer-events:auto;top:64px;left:50%;transform:translateX(-50%);box-sizing:border-box;"
      + "width:min(440px,calc(100vw - 32px));padding:16px;border-radius:8px;font:14px/1.45 Inter,system-ui,sans-serif;"
      + "background:var(--comfy-menu-bg,#353535);color:var(--fg-color,#fff);"
      + "border:1px solid var(--border-color,#4e4e4e);box-shadow:0 4px 16px rgba(0,0,0,.4)";
    const h = document.createElement("div");
    h.dataset.title = "";
    h.style.cssText = "font-weight:600";
    const p = document.createElement("div");
    p.dataset.note = "";
    p.style.cssText = "margin:6px 0 14px;font-size:12px;color:var(--descrip-text,#aaa)";
    p.textContent = "To change the time, set IDLE_STOP_MINUTES on the pod. 0 means it never stops by itself.";
    const b = document.createElement("button");
    b.type = "button";
    b.textContent = "Keep it running";
    b.style.cssText = "height:32px;padding:0 14px;border:0;border-radius:6px;cursor:pointer;font:500 13px Inter,system-ui,sans-serif;"
      + "background:#0b6bcb;color:#fff";
    b.addEventListener("click", () => inUse("input"));
    box.append(h, p, b);
    document.body.append(box);
  }
  const h = box.querySelector("[data-title]");
  if (h.textContent !== title) h.textContent = title;
}

async function look() {
  listen(window);
  for (const f of document.querySelectorAll("iframe")) if (f.contentWindow) listen(f.contentWindow);
  if (agentWorking()) inUse("agent");
  try {
    // The header tells the pod that this page can report input.
    const r = await fetch(POD, { headers: { "x-cmcp-page": "1" }, cache: "no-store" });
    const s = (await r.json()).idle_stop;
    if (s.minutes > 0) {                          // short limits need a shorter rhythm
      gap = Math.min(60000, s.minutes * 60000 / 5);
      every = Math.max(2000, Math.min(30000, s.minutes * 60000 / 10));
    }
    warning = Boolean(s.warning) && !owed;
    show(warning ? s : null);
  } catch {
    // starting, restarting, or not a Runpod pod
  }
  setTimeout(look, every);
}

listen(window);
look();
