import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
// @ts-expect-error -- plain .mjs script without types
import { imageGate } from "../../../scripts/lib/runpod-image-gate.mjs";

const A = "aaaa-secret-of-a", B = "bbbb-secret-of-b";

/** Two containers behind a fake `docker`. Each option breaks one promise. */
function world(o: { minutes?: number; open?: number; dead?: number; same?: boolean; leak?: "output" | "file"; noFile?: boolean; anyPassword?: boolean; crash?: boolean } = {}) {
  const lines: string[] = [];
  const calls: { args: string[]; input: string }[] = [];
  const up = new Set<string>();
  let time = 0;
  const reply = (out: string, code = 0) => ({ code, out, err: "" });
  const run = (args: string[], input = "") => {
    calls.push({ args, input });
    if (args[0] === "run") { up.add(args[args.indexOf("--name") + 1]); return reply("id"); }
    if (args[0] === "rm") { up.delete(args.at(-1)!); return reply(""); }
    if (args[0] === "ps") return reply([...up].join("\n"));
    if (o.crash) throw new Error("docker went away");
    const name = args.find((x) => x.startsWith("cmcp-gate-"))!;
    const pw = name.endsWith("-a") || o.same ? A : B;
    if (args[0] === "logs") return reply(`ComfyUI started (pid=5)${o.leak === "output" ? pw : ""}`);
    if (args.includes("cat")) return o.noFile ? reply("", 1) : reply(`JUPYTER_PW=${pw}\nCODE_SERVER_PW=${pw}\nFILEBROWSER_PW=${pw}\n`);
    if (args.includes("bash")) return reply(o.leak === "file" ? "0\n" : "1\n");
    if (args.at(-1)!.endsWith("/idle-stop")) return reply(JSON.stringify({ idle_stop_minutes: o.minutes ?? 10 }));
    const port = Number(/127\.0\.0\.1:(\d+)/.exec(input)![1]);
    if (o.dead === port) return reply("502 ");
    const right = input.includes(pw) || (o.anyPassword && /secret/.test(input));
    if (port === 8081) return reply(right || o.open === port ? "302 http://127.0.0.1:8081/?folder=/workspace" : input.includes("password=") ? "200 " : "302 http://127.0.0.1:8081/login");
    return reply(right || o.open === port ? "200 " : "403 ");
  };
  const gate = (tag = "1.16") => imageGate({
    tag, image: "img", run, log: (l: string) => lines.push(l), now: () => time, pause: async (ms: number) => { time += ms; },
  });
  return { gate, lines, calls, up, failed: () => lines.filter((l) => l.includes("FAIL")).join("\n") };
}

describe("image gate", () => {
  it("passes a good image, shows no password and leaves no container", async () => {
    const w = world();
    await w.gate();
    expect(w.failed()).toBe("");
    expect(w.lines.at(-1)).toContain("may be pushed as 1.16");
    const shown = w.lines.join("\n") + JSON.stringify(w.calls.map((c) => c.args));
    expect(shown).not.toMatch(/secret-of/);
    expect(w.up.size).toBe(0);
    const starts = w.calls.filter((c) => c.args[0] === "run").map((c) => c.args.join(" "));
    expect(starts).toHaveLength(2);
    for (const s of starts) expect(s).not.toMatch(/API_KEY|PASSWORD|IDLE_STOP| -p /);
  });

  it.each([
    ["another idle default", { minutes: 60 }, /defaults to 10 minutes \(it says 60\)/],
    ["an open Jupyter", { open: 8888 }, /Jupyter refuses a visitor/],
    ["an open VS Code", { open: 8081 }, /VS Code refuses a visitor/],
    ["an open File Browser", { open: 8083 }, /File Browser refuses a visitor/],
    ["a service that does not answer", { dead: 8083 }, /File Browser refuses a visitor.*HTTP 502/],
    ["the same password in every pod", { same: true }, /different passwords/],
    ["a service that takes any password", { anyPassword: true }, /refuses container A's password/],
    ["a password in the pod's output", { leak: "output" as const }, /no password in its output/],
    ["a password in a log file", { leak: "file" as const }, /no password in its output/],
    ["no passwords at all", { noFile: true }, /none to compare/],
  ])("refuses %s, and still removes its containers", async (_n, broken, message) => {
    const w = world(broken);
    await expect(w.gate()).rejects.toThrow(/must not be pushed as 1\.16/);
    expect(w.failed()).toMatch(message);
    expect(w.up.size).toBe(0);
  });

  it("removes its containers when docker fails half way", async () => {
    const w = world({ crash: true });
    await expect(w.gate()).rejects.toThrow(/went away/);
    expect(w.up.size).toBe(0);
  });

  it("does not apply to 1.15", async () => {
    const w = world();
    await w.gate("1.15");
    expect(w.calls).toEqual([]);
  });

  it("runs in the push script before anything is tagged or pushed", () => {
    const sh = readFileSync(new URL("../../../docker/runpod/deploy-dockerhub.sh", import.meta.url), "utf8");
    expect(sh).toContain("set -euo pipefail");
    const at = (s: string) => { expect(sh).toContain(s); return sh.indexOf(s); };
    expect(at('image-gate "${VERSION}" --image "${SRC}"\n')).toBeLessThan(at("\ndocker tag "));
    expect(at("\ndocker tag ")).toBeLessThan(at("\ndocker push "));
  });
});
