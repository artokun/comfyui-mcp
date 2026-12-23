#!/usr/bin/env python3
"""Tests for the idle shutdown (idle_watch.py, pod_stop.sh, deadman_watch.sh) — NOT shipped.

Runs the REAL scripts inside the image with stand-ins for ComfyUI, Manager, aria2,
Jupyter, nvidia-smi and RunPod's API. Nothing here can reach RunPod. test_image.sh
runs it; by hand:

  docker run --rm -i --network none --entrypoint python3 IMAGE - < test_idle_harness.py

Every "never stop" case holds a condition for several times the idle limit and must
see no stop, then clears it and MUST see one: a watcher that never stops fails too.
"""
import json
import os
import pty
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

DIR = os.environ.get("IDLE_TEST_DIR", "/opt/comfyui-mcp-deadman")
LIMIT_S, TICK_S, HOLD_S = 3, 0.5, 9
PATHS = "/comfyui-mcp/idle-stop"
OK = {"data": {"podStop": {"id": "podX", "desiredStatus": "EXITED"}}}
REFUSED = {"errors": [{"path": ["podStop"], "message": "boom"}], "data": {"podStop": None}}


class Fake:
    """ComfyUI + Manager on 13001, aria2 on 16800, Jupyter on 8888, RunPod on 18199."""
    def __init__(self):
        self.reset()

    def reset(self):
        self.queue, self.prompt_status, self.race = 0, 200, False
        self.manager = {"total_count": 4, "done_count": 4, "in_progress_count": 0, "pending_count": 0, "is_processing": True}
        self.aria2, self.kernels, self.answer, self.panel = 0, [], OK, None
        self.stops, self.last_prompt, self.raced = [], 0.0, 0


F = Fake()


class H(BaseHTTPRequestHandler):
    def send(self, code, body):
        data = json.dumps(body).encode()
        self.send_response(code)
        self.send_header("content-length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        if self.path == "/prompt":
            n, now = F.queue, time.time()
            # The race: a job that is only there on the re-check right before the stop.
            if F.race and now - F.last_prompt < TICK_S * 0.6:
                n, F.raced = 1, F.raced + 1
            F.last_prompt = now
            return self.send(F.prompt_status, {"exec_info": {"queue_remaining": n}})
        if self.path == "/v2/manager/queue/status":
            return self.send(200, F.manager)
        if self.path == "/comfyui_mcp_panel/models/downloads" and F.panel is not None:
            return self.send(200, {"ok": True, "downloads": F.panel})
        if self.path == "/api/kernels":
            return self.send(200 if self.headers.get("authorization") == "token pw" else 403, F.kernels)
        return self.send(404, {})

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["content-length"])))
        if self.path == "/graphql":
            F.stops.append((body, self.headers.get("authorization")))
            return self.send(200, F.answer)
        return self.send(200, {"result": {"numActive": str(F.aria2), "numWaiting": "0", "numStopped": "0"}})

    def log_message(self, *a):
        pass


class Pod:
    """One running idle_watch.py with its own state, logs and fake nvidia-smi."""
    def __init__(self, minutes=LIMIT_S / 60, gpu="0", **env):
        F.reset()
        self.tmp = tempfile.mkdtemp(prefix="idle-")
        self.shim = os.path.join(self.tmp, "bin")
        os.mkdir(self.shim)
        self.gpu(gpu)
        self.web = os.path.join(self.tmp, "web.log")
        self.comfy = os.path.join(self.tmp, "comfyui.log")
        open(self.web, "w").close()
        open(self.comfy, "w").close()
        self.env = {**os.environ, "PATH": self.shim + ":" + os.environ["PATH"],
                    "RUNPOD_POD_ID": "podX", "RUNPOD_API_KEY": "test-key",
                    "RUNPOD_GRAPHQL_ENDPOINT": "http://127.0.0.1:18199/graphql",
                    "POD_STOP_LOCK": os.path.join(self.tmp, "lock"),
                    "IDLE_STOP_MINUTES": str(minutes), "IDLE_STOP_TICK_S": str(TICK_S),
                    "IDLE_STOP_REMIND_S": "3", "IDLE_STOP_RETRY_S": "2", "IDLE_STOP_PORT": "18190",
                    "POD_PASSWORDS_ENV": os.path.join(self.tmp, "passwords.env"), "IDLE_STOP_PAGE_GRACE_S": "2",
                    "IDLE_STOP_NODE_LISTS": os.path.join(self.tmp, "*_nodes.json"),
                    "IDLE_STOP_RUN_DIR": self.tmp, "LOG_DIR": self.tmp, "IDLE_STOP_WEB_LOG": self.web,
                    "COMFY_PORT": "13001", "JUPYTER_PASSWORD": "pw", **env}
        for k in [k for k, v in self.env.items() if v is None]:
            del self.env[k]
        self.proc = None
        main = os.path.join(self.tmp, "main.py")
        with open(main, "w") as f:
            f.write("import time\ntime.sleep(9999)\n")
        self.comfyui = subprocess.Popen(["python3", main])

    def crash_comfyui(self):
        self.env["COMFY_PORT"] = "13999"      # nothing listens there
        self.comfyui.kill()
        self.comfyui.wait()

    def gpu(self, text, rc=0):
        path = os.path.join(self.shim, "nvidia-smi")
        with open(path, "w") as f:
            f.write(f"#!/bin/sh\necho '{text}'\nexit {rc}\n")
        os.chmod(path, 0o755)

    def start(self):
        if os.path.exists(os.path.join(self.tmp, "idle-stop.log")):
            os.remove(os.path.join(self.tmp, "idle-stop.log"))      # wait for the new watcher's line
        self.proc = subprocess.Popen(["/usr/bin/python3", "-I", f"{DIR}/idle_watch.py", "serve"], env=self.env,
                                     stdout=subprocess.DEVNULL)
        wait(lambda: "idle shutdown is" in self.log(), 15, "the watcher did not start")
        return self

    def log(self):
        try:
            with open(os.path.join(self.tmp, "idle-stop.log")) as f:
                return f.read()
        except FileNotFoundError:
            return ""

    def add(self, path, line):
        with open(path, "a") as f:
            f.write(line + "\n")

    def token(self):
        with open(os.path.join(self.tmp, "idle-stop-token")) as f:
            return f.read()

    def http(self, path, method="GET", token=None, **headers):
        headers = {k.replace("_", "-"): v for k, v in headers.items()}
        if token:
            headers["Authorization"] = "Bearer " + token
        req = urllib.request.Request("http://127.0.0.1:18190" + path, method=method, headers=headers)
        try:
            with urllib.request.urlopen(req, timeout=20) as r:
                return r.status, json.loads(r.read())
        except urllib.error.HTTPError as e:
            return e.code, None

    def cli(self, *args):
        return subprocess.run(["/usr/bin/python3", "-I", f"{DIR}/idle_watch.py", *args],
                              env=self.env, capture_output=True, text=True, timeout=30)

    def close(self):
        for q in (self.proc, self.comfyui):
            if q:
                q.kill()
                q.wait()
        shutil.rmtree(self.tmp, ignore_errors=True)


def wait(cond, timeout, why):
    end = time.time() + timeout
    while time.time() < end:
        if cond():
            return
        time.sleep(0.1)
    raise AssertionError(why)


def never(cond, seconds, why):
    end = time.time() + seconds
    while time.time() < end:
        assert not cond(), why
        time.sleep(0.1)


def holds(pod, clear, reason, each=None, stop_within=30):
    """No stop while the condition lasts, the reason is visible, a stop once it clears."""
    end = time.time() + HOLD_S
    seen = False
    while time.time() < end:
        if each:
            each()
        assert not F.stops, f"STOPPED THE POD although: {reason}"
        _, s = pod.http(PATHS, token=pod.token())
        seen = seen or any(reason in b for b in s["busy_with"])
        time.sleep(0.2)
    assert seen, f"never reported {reason!r}: {s}"
    clear()
    wait(lambda: F.stops, stop_within, f"did not stop after this ended: {reason}\n{pod.log()}")


CASES = []


def case(f):
    CASES.append(f)
    return f


@case
def idle_pod_warns_then_stops(p):
    p.start()
    wait(lambda: p.http(PATHS)[1]["state"] == "warning", 10, "no warning state")
    s = p.http(PATHS)[1]
    assert s["warning"] and s["minutes_left"] is not None, s
    assert not F.stops, "stopped before the limit"
    wait(lambda: F.stops, 15, "an idle pod was not stopped")
    body, auth = F.stops[0]
    assert "podStop" in body["query"] and "erminate" not in body["query"], body
    assert body["variables"] == {"input": {"podId": "podX"}} and auth == "Bearer test-key"
    wait(lambda: "stop accepted" in p.log(), 5, "acceptance not logged")
    owner = [l.split("[comfyui-mcp/pod] ")[1].split(":")[0] for l in p.log().splitlines() if "[comfyui-mcp/pod]" in l]
    assert owner == ["setting", "ready", "download", "warning", "stopping"], f"lines for the owner: {owner}"
    warn = [l for l in p.log().splitlines() if "nobody has used" in l]
    assert len(warn) == 1 and "storage" in warn[0] and "GPU may not be available" in warn[0], warn


@case
def comfyui_job_running_or_queued(p):
    F.queue = 1
    p.start()
    holds(p, lambda: setattr(F, "queue", 0), "job(s) running or queued")


@case
def short_jobs_between_checks(p):
    p.start()
    holds(p, lambda: None, "a ComfyUI job just ran", each=lambda: p.add(p.comfy, "got prompt"))


@case
def manager_installing(p):
    F.manager["in_progress_count"] = 1
    p.start()
    holds(p, lambda: F.manager.update(in_progress_count=0), "Manager is installing")


@case
def model_downloading(p):
    with open(os.path.join(p.tmp, "aria2-rpc.env"), "w") as f:
        f.write("COMFYUI_MANAGER_ARIA2_SERVER=http://127.0.0.1:16800\nCOMFYUI_MANAGER_ARIA2_SECRET=x\n")
    F.aria2 = 1
    p.start()
    holds(p, lambda: setattr(F, "aria2", 0), "model download(s) in progress")


@case
def installer_waiting_on_the_network(p):
    fake = os.path.join(p.tmp, "pip")
    with open(fake, "w") as f:
        f.write("import time\ntime.sleep(600)\n")
    q = subprocess.Popen(["python3", fake, "install", "x"])
    p.start()
    holds(p, lambda: (q.kill(), q.wait()), "pip is running")


@case
def gpu_busy_with_training(p):
    p.gpu("0\n73")
    p.start()
    holds(p, lambda: p.gpu("0\n0"), "GPU at 73%")


@case
def detached_work_on_the_cpu(p):
    q = subprocess.Popen(["python3", "-c", "while True: pass"], start_new_session=True)
    p.start()
    holds(p, lambda: (q.kill(), q.wait()), "is working")


@case
def someone_typing_in_a_terminal(p):
    pid, fd = pty.fork()
    if pid == 0:
        os.execvp("bash", ["bash", "--norc"])
    os.set_blocking(fd, False)

    def type_key():
        os.write(fd, b"\n")
        try:
            os.read(fd, 65536)
        except BlockingIOError:
            pass
    p.start()
    try:
        # The terminal STAYS OPEN afterwards: untouched, it must not hold the pod.
        holds(p, lambda: None, "typing in a terminal", each=type_key, stop_within=40)
    finally:
        os.kill(pid, signal.SIGKILL)
        os.waitpid(pid, 0)
        os.close(fd)


@case
def notebook_cell_running(p):
    q = subprocess.Popen(["bash", "-c", "exec -a 'jupyter-lab' sleep 600"])
    k = {"execution_state": "busy", "last_activity": "2026-01-01T00:00:00.000000Z"}
    F.kernels = [k]
    p.start()
    try:
        holds(p, lambda: k.update(execution_state="idle"), "a notebook cell is running")
    finally:
        q.kill()
        q.wait()


@case
def pod_still_starting(p):
    q = subprocess.Popen(["sleep", "600"])
    with open(os.path.join(p.tmp, "booting"), "w") as f:
        f.write(str(q.pid))
    p.start()
    # Ends by the script dying without removing its marker: that must not hold forever.
    holds(p, lambda: (q.kill(), q.wait()), "still starting")


@case
def saves_and_uploads_through_the_web_pages(p):
    p.start()
    holds(p, lambda: None, "POST /api/userdata/workflows",
          each=lambda: p.add(p.web, "1.0 POST /api/userdata/workflows%2Fa.json 200"))


@case
def files_saved_in_code_server(p):
    d = "/root/.local/share/code-server/User/History/idletest"
    os.makedirs(d, exist_ok=True)

    def save():
        with open(d + "/entries.json", "w") as f:
            f.write("{}")
    p.start()
    holds(p, lambda: None, "a file was saved in code-server", each=save)


@case
def open_tab_alone_does_not_count(p):
    p.start()
    end = time.time() + 20
    while time.time() < end and not F.stops:
        p.add(p.web, "1.0 POST /comfyui_mcp_panel/launcher/handshake 200")
        p.add(p.web, "1.0 POST /comfyui-mcp/idle-stop/keep-running 403")
        p.http("/comfyui-mcp/pod.json", x_cmcp_page="1")
        time.sleep(0.2)
    assert F.stops, "background requests from an open tab kept the pod running"


@case
def queue_and_gpu_unreadable_holds_the_pod_and_says_so(p):
    F.prompt_status = 500
    p.gpu("Unable to determine the device handle", rc=9)
    p.env["IDLE_STOP_UNSURE_S"] = "4"
    p.start()
    never(lambda: F.stops, HOLD_S, "stopped although neither the queue nor the GPU could be read")
    assert "check 'comfyui' failed" in p.log() and "does not stop by itself for now" in p.log(), p.log()
    assert p.http(PAGE)[1]["idle_stop"]["problem"]["stops"] is False
    assert p.log().count("THIS POD WILL NOT STOP ITSELF") >= 2, "the failure is not repeated in the log"
    assert "comfyui" in p.http(PATHS, token=p.token())[1]["failed_checks"]
    F.prompt_status = 200
    p.gpu("0")
    wait(lambda: F.stops, 20, "did not stop after the checks recovered")
    assert "check 'comfyui' works again" in p.log()


@case
def queue_unreadable_but_all_quiet_stops_later(p):
    F.prompt_status = 500
    p.env["IDLE_STOP_UNSURE_S"] = "15"
    p.start()
    t = time.time()
    wait(lambda: F.stops, 45, "an unreadable queue kept a quiet pod running forever\n" + p.log())
    assert time.time() - t > 12, "stopped at the normal limit although the queue could not be read"


@case
def broken_gpu_check_puts_the_stop_off_but_not_forever(p):
    p.env["IDLE_STOP_UNSURE_S"] = "15"
    p.gpu("Unable to determine the device handle", rc=9)
    p.start()
    t = time.time()
    wait(lambda: F.stops, 40, "a broken GPU check kept the pod running forever\n" + p.log())
    assert time.time() - t > 12, "stopped at the normal limit although the GPU could not be read"
    log = p.log()
    assert "check 'gpu' failed" in log and "stopping now, no use seen for" in log and "warning: stopping in" in log, log


@case
def work_restarts_the_longer_limit(p):
    p.env["IDLE_STOP_UNSURE_S"] = "10"
    p.gpu("Unable to determine the device handle", rc=9)
    p.start()
    F.queue = 1
    never(lambda: F.stops, 20, "stopped during a job, with a broken GPU check")
    F.queue = 0
    never(lambda: F.stops, 7, "the job did not restart the longer limit")
    wait(lambda: F.stops, 20, "did not stop after the job")


class Told:
    """Checks that answer what the test says; with it the watcher runs on simulated time."""
    def __init__(self, states):
        self.states, self.comfy_answered, self.net_rate, self.node_list_ended = states, False, 0.0, False

    def run(self):
        return {n: IW.Result(self.states.get(n, IW.IDLE), n) for n in ("gpu", "network", "processes", "page", "requests", "comfyui")}


@case
def two_hours_exactly_on_simulated_time(p):
    """The real limits: 10 minutes, 3 minutes of warning, 2 hours with a failed check."""
    global IW
    sys.path.insert(0, DIR)
    import idle_watch as IW
    lines, stops, t, answer = [], [], [0.0], [0]
    IW.write, IW.TICK_S = lines.append, 30.0
    IW.OVERRIDE_FILE = os.path.join(p.tmp, "minutes")

    class Run:
        def __init__(self, *a, **k):
            stops.append(t[0])
            self.returncode, self.stdout, self.stderr = answer[0], "", ""

    def play(minutes, script, hours, before=lambda w, t: None):
        """script: time -> failed or busy checks. Returns (times of stop calls, states seen, time of the first warning)."""
        os.environ["IDLE_STOP_MINUTES"], os.environ["RUNPOD_API_KEY"], os.environ["RUNPOD_POD_ID"] = str(minutes), "k", "p"
        lines.clear(), stops.clear()
        t[0] = 0.0
        c = Told({})
        w = IW.Watcher(c, now=lambda: t[0])
        states, warned = [], None
        while t[0] < hours * 3600 and (not stops or answer[0]):
            c.states = script(t[0])
            before(w, t[0])
            w.tick()
            states.append(w.pod_json()["idle_stop"]["state"])
            if warned is None and w.pod_json()["idle_stop"]["warning"]:
                warned = t[0]
            t[0] += 30
        return list(stops), states, warned

    real, IW.subprocess = IW.subprocess, type("S", (), {"run": Run})
    U, B, H = IW.UNKNOWN, IW.BUSY, 3600
    near = lambda a, b: a and abs(a[0] - b) <= 60
    try:
        stop, _, warned = play(10, lambda t: {}, 1)
        assert near(stop, 600) and abs(warned - 420) <= 30, (stop, warned)
        for name in ("gpu", "page"):
            stop, states, warned = play(10, lambda t: {name: U}, 5)
            assert near(stop, 2 * H) and 150 <= stop[0] - warned <= 210, (name, stop, warned)
            assert "stopping now, no use seen for 2 hours" in "".join(lines), lines
        # use restarts the 2 hours
        stop, _, _ = play(10, lambda t: {"page": U, **({"comfyui": B} if 5000 <= t < 5400 else {})}, 6)
        assert near(stop, 5400 + 2 * H), stop
        stop, _, _ = play(10, lambda t: {"page": U}, 6, lambda w, t: w.in_use("agent") if t == 7080 else None)
        assert near(stop, 7080 + 2 * H), stop
        # fails only now and then: still 2 hours, with the full warning
        stop, _, warned = play(10, lambda t: {"gpu": U} if t % 300 == 0 else {}, 5)
        assert near(stop, 2 * H) and stop[0] - warned >= 150, (stop, warned)
        # fixed after an hour: the normal limit counts from then
        stop, _, _ = play(10, lambda t: {"gpu": U} if t < H else {}, 5)
        assert near(stop, H + 600), stop
        # breaks during the warning: put off, not stopped
        stop, _, _ = play(10, lambda t: {"gpu": U} if t >= 500 else {}, 5)
        assert near(stop, 2 * H), stop
        # a longer limit of the owner's wins
        assert near(play(180, lambda t: {"gpu": U}, 5)[0], 3 * H)
        # a limit lowered below the time already idle still leaves the warning time
        def lower(w, t):
            if t == 1800:
                with open(IW.OVERRIDE_FILE, "w") as f:
                    f.write("10")
        stop, _, warned = play(60, lambda t: {}, 3, lower)
        os.remove(IW.OVERRIDE_FILE)
        assert 1950 <= stop[0] <= 2040 and stop[0] - warned >= 150, (stop, warned)
        # jobs cannot be read: 2 hours in which GPU, network and processor are read and quiet
        stop, _, warned = play(10, lambda t: {"comfyui": U}, 5)
        assert near(stop, 2 * H) and stop[0] - warned >= 150 and "while a check fails: comfyui" in "".join(lines), (stop, warned)
        for meter in ("gpu", "network", "processes"):
            stop, _, _ = play(10, lambda t: {"comfyui": U, **({meter: B} if t == 6000 else {})}, 6)
            assert near(stop, 6000 + 2 * H), (meter, "one busy moment must restart the 2 hours", stop)
            stop, _, _ = play(10, lambda t: {"comfyui": U, **({meter: U} if t == 6000 else {})}, 6)
            assert near(stop, 6000 + 2 * H), (meter, "one unreadable moment must restart them too", stop)
            seen = []
            assert not play(10, lambda t: {"comfyui": U, meter: U}, 30,
                            lambda w, t: seen.append(w.pod_json()["idle_stop"]["problem"]))[0], meter
            assert seen[-1]["stops"] is False and "does not stop by itself" in seen[-1]["text"], seen[-1]
            assert sum("WILL NOT STOP ITSELF" in l and "'comfyui'" in l for l in lines) >= 25, "not repeated every hour"
        # the network check is both: a download may be running and a meter is missing
        assert not play(10, lambda t: {"network": U}, 30)[0]
        # pod.json names the limit that applies right now, also after the check works again
        def limits(minutes, *failed):
            seen = []
            play(minutes, lambda t: failed[min(int(t // 60), len(failed) - 1)], 0.1,
                 lambda w, t: t and t % 60 == 30 and seen.append(w.pod_json()["idle_stop"]["stops_after_minutes"]))
            return seen[:len(failed)]
        assert limits(10, {}, {"page": U}, {"gpu": U}, {"comfyui": U}, {"comfyui": U, "gpu": U}, {}) == [10, 120, 120, 120, None, 10]
        assert limits(180, {"gpu": U}) == [180] and limits(0, {"gpu": U}) == [None]
        # 0 = never, whatever fails
        for failed in ({"page": U}, {"gpu": U}, {"comfyui": U}, {}):
            stop, states, _ = play(0, lambda t: failed, 30)
            assert not stop and set(states) == {"off"}, (failed, stop)
        # the stop itself fails: stays on, says so, tries again
        answer[0] = 1
        stop, states, _ = play(10, lambda t: {"gpu": U}, 3)
        assert len(stop) >= 8 and near(stop, 2 * H) and set(states[-60:]) == {"stop_failed"}, (stop, states[-60:])
        assert sum("stop_failed: the stop failed and this pod still costs money" in l for l in lines) == len(stop)
    finally:
        IW.subprocess = real


@case
def managers_list_of_node_packs_is_reported(p):
    p.env["IDLE_STOP_MINUTES"] = "5"
    f = os.path.join(p.tmp, "1_nodes.json")

    def told():
        return [l.split("download: ")[1] for l in p.log().splitlines() if "[comfyui-mcp/pod] download: ComfyUI Manager" in l]

    def again(age=None):
        if p.proc:
            p.proc.kill(); p.proc.wait()
        if age is not None:
            open(f, "w").close()
            os.utime(f, (time.time() - age,) * 2)
        p.start()
        wait(told, 10, "nothing about Manager's list")
    again()
    assert "is loading" in told()[0] and "may fail" in told()[0], told()
    open(f, "w").close()
    wait(lambda: len(told()) == 2, 10, "did not say that the list is ready")
    assert told()[1].endswith("is ready"), told()
    again(90000)
    assert "is loading" in told()[0] and "already works" in told()[0], told()
    p.add(p.comfy, "Cannot connect to comfyregistry.")
    wait(lambda: len(told()) == 2, 10, "did not say that loading failed")
    assert "could not load" in told()[1] and "older one" in told()[1], told()
    again(60)
    time.sleep(2)
    assert len(told()) == 1 and told()[0].endswith("is ready"), told()


@case
def crashed_comfyui_does_not_keep_the_pod(p):
    p.crash_comfyui()
    p.start()
    wait(lambda: F.stops, 20, "a pod whose ComfyUI is gone was never stopped")


@case
def comfyui_still_loading(p):
    p.env["COMFY_PORT"] = "13999"
    p.start()
    holds(p, lambda: (p.comfyui.kill(), p.comfyui.wait()), "ComfyUI is still starting")


@case
def job_at_the_last_second_wins(p):
    F.race = True
    os.remove(os.path.join(p.shim, "nvidia-smi"))   # so the re-check follows within milliseconds
    p.start()
    never(lambda: F.stops, HOLD_S * 2, "stopped although a job had just arrived")
    assert F.raced >= 2, f"the re-check before the stop did not happen ({F.raced})"
    assert "shutdown cancelled" in p.log()
    F.race = False
    wait(lambda: F.stops, 20, "did not stop once the jobs ended")


@case
def zero_turns_it_off_and_a_change_applies_live(p):
    p.env["IDLE_STOP_MINUTES"] = "0"
    p.start()
    never(lambda: F.stops, HOLD_S, "stopped with IDLE_STOP_MINUTES=0")
    assert p.http(PATHS)[1]["state"] == "off" and "OFF" in p.log()
    r = p.cli("set", str(LIMIT_S / 60))
    assert r.returncode == 0, r.stderr
    wait(lambda: F.stops, 20, "a new value was not picked up")


@case
def unset_means_10_and_nonsense_means_10(p):
    p.env["IDLE_STOP_MINUTES"] = "soon"
    p.start()
    assert "is not a number of minutes; using 10" in p.log()
    assert p.http(PATHS)[1]["idle_stop_minutes"] == 10
    p.proc.kill(); p.proc.wait()
    del p.env["IDLE_STOP_MINUTES"]
    p.start()
    assert p.http(PATHS)[1]["idle_stop_minutes"] == 10


@case
def only_the_token_can_keep_it_running(p):
    p.env["IDLE_STOP_MINUTES"] = "0.2"
    p.start()
    keep = PATHS + "/keep-running"
    assert p.http(keep, "POST")[0] == 403 and p.http(keep, "POST", "wrong")[0] == 403
    assert p.http(keep, "GET", p.token())[0] == 404, "a plain link must not keep the pod running"
    for path in (PATHS, PATHS + "/stop", "/stop"):
        assert p.http(path, "POST", p.token())[0] == 404, f"{path} should not exist"
    assert not F.stops
    anyone = p.http(PATHS)[1]
    assert "busy_with" not in anyone and "failed_checks" not in anyone, anyone
    assert oct(os.stat(os.path.join(p.tmp, "idle-stop-token")).st_mode)[-3:] == "600"
    assert p.token() not in p.log(), "the token is in the log"
    wait(lambda: p.http(PATHS)[1]["state"] == "warning", 20, "no warning")
    s = p.http(keep, "POST", p.token())
    assert s[0] == 200 and s[1]["state"] == "active", s
    never(lambda: F.stops, 9, "keep-running did not restart the clock")
    assert p.cli("keep").returncode == 0
    wait(lambda: F.stops, 30, "keep-running must only restart the clock, not turn it off")


@case
def app_token_is_accepted(p):
    p.env["DEADMAN_TOKEN"] = "app-token"
    p.start()
    assert p.http(PATHS + "/keep-running", "POST", "app-token")[0] == 200


@case
def refused_stop_is_reported_and_retried(p):
    F.answer = REFUSED
    p.start()
    wait(lambda: len(F.stops) >= 2, 30, "a refused stop was not retried")
    assert "STILL BILLING" in p.log()
    F.queue = 1
    wait(lambda: "shutdown cancelled" in p.log(), 10, "work after a failed stop did not cancel it")


@case
def missing_key_is_reported(p):
    p.env.pop("RUNPOD_API_KEY")
    p.start()
    assert "CANNOT stop itself" in p.log()
    wait(lambda: "STILL BILLING" in p.log(), 20, "nothing said that the pod is still billing")
    assert p.http(PATHS)[1]["state"] == "cannot_stop"


def deadman(p, **env):
    return subprocess.Popen(["bash", f"{DIR}/deadman_watch.sh"], env={
        **p.env, "DEADMAN_BOOT_GRACE_S": "2", "DEADMAN_BEAT_GRACE_S": "2", "DEADMAN_TICK_S": "1",
        "DEADMAN_BEAT_FILE": os.path.join(p.tmp, "beat"), **env})


def deadman_log(p):
    with open(os.path.join(p.tmp, "deadman.log")) as f:
        return f.read()


PAGE = "/comfyui-mcp/pod.json"
USE = "/comfyui-mcp/in-use"


@case
def input_in_the_page_keeps_it_running(p):
    p.start()
    end = time.time() + HOLD_S
    while time.time() < end:
        assert p.http(USE, "POST", x_cmcp_in_use="input")[0] == 200
        assert not F.stops, "STOPPED THE POD although someone was using the page"
        assert not p.http(PAGE)[1]["idle_stop"]["warning"]
        time.sleep(1)
    wait(lambda: F.stops, 20, "did not stop after the input ended")


@case
def input_cancels_the_warning(p):
    p.env["IDLE_STOP_MINUTES"] = "0.2"
    p.start()
    wait(lambda: p.http(PAGE)[1]["idle_stop"]["warning"], 20, "no warning")
    p.http(USE, "POST", x_cmcp_in_use="agent")
    s = p.http(PAGE)[1]["idle_stop"]
    assert not s["warning"] and s["state"] == "active" and s["idle_seconds"] == 0, s
    never(lambda: F.stops, 9, "a signal during the warning did not restart the clock")
    assert "[comfyui-mcp/pod] active: in use again" in p.log(), p.log()
    wait(lambda: F.stops, 20, "a signal must only restart the clock")


@case
def the_page_signal_cannot_do_anything_else(p):
    p.env["IDLE_STOP_MINUTES"] = "5"
    p.start()
    assert p.http(USE, "POST")[0] == 400, "a request another website could send was accepted"
    assert p.http(USE, "POST", x_cmcp_in_use="stop")[0] == 400
    assert p.http(USE)[0] == 404, "a plain link must not keep the pod running"
    assert p.http(PAGE, "POST")[0] == 404
    assert not F.stops


@case
def pod_json_is_what_the_app_expects(p):
    p.env["IDLE_STOP_MINUTES"] = "10"
    p.start()
    time.sleep(2)
    s = p.http(PAGE)[1]["idle_stop"]
    assert set(s) == {"version", "minutes", "idle_seconds", "armed", "state", "seconds_left", "warning", "warning_seconds", "problem",
                      "stops_after_minutes"}, s
    assert s["stops_after_minutes"] == 10, s
    assert s["problem"] is None, s
    assert s["version"] == 1 and s["minutes"] == 10 and s["armed"] is True and s["warning_seconds"] == 180, s
    assert 0 <= s["idle_seconds"] < 60 and 540 < s["seconds_left"] <= 600, s
    p.proc.kill(); p.proc.wait()
    p.env["IDLE_STOP_MINUTES"] = "0"
    p.start()
    s = p.http(PAGE)[1]["idle_stop"]
    assert s["minutes"] == 0 and s["armed"] is False and s["idle_seconds"] is None and s["state"] == "off", s
    p.proc.kill(); p.proc.wait()
    p.env["IDLE_STOP_MINUTES"] = "10"
    del p.env["RUNPOD_API_KEY"]
    p.start()
    s = p.http(PAGE)[1]["idle_stop"]
    assert s["armed"] is False and s["stops_after_minutes"] is None, s


@case
def a_page_that_cannot_report_input_holds_the_pod(p):
    p.start()
    wait(lambda: "ready:" in p.log(), 10, "not ready")
    ws = socket.create_connection(("127.0.0.1", 13001))        # the page's websocket
    p.add(p.web, f"{time.time():.3f} GET / 200")
    never(lambda: F.stops, HOLD_S, "stopped although the open page could not report input")
    assert "does not report input" in p.log(), p.log()
    ws.close()
    wait(lambda: F.stops, 30, "did not stop after the page was closed")


@case
def a_page_that_cannot_report_input_does_not_hold_it_forever(p):
    p.env["IDLE_STOP_UNSURE_S"] = "15"
    p.start()
    wait(lambda: "ready:" in p.log(), 10, "not ready")
    ws = socket.create_connection(("127.0.0.1", 13001))
    p.add(p.web, f"{time.time():.3f} GET / 200")
    wait(lambda: F.stops, 50, "a page that cannot report input kept the pod running forever")
    ws.close()
    assert "an open ComfyUI page cannot report use" in p.log(), p.log()


@case
def a_page_that_reports_input_does_not_hold_the_pod(p):
    p.start()
    ws = socket.create_connection(("127.0.0.1", 13001))
    p.add(p.web, f"{time.time():.3f} GET / 200")
    end = time.time() + 25
    while time.time() < end and not F.stops:
        p.http(PAGE, x_cmcp_page="1")
        time.sleep(0.5)
    ws.close()
    assert F.stops, "an open but untouched page kept the pod running"
    assert "does not report input" not in p.log(), p.log()


@case
def download_started_by_the_agent(p):
    F.panel = [{"id": "1", "status": "done"}, {"id": "2", "status": "downloading"}]
    p.start()
    holds(p, lambda: F.panel[1].update(status="done"), "model download(s) by the agent")


@case
def owner_lines_come_at_most_once_a_minute(p):
    p.env["IDLE_STOP_MINUTES"] = "5"
    p.start()
    never(lambda: F.stops, 135, "stopped early")
    idle = [l for l in p.log().splitlines() if "[comfyui-mcp/pod] idle:" in l]
    assert idle == ["[comfyui-mcp/pod] idle: idle for 1 of 5 minutes", "[comfyui-mcp/pod] idle: idle for 2 of 5 minutes"], idle


@case
def deadman_never_stops_a_pod_set_to_zero(p):
    p.env["IDLE_STOP_MINUTES"] = "0"
    p.start()
    d = deadman(p)
    try:
        never(lambda: F.stops, HOLD_S, "the dead-man switch stopped a pod that is set to never stop")
        p.proc.kill(); p.proc.wait()
        never(lambda: F.stops, 25, "the same, with the idle watcher gone")
        assert "not stopped: off" in deadman_log(p), deadman_log(p)
    finally:
        d.kill(); d.wait()


@case
def deadman_leaves_a_pod_alone_that_manages_itself(p):
    p.env["IDLE_STOP_MINUTES"] = "5"
    p.start()
    d = deadman(p)
    try:
        never(lambda: F.stops, 20, "the dead-man switch stopped a pod that manages its own idle stop")
        assert "not stopped: managed" in deadman_log(p), deadman_log(p)
        p.proc.send_signal(signal.SIGSTOP)      # a watcher that hangs manages nothing
        wait(lambda: F.stops, 60, "a hanging idle watcher disarmed the dead-man switch")
    finally:
        d.kill(); d.wait()


@case
def deadman_without_the_watcher_waits_for_work(p):
    F.queue = 1
    d = deadman(p)
    try:
        never(lambda: F.stops, 25, "the dead-man switch cut off a running job")
        assert "not stopped: busy" in deadman_log(p), deadman_log(p)
        F.queue = 0
        wait(lambda: F.stops, 40, "the dead-man switch did not stop the pod after the job")
    finally:
        d.kill(); d.wait()


@case
def deadman_without_the_watcher_does_not_wait_forever_for_a_broken_check(p):
    p.gpu("Unable to determine the device handle", rc=9)
    d = deadman(p, DEADMAN_UNKNOWN_HOLD_S="15")
    try:
        never(lambda: F.stops, 12, "stopped at once on a broken check")
        wait(lambda: F.stops, 50, "a broken check disarmed the dead-man switch")
    finally:
        d.kill(); d.wait()


@case
def deadman_works_without_the_watcher(p):
    d = deadman(p)
    try:
        wait(lambda: F.stops, 40, "the dead-man switch depends on the idle watcher")
    finally:
        d.kill(); d.wait()


def main():
    for port in (13001, 16800, 8888, 18199):
        threading.Thread(target=ThreadingHTTPServer(("127.0.0.1", port), H).serve_forever, daemon=True).start()
    only, failed = sys.argv[1:], 0
    for f in CASES:
        if only and f.__name__ not in only:
            continue
        p = Pod()
        t = time.time()
        try:
            f(p)
            print(f"ok    {f.__name__} ({time.time() - t:.0f}s)", flush=True)
        except Exception as e:
            failed += 1
            print(f"FAIL  {f.__name__}: {type(e).__name__}: {e}\n--- log\n{p.log()[-2500:]}", flush=True)
        finally:
            p.close()
    print(f"idle harness: {failed} of {len(CASES)} failed" if failed else "idle harness: all scenarios passed")
    sys.exit(1 if failed else 0)


if __name__ == "__main__":
    main()
