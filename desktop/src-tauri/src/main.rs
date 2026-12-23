#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
mod agent;
#[cfg(target_os = "linux")]
mod linux;
mod pods;

use agent::{ADDING, AgentInfo, Comfy, Paths};
use pods::{Doing, Note, Pod, Pods};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::borrow::Cow;
use std::process::Child;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};
use tauri::menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, PhysicalPosition, Rect, WebviewUrl, WebviewWindowBuilder, WindowEvent};
use tauri_plugin_autostart::ManagerExt;
use tauri_plugin_deep_link::DeepLinkExt;
use tauri_plugin_opener::OpenerExt;
use tauri_plugin_updater::UpdaterExt;

const FULL_SIZE_MB: u64 = 950;
const UPDATE_CHECK: Duration = Duration::from_secs(4 * 60 * 60);
/// How long an updated agent has to come up before the app returns to the old one.
const TRIAL: Duration = Duration::from_secs(90);
const WIDTH: f64 = 440.0;
const HEIGHT: f64 = 420.0;
const NAME: &str = "ComfyUI-MCP Agent";
/// How often to look for ComfyUI, and for the other things this app doesn't run itself.
const LOOK: Duration = Duration::from_secs(4);
/// How often to ask a busy agent whether a downloaded update can go in now.
const ASK: Duration = Duration::from_secs(60);
/// After this long the agent works, and an earlier crash says nothing about the next.
const STEADY: Duration = Duration::from_secs(10 * 60);

#[derive(Clone, Copy, PartialEq, Default)]
enum Step { #[default] Wait, Busy, Ok, Bad, /* a normal step that needs a click */ Ask }

#[derive(Clone, Default)]
struct Row { step: Step, text: String }

impl Row {
    fn new(step: Step, text: impl Into<String>) -> Self { Row { step, text: text.into() } }
}

#[derive(Serialize, Deserialize, Default, Clone)]
struct Settings {
    url: Option<String>,
    /// Where ComfyUI last answered on this computer: not everyone uses port 8188.
    #[serde(default)]
    local: Option<String>,
    /// Other computers' ComfyUIs, to switch between. This computer is always offered.
    #[serde(default)]
    places: Vec<String>,
    /// The AI picked here, and when. None means Claude.
    #[serde(default)]
    ai: Option<(String, u64)>,
    /// It has connected at least once, so Home stops being a checklist.
    #[serde(default)]
    set_up: bool,
    /// An agent version that didn't run here, so it isn't offered again.
    #[serde(default)]
    refused: Option<String>,
    /// Remote ComfyUIs whose pairing link was opened from here.
    #[serde(default)]
    paired: Vec<String>,
}

#[derive(Default)]
struct Inner {
    agent: Row,
    /// The AI that does the work.
    ai: Row,
    comfy: Row,
    agents: Vec<AgentInfo>,
    /// The one the panel is on, which can also be changed there.
    in_use: Option<String>,
    /// What a pick in the Agents tab still needs.
    note: Option<String>,
    progress: Option<u64>,
    /// ComfyUI answered, so a problem after that is about the panel.
    comfy_found: bool,
    /// An address from a link, waiting for the person to accept it.
    offered: Option<String>,
    /// ComfyUI is there, without the panel. Holds its address.
    need_panel: Option<String>,
    adding_panel: bool,
    /// The ComfyUI that just got the panel. Pages that were open before don't show it.
    panel_added: Option<String>,
    port_taken: bool,
    /// macOS says there is no way to ComfyUI: it blocks the app, or the computer is off.
    no_route: bool,
    /// The ComfyUI the agent works in, when a page moved it to another than the one picked.
    works_in: Option<String>,
    /// The Agent panel hasn't connected yet since the agent began to work in this ComfyUI.
    unconnected: bool,
    /// Why "Start when I log in" didn't turn on.
    login_note: Option<&'static str>,
    update: Option<String>,
    updating: bool,
    /// Why the last try didn't install. The button then offers another.
    update_error: Option<&'static str>,
    /// A newer agent, downloaded and ready to swap in.
    agent_update: Option<String>,
    pods: Pods,
    /// Quitting waits for a word about this pod, which is still running.
    leaving: Option<String>,
    settings: Settings,
    child: Option<Child>,
    /// Goes up whenever a running flow is replaced, so the older one stops.
    generation: u64,
    quitting: bool,
    /// The status the tray icon is drawing.
    shown: &'static str,
    tray: Option<Rect>,
}

struct App {
    inner: Mutex<Inner>,
    paths: Paths,
    /// Proves to the bridge that a request is from this app.
    token: String,
    /// Held while a download is on disk, so two never share the folder.
    download: Mutex<()>,
    pods: pods::Client,
}
struct LoginItem(CheckMenuItem<tauri::Wry>);
/// The menu's Start or Stop, which is only there while a pod is in use.
struct PodItem { menu: Menu<tauri::Wry>, item: MenuItem<tauri::Wry>, shown: Mutex<Option<String>> }
type Shared = Arc<App>;

impl App {
    fn lock(&self) -> MutexGuard<'_, Inner> { self.inner.lock().unwrap_or_else(|e| e.into_inner()) }
    fn save(&self) {
        let s = self.lock().settings.clone();
        let _ = std::fs::write(self.paths.data.join("settings.json"), serde_json::to_vec_pretty(&s).unwrap_or_default());
    }
}

type Action = (&'static str, Cow<'static, str>);
fn act(command: &'static str, label: impl Into<Cow<'static, str>>) -> Option<Action> { Some((command, label.into())) }

#[derive(Serialize, Clone)]
struct RowView { state: &'static str, text: String, title: Option<String> }

#[derive(Serialize, Clone)]
struct Place { url: Option<String>, name: String, current: bool, pod: Option<PodView>, details: Option<String> }

/// A pod in the list of ComfyUIs. `asks`: its note asks whether to stop anyway.
/// `again`: it has the start button.
#[derive(Serialize, Clone)]
struct PodView { id: String, line: String, since: Option<u64>, load: Option<String>, start: Option<String>, stop: bool, note: Option<String>, asks: bool, site: bool, again: bool, before_stop: Option<&'static str> }

/// A pod on the account that isn't in the list yet. `no`: why it can't be.
#[derive(Serialize, Clone)]
struct OtherPod { id: String, name: String, about: String, no: Option<&'static str> }

#[derive(Serialize, Clone)]
struct PodsView { key: Option<String>, note: Option<String>, checking: bool, others: Vec<OtherPod>, count: usize }

#[derive(Serialize, Clone)]
struct Steps { agent: RowView, ai: RowView, comfy: RowView }

#[derive(Serialize, Clone)]
struct AiView { id: String, label: String, ready: bool, current: bool }

/// A heading, a line under it, up to two buttons, and a page that helps.
/// `since`: when what it describes began, for a clock beside the line. `equal`: neither
/// button is the obvious one.
#[derive(Serialize, Clone, Default)]
struct Card { title: String, lead: String, action: Option<Action>, second: Option<Action>, link: Option<Action>, since: Option<u64>, equal: bool }

#[derive(Serialize, Clone)]
struct View {
    /// None when this agent version can't manage pods.
    pods: Option<PodsView>,
    status: &'static str, status_label: &'static str, version: Option<String>, app_version: String,
    home: Card, setup: bool, steps: Steps, ais: Vec<AiView>, note: Option<String>, progress: Option<u64>,
    offered: Option<String>, places: Vec<Place>, autostart: bool, login_note: Option<&'static str>, update: Option<&'static str>, update_error: Option<&'static str>,
}

fn row(r: &Row) -> RowView {
    let state = match r.step { Step::Wait => "wait", Step::Busy => "busy", Step::Ok => "ok", Step::Bad => "bad", Step::Ask => "ask" };
    RowView { state, text: r.text.clone(), title: None }
}

fn place_name(url: &str) -> String {
    if agent::is_local(url) { return "This computer".into(); }
    url.split_once("://").map_or(url, |(_, rest)| rest).to_owned()
}

/// What the dot, the tray icon and its tooltip all show.
fn status(i: &Inner) -> (&'static str, &'static str) {
    if i.updating { return ("busy", "Updating"); }
    if i.agent.step == Step::Bad { return ("stopped", "Stopped"); }
    if i.leaving.is_some() { return ("action", "Needs you"); }
    if i.agent.step == Step::Ok && i.comfy.step == Step::Bad && pod_here(i).is_some_and(|p| p.state == "stopped") { return ("off", "Pod stopped"); }
    if i.agent.step == Step::Ok && i.comfy.step != Step::Ok && pod_at_home(i).is_some_and(|p| on_its_way(i, p)) { return ("busy", "Starting"); }
    if is_ready(i) { return if needs_key(i) || needs_pairing(i) || needs_model(i) { ("action", "Needs you") } else if i.unconnected { ("busy", "Waiting") } else { ("ok", "Running") }; }
    if i.comfy.step == Step::Ask || i.ai.step == Step::Bad || i.comfy.step == Step::Bad { return ("action", "Needs you"); }
    ("busy", "Setting up")
}

fn tray_icon(status: &str) -> tauri::Result<tauri::image::Image<'static>> {
    // In colour on every system: the dot has to say which state it is.
    let bytes: &[u8] = match status {
        "ok" => include_bytes!("../icons/tray-ok.png"),
        "busy" => include_bytes!("../icons/tray-busy.png"),
        "action" => include_bytes!("../icons/tray-action.png"),
        "off" => include_bytes!("../icons/tray-off.png"),
        _ => include_bytes!("../icons/tray-stopped.png"),
    };
    tauri::image::Image::from_bytes(bytes)
}

fn update_button(i: &Inner) -> Option<&'static str> {
    if i.updating { return Some("Updating…"); }
    if i.update_error.is_some() { return Some("Try again"); }
    (i.update.is_some() || i.agent_update.is_some()).then_some("Update")
}

fn is_ready(i: &Inner) -> bool { [&i.agent, &i.ai, &i.comfy].iter().all(|r| r.step == Step::Ok) }

/// Setup waits for a Claude login, made outside this app.
fn needs_claude(i: &Inner) -> bool { i.ai.step == Step::Bad && i.ai.text == NO_CLAUDE }

fn needs(i: &Inner, what: &str) -> bool { i.agents.iter().any(|a| a.id == ai(i) && a.needs.as_deref() == Some(what)) }

fn needs_key(i: &Inner) -> bool { needs(i, "key") }

/// Its local server runs, without a model to answer with. The panel says which one to get.
fn needs_model(i: &Inner) -> bool { needs(i, "model") }

/// The ComfyUI in use, which a page can change.
fn here(i: &Inner) -> Option<&str> { i.works_in.as_deref().or(i.settings.url.as_deref()) }

/// The pod the agent works in, once Runpod has told about it.
fn pod_here(i: &Inner) -> Option<&Pod> { i.pods.get(pods::pod_id(here(i)?)?) }

/// It was started from here, and its ComfyUI isn't there yet.
fn on_its_way(i: &Inner, p: &Pod) -> bool { i.pods.doing.get(&p.id) == Some(&Doing::Starting) || p.state == "starting" || p.up() && i.pods.waits_for(&p.id) }

/// The pod Home is about: one that was started from here and isn't up yet, or the one in use.
fn pod_at_home(i: &Inner) -> Option<&Pod> { i.pods.list.iter().find(|p| on_its_way(i, p) && (i.pods.waits_for(&p.id) || i.pods.doing.contains_key(&p.id))).or_else(|| pod_here(i)) }

/// The browser hasn't been to this remote ComfyUI through the pairing link yet.
fn needs_pairing(i: &Inner) -> bool {
    here(i).and_then(agent::pairing_origin).is_some_and(|o| !i.settings.paired.contains(&o))
}

/// The agent in use: the panel's word, then the pick made here, then Claude.
fn ai(i: &Inner) -> &str {
    let picked = i.settings.ai.as_ref().map(|(id, _)| id.as_str());
    i.in_use.as_deref().or(picked).unwrap_or("claude")
}

fn ai_label(i: &Inner, id: &str) -> String {
    i.agents.iter().find(|a| a.id == id).map_or_else(|| if id == "claude" { "Claude".into() } else { id.to_owned() }, |a| a.label.clone())
}

/// Panels before 1.3.0 don't open themselves. This names the place and not a click,
/// because a click closes a panel that is open.
const WHERE: &str = "Talk to it in ComfyUI's Agent panel: the speech bubbles in the sidebar.";
const RELOAD: &str = " If ComfyUI is already open in your browser, reload that page.";
const NO_ANSWER: &str = "This connects when ComfyUI starts.";
const NO_ROUTE: &str = "Check that its computer is on and on the same network as this one. If it is, macOS may be blocking this app: in System Settings, Privacy & Security, Local Network, turn on ComfyUI MCP.";
const NO_CLAUDE: &str = "Sign in to Claude Code on this computer. This app then finds it by itself.";
const OUTSIDE: &str = "Already running, started outside this app";

/// Before the first connection Home is a checklist. After that it says the one
/// thing that matters now.
fn home(i: &Inner) -> Card {
    let first = !i.settings.set_up;
    let card = |title: &str, lead: &str, action, second| Card { title: title.into(), lead: lead.into(), action, second, link: None, since: None, equal: false };
    let other = act("tab:agents", "Use another agent");
    if let Some(p) = i.leaving.as_ref().and_then(|id| i.pods.get(id)) {
        let note = i.pods.notes.get(&p.id);
        let lead = match note {
            Some(n) => n.text.clone(),
            None if i.pods.doing.contains_key(&p.id) => "Stopping the pod…".into(),
            None => pods::price(p).map_or("It costs money until it stops.".into(), |c| format!("It costs {c}.")) + " " + pods::before_stop(p),
        };
        let stop = if note.is_some_and(|n| n.ask) { "Stop anyway" } else { "Stop the pod" };
        let title = if i.pods.list.iter().filter(|p| p.up()).count() > 1 { format!("{} is still running", p.name) } else { "Your pod is still running".into() };
        return card(&title, &lead, act("stop_and_quit", stop).filter(|_| !i.pods.doing.contains_key(&p.id)), act("quit_anyway", "Leave it running"));
    }
    if i.agent.step == Step::Bad {
        return card(&format!("{NAME} {}", if i.port_taken { "can't start" } else if first { "didn't install" } else { "stopped" }), &i.agent.text, act("retry", "Try again"), None);
    }
    if i.agent.step == Step::Ok {
        if i.ai.step == Step::Bad {
            let check = act("retry", "Check again");
            if needs_claude(i) {
                let link = act("open_claude_setup", "How to set up Claude Code");
                return Card { link, ..card("Claude Code isn't signed in", NO_CLAUDE, check, other) };
            }
            return card(&format!("{} isn't ready", ai_label(i, ai(i))), &i.ai.text, check, other);
        }
        if let Some(p) = pod_at_home(i).filter(|_| matches!(i.comfy.step, Step::Bad | Step::Busy)) {
            let place = act("tab:places", "Use another one");
            let note = i.pods.notes.get(&p.id).filter(|n| !n.ask);
            let line = match note {
                Some(n) => n.text.clone(),
                None if p.state == "stopped" => pods::stopped(p),
                None => i.pods.line(p, true),
            };
            let site = note.filter(|n| n.site).and_then(|_| act("open_runpod", "Open Runpod"));
            if i.pods.doing.get(&p.id) == Some(&Doing::Stopping) { return card("Stopping your pod", &pods::stopped(p), None, None); }
            if on_its_way(i, p) {
                // A sentence means something is off, and then stopping what costs money matters as much.
                return Card { equal: line.ends_with('.'), since: i.pods.waiting.as_ref().filter(|w| w.pod == p.id && !line.ends_with('.')).map(|w| w.since), ..card("Starting your pod", &line, act("pod_details", "Show details").filter(|_| i.pods.waits_for(&p.id)), act("stop_pod", "Stop the pod").filter(|_| p.can_stop && !i.pods.doing.contains_key(&p.id))) }; }
            if p.state == "stopped" {
                let again = note.is_some_and(|n| n.again);
                return Card { link: site, ..card(if again { "Your pod can't start yet" } else { "Your pod is stopped" }, &line, act("start_pod", pods::start_label(p, again)), place) };
            }
        }
        match i.comfy.step {
            Step::Ask => return card("Add the Agent panel", "It's the chat inside ComfyUI. Adding it restarts ComfyUI.", act("add_panel", "Add and restart"), None),
            Step::Bad if i.no_route => return card("Can't reach ComfyUI on your network", &i.comfy.text, act("open_network_settings", "Open System Settings"), act("tab:places", "Use another one")),
            Step::Bad => {
                // Without a key the app can't know that the pod is stopped.
                let link = here(i).and_then(pods::pod_id).filter(|_| i.pods.key.as_deref() == Some("none")).and_then(|_| act("tab:places", "Start and stop this pod from here"));
                if !i.comfy_found && here(i).and_then(pods::pod_id).is_some() {
                    let place = act("tab:places", "Use another one");
                    match pod_here(i) {
                        // It may also be gone for good. The address alone doesn't tell.
                        None => return Card { link, ..card("Your pod isn't answering", "It may be stopped. Start it on Runpod's website, and the app connects by itself. If you deleted it, use another one.", act("open_runpod", "Open Runpod"), place) },
                        Some(p) if p.up() => return card("Your pod isn't answering", "It's running, but ComfyUI on it doesn't answer. The app connects by itself when it does.", act("retry", "Check again"), place),
                        _ => {}
                    }
                }
                return Card { link, ..card(if i.comfy_found { "The panel wasn't added" } else { "Can't find ComfyUI" }, &i.comfy.text, act("retry", "Check again"), act("tab:places", "Use another one")) };
            }
            Step::Ok => {
                if needs_key(i) {
                    return card(&format!("{} needs a key", ai_label(i, ai(i))), "Paste it on the page that opens. It stays on this computer.", act("open_keys", "Add the key"), other);
                }
                if needs_pairing(i) {
                    return card("Pair your browser", "Open ComfyUI from here the first time. Its Agent panel then connects to this computer, and to no one else's.", act("open_comfy", "Open ComfyUI"), None);
                }
                if needs_model(i) {
                    return card(&format!("{} needs a model", ai_label(i, ai(i))), "Open ComfyUI. The Agent panel says which one to get.", act("open_comfy", "Open ComfyUI"), other);
                }
                let reload = if i.panel_added.is_some() && i.panel_added.as_deref() == here(i) { RELOAD } else { "" };
                if i.unconnected {
                    let how = if here(i).and_then(agent::pairing_origin).is_some() { "Open it from here: that also pairs the browser." } else { "Open it in your browser. If its Agent panel says Connect, press it." };
                    return card("Waiting for ComfyUI to connect", &format!("{how}{reload}"), act("open_comfy", "Open ComfyUI"), None);
                }
                let more = if i.agent.text == OUTSIDE { "The agent was started outside this app, which leaves it running." }
                    // Another browser may not be paired, and older bridges don't say whether one is connected.
                    else if here(i).and_then(agent::pairing_origin).is_some() { "If it isn't connected, or you changed browser, open ComfyUI from here again: that pairs the browser." }
                    else { "If it says Connect, press it." };
                return card(&format!("{NAME} is ready"), &format!("{WHERE} {more}{reload}"), act("open_comfy", "Open ComfyUI"), None);
            }
            _ => {}
        }
    }
    if i.adding_panel && i.comfy.step == Step::Busy {
        let now = if i.comfy.text == ADDING { "ComfyUI restarts once it's there." } else { &i.comfy.text };
        return card("Adding the Agent panel", now, None, None);
    }
    if first { return card("Let's get you connected", "This takes a few minutes, once.", None, None); }
    let now = if i.agent.step == Step::Busy { &i.agent.text } else { &i.comfy.text };
    card("Connecting", now, None, None)
}

fn view(app: &AppHandle) -> View {
    let shared = app.state::<Shared>();
    let autostart = app.autolaunch().is_enabled().unwrap_or(false);
    let i = shared.lock();
    let (status, status_label) = status(&i);
    let mut ai_row = row(&i.ai);
    let name = ai_label(&i, ai(&i));
    ai_row.text = match i.ai.step {
        _ if i.agent.step != Step::Ok => "Next".into(),
        Step::Bad => format!("{name}, not ready"),
        _ => name,
    };
    let here = here(&i);
    let mut comfy = row(&i.comfy);
    // Afterwards the heading says what's wrong; this row says which ComfyUI.
    if i.settings.set_up || i.comfy.step == Step::Ok {
        comfy.text = here.map_or("This computer".into(), place_name);
        // A pod has a name. Its address is there for whoever looks for it.
        if let Some(p) = pod_here(&i) { comfy.title = here.map(place_name); comfy.text = p.name.clone(); }
    }
    if matches!(i.comfy.step, Step::Ask | Step::Bad) && !i.settings.set_up { comfy.text = if i.comfy_found { "No panel yet" } else { "Not found" }.into(); }
    let pod_view = |url: &str| i.pods.get(pods::pod_id(url)?).map(|p| {
        let note = i.pods.notes.get(&p.id);
        let free = !i.pods.doing.contains_key(&p.id);
        PodView {
            id: p.id.clone(), line: i.pods.line(p, here == Some(url)), load: pods::load(p),
            since: i.pods.waiting.as_ref().filter(|w| w.pod == p.id && free && !i.pods.line(p, true).ends_with('.')).map(|w| w.since),
            start: (free && p.can_start).then(|| pods::start_label(p, note.is_some_and(|n| n.again))), stop: free && p.can_stop,
            note: note.map(|n| n.text.clone()), asks: note.is_some_and(|n| n.ask), site: note.is_some_and(|n| n.site), again: note.is_some_and(|n| n.again),
            before_stop: (free && p.can_stop).then(|| pods::before_stop(p)),
        }
    });
    let added = |id: &str| i.settings.places.iter().any(|u| pods::pod_id(u) == Some(id));
    View {
        pods: shared.paths.has_pods().then(|| PodsView {
            key: i.pods.key.clone(), checking: i.pods.checking, count: i.pods.list.len(),
            note: i.pods.key_note.clone().or(i.pods.problem.map(Into::into)),
            others: i.pods.list.iter().filter(|p| !added(&p.id)).map(|p| OtherPod {
                id: p.id.clone(), name: p.name.clone(),
                about: [p.gpu.clone(), pods::price(p)].into_iter().flatten().collect::<Vec<_>>().join(", "),
                no: p.url.is_none().then_some("Can't be added: ComfyUI's port (3000 or 8188) isn't open on this pod."),
            }).collect(),
        }),
        status, status_label,
        version: shared.paths.version(),
        app_version: app.package_info().version.to_string(),
        home: home(&i),
        setup: !i.settings.set_up,
        steps: Steps { agent: row(&i.agent), ai: ai_row, comfy },
        ais: i.agents.iter().map(|a| AiView { id: a.id.clone(), label: a.label.clone(), ready: a.ready, current: a.id == ai(&i) }).collect(),
        note: i.note.clone(),
        progress: i.progress,
        offered: i.offered.clone(),
        places: std::iter::once(Place { url: None, name: "This computer".into(), current: here.is_none_or(agent::is_local), pod: None, details: None })
            .chain(i.settings.places.iter().map(|p| {
                let pod = pod_view(p);
                let name = pod.as_ref().and_then(|v| i.pods.get(&v.id)).map_or_else(|| place_name(p), |p| p.name.clone());
                let current = here == Some(p.as_str());
                // Without a key only ComfyUI's own log can be read, once it's up.
                let own = || (current && i.comfy.step == Step::Ok && pods::pod_id(p).is_some() && i.pods.key.as_deref() == Some("none")).then(|| p.clone());
                let details = pod.as_ref().and_then(|v| i.pods.get(&v.id)).filter(|p| p.up()).map(|p| p.id.clone()).or_else(own);
                Place { url: Some(p.clone()), name, current, pod, details }
            }))
            .collect(),
        autostart,
        login_note: i.login_note,
        update: update_button(&i),
        update_error: i.update_error,
    }
}

fn push(app: &AppHandle) {
    let v = view(app);
    if let Some(tray) = app.tray_by_id("main") {
        let _ = tray.set_tooltip(Some(format!("{NAME}: {}", v.status_label)));
        let shared = app.state::<Shared>();
        let changed = std::mem::replace(&mut shared.lock().shown, v.status) != v.status;
        if let (true, Ok(icon)) = (changed, tray_icon(v.status)) {
            let _ = tray.set_icon(Some(icon));
        }
    }
    let _ = app.emit("state", v);
    show_pod_item(app);
}

/// Keeps the menu's Start or Stop in step with the pod in use.
fn show_pod_item(app: &AppHandle) {
    let Some(menu) = app.try_state::<PodItem>() else { return };
    let (text, on) = {
        let shared = app.state::<Shared>();
        let i = shared.lock();
        match pod_here(&i) {
            Some(p) if i.pods.doing.contains_key(&p.id) => (Some(i.pods.line(p, true)), false),
            Some(p) if p.can_stop => (Some(format!("Stop pod {}", p.name)), true),
            Some(p) if p.can_start => (Some(format!("Start pod {} ({})", p.name, pods::price(p).unwrap_or_else(|| "price unknown".into()))), true),
            _ => (None, false),
        }
    };
    let was = {
        let mut shown = menu.shown.lock().unwrap_or_else(|e| e.into_inner());
        if *shown == text { return; }
        std::mem::replace(&mut *shown, text.clone())
    };
    match &text {
        Some(t) => { let _ = menu.item.set_text(t); let _ = menu.item.set_enabled(on); if was.is_none() { let _ = menu.menu.insert(&menu.item, 1); } }
        None => { let _ = menu.menu.remove(&menu.item); }
    }
}

fn change(app: &AppHandle, f: impl FnOnce(&mut Inner)) {
    f(&mut app.state::<Shared>().lock());
    push(app);
}

/// Changes state only while `generation` is still the current flow.
fn step(app: &AppHandle, generation: u64, f: impl FnOnce(&mut Inner)) -> bool {
    {
        let shared = app.state::<Shared>();
        let mut i = shared.lock();
        if i.generation != generation || i.quitting { return false; }
        f(&mut i);
    }
    push(app);
    true
}

/// Restarts the whole check from the top. Finished steps pass at once.
fn begin(app: &AppHandle) {
    let shared = app.state::<Shared>().inner().clone();
    let (generation, child) = {
        let mut i = shared.lock();
        i.generation += 1;
        (i.generation, i.child.take())
    };
    let app = app.clone();
    std::thread::spawn(move || {
        match child {
            Some(c) => agent::stop(c),
            None if generation == 1 => shared.paths.stop_leftover(),
            None => {}
        }
        flow(&app, &shared, generation);
    });
}

fn flow(app: &AppHandle, shared: &Shared, g: u64) -> Option<()> {
    let p = &shared.paths;
    let go = |ok: bool| ok.then_some(());

    // 1. The agent
    if let Err(e) = p.prepare() { step(app, g, |i| i.agent = Row::new(Step::Bad, e.to_string())); return None; }
    if !p.installed() && p.waiting().is_none() {
        go(step(app, g, |i| { i.agent = Row::new(Step::Busy, "Downloading…"); i.progress = Some(0); }))?;
        let _one = shared.download.lock().unwrap_or_else(|e| e.into_inner());
        let result = p.download("latest", |bytes| {
            let mb = bytes / 1_000_000;
            step(app, g, |i| {
                i.agent.text = if mb < FULL_SIZE_MB { format!("{mb} MB of 1 GB") } else { "Finishing…".into() };
                i.progress = Some((mb * 100 / FULL_SIZE_MB).min(98));
            })
        });
        go(step(app, g, |i| i.progress = None))?;
        if let Err(e) = result { step(app, g, |i| i.agent = Row::new(Step::Bad, e)); return None; }
    }
    if p.can_swap(agent::agent_listening) {
        go(step(app, g, |i| { i.agent = Row::new(Step::Busy, "Installing…"); i.agent_update = None; }))?;
        let _one = shared.download.lock().unwrap_or_else(|e| e.into_inner());
        if let Err(e) = shared.pods.closed(|| p.swap()) {
            if !p.installed() { step(app, g, |i| i.agent = Row::new(Step::Bad, e)); return None; }
        }
    }
    let mut version = p.version().unwrap_or_default();
    go(step(app, g, |i| i.agent = Row::new(Step::Ok, "Installed")))?;

    // 2. The AI that does the work
    go(step(app, g, |i| { i.ai = Row::new(Step::Busy, "Checking…"); i.in_use = None; i.works_in = None; i.port_taken = false; }))?;
    refresh_agents(app, shared);
    let picked = shared.lock().settings.ai.clone().map(|(id, _)| id).filter(|id| id != "claude");
    let ai = match picked {
        None => match p.signed_in() {
            Ok(true) => Row::new(Step::Ok, ""),
            Ok(false) => Row::new(Step::Bad, NO_CLAUDE),
            Err(e) => Row::new(Step::Bad, e),
        },
        Some(id) => match shared.lock().agents.iter().find(|a| a.id == id) {
            // A key is added on the bridge's own page, so carry on and start it.
            Some(a) if !a.ready && a.needs.as_deref() != Some("key") => Row::new(Step::Bad, needs_text(a)),
            _ => Row::new(Step::Ok, ""),
        },
    };
    let stop = ai.step != Step::Ok;
    go(step(app, g, |i| i.ai = ai))?;
    if stop { return None; }

    // 3. ComfyUI
    go(step(app, g, |i| {
        i.comfy = Row::new(Step::Busy, "Looking for ComfyUI…");
        (i.comfy_found, i.need_panel, i.adding_panel, i.no_route) = (false, None, false, false);
    }))?;
    let (saved, local) = { let i = shared.lock(); (i.settings.url.clone(), i.settings.local.clone()) };
    // The first try makes macOS ask, and the app can't go on until that's answered.
    if cfg!(target_os = "macos") && saved.as_deref().is_some_and(agent::on_network) {
        go(step(app, g, |i| i.comfy.text = "Looking for ComfyUI. If macOS asks about devices on your network, choose Allow.".into()))?;
    }
    let places = match &saved {
        Some(u) => vec![u.clone()],
        None => local.into_iter().chain(["http://127.0.0.1:8188".into(), "http://127.0.0.1:8000".into()]).collect(),
    };
    // It may well start after this app does, so keep looking until it's there.
    let mut shown = None;
    let mut no_route = false;
    let url = loop {
        let found = places.iter().map(|u| (u, agent::check_comfy(u))).find(|(_, s)| !matches!(s, Comfy::Missing));
        if let Some((u, Comfy::Ready)) = found {
            // Whoever is adding the panel still has to check which version came.
            if !shared.lock().adding_panel { break u.clone(); }
        }
        let without_panel = found.map(|(u, _)| u.clone());
        // For a computer that is off, macOS gives this answer only now and then. Keep
        // the text that covers both causes rather than switch back and forth.
        no_route = without_panel.is_none() && (no_route || saved.as_deref().is_some_and(agent::no_route));
        let now = (without_panel.clone(), no_route);
        if !shared.lock().adding_panel && shown.as_ref() != Some(&now) {
            go(step(app, g, |i| {
                i.comfy_found = without_panel.is_some();
                i.comfy = match (&without_panel, &saved) {
                    (Some(_), _) => Row::new(Step::Ask, ""),
                    (None, Some(_)) if no_route => Row::new(Step::Bad, NO_ROUTE),
                    (None, Some(u)) => Row::new(Step::Bad, format!("No answer from {u}. {NO_ANSWER}")),
                    (None, None) => Row::new(Step::Bad, "Not found on this computer. Start it, or enter its address."),
                };
                i.need_panel = without_panel.clone();
                i.no_route = no_route;
            }))?;
            shown = Some(now);
        }
        go(wait(shared, g, LOOK))?;
    };
    go(step(app, g, |i| {
        i.settings.url = Some(url.clone());
        if agent::is_local(&url) { i.settings.local = Some(url.clone()); }
        else if !i.settings.places.contains(&url) { i.settings.places.push(url.clone()); }
    }))?;
    shared.save();

    // 4. Run it, and restart it a few times if it crashes
    let mut crashes = 0;
    loop {
        let mut port = agent::bridge_port_owner();
        if matches!(port, agent::Port::Other) {
            let n = agent::bridge_port();
            go(step(app, g, |i| {
                i.port_taken = true;
                i.agent = Row::new(Step::Bad, format!("Another program is using port {n}. Quit that program and this starts by itself."));
            }))?;
            while matches!(port, agent::Port::Other) {
                go(wait(shared, g, LOOK))?;
                port = agent::bridge_port_owner();
            }
            go(step(app, g, |i| { i.port_taken = false; i.agent = Row::new(Step::Ok, "Installed"); }))?;
        }
        if matches!(port, agent::Port::Bridge) {
            let unconnected = panel_missing();
            go(step(app, g, |i| {
                i.unconnected = unconnected;
                i.comfy = Row::new(Step::Ok, url.clone());
                i.agent = Row::new(Step::Ok, OUTSIDE);
            }))?;
            let mut watch = ComfyWatch::default();
            while agent::agent_listening() {
                go(watch.look(app, shared, g, &url))?;
                go(wait(shared, g, LOOK))?;
            }
        }
        go(step(app, g, |i| i.comfy = Row::new(Step::Busy, "Connecting…")))?;
        let ai = shared.lock().settings.ai.clone();
        let child = match p.start(&url, ai.as_ref().map(|(id, at)| (id.as_str(), *at)), &shared.token) {
            Ok(c) => c,
            Err(e) => { step(app, g, |i| i.agent = Row::new(Step::Bad, e)); return None; }
        };
        {
            let mut i = shared.lock();
            if i.generation != g || i.quitting { drop(i); agent::stop(child); return None; }
            i.child = Some(child);
        }
        let mut up = false;
        let started = Instant::now();
        let mut trial = p.on_trial();
        let mut watch = ComfyWatch::default();
        let mut looked = Instant::now();
        let mut asked = None::<Instant>;
        loop {
            std::thread::sleep(Duration::from_millis(500));
            let ended = {
                let mut i = shared.lock();
                if i.generation != g { return None; }
                match i.child.as_mut() { Some(c) => !matches!(c.try_wait(), Ok(None)), None => return None }
            };
            if ended { break; }
            if trial && !up && started.elapsed() > TRIAL {
                let child = shared.lock().child.take();
                if let Some(c) = child { agent::stop(c); }
                break;
            }
            // Coming up isn't enough: it also has to stay up for a while.
            if trial && up && started.elapsed() > TRIAL { p.accept(); trial = false; }
            if !up && agent::agent_listening() {
                up = true;
                let unconnected = panel_missing();
                go(step(app, g, |i| {
                    i.unconnected = unconnected;
                    i.comfy = Row::new(Step::Ok, url.clone());
                    i.agent = Row::new(Step::Ok, "Running on this computer");
                    i.settings.set_up = true;
                }))?;
                shared.save();
            }
            // A new version goes in by itself, at a moment when that interrupts nothing.
            // The panel reconnects within seconds.
            if up && !trial && asked.unwrap_or(started).elapsed() > ASK && p.waiting().is_some() {
                if let Some(c) = shared.lock().child.as_mut() { agent::stop_when_idle(c); }
                asked = Some(Instant::now());
            }
            if up && looked.elapsed() > LOOK {
                go(watch.look(app, shared, g, &url))?;
                looked = Instant::now();
            }
        }
        shared.lock().child = None;
        if asked.is_some() && p.waiting().is_some() { begin(app); return None; }
        if trial && shared.pods.closed(|| p.roll_back()).is_ok() {
            shared.lock().settings.refused = Some(std::mem::take(&mut version));
            shared.save();
            version = p.version().unwrap_or_default();
            // The one that didn't run couldn't say which agents there are.
            refresh_agents(app, shared);
            continue;
        }
        if started.elapsed() > STEADY { crashes = 0; }
        crashes += 1;
        if crashes >= 3 {
            let why = p.last_error().unwrap_or_else(|| "Show log, in Settings, may say why.".into());
            step(app, g, |i| {
                i.comfy = Row::new(Step::Wait, url.clone());
                i.agent = Row::new(Step::Bad, format!("It keeps stopping. {why}"));
            });
            return None;
        }
        std::thread::sleep(Duration::from_secs(2));
    }
}

/// Waits, unless the flow is replaced meanwhile. False when it was.
fn wait(shared: &Shared, g: u64, time: Duration) -> bool {
    let started = Instant::now();
    loop {
        { let i = shared.lock(); if i.generation != g || i.quitting { return false; } }
        if started.elapsed() >= time { return true; }
        std::thread::sleep(Duration::from_millis(200));
    }
}

/// Notices ComfyUI stopping and coming back while the agent runs. The agent itself
/// stays up and reconnects.
#[derive(Default)]
struct ComfyWatch { missed: u8 }

impl ComfyWatch {
    fn look(&mut self, app: &AppHandle, shared: &Shared, g: u64, url: &str) -> bool {
        let (before, unconnected) = { let i = shared.lock(); (i.works_in.clone(), i.unconnected) };
        // No answer this time says nothing new.
        let (works_in, now) = match agent::bridge_status() {
            Some((comfy, panel)) => {
                let works_in = Some(comfy).filter(|u| u != url && !agent::same_local(u, url));
                let now = still_unconnected(unconnected, before != works_in, panel);
                (works_in, now)
            }
            None => (before.clone(), unconnected),
        };
        if (before != works_in || now != unconnected) && !step(app, g, |i| { i.works_in = works_in.clone(); i.unconnected = now; }) { return false; }
        let url = works_in.as_deref().unwrap_or(url);
        let was_missing = self.missed >= 2;
        // A busy ComfyUI can miss one answer.
        self.missed = if agent::comfy_answers(url) { 0 } else { (self.missed + 1).min(2) };
        let missing = self.missed >= 2;
        if missing == was_missing { return shared.lock().generation == g; }
        let no_route = missing && agent::no_route(url);
        step(app, g, |i| {
            i.comfy_found = !missing;
            i.no_route = no_route;
            i.comfy = match missing {
                true if no_route => Row::new(Step::Bad, NO_ROUTE),
                true => Row::new(Step::Bad, format!("No answer from {url}. {NO_ANSWER}")),
                false => Row::new(Step::Ok, url),
            };
        })
    }
}

fn panel_missing() -> bool { agent::bridge_status().is_some_and(|(_, panel)| panel == Some(false)) }

/// Once the panel has connected, closing its page doesn't take that back.
fn still_unconnected(before: bool, moved: bool, panel: Option<bool>) -> bool {
    match panel { Some(true) | None => false, Some(false) => before || moved }
}

fn needs_text(a: &AgentInfo) -> String {
    let name = if a.id == "claude" { "Claude Code" } else { &a.label };
    match a.needs.as_deref() {
        Some("start") => format!("{name} isn't running. Start it, then come back."),
        Some("address") => "Add its address in the Agent panel's settings in ComfyUI.".into(),
        Some("install") => format!("{name} isn't installed on this computer. Install it and sign in, then come back."),
        _ => format!("{name} isn't signed in on this computer. Sign in to it, then come back."),
    }
}

fn refresh_agents(app: &AppHandle, shared: &Shared) {
    let Some(mut agents) = shared.paths.list_agents() else { return };
    // The bridge only looks for a Claude login in the usual places; Claude knows.
    if let Some(c) = agents.iter_mut().find(|a| a.id == "claude") {
        if let Ok(yes) = shared.paths.signed_in() { (c.ready, c.needs) = (yes, (!yes).then(|| "login".into())); }
    }
    change(app, |i| {
        if note_is_done(i, &agents) { i.note = None; }
        i.agents = agents;
    });
}

/// What a pick still needed has been done since.
fn note_is_done(i: &Inner, now: &[AgentInfo]) -> bool {
    i.agents.iter().any(|a| !a.ready && i.note == Some(needs_text(a)) && now.iter().any(|n| n.id == a.id && n.ready))
}

/// People sign in to Claude Code elsewhere and come back, so look again while visible.
fn wait_for_claude(app: AppHandle) {
    std::thread::spawn(move || loop {
        std::thread::sleep(Duration::from_secs(3));
        let shared = app.state::<Shared>().inner().clone();
        let visible = app.get_webview_window("main").is_some_and(|w| w.is_visible().unwrap_or(false));
        let waiting = || { let i = shared.lock(); needs_claude(&i).then_some(i.generation) };
        let Some(before) = waiting().filter(|_| visible) else { continue };
        // Someone may have picked another agent while Claude answered.
        if shared.paths.signed_in() == Ok(true) && waiting() == Some(before) { begin(&app); }
    });
}

/// A login can end while everything runs, and then nothing the person asks for works.
/// Looks when the window opens and every two minutes.
fn watch_login(app: AppHandle) {
    std::thread::spawn(move || {
        let (mut looked, mut seen) = (Instant::now(), false);
        loop {
            std::thread::sleep(Duration::from_secs(3));
            let shared = app.state::<Shared>().inner().clone();
            let visible = app.get_webview_window("main").is_some_and(|w| w.is_visible().unwrap_or(false));
            let opened = !std::mem::replace(&mut seen, visible) && visible;
            let before = {
                let i = shared.lock();
                let elsewhere = login_matters_no_more(&i);
                if !elsewhere && !(works_with_claude(&i) && i.ai.step == Step::Ok && (opened || looked.elapsed().as_secs() >= 120)) { continue; }
                (i.generation, elsewhere)
            };
            if before.1 { change(&app, |i| if login_matters_no_more(i) { i.ai = Row::new(Step::Ok, ""); }); continue; }
            looked = Instant::now();
            // Twice, since Claude rewrites its login when it renews it.
            let gone = || shared.paths.signed_in() == Ok(false);
            if !gone() { continue; }
            std::thread::sleep(Duration::from_secs(3));
            if gone() { change(&app, |i| if i.generation == before.0 && works_with_claude(i) { i.ai = Row::new(Step::Bad, NO_CLAUDE); }); }
        }
    });
}

fn connected(i: &Inner) -> bool { i.agent.step == Step::Ok && i.comfy.step == Step::Ok }

/// Connected, with Claude doing the work.
fn works_with_claude(i: &Inner) -> bool { connected(i) && ai(i) == "claude" }

/// Claude's login ended while connected, and another agent was picked in the panel since.
fn login_matters_no_more(i: &Inner) -> bool { needs_claude(i) && connected(i) && ai(i) != "claude" }

/// The agent can also be changed in the panel, so keep up with it while visible.
fn follow_panel(app: AppHandle) {
    std::thread::spawn(move || loop {
        std::thread::sleep(Duration::from_secs(3));
        let shared = app.state::<Shared>().inner().clone();
        let visible = app.get_webview_window("main").is_some_and(|w| w.is_visible().unwrap_or(false));
        if !visible || !connected(&shared.lock()) { continue; }
        let now = agent::current_agent(&shared.token);
        if now.is_some() && now != shared.lock().in_use { change(&app, |i| i.in_use = now); }
    });
}

fn ask_pods(shared: &Shared, request: serde_json::Value) -> Result<serde_json::Value, String> {
    shared.pods.ask(|| shared.paths.pods(), request)
}

/// Keeps up with the pods: often while one is starting or the window is open, now and
/// then while one is in use, and not at all for someone who has none.
fn watch_pods(app: AppHandle) {
    std::thread::spawn(move || {
        let mut looked = None::<Instant>;
        let (events, coming) = std::sync::mpsc::channel();
        app.state::<Shared>().pods.on_event(events);
        let listener = app.clone();
        std::thread::spawn(move || for event in coming { take_log(&listener, &event); });
        let (mut following, mut read) = (None, None);
        loop {
            std::thread::sleep(Duration::from_secs(1));
            let shared = app.state::<Shared>().inner().clone();
            let visible = app.get_webview_window("main").is_some_and(|w| w.is_visible().unwrap_or(false));
            follow_log(&app, &shared, visible, &mut following, &mut read);
            let every = {
                let i = shared.lock();
                let moving = i.pods.waiting.is_some() || i.pods.list.iter().any(|p| p.state == "starting");
                if i.quitting || i.agent.step == Step::Busy || i.pods.checking || !i.pods.doing.is_empty() { None }
                else if moving { Some(4) }
                else if visible { Some(15) }
                else if i.settings.url.iter().chain(&i.settings.places).any(|u| pods::pod_id(u).is_some()) { Some(60) }
                else { None }
            };
            let due = every.is_some_and(|s| looked.is_none_or(|t| t.elapsed() >= Duration::from_secs(s)));
            if !due || !shared.paths.has_pods() { if following.is_none() { shared.pods.close_if_idle(); } continue; }
            look_at_pods(&app, &shared);
            looked = Some(Instant::now());
        }
    });
}

/// Follows the log of the pod that is starting, or whose details are open, and no other.
fn follow_log(app: &AppHandle, shared: &Shared, visible: bool, following: &mut Option<(String, Option<u32>)>, read: &mut Option<Instant>) {
    let (want, since, address) = {
        let mut i = shared.lock();
        if !visible { i.pods.details = None; }
        let open = i.pods.details.clone();
        let address = open.clone().filter(|d| d.starts_with("http"));
        let wait = i.pods.waiting.clone();
        // The details come first: someone is looking at them.
        let want = open.filter(|d| i.pods.get(d).is_some_and(Pod::up)).or(wait.as_ref().map(|w| w.pod.clone()));
        (want.clone(), wait.filter(|w| Some(&w.pod) == want.as_ref()).map(|w| w.since), address)
    };
    if let Some(url) = address.filter(|_| read.is_none_or(|t| t.elapsed().as_secs() >= 3)) {
        own_log(app, shared, &url);
        *read = Some(Instant::now());
    }
    let run = shared.pods.run();
    if want.as_ref() == following.as_ref().map(|(p, _)| p) && (want.is_none() || following.as_ref().is_some_and(|(_, r)| *r == run)) { return; }
    if let Some((old, _)) = following.take().filter(|(_, r)| r.is_some() && *r == run) { let _ = ask_pods(shared, json!({ "do": "unfollow", "pod": old })); }
    let Some(pod) = want else { return };
    shared.lock().pods.log.begin(Some(pod.clone()));
    let _ = app.emit("pod_log", json!({ "all": [] }));
    if ask_pods(shared, json!({ "do": "follow", "pod": pod, "since": since })).is_ok() { *following = Some((pod, shared.pods.run())); }
}

const NO_LOG: &str = "Runpod doesn't let this key read the pod's log.";

fn take_log(app: &AppHandle, event: &serde_json::Value) {
    let shared = app.state::<Shared>();
    let (new, shown, moved, refused) = {
        let mut i = shared.lock();
        let before = (i.pods.log.phase.clone(), i.pods.log.open, i.pods.log.refused);
        let new = i.pods.log.take(event);
        (new, i.pods.details.is_some() && i.pods.details == i.pods.log.pod, before != (i.pods.log.phase.clone(), i.pods.log.open, i.pods.log.refused), i.pods.log.refused)
    };
    if shown && !new.is_empty() { let _ = app.emit("pod_log", json!({ "more": new })); }
    if shown && refused { let _ = app.emit("pod_log", json!({ "note": NO_LOG })); }
    if moved { push(app); }
}

/// ComfyUI's own log, for a pod nobody gave a key for.
fn own_log(app: &AppHandle, shared: &Shared, url: &str) {
    let Ok(v) = ask_pods(shared, json!({ "do": "comfyui_log", "url": url })) else { return };
    let lines: std::collections::VecDeque<String> = v["lines"].as_array().into_iter().flatten().filter_map(|l| Some(l.as_str()?.to_owned())).collect();
    {
        let mut i = shared.lock();
        if i.pods.details.as_deref() != Some(url) || i.pods.log.lines == lines { return; }
        i.pods.log.begin(None);
        i.pods.log.lines = lines.clone();
    }
    let _ = app.emit("pod_log", json!({ "all": lines }));
}

/// Opens the log in the window, or closes it. Without a pod: the one that is starting.
#[tauri::command]
fn pod_details(app: AppHandle, id: Option<String>, open: Option<bool>) {
    let shared = app.state::<Shared>();
    let (id, name, note, lines) = {
        let mut i = shared.lock();
        let id = if open == Some(false) { None } else { id.or_else(|| i.pods.waiting.as_ref().map(|w| w.pod.clone())) };
        i.pods.details = id.clone();
        let Some(id) = id else { return };
        let same = i.pods.log.pod.as_deref() == Some(&id);
        let address = id.starts_with("http");
        let note = if address { Some("This is ComfyUI's own log. A Runpod key shows more: the pod's log while it starts, too.") }
            else if same && i.pods.log.refused { Some(NO_LOG) } else { None };
        let name = i.pods.get(&id).map_or_else(|| place_name(&id), |p| p.name.clone());
        (id, name, note, if same { i.pods.log.lines.clone() } else { Default::default() })
    };
    let _ = app.emit("pod_log", json!({ "id": id, "name": name, "note": note, "all": lines }));
}

fn look_at_pods(app: &AppHandle, shared: &Shared) {
    let Ok(key) = ask_pods(shared, json!({ "do": "key" })) else { return };
    let key = key["key"].as_str().map(str::to_owned);
    if key.as_deref() == Some("none") {
        let old = shared.lock().pods.key.clone();
        if old != key { change(app, |i| i.pods = Pods { key, key_note: i.pods.key_note.take(), ..Default::default() }); }
        return;
    }
    let list = ask_pods(shared, json!({ "do": "list" })).and_then(|v| serde_json::from_value::<Vec<Pod>>(v["pods"].clone()).map_err(|_| "refused".into()));
    let mut list = match list {
        Ok(l) => l,
        // The last list stays: a short network fault doesn't make the pods go away.
        Err(code) => return change(app, |i| { i.pods.key = key; i.pods.problem = Some(pods::problem(&code)); }),
    };
    // Only a pod itself knows its idle stop, so ask the one in use and the one on its way.
    let ids: Vec<String> = {
        let i = shared.lock();
        here(&i).and_then(pods::pod_id).map(str::to_owned).into_iter().chain(i.pods.waiting.as_ref().map(|w| w.pod.clone())).collect()
    };
    for p in list.iter_mut().filter(|p| ids.contains(&p.id) && p.state == "running") {
        if let Ok(v) = ask_pods(shared, json!({ "do": "get", "pod": p.id })) {
            if let Ok(now) = serde_json::from_value::<Pod>(v["pod"].clone()) { *p = Pod { asked: true, ..now }; }
        }
    }
    let (connect, stopped) = {
        let mut i = shared.lock();
        // Something was clicked meanwhile, and its answer is newer than this list.
        if !i.pods.doing.is_empty() || i.pods.checking { return; }
        let was_up = pod_here(&i).is_some_and(Pod::up);
        (i.pods.key, i.pods.problem) = (key, None);
        for p in &mut list {
            let Some(old) = i.pods.get(&p.id).cloned() else { continue };
            // A pod that was too busy to answer this time still stops as it said before.
            if p.state == "running" && old.state == "running" && p.idle_stop_minutes.is_none() { (p.idle_stop_minutes, p.asked) = (old.idle_stop_minutes, p.asked || old.asked); }
            // What went wrong before is no news once the pod has moved on.
            if p.state != old.state { i.pods.notes.remove(&p.id); }
        }
        i.pods.list = list;
        let stopped = was_up && !pod_here(&i).is_some_and(Pod::up);
        let waiting = i.pods.waiting.as_ref().map(|w| w.pod.clone());
        if waiting.as_ref().is_some_and(|w| !i.pods.get(w).is_some_and(Pod::up)) { i.pods.waiting = None; }
        fix_ports(&mut i);
        (i.pods.waiting.as_ref().and_then(|w| i.pods.get(&w.pod)).filter(|p| p.state == "running").and_then(|p| p.url.clone()), stopped)
    };
    push(app);
    if stopped { begin(app); }
    if let Some(url) = connect { if agent::comfy_answers(&url) { pod_is_up(app, shared, &url); } }
}

/// RunPod doesn't tell an older key which port a stopped pod uses, so it was added with
/// the usual one. Once it runs, the right one is known.
fn fix_ports(i: &mut Inner) {
    let known: Vec<_> = i.pods.list.iter().filter(|p| p.state == "running").filter_map(|p| Some((p.id.clone(), p.url.clone()?))).collect();
    for (id, url) in known.iter().filter(|(_, u)| u.contains("-8188.")) {
        let usual = format!("https://{id}-3000.proxy.runpod.net");
        for u in i.settings.places.iter_mut().chain(i.settings.url.iter_mut()).filter(|u| **u == usual) { *u = url.clone(); }
    }
}

/// ComfyUI answers on the pod that was started from here, so work there from now on.
fn pod_is_up(app: &AppHandle, shared: &Shared, url: &str) {
    {
        let mut i = shared.lock();
        let Some(pods::Wait { pod: id, .. }) = i.pods.waiting.take() else { return };
        // Another start, or another ComfyUI, was picked while this one was asked.
        if pods::pod_id(url) != Some(id.as_str()) { return; }
        if i.settings.url.as_deref() == Some(url) && i.child.is_some() { return; }
        // The agent is at work in another ComfyUI, perhaps in the middle of a reply.
        if is_ready(&i) {
            i.pods.notes.insert(id, Note::new(pods::READY));
            drop(i);
            return push(app);
        }
        i.settings.url = Some(url.to_owned());
    }
    shared.save();
    begin(app);
}

/// The pod a command is about: the one named, or the one in use.
fn which_pod(i: &Inner, id: Option<String>) -> Option<Pod> {
    match id { Some(id) => i.pods.get(&id).cloned(), None => pod_here(i).cloned() }
}

#[tauri::command]
fn start_pod(app: AppHandle, id: Option<String>) {
    let shared = app.state::<Shared>().inner().clone();
    let pod = {
        let mut i = shared.lock();
        let Some(pod) = which_pod(&i, id).filter(|p| p.can_start && !i.pods.doing.contains_key(&p.id)) else { return };
        i.pods.notes.remove(&pod.id);
        i.pods.doing.insert(pod.id.clone(), Doing::Starting);
        pod
    };
    push(&app);
    std::thread::spawn(move || {
        let since = pods::now_ms();
        let answer = ask_pods(&shared, json!({ "do": "start", "pod": pod.id }));
        if answer.is_ok() { shared.lock().pods.waiting = Some(pods::Wait { pod: pod.id.clone(), since }); }
        pod_done(&app, &shared, &pod, Doing::Starting, answer);
    });
}

/// Stops a pod, after asking when that would lose work.
#[tauri::command]
fn stop_pod(app: AppHandle, id: Option<String>, anyway: Option<bool>) {
    let shared = app.state::<Shared>().inner().clone();
    let (pod, sure) = {
        let mut i = shared.lock();
        let Some(pod) = which_pod(&i, id).filter(|p| p.can_stop && !i.pods.doing.contains_key(&p.id)) else { return };
        // Its ComfyUI hasn't been there yet, so nobody could give it work.
        let sure = anyway == Some(true) || pod.state != "running" || i.pods.waits_for(&pod.id);
        i.pods.notes.remove(&pod.id);
        i.pods.doing.insert(pod.id.clone(), Doing::Stopping);
        (pod, sure)
    };
    push(&app);
    std::thread::spawn(move || {
        if let Some(text) = (!sure).then(|| pods::question(&pod, pod.url.as_ref().and_then(|u| pods::loses(agent::comfy_jobs(u))))).flatten() {
            change(&app, |i| {
                i.pods.doing.remove(&pod.id);
                i.pods.notes.insert(pod.id.clone(), Note { ask: true, ..Note::new(text) });
            });
            return if shared.lock().leaving.is_none() { show_pods(&app) };
        }
        let answer = ask_pods(&shared, json!({ "do": "stop", "pod": pod.id }));
        pod_done(&app, &shared, &pod, Doing::Stopping, answer);
    });
}

fn pod_done(app: &AppHandle, shared: &Shared, pod: &Pod, doing: Doing, answer: Result<serde_json::Value, String>) {
    let here = pod_here(&shared.lock()).is_some_and(|p| p.id == pod.id);
    let (ok, leaving) = {
        let mut i = shared.lock();
        i.pods.doing.remove(&pod.id);
        let ok = answer.is_ok();
        match answer {
            Ok(v) => {
                if let Ok(now) = serde_json::from_value::<Pod>(v["pod"].clone()) { i.pods.put(now); }
                if doing == Doing::Stopping && i.pods.waits_for(&pod.id) { i.pods.waiting = None; }
            }
            Err(code) => {
                if matches!(code.as_str(), "no_gpu" | "no_room" | "account_limit") { i.pods.waiting = None; }
                i.pods.notes.insert(pod.id.clone(), pods::failed(&code, doing, pod));
            }
        }
        (ok, i.leaving.is_some())
    };
    push(app);
    if ok && doing == Doing::Stopping {
        if leaving { return leave(app); }
        // The agent has nothing left to work in.
        if here { begin(app); }
    } else if !ok && !leaving { show_pods(app); }
}

/// Opens the window where the pods are, for an answer or a problem that came from the menu.
fn show_pods(app: &AppHandle) {
    if app.get_webview_window("main").is_some_and(|w| w.is_visible().unwrap_or(false)) { return; }
    let _ = app.emit("open", "places");
    let h = app.clone();
    let _ = app.run_on_main_thread(move || show(&h));
}

/// "Keep running", in answer to a question about stopping.
#[tauri::command]
fn keep_pod(app: AppHandle, id: String) { change(&app, |i| { i.pods.notes.remove(&id); }); }

#[tauri::command]
fn add_pod(app: AppHandle, id: String) {
    change(&app, |i| {
        let Some(url) = i.pods.get(&id).and_then(|p| p.url.clone()) else { return };
        if !i.settings.places.contains(&url) { i.settings.places.push(url); }
    });
    app.state::<Shared>().save();
}

/// Checks a Runpod key and hands it to the bridge's store. The app keeps no copy.
#[tauri::command]
async fn save_pod_key(app: AppHandle, key: String) -> bool { change_key(app, json!({ "do": "save_key", "key": key })).await }

#[tauri::command]
async fn remove_pod_key(app: AppHandle) -> bool { change_key(app, json!({ "do": "remove_key" })).await }

async fn change_key(app: AppHandle, request: serde_json::Value) -> bool {
    change(&app, |i| { i.pods.checking = true; i.pods.key_note = None; });
    let shared = app.state::<Shared>().inner().clone();
    let answer = tauri::async_runtime::spawn_blocking(move || ask_pods(&shared, request)).await.unwrap_or_else(|_| Err("refused".into()));
    let ok = answer.is_ok();
    change(&app, |i| {
        i.pods.checking = false;
        match answer {
            Ok(v) => {
                let list: Vec<Pod> = serde_json::from_value(v["pods"].clone()).unwrap_or_default();
                let key = v["key"].as_str().map(str::to_owned);
                let key_note = (key.as_deref() == Some("saved")).then(|| match list.len() {
                    0 => "Key works. There are no pods on this account yet.".into(),
                    1 => "Key works. 1 pod found.".into(),
                    n => format!("Key works. {n} pods found."),
                });
                i.pods = Pods { key, list, key_note, ..Default::default() };
            }
            Err(code) => i.pods.key_note = Some(pods::problem(&code).into()),
        }
    });
    ok
}

#[tauri::command]
fn open_runpod(app: AppHandle) { open(&app, pods::SITE); }

#[tauri::command]
fn open_pod_keys(app: AppHandle) { open(&app, pods::KEYS); }

/// Looks for a new agent and a new app for as long as the app runs. The agent is
/// only downloaded here: swapping it in restarts it, so that waits until it is idle,
/// a click or the next start.
fn watch_for_updates(app: AppHandle) {
    std::thread::spawn(move || loop {
        let shared = app.state::<Shared>().inner().clone();
        let p = &shared.paths;
        if let Some(version) = p.version() {
            let _one = shared.download.lock().unwrap_or_else(|e| e.into_inner());
            let refused = shared.lock().settings.refused.clone();
            let have = p.waiting().unwrap_or(version);
            if let Some(v) = p.newer(&have, refused.as_deref()) {
                let _ = p.download(&v, |_| !shared.lock().quitting);
            }
            if let Some(v) = p.waiting() { change(&app, |i| i.agent_update = Some(v)); }
        }
        if !cfg!(debug_assertions) {
            if let Ok(updater) = updater(&app).build() {
                if let Ok(Some(u)) = tauri::async_runtime::block_on(updater.check()) {
                    change(&app, |i| i.update = Some(u.version.clone()));
                }
            }
        }
        std::thread::sleep(UPDATE_CHECK);
    });
}

/// `comfyui-mcp://start?url=…`, from the panel's Connect button. Any web page can
/// send one, so it only fills in an address that's new here; the person accepts it.
fn open_link(app: &AppHandle, links: &[url::Url]) {
    let offered = links.iter().filter(|l| l.scheme() == "comfyui-mcp")
        .find_map(|l| l.query_pairs().find(|(k, _)| k == "url").and_then(|(_, v)| agent::clean_url(&v)));
    change(app, |i| {
        let Some(url) = offered else { return };
        let here = i.settings.url.as_deref().or(i.settings.local.as_deref()).unwrap_or("http://127.0.0.1:8188");
        i.offered = (url != here && !agent::same_local(&url, here)).then_some(url);
    });
    show(app);
    let stopped = app.state::<Shared>().lock().agent.step == Step::Bad;
    if stopped { begin(app); }
}

#[tauri::command]
fn get_state(app: AppHandle) -> View { view(&app) }

#[tauri::command]
fn retry(app: AppHandle) { begin(&app); }

#[tauri::command]
fn connect(app: AppHandle, url: String) -> bool {
    match agent::clean_url(&url) {
        Some(u) => {
            let shared = app.state::<Shared>();
            {
                let mut i = shared.lock();
                leaves_pod(&mut i, &u);
                // Keep it even if it isn't answering yet.
                if !agent::is_local(&u) && !i.settings.places.contains(&u) { i.settings.places.push(u.clone()); }
                i.settings.url = Some(u);
                i.offered = None;
            }
            shared.save();
            begin(&app);
            true
        }
        None => false,
    }
}

/// Another ComfyUI was picked. A pod left behind goes on costing money, so say so next
/// to its Stop button, and don't move back to one that was still starting.
fn leaves_pod(i: &mut Inner, url: &str) {
    if pods::pod_id(url).is_none_or(|id| !i.pods.waits_for(id)) { i.pods.waiting = None; }
    if let Some(p) = pod_here(i).filter(|p| p.up() && pods::pod_id(url) != Some(&p.id)).cloned() {
        i.pods.notes.insert(p.id.clone(), Note::new(pods::still_running(&p)));
    }
    if let Some(id) = pods::pod_id(url) { i.pods.notes.remove(id); }
}

#[tauri::command]
fn use_local(app: AppHandle) {
    let shared = app.state::<Shared>();
    { let mut i = shared.lock(); leaves_pod(&mut i, ""); i.settings.url = None; i.offered = None; }
    shared.save();
    begin(&app);
}

#[tauri::command]
fn forget(app: AppHandle, url: String) {
    change(&app, |i| i.settings.places.retain(|p| *p != url));
    app.state::<Shared>().save();
}

#[tauri::command]
fn add_panel(app: AppHandle) {
    let shared = app.state::<Shared>().inner().clone();
    let (url, g) = {
        let mut i = shared.lock();
        let Some(url) = i.need_panel.take() else { return };
        i.settings.url = Some(url.clone());
        i.adding_panel = true;
        i.panel_added = Some(url.clone());
        i.comfy = Row::new(Step::Busy, ADDING);
        (url, i.generation)
    };
    std::thread::spawn(move || {
        match agent::add_panel(&url, |text| step(&app, g, |i| i.comfy = Row::new(Step::Busy, text))) {
            Ok(()) => { if shared.lock().generation == g { begin(&app); } }
            Err(e) => {
                // It loaded, but not a panel that works: stay here until "Check again".
                let wrong = matches!(agent::check_comfy(&url), Comfy::Ready);
                step(&app, g, |i| { i.comfy = Row::new(Step::Bad, e); i.adding_panel = wrong; });
            }
        }
    });
}

#[tauri::command]
fn look_for_agents(app: AppHandle) {
    std::thread::spawn(move || {
        let shared = app.state::<Shared>().inner().clone();
        if shared.lock().agent.step == Step::Ok { refresh_agents(&app, &shared); }
    });
}

#[tauri::command]
fn choose_agent(app: AppHandle, id: String) {
    std::thread::spawn(move || {
        let shared = app.state::<Shared>().inner().clone();
        let (info, running) = {
            let i = shared.lock();
            (i.agents.iter().find(|a| a.id == id).cloned(), is_ready(&i))
        };
        let Some(info) = info else { return };
        change(&app, |i| i.note = None);
        if !info.ready {
            match info.needs.as_deref() {
                Some("key") if running => return open_keys(app),
                Some("key") => {}
                _ => return change(&app, |i| i.note = Some(needs_text(&info))),
            }
        }
        use_agent(&app, &shared, &id, running);
    });
}

fn use_agent(app: &AppHandle, shared: &Shared, id: &str, running: bool) {
    let live = if running { agent::choose_agent(&shared.token, id) } else { None };
    if running && live.is_none() && shared.lock().child.is_none() {
        return change(app, |i| i.note = Some(format!("{NAME} was started outside this app. Change its agent in ComfyUI.")));
    }
    let now = || std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(1, |d| d.as_millis() as u64);
    change(app, |i| { i.settings.ai = Some((id.to_owned(), live.unwrap_or_else(now))); i.in_use = live.map(|_| id.to_owned()); });
    shared.save();
    if live.is_none() { begin(app); }
}

/// Opens a page or file with whatever the person uses for it.
fn open(app: &AppHandle, target: &str) {
    #[cfg(target_os = "linux")]
    if linux::open(target) { return; }
    let _ = if target.contains("://") { app.opener().open_url(target, None::<&str>) } else { app.opener().open_path(target, None::<&str>) };
}

#[tauri::command]
fn open_network_settings(app: AppHandle) {
    open(&app, "x-apple.systempreferences:com.apple.settings.PrivacySecurity.extension?Privacy_LocalNetwork");
}

#[tauri::command]
fn open_claude_setup(app: AppHandle) {
    open(&app, "https://code.claude.com/docs/en/quickstart");
}

#[tauri::command]
fn open_keys(app: AppHandle) {
    open(&app, &agent::keys_page(&app.state::<Shared>().token));
}

/// Opens ComfyUI in the browser, with its Agent panel. A remote one over https opens
/// through its pairing link, which does nothing more in a browser that is paired already.
#[tauri::command]
fn open_comfy(app: AppHandle) {
    std::thread::spawn(move || {
        let shared = app.state::<Shared>().inner().clone();
        let Some(url) = here(&shared.lock()).map(str::to_owned) else { return };
        // This page has the panel. The one that pairs a browser is followed by the ready card.
        if !needs_pairing(&shared.lock()) { change(&app, |i| i.panel_added = None); }
        let open = |address: &str| open(&app, &agent::opening_panel(address));
        let Some(origin) = agent::pairing_origin(&url) else { return open(&url) };
        // The bridge makes the key when it first reaches that ComfyUI.
        let started = Instant::now();
        let mut link = agent::pairing_link(&url);
        while link.is_none() && started.elapsed() < Duration::from_secs(8) && is_ready(&shared.lock()) {
            std::thread::sleep(Duration::from_millis(400));
            link = agent::pairing_link(&url);
        }
        let Some(link) = link else { return open(&url) };
        open(&link);
        change(&app, |i| if !i.settings.paired.contains(&origin) { i.settings.paired.push(origin); });
        shared.save();
    });
}

#[tauri::command]
fn set_autostart(app: AppHandle, on: bool) {
    let a = app.autolaunch();
    // macOS runs an app that was never moved out of Downloads from a place that is
    // gone after a restart.
    let moved = cfg!(target_os = "macos") && std::env::current_exe().is_ok_and(|p| p.to_string_lossy().contains("/AppTranslocation/"));
    let note = (on && moved).then_some("Quit, move the app to Applications, and open it there.");
    if note.is_none() { let _ = if on { a.enable() } else { a.disable() }; }
    // Show what actually happened, in the menu as well as the window.
    let _ = app.state::<LoginItem>().0.set_checked(a.is_enabled().unwrap_or(false));
    change(&app, |i| i.login_note = note);
}

/// Folds the window away. The agent keeps running, and the icon shows how it is.
#[tauri::command]
fn hide(app: AppHandle) {
    // Folding the window away is not an answer to "quit?", so that question is gone.
    if app.state::<Shared>().lock().leaving.take().is_some() { push(&app); }
    if let Some(w) = app.get_webview_window("main") { let _ = w.hide(); }
}

#[tauri::command]
fn show_log(app: AppHandle) {
    let log = app.state::<Shared>().paths.log();
    open(&app, &log.to_string_lossy());
}

/// Quits, unless a pod in the list would go on costing money unnoticed.
#[tauri::command]
fn quit(app: AppHandle) {
    let first = {
        let shared = app.state::<Shared>();
        let mut i = shared.lock();
        let first = i.leaving.is_none();
        i.leaving = pod_left_on(&i);
        if i.leaving.is_none() { drop(i); return app.exit(0); }
        first
    };
    push(&app);
    // Asking to quit twice means it.
    if !first { return app.exit(0); }
    let _ = app.emit("open", "home");
    show(&app);
}

/// A running pod from the list, the one in use first.
fn pod_left_on(i: &Inner) -> Option<String> {
    let listed = |p: &&Pod| i.settings.places.iter().chain(&i.settings.url).any(|u| pods::pod_id(u) == Some(&p.id));
    pod_here(i).into_iter().chain(i.pods.list.iter().filter(listed)).find(|p| p.up()).map(|p| p.id.clone())
}

/// A pod was stopped on the way out. Quits, or goes on to the next one.
fn leave(app: &AppHandle) {
    let next = { let shared = app.state::<Shared>(); let mut i = shared.lock(); i.leaving = pod_left_on(&i); i.leaving.is_some() };
    if next { push(app); } else { app.exit(0); }
}

#[tauri::command]
fn stop_and_quit(app: AppHandle) {
    let (id, asked) = {
        let shared = app.state::<Shared>();
        let i = shared.lock();
        let Some(id) = i.leaving.clone() else { return };
        let asked = i.pods.notes.get(&id).is_some_and(|n| n.ask);
        (id, asked)
    };
    stop_pod(app, Some(id), Some(asked));
}

#[tauri::command]
fn quit_anyway(app: AppHandle) { app.exit(0); }

/// One update for the person, whichever part is new. A waiting agent is swapped
/// in when the flow starts again, so an app update brings it along.
#[tauri::command]
async fn install_update(app: AppHandle) {
    let new_app = {
        let shared = app.state::<Shared>();
        let mut i = shared.lock();
        if i.updating { return; }
        i.update_error = None;
        i.updating = i.update.is_some();
        i.updating
    };
    if !new_app { begin(&app); return; }
    push(&app);
    let error = match replace_app(&app).await {
        Ok(true) => {
            stop_for_update(&app);
            #[cfg(target_os = "linux")]
            {
                let handle = app.clone();
                let (done, wait) = std::sync::mpsc::channel::<()>();
                let _ = app.run_on_main_thread(move || { linux::restart(&handle); drop(done); });
                let _ = wait.recv();
            }
            app.restart();
        }
        Ok(false) => None,
        Err(e) => {
            let p = &app.state::<Shared>().paths;
            p.app_update_settled();
            p.note(&format!("The app update didn't install: {e}"));
            Some(update_error(&e))
        }
    };
    let start = update_ended(&mut app.state::<Shared>().lock(), error);
    #[cfg(windows)]
    if let Some(tray) = app.tray_by_id("main") { let _ = tray.set_visible(true); }
    push(&app);
    if start { begin(&app); }
}

/// How long a Windows installer has to prove it wasn't stopped, before the app closes.
/// It asks a running app to close itself, so waiting costs nothing when all is well.
#[cfg(windows)]
const INSTALLER_WATCH: Duration = Duration::from_secs(5);
const BLOCKED: &str = "Windows or your antivirus may have blocked the update.";

fn update_error(e: &tauri_plugin_updater::Error) -> &'static str {
    // Only the Windows installer's own start and early end are reported this way.
    if matches!(e, tauri_plugin_updater::Error::Io(e) if e.kind() == std::io::ErrorKind::ConnectionAborted) { return BLOCKED; }
    // A Mac app opened from the disk image or from Downloads runs from a read-only
    // place, where no number of tries will replace it.
    let read_only = matches!(e, tauri_plugin_updater::Error::Io(e) if e.kind() == std::io::ErrorKind::ReadOnlyFilesystem);
    if read_only && cfg!(target_os = "macos") { "Quit, move the app to Applications, and open it there." } else { "The update didn't install." }
}

/// The app stays as it is: there was no update after all, or it didn't install.
/// True when the agent has to start again.
fn update_ended(i: &mut Inner, error: Option<&'static str>) -> bool {
    i.updating = false;
    if error.is_none() { i.update = None; }
    i.update_error = error;
    // On Windows the agent may already have stopped to let the installer in.
    let stopped = std::mem::take(&mut i.quitting);
    // An app that can't be replaced doesn't hold back the agent's own update.
    stopped || i.agent_update.is_some()
}

/// A connection that goes quiet has to fail, or "Updating…" would never end.
fn updater(app: &AppHandle) -> tauri_plugin_updater::UpdaterBuilder {
    app.updater_builder().configure_client(|c| c.connect_timeout(Duration::from_secs(20)).read_timeout(Duration::from_secs(60)))
}

/// Downloads the new app and puts it in place. False when there is none after all.
async fn replace_app(app: &AppHandle) -> tauri_plugin_updater::Result<bool> {
    let Some(u) = updater(app).build()?.check().await? else { return Ok(false) };
    let bytes = u.download(|_, _| {}, || {}).await?; // checks the signature
    app.state::<Shared>().paths.app_update_started(&u.version);
    #[cfg(windows)]
    run_installer(app, &bytes, &u.version)?;
    #[cfg(not(windows))]
    u.install(&bytes)?;
    Ok(true)
}

/// Starts the installer and ends this process, or returns why it couldn't. The updater
/// plugin ends the process as soon as the installer starts, so an antivirus that stops
/// it a moment later would leave the person with no app and no word about it.
#[cfg(windows)]
fn run_installer(app: &AppHandle, bytes: &[u8], version: &str) -> std::io::Result<()> {
    let refused = |why: String| std::io::Error::new(std::io::ErrorKind::ConnectionAborted, why);
    let shared = app.state::<Shared>().inner().clone();
    let file = shared.paths.installer();
    std::fs::write(&file, bytes)?;
    // A way back, in case the installer is stopped after this process is gone. The
    // installer closes the app within moments, so this has to be ready before it starts.
    let product = app.config().product_name.clone().unwrap_or_default();
    if let Err(e) = shared.paths.copy_app().and_then(|_| shared.paths.watch_installer(version, &product)) {
        shared.paths.note(&format!("No way back if this app update is stopped: {e}"));
    }
    // The installer replaces files the agent is running, so it stops first.
    stop_for_update(app);
    if let Some(tray) = app.tray_by_id("main") { let _ = tray.set_visible(false); }
    // Passive, over the installed version, then open the app again.
    let mut installer = std::process::Command::new(&file).args(["/P", "/UPDATE", "/R"]).spawn()
        .map_err(|e| refused(format!("the installer didn't start: {e}")))?;
    shared.paths.installer_started(installer.id());
    let started = Instant::now();
    while started.elapsed() < INSTALLER_WATCH {
        if let Some(status) = installer.try_wait()? { return Err(refused(format!("the installer stopped early ({status})"))); }
        std::thread::sleep(Duration::from_millis(100));
    }
    std::process::exit(0);
}

/// Also waits for a download of the agent to give up: it runs on the bundled Node,
/// which the Windows installer can't replace while it's in use.
fn stop_for_update(app: &AppHandle) {
    shut_down(app);
    drop(app.state::<Shared>().download.lock());
}

fn shut_down(app: &AppHandle) {
    let child = {
        let shared = app.state::<Shared>();
        let mut i = shared.lock();
        i.quitting = true;
        i.generation += 1;
        i.child.take()
    };
    if let Some(c) = child { agent::stop(c); }
    app.state::<Shared>().pods.closed(|| ());
}

/// Opens the window against the menu-bar or taskbar icon, whichever edge it is on.
fn show(app: &AppHandle) {
    let Some(w) = app.get_webview_window("main") else { return };
    let rect = app.tray_by_id("main").and_then(|t| t.rect().ok().flatten()).or(app.state::<Shared>().lock().tray);
    if let (Some(r), Ok(size)) = (rect, w.outer_size()) {
        let scale = w.scale_factor().unwrap_or(1.0);
        let (at, icon) = (r.position.to_physical::<f64>(scale), r.size.to_physical::<f64>(scale));
        let monitor = w.available_monitors().ok().and_then(|all| all.into_iter().find(|m| {
            let (p, s) = (m.position(), m.size());
            at.x >= p.x as f64 && at.x < p.x as f64 + s.width as f64 && at.y >= p.y as f64 && at.y < p.y as f64 + s.height as f64
        }));
        if let Some(m) = monitor {
            let (left, top) = (m.position().x as f64, m.position().y as f64);
            let (right, bottom) = (left + m.size().width as f64, top + m.size().height as f64);
            let (gap, width, height) = (8.0 * scale, size.width as f64, size.height as f64);
            let x = (at.x + icon.width / 2.0 - width / 2.0).clamp(left + gap, (right - width - gap).max(left + gap));
            let y = if at.y < (top + bottom) / 2.0 { at.y + icon.height + gap / 2.0 } else { at.y - height - gap };
            let _ = w.set_position(PhysicalPosition::new(x, y));
        }
    }
    let _ = w.show();
    let _ = w.set_focus();
}

fn main() {
    #[cfg(target_os = "linux")]
    linux::keep_handles_private();
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _, _| show(app)))
        .plugin(tauri_plugin_autostart::init(tauri_plugin_autostart::MacosLauncher::LaunchAgent, Some(vec!["--hidden"])))
        .plugin(tauri_plugin_deep_link::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .invoke_handler(tauri::generate_handler![get_state, retry, connect, use_local, forget, add_panel, open_claude_setup,
            look_for_agents, choose_agent, open_keys, open_network_settings, open_comfy, set_autostart, install_update, show_log, hide, quit,
            start_pod, stop_pod, keep_pod, pod_details, add_pod, save_pod_key, remove_pod_key, open_runpod, open_pod_keys, stop_and_quit, quit_anyway])
        .setup(|app| {
            #[cfg(target_os = "macos")]
            app.set_activation_policy(tauri::ActivationPolicy::Accessory);
            let data = match std::env::var_os("COMFYUI_MCP_DESKTOP_DIR") {
                Some(d) => d.into(),
                None => app.path().app_local_data_dir()?,
            };
            std::fs::create_dir_all(&data)?;
            let name = if cfg!(windows) { "comfyui-mcp-node.exe" } else { "comfyui-mcp-node" };
            let node = std::env::current_exe()?.parent().ok_or("no app folder")?.join(name);
            let npm = app.path().resource_dir()?.join("npm");
            let settings = std::fs::read(data.join("settings.json")).ok()
                .and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default();
            let mut random = [0u8; 24];
            getrandom::fill(&mut random).map_err(|e| e.to_string())?;
            let token = random.iter().map(|b| format!("{b:02x}")).collect::<String>();
            let paths = Paths { node, npm, data };
            // An installer that was stopped after the app closed is only noticed here.
            let unfinished = paths.app_update_unfinished(&app.package_info().version.to_string());
            if let Some(v) = &unfinished { paths.note(&format!("The app update to {v} didn't finish")); }
            let inner = Inner {
                update_error: unfinished.is_some().then_some(if cfg!(windows) { BLOCKED } else { "The update didn't install." }),
                update: unfinished,
                settings,
                agent: Row::new(Step::Busy, "Checking…"),
                ai: Row::new(Step::Wait, "Next"),
                comfy: Row::new(Step::Wait, "Next"),
                ..Default::default()
            };
            app.manage::<Shared>(Arc::new(App { inner: Mutex::new(inner), token, download: Mutex::new(()), pods: Default::default(), paths }));

            // Linux trays don't report clicks or a position, so it gets a normal window there.
            let popover = !cfg!(target_os = "linux");
            let window = WebviewWindowBuilder::new(app, "main", WebviewUrl::default())
                .title("ComfyUI MCP").inner_size(WIDTH, HEIGHT).resizable(false).maximizable(false)
                .decorations(!popover).skip_taskbar(popover).always_on_top(popover).visible(false).build()?;
            let handle = app.handle().clone();
            window.clone().on_window_event(move |e| match e {
                WindowEvent::CloseRequested { api, .. } => { api.prevent_close(); let _ = window.hide(); }
                // Once set up it behaves like a menu; during setup it stays put.
                WindowEvent::Focused(false) if popover && is_ready(&handle.state::<Shared>().lock()) => {
                    // Moving between the window and the page in it also reports this.
                    let (window, app) = (window.clone(), handle.clone());
                    std::thread::spawn(move || {
                        std::thread::sleep(Duration::from_millis(150));
                        if !window.is_focused().unwrap_or(false) { hide(app); }
                    });
                }
                _ => {}
            });

            let item = |id: &str, text: &str| MenuItem::with_id(app, id, text, true, None::<&str>);
            let on = app.autolaunch().is_enabled().unwrap_or(false);
            let login = CheckMenuItem::with_id(app, "login", "Start when I log in", true, on, None::<&str>)?;
            let line = || PredefinedMenuItem::separator(app);
            let menu = Menu::with_items(app, &[
                &item("comfy", "Open ComfyUI")?, &item("show", "Show status")?, &line()?,
                &login, &item("restart", "Restart")?, &item("log", "Show log")?, &line()?,
                &item("quit", "Quit ComfyUI MCP")?,
            ])?;
            app.manage(LoginItem(login));
            app.manage(PodItem { menu: menu.clone(), item: item("pod", "")?, shown: Mutex::new(None) });
            let icon = tray_icon("busy")?;
            TrayIconBuilder::with_id("main").icon(icon)
                .menu(&menu).show_menu_on_left_click(false)
                .on_menu_event(|app, e| match e.id.as_ref() {
                    "show" => show(app),
                    "comfy" => open_comfy(app.clone()),
                    "login" => {
                        let on = app.autolaunch().is_enabled().unwrap_or(false);
                        set_autostart(app.clone(), !on);
                        if app.state::<Shared>().lock().login_note.is_some() { show(app); let _ = app.emit("open", "settings"); }
                    }
                    "restart" => begin(app),
                    "log" => show_log(app.clone()),
                    "pod" => {
                        let stop = pod_here(&app.state::<Shared>().lock()).is_some_and(|p| p.can_stop);
                        if stop { stop_pod(app.clone(), None, None) } else { start_pod(app.clone(), None) }
                    }
                    "quit" => quit(app.clone()),
                    _ => {}
                })
                .on_tray_icon_event(|tray, e| {
                    if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, rect, .. } = e {
                        let app = tray.app_handle();
                        app.state::<Shared>().lock().tray = Some(rect);
                        match app.get_webview_window("main") {
                            Some(w) if w.is_visible().unwrap_or(false) => { let _ = w.hide(); }
                            _ => show(app),
                        }
                    }
                })
                .build(app)?;

            if !std::env::args().any(|a| a == "--hidden") {
                // The icon has no position until the menu bar has drawn it.
                let handle = app.handle().clone();
                std::thread::spawn(move || {
                    std::thread::sleep(Duration::from_millis(500));
                    let h = handle.clone();
                    let _ = handle.run_on_main_thread(move || show(&h));
                });
            }
            let handle = app.handle().clone();
            app.deep_link().on_open_url(move |e| open_link(&handle, &e.urls()));
            if let Ok(Some(links)) = app.deep_link().get_current() { open_link(app.handle(), &links); }
            #[cfg(target_os = "linux")]
            {
                let (app, data) = (app.handle().clone(), app.path().data_dir()?);
                std::thread::spawn(move || if let Err(e) = linux::register_link(&data) {
                    app.state::<Shared>().paths.note(&format!("The panel's Connect button can't open this app: {e}"));
                });
            }
            begin(app.handle());
            watch_for_updates(app.handle().clone());
            #[cfg(windows)]
            {
                let app = app.handle().clone();
                // Whatever watched the last installer runs from that copy for a few seconds more.
                std::thread::spawn(move || { std::thread::sleep(Duration::from_secs(60)); app.state::<Shared>().paths.forget_app_copy(); });
            }
            follow_panel(app.handle().clone());
            wait_for_claude(app.handle().clone());
            watch_login(app.handle().clone());
            watch_pods(app.handle().clone());
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("could not start ComfyUI MCP");
    app.run(|app, e| match e {
        tauri::RunEvent::Exit => shut_down(app),
        // Opening an app that already runs starts nothing new on a Mac.
        #[cfg(target_os = "macos")]
        tauri::RunEvent::Reopen { .. } => show(app),
        _ => {}
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_failed_update_can_be_tried_again() {
        let mut i = Inner { update: Some("2.0.0".into()), updating: true, ..Default::default() };
        assert_eq!(update_button(&i), Some("Updating…"));
        assert!(!update_ended(&mut i, Some("no"))); // the agent never stopped
        assert_eq!(update_button(&i), Some("Try again"));
        i.update_error = None;
        i.updating = true;
        assert!(!update_ended(&mut i, None)); // the release was taken back
        assert_eq!(update_button(&i), None);
    }

    #[test]
    fn a_refused_installer_brings_the_agent_back() {
        let mut i = Inner { update: Some("2.0.0".into()), updating: true, quitting: true, ..Default::default() };
        assert!(update_ended(&mut i, Some("no")));
        assert!(!i.quitting);
    }

    #[test]
    fn a_failed_app_update_lets_the_agent_update() {
        let mut i = Inner { update: Some("2.0.0".into()), agent_update: Some("1.3.0".into()), updating: true, ..Default::default() };
        assert!(update_ended(&mut i, Some("no")));
    }

    fn running(url: &str) -> Inner {
        let ok = || Row::new(Step::Ok, "");
        let settings = Settings { url: Some(url.into()), set_up: true, ..Default::default() };
        Inner { agent: ok(), ai: ok(), comfy: ok(), settings, ..Default::default() }
    }

    #[test]
    fn a_remote_https_comfyui_asks_for_pairing_until_it_was_opened_from_here() {
        assert_eq!(status(&running("http://192.168.1.20:8188")).0, "ok");
        let mut i = running("https://pod.example.com/");
        assert_eq!((status(&i).0, home(&i).title.as_str()), ("action", "Pair your browser"));
        i.settings.paired.push("https://pod.example.com".into());
        assert_eq!(status(&i).0, "ok");
        // The browser may have forgotten it since.
        let again = home(&i);
        assert!(again.lead.starts_with(WHERE) && again.lead.contains("pairs the browser") && again.action == act("open_comfy", "Open ComfyUI"));
        i.settings.url = Some("https://other.example.com".into());
        assert_eq!(status(&i).0, "action");
    }

    #[test]
    fn ready_only_once_the_panel_has_connected() {
        for (url, word) in [("http://127.0.0.1:8188", "Connect"), ("https://pod.example.com", "pairs")] {
            let mut i = running(url);
            i.settings.paired.push("https://pod.example.com".into());
            i.unconnected = true;
            let c = home(&i);
            assert_eq!((status(&i), c.title.as_str(), c.action), (("busy", "Waiting"), "Waiting for ComfyUI to connect", act("open_comfy", "Open ComfyUI")));
            assert!(c.lead.contains(word));
            i.unconnected = false;
            assert_eq!((status(&i).0, home(&i).title), ("ok", format!("{NAME} is ready")));
        }
        // Closing the page keeps it ready, moving to another ComfyUI doesn't.
        assert!(!still_unconnected(false, false, Some(false)) && still_unconnected(false, true, Some(false)));
        assert!(still_unconnected(true, false, Some(false)) && !still_unconnected(true, false, Some(true)));
        // A bridge that doesn't say it must not look stuck.
        assert!(!still_unconnected(true, true, None));
    }

    #[test]
    fn a_pod_that_does_not_answer_may_have_to_be_started() {
        let mut i = running("https://abc123-3000.proxy.runpod.net");
        i.comfy = Row::new(Step::Bad, format!("No answer. {NO_ANSWER}"));
        i.pods.key = Some("none".into());
        let c = home(&i);
        assert_eq!((status(&i).0, c.title.as_str(), c.action), ("action", "Your pod isn't answering", act("open_runpod", "Open Runpod")));
        assert!(c.lead.contains("Start it on Runpod's website") && c.link.is_some());
        // Runpod says it runs, so starting it is no advice.
        i.pods.list = vec![Pod { id: "abc123".into(), state: "running".into(), ..Default::default() }];
        let c = home(&i);
        assert_eq!((c.title.as_str(), c.action), ("Your pod isn't answering", act("retry", "Check again")));
        assert!(!c.lead.contains("Start it"));
        // Any other ComfyUI, and a pod whose ComfyUI only lacks the panel, read as before.
        i.comfy_found = true;
        assert_eq!(home(&i).title, "The panel wasn't added");
        i.comfy_found = false;
        i.settings.url = Some("http://192.168.1.20:8188".into());
        assert_eq!(home(&i).title, "Can't find ComfyUI");
    }

    #[test]
    fn a_login_that_ends_while_connected_is_not_green() {
        let mut i = running("http://127.0.0.1:8188");
        assert!(works_with_claude(&i));
        i.ai = Row::new(Step::Bad, NO_CLAUDE);
        assert_eq!((status(&i).0, home(&i).title.as_str()), ("action", "Claude Code isn't signed in"));
        assert!(!login_matters_no_more(&i));
        i.in_use = Some("codex".into());
        assert!(login_matters_no_more(&i) && !works_with_claude(&i));
        // Before ComfyUI is connected, picking another agent starts over by itself.
        i.comfy = Row::default();
        assert!(!login_matters_no_more(&i));
    }

    #[test]
    fn a_missing_key_is_not_green() {
        let mut i = running("http://127.0.0.1:8188");
        i.agents = vec![AgentInfo { id: "claude".into(), label: "Claude".into(), ready: false, needs: Some("key".into()) }];
        assert_eq!(status(&i).0, "action");
    }

    #[test]
    fn a_local_server_without_a_model_is_not_ready() {
        let mut i = running("http://127.0.0.1:8188");
        i.settings.ai = Some(("ollama".into(), 0));
        i.agents = vec![AgentInfo { id: "ollama".into(), label: "Ollama".into(), ready: true, needs: Some("model".into()) }];
        let c = home(&i);
        assert_eq!((status(&i).0, c.title.as_str()), ("action", "Ollama needs a model"));
        assert_eq!(c.action, act("open_comfy", "Open ComfyUI"));
        i.agents[0].needs = None;
        assert_eq!((status(&i).0, home(&i).title), ("ok", format!("{NAME} is ready")));
    }

    #[test]
    fn without_a_claude_login_the_app_points_elsewhere_and_starts_no_sign_in() {
        let mut i = running("http://127.0.0.1:8188");
        (i.ai, i.comfy) = (Row::new(Step::Bad, NO_CLAUDE), Row::default());
        let c = home(&i);
        assert_eq!((status(&i).0, c.title.as_str()), ("action", "Claude Code isn't signed in"));
        assert_eq!([c.action, c.second, c.link].map(|a| a.unwrap().0), ["retry", "tab:agents", "open_claude_setup"]);
        // Another problem with Claude isn't about signing in, so don't wait for that.
        i.ai.text = "Claude wasn't included in the install.".into();
        let c = home(&i);
        assert!(!needs_claude(&i) && c.link.is_none() && c.title == "Claude isn't ready" && c.lead == i.ai.text);
    }

    #[test]
    fn claude_without_a_login_reads_like_any_other_agent() {
        let a = |id: &str, label: &str| AgentInfo { id: id.into(), label: label.into(), ready: false, needs: Some("login".into()) };
        assert_eq!(needs_text(&a("claude", "Claude")), "Claude Code isn't signed in on this computer. Sign in to it, then come back.");
        assert_eq!(needs_text(&a("codex", "Codex")), "Codex isn't signed in on this computer. Sign in to it, then come back.");
    }

    #[test]
    fn the_agents_tab_stops_asking_for_a_sign_in_that_was_done() {
        let a = |id: &str, ready| AgentInfo { id: id.into(), label: id.into(), ready, needs: (!ready).then(|| "login".into()) };
        let i = Inner { note: Some(needs_text(&a("claude", false))), agents: vec![a("claude", false), a("codex", false)], ..Default::default() };
        assert!(!note_is_done(&i, &[a("claude", false), a("codex", true)]));
        assert!(note_is_done(&i, &[a("claude", true), a("codex", false)]));
    }

    #[test]
    fn no_route_offers_the_network_settings() {
        let mut i = running("http://192.168.1.20:8188");
        i.comfy = Row::new(Step::Bad, NO_ROUTE);
        i.no_route = true;
        assert_eq!(home(&i).action.unwrap().0, "open_network_settings");
    }

    #[test]
    fn adding_the_panel_does_not_look_like_starting_over() {
        let mut i = running("http://127.0.0.1:8188");
        i.settings.set_up = false;
        i.adding_panel = true;
        i.comfy = Row::new(Step::Busy, ADDING);
        assert_eq!(home(&i).title, "Adding the Agent panel");
        i.comfy.text = "Restarting ComfyUI.".into();
        assert_eq!(home(&i).lead, "Restarting ComfyUI.");
    }

    #[test]
    fn only_a_panel_just_added_asks_to_reload_open_pages() {
        for url in ["http://127.0.0.1:8188", "https://pod.example.com"] {
            let mut i = running(url);
            i.settings.paired.push("https://pod.example.com".into());
            assert!(!home(&i).lead.contains("reload"));
            i.panel_added = Some(url.into());
            assert!(home(&i).lead.ends_with(RELOAD));
            i.settings.url = Some("http://192.168.1.20:8188".into());
            assert!(!home(&i).lead.contains("reload"));
        }
    }

    #[test]
    fn the_comfyui_a_page_moved_to_is_the_one_shown() {
        let mut i = running("http://192.168.1.20:8188");
        i.works_in = Some("http://127.0.0.1:8188".into());
        assert_eq!(here(&i), Some("http://127.0.0.1:8188"));
    }

    #[test]
    fn a_stopped_installer_names_the_likely_cause() {
        assert_eq!(update_error(&tauri_plugin_updater::Error::Io(std::io::ErrorKind::ConnectionAborted.into())), BLOCKED);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn a_read_only_app_says_what_to_do() {
        let text = |kind: std::io::ErrorKind| update_error(&tauri_plugin_updater::Error::Io(kind.into()));
        assert!(text(std::io::ErrorKind::ReadOnlyFilesystem).contains("Applications"));
        assert!(!text(std::io::ErrorKind::PermissionDenied).contains("Applications"));
    }
}
