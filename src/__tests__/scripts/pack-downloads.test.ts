// Exercise real curl against a loopback server. These tests never fetch a
// model, run a node installer or touch the user's ComfyUI installation.
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

const scripts = join(import.meta.dirname, "../../../scripts");
const payload = Buffer.alloc(256 * 1024, 42);

function run(cwd: string, cmd: string, args: string[]) {
  return new Promise<{ code: number | string; log: string }>((resolve) => {
    const env = { ...process.env, CURL_HOME: cwd, NO_PROXY: "127.0.0.1", no_proxy: "127.0.0.1" };
    const proc = execFile(cmd, args, { cwd, env, timeout: 10_000 }, (error, stdout, stderr) => {
      resolve({ code: error ? (error.code ?? -1) : 0, log: stdout + stderr });
    });
    proc.stdin?.end("\n"); // generated batch files pause before returning
  });
}

it("rejects failed and undersized downloads, preserves existing files, and retries a missing file", async () => {
  let mode = "denied";
  let gets = 0;
  const server = createServer((req, res) => {
    if (req.method === "GET") gets++;
    if (mode === "denied" || mode === "forbidden" || (mode === "head-denied" && req.method === "HEAD")) {
      res.writeHead(mode === "forbidden" ? 403 : 401).end(payload); // login page large enough to pass a size-only check
    } else if (mode === "short") {
      res.end("error");
    } else if (mode === "interrupted") {
      res.writeHead(200, { "Content-Length": payload.length + 1, Connection: "close" }).end(payload);
    } else if (req.headers.range) {
      res.writeHead(206, { "Content-Range": `bytes 0-0/${payload.length}` }).end(payload.subarray(0, 1));
    } else {
      res.writeHead(200, { "Content-Length": payload.length }).end(payload);
    }
  });
  const dir = mkdtempSync(join(tmpdir(), "pack download "));
  try {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("test server unavailable");
    const url = `http://127.0.0.1:${address.port}/model.bin`;
    const file = "detection/example model.onnx";
    const models = [{ url, local_path: file }];
    writeFileSync(join(dir, "manifest.yaml"), JSON.stringify({ models }));
    mkdirSync(join(dir, "custom_nodes"));
    const target = join(dir, "models", file);
    const check = () => run(dir, process.execPath, [join(scripts, "check-model-urls.mjs"), dir]);
    const install = () => process.platform === "win32"
      ? run(dir, "cmd.exe", ["/d", "/c", "install-windows.bat"])
      : run(dir, "bash", ["install-runpod.sh"]);
    const built = await run(dir, process.execPath, [join(scripts, "gen-pack-installers.mjs"), dir]);
    expect(built.code, built.log).toBe(0);

    const denied = await check();
    expect(denied.code, denied.log).toBe(1);
    expect(denied.log).toContain("HTTP 401");
    for (mode of ["denied", "forbidden", "short", "interrupted"]) {
      const result = await install();
      expect(result.code, mode + result.log).not.toBe(0);
      expect(result.log).not.toContain("DONE.");
      expect(existsSync(target)).toBe(false);
      expect(readdirSync(join(dir, "models/detection"))).toEqual([]);
    }

    mode = "head-denied"; // A denied HEAD can still have a working ranged GET.
    const publicGet = await check();
    expect(publicGet.code, publicGet.log).toBe(0);
    const installed = await install();
    expect(installed.code, installed.log).toBe(0);
    expect(readFileSync(target).equals(payload)).toBe(true);
    const previousGets = gets;
    expect((await install()).code).toBe(0);
    expect(gets).toBe(previousGets);

    writeFileSync(target, "old login page");
    const existing = await install();
    expect(existing.code, existing.log).not.toBe(0);
    expect(existing.log).not.toContain("DONE.");
    expect(gets).toBe(previousGets);
    expect(readFileSync(target, "utf8")).toBe("old login page");
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
