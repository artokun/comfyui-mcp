#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
mod agent;

use agent::{AgentInfo, Comfy, Paths};
use serde::{Deserialize, Serialize};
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
    sign_in: Option<u32>,
    sign_in_url: Option<String>,
    /// ComfyUI answered, so a problem after that is about the panel.
    comfy_found: bool,
    /// An address from a link, waiting for the person to accept it.
    offered: Option<String>,
    /// ComfyUI is there, without the panel. Holds its address.
    need_panel: Option<String>,
    update: Option<String>,
    updating: bool,
    /// Why the last try didn't install. The button then offers another.
    update_error: Option<&'static str>,
    /// A newer agent, downloaded and ready to swap in.
    agent_update: Option<String>,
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
}
struct LoginItem(CheckMenuItem<tauri::Wry>);
type Shared = Arc<App>;

impl App {
    fn lock(&self) -> MutexGuard<'_, Inner> { self.inner.lock().unwrap_or_else(|e| e.into_inner()) }
    fn save(&self) {
        let s = self.lock().settings.clone();
        let _ = std::fs::write(self.paths.data.join("settings.json"), serde_json::to_vec_pretty(&s).unwrap_or_default());
    }
}

type Action = (&'static str, &'static str);

#[derive(Serialize, Clone)]
struct RowView { state: &'static str, text: String }

#[derive(Serialize, Clone)]
struct Place { url: Option<String>, name: String, current: bool }

#[derive(Serialize, Clone)]
struct Steps { agent: RowView, ai: RowView, comfy: RowView }

#[derive(Serialize, Clone)]
struct AiView { id: String, label: String, ready: bool, current: bool }

/// A heading, a line under it, and up to two buttons.
#[derive(Serialize, Clone, Default)]
struct Card { title: String, lead: String, action: Option<Action>, second: Option<Action> }

#[derive(Serialize, Clone)]
struct View {
    status: &'static str, status_label: &'static str, version: Option<String>, app_version: String,
    home: Card, setup: bool, steps: Steps, ais: Vec<AiView>, note: Option<String>, progress: Option<u64>,
    offered: Option<String>, places: Vec<Place>, autostart: bool, update: Option<&'static str>, update_error: Option<&'static str>,
}

fn row(r: &Row) -> RowView {
    let state = match r.step { Step::Wait => "wait", Step::Busy => "busy", Step::Ok => "ok", Step::Bad => "bad", Step::Ask => "ask" };
    RowView { state, text: r.text.clone() }
}

fn place_name(url: &str) -> String {
    if agent::is_local(url) { return "This computer".into(); }
    url.split_once("://").map_or(url, |(_, rest)| rest).to_owned()
}

/// What the dot, the tray icon and its tooltip all show.
fn status(i: &Inner) -> (&'static str, &'static str) {
    if i.updating { return ("busy", "Updating"); }
    if i.agent.step == Step::Bad { return ("stopped", "Stopped"); }
    if is_ready(i) { return ("ok", "Running"); }
    let waiting = i.comfy.step == Step::Ask || (i.agent.step == Step::Ok && i.ai.step == Step::Wait);
    if waiting || i.ai.step == Step::Bad || i.comfy.step == Step::Bad { return ("action", "Needs you"); }
    ("busy", "Setting up")
}

fn tray_icon(status: &str) -> tauri::Result<tauri::image::Image<'static>> {
    // In colour on every system: the dot has to say which state it is.
    let bytes: &[u8] = match status {
        "ok" => include_bytes!("../icons/tray-ok.png"),
        "busy" => include_bytes!("../icons/tray-busy.png"),
        "action" => include_bytes!("../icons/tray-action.png"),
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

/// The agent in use: the panel's word, then the pick made here, then Claude.
fn ai(i: &Inner) -> &str {
    let picked = i.settings.ai.as_ref().map(|(id, _)| id.as_str());
    i.in_use.as_deref().or(picked).unwrap_or("claude")
}

fn ai_label(i: &Inner, id: &str) -> String {
    i.agents.iter().find(|a| a.id == id).map_or_else(|| if id == "claude" { "Claude".into() } else { id.to_owned() }, |a| a.label.clone())
}

/// Before the first connection Home is a checklist. After that it says the one
/// thing that matters now.
fn home(i: &Inner) -> Card {
    let first = !i.settings.set_up;
    let card = |title: &str, lead: &str, action, second| Card { title: title.into(), lead: lead.into(), action, second };
    let other = Some(("tab:agents", "Use another agent"));
    if i.agent.step == Step::Bad {
        return card(&format!("{NAME} {}", if first { "didn't install" } else { "stopped" }), &i.agent.text, Some(("retry", "Try again")), None);
    }
    if i.sign_in.is_some() {
        return card("Finish in your browser", "Sign in to Claude there, then come back.", Some(("open_sign_in", "Open the page again")).filter(|_| i.sign_in_url.is_some()), Some(("cancel_sign_in", "Cancel")));
    }
    if i.agent.step == Step::Ok {
        let claude = ai(i) == "claude";
        match i.ai.step {
            Step::Wait => return card("Sign in to Claude", "It runs on your own Claude plan.", Some(("sign_in", "Sign in")), other),
            Step::Bad if claude => return card("Claude isn't signed in", &i.ai.text, Some(("sign_in", "Try again")), other),
            Step::Bad => return card(&format!("{} isn't ready", ai_label(i, ai(i))), &i.ai.text, Some(("retry", "Check again")), other),
            _ => {}
        }
        match i.comfy.step {
            Step::Ask => return card("Add the Agent panel", "It's the chat inside ComfyUI. Adding it restarts ComfyUI.", Some(("add_panel", "Add and restart")), None),
            Step::Bad => return card(if i.comfy_found { "The panel wasn't added" } else { "Can't find ComfyUI" }, &i.comfy.text, Some(("retry", "Check again")), Some(("tab:places", "Use another one"))),
            Step::Ok => {
                if i.agents.iter().any(|a| a.id == ai(i) && a.needs.as_deref() == Some("key")) {
                    return card(&format!("{} needs a key", ai_label(i, ai(i))), "Paste it on the page that opens. It stays on this computer.", Some(("open_keys", "Add the key")), other);
                }
                return card(&format!("{NAME} is ready"), "Open the Agent panel in ComfyUI to talk to it. If it says Connect, press it.", Some(("open_comfy", "Open ComfyUI")), None);
            }
            _ => {}
        }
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
        Step::Wait => format!("{name}, not signed in"),
        Step::Bad => format!("{name}, not ready"),
        _ => name,
    };
    let here = i.settings.url.as_deref();
    let mut comfy = row(&i.comfy);
    // Afterwards the heading says what's wrong; this row says which ComfyUI.
    if i.settings.set_up || i.comfy.step == Step::Ok { comfy.text = here.map_or("This computer".into(), place_name); }
    if matches!(i.comfy.step, Step::Ask | Step::Bad) && !i.settings.set_up { comfy.text = if i.comfy_found { "No panel yet" } else { "Not found" }.into(); }
    View {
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
        places: std::iter::once(Place { url: None, name: "This computer".into(), current: here.is_none_or(agent::is_local) })
            .chain(i.settings.places.iter().map(|p| Place { url: Some(p.clone()), name: place_name(p), current: here == Some(p) }))
            .collect(),
        autostart,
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
                i.agent.text = if mb < FULL_SIZE_MB { format!("{mb} MB of about 1 GB") } else { "Finishing…".into() };
                i.progress = Some((mb * 100 / FULL_SIZE_MB).min(98));
            })
        });
        go(step(app, g, |i| i.progress = None))?;
        if let Err(e) = result { step(app, g, |i| i.agent = Row::new(Step::Bad, e)); return None; }
    }
    if p.waiting().is_some() && !agent::agent_listening() {
        go(step(app, g, |i| { i.agent = Row::new(Step::Busy, "Installing…"); i.agent_update = None; }))?;
        let _one = shared.download.lock().unwrap_or_else(|e| e.into_inner());
        if let Err(e) = p.swap() {
            if !p.installed() { step(app, g, |i| i.agent = Row::new(Step::Bad, e)); return None; }
        }
    }
    let mut version = p.version().unwrap_or_default();
    go(step(app, g, |i| i.agent = Row::new(Step::Ok, "Installed")))?;

    // 2. The AI that does the work
    go(step(app, g, |i| { i.ai = Row::new(Step::Busy, "Checking…"); i.in_use = None; }))?;
    refresh_agents(app, shared);
    let picked = shared.lock().settings.ai.clone().map(|(id, _)| id).filter(|id| id != "claude");
    let ai = match picked {
        None => match p.signed_in() {
            Ok(true) => Row::new(Step::Ok, ""),
            Ok(false) => Row::new(Step::Wait, ""),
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
    go(step(app, g, |i| { i.comfy = Row::new(Step::Busy, "Looking for ComfyUI…"); i.comfy_found = false; i.need_panel = None; }))?;
    let saved = shared.lock().settings.url.clone();
    let places = match &saved {
        Some(u) => vec![u.clone()],
        None => shared.lock().settings.local.clone().into_iter()
            .chain(["http://127.0.0.1:8188".into(), "http://127.0.0.1:8000".into()]).collect(),
    };
    let Some((url, state)) = places.into_iter().map(|u| { let s = agent::check_comfy(&u); (u, s) })
        .find(|(_, s)| !matches!(s, Comfy::Missing)) else {
        let text = match saved {
            Some(u) => format!("No answer from {u}. Is ComfyUI running?"),
            None => "Not found on this computer. Start it, or enter its address.".into(),
        };
        step(app, g, |i| { i.comfy = Row::new(Step::Bad, text); });
        return None;
    };
    if matches!(state, Comfy::NoPanel) {
        step(app, g, |i| {
            i.comfy = Row::new(Step::Ask, "");
            i.need_panel = Some(url);
            i.comfy_found = true;
        });
        return None;
    }
    go(step(app, g, |i| {
        i.settings.url = Some(url.clone());
        if agent::is_local(&url) { i.settings.local = Some(url.clone()); }
        else if !i.settings.places.contains(&url) { i.settings.places.push(url.clone()); }
    }))?;
    shared.save();

    // 4. Run it, and restart it a few times if it crashes
    let mut crashes = 0;
    loop {
        if agent::agent_listening() {
            go(step(app, g, |i| {
                i.comfy = Row::new(Step::Ok, url.clone());
                i.agent = Row::new(Step::Ok, "Already running, started outside this app");
            }))?;
            while agent::agent_listening() {
                std::thread::sleep(Duration::from_secs(3));
                if shared.lock().generation != g { return None; }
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
                go(step(app, g, |i| {
                    i.comfy = Row::new(Step::Ok, url.clone());
                    i.agent = Row::new(Step::Ok, "Running on this computer");
                    i.settings.set_up = true;
                }))?;
                shared.save();
            }
        }
        shared.lock().child = None;
        if trial && p.roll_back().is_ok() {
            shared.lock().settings.refused = Some(std::mem::take(&mut version));
            shared.save();
            version = p.version().unwrap_or_default();
            continue;
        }
        crashes += 1;
        if crashes >= 3 {
            let why = p.last_log_line();
            step(app, g, |i| {
                i.comfy = Row::new(Step::Wait, url.clone());
                i.agent = Row::new(Step::Bad, format!("It keeps stopping. {why}"));
            });
            return None;
        }
        std::thread::sleep(Duration::from_secs(2));
    }
}

fn needs_text(a: &AgentInfo) -> String {
    let name = &a.label;
    match a.needs.as_deref() {
        Some("start") => format!("{name} isn't running. Start it, then come back."),
        Some("address") => "Add its address in the Agent panel's settings in ComfyUI.".into(),
        Some("install") => format!("{name} isn't installed on this computer. Install it and sign in, then come back."),
        _ => format!("{name} isn't signed in on this computer. Sign in to it, then come back."),
    }
}

fn refresh_agents(app: &AppHandle, shared: &Shared) {
    let Some(mut agents) = shared.paths.list_agents() else { return };
    // Claude can be signed in where the bridge doesn't look; ask Claude too.
    if let Some(c) = agents.iter_mut().find(|a| a.id == "claude" && !a.ready) { c.ready = shared.paths.signed_in() == Ok(true); }
    change(app, |i| i.agents = agents);
}

/// The agent can also be changed in the panel, so keep up with it while visible.
fn follow_panel(app: AppHandle) {
    std::thread::spawn(move || loop {
        std::thread::sleep(Duration::from_secs(3));
        let shared = app.state::<Shared>().inner().clone();
        let visible = app.get_webview_window("main").is_some_and(|w| w.is_visible().unwrap_or(false));
        if !visible || !is_ready(&shared.lock()) { continue; }
        let now = agent::current_agent(&shared.token);
        if now.is_some() && now != shared.lock().in_use { change(&app, |i| i.in_use = now); }
    });
}

/// Looks for a new agent and a new app for as long as the app runs. The agent is
/// only downloaded here: swapping it in restarts it, so that waits for a click
/// or the next start.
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

#[tauri::command]
fn use_local(app: AppHandle) {
    let shared = app.state::<Shared>();
    { let mut i = shared.lock(); i.settings.url = None; i.offered = None; }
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
        (url, i.generation)
    };
    std::thread::spawn(move || {
        match agent::add_panel(&url, |text| step(&app, g, |i| i.comfy = Row::new(Step::Busy, text))) {
            Ok(()) => { if shared.lock().generation == g { begin(&app); } }
            Err(e) => { step(&app, g, |i| i.comfy = Row::new(Step::Bad, e)); }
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
                _ if id == "claude" => return sign_in(app),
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

#[tauri::command]
fn open_keys(app: AppHandle) {
    let _ = app.opener().open_url(agent::keys_page(&app.state::<Shared>().token), None::<&str>);
}

#[tauri::command]
fn sign_in(app: AppHandle) {
    let shared = app.state::<Shared>().inner().clone();
    if shared.lock().sign_in.is_some() { return; }
    let (before, running) = { let i = shared.lock(); (i.ai.clone(), is_ready(&i)) };
    change(&app, |i| { i.sign_in = Some(0); i.sign_in_url = None; });
    std::thread::spawn(move || {
        let result = shared.paths.sign_in(
            |pid| shared.lock().sign_in = Some(pid),
            |url| change(&app, |i| i.sign_in_url = Some(url)),
        );
        let cancelled = shared.lock().sign_in.take().is_none();
        match result {
            Ok(()) => { refresh_agents(&app, &shared); use_agent(&app, &shared, "claude", running); show(&app); }
            // Another agent may be working already: leave that alone.
            Err(_) if cancelled || running => change(&app, |i| i.ai = before),
            Err(e) => change(&app, |i| i.ai = Row::new(Step::Bad, e)),
        }
    });
}

#[tauri::command]
fn cancel_sign_in(app: AppHandle) {
    let pid = app.state::<Shared>().lock().sign_in.take();
    if let Some(pid) = pid.filter(|p| *p > 0) { agent::kill_tree(pid); }
}

#[tauri::command]
fn open_sign_in(app: AppHandle) {
    let url = app.state::<Shared>().lock().sign_in_url.clone();
    if let Some(u) = url { let _ = app.opener().open_url(u, None::<&str>); }
}

#[tauri::command]
fn open_comfy(app: AppHandle) {
    let shared = app.state::<Shared>();
    let url = shared.lock().settings.url.clone();
    if let Some(u) = url { let _ = app.opener().open_url(u, None::<&str>); }
}

#[tauri::command]
fn set_autostart(app: AppHandle, on: bool) {
    let a = app.autolaunch();
    let _ = if on { a.enable() } else { a.disable() };
    // Show what actually happened, in the menu as well as the window.
    let _ = app.state::<LoginItem>().0.set_checked(a.is_enabled().unwrap_or(false));
    push(&app);
}

/// Folds the window away. The agent keeps running, and the icon shows how it is.
#[tauri::command]
fn hide(app: AppHandle) { if let Some(w) = app.get_webview_window("main") { let _ = w.hide(); } }

#[tauri::command]
fn show_log(app: AppHandle) {
    let log = app.state::<Shared>().paths.log();
    let _ = app.opener().open_path(log.to_string_lossy(), None::<&str>);
}

#[tauri::command]
fn quit(app: AppHandle) { app.exit(0); }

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
        Ok(true) => { stop_for_update(&app); app.restart(); }
        Ok(false) => None,
        Err(e) => {
            app.state::<Shared>().paths.note(&format!("The app update didn't install: {e}"));
            Some(update_error(&e))
        }
    };
    let start = update_ended(&mut app.state::<Shared>().lock(), error);
    #[cfg(windows)]
    if let Some(tray) = app.tray_by_id("main") { let _ = tray.set_visible(true); }
    push(&app);
    if start { begin(&app); }
}

fn update_error(e: &tauri_plugin_updater::Error) -> &'static str {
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
    let handle = app.clone();
    // On Windows this runs right before the installer starts, and then the process
    // ends at once, without the usual exit. The installer can still be refused, by
    // antivirus for one, so nothing here may be impossible to undo.
    let updater = updater(app).on_before_exit(move || {
        stop_for_update(&handle);
        if let Some(tray) = handle.tray_by_id("main") { let _ = tray.set_visible(false); }
    }).build()?;
    let Some(u) = updater.check().await? else { return Ok(false) };
    u.download_and_install(|_, _| {}, || {}).await?;
    Ok(true)
}

/// Also waits for a download of the agent to give up: it runs on the bundled Node,
/// which the Windows installer can't replace while it's in use.
fn stop_for_update(app: &AppHandle) {
    shut_down(app);
    drop(app.state::<Shared>().download.lock());
}

fn shut_down(app: &AppHandle) {
    let (child, login) = {
        let shared = app.state::<Shared>();
        let mut i = shared.lock();
        i.quitting = true;
        i.generation += 1;
        (i.child.take(), i.sign_in.take())
    };
    if let Some(pid) = login.filter(|p| *p > 0) { agent::kill_tree(pid); }
    if let Some(c) = child { agent::stop(c); }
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
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _, _| show(app)))
        .plugin(tauri_plugin_autostart::init(tauri_plugin_autostart::MacosLauncher::LaunchAgent, Some(vec!["--hidden"])))
        .plugin(tauri_plugin_deep_link::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .invoke_handler(tauri::generate_handler![get_state, retry, connect, use_local, forget, add_panel, sign_in, cancel_sign_in, open_sign_in,
            look_for_agents, choose_agent, open_keys, open_comfy, set_autostart, install_update, show_log, hide, quit])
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
            let inner = Inner {
                settings,
                agent: Row::new(Step::Busy, "Checking…"),
                ai: Row::new(Step::Wait, "Next"),
                comfy: Row::new(Step::Wait, "Next"),
                ..Default::default()
            };
            app.manage::<Shared>(Arc::new(App { inner: Mutex::new(inner), token, download: Mutex::new(()), paths: Paths { node, npm, data } }));

            // Linux trays don't report clicks or a position, so it gets a normal window there.
            let popover = !cfg!(target_os = "linux");
            let window = WebviewWindowBuilder::new(app, "main", WebviewUrl::default())
                .title("ComfyUI MCP").inner_size(WIDTH, HEIGHT).resizable(false).maximizable(false)
                .decorations(!popover).skip_taskbar(popover).always_on_top(popover).visible(false).build()?;
            let handle = app.handle().clone();
            window.clone().on_window_event(move |e| match e {
                WindowEvent::CloseRequested { api, .. } => { api.prevent_close(); let _ = window.hide(); }
                // Once set up it behaves like a menu; during setup it stays put.
                WindowEvent::Focused(false) if popover && is_ready(&handle.state::<Shared>().lock()) => { let _ = window.hide(); }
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
            let icon = tray_icon("busy")?;
            TrayIconBuilder::with_id("main").icon(icon)
                .menu(&menu).show_menu_on_left_click(false)
                .on_menu_event(|app, e| match e.id.as_ref() {
                    "show" => show(app),
                    "comfy" => open_comfy(app.clone()),
                    "login" => {
                        let on = app.autolaunch().is_enabled().unwrap_or(false);
                        set_autostart(app.clone(), !on);
                    }
                    "restart" => begin(app),
                    "log" => show_log(app.clone()),
                    "quit" => app.exit(0),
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
            begin(app.handle());
            watch_for_updates(app.handle().clone());
            follow_panel(app.handle().clone());
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("could not start ComfyUI MCP");
    app.run(|app, e| if let tauri::RunEvent::Exit = e { shut_down(app); });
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

    #[cfg(target_os = "macos")]
    #[test]
    fn a_read_only_app_says_what_to_do() {
        let text = |kind: std::io::ErrorKind| update_error(&tauri_plugin_updater::Error::Io(kind.into()));
        assert!(text(std::io::ErrorKind::ReadOnlyFilesystem).contains("Applications"));
        assert!(!text(std::io::ErrorKind::PermissionDenied).contains("Applications"));
    }
}
