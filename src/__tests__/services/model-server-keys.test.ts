import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { forgetModelServerKey, modelServerId, modelServerKey, modelServerKeysPath, resetModelServerKeysForTests, saveModelServerKey, scanWithKey } from "../../services/model-server-keys.js";
import { endpointKey } from "../../services/provider-keys.js";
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
    forgetModelServerKey("http://gpu-box:11434");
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

it("an entered key is saved only when the server accepts it, for that server", async () => {
  const server = (key: string | null, models: unknown[] = [{ id: "chat" }]) =>
    (async (url: string, init?: RequestInit) => {
      if (!url.endsWith("/v1/models")) return new Response("{}", { status: 404 });
      const sent = new Headers(init?.headers).get("authorization");
      return key === null || sent === `Bearer ${key}` ? Response.json({ data: models }) : new Response("{}", { status: 401 });
    }) as unknown as typeof fetch;
  const scan = (key: string, fetchImpl: typeof fetch) => scanWithKey("https://models.example", key, { fetchImpl });
  expect(await scan("wrong", server("made-up"))).toMatchObject({ status: "needs_key", keySent: true });
  expect(existsSync(modelServerKeysPath())).toBe(false);
  expect((await scan("", server("made-up"))).keySaved).toBeUndefined();
  expect(await scan("made-up", server("made-up"))).toMatchObject({ status: "found", keySaved: true, address: B });
  expect([modelServerKey(B), modelServerKey(A)]).toEqual(["made-up", undefined]);
  // A later wrong one doesn't replace it.
  await scan("wrong", server("made-up"));
  expect(modelServerKey(B)).toBe("made-up");
});
