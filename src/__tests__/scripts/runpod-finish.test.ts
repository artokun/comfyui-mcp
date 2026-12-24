// The one-command release driver: order, gates, resuming, and what it prints.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
// @ts-expect-error -- plain .mjs release tooling, no type declarations
import { check, finish } from "../../../scripts/runpod-finish.mjs";
// @ts-expect-error -- plain .mjs release tooling, no type declarations
import { dockerPushAccess } from "../../../scripts/lib/runpod-release.mjs";

const NEW = `sha256:${"b".repeat(64)}`;
const OLD = `sha256:${"a".repeat(64)}`;
const REPO = "artokun/comfyui-mcp-runpod";
const o = { tag: "1.15", name: "ComfyUI - DEC 2026", minimum: "13.0", cuda: ["13.0", "13.2"], yes: true, digest: NEW };

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "cmcp-finish-"));
  process.env.RUNPOD_RELEASE_DIR = join(dir, "state");
  mkdirSync(join(dir, "state"));
});
afterEach(() => {
  delete process.env.RUNPOD_RELEASE_DIR;
  rmSync(dir, { recursive: true, force: true });
});

function world(tag = "1.15") {
  const hub: Record<string, string | null> = { latest: OLD, [tag]: null };
  const w = {
    hub, calls: [] as string[], lines: [] as string[], answer: true as boolean | boolean[], login: true, owns: true, floor: "13.0", disk: 50, podCode: 0, failKind: "", images: [] as string[], receipts: [] as string[], fail: "", built: NEW, unpacked: 29_614_755_840,
    template: { image: `${REPO}:1.14`, name: "old", allowedCudaVersions: ["12.8"], disk: 20, volume: 300, ports: ["3000/http", "8083/http", "8081/http"], sharedPassword: true, idle: null as string | null }, rollbacks: [] as { file: string; image: string }[],
  };
  const run = async (args: string[]) => {
      w.calls.push(args[0]);
      if (w.fail === args[0]) return { code: 1, text: "" };
      if (args[0] === "push") { hub[tag] = w.built; w.images.push(args[3]); }
      if (args[0] === "latest") { hub.latest = NEW; return { code: 0, text: "to undo: docker buildx x\r\n" }; }
      if (args[0] === "template") {
        expect(args).toEqual(["template", "--yes", tag, "--template-id", "bnqtkvcer3", "--name", o.name, "--cuda-versions", "13.0,13.2"]);
        if (w.template.image !== o.tag) w.rollbacks.push({ file: `C:\\state\\t${w.rollbacks.length}.json`, image: w.template.image });
        w.template = { image: `${REPO}:${tag}`, name: o.name, allowedCudaVersions: o.cuda, disk: 50, volume: 100, ports: tag === "1.15" ? ["3000/http"] : ["3000/http", "8083/http", "8081/http"], sharedPassword: false, idle: "10" };
      }
      return { code: 0, text: "" };
    };
  const deps = {
    log: (l: string) => { w.lines.push(l); },
    confirm: async () => { w.calls.push("asked"); return Array.isArray(w.answer) ? w.answer.shift()! : w.answer; },
    digestOf: async (tag: string) => hub[tag],
    pcDesktop: async (args: string[]) => {
      if (args[0] !== "push-access") { expect(["push", "latest"]).toContain(args[0]); return run(args); }
      return { code: 0, text: `PUSH ${JSON.stringify(w.login ? { ok: true, detail: "can push" } : { ok: false, detail: "nobody is signed in to Docker Hub" })}\r\n` };
    },
    pc: async (args: string[]) => { expect(args[0]).toBe("template"); return run(args); },
    pcQuiet: (script: string) => {
      if (script.includes("probe")) {
        w.images.push(/--image '([^']+)/.exec(script)![1]);
        return `noise\r\nPROBE ${JSON.stringify({
          account: { owns: w.owns, template: w.template, throwaways: [] }, image: { id: NEW, unpacked: w.unpacked }, rollbacks: w.rollbacks,
        })}\r\n`;
      }
      return "";
    },
    copyToPc: (_from: string, to: string) => { if (to.startsWith("state")) { w.calls.push("receipt"); w.receipts.push(to); } else if (!w.calls.includes("copy")) w.calls.push("copy"); },
    podTest: async (args: string[]) => {
      if (args.includes("--plan")) return { code: 0, text: "" };
      const kind = args[args.indexOf("--test") + 1];
      w.calls.push(kind === "full" ? "pod-test" : kind);
      if (kind === w.failKind) return { code: 1, text: "" };
      if (w.podCode === 0) {
        const disk = args.includes("--disk-gb") ? Number(args[args.indexOf("--disk-gb") + 1]) : 50;
        writeFileSync(join(dir, "state", `pod-test-${tag}${kind === "full" ? "" : `-${kind}`}.json`), JSON.stringify({
          passed: true, kind, tag, digest: NEW, cudaVersions: args[2].split(","), disk, cost: 0.123, gpu: "RTX", torch: "2.14.1+cu130",
        }));
      }
      return { code: w.podCode, text: "" };
    },
    publishedFloor: async () => ({ version: "1.2.2", floor: w.floor, disk: w.disk }),
  };
  return Object.assign(w, { deps, text: () => w.lines.join("\n") });
}

describe("finish", () => {
  it("runs every stage in order, then prints the cost and both rollbacks", async () => {
    const w = world();
    expect(await finish(o, w.deps)).toBe(true);
    expect(w.calls).toEqual(["copy", "push", "pod-test", "receipt", "latest", "template"]);
    expect(w.text()).toContain("cost about $0.12");
    expect(w.text()).toContain("rel.cmd rollback C:\\state\\t0.json");
    expect(w.text()).toContain(":latest rollback");
  });

  it.each([
    ["nobody is signed in", (w: any) => { w.login = false; }, "push", [], /sign in to Docker Desktop/],
    ["the key is not the owner's", (w: any) => { w.owns = false; }, "setup", [], /does not own/],
    ["the image outgrew the disk", (w: any) => { w.unpacked = 45e9; }, "setup", [], /50 GB container disk is too small.*at least 55 GB/],
    ["the push fails", (w: any) => { w.fail = "push"; }, "push", ["push"], /message above/],
    ["the hub serves another image", (w: any) => { w.built = OLD; }, "push", ["push"], /but the build PC has/],
    ["npm still has the old floor", (w: any) => { w.floor = "12.8"; }, "floor", ["push"], /Publish the fix first/],
    ["the pod test fails", (w: any) => { w.podCode = 1; }, "pod-test", ["push", "pod-test"], /message above/],
    ["the pod may still exist", (w: any) => { w.podCode = 3; }, "pod-test", ["push", "pod-test"], /POD MAY STILL EXIST.*cleanup/],
    [":latest fails", (w: any) => { w.fail = "latest"; }, "latest", ["push", "pod-test", "receipt", "latest"], /message above/],
  ])("stops when %s", async (_n, breakIt, stage, calls, message) => {
    const w = world();
    breakIt(w);
    expect(await finish(o, w.deps)).toBe(false);
    expect(w.calls.filter((c) => c !== "copy")).toEqual(calls);
    expect(w.text()).toContain(`STOPPED at ${stage}`);
    expect(w.text()).toMatch(message);
  });

  it("asks before :latest and again before the template, and a no changes nothing further", async () => {
    const w = world();
    w.answer = false;
    expect(await finish({ ...o, yes: false }, w.deps)).toBe(false);
    expect(w.calls.slice(-2)).toEqual(["receipt", "asked"]);
    expect(w.hub.latest).toBe(OLD);
    expect(w.text()).toContain("moving :latest was not confirmed");
    w.answer = [true, false];
    expect(await finish({ ...o, yes: false }, w.deps)).toBe(false);
    expect(w.calls.slice(-3)).toEqual(["asked", "latest", "asked"]);
    expect(w.text()).toMatch(/not confirmed.*\n/);
    expect(w.text()).toContain("not needed, the live template was not written");
    w.answer = true;
    expect(await finish({ ...o, yes: false }, w.deps)).toBe(true);
    expect(w.calls.slice(-2)).toEqual(["asked", "template"]);
  });

  it("resumes without a second push or a second paid pod", async () => {
    const w = world();
    w.fail = "latest";
    await finish(o, w.deps);
    w.fail = "";
    w.calls.length = 0;
    expect(await finish(o, w.deps)).toBe(true);
    expect(w.calls).toEqual(["copy", "receipt", "latest", "template"]);
  });

  it("tests again when the CUDA list changed", async () => {
    const w = world();
    w.fail = "latest";
    await finish({ ...o, cuda: ["13.0"] }, w.deps);
    w.fail = "";
    await finish(o, w.deps);
    expect(w.calls.filter((c) => c === "pod-test")).toHaveLength(2);
  });

  it("tests again when the saved test used another disk size", async () => {
    const w = world();
    writeFileSync(join(dir, "state", "pod-test-1.15.json"), JSON.stringify({ passed: true, tag: "1.15", digest: NEW, cudaVersions: o.cuda, disk: 20, cost: 0.1 }));
    expect(await finish(o, w.deps)).toBe(true);
    expect(w.calls).toContain("pod-test");
  });

  it("does not start a pod while an earlier one may be left", async () => {
    const w = world();
    writeFileSync(join(dir, "state", "pod-run-x.json"), JSON.stringify({ state: "created" }));
    expect(await finish(o, w.deps)).toBe(false);
    expect(w.calls).not.toContain("pod-test");
    expect(w.text()).toContain("cleanup");
  });

  it("gives the rollback to the state before the switch, not to a later save", async () => {
    const w = world();
    w.fail = "template";
    w.rollbacks = [{ file: "C:\\state\\before.json", image: `${REPO}:1.14` }, { file: "C:\\state\\retry.json", image: `${REPO}:1.15` }];
    expect(await finish(o, w.deps)).toBe(false);
    expect(w.text()).toContain("rollback C:\\state\\before.json");
  });
});

describe("1.16, with its own idle stop", () => {
  const o16 = { ...o, tag: "1.16" };

  it("also needs the idle test, and copies both receipts", async () => {
    const w = world("1.16");
    expect(await finish(o16, w.deps)).toBe(true);
    expect(w.calls).toEqual(["copy", "push", "pod-test", "receipt", "idle", "receipt", "latest", "template"]);
    expect(w.receipts).toEqual(["state\\pod-test-1.16.json", "state\\pod-test-1.16-idle.json"]);
  });

  it("does not switch the template when the idle test fails", async () => {
    const w = world("1.16");
    w.failKind = "idle";
    expect(await finish(o16, w.deps)).toBe(false);
    expect(w.calls.at(-1)).toBe("idle");
    expect(w.text()).toContain("STOPPED at pod-test idle");
  });

  it("pushes only the digest that was called final", async () => {
    for (const [digest, message] of [[undefined, "Pass --digest"], [OLD, "not the final"]]) {
      const w = world("1.16");
      expect(await finish({ ...o16, digest }, w.deps)).toBe(false);
      expect(w.calls).not.toContain("push");
      expect(w.text()).toContain(message);
    }
    const pushed = world(); // no digest needed when there is nothing to push
    pushed.hub["1.15"] = NEW;
    expect(await finish({ ...o, digest: undefined }, pushed.deps)).toBe(true);
  });

  it("never publishes the previous build under the new tag", async () => {
    const w = world("1.16");
    w.hub["1.15"] = NEW;
    expect(await finish(o16, w.deps)).toBe(false);
    expect(w.calls).not.toContain("push");
    expect(w.text()).toContain("already published as 1.15");
  });
});

describe("a tag that is already on Docker Hub", () => {
  it("is not pushed; its digest is compared with the build PC's copy of that tag", async () => {
    const w = world();
    w.hub["1.15"] = NEW;
    expect(await finish(o, w.deps)).toBe(true);
    expect(w.calls).not.toContain("push");
    expect(new Set(w.images)).toEqual(new Set([`${REPO}:1.15`]));
    const other = world();
    other.hub["1.15"] = OLD;
    expect(await finish(o, other.deps)).toBe(false);
    expect(other.text()).toContain("but the build PC has");
  });
});

describe("released clients that ask for too little disk", () => {
  it("stops before any paid pod unless the small-disk test is asked for", async () => {
    const w = world();
    w.disk = 30;
    expect(await finish(o, w.deps)).toBe(false);
    expect(w.calls).not.toContain("pod-test");
    expect(w.text()).toContain("--small-disk-test");
  });

  it("tries that disk on a pod, and then switches", async () => {
    const w = world();
    w.disk = 30;
    expect(await finish({ ...o, smallDiskTest: true }, w.deps)).toBe(true);
    expect(w.calls).toEqual(["copy", "push", "pod-test", "receipt", "small-disk", "receipt", "latest", "template"]);
  });

  it("leaves :latest and the template alone when that pod fails, and needs no test once npm asks for 50", async () => {
    const w = world();
    w.disk = 30;
    w.failKind = "small-disk";
    expect(await finish({ ...o, smallDiskTest: true }, w.deps)).toBe(false);
    expect(w.calls.slice(-1)).toEqual(["small-disk"]);
    expect(w.text()).toContain("the switch waits for a comfyui-mcp that asks for 50 GB");
    w.disk = 50;
    w.calls.length = 0;
    expect(await finish(o, w.deps)).toBe(true);
    expect(w.calls).toEqual(["copy", "receipt", "latest", "template"]);
  });
});

describe("without a terminal", () => {
  it("refuses to start unless --yes is given, before any stage", () => {
    const r = spawnSync(process.execPath, ["scripts/runpod-finish.mjs", "1.15", "--name", "x", "--cuda-versions", "13.0"], { encoding: "utf8", input: "yes\n" });
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/pass --yes/);
    expect(r.stdout).toBe("");
  });
});

describe("--check", () => {
  it("changes nothing, and names what is missing", async () => {
    const w = world();
    w.login = false;
    w.floor = "12.8";
    // One file in place is enough to count as an existing release folder.
    const quiet = w.deps.pcQuiet;
    const { createHash } = await import("node:crypto");
    const { readFileSync } = await import("node:fs");
    const hash = createHash("sha256").update(readFileSync(new URL("../../../scripts/runpod-4090/rel.cmd", import.meta.url))).digest("hex");
    w.deps.pcQuiet = (s: string) => (s.includes("Get-FileHash") ? `${hash} rel.cmd\r\n` : quiet(s));
    expect(await check(o, w.deps)).toBe(false);
    expect(w.calls).toEqual([]);
    expect(w.text()).toMatch(/MISSING Docker Hub login: nobody is signed in/);
    expect(w.text()).toMatch(/MISSING comfyui-mcp on npm/);
    w.lines.length = 0;
    w.login = true;
    w.floor = "13.0";
    expect(await check(o, w.deps)).toBe(true);
    expect(w.text()).toContain("READY");
    // Too small, but this release fixes it together with the image.
    expect(w.text()).toMatch(/ready +container disk: for 1\.15, a 20 GB container disk is too small.*sets 50 GB/);
    w.template.image = `${REPO}:1.15`;
    expect(await check(o, w.deps)).toBe(false);
    expect(w.text()).toMatch(/MISSING container disk: live now with a 20 GB/);
    w.template.disk = 50;
    expect(await check(o, w.deps)).toBe(true);
    w.unpacked = 45e9;
    expect(await check(o, w.deps)).toBe(false);
    w.unpacked = NaN;
    expect(await check(o, w.deps)).toBe(false);
  });
});

describe("dockerPushAccess", () => {
  const SECRET = "dckr_pat_secret";
  const store = (user = "someone") => (() => JSON.stringify({ Username: user, Secret: SECRET })) as any;
  const helperFails = (stdout: string) => (() => { throw Object.assign(new Error("x"), { stdout, stderr: "" }); }) as any;
  const grant = (actions: string[], seen: any[] = []) => (async (url: string, init: any) => {
    seen.push([url, init]);
    return new Response(JSON.stringify({
      token: `x.${Buffer.from(JSON.stringify({ access: [{ type: "repository", name: REPO, actions }] })).toString("base64url")}.y`,
    }));
  }) as unknown as typeof fetch;
  beforeEach(() => {
    process.env.DOCKER_CONFIG = dir;
    writeFileSync(join(dir, "config.json"), JSON.stringify({ auths: { "https://index.docker.io/v1/": {} }, credsStore: "desktop" }));
  });
  afterEach(() => { delete process.env.DOCKER_CONFIG; });

  it("tells a missing, read-only, rejected and good login apart without showing it", async () => {
    const detail = async (opts: any) => (await dockerPushAccess(opts)).detail;
    expect(await detail({ run: helperFails("credentials not found in native keychain") })).toMatch(/^no login/);
    expect(await detail({ run: store(), fetchImpl: grant(["pull"]) })).toMatch(/^no push rights/);
    expect(await detail({ run: store(), fetchImpl: (async () => new Response("", { status: 401 })) as any })).toMatch(/^no usable login/);
    const good = await dockerPushAccess({ run: store(), fetchImpl: grant(["pull", "push"]) });
    expect(good.ok).toBe(true);
    expect(JSON.stringify(good)).not.toContain(SECRET);
    await expect(dockerPushAccess({ run: helperFails("A specified logon session does not exist.") })).rejects.toThrow(/credential store/);
  });

  it("sends the login only to Docker's token server, never in the URL", async () => {
    const seen: any[] = [];
    await dockerPushAccess({ run: store(), fetchImpl: grant(["push"], seen) });
    await dockerPushAccess({ run: store("<token>"), fetchImpl: grant(["push"], seen) });
    for (const [url] of seen) {
      expect(new URL(url).host).toBe("auth.docker.io");
      expect(url).not.toContain(SECRET);
    }
    expect(seen[1][1].body.get("refresh_token")).toBe(SECRET);
  });
});

it("the template readme without the app is the same text minus the app's block", () => {
  const read = (f: string) => readFileSync(new URL(`../../../scripts/runpod-template/${f}`, import.meta.url), "utf8").replaceAll("\r\n", "\n"); // Windows checkouts
  const full = read("readme-1.17.md");
  const less = full.replace(/<!-- WITH THE APP: START[\s\S]*?<!-- WITH THE APP: END -->\n\n/, "");
  expect(less).not.toBe(full);
  expect(read("readme-1.17-without-app.md")).toBe(less);
});
