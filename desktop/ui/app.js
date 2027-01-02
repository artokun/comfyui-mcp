const { invoke } = window.__TAURI__.core;
const { listen } = window.__TAURI__.event;
const $ = (q) => document.querySelector(q);
const tabs = [...document.querySelectorAll("[role=tab]")];
let offered = null;

function open(name) {
  for (const t of tabs) {
    const on = t.id === `tab-${name}`;
    t.setAttribute("aria-selected", on);
    t.tabIndex = on ? 0 : -1;
    $(`#${t.getAttribute("aria-controls")}`).hidden = !on;
  }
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
  label.append(radio, name);
  li.append(label);
  return li;
}

function place({ url, name, current }) {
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
  return li;
}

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
  text($("#version"), s.version ? `v${s.version}` : "");
  $("#status").dataset.status = s.status;
  text($("#status em"), s.status_label);

  text($("#home h1"), s.home.title);
  text($("#home p"), s.home.lead);
  button($("#act"), s.home.action);
  button($("#alt"), s.home.second);
  button($("#more"), s.home.link);
  $("#steps").classList.toggle("facts", !s.setup);
  for (const [id, row] of Object.entries(s.steps)) {
    $(`#${id}`).dataset.state = row.state;
    text($(`#${id} span`), row.text);
  }
  $("#home progress").hidden = s.progress == null;
  $("#home progress").value = s.progress ?? 0;

  list("places", s.places, () => $("#places ul").replaceChildren(...s.places.map(place)));
  if (s.offered && s.offered !== offered) { $("#url").value = s.offered; open("places"); }
  offered = s.offered;
  text($("#places form label"), offered ? "ComfyUI sent this address. Add it?" : "Add another");
  $("#places form button").classList.toggle("main", !!offered);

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

$("#places form").onsubmit = async (e) => {
  e.preventDefault();
  const ok = await invoke("connect", { url: $("#url").value });
  $("#url-error").hidden = ok;
  if (ok) { $("#url").value = ""; open("home"); }
};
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
open("home");
invoke("get_state").then(render);
addEventListener("focus", () => { if (!$("#agents").hidden) invoke("look_for_agents"); });
