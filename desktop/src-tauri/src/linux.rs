//! What an AppImage needs beyond a .deb. Its launcher points programs at the libraries
//! bundled in the image, and nothing on the system knows the app is there.
use std::collections::BTreeMap;
use std::ffi::{OsStr, OsString};
use std::fs;
use std::os::unix::ffi::{OsStrExt, OsStringExt};
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};
use tauri::AppHandle;

const SCHEME: &str = "x-scheme-handler/comfyui-mcp";
const ENTRY: &str = "io.artokun.comfyui-mcp-appimage.desktop";

/// The AppImage file this app runs from, and where its contents are mounted. The
/// variables alone prove nothing: another AppImage may have started this app.
fn appimage() -> Option<(PathBuf, PathBuf)> {
    let (file, mount) = (std::env::var_os("APPIMAGE")?, std::env::var_os("APPDIR")?);
    let inside = std::env::current_exe().ok()?.starts_with(fs::canonicalize(&mount).ok()?);
    inside.then(|| (file.into(), mount.into()))
}

/// Programs the app starts must not keep the image's own file handles open, or its
/// mount outlives the app for as long as they run. Call this before anything else.
pub fn keep_handles_private() {
    if appimage().is_none() { return; }
    for fd in fs::read_dir("/proc/self/fd").into_iter().flatten().flatten().filter_map(|e| e.file_name().to_str()?.parse::<i32>().ok()) {
        if fd > 2 { unsafe { libc::fcntl(fd, libc::F_SETFD, libc::FD_CLOEXEC); } }
    }
}

/// Gives a program the environment the app itself was started with, without the image's
/// folders. Anything already set on the command counts too.
pub fn host_env(c: &mut Command) {
    let Some((_, mount)) = appimage() else { return };
    let mounts = [fs::canonicalize(&mount).unwrap_or_default(), mount];
    let mut vars: BTreeMap<OsString, Option<OsString>> = std::env::vars_os().map(|(k, v)| (k, Some(v))).collect();
    vars.extend(c.get_envs().map(|(k, v)| (k.to_owned(), v.map(OsStr::to_owned))));
    for (name, value) in vars {
        let Some(value) = value else { continue };
        match without_image(&name, &value, &mounts) {
            Some(v) if v == value => {}
            Some(v) => { c.env(name, v); }
            None => { c.env_remove(name); }
        }
    }
    // The launcher also moves into the image, which can't be unmounted while in use.
    c.current_dir(home());
}

fn home() -> PathBuf { std::env::var_os("HOME").map(PathBuf::from).filter(|h| h.is_dir()).unwrap_or_else(|| "/".into()) }

/// A variable as it was before the AppImage's launcher changed it. None if it wasn't set.
fn without_image(name: &OsStr, value: &OsStr, mounts: &[PathBuf]) -> Option<OsString> {
    // Set by the launcher outright, whatever they were before.
    let own = ["APPDIR", "APPIMAGE", "ARGV0", "OWD", "GTK_THEME", "PYTHONDONTWRITEBYTECODE"];
    if own.iter().any(|o| name == *o) { return None; }
    let parts: Vec<&[u8]> = value.as_bytes().split(|b| *b == b':').collect();
    let ours = |p: &&[u8]| mounts.iter().any(|m| Path::new(OsStr::from_bytes(p)).starts_with(m));
    if !parts.iter().any(|p| ours(&p)) { return Some(value.to_owned()); }
    let mut kept: Vec<&[u8]> = parts.into_iter().filter(|p| !p.is_empty() && !ours(p)).collect();
    // The launcher puts this one in front of what was there.
    if name == "XDG_DATA_DIRS" && kept.first() == Some(&&b"/usr/share"[..]) { kept.remove(0); }
    (!kept.is_empty()).then(|| OsString::from_vec(kept.join(&b':')))
}

/// Opens a page or file with the person's own program. False outside an AppImage,
/// where the usual way works.
pub fn open(target: &str) -> bool {
    if appimage().is_none() { return false; }
    let ways = open::commands(target);
    std::thread::spawn(move || for mut c in ways {
        host_env(&mut c);
        c.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).process_group(0);
        let started = Instant::now();
        let Ok(status) = c.status() else { continue };
        // One that ran for a while had opened something, however it ended.
        if status.success() || started.elapsed() > Duration::from_secs(3) { return; }
    });
    true
}

/// Starts the updated AppImage in place of this one. Tauri's own restart hands it this
/// one's libraries, and on newer systems its launcher then can't even start. Returns
/// outside an AppImage, where Tauri's restart works. Call it on the main thread.
pub fn restart(app: &AppHandle) {
    let Some((file, _)) = appimage() else { return };
    app.cleanup_before_exit(); // lets go of the single-instance name
    let mut c = Command::new(file);
    host_env(&mut c);
    let _ = c.args(std::env::args_os().skip(1)).spawn();
    std::process::exit(0);
}

/// Makes `comfyui-mcp://` links open this AppImage, for this user only. It runs at every
/// start, because the file may have moved. An installed package keeps the link. If the
/// AppImage is deleted, `TryExec` makes the system ignore what is left here.
pub fn register_link(data: &Path) -> Result<(), String> {
    let dir = data.join("applications");
    let file = dir.join(ENTRY);
    let run = |program: &str, args: &[&OsStr]| {
        let mut c = Command::new(program);
        host_env(&mut c);
        c.args(args).stdin(Stdio::null()).stderr(Stdio::null()).output()
    };
    // Not every system has this tool, and `xdg-mime` below does without it.
    let refresh = || { let _ = run("update-desktop-database", &[dir.as_os_str()]); };
    if packaged(&data_dirs()) {
        if fs::remove_file(&file).is_ok() { refresh(); }
        return Ok(());
    }
    let Some((app, _)) = appimage() else { return Ok(()) };
    // GNOME's libraries can't start a program with a % in its path, however it is written.
    let entry = entry(app.to_str().filter(|p| !p.contains('%')).ok_or("move it to a folder with a simpler name")?);
    if fs::read_to_string(&file).ok().as_ref() != Some(&entry) {
        fs::create_dir_all(&dir).and_then(|_| fs::write(&file, entry)).map_err(|e| e.to_string())?;
        refresh();
    }
    let ours = || run("xdg-mime", &["query", "default", SCHEME].map(OsStr::new))
        .map(|o| String::from_utf8_lossy(&o.stdout).trim() == ENTRY);
    if !ours().map_err(|e| format!("xdg-mime: {e}"))? {
        let _ = run("xdg-mime", &["default", ENTRY, SCHEME].map(OsStr::new));
        if !ours().unwrap_or(false) { return Err("the system didn't accept it".into()); }
    }
    Ok(())
}

fn data_dirs() -> Vec<PathBuf> {
    let mut c = Command::new("");
    host_env(&mut c);
    let cleaned = c.get_envs().find(|(k, _)| *k == "XDG_DATA_DIRS").map(|(_, v)| v.map(OsStr::to_owned));
    let listed = cleaned.unwrap_or_else(|| std::env::var_os("XDG_DATA_DIRS")).unwrap_or_default();
    std::env::split_paths(&listed).chain(["/usr/local/share", "/usr/share"].map(PathBuf::from)).collect()
}

/// Whether an installed package handles the link.
fn packaged(dirs: &[PathBuf]) -> bool {
    dirs.iter().filter_map(|d| fs::read_dir(d.join("applications")).ok()).flatten().flatten()
        .filter(|e| e.file_name() != ENTRY && e.path().extension() == Some(OsStr::new("desktop")))
        .filter_map(|e| fs::read_to_string(e.path()).ok())
        .any(|t| t.lines().filter_map(|l| l.strip_prefix("MimeType=")).any(|m| m.split(';').any(|m| m.trim() == SCHEME)))
}

fn entry(app: &str) -> String {
    // Desktop files read a backslash twice in Exec: once as text, once inside the quotes.
    let text = |s: &str| s.replace('\\', "\\\\");
    let mut quoted = String::new();
    for ch in app.chars() {
        if matches!(ch, '"' | '`' | '$' | '\\') { quoted.push('\\'); }
        quoted.push(ch);
    }
    // On Ubuntu 22.04 and 24.04, xdg-open's fallback for smaller desktops can't read quotes here.
    let plain = app.chars().all(|c| c.is_ascii_alphanumeric() || "/._-+".contains(c));
    let exec = if plain { app.to_owned() } else { format!("\"{}\"", text(&quoted)) };
    format!("[Desktop Entry]\nType=Application\nName=ComfyUI MCP\nTryExec={}\nExec={exec} %u\nTerminal=false\nNoDisplay=true\nMimeType={SCHEME};\n",
        text(app))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cleaned(name: &str, value: &str) -> Option<String> {
        without_image(OsStr::new(name), OsStr::new(value), &["/tmp/.mount_a".into()]).map(|v| v.into_string().unwrap())
    }

    #[test]
    fn programs_get_the_environment_from_before_the_launcher() {
        assert_eq!(cleaned("LD_LIBRARY_PATH", "/tmp/.mount_a/usr/lib/:/tmp/.mount_a/lib64/:"), None);
        assert_eq!(cleaned("LD_LIBRARY_PATH", "/tmp/.mount_a/usr/lib/:/opt/cuda/lib").as_deref(), Some("/opt/cuda/lib"));
        assert_eq!(cleaned("PATH", "/tmp/.mount_a/usr/bin/:/usr/local/bin:/usr/bin").as_deref(), Some("/usr/local/bin:/usr/bin"));
        assert_eq!(cleaned("PYTHONHOME", "/tmp/.mount_a/usr/"), None);
        for own in ["APPIMAGE", "GTK_THEME", "OWD"] { assert_eq!(cleaned(own, "Adwaita:light"), None); }
        // Not ours to change, even when it looks odd.
        for other in ["", "a::b", "/tmp/.mount_ab/x"] { assert_eq!(cleaned("OTHER", other).as_deref(), Some(other)); }
    }

    #[test]
    fn data_folders_lose_only_what_the_launcher_added() {
        let added = "/tmp/.mount_a/usr/share/:/tmp/.mount_a/usr/share:/usr/share:";
        assert_eq!(cleaned("XDG_DATA_DIRS", added), None);
        let own = "/usr/share/ubuntu:/usr/local/share:/usr/share";
        assert_eq!(cleaned("XDG_DATA_DIRS", &format!("{added}{own}")).as_deref(), Some(own));
        assert_eq!(cleaned("XDG_DATA_DIRS", "/usr/share:/opt/share").as_deref(), Some("/usr/share:/opt/share"));
    }

    #[test]
    fn the_link_entry_quotes_the_path() {
        let e = entry("/home/a b/$x.AppImage");
        assert!(e.contains("\nTryExec=/home/a b/$x.AppImage\n"), "{e}");
        assert!(e.contains("\nExec=\"/home/a b/\\\\$x.AppImage\" %u\n"), "{e}");
        assert!(entry("/home/a/x-1.0_b.AppImage").contains("\nExec=/home/a/x-1.0_b.AppImage %u\n"));
    }

    #[test]
    fn an_installed_package_keeps_the_link() {
        let dir = std::env::temp_dir().join(format!("cmcp-link-{}", std::process::id()));
        let apps = dir.join("applications");
        fs::create_dir_all(&apps).unwrap();
        fs::write(apps.join(ENTRY), entry("/a")).unwrap();
        fs::write(apps.join("other.desktop"), "[Desktop Entry]\nMimeType=text/html;\n").unwrap();
        assert!(!packaged(&[dir.clone()]));
        fs::write(apps.join("ComfyUI MCP.desktop"), format!("[Desktop Entry]\nMimeType={SCHEME}\n")).unwrap();
        assert!(packaged(&[dir.clone()]));
        fs::remove_dir_all(dir).unwrap();
    }
}
