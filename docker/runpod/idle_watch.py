#!/usr/bin/python3 -I
"""comfyui-mcp idle shutdown (pod side): stop a pod that nobody is using.

A pod started from RunPod's website has no app watching it, so a forgotten one
bills until the balance runs out. This daemon runs on EVERY pod and STOPS it
(never deletes it) after IDLE_STOP_MINUTES without activity.

  IDLE_STOP_MINUTES   default 10; 0 (or "off") turns it off. `idle-stop set N`
                      changes it on a running pod until the next restart.

Every tick each check answers BUSY, IDLE or UNKNOWN. The idle clock runs only
while ALL of them say IDLE. UNKNOWN (a check that failed) counts as busy, and is
logged at once and again every hour, so a broken check cannot quietly keep a pod
running. All checks run once more immediately before the stop.

Deliberately NOT activity: an open browser tab, an open but untouched terminal,
the app's heartbeats and polling. Chat with the agent and unsaved canvas edits
never reach the pod, so idle_page.js reports input in the ComfyUI page. If a page
was opened but that script does not answer, the pod counts as busy while the page
is connected: better to bill than to stop someone who is working.

HTTP on 127.0.0.1 only (nginx publishes all but the last on :3000):
  GET  /comfyui-mcp/pod.json                for the app and the page; no secrets
  POST /comfyui-mcp/in-use                  from idle_page.js; restarts the clock
  GET  /comfyui-mcp/idle-stop               minutes left; the token adds reasons
  POST /comfyui-mcp/idle-stop/keep-running  token required; restarts the clock
  GET  /internal/decision                   for deadman_watch.sh, not published
There is no way to stop the pod through this server.

Lines for the pod's owner have a fixed form, which the app reads:
  [comfyui-mcp/pod] <stage>: <text>

Token: DEADMAN_TOKEN when the app created the pod (the app already knows it),
otherwise a random one per start, readable by root in TOKEN_FILE. Send it as
"Authorization: Bearer <token>".

Standard library only, run with the system Python: node packs change the venv.
"""

import argparse
import collections
import datetime
import glob
import hmac
import json
import os
import re
import secrets
import shlex
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse

BUSY, IDLE, UNKNOWN = "busy", "idle", "unknown"
Result = collections.namedtuple("Result", "state detail")

ENV = os.environ
HERE = os.path.dirname(os.path.realpath(__file__))
RUN_DIR = ENV.get("IDLE_STOP_RUN_DIR", "/var/lib/comfyui-mcp")
LOG_FILE = os.path.join(ENV.get("LOG_DIR", "/var/log/comfyui-mcp"), "idle-stop.log")
OVERRIDE_FILE = os.path.join(RUN_DIR, "idle-stop-minutes")
TOKEN_FILE = os.path.join(RUN_DIR, "idle-stop-token")
BOOT_FILE = os.path.join(RUN_DIR, "booting")
PORT = int(ENV.get("IDLE_STOP_PORT", "8190"))
TICK_S = float(ENV.get("IDLE_STOP_TICK_S", "30"))
REMIND_S = float(ENV.get("IDLE_STOP_REMIND_S", "3600"))
RETRY_S = float(ENV.get("IDLE_STOP_RETRY_S", "300"))
DEFAULT_MINUTES = 10.0
WARN_S = 180.0
STALL_S = max(300.0, TICK_S * 10)     # no finished look for this long: the loop hangs
PAGE_GRACE_S = float(ENV.get("IDLE_STOP_PAGE_GRACE_S", "120"))  # for idle_page.js to report in
LONG_DOWNLOAD_S = 60.0

COMFY_PORT = ENV.get("COMFY_PORT", "3001")
COMFY_URL = f"http://127.0.0.1:{COMFY_PORT}"
COMFY_LOG = os.path.join(ENV.get("LOG_DIR", "/var/log/comfyui-mcp"), "comfyui.log")
WEB_LOG = ENV.get("IDLE_STOP_WEB_LOG", "/var/log/nginx/comfyui-mcp-activity.log")
ARIA2_ENV = os.path.join(RUN_DIR, "aria2-rpc.env")
PASSWORDS_ENV = ENV.get("POD_PASSWORDS_ENV", "/var/lib/comfyui-mcp/passwords.env")
JUPYTER_URL = "http://127.0.0.1:8888"
JUPYTER_LOG = "/jupyter.log"
# code-server keeps a local history: one entry per saved file, written at each save.
EDITOR_HISTORY = "/root/.local/share/code-server/User/History/*/entries.json"

# Sustained traffic, not chatter: an open tab with the live GPU monitor stays far
# below this, any useful download or upload far above it.
NET_BYTES_PER_S = 100_000
GPU_BUSY_PERCENT = 5
RATE_MIN_S = min(5.0, TICK_S * 0.8)   # rates over a shorter window are noise
PROC_CPU = 0.10        # cores, for a process that is not one of the pod's services
COMFY_CPU = 0.60       # cores, for ComfyUI itself outside its queue

COST_NOTE = ("A stopped pod keeps /workspace and still pays for its storage; "
             "when you start it again a GPU may not be available.")


def clock(ts=None):
    return datetime.datetime.fromtimestamp(ts or time.time(), datetime.timezone.utc).strftime("%H:%M UTC")


def log(msg):
    """The pod log (stdout, which RunPod's console shows) and a file."""
    write(f"[comfyui-mcp/idle-stop] {datetime.datetime.now(datetime.timezone.utc):%H:%M:%S} {msg}")


def say(stage, text):
    """A line for the pod's owner. The app matches the prefix and the stage."""
    write(f"[comfyui-mcp/pod] {stage}: {text}")


def mins(seconds):
    n = max(1, round(seconds / 60))
    return f"{n} minute" + ("" if n == 1 else "s")


def write(line):
    print(line, flush=True)
    try:
        with open(LOG_FILE, "a", encoding="utf-8") as f:
            f.write(line + "\n")
    except OSError:
        pass


def parse_minutes(raw):
    """Minutes as a float, or None when the value makes no sense."""
    text = str(raw).strip().lower()
    if text in ("off", "false", "no", "none", "disabled"):
        return 0.0
    try:
        value = float(text)
    except ValueError:
        return None
    return value if 0 <= value < 1e6 else None


def get(url, timeout=5, data=None, headers=None):
    req = urllib.request.Request(url, data=data, headers=headers or {})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return r.read()


def get_json(url, **kw):
    """One retry: a single slow answer is not a broken check."""
    try:
        return json.loads(get(url, **kw))
    except urllib.error.HTTPError:
        raise
    except Exception:
        time.sleep(1)
        return json.loads(get(url, **kw))


# --------------------------------------------------------------------- processes

Proc = collections.namedtuple("Proc", "pid ppid state cpu argv")


def read_procs(root="/proc"):
    ticks = os.sysconf("SC_CLK_TCK")
    procs = {}
    for entry in os.listdir(root):
        if not entry.isdigit():
            continue
        try:
            with open(f"{root}/{entry}/stat", encoding="utf-8", errors="replace") as f:
                fields = f.read().rsplit(")", 1)[1].split()
            with open(f"{root}/{entry}/cmdline", "rb") as f:
                argv = [a.decode("utf-8", "replace") for a in f.read().split(b"\0") if a]
        except (OSError, IndexError):
            continue  # it exited while we were looking
        if argv:
            procs[int(entry)] = Proc(int(entry), int(fields[1]), fields[0],
                                     (int(fields[11]) + int(fields[12])) / ticks, argv)
    if not procs:
        raise RuntimeError("no processes readable")
    return procs


# The pod's own services, plus things that only sit there: shells, pagers, editors
# and monitors. Typing into them is seen by the terminal check instead.
SERVICE_RE = re.compile(
    r"^(nginx:|sshd|/usr/sbin/sshd|/usr/bin/tini|/opt/runpod/)"
    r"|/start\.sh|/post_start\.sh|jupyter-lab|jupyter lab|jupyter-server"
    r"|/code-server|\.vscode-server|\.cursor-server|\.windsurf-server"
    r"|filebrowser -d|^node app\.js$|runpod-uploader|aria2c --conf-path"
    r"|deadman_server\.py|deadman_watch\.sh|pod_stop\.sh|idle_watch\.py")
PASSIVE = {"bash", "sh", "zsh", "fish", "dash", "tmux", "tmux:", "screen", "SCREEN", "login", "su", "sudo",
           "sleep", "tail", "less", "more", "man", "watch", "top", "htop", "btop", "nvtop",
           "nvidia-smi", "gpustat", "vim", "vi", "nvim", "nano", "emacs", "cron", "sftp-server",
           "ssh-agent", "dbus-daemon", "init", "tini"}
# Transfers and installs count even while they wait on the network or the disk.
TRANSFER = {"pip", "pip3", "uv", "uvx", "git", "git-lfs", "wget", "curl", "apt", "apt-get", "dpkg",
            "conda", "mamba", "npm", "npx", "pnpm", "yarn", "hf", "huggingface-cli", "aria2c", "rsync",
            "rclone", "scp", "aws", "gsutil", "s5cmd", "civitdl", "yt-dlp", "unzip", "tar", "7z",
            "unrar", "cp", "mv", "dd", "make", "ninja", "gcc", "g++", "cc1plus", "nvcc", "docker"}


def program(argv):
    """The name a person would use: `python -m pip install` is pip."""
    name = os.path.basename(argv[0]).lstrip("-")
    if re.match(r"^(python|node|bash|sh|perl)[\d.]*$", name) and len(argv) > 1:
        rest = argv[1:]
        if "-m" in rest and rest.index("-m") + 1 < len(rest):
            return rest[rest.index("-m") + 1].split(".")[0]
        script = next((a for a in rest if not a.startswith("-")), "")
        if script and os.path.basename(script) in TRANSFER:
            return os.path.basename(script)
    return name


def is_comfy(p):
    return any(os.path.basename(a) == "main.py" for a in p.argv[1:4]) and "python" in os.path.basename(p.argv[0])


# ------------------------------------------------------------------------ checks

class LogTail:
    """New lines since the last call; survives rotation and truncation."""

    def __init__(self, path):
        self.path, self.inode, self.pos = path, None, 0

    def lines(self):
        st = os.stat(self.path)
        if self.inode is None:                       # first look: only what comes next
            self.inode, self.pos = st.st_ino, st.st_size
            return []
        if st.st_ino != self.inode or st.st_size < self.pos:
            self.inode, self.pos = st.st_ino, 0
        with open(self.path, "rb") as f:
            f.seek(self.pos)
            data = f.read(4_000_000)
        cut = data.rfind(b"\n") + 1
        self.pos += cut
        return data[:cut].decode("utf-8", "replace").splitlines()


class Checks:
    """One reading of the pod. Stateful: rates need the previous reading."""

    # Sent by pages and by the app on their own, with nobody at the keyboard.
    BACKGROUND_RE = re.compile(
        r"^(/api)?/comfyui_mcp_panel/(launcher/|advertise_bridge|connect$|disconnect$)"
        r"|^/api/(renew|login)$"
        r"|^(/api)?/crystools/"
        r"|^/comfyui-mcp/")

    def __init__(self):
        self.web = LogTail(WEB_LOG)
        self.comfy_log = LogTail(COMFY_LOG)
        self.jupyter_log = LogTail(JUPYTER_LOG)
        self.net_prev = None
        self.net_rate = 0.0
        self.cpu_prev = None
        self.procs = {}
        self.comfy_answered = False
        self.looked = None
        self.since = TICK_S                  # seconds since the previous look
        self.at_least = 0.0                  # look back at least this far
        self.page_opened = None              # someone opened ComfyUI in a browser
        self.page_seen = None                # idle_page.js last asked for pod.json
        self.held = set()                    # connections to ComfyUI at the previous look

    def run(self):
        """Slow checks first, so the queue is the last thing read before a stop."""
        out = collections.OrderedDict()
        now = time.monotonic()
        self.since, self.looked = max(now - self.looked if self.looked else TICK_S, self.at_least), now
        try:
            self.procs, proc_error = read_procs(), None
        except Exception as e:
            self.procs, proc_error = {}, e
        for name in ("gpu", "network", "jupyter", "aria2", "manager", "panel_downloads", "terminals", "editor",
                     "processes", "starting", "requests", "page", "comfyui"):
            try:
                if proc_error and name in ("processes", "starting", "jupyter", "comfyui", "manager", "panel_downloads"):
                    raise proc_error
                out[name] = getattr(self, "check_" + name)()
            except Exception as e:
                out[name] = Result(UNKNOWN, f"{type(e).__name__}: {e}"[:200])
        return out

    def comfy_running(self):
        return any(is_comfy(p) for p in self.procs.values())

    def check_starting(self):
        try:
            with open(BOOT_FILE, encoding="utf-8") as f:
                pid = int(f.read().strip() or 0)
        except FileNotFoundError:
            return Result(IDLE, "started")
        if pid in self.procs:
            return Result(BUSY, "the pod is still starting")
        return Result(IDLE, "the start script has ended")

    def check_comfyui(self):
        """Jobs running or queued, and short jobs that came and went between ticks."""
        ran = []
        if os.path.exists(COMFY_LOG):
            ran = [l for l in self.comfy_log.lines() if "got prompt" in l or "Prompt executed" in l]
        try:
            left = int(get_json(COMFY_URL + "/prompt")["exec_info"]["queue_remaining"])
        except (urllib.error.URLError, ConnectionError, TimeoutError) as e:
            if isinstance(e, urllib.error.HTTPError):
                raise
            if not self.comfy_running():
                return Result(IDLE, "ComfyUI is not running, so it has no jobs")
            if not self.comfy_answered:
                return Result(BUSY, "ComfyUI is still starting")
            raise
        self.comfy_answered = True
        if left > 0:
            return Result(BUSY, f"{left} ComfyUI job(s) running or queued")
        if ran:
            return Result(BUSY, "a ComfyUI job just ran")
        return Result(IDLE, "queue empty")

    def check_manager(self):
        if not self.comfy_running() or not self.comfy_answered:
            return Result(IDLE, "ComfyUI is not up")   # check_comfyui decides that case
        s = get_json(COMFY_URL + "/v2/manager/queue/status")
        # is_processing stays true for a while after the last task, so count tasks.
        pending = s["pending_count"] if "pending_count" in s else s["total_count"] - s["done_count"]
        n = int(s["in_progress_count"]) + max(0, int(pending))
        return Result(BUSY, f"ComfyUI Manager is installing ({n} task(s))") if n else Result(IDLE, "no installs")

    def check_panel_downloads(self):
        """Downloads the agent started: they run inside ComfyUI, outside its queue."""
        if not self.comfy_running() or not self.comfy_answered:
            return Result(IDLE, "ComfyUI is not up")
        try:
            jobs = get_json(COMFY_URL + "/comfyui_mcp_panel/models/downloads")
        except urllib.error.HTTPError as e:
            if e.code in (403, 404, 405):
                return Result(IDLE, "the panel has no downloads here")
            raise
        jobs = next((v for v in jobs.values() if isinstance(v, list)), []) if isinstance(jobs, dict) else jobs
        n = sum(1 for j in jobs if j.get("status") in ("queued", "downloading"))
        return Result(BUSY, f"{n} model download(s) by the agent") if n else Result(IDLE, "no downloads")

    def check_aria2(self):
        try:
            with open(ARIA2_ENV, encoding="utf-8") as f:
                env = dict(l.strip().split("=", 1) for l in f if "=" in l)
        except FileNotFoundError:
            return Result(IDLE, "aria2 is not in use")
        body = json.dumps({"jsonrpc": "2.0", "id": "idle", "method": "aria2.getGlobalStat",
                           "params": ["token:" + env["COMFYUI_MANAGER_ARIA2_SECRET"]]}).encode()
        s = get_json(env["COMFYUI_MANAGER_ARIA2_SERVER"] + "/jsonrpc", data=body,
                     headers={"Content-Type": "application/json"})["result"]
        n = int(s["numActive"]) + int(s["numWaiting"])
        return Result(BUSY, f"{n} model download(s) in progress") if n else Result(IDLE, "no downloads")

    def check_network(self):
        """Any sustained transfer, whatever program makes it, including uploads
        still in flight (nginx only logs a request once it has finished)."""
        total = 0
        with open("/proc/net/dev", encoding="utf-8") as f:
            for line in f.readlines()[2:]:
                name, data = line.split(":", 1)
                if name.strip() != "lo":
                    v = data.split()
                    total += int(v[0]) + int(v[8])
        now, prev = time.monotonic(), self.net_prev
        if prev and now - prev[0] < RATE_MIN_S:
            return Result(prev[2], prev[3])
        rate = max(0, total - prev[1]) / (now - prev[0]) if prev else 0
        self.net_rate = rate
        state = BUSY if rate >= NET_BYTES_PER_S else IDLE
        detail = f"network transfer at {rate / 1e6:.1f} MB/s" if state == BUSY else "network quiet"
        self.net_prev = (now, total, state, detail)
        return Result(state, detail)

    def check_gpu(self):
        try:
            peak = 0
            for i in range(3):
                if i:
                    time.sleep(0.7)
                out = subprocess.run(["nvidia-smi", "--query-gpu=utilization.gpu", "--format=csv,noheader,nounits"],
                                     capture_output=True, text=True, timeout=20)
                if out.returncode != 0 or not out.stdout.strip():
                    raise RuntimeError("nvidia-smi failed: " + (out.stdout + out.stderr).strip()[:150])
                peak = max([peak] + [int(v) for v in out.stdout.split()])
        except FileNotFoundError:
            return Result(IDLE, "this pod has no GPU")
        return Result(BUSY, f"GPU at {peak}%") if peak >= GPU_BUSY_PERCENT else Result(IDLE, "GPU idle")

    def check_terminals(self):
        """SSH, web terminal, tmux, Jupyter and code-server terminals are all ptys.
        The kernel stamps a pty's atime when someone types into it."""
        newest = None
        for path in glob.glob("/dev/pts/[0-9]*"):
            try:
                age = time.time() - os.stat(path).st_atime
            except FileNotFoundError:
                continue
            if newest is None or age < newest[0]:
                newest = (age, path)
        # The kernel rounds the stamp to 8 seconds.
        if newest and newest[0] < self.since + 10:
            return Result(BUSY, f"someone is typing in a terminal ({newest[1]})")
        return Result(IDLE, "no recent terminal input")

    def check_editor(self):
        ages = [time.time() - os.stat(p).st_mtime for p in glob.glob(EDITOR_HISTORY)]
        if ages and min(ages) < self.since + 5:
            return Result(BUSY, "a file was saved in code-server")
        return Result(IDLE, "no files saved in code-server")

    def check_processes(self):
        now, prev = time.monotonic(), self.cpu_prev
        cpu = {p.pid: p.cpu for p in self.procs.values()}
        measured = prev is not None and now - prev[0] >= RATE_MIN_S
        if prev is None or measured:
            self.cpu_prev = (now, cpu)
        mine = os.getpid()
        for p in self.procs.values():
            if p.pid == mine or p.ppid == mine or p.state in "ZTtX":
                continue
            line, name = " ".join(p.argv), program(p.argv)
            used = 0.0
            if measured:
                # A pid we have not seen before started since: all its CPU is new.
                used = max(0.0, p.cpu - prev[1].get(p.pid, 0.0)) / (now - prev[0])
            if is_comfy(p):
                if used >= COMFY_CPU:
                    return Result(BUSY, f"ComfyUI is working outside its queue ({used:.1f} cores)")
                continue
            if SERVICE_RE.search(line):
                continue
            # Seen twice: editors and node packs run `git status` and the like all
            # day. A real transfer is still there at the next look.
            if name in TRANSFER and prev and p.pid in prev[1]:
                return Result(BUSY, f"{name} is running (pid {p.pid})")
            if name not in PASSIVE and used >= PROC_CPU:
                return Result(BUSY, f"{name} is working (pid {p.pid}, {used:.1f} cores)")
        return Result(IDLE, "nothing else is working")

    def check_jupyter(self):
        if not any("jupyter-lab" in " ".join(p.argv) or "jupyter lab" in " ".join(p.argv) for p in self.procs.values()):
            return Result(IDLE, "Jupyter is not running")
        if os.path.exists(JUPYTER_LOG):
            for line in self.jupyter_log.lines():
                if re.search(r"(Saving|Uploading|Creating new|Copying|Renaming) ", line):
                    return Result(BUSY, "a file was saved in Jupyter")
        token = "" if ENV.get("JUPYTER_DISABLE_AUTH") == "true" else jupyter_password()
        kernels = get_json(JUPYTER_URL + "/api/kernels", headers={"Authorization": "token " + token} if token else {})
        for k in kernels:
            if k["execution_state"] == "busy":
                return Result(BUSY, "a notebook cell is running")
            last = datetime.datetime.fromisoformat(k["last_activity"].replace("Z", "+00:00")).timestamp()
            if time.time() - last < self.since + 5 and k["execution_state"] == "idle":
                return Result(BUSY, "a notebook was just used")
        return Result(IDLE, "no notebook is running")

    def check_requests(self):
        """Prompts, uploads, saves and edits: every request that changes something,
        through any of the pod's web pages. Reading pages does not count."""
        found = None
        for line in self.web.lines():
            parts = line.split(" ")
            if len(parts) != 4:
                continue
            at, method, path, status = parts
            if method == "GET":                      # nginx logs only one kind: ComfyUI opened in a browser
                if path == "/":
                    self.page_opened = time.monotonic() - max(0.0, time.time() - float(at))
                    found = "someone opened ComfyUI in a browser"
                continue
            if status in ("401", "403", "404", "405") or self.BACKGROUND_RE.search(path):
                continue
            found = f"{method} {path[:80]}"
        return Result(BUSY, found) if found else Result(IDLE, "no changes made through the web pages")

    def check_page(self):
        """Can the open ComfyUI page report input at all? If not, do not trust the silence."""
        opened, now = self.page_opened, time.monotonic()
        held, self.held = self.held, self.connections()
        if opened is None or (self.page_seen or 0) >= opened:
            self.page_opened = None
            return Result(IDLE, "input in the ComfyUI page is reported")
        if now - opened < PAGE_GRACE_S:
            return Result(BUSY, "a ComfyUI page is loading")
        if self.held & held:
            return Result(UNKNOWN, "a ComfyUI page is open but does not report input (idle_page.js did not load)")
        self.page_opened = None
        return Result(IDLE, "no ComfyUI page is open")

    def connections(self):
        """Open connections to ComfyUI. One seen at two looks in a row is a page's websocket."""
        port, found = f":{int(COMFY_PORT):04X}", set()
        with open("/proc/net/tcp", encoding="utf-8") as f:
            for line in f.readlines()[1:]:
                v = line.split()
                if v[1].endswith(port) and v[3] == "01":
                    found.add(v[2])
        return found


def jupyter_password():
    try:
        with open(PASSWORDS_ENV, encoding="utf-8") as f:
            for line in f:
                if line.startswith("JUPYTER_PW="):
                    return "".join(shlex.split(line.split("=", 1)[1]))
    except (OSError, ValueError):
        pass
    return ENV.get("JUPYTER_PASSWORD", "")


# ----------------------------------------------------------------------- watcher

class Watcher:
    def __init__(self, checks, now=time.monotonic):
        self.checks, self.now = checks, now
        self.lock = threading.RLock()
        self.last_activity = now()
        self.results = {}
        self.state = "active"
        self.warned = False
        self.next_try = 0.0
        self.busy_since = None
        self.reminded = now()
        self.unknown = {}                    # check -> [detail, since, last logged]
        self.bad_value = None
        self.minutes = None
        self.can_stop = bool(ENV.get("RUNPOD_API_KEY") and ENV.get("RUNPOD_POD_ID"))
        self.signal = (self.last_activity, None)          # last "in use" from the page; read without the lock
        self.looked = now()                  # last finished tick
        self.said_idle = (0, now())          # last "idle" line: which minute, when
        self.said_ready = False
        self.download = None                 # [first seen, last seen, announced]

    def read_minutes(self):
        raw, source = ENV.get("IDLE_STOP_MINUTES", "").strip(), "IDLE_STOP_MINUTES"
        try:
            with open(OVERRIDE_FILE, encoding="utf-8") as f:
                raw, source = f.read().strip(), "idle-stop set"
        except OSError:
            pass
        value = parse_minutes(raw) if raw else DEFAULT_MINUTES
        if value is None:
            if self.bad_value != raw:
                log(f"WARNING: {source}={raw!r} is not a number of minutes; using {DEFAULT_MINUTES:g}")
            self.bad_value = raw
            return DEFAULT_MINUTES
        self.bad_value = None
        return value

    def warn_s(self):
        return min(WARN_S, self.minutes * 60 / 2)

    def used_at(self):
        return max(self.last_activity, self.signal[0])

    def left_s(self):
        return max(0.0, self.used_at() + self.minutes * 60 - self.now())

    def signalled(self):
        """Take over a signal from the page. True if it is newer than anything else."""
        at, why = self.signal
        if why and at > self.last_activity:
            self.touch(why)
            self.last_activity = at
            return True
        return False

    def touch(self, why):
        if self.state in ("warning", "stopping", "stop_failed"):
            log(f"shutdown cancelled: {why}")
            say("active", "in use again, the stop is cancelled")
        self.last_activity = self.now()
        self.warned = False
        self.said_idle = (0, self.said_idle[1])
        self.state = "active"

    def report(self):
        """Owner lines about things other than the idle clock."""
        if self.checks.comfy_answered and not self.said_ready:
            self.said_ready = True
            say("ready", "ComfyUI answers")
        now = self.now()
        # Manager loads its catalogue slowly after every start; that is not worth a line.
        moving = self.checks.net_rate >= 1e6 or any(
            self.results[n].state == BUSY for n in ("aria2", "panel_downloads") if n in self.results)
        if moving:
            self.download = self.download or [now, now, False]
            self.download[1] = now
            if not self.download[2] and now - self.download[0] >= LONG_DOWNLOAD_S:
                self.download[2] = True
                say("download", "a long download or upload is running")
        elif self.download and now - self.download[1] >= LONG_DOWNLOAD_S:
            if self.download[2]:
                say("download", f"finished after {mins(self.download[1] - self.download[0])}")
            self.download = None

    def look(self):
        """Run every check once; note and report the ones that failed."""
        self.results = self.checks.run()
        now = self.now()
        for name, r in self.results.items():
            if r.state != UNKNOWN:
                if name in self.unknown:
                    log(f"check '{name}' works again")
                    del self.unknown[name]
            elif name not in self.unknown:
                self.unknown[name] = [r.detail, now, now]
                log(f"WARNING: check '{name}' failed, so the pod counts as busy: {r.detail}")
                say("problem", "this pod cannot tell whether it is in use, so it does not stop by itself for now")
            elif now - self.unknown[name][2] >= REMIND_S:
                self.unknown[name][2] = now
                log(f"WARNING: check '{name}' has failed for {(now - self.unknown[name][1]) / 3600:.1f} h. "
                    f"THIS POD WILL NOT STOP ITSELF and keeps billing until that is fixed: {r.detail}")
        reasons = [f"{n}: {r.detail}" for n, r in self.results.items() if r.state == BUSY]
        broken = [f"{n}: {r.detail}" for n, r in self.results.items() if r.state == UNKNOWN]
        return reasons, broken

    def tick(self):
        self.one_tick()
        self.looked = self.now()

    def one_tick(self):
        with self.lock:
            minutes = self.read_minutes()
            if minutes != self.minutes:
                first, self.minutes = self.minutes is None, minutes
                if minutes == 0:
                    say("setting", "this pod never stops by itself")
                    log("idle shutdown is OFF (0 minutes): this pod runs, and bills, until you stop it")
                else:
                    say("setting", f"this pod stops after {minutes:g} minute{'' if minutes == 1 else 's'} without use")
                    log(f"idle shutdown is ON: this pod stops itself after {minutes:g} min without activity. "
                        f"Set IDLE_STOP_MINUTES on the pod to change it (0 = off). {COST_NOTE}")
                    if not self.can_stop:
                        log("WARNING: RUNPOD_API_KEY is missing, so this pod CANNOT stop itself. Stop it by hand.")
                        say("problem", "this pod cannot stop itself, stop it by hand")
                if not first:
                    self.warned = False
            if minutes == 0:
                self.state, self.last_activity = "off", self.now()
                self.results = self.checks.run()     # only to report "ready" and downloads
                self.report()
                return
            if self.state == "off":
                self.touch("turned on")

            reasons, broken = self.look()
            self.report()
            now = self.now()
            if reasons or broken:
                self.busy_since = self.busy_since or now
                self.touch((reasons or broken)[0])
                if now - self.reminded >= REMIND_S:
                    self.reminded = now
                    log(f"still running after {(now - self.busy_since) / 3600:.1f} h of activity: "
                        + "; ".join(reasons + broken))
                return
            self.busy_since, self.reminded = None, now
            self.signalled()

            left, idle = self.left_s(), now - self.last_activity
            minute = int((idle + 2) // 60)
            speak = minute > self.said_idle[0] and now - self.said_idle[1] >= 55
            if left > self.warn_s():
                self.state, self.warned = "idle", False
                if speak:
                    self.said_idle = (minute, now)
                    say("idle", f"idle for {minute} of {self.minutes:g} minutes")
                return
            if not self.warned:
                self.warned, self.state, self.said_idle = True, "warning", (minute, now)
                say("warning", f"stopping in {mins(left)} because nobody is using this pod")
                log(f"WARNING: nobody has used this pod for {(now - self.last_activity) / 60:.0f} min. It STOPS in "
                    f"{left / 60:.0f} min, at {clock(time.time() + left)}. To keep it running, use it or run: "
                    f"idle-stop keep. {COST_NOTE}")
                return                           # never warn and stop in one go
            if left > 0 or now < self.next_try:
                if left > 30 and speak:
                    self.said_idle = (minute, now)
                    say("warning", f"stopping in {mins(left)} because nobody is using this pod")
                return
            self.stop()

    def stop(self):
        # Work can arrive between the reading above and now: look again, queue last.
        reasons, broken = self.look()
        if reasons or broken:
            self.touch((reasons or broken)[0])
            return
        if self.signalled():
            return
        self.state = "stopping"
        say("stopping", f"stopping now after {self.minutes:g} minutes without use")
        log(f"stopping this pod: no activity for {(self.now() - self.last_activity) / 60:.0f} min "
            f"(limit {self.minutes:g}). {COST_NOTE}")
        try:
            r = subprocess.run(["bash", os.path.join(HERE, "pod_stop.sh"),
                                f"idle for {self.minutes:g} min"], capture_output=True, text=True, timeout=60)
            ok, out = r.returncode == 0, (r.stdout + r.stderr).strip()
        except Exception as e:
            ok, out = False, f"{type(e).__name__}: {e}"
        for line in out.splitlines():
            log(line)
        self.next_try = self.now() + RETRY_S
        if not ok:
            self.state = "stop_failed"
            say("stop_failed", "the stop failed and this pod still costs money")
            log(f"THE STOP FAILED and this pod is STILL BILLING. Trying again in {RETRY_S / 60:.0f} min; "
                "stop it by hand on RunPod's website to be sure.")

    def status(self, full):
        # No lock: a slow check must not make the pages that show this wait.
        minutes, state = self.minutes, self.shown_state()
        counting = bool(minutes) and state in ("idle", "warning", "stopping", "stop_failed")
        s = {
            "state": state if self.can_stop or not minutes else "cannot_stop",
            "idle_stop_minutes": minutes,
            "minutes_left": round(self.left_s() / 60, 1) if counting else None,
            "warning": state in ("warning", "stopping", "stop_failed"),
        }
        if full:
            results = list(self.results.items())
            s["busy_with"] = [f"{n}: {r.detail}" for n, r in results if r.state == BUSY]
            s["failed_checks"] = {n: r.detail for n, r in results if r.state == UNKNOWN}
        return s

    def shown_state(self):
        """A signal counts at once, not only at the next tick."""
        return "active" if self.state != "off" and self.signal[0] > self.last_activity else self.state

    def armed(self):
        return bool(self.can_stop and self.minutes and self.now() - self.looked < STALL_S)

    def pod_json(self):
        minutes, state = self.minutes, self.shown_state()
        counting = bool(minutes) and state in ("idle", "warning", "stopping", "stop_failed")
        idle = None if not minutes else round(self.now() - self.used_at()) if counting else 0
        return {"idle_stop": {
            "version": 1,
            "minutes": minutes,
            "idle_seconds": idle,
            "armed": self.armed(),
            "state": state if self.can_stop or not minutes else "cannot_stop",
            "seconds_left": round(self.left_s()) if counting else None,
            "warning": state in ("warning", "stopping", "stop_failed"),
            "warning_seconds": round(self.warn_s()) if minutes else None,
        }}

    def in_use(self, why):
        self.signal = (self.now(), why)

    def keep(self):
        with self.lock:
            if self.minutes:
                log("keep-running was requested: the idle clock starts again")
                self.touch("keep-running was requested")
            return self.status(True)

    def decision(self):
        """For the dead-man switch: it stays out of the way while this one works."""
        if self.minutes == 0:
            return "managed set to never stop"
        if self.minutes is None or not self.can_stop or self.now() - self.looked >= STALL_S:
            return "stalled"
        return f"managed {self.state}"


def one_look(recent_s):
    """For the dead-man switch when no watcher runs: "off", "busy", "unknown" or "idle"."""
    watcher = Watcher(Checks())
    if watcher.read_minutes() == 0:
        return "off"
    checks = watcher.checks
    checks.at_least = recent_s
    checks.comfy_answered = True                     # not "still starting": no answer is a broken check
    checks.run()
    time.sleep(max(RATE_MIN_S, 1) + 0.5)             # rates need two readings
    results = checks.run()
    for state in (BUSY, UNKNOWN):
        for name, r in results.items():
            if r.state == state:
                return f"{state} {name}: {r.detail}"
    # Signals sent while no watcher was listening are still in nginx's log.
    try:
        with open(WEB_LOG, "rb") as f:
            f.seek(max(0, os.path.getsize(WEB_LOG) - 1_000_000))
            lines = f.read().decode("utf-8", "replace").splitlines()
    except FileNotFoundError:
        lines = []
    for parts in (line.split(" ") for line in lines):
        if len(parts) == 4 and time.time() - float(parts[0]) < recent_s and (
                parts[2] == "/comfyui-mcp/in-use" or not Checks.BACKGROUND_RE.search(parts[2])):
            return f"busy {parts[1]} {parts[2][:80]}"
    return "idle"


def load_token():
    token = ENV.get("DEADMAN_TOKEN", "") or secrets.token_urlsafe(32)
    fd = os.open(TOKEN_FILE, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as f:
        f.write(token)
    os.chmod(TOKEN_FILE, 0o600)
    return token


def make_handler(watcher, token):
    class Handler(BaseHTTPRequestHandler):
        server_version = "comfyui-mcp-idle/1"
        timeout = 15

        def reply(self, code, body, ctype="application/json"):
            data = (json.dumps(body) if ctype == "application/json" else body).encode()
            self.send_response(code)
            self.send_header("content-type", ctype)
            self.send_header("content-length", str(len(data)))
            self.send_header("cache-control", "no-store")
            self.end_headers()
            self.wfile.write(data)

        def authorized(self):
            sent = self.headers.get("authorization", "")
            return sent.startswith("Bearer ") and hmac.compare_digest(sent[7:].encode(), token.encode())

        def do_GET(self):  # noqa: N802 (stdlib handler name)
            url = urlparse(self.path)
            if url.path == "/comfyui-mcp/pod.json":
                if self.headers.get("x-cmcp-page"):
                    watcher.checks.page_seen = time.monotonic()
                if watcher.minutes is None:
                    return self.reply(503, {"error": "starting"})
                return self.reply(200, watcher.pod_json())
            if url.path == "/comfyui-mcp/idle-stop":
                return self.reply(200, watcher.status(self.authorized()))
            if url.path == "/internal/decision":
                return self.reply(200, watcher.decision() + "\n", "text/plain")
            return self.reply(404, {"error": "not found"})

        def do_POST(self):  # noqa: N802
            path = urlparse(self.path).path
            if path == "/comfyui-mcp/in-use":
                # Open to anyone who can open ComfyUI, like everything on that page.
                # Browsers do not let other websites send this header.
                why = {"input": "someone is using the ComfyUI page",
                       "agent": "the agent is working in the ComfyUI page"}.get(self.headers.get("x-cmcp-in-use"))
                if not why:
                    return self.reply(400, {"error": "bad request"})
                watcher.in_use(why)
                return self.reply(200, {"ok": True})
            if path != "/comfyui-mcp/idle-stop/keep-running":
                return self.reply(404, {"error": "not found"})
            if not self.authorized():
                return self.reply(403, {"error": "forbidden"})
            return self.reply(200, watcher.keep())

        def log_message(self, *_args):
            pass

    return Handler


def serve():
    if not ENV.get("RUNPOD_POD_ID"):
        log("not running on RunPod (no RUNPOD_POD_ID): idle shutdown is not needed")
        return
    os.makedirs(RUN_DIR, exist_ok=True)
    watcher = Watcher(Checks())
    httpd = ThreadingHTTPServer(("127.0.0.1", PORT), make_handler(watcher, load_token()))
    httpd.daemon_threads = True
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    while True:
        watcher.tick()
        time.sleep(TICK_S)


def cli(args):
    if args.command == "check":
        print(one_look(args.recent))
        return
    if args.command == "set":
        value = parse_minutes(args.minutes)
        if value is None:
            sys.exit("give a number of minutes, or 0 to turn idle shutdown off")
        with open(OVERRIDE_FILE, "w", encoding="utf-8") as f:
            f.write(f"{value:g}\n")
        print(f"idle shutdown set to {value:g} min until this pod restarts "
              "(set IDLE_STOP_MINUTES on the pod to make it permanent)")
        return
    with open(TOKEN_FILE, encoding="utf-8") as f:
        headers = {"Authorization": "Bearer " + f.read().strip()}
    url = f"http://127.0.0.1:{PORT}/comfyui-mcp/idle-stop"
    body = get(url + "/keep-running", data=b"", headers=headers) if args.command == "keep" else get(url, headers=headers, timeout=60)
    print(json.dumps(json.loads(body), indent=2))


def main():
    ap = argparse.ArgumentParser(prog="idle-stop", description="See or change this pod's idle shutdown.")
    sub = ap.add_subparsers(dest="command", required=True)
    sub.add_parser("status", help="time left and what keeps the pod busy")
    sub.add_parser("keep", help="start the idle clock again")
    sub.add_parser("set", help="change the minutes until the next restart (0 = off)").add_argument("minutes")
    sub.add_parser("serve", help=argparse.SUPPRESS)
    sub.add_parser("check", help=argparse.SUPPRESS).add_argument("--recent", type=float, default=0.0)
    args = ap.parse_args()
    serve() if args.command == "serve" else cli(args)


if __name__ == "__main__":
    main()
