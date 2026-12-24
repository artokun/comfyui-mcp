// The template stage writes to a public template that customers deploy from, and
// `latest` moves a tag they may pull. These tests cover the gates in front of
// both, that only the intended fields change, and that the way back works.
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cloneTemplate, compareTemplate, listThrowaways, deleteTemplate, moveLatest, requireLatest, requireTemplateGate, rollbackTemplate, updateTemplate,
} from "../../../scripts/runpod-release.mjs";
import { createApi, parseCudaVersions, readApiKey, requirePodTest, templateFor } from "../../../scripts/lib/runpod-release.mjs";

const KEY = "rpa_TESTKEY_never_print_me";
const SECRET = "jupyter-secret-value";
const NEW = `sha256:${"a".repeat(64)}`;
const OLD = `sha256:${"b".repeat(64)}`;
const NAME = "ComfyUI - MCP Agent Panel - Manager V2 - DEC 2026";
const CUDA = ["13.0", "13.2"];
const PATCH = { image: "artokun/comfyui-mcp-runpod:1.15", name: NAME, allowedCudaVersions: CUDA, disk: 50 };

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "rprelease-"));
  process.env.RUNPOD_RELEASE_DIR = join(dir, "state");
  mkdirSync(join(dir, "state"));
});
afterEach(() => {
  delete process.env.RUNPOD_RELEASE_DIR;
  rmSync(dir, { recursive: true, force: true });
});

const receipt = (over = {}) =>
  writeFileSync(join(dir, "state", "pod-test-1.15.json"), JSON.stringify({ passed: true, tag: "1.15", digest: NEW, torch: "2.14.1+cu130", cudaVersions: CUDA, disk: 50, ...over }));

/** One stored template seen through both APIs. `onPatch` can misbehave. */
function templateWorld(onPatch: (t: any, patch: any) => Response | "drop" | void = () => {}, owned = true) {
  const t: any = {
    name: "ComfyUI - MCP Agent Panel - Manager V2 - AUG 2026", image: "artokun/comfyui-mcp-runpod:1.14", public: true,
    category: "NVIDIA", disk: 20, env: { JUPYTER_PASSWORD: SECRET, A: "1" }, allowedCudaVersions: ["12.8", "13.0"], readme: "# hi",
    ports: ["3000/http", "8888/http", "8083/http", "8081/http"], mounts: { persistent: { path: "/workspace", size: 300 } },
  };
  const patches: any[] = [];
  const urls: string[] = [];
  const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status });
  const fetchImpl = (async (url: string, init: any) => {
    urls.push(url);
    if (init.method === "PATCH") {
      const patch = JSON.parse(init.body);
      patches.push(patch);
      const { name, ...rest } = patch;
      const res = onPatch(t, patch);
      if (res instanceof Response) return res;
      Object.assign(t, rest, name ? { name } : {});
      if (res === "drop") throw new TypeError("fetch failed");
    }
    if (url.endsWith("/graphql")) {
      return json({ data: { podTemplate: {
        id: "bnqtkvcer3", name: t.name, imageName: t.image, isPublic: t.public, category: t.category, readme: t.readme, containerDiskInGb: t.disk,
        ports: t.ports.join(","), volumeInGb: t.mounts.persistent.size, volumeMountPath: t.mounts.persistent.path,
        env: Object.entries(t.env).map(([key, value]) => ({ key, value })), allowedCudaVersions: t.allowedCudaVersions,
      } } });
    }
    if (url.endsWith("/v2/templates")) return json({ templates: owned ? [{ id: "bnqtkvcer3" }] : [{ id: "mine" }] });
    const { readme: _hidden, ...shown } = t;
    return json({ id: "bnqtkvcer3", ...shown });
  }) as typeof fetch;
  const lines: string[] = [];
  const api = createApi({ key: KEY, base: "https://api.runpod.io", fetchImpl });
  return { t, patches, urls, lines, args: { api, id: "bnqtkvcer3", log: (l: string) => lines.push(l), pause: async () => {} } };
}
const files = () => readdirSync(join(dir, "state")).filter((f) => f.startsWith("template-"));

describe("template stage", () => {
  it("sends only the image, name, CUDA list and disk, in one write, and prints no secret", async () => {
    const w = templateWorld();
    const file = await updateTemplate({ ...w.args, patch: PATCH });
    expect(w.patches).toEqual([PATCH]);
    expect(statSync(file!).mode & 0o777).toBe(process.platform === "win32" ? 0o666 : 0o600);
    expect(readFileSync(file!, "utf8")).toContain(SECRET); // or a rollback couldn't restore it
    expect(w.lines.join("\n")).not.toContain(SECRET);
    expect([...w.lines, ...w.urls].join("\n")).not.toContain(KEY);
  });

  const now = (w: any) => w.args.api.get("/v2/templates/bnqtkvcer3");
  const plan = async (w: any, tag: string) => templateFor(tag, { name: NAME, allowedCudaVersions: CUDA, now: await now(w) });
  const undo = (w: any, file: any) => rollbackTemplate({ digestOf: async () => OLD, ...w.args, file });

  it("1.16: idle stop, 100 GB, no shared password, tool ports stay; one write, no values shown", async () => {
    const w = templateWorld();
    const original = structuredClone(w.t);
    const file = await updateTemplate({ ...w.args, patch: await plan(w, "1.16") });
    expect(w.patches).toHaveLength(1);
    expect(w.t).toEqual({
      ...original, image: "artokun/comfyui-mcp-runpod:1.16", name: NAME, allowedCudaVersions: CUDA, disk: 50,
      env: { A: "1", IDLE_STOP_MINUTES: "10" }, mounts: { persistent: { path: "/workspace", size: 100 } },
    });
    expect(w.lines.join("\n")).toContain("env: [JUPYTER_PASSWORD, A] -> [A, IDLE_STOP_MINUTES=10]");
    await undo(w, file);
    expect(w.t).toEqual({ ...original, env: { A: "1" } }); // 300 GB again, but not the password
    const said = w.lines.join("\n");
    expect(said).toContain("NOT restored: JUPYTER_PASSWORD");
    expect(said).toContain(`only in ${file}`);
    expect(said).not.toContain(SECRET);
    expect(readFileSync(file!, "utf8")).toContain(SECRET);
  });

  it("1.15: also closes the tool ports; 1.16 opens them again; a rollback warns that it does", async () => {
    const w = templateWorld();
    const first = await updateTemplate({ ...w.args, patch: await plan(w, "1.15"), now: new Date(1) });
    expect(w.t.ports).toEqual(["3000/http"]);
    expect(w.t.env).toEqual({ A: "1" });
    await updateTemplate({ ...w.args, patch: await plan(w, "1.16"), now: new Date(2) });
    expect(w.t.ports).toEqual(["3000/http", "8888/http", "8083/http", "8081/http"]);
    await updateTemplate({ ...w.args, patch: await plan(w, "1.15"), now: new Date(3) });
    await undo(w, first);
    expect(w.lines.join("\n")).toContain("opens 8083/http, 8081/http again");
  });

  it("fails when RunPod keeps the old volume size", async () => {
    const w = templateWorld((_t, patch) => { delete patch.mounts; });
    const patch = await plan(w, "1.16");
    const real = w.t.mounts;
    Object.defineProperty(w.t, "mounts", { get: () => real, set: () => {}, enumerable: true });
    await expect(updateTemplate({ ...w.args, patch })).rejects.toThrow(/rest\.mounts, graphql\.volumeInGb/);
  });

  it("needs the idle test's pass for 1.16", async () => {
    receipt();
    await expect(requireTemplateGate({ api: templateWorld().args.api, id: "bnqtkvcer3", tag: "1.16", name: NAME, cudaVersions: "13.0,13.2", digestOf: async () => NEW, log: () => {} })).rejects.toThrow(/no passing/);
  });

  it("dry run writes nothing anywhere", async () => {
    const w = templateWorld();
    await updateTemplate({ ...w.args, patch: PATCH, dryRun: true });
    expect(w.patches).toEqual([]);
    expect(files()).toEqual([]);
  });

  it.each([
    ["visibility", (t: any) => { t.public = false; }, /rest\.public.*graphql\.isPublic/],
    ["the readme, which REST does not show", (t: any) => { t.readme = ""; }, /graphql\.readme/],
    ["env", (t: any) => { t.env = {}; }, /rest\.env/],
  ])("fails when the write also reset %s, names it, and gives the way back", async (_n, damage, message) => {
    const w = templateWorld((t) => damage(t));
    const err: Error = await updateTemplate({ ...w.args, patch: PATCH }).catch((e: Error) => e) as Error;
    expect(err.message).toMatch(message);
    expect(err.message).toContain("rollback");
    expect(err.message).not.toContain(SECRET);
  });

  it("refuses to update or roll back a template that the key's account does not own", async () => {
    const own = templateWorld();
    const file = await updateTemplate({ ...own.args, patch: PATCH });
    const w = templateWorld(undefined, false);
    await expect(updateTemplate({ ...w.args, patch: PATCH })).rejects.toThrow(/does not own/);
    await expect(rollbackTemplate({ digestOf: async () => OLD, ...w.args, file: file! })).rejects.toThrow(/does not own/);
    await updateTemplate({ ...w.args, patch: PATCH, dryRun: true });
    expect(w.lines.join("\n")).toMatch(/would stop here.*does not own/);
    expect(w.patches).toEqual([]);
  });

  it("reports a refused write with RunPod's reason", async () => {
    const w = templateWorld(() => new Response(JSON.stringify({ detail: "name taken" }), { status: 400 }));
    await expect(updateTemplate({ ...w.args, patch: PATCH })).rejects.toThrow(/name taken/);
  });

  it("trusts the read-back when the answer was lost but the write landed", async () => {
    const w = templateWorld(() => "drop");
    await updateTemplate({ ...w.args, patch: PATCH });
    expect(w.t.name).toBe(NAME);
  });

  it("does nothing when the template already matches", async () => {
    const w = templateWorld();
    await updateTemplate({ ...w.args, patch: PATCH });
    await updateTemplate({ ...w.args, patch: PATCH });
    expect(w.patches).toHaveLength(1);
  });
});

describe("rollback", () => {
  it("restores the original, including a field the write damaged", async () => {
    let armed = true;
    const w = templateWorld((t) => { if (armed) t.public = false; armed = false; });
    const original = structuredClone(w.t);
    await updateTemplate({ ...w.args, patch: PATCH }).catch(() => {});
    await rollbackTemplate({ digestOf: async () => OLD, ...w.args, file: join(dir, "state", files()[0]) });
    expect(w.t).toEqual({ ...original, env: { A: "1" } });
    expect(Object.keys(w.patches[1]).sort()).toEqual(["allowedCudaVersions", "disk", "env", "image", "name", "public"]);
    expect(w.patches).toHaveLength(2); // one write, so 1.14 and its 12.8 hosts return together
  });

  it("says so when a field can't be restored", async () => {
    const w = templateWorld();
    const file = await updateTemplate({ ...w.args, patch: PATCH });
    w.t.readme = "gone";
    await expect(rollbackTemplate({ digestOf: async () => OLD, ...w.args, file })).rejects.toThrow(/graphql\.readme/);
  });

  it("refuses a file that is not a consistent snapshot", async () => {
    const w = templateWorld();
    const file = join(dir, "x.json");
    writeFileSync(file, JSON.stringify({ id: "other", rest: {}, graphql: {} }));
    await expect(rollbackTemplate({ digestOf: async () => OLD, ...w.args, file })).rejects.toThrow(/not a template rollback file/);
    expect(w.patches).toEqual([]);
  });
});

describe("CUDA list", () => {
  it("refuses versions below the image's minimum, typos and repeats", () => {
    expect(parseCudaVersions("13.0, 13.2", "13.0")).toEqual(CUDA);
    expect(() => parseCudaVersions("12.9,13.0", "13.0")).toThrow(/refusing CUDA 12\.9/);
    expect(() => parseCudaVersions("13", "13.0")).toThrow(/not a CUDA version/);
    expect(() => parseCudaVersions("13.0,13.0", "13.0")).toThrow(/twice/);
    expect(() => parseCudaVersions(undefined as any, "13.0")).toThrow(/required/);
  });

  it("takes the minimum from the tested torch, and only the list the pod test used", async () => {
    const gate = (cudaVersions: string) => requireTemplateGate({
      api: templateWorld().args.api, id: "bnqtkvcer3", tag: "1.15", name: NAME, cudaVersions, digestOf: async () => NEW, log: () => {},
    });
    receipt();
    expect(await gate("13.0,13.2")).toEqual(CUDA);
    await expect(gate("13.0")).rejects.toThrow(/pod test used CUDA 13\.0,13\.2/);
    receipt({ disk: 20 });
    await expect(gate("13.0,13.2")).rejects.toThrow(/20 GB container disk, not 50/);
    receipt({ torch: "3.0.0+cu132" });
    await expect(gate("13.0,13.2")).rejects.toThrow(/refusing CUDA 13\.0/);
  });
});

/** Several templates, so a clone can be made, rehearsed on and deleted. */
function account({ clonePublic = false, wipeReadme = false, leaky = false, lateList = 0, loseAnswer = false } = {}) {
  const live = {
    id: "bnqtkvcer3", name: "live", image: "artokun/comfyui-mcp-runpod:1.14", public: true, category: "NVIDIA", disk: 20,
    env: { JUPYTER_PASSWORD: SECRET }, startSsh: false, startJupyter: false, allowedCudaVersions: ["12.8", "13.0"], readme: "# hi", registry: "",
  };
  const all: any[] = [live];
  const writes: string[] = [];
  const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status });
  const fetchImpl = (async (url: string, init: any) => {
    const body = init.body ? JSON.parse(init.body) : {};
    if (url.endsWith("/graphql")) {
      if (body.query.startsWith("mutation")) {
        const i = body.variables.input;
        writes.push("create");
        all.push({
          id: "copy1", name: i.name, image: i.imageName, public: clonePublic, category: "NVIDIA", disk: i.containerDiskInGb,
          env: Object.fromEntries(i.env.map((e: any) => [e.key, e.value])), startSsh: true, startJupyter: true,
          allowedCudaVersions: [], readme: i.readme, registry: null,
        });
        if (loseAnswer) throw new TypeError("fetch failed");
        return json({ data: { saveTemplate: { id: "copy1" } } });
      }
      const asked = /id: "(\w+)"/.exec(body.query)![1];
      const visible = (t: any) => t.id === asked && (t.public || leaky || init.headers.authorization);
      return json({ data: { podTemplate: all.filter(visible).map((t) => ({
        id: t.id, name: t.name, imageName: t.image, isPublic: t.public, category: t.category, containerDiskInGb: t.disk, readme: t.readme,
        env: Object.entries(t.env).map(([key, value]) => ({ key, value })), startSsh: t.startSsh, startJupyter: t.startJupyter,
        allowedCudaVersions: t.allowedCudaVersions, createdAt: t.id, startScript: t.id === "copy1" ? null : "",
      }))[0] ?? null } });
    }
    if (url.endsWith("/v2/templates")) return json({ templates: lateList-- > 0 ? [] : all.map((t) => ({ id: t.id, name: t.name, public: t.public })) });
    const at = all.findIndex((t) => t.id === url.split("/").at(-1));
    if (at < 0) return json({ detail: "not found" }, 404);
    if (init.method !== "GET") writes.push(`${init.method} ${all[at].id}`);
    if (init.method === "DELETE") { all.splice(at, 1); return new Response(null, { status: 204 }); }
    if (init.method === "PATCH") Object.assign(all[at], body, clonePublic ? { public: true } : {}, wipeReadme ? { readme: "" } : {});
    const { readme: _hidden, ...shown } = all[at];
    return json(shown);
  }) as typeof fetch;
  const lines: string[] = [];
  const base = { api: createApi({ key: KEY, base: "https://api.runpod.io", fetchImpl }), log: (l: string) => lines.push(l), pause: async () => {} };
  return { all, live, writes, lines, base };
}

describe("rehearsal on a throwaway copy", () => {
  it("clones, updates, rolls back and deletes without writing to the live template", async () => {
    const a = account();
    const original = structuredClone(a.live);
    const id = await cloneTemplate(a.base);
    expect(a.all[1]).toMatchObject({ ...original, registry: null, id, name: expect.stringMatching(/throwaway/), public: false });
    const copy = structuredClone(a.all[1]);
    const list = await requireTemplateGate({ ...a.base, id, tag: "1.15", name: `${copy.name}-new`, cudaVersions: "13.0,13.2", digestOf: async () => NEW });
    const file = await updateTemplate({ ...a.base, id, patch: { ...PATCH, name: `${copy.name}-new`, allowedCudaVersions: list } });
    expect(a.all[1]).toEqual({ ...copy, ...PATCH, name: `${copy.name}-new` });
    await compareTemplate({ ...a.base, id });
    expect(a.lines.join("\n")).toMatch(/public=false, GraphQL isPublic=false, readable without a key: no/);
    expect(a.lines.join("\n")).toMatch(/differ from bnqtkvcer3: .*rest\.image.*rest\.allowedCudaVersions/);
    await rollbackTemplate({ digestOf: async () => OLD, ...a.base, file: file! });
    expect(a.all[1]).toEqual({ ...copy, env: {} });
    const lives = join(dir, "state", "template-bnqtkvcer3-x.json");
    writeFileSync(lives, "{}");
    await deleteTemplate({ ...a.base, id });
    expect(files()).toEqual(["template-bnqtkvcer3-x.json"]); // the copy's own file held env values
    expect(a.all).toEqual([original]);
    expect(a.writes.filter((w) => w.includes("bnqtkvcer3"))).toEqual([]);
    expect(a.lines.join("\n")).not.toContain(SECRET);
  });

  it.each([
    ["is public", { clonePublic: true }, /isPublic/],
    ["says private but can be read without a key", { leaky: true }, /without an API key/],
    ["lost its readme to the PATCH", { wipeReadme: true }, /graphql\.readme/],
  ])("reports a copy that %s", async (_n, opts, message) => {
    await expect(cloneTemplate(account(opts).base)).rejects.toThrow(message);
  });

  it("never deletes the live template or one it did not make", async () => {
    const a = account();
    a.live.name = "comfyui-mcp-throwaway-live"; // even then
    a.all.push({ ...a.live, id: "mine", name: "my own", public: false }, { ...a.live, id: "mine2", name: "x-comfyui-mcp-throwaway-1" });
    for (const id of ["bnqtkvcer3", "mine", "mine2"]) {
      await expect(deleteTemplate({ ...a.base, id })).rejects.toThrow(/refusing/);
    }
    expect(a.writes).toEqual([]);
  });

  it("finds and deletes a copy whose create answer was lost or that was listed late", async () => {
    const a = account({ lateList: 2, loseAnswer: true });
    expect(await cloneTemplate(a.base)).toBe("copy1");
    await listThrowaways(a.base);
    expect(a.lines.at(-1)).toMatch(/^copy1 comfyui-mcp-throwaway-\w+ \(private\)$/);
    await deleteTemplate({ ...a.base, id: "copy1" });
    expect(a.all).toEqual([a.live]);
  });

  it("can still delete a half-finished copy that never became private, but won't rehearse on it", async () => {
    const a = account({ clonePublic: true });
    await expect(cloneTemplate(a.base)).rejects.toThrow(/isPublic/);
    await expect(requireTemplateGate({ ...a.base, id: "copy1", tag: "1.15", name: "comfyui-mcp-throwaway-x", cudaVersions: "13.0", digestOf: async () => NEW })).rejects.toThrow(/not private/);
    await deleteTemplate({ ...a.base, id: "copy1" });
    expect(a.all).toEqual([a.live]);
  });

  it("won't rename a copy to something that can't be found again", async () => {
    const a = account();
    const id = await cloneTemplate(a.base);
    await expect(requireTemplateGate({ ...a.base, id, tag: "1.15", name: NAME, cudaVersions: "13.0", digestOf: async () => NEW })).rejects.toThrow(/name a throwaway/);
    await expect(requireTemplateGate({ ...a.base, id, tag: "1.15", name: NAME, cudaVersions: "13.0", digestOf: async () => null })).rejects.toThrow(/1\.15 is not on Docker Hub/);
  });

  it("keeps every gate for a template it did not make", async () => {
    await expect(requireTemplateGate({ ...account().base, id: "other", tag: "1.15", name: NAME, cudaVersions: "13.0", digestOf: async () => NEW })).rejects.toThrow(/no passing pod test/);
  });
});

describe("--env-file", () => {
  it("uses that file's key only, and never another account's", () => {
    const file = join(dir, "owner.env");
    vi.stubEnv("RUNPOD_API_KEY", "other-account");
    writeFileSync(file, 'A=1\r\nRUNPOD_API_KEY="owner-key"\r\nB=2\r\n');
    expect(readApiKey(file)).toBe("owner-key");
    writeFileSync(file, "A=1\n");
    expect(() => readApiKey(file)).toThrow(/has no RUNPOD_API_KEY/);
    expect(() => readApiKey(join(dir, "missing.env"))).toThrow(/ENOENT/);
    vi.unstubAllEnvs();
  });
});

describe("gates", () => {
  it("needs a pass for the digest the tag serves now", async () => {
    await expect(requirePodTest("1.15", { digestOf: async () => NEW })).rejects.toThrow(/no passing pod test/);
    receipt();
    await expect(requirePodTest("1.15", { digestOf: async () => OLD })).rejects.toThrow(/now serves/);
    await expect(requirePodTest("1.15", { digestOf: async () => null as any })).rejects.toThrow(/now serves/);
    expect(await requirePodTest("1.15", { digestOf: async () => NEW })).toBe(NEW);
    receipt({ passed: false });
    await expect(requirePodTest("1.15", { digestOf: async () => NEW })).rejects.toThrow(/not a pass/);
  });

  it("template waits for :latest", async () => {
    receipt();
    await expect(requireLatest("1.15", { digestOf: async (t: string) => (t === "latest" ? OLD : NEW) })).rejects.toThrow(/latest stage first/);
    await requireLatest("1.15", { digestOf: async () => NEW });
  });

  it("latest copies the tested digest, prints the undo, and checks the result", async () => {
    let latest = OLD;
    const execs: string[][] = [];
    const lines: string[] = [];
    const digestOf = async (t: string) => (t === "latest" ? latest : NEW);
    const base = { digestOf, log: (l: string) => lines.push(l), pause: async () => {} };
    await expect(moveLatest("1.15", { ...base, testedDigest: OLD, exec: (...a: any[]) => execs.push(a) })).rejects.toThrow(/blocked/);
    expect(execs).toEqual([]);
    await moveLatest("1.15", { ...base, testedDigest: NEW, exec: (_c: string, a: string[]) => { execs.push(a); latest = NEW; } });
    expect(execs[0].at(-1)).toBe(`artokun/comfyui-mcp-runpod@${NEW}`);
    expect(lines.join("\n")).toMatch(new RegExp(`to undo: docker .*@${OLD}`));
    latest = OLD;
    await expect(moveLatest("1.15", { ...base, testedDigest: NEW, exec: () => {} })).rejects.toThrow(/does not serve/);
  });

  it("the CLI refuses a missing name, an unquoted name and a bad tag", () => {
    const cli = (...a: string[]) => spawnSync(process.execPath, ["scripts/runpod-release.mjs", ...a], { encoding: "utf8" }).status;
    const id = ["--template-id", "bnqtkvcer3"];
    const cuda = ["--cuda-versions", "13.0"];
    expect(cli("template", "1.15", ...id, ...cuda)).toBe(2);
    expect(cli("template", "1.15", "--name", "x", ...cuda)).toBe(2);
    expect(cli("template", "1.15", "--name", "x", ...id)).toBe(2);
    expect(cli("template", "1.15", ...id, "--name", "x", "--cuda-versions", "12.8,13.0", "--dry-run")).toBe(1);
    expect(cli("template", "1.15", ...id, ...cuda, "--name", "ComfyUI", "-", "MCP")).toBe(2);
    expect(cli("push", "latest")).toBe(2);
    expect(cli()).toBe(2);
  });

  it("only accepts a loopback API override", () => {
    const r = spawnSync(process.execPath, ["scripts/runpod-pod-test.mjs", "cleanup"], {
      encoding: "utf8", env: { ...process.env, RUNPOD_API_KEY: KEY, RUNPOD_TEST_API_BASE: "https://evil.example" },
    });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/127\.0\.0\.1/);
  });
});

describe.skipIf(process.platform === "win32")("deploy-dockerhub.sh", () => {
  /** Copy the script next to fake gates, with a fake docker on PATH. */
  function deploy({ exists = "ERROR: not found", existsCode = 1, gate = 0, test = 0, verify = 0 } = {}) {
    const bin = join(dir, "bin");
    mkdirSync(bin);
    const log = join(dir, "log");
    const put = (path: string, body: string) => { writeFileSync(path, body); chmodSync(path, 0o755); };
    put(join(bin, "docker"), `#!/bin/bash\necho "docker $*" >> ${log}\n[ "$1" = buildx ] && { echo "${exists}"; exit ${existsCode}; }\n[ "$1" = image ] && echo sha256:abc\nexit 0\n`);
    put(join(bin, "node"), `#!/bin/bash\necho "node $*" >> ${log}\nexit ${gate}\n`);
    put(join(dir, "test_image.sh"), `#!/bin/bash\necho "test $*" >> ${log}\nexit ${test}\n`);
    put(join(dir, "verify_image_remote.py"), `import sys\nsys.exit(${verify})\n`);
    put(join(dir, "deploy.sh"), readFileSync("docker/runpod/deploy-dockerhub.sh", "utf8"));
    const r = spawnSync("bash", [join(dir, "deploy.sh"), "1.15"], { encoding: "utf8", env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } });
    return { status: r.status, log: execFileSync("cat", [log], { encoding: "utf8" }) };
  }

  it("tests, then pushes the version tag and never :latest", () => {
    const { status, log } = deploy();
    expect(status).toBe(0);
    expect(log).toMatch(/node \S+runpod-release\.mjs image-gate 1\.15 --image sha256:abc\ntest sha256:abc\ndocker tag sha256:abc \S+:1\.15\ndocker push artokun\/comfyui-mcp-runpod:1\.15\n/);
    expect(log).not.toContain("latest");
  });

  it.each([
    ["the idle stop or password gate fails", { gate: 1 }],
    ["the image test fails", { test: 1 }],
    ["the tag already exists", { existsCode: 0, exists: "Name: x" }],
    ["the existence check itself fails", { exists: "ERROR: timeout" }],
  ])("pushes nothing when %s", (_n, opts) => {
    const { status, log } = deploy(opts);
    expect(status).not.toBe(0);
    expect(log).not.toContain("docker push");
  });

  it("fails when the registry copy is bad", () => {
    expect(deploy({ verify: 1 }).status).not.toBe(0);
  });
});
