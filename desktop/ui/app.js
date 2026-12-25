const { invoke } = window.__TAURI__.core;
const { listen } = window.__TAURI__.event;
const $ = (q) => document.querySelector(q);
const tabs = [...document.querySelectorAll("[role=tab]")];
let offered = null, last = null;

function open(name) {
  for (const t of tabs) {
    const on = t.id === `tab-${name}`;
    t.setAttribute("aria-selected", on);
    t.tabIndex = on ? 0 : -1;
    $(`#${t.getAttribute("aria-controls")}`).hidden = !on;
  }
  $("#key-view").hidden = $("#add-view").hidden = true;
  if (!$("#log-view").hidden) invoke("pod_details", { open: false });
  $("#log-view").hidden = true;
  $("#log-text").textContent = "";
  log = [];
  if (last) pods(last.pods);
  if (name === "agents") invoke("look_for_agents");
}
for (const t of tabs) {
  t.onclick = () => open(t.id.slice(4));
  t.onkeydown = (e) => {
    const step = { ArrowDown: 1, ArrowUp: -1 }[e.key];
    if (!step) return;
    const next = tabs[(tabs.indexOf(t) + step + tabs.length) % tabs.length];
    next.focus();
    next.click();
  };
}

function text(el, value) { if (el.textContent !== value) el.textContent = value; }

/** `[command, label]`, or `["tab:name", label]` for a button that opens a tab. */
function button(el, action) {
  el.hidden = !action;
  if (!action) return;
  const [command, label] = action;
  text(el, label);
  el.onclick = () => command.startsWith("tab:") ? open(command.slice(4)) : invoke(command);
}

function choice(group, name, current, pick) {
  const li = document.createElement("li");
  const label = document.createElement("label");
  const radio = document.createElement("input");
  radio.type = "radio";
  radio.name = group;
  radio.checked = current;
  radio.onchange = pick;
  label.append(radio, make("span", "", name));
  li.append(label);
  return li;
}

function make(tag, className, value, onclick) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  el.textContent = value;
  if (onclick) el.onclick = onclick;
  return el;
}

const more = (id) => make("button", "link", "Show details", () => invoke("pod_details", { id }));

/** What a pod costs and does, under its name, with its one button beside the name. */
function podRow(li, { id, line, since, load, start, stop, note, asks, site, again, before_stop }, details) {
  li.classList.add("pod");
  if (start && !again) li.append(make("button", "", start, () => invoke("start_pod", { id })));
  if (stop && !asks) li.append(make("button", "", "Stop", () => invoke("stop_pod", { id })));
  // A question needs the room, and is all that matters until it's answered.
  const about = make("small", "", line);
  about.hidden = asks;
  const time = make("time", "", "");
  time.dataset.since = since ?? "";
  about.append(time);
  if (load) about.append(make("span", "", load));
  if (before_stop) about.append(make("span", "", before_stop));
  if (details) about.append(more(details));
  li.append(about);
  if (!note) return;
  const box = make("div", "note", "");
  box.append(make("p", "", note));
  box.setAttribute("role", "status");
  if (asks) box.append(make("button", "", "Stop anyway", () => invoke("stop_pod", { id, anyway: true })), make("button", "quiet", "Keep running", () => invoke("keep_pod", { id })));
  if (again && start) box.append(make("button", "", start, () => invoke("start_pod", { id })));
  if (site) box.append(make("button", "", "Open Runpod", () => invoke("open_runpod")));
  li.append(box);
}

function place({ url, name, current, pod, details }) {
  const li = choice("place", name, current, () => url ? invoke("connect", { url }) : invoke("use_local"));
  if (url && !current) {
    const x = document.createElement("button");
    x.className = "quiet";
    x.title = "Remove from this list";
    x.setAttribute("aria-label", `Remove ${name}`);
    x.innerHTML = '<svg viewBox="0 0 16 16"><path d="M4 4l8 8M12 4l-8 8"/></svg>';
    x.onclick = () => invoke("forget", { url });
    li.append(x);
  }
  if (url) li.title = url; // a long address is cut
  if (pod) podRow(li, pod, details);
  else if (details) {
    li.classList.add("pod");
    const about = make("small", "", "");
    about.append(more(details));
    li.append(about);
  }
  return li;
}

function otherPod({ id, name, about, no }) {
  const li = document.createElement("li");
  const what = make("span", "", name);
  what.append(make("small", "", no ?? about));
  li.append(what);
  if (!no) {
    const add = make("button", "", "Add", () => { invoke("add_pod", { id }); open("places"); });
    add.setAttribute("aria-label", `Add ${name}`);
    li.append(add);
  }
  return li;
}

let allPods = false;
function pods(p) {
  $("#pods").hidden = !p?.key;
  $("#other-pods").hidden = !p?.others?.length || p.key === "none";
  if (!p?.key) return;
  const saved = p.key !== "none", form = !$("#key-view").hidden;
  $("#no-key").hidden = saved;
  $("#has-key").hidden = !saved;
  $("#change-key").hidden = $("#remove-key").hidden = p.key === "environment";
  text($("#has-key span"), p.key === "environment" ? "Runpod key from RUNPOD_API_KEY" : "Runpod key saved");
  const note = p.checking ? "Asking Runpod…" : p.note ?? "";
  text($("#key-note"), form ? "" : note);
  text($("#key-error"), form ? note : "");
  $("#key-error").classList.toggle("bad", !p.checking);
  $("#key-form .main").disabled = $("#remove-key").disabled = p.checking;
  const shown = allPods ? p.others : p.others.slice(0, 2);
  $("#all-pods").hidden = shown.length === p.others.length;
  text($("#all-pods"), `Show all ${p.others.length}`);
  list("others", shown, () => $("#other-pods ul").replaceChildren(...shown.map(otherPod)));
}

/** A page of the ComfyUI tab with its own way back. */
function show(view) {
  $("#places").hidden = true;
  $(view).hidden = false;
}

function showAdd() {
  open("places");
  show("#add-view");
  $("#url").focus();
}

function showKeyForm() {
  open("places");
  show("#key-view");
  $("#pod-key").value = "";
  text($("#key-title"), last?.pods?.key === "saved" ? "Change your Runpod key" : "Add your Runpod key");
  pods({ ...last.pods, note: null }); // what an earlier try said
  $("#pod-key").focus();
}

// The log is someone else's text. It only ever becomes text here, never HTML.
const LINES = 2000;
let log = [], paused = false;
function drawLog() {
  if (paused) return;
  $("#log-text").textContent = log.join("\n");
  $("#log-text").scrollTop = $("#log-text").scrollHeight;
}
function pauseLog(on) {
  paused = on;
  text($("#log-pause"), on ? "Follow" : "Pause");
  drawLog();
}
function podLog({ id, name, note, all, more }) {
  if (id) {
    open("places");
    show("#log-view");
    text($("#log-title"), name);
    text($("#log-note"), "");
    pauseLog(false);
  }
  if ($("#log-view").hidden) return;
  if (note) text($("#log-note"), note);
  if (!all && !more) return;
  log = (all ?? [...log, ...more]).slice(-LINES);
  drawLog();
}
async function copyLog() {
  // What is on the screen, also while it's paused.
  const shown = $("#log-text").textContent;
  try { await navigator.clipboard.writeText(shown); } catch {
    getSelection().selectAllChildren($("#log-text"));
    document.execCommand("copy");
    getSelection().removeAllRanges();
  }
  text($("#log-copy"), "Copied");
  setTimeout(() => text($("#log-copy"), "Copy"), 1500);
}

function clock() {
  for (const el of document.querySelectorAll("time")) {
    const s = Math.max(0, Math.floor((Date.now() - el.dataset.since) / 1000));
    text(el, el.dataset.since ? ` ${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}` : "");
  }
}
setInterval(clock, 1000);

function setUp({ id, label }) {
  const b = document.createElement("button");
  b.textContent = label;
  b.onclick = () => invoke("choose_agent", { id });
  return b;
}

// Rebuilding a list drops keyboard focus, so only do it when something changed.
const drawn = {};
function list(key, items, draw) {
  const now = JSON.stringify(items);
  if (now !== drawn[key]) draw();
  drawn[key] = now;
}

function render(s) {
  last = s;
  text($("#version"), s.version ? `v${s.version}` : "");
  $("#status").dataset.status = s.status;
  text($("#status em"), s.status_label);

  text($("#home h1"), s.home.title);
  text($("#home p span"), s.home.lead);
  $("#home p time").dataset.since = s.home.since ?? "";
  button($("#act"), s.home.action);
  button($("#alt"), s.home.second);
  button($("#more"), s.home.link);
  $("#home .actions").classList.toggle("equal", s.home.equal);
  $("#steps").classList.toggle("facts", !s.setup);
  for (const [id, row] of Object.entries(s.steps)) {
    $(`#${id}`).dataset.state = row.state;
    text($(`#${id} span`), row.text);
    $(`#${id} span`).title = row.title ?? "";
  }
  $("#home progress").hidden = s.progress == null;
  $("#home progress").value = s.progress ?? 0;

  list("places", s.places, () => $("#places ul").replaceChildren(...s.places.map(place)));
  if (s.offered && s.offered !== offered) { $("#url").value = s.offered; showAdd(); }
  offered = s.offered;
  pods(s.pods);
  clock();
  text($("#add-view label"), offered ? "ComfyUI sent this address. Add it?" : "Its address");
  $("#add-view form button").classList.toggle("main", !!offered);

  $("#tab-home").toggleAttribute("data-note", s.status === "action" || s.status === "stopped");
  const ready = s.ais.filter((a) => a.ready || a.current), unready = s.ais.filter((a) => !a.ready && !a.current);
  text($("#agents p"), s.ais.length ? "The AI that does the work, on your own account." : "Looking for agents on this computer…");
  list("ais", s.ais, () => {
    $("#agents ul").replaceChildren(...ready.map((a) => choice("ai", a.ready ? a.label : `${a.label}, not set up`, a.current, () => invoke("choose_agent", { id: a.id }))));
    $("#unready div").replaceChildren(...unready.map(setUp));
  });
  $("#unready").hidden = !unready.length;
  text($("#unready h2"), s.note ?? "Not set up here");

  $("#login").checked = s.autostart;
  text($("#login-note"), s.login_note ?? "");
  text($("#versions"), s.update_error ?? `MCP ${s.version ?? "not installed"}, app ${s.app_version}`);
  const update = s.update === "Update" || s.update === "Try again";
  $("#update").disabled = !update;
  text($("#update"), s.update ?? "Up to date");
  $("#tab-settings").toggleAttribute("data-note", update);
}

$("#add-view form").onsubmit = async (e) => {
  e.preventDefault();
  const ok = await invoke("connect", { url: $("#url").value });
  $("#url-error").hidden = ok;
  if (ok) { $("#url").value = ""; open("home"); }
};
$("#key-form").onsubmit = async (e) => {
  e.preventDefault();
  const key = $("#pod-key").value.trim();
  if (key && await invoke("save_pod_key", { key })) open("places");
};
$("#add-place").onclick = showAdd;
$("#add-key").onclick = $("#change-key").onclick = showKeyForm;
for (const b of document.querySelectorAll(".back")) b.onclick = () => open("places");
$("#all-pods").onclick = () => { allPods = true; pods(last.pods); };
$("#log-pause").onclick = () => pauseLog(!paused);
$("#log-copy").onclick = copyLog;
$("#remove-key").onclick = () => invoke("remove_pod_key");
$("#key-page").onclick = () => invoke("open_pod_keys");
$("#url").oninput = () => { $("#url-error").hidden = true; };
$("#update").onclick = () => invoke("install_update");
$("#restart").onclick = () => { invoke("retry"); open("home"); };
$("#log").onclick = () => invoke("show_log");
$("#quit").onclick = () => invoke("quit");
$("#hide").onclick = () => invoke("hide");
addEventListener("keydown", (e) => { if (e.key === "Escape") invoke("hide"); });
$("#login").onchange = (e) => invoke("set_autostart", { on: e.target.checked });
listen("state", (e) => render(e.payload));
listen("open", (e) => open(e.payload));
listen("pod_log", (e) => podLog(e.payload));
open("home");
invoke("get_state").then(render);
// What an agent needs is often done in another window, such as getting a model.
addEventListener("focus", () => { if (!$("#agents").hidden || last?.status === "action") invoke("look_for_agents"); });
