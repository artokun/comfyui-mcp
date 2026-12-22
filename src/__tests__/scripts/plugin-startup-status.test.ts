import { afterEach, expect, it } from "vitest";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStartupStatus } from "../../../plugin/scripts/startup-status.mjs";

const roots: string[] = [];

function profile() {
  const root = mkdtempSync(join(tmpdir(), "comfy-launch-profile-"));
  roots.push(root);
  const file = join(root, "comfyui-startup.json");
  const read = () => JSON.parse(readFileSync(file, "utf8"));
  return { root, file, read };
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

it("#2292 startup stays optional when plugin storage is unavailable", () => {
  expect(createStartupStatus("")).toBeNull();
  expect(createStartupStatus("relative/profile")).toBeNull();
  const { root } = profile();
  const notDirectory = join(root, "blocked");
  writeFileSync(notDirectory, "keep");
  expect(createStartupStatus(notDirectory)).toBeNull();
  expect(readFileSync(notDirectory, "utf8")).toBe("keep");
});

it("#2292 an earlier session cannot overwrite a newer launch when it exits", () => {
  const { root, read, file } = profile();
  const older = createStartupStatus(root)!;
  older.starting(true);
  const first = read();
  const newer = createStartupStatus(root)!;
  newer.starting(false);
  newer.spawnFailed("ENOENT");
  const current = read();
  expect(current.attempt).not.toEqual(first.attempt);
  expect(current).toMatchObject({ source: "npx", stage: "spawn_failed", error: "ENOENT" });
  older.exited(0, null);
  expect(read()).toEqual(current);
  expect(readdirSync(root)).toEqual(["comfyui-startup.json"]);
  if (process.platform !== "win32") expect(statSync(file).mode & 0o077).toBe(0);
});

it("#2292 preserves a rejected initialization even when shutdown follows", () => {
  const { root, read } = profile();
  const status = createStartupStatus(root)!;
  status.starting(false);
  status.installing();
  status.handshake(false);
  status.exited(null, "SIGTERM");
  expect(read()).toMatchObject({ source: "npx", stage: "initialize_failed" });
});

it("#2292 keeps known startup errors split across writes and excludes arbitrary diagnostic text", () => {
  const { root, file, read } = profile();
  const status = createStartupStatus(root)!;
  status.starting(false);
  status.observeStderr(Buffer.from("npm: arbitrary-token /private ERR_MOD"));
  status.observeStderr(Buffer.from("ULE_NOT_FOUND password=example"));
  status.exited(1, null);
  expect(read()).toMatchObject({ stage: "failed", error: "ERR_MODULE_NOT_FOUND", exitCode: 1 });
  expect(readFileSync(file, "utf8")).not.toMatch(/arbitrary-token|private|password|example/);
  const next = createStartupStatus(root)!;
  next.spawnFailed("unfiltered-error-message");
  expect(read().error).toBeUndefined();
});

it("#2292 a completed handshake and a clean shutdown do not carry a startup warning", () => {
  const { root, read } = profile();
  const status = createStartupStatus(root)!;
  status.starting(false);
  status.observeStderr(Buffer.from("ENOENT"));
  status.handshake(true);
  expect(read().stage).toBe("initialized");
  status.exited(0, null);
  expect(read()).toMatchObject({ stage: "stopped", exitCode: 0 });
  expect(read().error).toBeUndefined();
});
