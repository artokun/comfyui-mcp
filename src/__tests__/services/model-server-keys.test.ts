import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearModelServerKey, forgetModelServer, keyEntries, modelServerId, modelServerKey, modelServerKeysPath, noteModelServerKey, onModelServerKeyChanged, resetModelServerKeysForTests, restoreModelServer, saveModelServerKey, serverOfKeyEntry } from "../../services/model-server-keys.js";
import { maskSecret } from "../../services/panel-secrets.js";
import { endpointKey, scanOllamaServer } from "../../services/provider-keys.js";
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
  expect(Object.values(process.env)).not.toContain("made-up-a");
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
    saveModelServerKey(B, "wrong-made-up");
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) =>
      new Headers(init?.headers).get("authorization") === "Bearer right-made-up"
        ? Response.json(url.endsWith("/v1/models") ? { data: [{ id: "chat" }] } : {})
        : new Response("{}", { status: 401 }));
    try {
      expect(await scanOllamaServer("https://models.example")).toMatchObject({ status: "needs_key", keySent: true });
      expect(entries()).toEqual([["Ollama · models.example", true, "refused"]]);
      saveModelServerKey(B, "right-made-up");
      expect(await scanOllamaServer("https://models.example")).toMatchObject({ status: "found", keySent: true });
      expect(entries()).toEqual([["Ollama · models.example", true, "accepted"]]);
      await scanOllamaServer("https://other.example");
      expect(entries()).toContainEqual(["Ollama · other.example", false, "missing"]);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
