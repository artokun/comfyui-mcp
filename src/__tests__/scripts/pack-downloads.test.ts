// The live URL checker can probe transfer metadata. Standalone scripts only
// review local files and hand off installation to the policy-aware MCP tools.
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";

const scripts = join(import.meta.dirname, "../../../scripts");
const payload = Buffer.alloc(256 * 1024, 42);
const page = "https://huggingface.co/example/repo/blob/main/models/model.onnx";
const file = "detection/example model.onnx";
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "pack download "));
  mkdirSync(join(dir, "custom_nodes"));
  writeFileSync(join(dir, "pack.yaml"), "name: fixture\n");
  writeManifest(page);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function writeManifest(url: string) {
  writeFileSync(join(dir, "manifest.yaml"), JSON.stringify({ models: [{ url, local_path: file }] }));
}

function run(cmd: string, args: string[], policy = "") {
  return new Promise<{ code: number | string; log: string }>((resolve) => {
    const env = { ...process.env, COMFYUI_MCP_MODEL_POLICY_FILE: policy, NO_PROXY: "127.0.0.1", no_proxy: "127.0.0.1" };
    const proc = execFile(cmd, args, { cwd: dir, env, timeout: 10_000 }, (error, stdout, stderr) => {
      resolve({ code: error ? (error.code ?? -1) : 0, log: stdout + stderr });
    });
    // Only the generated batch file pauses for a keystroke. A fast shell
    // installer can exit before the parent writes, causing EPIPE on Linux.
    if (cmd === "cmd.exe") proc.stdin?.end("\n");
    else proc.stdin?.end();
  });
}

const generate = () => run(process.execPath, [join(scripts, "gen-pack-installers.mjs"), dir]);
const install = () => process.platform === "win32"
  ? run("cmd.exe", ["/d", "/c", "install-windows.bat"])
  : run("bash", ["install-runpod.sh"]);

it("lists missing model pages and destinations, preserves existing files and skips valid weights", async () => {
  const target = join(dir, "models", file);
  const built = await generate();
  expect(built.code, built.log).toBe(0);
  for (const script of ["install-windows.bat", "install-runpod.sh"]) {
    const source = readFileSync(join(dir, script), "utf8");
    expect(source).not.toMatch(/curl|wget|Invoke-WebRequest|\/resolve\//i);
    expect(source).toContain(page);
  }

  const missing = await install();
  expect(missing.code, missing.log).toBe(1);
  expect(missing.log).not.toContain("DONE.");
  expect(missing.log).toContain(page);
  expect(missing.log.replaceAll("\\", "/")).toContain("models/" + file);
  expect(missing.log).toContain('apply_manifest with {"pack":"fixture"}');
  expect(existsSync(target)).toBe(false);

  mkdirSync(join(dir, "models/detection"), { recursive: true });
  writeFileSync(target, "old login page");
  const existing = await install();
  expect(existing.code, existing.log).toBe(1);
  expect(existing.log).not.toContain("DONE.");
  expect(readFileSync(target, "utf8")).toBe("old login page");

  writeFileSync(target, payload);
  const installed = await install();
  expect(installed.code, installed.log).toBe(0);
  expect(installed.log).toContain("DONE.");
  expect(installed.log).not.toContain(page);
  expect(readFileSync(target).equals(payload)).toBe(true);
});

it("rejects direct binary links in installer sources", async () => {
  writeManifest(page.replace("/blob/", "/resolve/"));
  const result = await generate();
  expect(result.code, result.log).toBe(1);
  expect(result.log).toContain("file page");
  expect(existsSync(join(dir, "install-runpod.sh"))).toBe(false);
  expect(existsSync(join(dir, "install-windows.bat"))).toBe(false);
});

it("checks the binary behind a page only if policy permits it", async () => {
  const stub = join(dir, "fetch-stub.mjs");
  const policy = join(dir, "policy.json");
  writeFileSync(stub, `
    globalThis.fetch = async (url, opts) => {
      console.log("probe", opts.method, url);
      return new Response(null, { headers: { "Content-Length": "${payload.length}" } });
    };
  `);
  const check = ["--import", "./fetch-stub.mjs", join(scripts, "check-model-urls.mjs"), dir];
  const result = await run(process.execPath, check);
  expect(result.code, result.log).toBe(0);
  expect(result.log).toContain("probe HEAD " + page.replace("/blob/", "/resolve/"));
  writeFileSync(policy, JSON.stringify({ version: 1, deny: ["hf:example/repo"] }));
  const blocked = await run(process.execPath, check, policy);
  expect(blocked.code).toBe(1);
  expect(blocked.log).toContain("MODEL_DOWNLOAD_BLOCKED");
  expect(blocked.log).not.toContain("probe HEAD");
});

it("rejects denied or undersized files during validation and accepts a ranged GET if HEAD fails", async () => {
  let mode = "denied";
  const server = createServer((req, res) => {
    if (mode === "denied" || mode === "forbidden" || (mode === "head-denied" && req.method === "HEAD")) {
      res.writeHead(mode === "forbidden" ? 403 : 401).end(payload);
    } else if (mode === "short") {
      res.writeHead(200, { "Content-Length": 5 }).end("error");
    } else if (req.headers.range) {
      res.writeHead(206, { "Content-Range": `bytes 0-0/${payload.length}` }).end(payload.subarray(0, 1));
    } else {
      res.writeHead(200, { "Content-Length": payload.length }).end(payload);
    }
  });
  try {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("test server unavailable");
    writeManifest(`http://127.0.0.1:${address.port}/model.bin`);
    const check = () => run(process.execPath, [join(scripts, "check-model-urls.mjs"), dir]);
    for (const [state, expected] of [["denied", "HTTP 401"], ["forbidden", "HTTP 403"], ["short", "TOO SMALL"]]) {
      mode = state;
      const result = await check();
      expect(result.code, result.log).toBe(1);
      expect(result.log).toContain(expected);
    }
    mode = "head-denied";
    const publicGet = await check();
    expect(publicGet.code, publicGet.log).toBe(0);
  } finally {
    server.close();
  }
});
