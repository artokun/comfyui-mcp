//! Everything the app does outside its window: installing the agent, finding
//! ComfyUI, and running the agent process.
use serde_json::Value;
use std::fs::{self, File};
use std::io::{Read, Write};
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
        #[cfg(target_os = "linux")]
        crate::linux::host_env(&mut c);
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

    /// Whether the waiting download can be put in place now. A running agent may be using
    /// the installed one. With none installed, any running one is from somewhere else.
    pub fn can_swap(&self, running: impl FnOnce() -> bool) -> bool {
        self.waiting().is_some() && (!self.installed() || !running())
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

    /// Whether Claude Code has a login or key on this computer. Only Claude knows
    /// every place one can be, so ask it. The app never sees the login itself.
    pub fn signed_in(&self) -> Result<bool, String> {
        let claude = self.claude().ok_or("Claude wasn't included in the install.")?;
        let out = self.command(&claude).args(["auth", "status"]).output().map_err(|e| e.to_string())?;
        let json: Value = serde_json::from_slice(&out.stdout).map_err(|_| "Claude didn't report whether you're signed in.")?;
        Ok(json["loggedIn"].as_bool().unwrap_or(false))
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

    /// Whether this version can start and stop pods. Asking it would start a server in
    /// versions that don't know the word, so look for the part itself.
    pub fn has_pods(&self) -> bool { self.agent().join("node_modules/comfyui-mcp/dist/services/pods-command.js").is_file() }

    /// Starts the command that manages Runpod pods. It ends when its input closes.
    pub fn pods(&self) -> std::io::Result<Child> {
        self.command(&self.node).arg(Self::entry(&self.agent())).arg("pods").current_dir(&self.data)
            .stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null()).spawn()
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
            .arg(Self::entry(&self.agent())).args(["connect", url, "--control-stdio"])
            .env("COMFYUI_MCP_CONSOLE_TOKEN", token)
            .current_dir(&self.data)
            // The app installs updates itself, and must keep owning the process.
            .env("COMFYUI_MCP_AUTO_UPDATE_DISABLE", "1")
            .env("COMFYUI_MCP_AUTORESTART", "0")
            // The panel in ComfyUI is still the agent's to update.
            .env("COMFYUI_MCP_PANEL_AUTO_UPDATE", "1")
            // Home opens the pairing link, so the bridge needn't write it into the log.
            .env("COMFYUI_MCP_QUIET_PAIRING", "1")
            .stdin(Stdio::piped()).stdout(log).stderr(err)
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
        let out = self.command(Path::new("ps")).args(["-ww", "-o", "command=", "-p", &pid.to_string()]).output();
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

    fn app_update(&self) -> PathBuf { self.data.join("app-update") }
    #[cfg(any(windows, test))]
    pub fn installer(&self) -> PathBuf { self.data.join("ComfyUI-MCP-update.exe") }

    /// Remembers the version being installed until a start shows how that went.
    pub fn app_update_started(&self, version: &str) { let _ = fs::write(self.app_update(), version); }
    pub fn app_update_settled(&self) { let _ = fs::remove_file(self.app_update()); }

    /// The version an earlier update was installing, if this still isn't it.
    pub fn app_update_unfinished(&self, running: &str) -> Option<String> {
        let version = fs::read_to_string(self.app_update()).ok();
        self.app_update_settled();
        #[cfg(any(windows, test))]
        let _ = fs::remove_file(self.installer());
        version.filter(|v| is_newer(v, running))
    }

    #[cfg(windows)]
    fn app_copy(&self) -> PathBuf { self.data.join("app-copy") }

    /// Copies the installed app aside. Its folder is the one the bundled Node is in.
    #[cfg(windows)]
    pub fn copy_app(&self) -> std::io::Result<()> {
        self.forget_app_copy();
        copy_dir(self.node.parent().unwrap_or(Path::new("")), &self.app_copy())
    }

    #[cfg(windows)]
    pub fn forget_app_copy(&self) {
        // An installer that is still running may still need it.
        if self.app_update().exists() { return; }
        let _ = fs::remove_dir_all(self.app_copy());
        for left in [self.installer_pid(), self.after_installer()] { let _ = fs::remove_file(left); }
    }

    #[cfg(windows)]
    fn after_installer(&self) -> PathBuf { self.data.join("after-installer.js") }
    #[cfg(windows)]
    fn installer_pid(&self) -> PathBuf { self.data.join("app-update.pid") }
    #[cfg(windows)]
    pub fn installer_started(&self, pid: u32) { let _ = fs::write(self.installer_pid(), pid.to_string()); }

    /// Leaves a process behind that puts the copy back if the installer doesn't finish.
    #[cfg(windows)]
    pub fn watch_installer(&self, version: &str, product: &str) -> std::io::Result<()> {
        let (copy, exe) = (self.app_copy(), std::env::current_exe()?);
        let missing = || std::io::Error::from(std::io::ErrorKind::NotFound);
        let script = self.after_installer();
        let _ = fs::remove_file(self.installer_pid());
        fs::write(&script, include_str!("after-installer.js"))?;
        self.command(&copy.join(self.node.file_name().ok_or_else(missing)?)).arg(script)
            .arg(self.installer_pid()).args([version, product]).arg(exe.parent().ok_or_else(missing)?).arg(&copy)
            .arg(exe.file_name().ok_or_else(missing)?).arg(self.app_update())
            .current_dir(&self.data).stdout(Stdio::null()).stderr(Stdio::null()).spawn().map(drop)
    }

    /// Adds the app's own line to the agent's log, which is the one people can open.
    pub fn note(&self, line: &str) {
        if let Ok(mut f) = File::options().create(true).append(true).open(self.log()) { let _ = writeln!(f, "{NOTE}{line}"); }
    }

    /// Why the agent stopped, when its log ends with an error that says so.
    pub fn last_error(&self) -> Option<String> { error_in(&String::from_utf8_lossy(&fs::read(self.log()).ok()?)) }
}

fn error_in(log: &str) -> Option<String> {
    let line = log.lines().rev().take(60).filter(|l| !l.starts_with(NOTE) && !l.contains(PAIRING))
        .find(|l| l.contains("[ERROR]") || l.contains("Error:"))?;
    let text = line.split_once("[ERROR]").map_or(line, |(_, t)| t);
    Some(text.trim().chars().take(200).collect())
}

fn is_newer(a: &str, b: &str) -> bool {
    matches!((semver::Version::parse(a), semver::Version::parse(b)), (Ok(a), Ok(b)) if a > b)
}

#[cfg(any(windows, test))]
fn copy_dir(from: &Path, to: &Path) -> std::io::Result<()> {
    fs::create_dir_all(to)?;
    for e in fs::read_dir(from)? {
        let e = e?;
        let target = to.join(e.file_name());
        if e.file_type()?.is_dir() { copy_dir(&e.path(), &target)?; } else { fs::copy(e.path(), target)?; }
    }
    Ok(())
}

fn size(dir: &Path) -> u64 {
    fs::read_dir(dir).into_iter().flatten().flatten().map(|e| match e.metadata() {
        Ok(m) if m.is_dir() => size(&e.path()),
        Ok(m) => m.len(),
        Err(_) => 0,
    }).sum()
}

/// Asks the agent to stop, which it only does when nothing is in progress: no reply
/// being written, no render queued. Its answer goes into the log.
pub fn stop_when_idle(child: &mut Child) {
    if let Some(pipe) = child.stdin.as_mut() { let _ = pipe.write_all(b"{\"action\":\"stop\",\"id\":\"update\"}\n"); }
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

pub enum Port { Free, Bridge, Other }

/// Who has the bridge's port. Something else can be listening there.
pub fn bridge_port_owner() -> Port {
    if !agent_listening() { return Port::Free; }
    // The console says so; bridges without one still only speak WebSocket.
    if bridge_status().is_some() { return Port::Bridge; }
    match http().get(&format!("http://127.0.0.1:{}/", bridge_port())).call() {
        Err(ureq::Error::Status(426, _)) => Port::Bridge,
        _ if !agent_listening() => Port::Free,
        _ => Port::Other,
    }
}

/// The ComfyUI the running bridge works in, which a page that connects can change, and
/// whether its Agent panel is connected. Bridges before 1.3.0 don't say the second.
pub fn bridge_status() -> Option<(String, Option<bool>)> {
    let v = get_json(&console(), "/api/status")?;
    if v["bridge_port"].as_u64() != Some(bridge_port().into()) { return None; }
    Some((clean_url(v["comfyui_url"].as_str()?)?, v["panel_connected"].as_bool()))
}

const PAIRING: &str = "cmcp-pair=";

/// A ComfyUI elsewhere, over https, only talks to a browser that was paired with this
/// computer. Names the server the pairing is for.
pub fn pairing_origin(url: &str) -> Option<String> {
    let u = url::Url::parse(url).ok()?;
    (u.scheme() == "https" && !is_local(url)).then(|| u.origin().ascii_serialization())
}

/// The link that pairs the browser it is opened in. It holds a secret the bridge made
/// for this one server, so it goes to the browser and nowhere else.
pub fn pairing_link(url: &str) -> Option<String> {
    let origin = pairing_origin(url)?;
    let file = std::env::var_os("COMFYUI_MCP_BRIDGE_PAIRING_FILE").filter(|f| !f.is_empty()).map(PathBuf::from)
        .or_else(|| Some(std::env::home_dir()?.join(".comfyui-mcp/bridge-pairing.json")))?;
    let keys: Value = serde_json::from_slice(&fs::read(file).ok()?).ok()?;
    let key = keys["keys"][&origin].as_str().filter(|k| k.len() >= 32)?;
    Some(format!("{origin}/#{PAIRING}{key}"))
}

/// The address with the word that makes the Agent panel open itself. Older panels
/// ignore it. ComfyUI uses the part after # itself, and a pairing code is in it.
pub fn opening_panel(address: &str) -> String {
    let Ok(mut u) = url::Url::parse(address) else { return address.to_owned() };
    u.query_pairs_mut().append_pair("cmcp-open", "1");
    u.into()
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
    if !comfy_answers(url) { return Comfy::Missing; }
    let has_panel = get_comfy(url, "/extensions").and_then(|v| v.as_array().cloned()).is_some_and(|files| {
        files.iter().filter_map(Value::as_str).any(|f| f.ends_with("/comfyui-mcp-panel.js"))
    });
    if has_panel { Comfy::Ready } else { Comfy::NoPanel }
}

pub fn comfy_answers(url: &str) -> bool { get_comfy(url, "/system_stats").is_some_and(|v| v["system"].is_object()) }

/// How many jobs ComfyUI is running and has waiting, or None when it doesn't say.
pub fn comfy_jobs(url: &str) -> Option<(usize, usize)> {
    let v = get_comfy(url, "/queue")?;
    Some((v["queue_running"].as_array()?.len(), v["queue_pending"].as_array()?.len()))
}

/// Whether an address is on this network, which macOS only lets an app use once the
/// person allows it.
pub fn on_network(url: &str) -> bool {
    use std::net::IpAddr;
    network_address(url).is_some_and(|a| match a.ip() {
        IpAddr::V4(ip) => ip.is_private() || ip.is_link_local(),
        IpAddr::V6(ip) => ip.is_unique_local() || ip.is_unicast_link_local(),
    })
}

fn network_address(url: &str) -> Option<SocketAddr> {
    url::Url::parse(url).ok()?.socket_addrs(|| None).ok()?.into_iter().next()
}

/// Whether macOS says there is no way to an address. It always does while it blocks this
/// app from the network, but it can also say so for a computer that is off, or when this
/// one has no network. The answer doesn't tell which.
#[cfg(target_os = "macos")]
pub fn no_route(url: &str) -> bool {
    on_network(url) && network_address(url).is_some_and(|a| {
        TcpStream::connect_timeout(&a, Duration::from_secs(2)).is_err_and(|e| e.raw_os_error() == Some(libc::EHOSTUNREACH))
    })
}
#[cfg(not(target_os = "macos"))]
pub fn no_route(_: &str) -> bool { false }

/// ComfyUI is moving its routes under /api. Older ones only have the plain path.
fn get_comfy(url: &str, path: &str) -> Option<Value> {
    match http().get(&format!("{url}/api{path}")).call() {
        Ok(r) => r.into_json().ok().or_else(|| get_json(url, path)),
        Err(ureq::Error::Status(..)) => get_json(url, path),
        Err(_) => None,
    }
}

fn get_json(url: &str, path: &str) -> Option<Value> {
    http().get(&format!("{url}{path}")).call().ok()?.into_json().ok()
}

const PANEL: &str = "comfyui-agent-panel";
pub const ADDING: &str = "Adding the Agent panel…";
/// Older panels can't pair a browser, which a remote ComfyUI needs.
const OLDEST_PANEL: &str = "1.2.2";

/// The registry's newest panel. Manager's own "latest" can be an older one, which it
/// may also refuse to install, so Manager is asked for this exact version.
fn newest_panel() -> Option<String> {
    let v = get_json("https://api.comfy.org", &format!("/nodes/{PANEL}/install"))?;
    let offered = matches!(v["status"].as_str(), Some("NodeVersionStatusActive" | "NodeVersionStatusPending"));
    v["version"].as_str().filter(|v| offered && !is_newer(OLDEST_PANEL, v)).map(Into::into)
}

#[derive(Debug, PartialEq)]
enum Refusal { Stopped, Security, Failed(String) }

/// What Manager's history says about one install.
fn install_result(result: &str) -> Result<(), Refusal> {
    match result {
        "success" | "skip" => Ok(()),
        "failed" => Err(Refusal::Security),
        r if r.contains("not allowed") => Err(Refusal::Security),
        r => Err(Refusal::Failed(r.to_owned())),
    }
}

/// Adds the panel through ComfyUI Manager, then restarts ComfyUI so it loads.
/// `say` reports each stage and returns false to stop. Three Manager
/// generations are in use, and each takes a different request.
pub fn add_panel(url: &str, say: impl Fn(&str) -> bool) -> Result<(), String> {
    const RESTARTING: &str = "Restarting ComfyUI. This can take a few minutes.";
    let by_hand = |why: &str| format!("{why} To add it yourself, run this in ComfyUI's custom_nodes folder, then \
        restart ComfyUI: git clone https://github.com/artokun/comfyui-mcp-panel");
    let stopped = || "Stopped".to_owned();
    let status = |prefix: &str| get_json(url, &format!("{prefix}/manager/queue/status"))
        .filter(|v| v["is_processing"].is_boolean());
    if !say(ADDING) { return Err(stopped()); }
    let v2 = status("/v2").is_some();
    if !v2 && status("").is_none() {
        return Err("ComfyUI Manager is off or not installed. Start ComfyUI with --enable-manager, then check again.".into());
    }
    let prefix = if v2 { "/v2" } else { "" };
    // While it loads its catalogue, Manager can take most of a minute to answer.
    let patient = ureq::AgentBuilder::new().timeout(Duration::from_secs(45)).build();
    let post = |path: &str, body: Value| match patient.post(&format!("{url}{prefix}{path}")).send_json(body) {
        Ok(_) => Ok(()),
        Err(ureq::Error::Status(code, _)) => Err(code),
        Err(_) => Err(0),
    };
    let send = |id: &str, version: &str| {
        let pack = serde_json::json!({ "ui_id": id, "id": PANEL, "version": version, "selected_version": version,
            "channel": "default", "mode": "remote" });
        let sent = if v2 {
            let task = serde_json::json!({ "ui_id": id, "client_id": id, "kind": "install", "params": pack });
            match post("/manager/queue/task", task) {
                // The newer Manager in its older mode refuses single tasks.
                Err(404 | 405) => post("/manager/queue/batch", serde_json::json!({ "install": [pack] })),
                other => other,
            }
        } else { post("/manager/queue/install", pack) };
        if sent.is_ok() && post("/manager/queue/start", serde_json::json!({})) == Err(405) {
            let _ = http().get(&format!("{url}{prefix}/manager/queue/start")).call();
        }
        sent
    };
    let history = |id: &str| get_json(url, &format!("/v2/manager/queue/history?ui_id={id}")).filter(|v| v.get("history").is_some());
    // Manager answers a request before acting on it, so this waits for what came of it.
    let install = |version: &str, attempt: u32, text: &str| -> Result<(), Refusal> {
        let id = format!("comfyui-mcp-desktop-{}-{version}-{attempt}", std::process::id());
        let keeps_history = v2 && history(&id).is_some();
        match send(&id, version) {
            Ok(()) | Err(0) => {}
            Err(403) => return Err(Refusal::Security),
            Err(code) => return Err(Refusal::Failed(format!("error {code}"))),
        }
        let started = Instant::now();
        while started.elapsed() < Duration::from_secs(if keeps_history { 180 } else { 60 }) {
            if !say(text) { return Err(Refusal::Stopped); }
            if keeps_history {
                if let Some(r) = history(&id).and_then(|v| v["history"]["result"].as_str().map(str::to_owned)) { return install_result(&r); }
            } else {
                let listed = get_json(url, &format!("{prefix}/customnode/installed")).is_some_and(|v| v.to_string().contains(PANEL));
                if listed && status(prefix).is_some_and(|v| v["is_processing"] == false) { return Ok(()); }
            }
            std::thread::sleep(Duration::from_secs(1));
        }
        Err(Refusal::Failed("no answer".into()))
    };

    let mut added = match newest_panel() {
        Some(v) => install(&v, 0, ADDING),
        None => Err(Refusal::Failed("the Comfy Registry didn't answer".into())),
    };
    if matches!(added, Err(Refusal::Failed(_))) {
        // The panel's newest code instead. Manager finds it in its catalogue, which it
        // loads for the first minutes after ComfyUI starts.
        let started = Instant::now();
        for attempt in 0.. {
            let text = if attempt == 0 { ADDING } else { "Waiting for ComfyUI's add-on list. This can take a few minutes." };
            added = install("nightly", attempt, text);
            if !matches!(added, Err(Refusal::Failed(_))) || started.elapsed() > Duration::from_secs(4 * 60) { break; }
            for _ in 0..10 {
                if !say(text) { return Err(stopped()); }
                std::thread::sleep(Duration::from_secs(1));
            }
        }
    }
    match added {
        Ok(()) => {}
        Err(Refusal::Stopped) => return Err(stopped()),
        Err(Refusal::Security) => return Err(by_hand("ComfyUI Manager's security setting doesn't allow this.")),
        Err(Refusal::Failed(why)) => return Err(by_hand(&format!("ComfyUI Manager couldn't add the panel ({}).", why.trim_end_matches('.')))),
    }

    // A restart would throw away whatever ComfyUI is making.
    while get_comfy(url, "/queue").is_some_and(|q| ["queue_running", "queue_pending"].iter()
        .any(|k| q[*k].as_array().is_some_and(|a| !a.is_empty()))) {
        if !say("Panel added. ComfyUI restarts when its queue is finished.") { return Err(stopped()); }
        std::thread::sleep(Duration::from_secs(3));
    }
    if !say(RESTARTING) { return Err(stopped()); }
    match post("/manager/reboot", serde_json::json!({})) {
        Err(404 | 405) => { let _ = http().get(&format!("{url}{prefix}/manager/reboot")).call(); }
        Err(403) => return Err("The panel is added. Restart ComfyUI to load it.".into()),
        // ComfyUI often goes down before it can answer.
        _ => {}
    }
    for _ in 0..150 {
        std::thread::sleep(Duration::from_secs(2));
        if matches!(check_comfy(url), Comfy::Ready) {
            let version = get_comfy(url, "/comfyui_mcp_panel/version").and_then(|v| v["version"].as_str().map(str::to_owned));
            return match version {
                Some(v) if !is_newer(OLDEST_PANEL, &v) => Ok(()),
                old => Err(by_hand(&format!("ComfyUI Manager added panel {}, which is too old. Remove it there first.", old.as_deref().unwrap_or("1.0")))),
            };
        }
        if !say(RESTARTING) { return Err(stopped()); }
    }
    Err("The panel is added, but ComfyUI hasn't come back. Start it again.".into())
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

    #[cfg(unix)]
    #[test]
    fn every_login_claude_code_accepts_counts_and_asking_starts_none() {
        use std::os::unix::fs::PermissionsExt;
        let data = std::env::temp_dir().join(format!("cmcp-login-{}", std::process::id()));
        let p = Paths { node: PathBuf::new(), npm: PathBuf::new(), data: data.clone() };
        let dir = p.agent().join("node_modules/@anthropic-ai/claude-agent-sdk-test");
        fs::create_dir_all(&dir).unwrap();
        assert!(p.signed_in().is_err());
        // Like the real one, it exits with 1 when there is no login.
        fs::write(dir.join("claude"), "#!/bin/sh\ncd \"$(dirname \"$0\")\"\necho \"$*\" >> asked\ncat answer\ngrep -q true answer\n").unwrap();
        fs::set_permissions(dir.join("claude"), fs::Permissions::from_mode(0o755)).unwrap();
        let says = |answer: String| { fs::write(dir.join("answer"), answer).unwrap(); p.signed_in() };
        assert_eq!(says(r#"{"loggedIn":false,"authMethod":"none"}"#.into()), Ok(false));
        for how in ["claude.ai", "oauth_token", "api_key", "api_key_helper", "third_party"] {
            assert_eq!(says(format!(r#"{{"loggedIn":true,"authMethod":"{how}"}}"#)), Ok(true), "{how}");
        }
        assert!(says("not JSON".into()).is_err());
        assert!(fs::read_to_string(dir.join("asked")).unwrap().lines().all(|l| l == "auth status"));
        let _ = fs::remove_dir_all(&data);
    }

    #[test]
    fn only_a_remote_https_comfyui_needs_pairing() {
        assert_eq!(pairing_origin("https://ABC-8188.proxy.runpod.net/x").as_deref(), Some("https://abc-8188.proxy.runpod.net"));
        assert_eq!(pairing_origin("https://pod.example.com:8443").as_deref(), Some("https://pod.example.com:8443"));
        for u in ["http://192.168.1.20:8188", "https://localhost:8188", "http://127.0.0.1:8188"] { assert_eq!(pairing_origin(u), None, "{u}"); }
    }

    #[test]
    fn an_opened_address_asks_for_the_panel_before_the_hash() {
        for (address, opened) in [
            ("http://127.0.0.1:8188", "http://127.0.0.1:8188/?cmcp-open=1"),
            ("http://192.168.1.20:8188/comfy", "http://192.168.1.20:8188/comfy?cmcp-open=1"),
            ("http://192.168.1.20:8188/comfy/?a=b%20c&d", "http://192.168.1.20:8188/comfy/?a=b%20c&d&cmcp-open=1"),
            ("https://pod.example.com/#cmcp-pair=a-b_c", "https://pod.example.com/?cmcp-open=1#cmcp-pair=a-b_c"),
            ("https://pod.example.com/?a=b#cmcp-pair=a-b_c", "https://pod.example.com/?a=b&cmcp-open=1#cmcp-pair=a-b_c"),
        ] { assert_eq!(opening_panel(address), opened); }
    }

    #[test]
    fn managers_answers() {
        assert_eq!(install_result("success"), Ok(()));
        assert_eq!(install_result("failed"), Err(Refusal::Security));
        assert_eq!(install_result("This action is not allowed by the current security configuration."), Err(Refusal::Security));
        assert_eq!(install_result("Cannot resolve install target: 'x@nightly'"), Err(Refusal::Failed("Cannot resolve install target: 'x@nightly'".into())));
    }

    #[test]
    fn the_reason_for_a_stop_is_an_error_and_never_a_secret() {
        assert_eq!(error_in("[t] [ERROR] port in use\n[t] [INFO] keyed providers: none\n").as_deref(), Some("port in use"));
        assert_eq!(error_in("[t] [INFO] keyed providers: none\n"), None);
        assert_eq!(error_in("Error: open https://pod.example/#cmcp-pair=abc\n"), None);
        assert_eq!(error_in("Error: open https://pod.example/?cmcp-open=1#cmcp-pair=abc\n"), None);
    }

    #[test]
    fn addresses_on_this_network() {
        for u in ["http://192.168.1.20:8188", "http://10.0.0.5", "http://[fd00::1]:8188"] { assert!(on_network(u), "{u}"); }
        for u in ["http://127.0.0.1:8188", "http://8.8.8.8", "https://100.64.0.1", "nonsense"] { assert!(!on_network(u), "{u}"); }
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
    fn an_agent_from_elsewhere_holds_up_an_update_but_not_the_first_install() {
        let data = std::env::temp_dir().join(format!("cmcp-first-{}", std::process::id()));
        let p = Paths { node: PathBuf::new(), npm: PathBuf::new(), data: data.clone() };
        let put = |root: PathBuf| {
            let package = root.join("node_modules/comfyui-mcp");
            fs::create_dir_all(package.join("dist")).unwrap();
            fs::write(package.join("package.json"), r#"{"version":"1.2.2"}"#).unwrap();
            fs::write(package.join("dist/index.js"), "").unwrap();
        };
        assert!(!p.can_swap(|| false)); // nothing is waiting
        put(p.next());
        assert!(p.can_swap(|| true));
        p.swap().unwrap();
        assert!(p.installed());
        put(p.next());
        assert!(!p.can_swap(|| true));
        assert!(p.can_swap(|| false));
        fs::remove_dir_all(data).unwrap();
    }

    #[test]
    fn a_folder_is_copied_whole() {
        let root = std::env::temp_dir().join(format!("cmcp-copy-{}", std::process::id()));
        fs::create_dir_all(root.join("a/npm/bin")).unwrap();
        fs::write(root.join("a/app.exe"), "app").unwrap();
        fs::write(root.join("a/npm/bin/npm.js"), "npm").unwrap();
        copy_dir(&root.join("a"), &root.join("b")).unwrap();
        assert_eq!(fs::read_to_string(root.join("b/app.exe")).unwrap(), "app");
        assert_eq!(fs::read_to_string(root.join("b/npm/bin/npm.js")).unwrap(), "npm");
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn an_unfinished_app_update_is_noticed_once() {
        let data = std::env::temp_dir().join(format!("cmcp-app-update-{}", std::process::id()));
        fs::create_dir_all(&data).unwrap();
        let p = Paths { node: PathBuf::new(), npm: PathBuf::new(), data: data.clone() };
        assert_eq!(p.app_update_unfinished("0.1.0"), None);
        p.app_update_started("0.2.0");
        fs::write(p.installer(), "x").unwrap();
        assert_eq!(p.app_update_unfinished("0.1.0").as_deref(), Some("0.2.0"));
        assert!(!p.installer().exists());
        assert_eq!(p.app_update_unfinished("0.1.0"), None);
        p.app_update_started("0.2.0");
        assert_eq!(p.app_update_unfinished("0.2.0"), None); // it installed
        fs::remove_dir_all(data).unwrap();
    }

    #[test]
    fn a_new_log_keeps_only_the_apps_own_notes() {
        assert_eq!(app_notes("agent up\n[app] The app update didn't install: x\nagent down\n"), "[app] The app update didn't install: x\n");
        assert_eq!(app_notes(&"[app] n\n".repeat(30)).lines().count(), 20);
    }
}
