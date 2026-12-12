import { describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  parseCrashBlock,
  formatCrashNote,
  comfyuiLogCandidates,
  readComfyuiCrashLog,
  formatNoCrashSignatureNote,
  PREV_LOG_FRESH_MS,
} from "../services/crash-log.js";

// The MOTIVATING CASE: a Wan2.2 build crashed ComfyUI with a native access
// violation. This is the real traceback captured in the log.
const WAN_CRASH = `
2026-06-24 12:00:01 [INFO] got prompt
2026-06-24 12:00:02 [INFO] Using split attention in VAE
Windows fatal exception: access violation

Current thread 0x00004abc (most recent call first):
  File "C:\\Users\\Artokun\\ComfyUI-Installs\\ComfyUI\\ComfyUI\\custom_nodes\\ComfyUI-WanVideoWrapper\\utils.py", line 338 in apply_lora
  File "C:\\Users\\Artokun\\ComfyUI-Installs\\ComfyUI\\ComfyUI\\custom_nodes\\ComfyUI-WanVideoWrapper\\nodes_model_loading.py", line 1736 in loadmodel
  File "C:\\Users\\Artokun\\ComfyUI-Installs\\ComfyUI\\ComfyUI\\execution.py", line 152 in recursive_execute
`;

// #2497 — a MiniMax H3 render aborted ComfyUI inside SageAttention's CUDA
// kernel. Two things make this shape different from WAN_CRASH: the signature
// (`Fatal Python error: Aborted`) says nothing on its own, and the line that
// names the failing subsystem sits ABOVE it; and the only custom node on the
// stack (TiledDiffusion) is a monkey-patch that passes straight through to the
// original sampler, so blaming it sends the user to update an innocent node.
const SAGE_ABORT = [
  "got prompt",
  "Requested to load MiniMaxRef2VideoModel",
  " 35%|###5      | 7/20 [02:41<04:59, 23.05s/it]",
  "[ERROR] Error running sage attention: CUDA error: an illegal memory access was encountered, using pytorch attention instead.",
  "Traceback (most recent call last):",
  '  File "C:\\ComfyUI\\comfy\\ldm\\modules\\attention.py", line 512, in attention_sage',
  "    out = sageattn(q, k, v, is_causal=False)",
  '  File "C:\\ComfyUI\\custom_nodes\\ComfyUI-TiledDiffusion\\utils.py", line 121, in KSAMPLER_sample',
  "    return orig_fn(*args, **kwargs)",
  "Fatal Python error: Aborted",
  "",
  "Current thread 0x00004b1c (most recent call first):",
  '  File "C:\\ComfyUI\\comfy\\ldm\\modules\\attention.py", line 512 in attention_sage',
  '  File "C:\\ComfyUI\\custom_nodes\\ComfyUI-TiledDiffusion\\utils.py", line 121 in KSAMPLER_sample',
].join("\n");

describe("parseCrashBlock", () => {
  it("extracts the culprit node + frame from the WanVideoWrapper access violation", () => {
    const r = parseCrashBlock(WAN_CRASH);
    expect(r.fatal).toBe(true);
    expect(r.culpritNode).toBe("ComfyUI-WanVideoWrapper");
    // The DEEPEST custom-node frame is apply_lora at utils.py:338 — the last
    // custom_nodes frame before execution drops into core ComfyUI.
    expect(r.culpritFrame).toBe("utils.py:338");
    expect(r.block).toContain("access violation");
    expect(r.block).toContain("apply_lora");
  });

  it("returns fatal:false for a clean log (no crash signature)", () => {
    const clean = `
2026-06-24 12:00:01 [INFO] got prompt
2026-06-24 12:00:30 [INFO] Prompt executed in 28.4 seconds
2026-06-24 12:01:00 [INFO] Comfy is restarting…
`;
    const r = parseCrashBlock(clean);
    expect(r.fatal).toBe(false);
    expect(r.block).toBe("");
    expect(r.culpritNode).toBeUndefined();
  });

  it("detects a bare segmentation fault and a forward-slash custom_nodes frame", () => {
    const seg = `
[INFO] sampling
Segmentation fault (core dumped)
  File "/home/u/ComfyUI/custom_nodes/SomeNativeNode/kernel.py", line 42 in forward
`;
    const r = parseCrashBlock(seg);
    expect(r.fatal).toBe(true);
    expect(r.culpritNode).toBe("SomeNativeNode");
    expect(r.culpritFrame).toBe("kernel.py:42");
  });

  it("detects a Fatal Python error and falls back to any frame when no custom node is in the trace", () => {
    const core = `
Fatal Python error: Illegal instruction

Current thread (most recent call first):
  File "/home/u/ComfyUI/comfy/model_management.py", line 900 in load_models_gpu
`;
    const r = parseCrashBlock(core);
    expect(r.fatal).toBe(true);
    expect(r.culpritNode).toBeUndefined();
    expect(r.culpritFrame).toBe("model_management.py:900");
  });

  it("extracts a colon-form custom_nodes frame from a native crash", () => {
    const tb = `
Fatal Python error: Segmentation fault

Traceback (most recent call last):
  File "custom_nodes/ComfyUI-WanVideoWrapper/nodes.py", line 10, in run
RuntimeError: CUDA error
`;
    const r = parseCrashBlock(tb);
    expect(r.fatal).toBe(true);
    expect(r.culpritNode).toBe("ComfyUI-WanVideoWrapper");
    expect(r.culpritFrame).toBe("nodes.py:10");
  });

  it("does NOT treat a bare Python traceback (no native signature) as a crash", () => {
    const tb = `
Traceback (most recent call last):
  File "custom_nodes/Some-Node/nodes.py", line 10, in run
ValueError: bad input
[2026-06-25T22:00:00Z] [INFO] Prompt executed (recovered, node returned an error)
`;
    const r = parseCrashBlock(tb);
    expect(r.fatal).toBe(false);
    expect(r.fingerprint).toBeUndefined();
  });

  it("does NOT treat a swallowed 'Exception ignored in: __del__' block as a crash", () => {
    // CPython prints but SWALLOWS exceptions raised in __del__/weakref callbacks
    // during GC. The process keeps running (subsequent prompts succeed), so the
    // native signature INSIDE this block must not trip the crash banner.
    const swallowed = [
      "2026-07-28 17:11:20 [INFO] got prompt",
      "Exception ignored in: <function HostBuffer.__del__ at 0x0>",
      "Traceback (most recent call last):",
      '  File "~/.venv/Lib/site-packages/comfy_aimdo/host_buffer.py", line 129, in __del__',
      "    lib.hostbuf_free(ptr)",
      "OSError: exception: access violation writing 0x0000000000000024",
      "2026-07-28 17:11:22 [INFO] Prompt executed in 7.18 seconds",
      "2026-07-28 17:17:22 [INFO] got prompt",
      "2026-07-28 17:17:30 [INFO] Prompt executed in 8.00 seconds",
    ].join("\n");
    const r = parseCrashBlock(swallowed);
    expect(r.fatal).toBe(false);
    expect(r.block).toBe("");
    expect(r.fingerprint).toBeUndefined();
  });

  it("STILL flags a real native crash that appears after an earlier swallowed __del__ block", () => {
    // A swallowed destructor block earlier in the tail must not suppress a genuine
    // process crash that happens later.
    const mixed = [
      "Exception ignored in: <function HostBuffer.__del__ at 0x0>",
      "Traceback (most recent call last):",
      '  File "~/comfy_aimdo/host_buffer.py", line 129, in __del__',
      "OSError: exception: access violation writing 0x24",
      "2026-07-28 17:11:22 [INFO] Prompt executed in 7.18 seconds",
      "",
      "Windows fatal exception: access violation",
      "",
      "Current thread 0x00004abc (most recent call first):",
      '  File "C:\\\\ComfyUI\\\\custom_nodes\\\\SomeNode\\\\nodes.py", line 42 in run',
    ].join("\n");
    const r = parseCrashBlock(mixed);
    expect(r.fatal).toBe(true);
    expect(r.culpritNode).toBe("SomeNode");
    expect(r.culpritFrame).toBe("nodes.py:42");
  });

  it("flags a real crash after a swallowed block even with CRLF line endings", () => {
    // Windows logs use CRLF. The blank-line boundary in the swallowed-block
    // look-back must recognize "\r\n\r\n", or a genuine crash within 1200 chars
    // of an earlier swallowed block gets wrongly filtered out.
    const mixed = [
      "Exception ignored in: <function HostBuffer.__del__ at 0x0>",
      "Traceback (most recent call last):",
      '  File "~/comfy_aimdo/host_buffer.py", line 129, in __del__',
      "OSError: exception: access violation writing 0x24",
      "[INFO] Prompt executed in 7.18 seconds",
      "",
      "Windows fatal exception: access violation",
      "",
      "Current thread 0x00004abc (most recent call first):",
      '  File "C:\\\\ComfyUI\\\\custom_nodes\\\\SomeNode\\\\nodes.py", line 42 in run',
    ].join("\r\n");
    const r = parseCrashBlock(mixed);
    expect(r.fatal).toBe(true);
    expect(r.culpritNode).toBe("SomeNode");
    expect(r.culpritFrame).toBe("nodes.py:42");
  });

  it("fingerprints a crash stably so it can be deduped", () => {
    const a = parseCrashBlock(WAN_CRASH);
    const b = parseCrashBlock(WAN_CRASH + "\n[INFO] more log appended after restart\n");
    expect(a.fingerprint).toBeTruthy();
    // Same crash head → same fingerprint even though the tail grew post-restart.
    expect(b.fingerprint).toBe(a.fingerprint);
  });

  it("#2497 keeps the line ABOVE the signature that names what actually failed", () => {
    const r = parseCrashBlock(SAGE_ABORT);
    expect(r.fatal).toBe(true);
    // The abort itself is contentless; this is the only line that says "Sage".
    expect(r.block).toContain("Error running sage attention");
    expect(r.block).toContain("illegal memory access");
    // …and the signature it is context FOR is still there.
    expect(r.block).toContain("Fatal Python error: Aborted");
  });

  it("#2497 names the innermost NON-custom-node frame as the fault site", () => {
    const r = parseCrashBlock(SAGE_ABORT);
    // TiledDiffusion is on the stack only because it monkey-patches
    // KSAMPLER_sample and passes through — it is not where this died.
    expect(r.culpritNode).toBe("ComfyUI-TiledDiffusion");
    expect(r.faultFrame).toBe("attention.py:512");
  });

  it("#2497 leaves faultFrame UNSET when the custom node really is innermost", () => {
    // The motivating WanVideoWrapper case: the deepest frame IS in the node, so
    // the unhedged "update that node" verdict must survive this change.
    const r = parseCrashBlock(WAN_CRASH);
    expect(r.culpritNode).toBe("ComfyUI-WanVideoWrapper");
    expect(r.faultFrame).toBeUndefined();
  });

  it("#2497 does not let log printed AFTER the crash pose as a deeper frame", () => {
    // The region runs to the end of the tail, so it also holds whatever the
    // server printed once it came back. An ordinary traceback there must not
    // exonerate the node that actually segfaulted (gate r1 P1).
    const postCrashNoise = [
      "Segmentation fault",
      '  File "/home/u/ComfyUI/custom_nodes/GoodNode/nodes.py", line 5 in forward',
      "[INFO] Comfy is restarting…",
      "[INFO] got prompt",
      "Traceback (most recent call last):",
      '  File "/home/u/ComfyUI/comfy/server.py", line 2, in handler',
      "ValueError: unrelated later error",
    ].join("\n");
    const r = parseCrashBlock(postCrashNoise);
    expect(r.culpritNode).toBe("GoodNode");
    // server.py is in a DIFFERENT stack — it is not this crash's fault site.
    expect(r.faultFrame).toBeUndefined();
    // The block still shows the whole tail (unchanged), so assert on the ADVICE:
    // it must be the plain verdict, with no exonerating hedge.
    const note = formatCrashNote(r)!;
    expect(note).toContain("Update or fix that node before retrying");
    expect(note).not.toContain("NOT inside a custom node");
    expect(note).not.toContain("do not update GoodNode");
  });

  it("#2497 does not read a .py:N inside a SOURCE line as a frame", () => {
    // The indented line is code, not a frame. Reading `bad.py:99` out of the
    // string literal invented a non-custom fault site (gate r2 P1).
    const withSourceLine = [
      "Segmentation fault",
      "Traceback (most recent call last):",
      '  File "/home/u/ComfyUI/custom_nodes/Good/a.py", line 2, in y',
      '    raise RuntimeError("bad.py:99")',
    ].join("\n");
    const r = parseCrashBlock(withSourceLine);
    expect(r.culpritNode).toBe("Good");
    expect(r.faultFrame).toBeUndefined();
  });

  it("#2497 reads trace direction from THIS stack, not a later marker in the tail", () => {
    // The crash stack is most-recent-call-LAST, so its innermost frame is the
    // custom node at the bottom. A thread dump printed after the restart carries
    // a "most recent call first" marker; letting it flip the direction picked
    // core.py and exonerated the crashing node (gate r2 P1).
    const flipped = [
      "Segmentation fault",
      "Traceback (most recent call last):",
      '  File "/home/u/ComfyUI/comfy/core.py", line 1, in x',
      '  File "/home/u/ComfyUI/custom_nodes/Good/a.py", line 2, in y',
      "[INFO] Comfy is restarting…",
      "Current thread 0x1 (most recent call first):",
      '  File "/home/u/ComfyUI/comfy/server.py", line 9 in serve',
    ].join("\n");
    const r = parseCrashBlock(flipped);
    expect(r.culpritNode).toBe("Good");
    expect(r.faultFrame).toBeUndefined();
  });

  it("#2497 picks the culprit by THIS stack's direction, not a later dump's", () => {
    // Outer → Inner, most-recent-call-LAST, so Inner is the deepest custom node.
    // A restart dump below carries a "most recent call first" marker; obeying it
    // returned Outer and told the agent to update the wrong node (gate r3 P1).
    const flipped = [
      "Segmentation fault",
      "Traceback (most recent call last):",
      '  File "/home/u/ComfyUI/custom_nodes/Outer/o.py", line 1, in outer',
      '  File "/home/u/ComfyUI/custom_nodes/Inner/i.py", line 2, in inner',
      "[INFO] Comfy is restarting…",
      "Current thread 0x1 (most recent call first):",
      '  File "/home/u/ComfyUI/comfy/server.py", line 9 in serve',
    ].join("\n");
    const r = parseCrashBlock(flipped);
    expect(r.culpritNode).toBe("Inner");
    expect(r.culpritFrame).toBe("i.py:2");
  });

  it("#2497 does not take a custom_nodes path out of a SOURCE line as the culprit", () => {
    // The raise is code, not a frame. Reading it named a node that was never on
    // the stack and sent the agent to update it (gate r3 P1).
    const fake = [
      "Segmentation fault",
      "Traceback (most recent call last):",
      '  File "/home/u/ComfyUI/custom_nodes/Good/g.py", line 3, in run',
      '    raise RuntimeError("custom_nodes/Fake/f.py:99")',
    ].join("\n");
    const r = parseCrashBlock(fake);
    expect(r.culpritNode).toBe("Good");
    expect(r.culpritFrame).toBe("g.py:3");
  });

  it("#2497 fingerprints on the FATAL region, so added context cannot shift the key", () => {
    // Same crash, different preceding log. If the fingerprint keyed on the
    // displayed block, these would differ and a crash already injected would be
    // re-injected on the next resume.
    const tail = SAGE_ABORT.slice(SAGE_ABORT.indexOf("[ERROR] Error running sage"));
    const a = parseCrashBlock(`[INFO] got prompt\n[INFO] loaded model A\n${tail}`);
    const b = parseCrashBlock(`[INFO] a totally different preceding line\n${tail}`);
    expect(a.fingerprint).toBeTruthy();
    expect(b.fingerprint).toBe(a.fingerprint);
  });
});

describe("formatCrashNote", () => {
  it("builds an injectable note naming the culprit node", () => {
    const note = formatCrashNote(parseCrashBlock(WAN_CRASH));
    expect(note).not.toBeNull();
    expect(note!).toContain("ComfyUI crashed");
    expect(note!).toContain("ComfyUI-WanVideoWrapper");
    expect(note!).toContain("utils.py:338");
  });

  it("returns null on a clean parse", () => {
    expect(formatCrashNote({ fatal: false, block: "" })).toBeNull();
  });

  it("#2497 does NOT tell the user to update a node that only wrapped the call", () => {
    const note = formatCrashNote(parseCrashBlock(SAGE_ABORT))!;
    expect(note).not.toBeNull();
    // The old note said "Most likely culprit custom node: ComfyUI-TiledDiffusion.
    // Update or fix that node before retrying" — a confident wrong instruction.
    expect(note).not.toContain("Most likely culprit custom node");
    expect(note).not.toContain("Update or fix that node before retrying");
    // What it must say instead: where it really died, and that the node may be blameless.
    expect(note).toContain("attention.py:512");
    expect(note).toContain("NOT inside a custom node");
    expect(note).toContain("do not update ComfyUI-TiledDiffusion");
    // The causal line rides along in the block.
    expect(note).toContain("Error running sage attention");
  });

  it("#2497 still gives the unhedged verdict when the custom node IS the fault site", () => {
    const note = formatCrashNote(parseCrashBlock(WAN_CRASH))!;
    expect(note).toContain("Most likely culprit custom node");
    expect(note).toContain("Update or fix that node before retrying");
  });
});

describe("comfyuiLogCandidates", () => {
  it("prefers logs/comfyui.log over user/comfyui.log", () => {
    const c = comfyuiLogCandidates("/comfy");
    expect(c[0]).toMatch(/logs[\\/]+comfyui\.log$/);
    expect(c[1]).toMatch(/user[\\/]+comfyui\.log$/);
  });
});

// #796's class, in the place it costs most.
//
// `fatal: boolean` is a two-valued field carrying THREE states: a crash was
// found, no crash was found, and NOTHING WAS LOOKED AT. The third rendered as the
// second — and formatCrashNote returns null for !fatal, so a log that could not be
// opened (locked mid-write on Windows, permissions, a truncated read) told the
// agent its restart was CLEAN.
//
// That is the worst available direction. The whole feature exists so the agent
// does not re-run the graph that just killed the server, and silence reads as
// "safe to proceed".
describe("an unreadable log is not a clean restart", () => {
  it("says the outcome is UNKNOWN, and that nothing was scanned", () => {
    const note = formatCrashNote({
      fatal: false,
      block: "",
      unreadable: { path: "C:/comfy/user/comfyui.log", reason: "EBUSY: resource busy or locked" },
    });

    expect(note).not.toBeNull();
    expect(note!).toMatch(/could NOT be read/);
    expect(note!).toMatch(/UNKNOWN/);
    // It must not merely hedge — it has to say WHY the silence is uninformative.
    expect(note!).toMatch(/no crash signature was ruled out, because nothing was scanned/);
    // And name what it tried, so the user can go and look.
    expect(note!).toContain("C:/comfy/user/comfyui.log");
    expect(note!).toContain("EBUSY");
  });

  it("still stays silent for a genuinely clean restart", () => {
    // The noise guard: no `unreadable`, no note. A permanent unknown-banner on
    // every resume is how a real warning stops being read.
    expect(formatCrashNote({ fatal: false, block: "" })).toBeNull();
  });

  it("does not displace a REAL crash note", () => {
    const note = formatCrashNote({
      fatal: true,
      block: "Windows fatal exception: access violation",
      culpritNode: "ComfyUI-WanVideoWrapper",
      unreadable: { path: "x", reason: "y" },
    });

    expect(note!).toMatch(/ComfyUI crashed/);
    expect(note!).not.toMatch(/could NOT be read/);
  });
});

// THE WIRING, not just the helper. The tests above hand formatCrashNote a
// constructed result; they would all still pass if readComfyuiCrashLog never set
// `unreadable` at all. This drives the real function against a real unreadable
// path — and pins the fingerprint, because the injection site skips any note
// without one, so a missing fingerprint would silently suppress the warning.
describe("readComfyuiCrashLog reports an existing-but-unreadable log", () => {
  it("sets unreadable + a fingerprint when the log cannot be read", () => {
    const root = mkdtempSync(join(tmpdir(), "cmcp-crashlog-"));
    // A DIRECTORY where the log file goes: existsSync passes, statSync succeeds,
    // readFileSync throws EISDIR. That is the read-catch branch, cross-platform.
    mkdirSync(join(root, "user", "comfyui.log"), { recursive: true });

    const r = readComfyuiCrashLog(root);

    expect(r.fatal).toBe(false);
    expect(r.unreadable, "an existing log that cannot be read must be reported").toBeTruthy();
    expect(r.unreadable!.path).toContain("comfyui.log");
    expect(r.unreadable!.reason).toBeTruthy();
    // Without this the note is built and then dropped by the injection site.
    expect(r.fingerprint, "no fingerprint means the note is never injected").toBeTruthy();
    expect(r.fingerprint!).toMatch(/^unreadable:/);
    // End to end: the agent actually gets told.
    expect(formatCrashNote(r)).toMatch(/could NOT be read/);

    rmSync(root, { recursive: true, force: true });
  });

  it("stays silent when there is no log at all — nothing to report, not an unknown", () => {
    const root = mkdtempSync(join(tmpdir(), "cmcp-crashlog-empty-"));

    const r = readComfyuiCrashLog(root);

    expect(r.fatal).toBe(false);
    expect(r.unreadable).toBeUndefined();
    expect(formatCrashNote(r)).toBeNull();

    rmSync(root, { recursive: true, force: true });
  });

  it("is unchanged for a readable log with no crash", () => {
    const root = mkdtempSync(join(tmpdir(), "cmcp-crashlog-clean-"));
    mkdirSync(join(root, "user"), { recursive: true });
    writeFileSync(join(root, "user", "comfyui.log"), "[INFO] Prompt executed in 3.2 seconds\n");

    const r = readComfyuiCrashLog(root);

    expect(r.fatal).toBe(false);
    expect(r.unreadable).toBeUndefined();
    expect(formatCrashNote(r)).toBeNull();

    rmSync(root, { recursive: true, force: true });
  });
});

// #2934 — ComfyUI-Manager rotates user/comfyui.log to comfyui.prev.log when the
// restarted server starts, so after a crash + auto-restart the fatal block is in
// the PREVIOUS run's log and the fresh log is clean. And a restart with no crash
// signature anywhere said nothing at all, which the agent read as "clean".
describe("the previous run's log after an auto-restart (#2934)", () => {
  const CLEAN_STARTUP = "** ComfyUI startup time: 2026-12-01 10:00:00\n[INFO] Starting server\n";

  function install(files: Record<string, string>): string {
    const root = mkdtempSync(join(tmpdir(), "cmcp-crashlog-prev-"));
    mkdirSync(join(root, "user"), { recursive: true });
    for (const [rel, body] of Object.entries(files)) writeFileSync(join(root, "user", rel), body);
    return root;
  }

  it("finds the fatal block in user/comfyui.prev.log when the fresh log is clean", () => {
    const root = install({ "comfyui.log": CLEAN_STARTUP, "comfyui.prev.log": WAN_CRASH });
    const r = readComfyuiCrashLog(root);
    expect(r.fatal).toBe(true);
    expect(r.fromPreviousRun).toBe(true);
    expect(r.logPath).toMatch(/comfyui\.prev\.log$/);
    expect(r.culpritNode).toBe("ComfyUI-WanVideoWrapper");
    const note = formatCrashNote(r)!;
    expect(note).toMatch(/PREVIOUS run's log/);
    expect(note).toContain("comfyui.prev.log");
    rmSync(root, { recursive: true, force: true });
  });

  it("reads the --port-suffixed names ComfyUI-Manager uses", () => {
    const root = install({ "comfyui_8190.log": CLEAN_STARTUP, "comfyui_8190.prev.log": WAN_CRASH });
    expect(comfyuiLogCandidates(root, 8190)).toContain(join(root, "user", "comfyui_8190.log"));
    const r = readComfyuiCrashLog(root, { port: 8190 });
    expect(r.fatal).toBe(true);
    expect(r.logPath).toMatch(/comfyui_8190\.prev\.log$/);
    rmSync(root, { recursive: true, force: true });
  });

  it("ignores a stale prev log from an earlier restart", () => {
    const root = install({ "comfyui.log": CLEAN_STARTUP, "comfyui.prev.log": WAN_CRASH });
    const old = (Date.now() - PREV_LOG_FRESH_MS - 60_000) / 1000;
    utimesSync(join(root, "user", "comfyui.prev.log"), old, old);
    const r = readComfyuiCrashLog(root);
    expect(r.fatal).toBe(false);
    expect(r.scanned).toEqual([join(root, "user", "comfyui.log")]);
    rmSync(root, { recursive: true, force: true });
  });

  it("says explicitly that no crash signature was found, naming what was scanned", () => {
    const root = install({ "comfyui.log": CLEAN_STARTUP, "comfyui.prev.log": "[INFO] Prompt executed in 3s\n" });
    const r = readComfyuiCrashLog(root);
    expect(r.fatal).toBe(false);
    expect(formatCrashNote(r)).toBeNull();
    const note = formatNoCrashSignatureNote(r)!;
    expect(note).toMatch(/NO native crash signature/);
    expect(note).toContain("comfyui.log");
    expect(note).toContain("comfyui.prev.log");
    expect(note).toMatch(/out-of-memory/);
    // Stable per server run, so the orchestrator injects it once per restart.
    expect(r.runKey).toBeTruthy();
    expect(readComfyuiCrashLog(root).runKey).toBe(r.runKey);
    rmSync(root, { recursive: true, force: true });
  });

  it("has nothing to say when there was no log to scan, or a crash/unreadable note applies", () => {
    expect(formatNoCrashSignatureNote({ fatal: false, block: "" })).toBeNull();
    expect(formatNoCrashSignatureNote({ fatal: true, block: "x", scanned: ["a"] })).toBeNull();
    expect(
      formatNoCrashSignatureNote({ fatal: false, block: "", scanned: ["a"], unreadable: { path: "a", reason: "b" } }),
    ).toBeNull();
  });
});
