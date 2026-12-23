//! Everything the app does outside its window: installing the agent, signing in
//! to Claude, finding ComfyUI, and running the agent process.
use serde_json::Value;
use std::fs::{self, File};
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

#[derive(serde::Deserialize, Clone)]
pub struct AgentInfo { pub id: String, pub label: String, pub ready: bool, pub needs: Option<String> }

/// The running bridge's local console. It answers only to the token it was started with.
fn console() -> String { format!("http://127.0.0.1:{}", bridge_port() - 3) }
pub fn keys_page(token: &str) -> String { format!("{}/credentials?token={token}", console()) }

/// The agent the panel is using right now.
pub fn current_agent(token: &str) -> Option<String> {
    let r = http().get(&format!("{}/api/agent", console())).set("Authorization", &format!("Bearer {token}")).call().ok()?;
    Some(r.into_json::<Value>().ok()?["current"].as_str()?.to_owned())
}

/// Switches the panel over without restarting anything. Returns when it was picked.
pub fn choose_agent(token: &str, id: &str) -> Option<u64> {
    let r = http().post(&format!("{}/api/agent", console())).set("Authorization", &format!("Bearer {token}"))
        .send_json(serde_json::json!({ "backend": id })).ok()?;
    r.into_json::<Value>().ok()?["chosen_at"].as_u64()
}

pub struct Paths {
    pub node: PathBuf,
    pub npm: PathBuf,
    pub data: PathBuf,
}

/// Starts the lines the app writes into the agent's log.
const NOTE: &str = "[app] ";

fn app_notes(log: &str) -> String {
    let notes: Vec<_> = log.lines().filter(|l| l.starts_with(NOTE)).collect();
    notes[notes.len().saturating_sub(20)..].iter().map(|l| format!("{l}\n")).collect()
}

impl Paths {
    pub fn agent(&self) -> PathBuf { self.data.join("agent") }
    /// A complete download waiting to be swapped in.
    fn next(&self) -> PathBuf { self.data.join("agent-next") }
    /// The version before the last update, kept until the new one has proved it runs.
    fn old(&self) -> PathBuf { self.data.join("agent-old") }
    fn entry(root: &Path) -> PathBuf { root.join("node_modules/comfyui-mcp/dist/index.js") }
    pub fn installed(&self) -> bool { Self::entry(&self.agent()).is_file() }
    pub fn log(&self) -> PathBuf { self.data.join("agent.log") }

    pub fn version(&self) -> Option<String> { Self::version_in(&self.agent()) }
    pub fn waiting(&self) -> Option<String> { Self::version_in(&self.next()) }
    pub fn on_trial(&self) -> bool { self.old().is_dir() }

    fn version_in(root: &Path) -> Option<String> {
        let file = root.join("node_modules/comfyui-mcp/package.json");
        let json: Value = serde_json::from_slice(&fs::read(file).ok()?).ok()?;
        Some(json["version"].as_str()?.to_owned())
    }

    /// npm's install scripts call plain `node`, so the bundled copy also has to
    /// be found under that name. It ships under another one because Linux
    /// packages install it into /usr/bin, where `node` may already exist.
    pub fn prepare(&self) -> std::io::Result<()> {
        let bin = self.data.join("bin");
        fs::create_dir_all(&bin)?;
        #[cfg(unix)]
        {
            let link = bin.join("node");
            let _ = fs::remove_file(&link);
            std::os::unix::fs::symlink(&self.node, link)?;
        }
        #[cfg(windows)]
        {
            let copy = bin.join("node.exe");
            let same = fs::metadata(&copy).ok().map(|m| m.len()) == fs::metadata(&self.node).ok().map(|m| m.len());
            if !same { fs::copy(&self.node, copy)?; }
        }
        Ok(())
    }

    fn command(&self, program: &Path) -> Command {
        let mut c = Command::new(program);
        let mut path = vec![self.data.join("bin")];
        path.extend(std::env::split_paths(&std::env::var_os("PATH").unwrap_or_default()));
        // Apps opened from the Finder get a bare PATH; add where tools such as git live.
        #[cfg(target_os = "macos")]
        path.extend(["/opt/homebrew/bin", "/usr/local/bin"].map(PathBuf::from));
        if let Ok(joined) = std::env::join_paths(path) { c.env("PATH", joined); }
        c.env_remove("NODE_OPTIONS").stdin(Stdio::null());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            c.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
        }
        c
    }

    /// Downloads a version beside the working copy. `progress` gets the bytes on
    /// disk and returns false to give up. Only a complete download is kept.
    pub fn download(&self, version: &str, progress: impl Fn(u64) -> bool) -> Result<(), String> {
        let part = self.data.join("agent-download");
        let _ = fs::remove_dir_all(&part);
        fs::create_dir_all(&part).map_err(|e| e.to_string())?;
        let cache = self.data.join("npm-cache");
        let errors = self.data.join("install.log");
        let log = File::create(&errors).map_err(|e| e.to_string())?;
        let mut child = self.command(&self.node)
            .arg(self.npm.join("bin/npm-cli.js"))
            .args(["install", "--no-fund", "--no-audit", "--loglevel=error", "--prefix"])
            .arg(&part).arg("--cache").arg(&cache).arg(format!("comfyui-mcp@{version}"))
            .current_dir(&part)
            .stdout(Stdio::null()).stderr(log)
            .spawn().map_err(|e| e.to_string())?;
        let done = loop {
            if let Some(s) = child.try_wait().map_err(|e| e.to_string())? { break s.success(); }
            if !progress(size(&part)) { stop(child); break false; }
            std::thread::sleep(Duration::from_millis(700));
        };
        let _ = fs::remove_dir_all(&cache);
        if done && Self::entry(&part).is_file() {
            let _ = fs::remove_dir_all(self.next());
            return fs::rename(&part, self.next()).map_err(|e| e.to_string());
        }
        let _ = fs::remove_dir_all(&part);
        let text = fs::read_to_string(&errors).unwrap_or_default();
        Err(if ["ENOTFOUND", "EAI_AGAIN", "ETIMEDOUT", "ECONNREFUSED"].iter().any(|c| text.contains(c)) {
            "Couldn't reach the download server. Check your internet connection.".into()
        } else if text.contains("ENOSPC") {
            "There isn't enough free disk space. ComfyUI-MCP Agent needs about 1 GB.".into()
        } else {
            let last = text.lines().rfind(|l| !l.trim().is_empty()).unwrap_or("npm stopped without a message");
            format!("The install failed: {}", last.trim())
        })
    }

    /// Puts the waiting download in place. The agent must not be running.
    pub fn swap(&self) -> Result<(), String> {
        let (agent, next, old) = (self.agent(), self.next(), self.old());
        let _ = fs::remove_dir_all(&old);
        if agent.exists() { fs::rename(&agent, &old).map_err(|e| e.to_string())?; }
        fs::rename(&next, &agent).map_err(|e| { let _ = fs::rename(&old, &agent); e.to_string() })
    }

    pub fn accept(&self) { let _ = fs::remove_dir_all(self.old()); }

    /// Returns to the version before the last update. The agent must not be running.
    pub fn roll_back(&self) -> Result<(), String> {
        fs::remove_dir_all(self.agent()).map_err(|e| e.to_string())?;
        fs::rename(self.old(), self.agent()).map_err(|e| e.to_string())
    }

    /// The newest release, when it is newer than `than` and wasn't already refused.
    pub fn newer(&self, than: &str, refused: Option<&str>) -> Option<String> {
        let latest = self.latest()?;
        (is_newer(&latest, than) && refused != Some(latest.as_str())).then_some(latest)
    }

    fn latest(&self) -> Option<String> {
        let r = http().get("https://registry.npmjs.org/comfyui-mcp/latest").call().ok()?;
        Some(r.into_json::<Value>().ok()?["version"].as_str()?.to_owned())
    }

    fn claude(&self) -> Option<PathBuf> {
        let scope = self.agent().join("node_modules/@anthropic-ai");
        let mut found: Vec<_> = fs::read_dir(scope).ok()?.flatten()
            .filter(|e| e.file_name().to_string_lossy().starts_with("claude-agent-sdk-"))
            .map(|e| e.path().join(if cfg!(windows) { "claude.exe" } else { "claude" }))
            .filter(|p| p.is_file()).collect();
        found.sort_by_key(|p| p.to_string_lossy().contains("musl"));
        found.into_iter().next()
    }

    pub fn signed_in(&self) -> Result<bool, String> {
        let claude = self.claude().ok_or("Claude wasn't included in the install.")?;
        let out = self.command(&claude).args(["auth", "status"]).output().map_err(|e| e.to_string())?;
        let json: Value = serde_json::from_slice(&out.stdout).map_err(|_| "Claude didn't report whether you're signed in.")?;
        Ok(json["loggedIn"].as_bool().unwrap_or(false))
    }

    /// Runs Claude's own sign-in, which opens the browser. The app never sees
    /// the account's credentials. `link` gets the page address Claude prints.
    pub fn sign_in(&self, started: impl FnOnce(u32), link: impl Fn(String)) -> Result<(), String> {
        let claude = self.claude().ok_or("Claude wasn't included in the install.")?;
        let mut child = self.command(&claude).args(["auth", "login", "--claudeai"])
            .stdout(Stdio::piped()).stderr(Stdio::null()).spawn().map_err(|e| e.to_string())?;
        started(child.id());
        if let Some(out) = child.stdout.take() {
            for line in BufReader::new(out).lines().map_while(Result::ok) {
                if let Some(url) = line.split_whitespace().find(|w| w.starts_with("https://")) { link(url.to_owned()); }
            }
        }
        let ok = child.wait().map_err(|e| e.to_string())?.success();
        if ok { Ok(()) } else { Err("Sign-in didn't finish.".into()) }
    }

    /// The AI agents on this computer, as the bridge itself sees them.
    pub fn list_agents(&self) -> Option<Vec<AgentInfo>> {
        let mut child = self.command(&self.node).arg(Self::entry(&self.agent())).arg("agents")
            .current_dir(&self.data).stdout(Stdio::piped()).stderr(Stdio::null()).spawn().ok()?;
        let mut out = child.stdout.take()?;
        let reader = std::thread::spawn(move || { let mut s = String::new(); let _ = out.read_to_string(&mut s); s });
        // Versions without this command start a server instead and never finish.
        let started = Instant::now();
        while !reader.is_finished() && started.elapsed() < Duration::from_secs(20) { std::thread::sleep(Duration::from_millis(50)); }
        if !reader.is_finished() { stop(child); return None; }
        let _ = child.wait();
        serde_json::from_str(reader.join().ok()?.lines().last()?).ok()
    }

    /// `chosen` is the agent picked in this app and when, so the panel follows it once.
    pub fn start(&self, url: &str, chosen: Option<(&str, u64)>, token: &str) -> Result<Child, String> {
        // Each start begins a new log, but what the app itself noted stays.
        let before = fs::read(self.log()).unwrap_or_default();
        fs::write(self.log(), app_notes(&String::from_utf8_lossy(&before))).map_err(|e| e.to_string())?;
        let log = File::options().append(true).open(self.log()).map_err(|e| e.to_string())?;
        let err = log.try_clone().map_err(|e| e.to_string())?;
        let mut command = self.command(&self.node);
        if let Some((id, at)) = chosen {
            command.env("PANEL_AGENT_BACKEND", id).env("COMFYUI_MCP_AGENT_CHOSEN_AT", at.to_string());
        }
        command
            .arg(Self::entry(&self.agent())).args(["connect", url])
            .env("COMFYUI_MCP_CONSOLE_TOKEN", token)
            .current_dir(&self.data)
            // The app installs updates itself, and must keep owning the process.
            .env("COMFYUI_MCP_AUTO_UPDATE_DISABLE", "1")
            .env("COMFYUI_MCP_AUTORESTART", "0")
            .stdout(log).stderr(err)
            .spawn().map_err(|e| e.to_string())
            .inspect(|c| { let _ = fs::write(self.data.join("agent.pid"), c.id().to_string()); })
    }

    /// If this app was killed, its agent lives on with nobody in charge. Stop
    /// that one, after checking the recorded process really is ours: the number
    /// may belong to something else by now.
    pub fn stop_leftover(&self) {
        let file = self.data.join("agent.pid");
        let Some(pid) = fs::read_to_string(&file).ok().and_then(|t| t.trim().parse::<u32>().ok()) else { return };
        let _ = fs::remove_file(&file);
        #[cfg(unix)]
        let out = Command::new("ps").args(["-ww", "-o", "command=", "-p", &pid.to_string()]).output();
        #[cfg(windows)]
        let out = self.command(Path::new("powershell.exe")).args(["-NoProfile", "-NonInteractive", "-Command",
            &format!("(Get-CimInstance Win32_Process -Filter 'ProcessId={pid}').CommandLine")]).output();
        let ours = out.is_ok_and(|o| String::from_utf8_lossy(&o.stdout).contains(&*Self::entry(&self.agent()).to_string_lossy()));
        if !ours { return; }
        kill_tree(pid);
        for _ in 0..60 {
            if !agent_listening() { return; }
            std::thread::sleep(Duration::from_millis(100));
        }
    }

    /// Adds the app's own line to the agent's log, which is the one people can open.
    pub fn note(&self, line: &str) {
        if let Ok(mut f) = File::options().create(true).append(true).open(self.log()) { let _ = writeln!(f, "{NOTE}{line}"); }
    }

    pub fn last_log_line(&self) -> String {
        let mut text = String::new();
        if let Ok(f) = File::open(self.log()) { let _ = f.take(200_000).read_to_string(&mut text); }
        text.lines().rfind(|l| !l.trim().is_empty() && !l.starts_with(NOTE)).unwrap_or("").trim().chars().take(200).collect()
    }
}

fn is_newer(a: &str, b: &str) -> bool {
    matches!((semver::Version::parse(a), semver::Version::parse(b)), (Ok(a), Ok(b)) if a > b)
}

fn size(dir: &Path) -> u64 {
    fs::read_dir(dir).into_iter().flatten().flatten().map(|e| match e.metadata() {
        Ok(m) if m.is_dir() => size(&e.path()),
        Ok(m) => m.len(),
        Err(_) => 0,
    }).sum()
}

pub fn stop(mut child: Child) {
    #[cfg(unix)]
    unsafe { libc::kill(child.id() as i32, libc::SIGTERM); }
    #[cfg(windows)]
    kill_tree(child.id());
    for _ in 0..60 {
        if !matches!(child.try_wait(), Ok(None)) { return; }
        std::thread::sleep(Duration::from_millis(100));
    }
    let _ = child.kill();
    let _ = child.wait();
}

pub fn kill_tree(pid: u32) {
    #[cfg(unix)]
    unsafe { libc::kill(pid as i32, libc::SIGTERM); }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let _ = Command::new("taskkill").args(["/PID", &pid.to_string(), "/T", "/F"]).creation_flags(0x0800_0000).output();
    }
}

pub fn bridge_port() -> u16 {
    std::env::var("COMFYUI_MCP_BRIDGE_PORT").ok().and_then(|p| p.trim().parse().ok()).unwrap_or(9199)
}

pub fn agent_listening() -> bool {
    TcpStream::connect_timeout(&SocketAddr::from(([127, 0, 0, 1], bridge_port())), Duration::from_millis(400)).is_ok()
}

fn http() -> ureq::Agent {
    ureq::AgentBuilder::new().timeout_connect(Duration::from_secs(3)).timeout(Duration::from_secs(6)).build()
}

/// "192.168.1.20:8188/" and a copied "http://…/#tab" both mean the server itself.
pub fn clean_url(input: &str) -> Option<String> {
    let t = input.trim();
    let t = if t.contains("://") { t.to_owned() } else { format!("http://{t}") };
    let (scheme, rest) = t.split_once("://")?;
    if scheme != "http" && scheme != "https" { return None; }
    let rest = rest.split(['?', '#']).next()?.trim_end_matches('/');
    let host = rest.split('/').next()?;
    if host.is_empty() || host.contains('@') || host.contains(char::is_whitespace) { return None; }
    Some(format!("{scheme}://{rest}"))
}

pub fn is_local(url: &str) -> bool {
    url::Url::parse(url).is_ok_and(|u| matches!(u.host_str(), Some("localhost" | "127.0.0.1" | "[::1]")))
}

/// "localhost" and "127.0.0.1" are one ComfyUI when the port is the same too.
pub fn same_local(a: &str, b: &str) -> bool {
    let port = |u: &str| url::Url::parse(u).ok().and_then(|u| u.port_or_known_default());
    is_local(a) && is_local(b) && port(a) == port(b)
}

pub enum Comfy { Missing, NoPanel, Ready }

pub fn check_comfy(url: &str) -> Comfy {
    let get = |path: &str| get_json(url, path);
    match get("/system_stats") {
        Some(v) if v["system"].is_object() => {}
        _ => return Comfy::Missing,
    }
    let has_panel = get("/extensions").and_then(|v| v.as_array().cloned()).is_some_and(|files| {
        files.iter().filter_map(Value::as_str).any(|f| f.ends_with("/comfyui-mcp-panel.js"))
    });
    if has_panel { Comfy::Ready } else { Comfy::NoPanel }
}

fn get_json(url: &str, path: &str) -> Option<Value> {
    http().get(&format!("{url}{path}")).call().ok()?.into_json().ok()
}

const PANEL: &str = "comfyui-agent-panel";

/// Adds the panel through ComfyUI Manager, then restarts ComfyUI so it loads.
/// `say` reports each stage and returns false to stop. Three Manager
/// generations are in use, and each takes a different request.
pub fn add_panel(url: &str, say: impl Fn(&str) -> bool) -> Result<(), String> {
    let by_hand = |why: &str| format!(
        "{why} You can add “ComfyUI MCP | Agent Panel” from ComfyUI's Manager instead.");
    let stopped = || "Stopped".to_owned();
    let status = |prefix: &str| get_json(url, &format!("{prefix}/manager/queue/status"))
        .filter(|v| v["is_processing"].is_boolean());
    let v2 = status("/v2").is_some();
    if !v2 && status("").is_none() {
        return Err(by_hand("ComfyUI Manager isn't answering."));
    }
    let prefix = if v2 { "/v2" } else { "" };
    // While it loads its catalogue, Manager can take most of a minute to answer.
    let patient = ureq::AgentBuilder::new().timeout(Duration::from_secs(45)).build();
    let post = |path: &str, body: Value| match patient.post(&format!("{url}{prefix}{path}")).send_json(body) {
        Ok(_) => Ok(()),
        Err(ureq::Error::Status(code, _)) => Err(code),
        Err(_) => Err(0),
    };

    if !say("Adding the Agent panel…") { return Err(stopped()); }
    let id = format!("comfyui-mcp-desktop-{}", std::process::id());
    let pack = serde_json::json!({ "ui_id": id, "id": PANEL, "version": "latest", "selected_version": "latest",
        "channel": "default", "mode": "remote" });
    let send = || {
        let sent = if v2 {
            let task = serde_json::json!({ "ui_id": id, "client_id": id, "kind": "install", "params": pack });
            match post("/manager/queue/task", task) {
                // The newer Manager in its older mode refuses single tasks.
                Err(404 | 405) => post("/manager/queue/batch", serde_json::json!({ "install": [pack] })),
                other => other,
            }
        } else { post("/manager/queue/install", pack.clone()) };
        if sent.is_ok() && post("/manager/queue/start", serde_json::json!({})) == Err(405) {
            let _ = http().get(&format!("{url}{prefix}/manager/queue/start")).call();
        }
        sent
    };
    let listed = || get_json(url, &format!("{prefix}/customnode/installed")).is_some_and(|v| v.to_string().contains(PANEL));
    let busy = || status(prefix).is_none_or(|v| v["is_processing"] == true);
    const LIMIT: Duration = Duration::from_secs(8 * 60);
    let gave_up = || "Manager couldn't load its list of add-ons. Restart ComfyUI, then try again.".to_owned();
    let started = Instant::now();
    loop {
        match send() {
            // 0 is no answer in time: still loading, so ask again below.
            Ok(()) | Err(0) => {}
            Err(403) => return Err(by_hand("Manager's security setting blocks this.")),
            Err(code) => return Err(by_hand(&format!("Manager refused the install (error {code})."))),
        }
        let sent = Instant::now();
        while sent.elapsed() < Duration::from_secs(15) || busy() {
            if listed() && !busy() { break; }
            if started.elapsed() > LIMIT { return Err(gave_up()); }
            std::thread::sleep(Duration::from_secs(2));
            let loading = started.elapsed() > Duration::from_secs(20);
            let text = if loading { "Waiting for ComfyUI's add-on list. This can take a few minutes." } else { "Adding the Agent panel…" };
            if !say(text) { return Err(stopped()); }
        }
        if listed() { break; }
        // A Manager that has just started rejects every install until it has
        // loaded its catalogue, and only says so in ComfyUI's log. Ask again.
        if started.elapsed() > LIMIT { return Err(gave_up()); }
    }

    // A restart would throw away whatever ComfyUI is making.
    while get_json(url, "/queue").is_some_and(|q| ["queue_running", "queue_pending"].iter()
        .any(|k| q[*k].as_array().is_some_and(|a| !a.is_empty()))) {
        if !say("Panel added. ComfyUI restarts when its queue is finished.") { return Err(stopped()); }
        std::thread::sleep(Duration::from_secs(3));
    }
    if !say("Restarting ComfyUI…") { return Err(stopped()); }
    match post("/manager/reboot", serde_json::json!({})) {
        Err(404 | 405) => { let _ = http().get(&format!("{url}{prefix}/manager/reboot")).call(); }
        Err(403) => return Err("The panel is added. Restart ComfyUI to load it.".into()),
        // ComfyUI often goes down before it can answer.
        _ => {}
    }
    for _ in 0..90 {
        std::thread::sleep(Duration::from_secs(2));
        if matches!(check_comfy(url), Comfy::Ready) { return Ok(()); }
        if !say("Restarting ComfyUI…") { return Err(stopped()); }
    }
    Err("The panel is added, but ComfyUI hasn't come back. Start it again, then press Check again.".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn addresses() {
        assert_eq!(clean_url(" 192.168.1.20:8188/ ").as_deref(), Some("http://192.168.1.20:8188"));
        assert_eq!(clean_url("http://127.0.0.1:8188/#a-b").as_deref(), Some("http://127.0.0.1:8188"));
        assert_eq!(clean_url("https://pod.example.com/comfy/?x=1").as_deref(), Some("https://pod.example.com/comfy"));
        for bad in ["", "http://", "file:///etc", "http://a@b", "two words"] { assert_eq!(clean_url(bad), None, "{bad}"); }
    }

    #[test]
    fn local_means_this_computer_only() {
        for u in ["http://127.0.0.1:8188", "http://localhost:8000", "http://[::1]:8188"] { assert!(is_local(u), "{u}"); }
        for u in ["http://192.168.1.20:8188", "https://localhost.example.com", "https://pod.example.com"] { assert!(!is_local(u), "{u}"); }
    }

    #[test]
    fn one_local_comfyui_has_several_names() {
        assert!(same_local("http://localhost:8188", "http://127.0.0.1:8188"));
        assert!(!same_local("http://localhost:8188", "http://127.0.0.1:8000"));
        assert!(!same_local("http://192.168.1.20:8188", "http://192.168.1.20:8188"));
    }

    #[test]
    fn versions() {
        assert!(is_newer("1.10.0", "1.9.3"));
        assert!(!is_newer("1.1.0", "1.1.0"));
        assert!(!is_newer("1.0.0", "1.1.0"));
        assert!(!is_newer("nonsense", "1.1.0"));
    }

    #[test]
    fn an_update_can_be_accepted_or_undone() {
        let data = std::env::temp_dir().join(format!("cmcp-swap-{}", std::process::id()));
        let p = Paths { node: PathBuf::new(), npm: PathBuf::new(), data: data.clone() };
        let put = |dir: PathBuf, v: &str| { fs::create_dir_all(&dir).unwrap(); fs::write(dir.join("v"), v).unwrap(); };
        let current = || fs::read_to_string(p.agent().join("v")).unwrap();
        put(p.agent(), "1");
        assert!(p.swap().is_err()); // nothing is waiting
        assert_eq!(current(), "1");
        put(p.next(), "2");
        p.swap().unwrap();
        assert_eq!(current(), "2");
        assert!(p.on_trial());
        p.roll_back().unwrap();
        assert_eq!(current(), "1");
        assert!(!p.on_trial());
        put(p.next(), "3");
        p.swap().unwrap();
        p.accept();
        assert_eq!(current(), "3");
        assert!(!p.on_trial());
        fs::remove_dir_all(data).unwrap();
    }

    #[test]
    fn a_new_log_keeps_only_the_apps_own_notes() {
        assert_eq!(app_notes("agent up\n[app] The app update didn't install: x\nagent down\n"), "[app] The app update didn't install: x\n");
        assert_eq!(app_notes(&"[app] n\n".repeat(30)).lines().count(), 20);
    }
}
