//! Starting and stopping Runpod pods. The bridge's `pods` command does the work and
//! keeps the key. It runs without a bridge, because a stopped pod has no ComfyUI for
//! one to work in. The app talks to it over its own pipes, so nothing else can.
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::{HashMap, VecDeque};
use std::io::{BufRead, BufReader, Write};
use std::process::{Child, ChildStdin};
use std::sync::mpsc::{Sender, channel};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

/// Longer than the command's own limits together, so its answer always comes first.
const ANSWER: Duration = Duration::from_secs(60);
/// A command nobody asked anything for this long is closed.
const IDLE: Duration = Duration::from_secs(120);

pub const SITE: &str = "https://console.runpod.io/pods";
pub const KEYS: &str = "https://console.runpod.io/user/credentials";

type Waiting = Arc<Mutex<HashMap<u64, Sender<Value>>>>;

struct Running { child: Child, input: ChildStdin, waiting: Waiting, used: Instant }

#[derive(Default)]
pub struct Client { running: Mutex<(u64, Option<Running>)>, events: Mutex<Option<Sender<Value>>> }

impl Client {
    /// Where the command's own messages go: a pod's log and what it is doing.
    pub fn on_event(&self, to: Sender<Value>) { *self.events.lock().unwrap_or_else(|e| e.into_inner()) = Some(to); }

    /// Which command is running. A new one doesn't know what the last one was following.
    pub fn run(&self) -> Option<u32> { self.running.lock().unwrap_or_else(|e| e.into_inner()).1.as_ref().map(|r| r.child.id()) }

    /// Sends one request and waits for its answer. An error is one of the command's codes.
    pub fn ask(&self, start: impl Fn() -> std::io::Result<Child>, mut request: Value) -> Result<Value, String> {
        let changes = matches!(request["do"].as_str(), Some("start" | "stop"));
        // Once a start may have reached Runpod, "didn't work" would be a guess.
        let lost = || if changes { "unconfirmed" } else { "unreachable" }.to_owned();
        let (answer, waiting, id) = {
            let mut guard = self.running.lock().unwrap_or_else(|e| e.into_inner());
            let (last, running) = &mut *guard;
            *last += 1;
            request["id"] = json!(*last);
            let line = format!("{request}\n");
            let mut sent = None;
            // A second try is for a command that has just ended: it never read the request.
            for _ in 0..2 {
                if running.as_mut().is_some_and(|r| !matches!(r.child.try_wait(), Ok(None))) { *running = None; }
                if running.is_none() {
                    let events = self.events.lock().unwrap_or_else(|e| e.into_inner()).clone();
                    *running = Some(open(start().map_err(|_| "unreachable")?, events).ok_or("unreachable")?);
                }
                let Some(r) = running.as_mut() else { break };
                let (send, answer) = channel();
                r.waiting.lock().unwrap_or_else(|e| e.into_inner()).insert(*last, send);
                r.used = Instant::now();
                if r.input.write_all(line.as_bytes()).is_ok() { sent = Some((answer, r.waiting.clone(), *last)); break; }
                *running = None;
            }
            sent.ok_or("unreachable")?
        };
        let answer = answer.recv_timeout(ANSWER);
        waiting.lock().unwrap_or_else(|e| e.into_inner()).remove(&id);
        let answer = answer.map_err(|_| lost())?;
        if answer["ok"] == true { Ok(answer) } else { Err(answer["error"].as_str().unwrap_or("refused").to_owned()) }
    }

    /// Runs `f` while the command is closed, since it runs from the folder an update replaces.
    pub fn closed<T>(&self, f: impl FnOnce() -> T) -> T {
        let mut guard = self.running.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(r) = guard.1.take() { close(r); }
        f()
    }

    pub fn close_if_idle(&self) {
        let mut guard = self.running.lock().unwrap_or_else(|e| e.into_inner());
        if guard.1.as_ref().is_some_and(|r| r.used.elapsed() > IDLE) { if let Some(r) = guard.1.take() { close(r); } }
    }
}

/// Reads answers until the command ends, which also ends every wait.
fn open(mut child: Child, events: Option<Sender<Value>>) -> Option<Running> {
    let (input, output) = (child.stdin.take()?, child.stdout.take()?);
    let waiting = Waiting::default();
    let answers = waiting.clone();
    std::thread::spawn(move || {
        for line in BufReader::new(output).lines().map_while(Result::ok) {
            // Other output may come first.
            let Ok(v) = serde_json::from_str::<Value>(&line) else { continue };
            let Some(id) = v["id"].as_u64() else {
                if let (true, Some(to)) = (v["pod"].is_string(), &events) { let _ = to.send(v); }
                continue;
            };
            if let Some(s) = answers.lock().unwrap_or_else(|e| e.into_inner()).remove(&id) { let _ = s.send(v); }
        }
        answers.lock().unwrap_or_else(|e| e.into_inner()).clear();
    });
    Some(Running { child, input, waiting, used: Instant::now() })
}

/// It ends by itself once its input closes, after finishing what it was asked.
fn close(r: Running) {
    let Running { mut child, input, .. } = r;
    drop(input);
    for _ in 0..20 {
        if !matches!(child.try_wait(), Ok(None)) { return; }
        std::thread::sleep(Duration::from_millis(50));
    }
    crate::agent::stop(child);
}

#[derive(Deserialize, Clone, PartialEq, Debug, Default)]
pub struct Pod {
    pub id: String,
    pub name: String,
    pub state: String,
    pub gpu: Option<String>,
    pub price: Option<f64>,
    #[serde(default)]
    pub getting_machine: bool,
    pub can_start: bool,
    pub can_stop: bool,
    pub locked: bool,
    pub url: Option<String>,
    pub idle_stop_minutes: Option<f64>,
    /// When that is, while the pod is idle.
    pub stops_in_minutes: Option<f64>,
    /// It tried to stop itself and couldn't.
    #[serde(default)]
    pub stop_failed: bool,
    /// It can't see all use now, so it stays on ("never") or stops only "later".
    #[serde(default)]
    pub stop_unsure: Option<String>,
    /// With "later": minutes after the last use it can see.
    #[serde(default)]
    pub stop_later_minutes: Option<f64>,
    /// Dollars a month for the volume of a stopped pod.
    pub storage: Option<f64>,
    /// It has a volume, which a stop leaves alone. None when Runpod doesn't say.
    #[serde(default)]
    pub keeps_files: Option<bool>,
    pub gpu_use: Option<u8>,
    pub gpu_memory: Option<u8>,
    /// The pod itself was asked about its idle stop.
    #[serde(skip)]
    pub asked: bool,
}

impl Pod {
    /// It costs money right now.
    pub fn up(&self) -> bool { self.state == "running" || self.state == "starting" }
}

#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Doing { Starting, Stopping }

/// Everything the window shows about pods.
#[derive(Default)]
pub struct Pods {
    /// "none", "saved" or "environment". None until the command has said.
    pub key: Option<String>,
    pub list: Vec<Pod>,
    /// Why the list is missing or old.
    pub problem: Option<&'static str>,
    pub key_note: Option<String>,
    pub checking: bool,
    pub doing: HashMap<String, Doing>,
    pub notes: HashMap<String, Note>,
    /// Started from here, with ComfyUI on its way.
    pub waiting: Option<Wait>,
    pub log: Log,
    /// Whose log the window shows: a pod, or the address of one without a key.
    pub details: Option<String>,
}

#[derive(Clone)]
pub struct Wait {
    pub pod: String,
    /// When it was started, for the clock beside the line and for the log, which would
    /// otherwise begin with what the pod said before it was stopped.
    pub since: u64,
}

pub fn now_ms() -> u64 { SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_millis() as u64) }

/// Enough to look back through a start. Older lines go.
const LOG_LINES: usize = 2000;

/// The log of the one pod being followed. It stays in memory, and is never written down.
#[derive(Default)]
pub struct Log {
    pub pod: Option<String>,
    pub lines: VecDeque<String>,
    pub phase: Option<String>,
    /// What the pod itself says is wrong, until it gets further.
    pub problem: Option<String>,
    /// Lines are coming in, as far as anyone knows.
    pub open: bool,
    /// Runpod doesn't let this key read logs.
    pub refused: bool,
    pub heard: Option<Instant>,
}

impl Log {
    pub fn begin(&mut self, pod: Option<String>) { *self = Log { pod, heard: Some(Instant::now()), ..Default::default() }; }

    /// Takes in one message of the command. Returns the new lines.
    pub fn take(&mut self, event: &Value) -> Vec<String> {
        if event["pod"].as_str() != self.pod.as_deref() || self.pod.is_none() { return vec![]; }
        match event["log_state"].as_str() {
            // Silence only counts from when someone could hear.
            Some("open") => { if !self.open { self.heard = Some(Instant::now()); } self.open = true; }
            Some(state) => { self.open = false; self.refused = state == "refused"; }
            None => {}
        }
        if let Some(p) = event["phase"].as_str() {
            self.phase = Some(p.to_owned());
            self.problem = event["problem"].as_str().map(|t| t.trim_end_matches('.').to_owned());
        }
        let new: Vec<String> = event["log"].as_array().into_iter().flatten().filter_map(|l| Some(l["line"].as_str()?.to_owned())).collect();
        if !new.is_empty() { self.heard = Some(Instant::now()); }
        self.lines.extend(new.iter().cloned());
        while self.lines.len() > LOG_LINES { self.lines.pop_front(); }
        new
    }

    /// Whole minutes without a word from a pod that is being listened to.
    fn silent(&self) -> Option<u64> {
        let minutes = self.heard.filter(|_| self.open)?.elapsed().as_secs() / 60;
        (minutes >= 2).then_some(minutes)
    }
}

/// What a starting pod is doing, in words. Runpod or the pod said so, or it isn't here.
fn phase_text(phase: &str) -> Option<&'static str> {
    Some(match phase {
        "image" => "Downloading the image",
        "container" => "Starting the pod's software",
        "setup" => "Preparing ComfyUI",
        "nodes" => "Installing what the custom nodes need",
        "comfyui" => "Starting ComfyUI",
        "manager" => "Loading ComfyUI Manager's list",
        _ => return None,
    })
}

#[derive(Clone, PartialEq, Debug)]
pub struct Note {
    pub text: String,
    /// The note asks whether to stop anyway.
    pub ask: bool,
    /// Runpod's site is where to go on.
    pub site: bool,
    /// Only another click on start helps.
    pub again: bool,
}

impl Note {
    pub fn new(text: impl Into<String>) -> Self { Note { text: text.into(), ask: false, site: false, again: false } }
}

/// "https://abc123-3000.proxy.runpod.net" is pod abc123.
pub fn pod_id(url: &str) -> Option<&str> {
    let host = url.strip_prefix("https://")?.split(['/', ':']).next()?.strip_suffix(".proxy.runpod.net")?;
    let (id, port) = host.rsplit_once('-')?;
    (!id.is_empty() && port.parse::<u16>().is_ok()).then_some(id)
}

pub fn price(pod: &Pod) -> Option<String> { pod.price.map(|p| format!("${p:.2} an hour")) }

pub fn start_label(pod: &Pod, again: bool) -> String {
    format!("{}, {}", if again { "Try again" } else { "Start" }, price(pod).unwrap_or_else(|| "price unknown".into()))
}

/// What to know before stopping a pod that runs.
pub fn before_stop(pod: &Pod) -> &'static str {
    match pod.keeps_files {
        Some(false) => "This pod has no volume, so stopping deletes its files.",
        _ => "Stopping saves money. Starting again may have to wait for a free GPU.",
    }
}

fn costs(pod: &Pod) -> String { price(pod).map_or("costs money".into(), |p| format!("costs {p}")) }

pub fn still_running(pod: &Pod) -> String { format!("Still running and {}.", costs(pod)) }

/// ComfyUI is up on a pod that was started while another one was in use.
pub const READY: &str = "ComfyUI is ready on this pod. Choose it to work there.";

/// How long ComfyUI may take on a pod before the window stops calling it normal.
const SLOW_MS: u64 = 8 * 60_000;

/// What a stopped pod still costs.
fn storage(pod: &Pod) -> String {
    match pod.storage {
        Some(s) if s >= 10.0 => format!("Storage still costs about ${s:.0} a month."),
        Some(s) => format!("Storage still costs about ${s:.2} a month."),
        None => "Storage still costs money.".into(),
    }
}

pub fn stopped(pod: &Pod) -> String {
    // Runpod only clears what is outside a volume.
    if pod.keeps_files == Some(true) { format!("What's on its volume is kept. {}", storage(pod)) } else { storage(pod) }
}

fn span(n: f64) -> String {
    let (n, unit) = if n >= 60.0 && n % 30.0 == 0.0 { (n / 60.0, "hour") } else { ((n * 10.0).round() / 10.0, "minute") };
    format!("{n} {unit}{}", if n == 1.0 { "" } else { "s" })
}

fn minutes(n: f64) -> String {
    // Half a minute is possible, but "10.0" isn't how anyone says ten.
    let n = (n * 10.0).round() / 10.0;
    if n == 1.0 { "1 idle minute".into() } else { format!("{n} idle minutes") }
}

impl Pods {
    pub fn get(&self, id: &str) -> Option<&Pod> { self.list.iter().find(|p| p.id == id) }

    pub fn put(&mut self, pod: Pod) {
        match self.list.iter_mut().find(|p| p.id == pod.id) { Some(p) => *p = pod, None => self.list.push(pod) }
    }

    pub fn waits_for(&self, id: &str) -> bool { self.waiting.as_ref().is_some_and(|w| w.pod == id) }

    /// The line under a pod's name.
    pub fn line(&self, pod: &Pod, in_use: bool) -> String {
        match self.doing.get(&pod.id) {
            Some(Doing::Starting) => return "Starting the pod…".into(),
            Some(Doing::Stopping) => return "Stopping the pod…".into(),
            None => {}
        }
        let gpu = pod.gpu.as_ref().map(|g| format!(", {g}")).unwrap_or_default();
        match pod.state.as_str() {
            "stopped" => format!("Stopped{gpu}. {}", storage(pod)),
            "starting" | "running" if self.waits_for(&pod.id) => {
                let log = Some(&self.log).filter(|l| l.pod.as_deref() == Some(&pod.id));
                if let Some(n) = log.and_then(Log::silent) { return format!("No news from the pod for {n} minutes. It {}.", costs(pod)); }
                if let Some(text) = log.and_then(|l| l.problem.as_ref()) { return format!("The pod reports a problem: {text}. It {}.", costs(pod)); }
                let now = log.and_then(|l| phase_text(l.phase.as_deref()?));
                if self.waiting.as_ref().is_some_and(|w| now_ms().saturating_sub(w.since) > SLOW_MS) && now.is_none() {
                    return format!("ComfyUI hasn't answered yet. The pod is running and {}.", costs(pod));
                }
                now.unwrap_or(if pod.getting_machine { "Getting a machine" } else if pod.state == "starting" { "Starting the pod" } else { "Waiting for ComfyUI" }).into()
            }
            "starting" => "Starting the pod".into(),
            "running" => {
                let price = price(pod).map(|p| format!(", {p}")).unwrap_or_default();
                format!("Running{gpu}{price}.{}", match pod.idle_stop_minutes {
                    _ if pod.stop_failed => " It couldn't stop itself, so stop it here.".into(),
                    Some(0.0) => " Stays on until you stop it.".into(),
                    _ if pod.stop_unsure.as_deref() == Some("never") => " It can't tell whether it's in use, so it won't stop by itself for now.".into(),
                    // It won't stop while the card is working, unless it is counting down.
                    _ if pod.stops_in_minutes.is_none() && pod.gpu_use.is_some_and(|u| u > 0) => String::new(),
                    Some(n) => match pod.stops_in_minutes {
                        Some(left) if left < 1.0 => " Idle, stops in less than a minute.".into(),
                        Some(left) => format!(" Idle, stops in {left:.0} min."),
                        None if pod.stop_unsure.is_some() => match pod.stop_later_minutes {
                            Some(n) => format!(" It can't see all use, so it stops {} after the last use it sees.", span(n)),
                            None => " Stops by itself, but later than usual, because it can't see all use.".into(),
                        },
                        None => format!(" Stops after {}.", minutes(n)),
                    },
                    // The bridge stops older pods, and only the one it works in.
                    None if in_use && pod.asked => " Stops after 15 idle minutes while this app runs.".into(),
                    None => String::new(),
                })
            }
            _ => "Runpod reports a problem with this pod.".into(),
        }
    }
}

/// How hard the card is working, while someone can see it.
pub fn load(pod: &Pod) -> Option<String> {
    if pod.state != "running" { return None; }
    Some(match (pod.gpu_use?, pod.gpu_memory) {
        (u, Some(m)) => format!("Graphics card {u}% busy, memory {m}% full."),
        (u, None) => format!("Graphics card {u}% busy."),
    })
}

/// Why a start or stop didn't work, for the person who clicked it.
pub fn failed(code: &str, doing: Doing, pod: &Pod) -> Note {
    let start = doing == Doing::Starting;
    let (text, site) = match code {
        "no_gpu" => ("Runpod has no free GPU for this pod right now.", true),
        "no_room" => ("Runpod has no free room for this pod on its machine right now.", true),
        "account_limit" => ("Your Runpod account can't run another pod right now. Stop one, or raise the limit on Runpod's site.", true),
        "locked" => ("This pod is locked. Unlock it on Runpod's site to stop it.", true),
        "no_pod" => ("This pod is no longer on your Runpod account.", true),
        "unconfirmed" if start => ("Runpod didn't confirm the start. Check on its site: the pod may be running and costing money.", true),
        "unconfirmed" => ("Runpod didn't confirm the stop. The pod may still be running and costing money.", true),
        "key_forbidden" => ("This key can look but not start or stop pods. Give it read and write access to pods.", true),
        "refused" if start => ("Runpod didn't start the pod. Its site may say why.", true),
        "refused" => ("Runpod didn't stop the pod. It's still running and costing money.", true),
        other => (problem(other), false),
    };
    let again = matches!(code, "no_gpu" | "no_room");
    let safe = if again && pod.keeps_files == Some(true) { " The files on its volume are safe." } else { "" };
    Note { site, again, ..Note::new(format!("{text}{safe}")) }
}

/// Why the key or the list didn't work.
pub fn problem(code: &str) -> &'static str {
    match code {
        "no_key" => "Add your Runpod key first.",
        "key_invalid" => "Runpod didn't accept this key. Copy it again, or create a new one.",
        "key_forbidden" => "This key can't see your pods. Give it read and write access to pods.",
        "key_not_saved" => "The key works, but it couldn't be saved on this computer.",
        "key_not_removed" => "The key couldn't be removed.",
        "key_from_environment" => "This key is set outside the app, as RUNPOD_API_KEY. Change it there.",
        "unreachable" => "Couldn't reach Runpod. Check your internet connection.",
        _ => "That didn't work. Try again.",
    }
}

/// A pod without a volume can lose files even during startup. A running pod can have
/// queued work before this app has seen ComfyUI answer for the first time.
pub fn stop_question(pod: &Pod, check: impl FnOnce(&str) -> Option<(usize, usize)>) -> Option<String> {
    let jobs = if pod.state == "running" { loses(pod.url.as_deref().and_then(check)) } else { None };
    question(pod, jobs)
}

fn question(pod: &Pod, jobs: Option<String>) -> Option<String> {
    let files = (pod.keeps_files == Some(false)).then(|| before_stop(pod).to_owned());
    let all: Vec<_> = jobs.into_iter().chain(files).collect();
    (!all.is_empty()).then(|| all.join(" "))
}

/// What stopping would lose, or None when nothing is running. `jobs` is ComfyUI's queue,
/// or None when it didn't answer.
pub fn loses(jobs: Option<(usize, usize)>) -> Option<String> {
    let count = |n: usize| if n == 1 { "1 job is".to_owned() } else { format!("{n} jobs are") };
    Some(match jobs {
        None => "Can't tell whether something is rendering. Stopping would lose it.".into(),
        Some((0, 0)) => return None,
        Some((0, w)) => format!("{} waiting. Stopping loses {}.", count(w), if w == 1 { "it" } else { "them" }),
        Some((r, 0)) => format!("{} rendering. Stopping loses {}.", count(r), if r == 1 { "it" } else { "them" }),
        Some((r, w)) => format!("{} rendering and {w} {} waiting. Stopping loses them.", count(r), if w == 1 { "is" } else { "are" }),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pod(state: &str) -> Pod {
        Pod { id: "p1".into(), name: "my-pod".into(), state: state.into(), gpu: Some("RTX 4090".into()), price: Some(0.69), ..Default::default() }
    }

    #[test]
    fn a_pod_is_known_by_its_address() {
        assert_eq!(pod_id("https://abc123-3000.proxy.runpod.net"), Some("abc123"));
        assert_eq!(pod_id("https://abc123-8188.proxy.runpod.net/x"), Some("abc123"));
        for no in ["http://abc123-3000.proxy.runpod.net", "https://abc123-3000.proxy.runpod.net.evil.com", "https://-1.proxy.runpod.net", "http://127.0.0.1:8188"] {
            assert_eq!(pod_id(no), None, "{no}");
        }
    }

    #[test]
    fn the_button_says_the_price_or_that_it_is_unknown() {
        assert_eq!(start_label(&pod("stopped"), false), "Start, $0.69 an hour");
        assert_eq!(start_label(&Pod { price: None, ..pod("stopped") }, true), "Try again, price unknown");
    }

    #[test]
    fn a_line_says_what_the_pod_costs_and_when_it_stops() {
        let pods = Pods::default();
        assert_eq!(pods.line(&pod("stopped"), true), "Stopped, RTX 4090. Storage still costs money.");
        let idle = |n| pods.line(&Pod { idle_stop_minutes: n, ..pod("running") }, true);
        assert_eq!(idle(Some(10.0)), "Running, RTX 4090, $0.69 an hour. Stops after 10 idle minutes.");
        assert_eq!(idle(Some(0.0)), "Running, RTX 4090, $0.69 an hour. Stays on until you stop it.");
        assert_eq!(idle(None), "Running, RTX 4090, $0.69 an hour.");
        let old = Pod { asked: true, ..pod("running") };
        assert_eq!(pods.line(&old, true), "Running, RTX 4090, $0.69 an hour. Stops after 15 idle minutes while this app runs.");
        assert_eq!(pods.line(&old, false), "Running, RTX 4090, $0.69 an hour.");
        assert_eq!(pods.line(&Pod { gpu_use: Some(40), ..old }, true), "Running, RTX 4090, $0.69 an hour.");
        let busy = Pod { gpu_use: Some(97), idle_stop_minutes: Some(10.0), ..pod("running") };
        assert_eq!(pods.line(&busy, true), "Running, RTX 4090, $0.69 an hour.");
        assert_eq!(pods.line(&Pod { stops_in_minutes: Some(3.0), ..busy }, true), "Running, RTX 4090, $0.69 an hour. Idle, stops in 3 min.");
        let unsure = |how: &str, left, gpu| pods.line(&Pod { idle_stop_minutes: Some(10.0), stop_unsure: Some(how.into()), stops_in_minutes: left, gpu_use: gpu, ..pod("running") }, true);
        for gpu in [None, Some(97)] { assert!(unsure("never", None, gpu).ends_with("so it won't stop by itself for now.")); }
        assert!(unsure("later", None, None).ends_with(" Stops by itself, but later than usual, because it can't see all use."));
        let later = |n| pods.line(&Pod { idle_stop_minutes: Some(10.0), stop_unsure: Some("later".into()), stop_later_minutes: Some(n), ..pod("running") }, true);
        for (n, text) in [(120.0, "2 hours"), (60.0, "1 hour"), (150.0, "2.5 hours"), (125.0, "125 minutes"), (10.5, "10.5 minutes")] {
            assert!(later(n).ends_with(&format!(" so it stops {text} after the last use it sees.")), "{}", later(n));
        }
        assert!(unsure("later", Some(3.0), None).ends_with(" Idle, stops in 3 min."));
        let failed = Pod { idle_stop_minutes: Some(10.0), stops_in_minutes: Some(0.0), stop_failed: true, ..pod("running") };
        assert_eq!(pods.line(&failed, true), "Running, RTX 4090, $0.69 an hour. It couldn't stop itself, so stop it here.");
    }

    #[test]
    fn a_started_pod_waits_for_comfyui() {
        let mut pods = Pods { waiting: Some(Wait { pod: "p1".into(), since: now_ms() }), ..Default::default() };
        assert_eq!(pods.line(&Pod { getting_machine: true, ..pod("starting") }, true), "Getting a machine");
        assert_eq!(pods.line(&pod("starting"), true), "Starting the pod");
        assert_eq!(pods.line(&pod("running"), true), "Waiting for ComfyUI");
        pods.waiting = Some(Wait { pod: "p1".into(), since: 0 });
        assert!(pods.line(&pod("running"), true).starts_with("ComfyUI hasn't answered yet."));
        pods.doing.insert("p1".into(), Doing::Stopping);
        assert_eq!(pods.line(&pod("running"), true), "Stopping the pod…");
    }

    #[test]
    fn a_starting_pod_says_only_what_its_log_said() {
        let mut pods = Pods { waiting: Some(Wait { pod: "p1".into(), since: now_ms() }), ..Default::default() };
        pods.log.begin(Some("p1".into()));
        let line = |p: &Pods| p.line(&pod("running"), true);
        pods.log.take(&json!({ "pod": "p1", "log_state": "open" }));
        pods.log.take(&json!({ "pod": "p1", "phase": "manager" }));
        assert_eq!(line(&pods), "Loading ComfyUI Manager's list");
        pods.log.take(&json!({ "pod": "p1", "phase": "problem", "problem": "the driver is too old" }));
        assert_eq!(line(&pods), "The pod reports a problem: the driver is too old. It costs $0.69 an hour.");
        pods.log.take(&json!({ "pod": "p1", "phase": "manager" }));
        pods.log.take(&json!({ "pod": "other", "phase": "image" }));
        assert_eq!(pods.log.take(&json!({ "pod": "p1", "log": [{ "line": "unknown" }] })), ["unknown"]);
        assert_eq!(line(&pods), "Loading ComfyUI Manager's list");
        pods.log.heard = Instant::now().checked_sub(Duration::from_secs(125));
        assert_eq!(line(&pods), "No news from the pod for 2 minutes. It costs $0.69 an hour.");
        // Not hearing anything because the line is down says nothing about the pod.
        pods.log.take(&json!({ "pod": "p1", "log_state": "lost" }));
        assert_eq!(line(&pods), "Loading ComfyUI Manager's list");
        for n in 0..2100 { pods.log.take(&json!({ "pod": "p1", "log": [{ "line": n.to_string() }] })); }
        assert_eq!((pods.log.lines.len(), pods.log.lines[0].as_str()), (2000, "100"));
    }

    #[test]
    fn costs_and_load_are_only_there_when_known() {
        assert_eq!(stopped(&Pod { storage: Some(20.0), keeps_files: Some(true), ..pod("stopped") }), "What's on its volume is kept. Storage still costs about $20 a month.");
        assert_eq!(storage(&Pod { storage: Some(4.0), ..pod("stopped") }), "Storage still costs about $4.00 a month.");
        assert_eq!(load(&Pod { gpu_use: Some(97), gpu_memory: Some(30), ..pod("running") }).unwrap(), "Graphics card 97% busy, memory 30% full.");
        assert_eq!(load(&pod("running")), None);
        assert_eq!((minutes(10.0), minutes(1.0), minutes(0.5)), ("10 idle minutes".into(), "1 idle minute".into(), "0.5 idle minutes".into()));
    }

    #[test]
    fn stopping_during_startup_still_checks_for_data_loss() {
        let mut p = Pod { keeps_files: Some(false), ..pod("starting") };
        assert!(stop_question(&p, |_| panic!("not running")).unwrap().contains("deletes its files"));
        p.keeps_files = Some(true);
        assert_eq!(stop_question(&p, |_| panic!("not running")), None);
        p.state = "running".into();
        assert!(stop_question(&p, |_| panic!("no address")).unwrap().contains("Can't tell"));
        p.url = Some("https://p1-3000.proxy.runpod.net".into());
        assert!(stop_question(&p, |_| Some((1, 0))).unwrap().contains("1 job"));
        assert_eq!(stop_question(&p, |_| Some((0, 0))), None);
    }

    #[test]
    fn stopping_says_what_it_would_lose() {
        assert_eq!(loses(Some((0, 0))), None);
        assert_eq!(loses(Some((1, 0))).unwrap(), "1 job is rendering. Stopping loses it.");
        assert_eq!(loses(Some((1, 2))).unwrap(), "1 job is rendering and 2 are waiting. Stopping loses them.");
        assert_eq!(loses(Some((0, 3))).unwrap(), "3 jobs are waiting. Stopping loses them.");
        assert!(loses(None).unwrap().starts_with("Can't tell"));
        assert_eq!(question(&pod("running"), None), None);
        let bare = Pod { keeps_files: Some(false), ..pod("running") };
        assert_eq!(question(&bare, None).unwrap(), "This pod has no volume, so stopping deletes its files.");
        assert_eq!(question(&bare, loses(Some((1, 0)))).unwrap(), "1 job is rendering. Stopping loses it. This pod has no volume, so stopping deletes its files.");
    }

    #[test]
    fn a_failure_never_claims_more_than_is_known() {
        assert!(failed("unconfirmed", Doing::Starting, &pod("stopped")).text.contains("may be running"));
        assert!(failed("unconfirmed", Doing::Stopping, &pod("stopped")).text.contains("may still be running"));
        let full = |code, keeps_files| failed(code, Doing::Starting, &Pod { keeps_files, ..pod("stopped") });
        assert_eq!(full("no_gpu", Some(true)).text, "Runpod has no free GPU for this pod right now. The files on its volume are safe.");
        for unknown in [None, Some(false)] {
            assert_eq!(full("no_gpu", unknown).text, "Runpod has no free GPU for this pod right now.");
            assert!(!stopped(&Pod { keeps_files: unknown, ..pod("stopped") }).contains("kept"));
        }
        assert!(["no_gpu", "no_room"].iter().all(|c| full(c, None).again && full(c, None).site));
        assert!(!full("refused", None).again);
        assert!(before_stop(&Pod { keeps_files: Some(false), ..pod("running") }).contains("deletes its files"));
        assert!(before_stop(&pod("running")).starts_with("Stopping saves money."));
        assert_eq!(failed("something new", Doing::Starting, &pod("stopped")).text, "That didn't work. Try again.");
    }

    #[cfg(unix)]
    fn sh(script: &str) -> std::io::Result<Child> {
        use std::process::{Command, Stdio};
        Command::new("/bin/sh").args(["-c", script]).stdin(Stdio::piped()).stdout(Stdio::piped()).spawn()
    }

    #[test]
    #[cfg(unix)]
    fn answers_find_their_question() {
        let client = Client::default();
        let echo = r#"echo not json; echo '{"pods":1}'; while read -r l; do n=${l#*'"id":'}; n=${n%%[,\}]*}; echo "{\"id\":$n,\"ok\":true,\"n\":$n}"; done"#;
        for n in 1..4 { assert_eq!(client.ask(|| sh(echo), json!({ "do": "list" })).unwrap()["n"], n); }
    }

    #[test]
    #[cfg(unix)]
    fn a_command_that_ends_is_started_again_but_a_start_is_not_repeated() {
        let client = Client::default();
        assert_eq!(client.ask(|| sh("read -r l"), json!({ "do": "start", "pod": "p" })).unwrap_err(), "unconfirmed");
        assert_eq!(client.ask(|| sh("read -r l"), json!({ "do": "list" })).unwrap_err(), "unreachable");
        let no = r#"read -r l; echo '{"id":3,"ok":false,"error":"no_key"}'; read -r l"#;
        assert_eq!(client.ask(|| sh(no), json!({ "do": "list" })).unwrap_err(), "no_key");
    }
}
