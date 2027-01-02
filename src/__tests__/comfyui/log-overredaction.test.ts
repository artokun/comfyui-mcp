// #1223 — the #1206 scrub redacted the diagnosis.
//
// `get_system_stats action:"logs"` came back with every custom-node path and
// every dotted module name replaced by «redacted»:
//
//   [INFO]  0.0 seconds (IMPORT FAILED): «redacted»
//     - «redacted»: ImportError: cannot import name 'pad' from '«redacted»' («redacted»)
//
// Diagnosing an IMPORT FAILED needs exactly those two things — which pack failed
// (a path) and which module the missing symbol came from. Redacting both reduces
// the log tool to "something, somewhere, failed", and the reporter had to bypass
// it and curl ComfyUI's own endpoint to get the answer.
//
// The cause: the opaque-run pass matches 24+ characters of an alphabet that
// includes `/`, `.`, `-` and `_`, on the reasoning that "ordinary prose breaks
// well before 24 chars". True of prose. False of a LOG, where paths are the
// dominant content.
//
// These are the real strings from the report. This file exists to keep them
// readable — but a redaction test that only checks the KEPT direction is
// worthless, so the credential half is asserted right alongside them.

import { describe, expect, it, vi } from "vitest";

const HF = "hf_aBcD3fGh1jKlMnOpQrStUvWxYz";

vi.mock("../../config.js", () => ({
  getComfyUIAuthHeaders: () => ({}),
  getComfyUIBaseUrl: () => "http://127.0.0.1:8188",
  config: { huggingfaceToken: HF, civitaiApiToken: undefined, comfyuiApiKey: undefined },
}));

const { scrubLogLines } = await import("../../comfyui/json-guard.js");

const one = (line: string): string => scrubLogLines([line])[0];

describe("a log keeps its paths and module names (#1223)", () => {
  // Verbatim from the issue.
  it.each([
    ["custom-node path", "[INFO]   10.8 seconds: /basedir/custom_nodes/comfyui-easy-use"],
    ["IMPORT FAILED path", "[INFO]    0.0 seconds (IMPORT FAILED): /basedir/custom_nodes/ComfyUI-LTXVideo"],
    ["dotted module", "cannot import name 'pad' from 'kornia.geometry.transform.pyramid'"],
    [
      "site-packages file",
      "(/comfy/mnt/venv/lib/python3.12/site-packages/kornia/geometry/transform/pyramid.py)",
    ],
    ["module-not-found", "  - .VRGDG_LTXLoopingSampler: ModuleNotFoundError: No module named 'ComfyUI-LTXVideo'"],
    ["output dir", "[VRGDG] Created 12 placeholder text file(s) in /basedir/output/VRGDG_TEMP/TextFiles"],
    ["windows path", "C:/Users/artokun/comfy/custom_nodes/ComfyUI-AnimateDiff-Evolved/nodes.py"],
    [
      "windows backslash custom-node traceback",
      '  File "D:\\ComfyUI\\custom_nodes\\ComfyUI-SeedVR2-VideoUpscaler-with-TensorRT\\src\\distorch2\\distorch_2.py", line 41, in patched_load_models_gpu',
    ],
    [
      "windows backslash custom-node IMPORT FAILED path",
      "[INFO]    0.0 seconds (IMPORT FAILED): D:\\ComfyUI\\custom_nodes\\ComfyUI-VideoHelperSuite",
    ],
    [
      "JSON-escaped windows backslash path",
      '"D:\\\\ComfyUI\\\\custom_nodes\\\\ComfyUI-SeedVR2-VideoUpscaler-with-TensorRT\\\\src\\\\distorch2\\\\distorch_2.py"',
    ],
    ["model filename", "loading model sd_xl_base_1.0.safetensors from checkpoints"],
    // DIGIT-LED names. Found by mutation: a letters-then-digits rule reads `4x`
    // as a blob, so the most common upscale filenames in any ComfyUI log would
    // have come back redacted — the very bug this fixes.
    ["digit-led upscale model", "/basedir/models/upscale_models/4x-UltraSharp.pth"],
    ["digit-led ESRGAN variant", "/basedir/models/upscale_models/8x_NMKD-Superscale.pth"],
    ["versioned checkpoint", "/basedir/models/checkpoints/v2-1_768-ema-pruned.ckpt"],
    // INTERLEAVED digits. `t5xxl` has one in the middle, and so do half the
    // text-encoder filenames in a modern ComfyUI log.
    ["interleaved text encoder", "/basedir/models/text_encoders/t5xxl_fp16.safetensors"],
    ["interleaved fp8 encoder", "/basedir/models/text_encoders/umt5_xxl_fp8_e4m3fn.safetensors"],
  ])("keeps %s intact", (_name, line) => {
    expect(one(line)).toBe(line);
  });

  it("keeps the pack name a keyword search would look for", () => {
    // The concrete downstream failure: the substring has to survive, or the
    // filter finds nothing and the tool claims the line does not exist.
    const line = "[INFO]    0.0 seconds (IMPORT FAILED): /basedir/custom_nodes/ComfyUI-LTXVideo";
    expect(one(line).toLowerCase()).toContain("ltxvideo");
  });
});

// THE OTHER DIRECTION. Narrowing a redaction rule is only safe if the thing it
// was for still goes. Each of these is a shape the old flat rule caught, and
// every one must still be caught by the new structure-aware one.
describe("credential shapes are still redacted (#1223)", () => {
  it.each([
    ["configured HF token", `[INFO] using ${HF} for auth`],
    ["unknown base64 blob", "[INFO] sig=YWJjZGVmZ2hpamtsbW5vcHFyc3R1dnd4eXoxMjM0NTY3ODkw"],
    ["hex digest", "[INFO] checksum d41d8cd98f00b204e9800998ecf8427e1a2b3c4d"],
    ["digit-led opaque run", "[INFO] id 9f2b7c41aa6e4d0e8b3f5a1c7e9d0b2f4a6c8e1d"],
    // Prefixed-key shape (`<prefix>_<blob>`). Deliberately NOT spelled like any
    // real vendor's live-key format — the first draft used one and GitHub push
    // protection rejected the commit, which is the correct outcome for a fixture
    // that pattern-matches a credential a scanner has to treat as real.
    ["prefixed vendor key", "[INFO] zq_demo_KjLmNoPqRsTuVwXyZ0123456789abcdef"],
    ["jwt-ish segment", "[INFO] eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9abcdefgh"],
  ])("still redacts a %s", (_name, line) => {
    const out = one(line);
    expect(out).toContain("redacted");
    expect(out).not.toBe(line);
  });

  it("redacts a token EMBEDDED in an otherwise ordinary path", () => {
    // The interesting mixed case: real structure around a real blob. The path
    // must survive and the blob must not.
    const out = one(`GET /basedir/custom_nodes/${HF}/x.py`);
    expect(out).not.toContain(HF);
    expect(out).toContain("custom_nodes");
  });

  it("still redacts an unknown token embedded in a Windows backslash path", () => {
    const token = "QNhK3xVmZp0RtLwYc7BdEf9Gs2Ju";
    const out = one(`File "D:\\custom_nodes\\${token}\\x.py"`);
    expect(out).not.toContain(token);
    expect(out).toContain("custom_nodes");
    expect(out).toContain("redacted");
  });

  it("does not mistake a JSON \\n escape for a Windows path segment", () => {
    const out = one('"hello\\nComfyUI-SeedVR2-VideoUpscaler-with-TensorRT"');
    expect(out).toContain("redacted");
  });

  it("does not mistake paired JSON \\n escapes around a hyphenated secret for a Windows path", () => {
    const secret = "secret-token-part-one-two-three";
    const out = one(`"line1\\n${secret}\\nline2"`);
    expect(out).not.toContain(secret);
    expect(out).toContain("redacted");
  });

  // SEPARATED blobs — the ones that actually exercise the per-part word test.
  //
  // Found by mutation: making the word test return `true` unconditionally killed
  // nothing, because every credential fixture above is either a CONFIGURED value
  // (caught by name in pass 1) or has no `/` or `.` at all (so it short-circuits
  // as one unbroken blob and never reaches the word test). The branch that
  // decides whether a SEPARATED run is a path or a secret had no coverage — and
  // it is the only branch this change actually loosened.
  it.each([
    ["a real 3-part JWT", "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dBjftJeZ4CVPmB92K27uhbUJU1p1r"],
    ["standard base64 carrying a slash", "YWJjZGVmZ2hpamts/bW5vcHFyc3R1dnd4eXoxMjM0"],
    ["an unknown token inside a path", "/basedir/custom_nodes/QNhK3xVmZp0RtLwYc7BdEf9Gs2Ju/x.py"],
    ["a dotted opaque pair", "aGVsbG93b3JsZGZvb2Jhcg.YmFyYmF6cXV4Y29ycmdl"],
    // No digits at all, so only the LENGTH cap can catch it — a chunk this long
    // is not a word whatever its spelling.
    ["a long all-alphabetic blob in a path", "/api/v1/QNhKxVmZpRtLwYcBdEfGsJuAbCdEfGhIjKl/logs"],
    // Interleaved and past the short-name allowance: a hex session id in a path
    // is the shape the digits-at-the-edges rule exists for, and it is under the
    // length cap, so ONLY that rule can catch it.
    ["a hex id inside a route", "/api/v1/sessions/9f2b7c41aa6e4d0e/logs"],
  ])("redacts %s even though it is separated", (_name, blob) => {
    const out = one(`[INFO] value ${blob}`);
    expect(out, `leaked: ${out}`).not.toContain(blob);
    expect(out).toContain("redacted");
  });

  it("redacts a labelled secret whatever its shape", () => {
    // Pass 2 is untouched by this change, and it is what covers a credential
    // that happens to be spelled like a word.
    expect(one("[INFO] api_key=correcthorsebatterystaple")).not.toContain("correcthorse");
  });
});

// CODEX REVIEW of this fix. It constructed credentials that the narrowed rule
// let through, and the two that were real are pinned here.
describe("codex review: credentials that survived the first draft (#1223)", () => {
  it("redacts a dotted token whose every part is individually name-shaped", () => {
    // Four 8-character mixed chunks. Each one passes the short-name allowance on
    // its own; granting that allowance per PART rather than per RUN let the whole
    // token out. A real name spends it at most once.
    //
    // Deliberately NO `Bearer` in front of it: the first version of this test had
    // one, so the scheme rule caught the line and the budget mutation survived —
    // the test proved the wrong mechanism. This is the shape rule alone.
    const token = "AbcD3fGh.IjKl9mNo.PqRs7tUv.WxYz2aBc";
    const out = one(`[WARN] upstream rejected ${token}`);
    expect(out, `leaked: ${out}`).not.toContain(token);
    // And NOT part-by-part: redacting the parts after the budget ran out would
    // still emit the first eight characters, which is a partial credential and a
    // false impression that the line was handled.
    expect(out, `leaked a fragment: ${out}`).not.toContain("AbcD3fGh");
  });

  it("redacts a bare `Bearer <token>` with no field name in front of it", () => {
    // No `=` or `:`, so the by-name pass never saw it — the flat opaque rule was
    // carrying this case by accident, and narrowing it exposed the gap.
    const token = "ABCDEFGHIJKLMNOPQRS/TUVWXYZabcdefghijklm";
    const out = one(`[WARN] upstream rejected Bearer ${token}`);
    expect(out, `leaked: ${out}`).not.toContain(token);
  });

  it.each([
    // Short enough that the scheme rule's length floor already excludes it.
    "[INFO] bearer authentication succeeded for the configured host",
    // Long enough to reach the rule — only the all-lowercase guard keeps this
    // one intact, and without it the log would read "basic «redacted» of ...".
    "[INFO] basic responsibilities of the node were restored after reload",
  ])("does NOT fire on an auth-scheme word used as ordinary English: %s", (line) => {
    // The other direction of the same rule: over-redacting prose would be the
    // same mistake this whole issue is about.
    expect(one(line)).toBe(line);
  });

  it("keeps a model name that spends the mixed allowance exactly once", () => {
    // The budget must be one, not zero — these are real filenames.
    for (const line of [
      "/basedir/models/text_encoders/umt5_xxl_fp8_e4m3fn.safetensors",
      "/basedir/models/diffusion_models/wan2.1_t2v_1.3B_bf16.safetensors",
      "/basedir/models/checkpoints/hunyuan_video_t2v_720p_bf16.safetensors",
    ]) {
      expect(one(line), line).toBe(line);
    }
  });
});
