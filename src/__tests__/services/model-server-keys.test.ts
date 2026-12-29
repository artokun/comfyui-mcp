import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearModelServerKey, forgetModelServer, keyEntries, modelServerId, modelServerKey, modelServerKeysPath, noteModelServerKey, onModelServerKeyChanged, resetModelServerKeysForTests, restoreModelServer, saveModelServerKey, serverOfKeyEntry } from "../../services/model-server-keys.js";
import { keyFileHook } from "../../orchestrator/key-file-gate.js";
import { uploadImage } from "../../services/image-management.js";
import { loadManifestFile } from "../../services/manifest.js";
import { buildAgentSpawnEnv, buildComfyuiMcpEnv, maskSecret } from "../../services/panel-secrets.js";
import { endpointKey, scanKey, scanOllamaServer } from "../../services/provider-keys.js";
import { logger } from "../../utils/logger.js";

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "model-server-keys-"));
  vi.stubEnv("COMFYUI_MCP_ENV_FILE", join(home, ".env"));
  vi.stubEnv("COMFYUI_MCP_OLLAMA_API_KEY", "");
  vi.stubEnv("OPENROUTER_API_KEY", "");
  resetModelServerKeysForTests();
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(home, { recursive: true, force: true });
});

const A = "http://gpu-box:11434/v1";
const B = "https://models.example/v1";

it("a server has one id, with or without /v1", () => {
  for (const same of ["http://gpu-box:11434", "http://GPU-box:11434/", A, "http://me:pw@gpu-box:11434/v1/?x#y"]) expect(modelServerId(same)).toBe("http://gpu-box:11434");
  expect(modelServerId("https://models.example:443/a/v1")).toBe("https://models.example/a");
  for (const none of ["", "gpu-box", "ftp://gpu-box"]) expect(modelServerId(none)).toBeUndefined();
});

describe("one key per server", () => {
  it("each goes to its own server and to no other", () => {
    expect(saveModelServerKey(A, " made-up-a ")).toBe(true);
    saveModelServerKey(B, "made-up-b");
    expect([modelServerKey(A), modelServerKey(B)]).toEqual(["made-up-a", "made-up-b"]);
    expect(endpointKey("ollama", "http://gpu-box:11434")).toBe("made-up-a");
    for (const other of ["https://gpu-box:11434/v1", "http://gpu-box:11435/v1", "http://gpu-box/v1", "http://gpu-box:11434/other/v1", "http://gpu-box.example:11434/v1", "http://127.0.0.1:11434", ""]) {
      expect(endpointKey("ollama", other), other).toBeUndefined();
    }
    expect(endpointKey("custom", A)).toBeUndefined();
  });

  it("wins over the key from the environment, which still serves the others", () => {
    vi.stubEnv("COMFYUI_MCP_OLLAMA_API_KEY", "made-up-env");
    saveModelServerKey("http://127.0.0.1:8000/v1", "made-up-own");
    expect(endpointKey("ollama", "http://127.0.0.1:8000/v1")).toBe("made-up-own");
    expect(endpointKey("ollama", "http://127.0.0.1:9000/v1")).toBe("made-up-env");
  });

  it("a scan sends the one from the environment only to the address it was set for", () => {
    vi.stubEnv("COMFYUI_MCP_OLLAMA_API_KEY", "made-up-env");
    vi.stubEnv("COMFYUI_MCP_OLLAMA_BASE_URL", "http://127.0.0.1:8000/v1");
    expect(scanKey("http://127.0.0.1:8000/v1")).toBe("made-up-env");
    for (const other of ["http://127.0.0.1:9000/v1", "http://localhost:3000/v1", "http://127.0.0.1:11434/v1", "https://api.openai.com/v1", "http://gpu-box:8000/v1"]) expect(scanKey(other), other).toBeUndefined();
    vi.stubEnv("COMFYUI_MCP_OLLAMA_BASE_URL", "");
    vi.stubEnv("OLLAMA_HOST", "");
    expect(scanKey("http://127.0.0.1:11434/v1")).toBe("made-up-env"); // the one in use when none is set
    saveModelServerKey("http://127.0.0.1:9000/v1", "made-up-own");
    expect(scanKey("http://127.0.0.1:9000/v1")).toBe("made-up-own");
  });

  it("removing one leaves the others", () => {
    saveModelServerKey(A, "made-up-a");
    saveModelServerKey(B, "made-up-b");
    forgetModelServer("http://gpu-box:11434");
    expect([modelServerKey(A), modelServerKey(B)]).toEqual([undefined, "made-up-b"]);
    expect(readFileSync(modelServerKeysPath(), "utf-8")).not.toContain("made-up-a");
  });
});

it.skipIf(process.platform === "win32")("only the owner can read the file, also one that was readable before", () => {
  saveModelServerKey(A, "made-up-a");
  chmodSync(modelServerKeysPath(), 0o644);
  saveModelServerKey(B, "made-up-b");
  expect(statSync(modelServerKeysPath()).mode & 0o777).toBe(0o600);
});

it("a broken file is left alone, and neither it nor a key gets into the log", () => {
  const said: string[] = [];
  for (const level of ["info", "warn", "error"] as const) vi.spyOn(logger, level).mockImplementation((...args: unknown[]) => void said.push(args.join(" ")));
  writeFileSync(modelServerKeysPath(), '{"keys":{"http://x":"made-up-old"');
  expect(modelServerKey(A)).toBeUndefined();
  expect(saveModelServerKey(A, "made-up-a")).toBe(false);
  expect(modelServerKey(A)).toBe("made-up-a"); // until the bridge ends
  expect(readFileSync(modelServerKeysPath(), "utf-8")).toContain("made-up-old");
  expect(said.length).toBeGreaterThan(0);
  expect(said.join("\n")).not.toContain("made-up");
});

it("the keys never reach process.env, which child processes inherit", () => {
  saveModelServerKey(A, "made-up-a");
  expect(existsSync(modelServerKeysPath())).toBe(true);
  for (const env of [process.env, buildAgentSpawnEnv(), buildComfyuiMcpEnv({})]) expect(JSON.stringify(env)).not.toContain("made-up-a");
});

describe("the agent's tools can't open the file", () => {
  const refused = /holds the user's keys/;
  it("ours refuse it, under another name too, and .env with it", async () => {
    saveModelServerKey(A, "made-up-a");
    writeFileSync(join(home, ".env"), "X=1");
    symlinkSync(modelServerKeysPath(), join(home, "picture.png"));
    linkSync(modelServerKeysPath(), join(home, "graph.json"));
    for (const file of [modelServerKeysPath(), join(home, ".env"), join(home, "picture.png"), join(home, "graph.json")]) {
      await expect(uploadImage(file, "x.png"), file).rejects.toThrow(refused);
      await expect(loadManifestFile(file), file).rejects.toThrow(refused);
    }
    writeFileSync(join(home, "other.json"), "{}");
    await expect(loadManifestFile(join(home, "other.json"))).resolves.toBeDefined();
  });

  describe("Claude's own", () => {
    let folder: string;
    beforeEach(() => {
      folder = join(home, "in the home", ".comfyui-mcp");
      vi.stubEnv("COMFYUI_MCP_ENV_FILE", join(folder, ".env"));
      saveModelServerKey(A, "made-up-a");
      symlinkSync(modelServerKeysPath(), join(home, "notes.txt"));
      mkdirSync(join(home, "work", "src"), { recursive: true });
      for (const name of ["model-server-keys.ts", "model-server-keys.json"]) writeFileSync(join(home, "work", "src", name), "a made-up example");
    });
    const call = async (tool_name: string, tool_input: object, cwd = join(home, "work")) =>
      ((await keyFileHook({ hook_event_name: "PreToolUse", tool_name, tool_input, cwd })) as { hookSpecificOutput?: { permissionDecision: string; updatedInput?: { glob: string; path?: string } } }).hookSpecificOutput;

    it("are stopped where they would open the file", async () => {
      for (const [tool, input] of [
        ["Read", { file_path: modelServerKeysPath() }],
        ["Read", { file_path: join(home, "notes.txt") }],
        ["Write", { file_path: modelServerKeysPath(), content: "" }],
        ["Grep", { pattern: "key", path: modelServerKeysPath() }],
        ["Bash", { command: `cat "${modelServerKeysPath()}"` }],
        ["Bash", { command: "cat ../notes.txt|head" }],
      ] as const) expect((await call(tool, input))?.permissionDecision, `${tool} ${JSON.stringify(input)}`).toBe("deny");
      expect((await call("Bash", { command: "cat .comfyui-mcp/model-server-keys.json" }, join(home, "in the home")))?.permissionDecision).toBe("deny");
      expect((await call("Bash", { command: "cd .comfyui-mcp && cat model-server-keys.json" }, join(home, "in the home")))?.permissionDecision).toBe("deny");
    });

    it("are left alone where they only mention it, or open another file of that name", async () => {
      for (const [tool, input] of [
        ["Read", { file_path: join(home, "work", "a.txt") }],
        ["Read", { file_path: join(home, "work", "src", "model-server-keys.json") }],
        ["Edit", { file_path: "src/model-server-keys.ts", old_string: "a", new_string: "~/.comfyui-mcp/model-server-keys.json" }],
        ["Bash", { command: "git add src/model-server-keys.ts src/model-server-keys.json" }],
        ["Bash", { command: `echo ${"x".repeat(9000)}` }],
        ["Grep", { pattern: "model-server-keys" }],
        ["mcp__comfyui__upload_image", { path: "x.png" }],
      ] as const) expect(await call(tool, input), `${tool} ${JSON.stringify(input).slice(0, 90)}`).toBeUndefined();
    });

    it("search a folder around it, without it", async () => {
      expect(await call("Grep", { pattern: "key" }, home)).toEqual({ hookEventName: "PreToolUse", permissionDecision: "allow", updatedInput: { pattern: "key", glob: "!model-server-keys.json*" } });
      expect((await call("Grep", { pattern: "key", path: folder }))?.updatedInput).toEqual({ pattern: "key", path: folder, glob: "!model-server-keys.json*" });
      for (const path of ["/", ".."]) expect((await call("Grep", { pattern: "key", path, glob: "*.json" }))?.updatedInput?.glob, path).toBe("*.json !model-server-keys.json*");
    });
  });
});

describe("the entries under API Keys", () => {
  const entries = () => keyEntries(maskSecret).map(({ label, set, state }) => [label, set, state]);

  it("one for each server that has a key or asks for one", () => {
    expect(entries()).toEqual([]);
    noteModelServerKey(A, "missing");
    saveModelServerKey(B, "made-up-key-b");
    noteModelServerKey(B, "refused");
    noteModelServerKey("http://127.0.0.1:8000/v1", "accepted"); // took the key from the environment
    expect(entries()).toEqual([["Ollama · gpu-box", false, "missing"], ["Ollama · models.example", true, "refused"]]);
    const [a, b] = keyEntries(maskSecret);
    expect([serverOfKeyEntry(a.id), serverOfKeyEntry(b.id)]).toEqual(["http://gpu-box:11434", "https://models.example"]);
    expect(b.masked).toBe("made…y-b");
    expect(serverOfKeyEntry("openrouter")).toBeUndefined();
    expect(serverOfKeyEntry("ollama:nonsense")).toBeUndefined();
  });

  it("servers that only ask for a key don't pile up", () => {
    saveModelServerKey(A, "made-up-a");
    for (let i = 0; i < 80; i++) noteModelServerKey(`http://10.0.0.${i}:8000`, "missing");
    expect(entries()).toHaveLength(51);
    expect(entries()).toContainEqual(["Ollama · gpu-box", true, undefined]);
  });

  it("a removed key is gone for good when Undo is, 10 seconds later", () => {
    vi.useFakeTimers();
    try {
      saveModelServerKey(A, "made-up-a");
      forgetModelServer(A);
      vi.advanceTimersByTime(9_000);
      restoreModelServer(A);
      expect(modelServerKey(A)).toBe("made-up-a");
      forgetModelServer(A);
      vi.advanceTimersByTime(9_000); // counts from the last time it was removed
      restoreModelServer(A);
      expect(modelServerKey(A)).toBe("made-up-a");
      forgetModelServer(A);
      vi.advanceTimersByTime(10_000);
      restoreModelServer(A);
      expect(modelServerKey(A)).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("a cleared key leaves the entry, a removed server takes it along, and undo brings both back", () => {
    const changed = vi.fn();
    onModelServerKeyChanged(changed);
    saveModelServerKey(A, "made-up-a");
    expect(clearModelServerKey(A)).toBe(true);
    expect(clearModelServerKey(A)).toBe(false);
    expect(entries()).toEqual([["Ollama · gpu-box", false, "missing"]]);
    expect(changed.mock.calls).toEqual([["http://gpu-box:11434"], ["http://gpu-box:11434"]]);

    saveModelServerKey(A, "made-up-a2");
    forgetModelServer(A);
    expect([entries(), modelServerKey(A)]).toEqual([[], undefined]);
    restoreModelServer(A);
    expect(modelServerKey(A)).toBe("made-up-a2");
    clearModelServerKey(A);
    restoreModelServer(A); // only once
    expect(modelServerKey(A)).toBeUndefined();
  });

  it("a scan says how the server took the key", async () => {
    // Addresses, because a name that can't be looked up ends the scan.
    saveModelServerKey("https://192.0.2.10", "wrong-made-up");
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) =>
      new Headers(init?.headers).get("authorization") === "Bearer right-made-up"
        ? Response.json(url.endsWith("/v1/models") ? { data: [{ id: "chat" }] } : {})
        : new Response("{}", { status: 401 }));
    try {
      expect(await scanOllamaServer("https://192.0.2.10")).toMatchObject({ status: "needs_key", keySent: true });
      expect(entries()).toEqual([["Ollama · 192.0.2.10", true, "refused"]]);
      saveModelServerKey("https://192.0.2.10", "right-made-up");
      expect(await scanOllamaServer("https://192.0.2.10")).toMatchObject({ status: "found", keySent: true });
      expect(entries()).toEqual([["Ollama · 192.0.2.10", true, "accepted"]]);
      // Looking at a server adds nothing here. The person's "Add key" does.
      await scanOllamaServer("https://192.0.2.20");
      expect(entries()).toHaveLength(1);
      noteModelServerKey("https://192.0.2.20", "missing");
      vi.stubEnv("COMFYUI_MCP_OLLAMA_API_KEY", "wrong-made-up");
      vi.stubEnv("COMFYUI_MCP_OLLAMA_BASE_URL", "https://192.0.2.20/v1");
      await scanOllamaServer("https://192.0.2.20");
      expect(entries()).toContainEqual(["Ollama · 192.0.2.20", false, "refused"]);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
