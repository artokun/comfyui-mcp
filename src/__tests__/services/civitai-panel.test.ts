import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import { DownloadGrantStore, type Grant } from "../../services/civitai-download-store.js";
import { fileCredentials, handleCivitaiRequestFrame } from "../../services/civitai-panel.js";
import { answerCivitaiFileFrame } from "../../services/civitai-version-file.js";
import { CivitaiPanelSessions } from "../../services/civitai-panel-session.js";
import { getComfyUIBaseUrl, setComfyuiTarget } from "../../config.js";
import { UiBridge } from "../../services/ui-bridge.js";
import { logger } from "../../utils/logger.js";
import { canonicalOrigin } from "../../utils/origin.js";

const CLIENT = "1913e640-a9f7-4a4e-ae14-844d3b347555";
const HUB = "https://auth.civitai.com/api/auth/oauth";
const API = "https://civitai.red/api/trpc/";
const NEW = "fixture-new-access";
const HOUR = 3_600_000;
const OWN = new URL(getComfyUIBaseUrl()).origin;
const posix = process.platform !== "win32";

type Reply = Response | Error;
interface Seen { path: string; method: string; auth: string | null; headers: Headers; body: string; url: string; redirect?: string }

let home: string;
let clock: number;
let seen: Seen[];
let opened: CivitaiPanelSessions[];
let sessions: CivitaiPanelSessions;
let store: DownloadGrantStore;
let frames: Array<Record<string, unknown>>;
let logs: string[];
/** The stand-in for CivitAI: the issuer, and its API. */
let token: (form: URLSearchParams) => Reply | Promise<Reply>;
let userinfo: (auth: string | null) => Reply;
let revoke: (form: URLSearchParams) => Reply;
let api: (request: Seen) => Reply | Promise<Reply>;

const json = (body: unknown, status = 200) => Response.json(body, { status });
const granted = (over = {}) =>
  json({ access_token: NEW, refresh_token: "fixture-new-refresh", expires_in: 3600, token_type: "Bearer", ...over });

const civitai = (async (input: unknown, init: RequestInit = {}) => {
  const url = String(input);
  const headers = new Headers(init.headers);
  const request: Seen = {
    url, headers, method: init.method ?? "GET", auth: headers.get("authorization"), body: String(init.body ?? ""),
    path: url.replace(HUB, "").replace(API, "").split("?")[0], redirect: init.redirect,
  };
  seen.push(request);
  init.signal?.throwIfAborted();
  const reply = await (request.path === "/revoke" ? revoke(new URLSearchParams(request.body)) : request.path === "/token" ? token(new URLSearchParams(request.body))
    : request.path === "/userinfo" ? userinfo(request.auth) : api(request));
  init.signal?.throwIfAborted();
  if (reply instanceof Error) throw reply;
  return reply;
}) as typeof fetch;

const storeOf = (origin: string) => new DownloadGrantStore(home, CLIENT, canonicalOrigin(origin)!, "civitai-panel");
const paths = () => seen.map((request) => request.path);
const refreshes = () => seen.filter((request) => request.body.includes("grant_type=refresh_token"))
  .map((request) => new URLSearchParams(request.body).get("refresh_token"));

function service(): CivitaiPanelSessions {
  const made = new CivitaiPanelSessions({ fetch: civitai, now: () => clock, home });
  opened.push(made);
  return made;
}

/** Send one request the way the orchestrator does, and return its result frame. */
async function ask(frame: Record<string, unknown>, deps = {}): Promise<Record<string, unknown>> {
  const got: Array<Record<string, unknown>> = [];
  await handleCivitaiRequestFrame(
    { origin: OWN, push: (sent) => void got.push(sent) },
    "tab-1", { type: "civitai_request", cid: "c1", ...frame }, { sessions, originWaitMs: 0, ...deps },
  );
  frames.push(...got);
  expect(got).toHaveLength(2);
  expect(got[0]).toEqual({ type: "civitai_request_ack", cid: "c1" });
  const { type, cid, ...result } = got[1];
  expect([type, cid]).toEqual(["civitai_request_result", "c1"]);
  return result;
}
const askAs = async (origin: string | undefined, frame: Record<string, unknown>, deps = {}) => {
  const got: Array<Record<string, unknown>> = [];
  await handleCivitaiRequestFrame({ origin, push: (sent) => void got.push(sent) }, "tab-1",
    { type: "civitai_request", cid: "c1", ...frame }, { sessions, originWaitMs: 0, ...deps });
  frames.push(...got);
  const { type: _type, cid: _cid, ...result } = got[1];
  return result;
};
const call = (name: string, input: unknown = { json: { id: 42 } }, deps = {}) => ask({ op: "api", call: name, input }, deps);
const refusal = (code: string, retryable = false) => ({ ok: false, code, retryable });

const save = (grant: Partial<Grant> | null = {}) =>
  store.overwrite(grant === null ? undefined : { access: "old", refresh: "one-use", expires: clock + HOUR, ...grant });
const saved = async () => (await store.read()).grant;

async function start(stay = false) {
  const reply = await ask({ op: "signin_start", stay_signed_in: stay });
  const query = new URL(String(reply.authorize_url)).searchParams;
  const redirect = query.get("redirect_uri")!;
  const address = `${redirect}?${new URLSearchParams({ code: "fixture-code", state: query.get("state")! })}`;
  return { attempt: String(reply.attempt), query, redirect, address, port: Number(new URL(redirect).port) };
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "civitai-panel-"));
  clock = 9_000_000_000;
  seen = [];
  frames = [];
  opened = [];
  sessions = service();
  store = storeOf(OWN);
  token = () => granted();
  userinfo = (auth) => auth === `Bearer ${NEW}` ? json({ email: "private@example.com" }) : json({ error: "invalid_token" }, 401);
  revoke = () => json({});
  api = () => json({ ok: true });
  logs = [];
  for (const level of ["debug", "info", "warn", "error"] as const) {
    vi.spyOn(logger, level).mockImplementation((...args: unknown[]) => void logs.push(JSON.stringify(args)));
  }
});
afterEach(() => {
  // Whatever a test did, no secret crossed to the panel or into the log.
  const secrets = ["fixture-", "one-use", "private@", "code_verifier"];
  for (const text of [...frames.map((frame) => JSON.stringify(frame)), ...logs]) {
    for (const secret of secrets) expect(text).not.toContain(secret);
  }
  for (const text of logs) expect(text).not.toMatch(/https?:|state=|\{\\"json/);
  for (const made of opened) made.close();
  store.close();
  rmSync(home, { recursive: true, force: true });
  vi.restoreAllMocks();
  vi.useRealTimers();
  delete process.env.CIVITAI_ENABLED;
});

describe("signing in", { timeout: 30_000 }, () => {
  it("exchanges the browser's return with the exact verifier, and keeps the grant private", async () => {
    const { attempt, query, redirect, address, port } = await start(true);
    expect(redirect).toBe(`http://127.0.0.1:${port}/comfyui_mcp_panel/civitai/oauth/callback`);
    expect(Object.fromEntries(query)).toMatchObject({
      response_type: "code", client_id: CLIENT, scope: "917537 offline_access", code_challenge_method: "S256",
    });
    expect(await ask({ op: "status", attempt })).toEqual({ ok: true, signed_in: false, refreshable: false, never: true, pending: true });
    const page = await fetch(address);
    expect(page.status).toBe(200);
    expect(await page.text()).not.toContain("fixture-");
    await expect.poll(() => ask({ op: "status", attempt }))
      .toEqual({ ok: true, signed_in: true, refreshable: true, pending: false });

    const [exchange] = seen;
    expect([exchange.url, exchange.method, exchange.redirect]).toEqual([`${HUB}/token`, "POST", "manual"]);
    const form = new URLSearchParams(exchange.body);
    expect(form.get("redirect_uri")).toBe(redirect);
    expect(form.get("code")).toBe("fixture-code");
    expect(createHash("sha256").update(form.get("code_verifier")!).digest("base64url")).toBe(query.get("code_challenge"));
    expect(JSON.stringify(frames)).not.toContain(form.get("code_verifier"));
    await expect(fetch(redirect)).rejects.toThrow(); // the port is closed again

    const dir = join(home, ".comfyui-mcp", "civitai-panel");
    const file = join(dir, readdirSync(dir).find((name) => name.endsWith(".db"))!);
    if (posix) {
      expect(statSync(dir).mode & 0o777).toBe(0o700);
      expect(statSync(file).mode & 0o777).toBe(0o600);
    } else {
      expect(readFileSync(file).includes(NEW)).toBe(false);
    }
    expect(existsSync(join(home, ".comfyui-mcp", "civitai-downloader"))).toBe(false);
  });

  it("drops the refresh token without stay_signed_in", async () => {
    const { attempt, query, address } = await start();
    expect(query.get("scope")).toBe("917537");
    expect(await ask({ op: "signin_complete", attempt, address })).toEqual({ ok: true });
    expect(await saved()).toEqual({ access: NEW, expires: clock + HOUR });
    expect(await ask({ op: "status" })).toEqual({ ok: true, signed_in: true, refreshable: false });
  });

  it("refuses every address but the attempt's own, which uses nothing up", async () => {
    const { attempt, query, port, address } = await start();
    for (const wrong of [
      "", "http://[bad", address.replace(/state=.*/, "state=wrong"), address.replace(/&state=.*/, ""),
      `${address}&state=second`, address.replace("127.0.0.1", "example.org"), address.replace("127.0.0.1", "localhost"),
      address.replace(String(port), "1"), address.replace("/callback", "/other"), address.replace("http:", "https:"),
      address.replace("127.0.0.1", "user@127.0.0.1"), address + "x".repeat(8192),
    ]) {
      expect(await ask({ op: "signin_complete", attempt, address: wrong }), wrong).toEqual(refusal("wrong_address", true));
    }
    // The same through the listener.
    await fetch(address.replace(/state=.*/, "state=wrong"));
    expect(seen).toEqual([]);
    expect(await ask({ op: "status", attempt })).toMatchObject({ pending: true });
    // Some browsers hide the scheme when copying.
    expect(await ask({ op: "signin_complete", attempt, address: ` ${address.slice(7)}\n` })).toEqual({ ok: true });
    expect(query.get("state")).toBeTruthy();
    expect(seen).toHaveLength(1);
  });

  it("still signs in after any number of returns with another state", async () => {
    const { attempt, address, redirect } = await start();
    for (let i = 0; i < 12; i++) {
      const wrong = await fetch(address.replace(/state=.*/, i % 2 ? `state=wrong-${i}` : "state=x&state=y"));
      expect(wrong.status).toBe(400);
    }
    expect(seen).toEqual([]);
    expect((await fetch(address)).status).toBe(200);
    await expect.poll(() => ask({ op: "status", attempt })).toMatchObject({ signed_in: true, pending: false });
    await expect(fetch(redirect)).rejects.toThrow();
  });

  it("redeems a return that arrives twice once", async () => {
    let release = (): void => undefined;
    token = () => new Promise((ok) => { release = () => ok(granted()); });
    const { attempt, address } = await start();
    await fetch(address);
    await expect.poll(() => seen.length).toBe(1);
    const pasted = ask({ op: "signin_complete", attempt, address });
    expect(await ask({ op: "status", attempt })).toMatchObject({ pending: true });
    release();
    expect(await pasted).toEqual({ ok: true });
    expect(await ask({ op: "signin_complete", attempt, address })).toEqual(refusal("signin_failed"));
    expect(seen).toHaveLength(1);
  });

  it("ends the older attempt on a new start, and cancels only the named one", async () => {
    const first = await start();
    const second = await start();
    await expect(fetch(first.redirect)).rejects.toThrow();
    expect(await ask({ op: "signin_complete", ...first })).toEqual(refusal("signin_failed"));
    expect(await ask({ op: "signin_cancel", attempt: first.attempt })).toEqual({ ok: true });
    expect(await ask({ op: "status", attempt: second.attempt })).toMatchObject({ pending: true });
    expect(await ask({ op: "signin_cancel", attempt: second.attempt })).toEqual({ ok: true });
    expect(await ask({ op: "status", attempt: second.attempt })).toMatchObject({ pending: false });
    await expect(fetch(second.redirect)).rejects.toThrow();
    expect(seen).toEqual([]);
  });

  it("answers both of two starts at the same time, and leaves one attempt open", async () => {
    const replies = await Promise.all([1, 2].map(() => ask({ op: "signin_start", stay_signed_in: false })));
    expect(replies[0]).toEqual(refusal("replaced", true));
    expect(await ask({ op: "status", attempt: replies[1].attempt })).toMatchObject({ pending: true });
  });

  it("closes the port and the attempt after 600 s", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { attempt, address, redirect } = await start();
    clock += 599_000;
    vi.advanceTimersByTime(599_000);
    expect(await ask({ op: "status", attempt })).toMatchObject({ pending: true });
    clock += 1_000;
    // By the clock too: a computer that slept runs its timers late.
    expect(await ask({ op: "status", attempt })).toMatchObject({ pending: false });
    expect(await ask({ op: "signin_complete", attempt, address })).toEqual(refusal("signin_failed"));
    vi.advanceTimersByTime(1_000);
    vi.useRealTimers();
    await expect(fetch(redirect)).rejects.toThrow();
    expect(await ask({ op: "signin_complete", attempt, address })).toEqual(refusal("signin_failed"));
    expect(seen).toEqual([]);
  });

  it("never reports success when the user declined, the exchange failed or nothing was saved", async () => {
    const declined = await start();
    const address = declined.address.replace("code=fixture-code", "error=access_denied");
    expect(await ask({ op: "signin_complete", attempt: declined.attempt, address })).toEqual(refusal("signin_failed"));
    expect(seen).toEqual([]);
    for (const reply of [
      () => json({ error: "fixture-provider-error" }, 400), () => json({}, 500),
      () => new Response(null, { status: 307, headers: { location: `${HUB}/token` } }),
      () => new Error("fixture-socket"), () => json({ access_token: "" }), () => granted({ expires_in: 0 }),
      () => new Response("x".repeat(70_000)),
    ]) {
      token = reply;
      const login = await start();
      expect(await ask({ op: "signin_complete", ...login })).toEqual(refusal("signin_failed"));
      expect(await ask({ op: "status", attempt: login.attempt })).toMatchObject({ signed_in: false, pending: false });
    }
    expect(seen).toHaveLength(7); // one exchange each, no redirect followed
    token = () => granted();
    const unsaved = await start();
    vi.spyOn(DownloadGrantStore.prototype, "overwrite").mockRejectedValueOnce(new Error("disk full"));
    expect(await ask({ op: "signin_complete", ...unsaved })).toEqual(refusal("storage"));
    expect(await saved()).toBeUndefined();
  });

  it("stays signed out when the user signs out during the exchange", async () => {
    let release = (): void => undefined;
    token = () => new Promise((ok) => { release = () => ok(granted()); });
    const login = await start(true);
    const finishing = ask({ op: "signin_complete", ...login });
    await expect.poll(() => seen.length).toBe(1);
    expect(await ask({ op: "signout" })).toEqual({ ok: true });
    release();
    expect(await finishing).toEqual(refusal("signin_failed"));
    expect(await saved()).toBeUndefined();
  });

  it("says so when no local port can be opened", async () => {
    const { Server } = await import("node:net");
    vi.spyOn(Server.prototype, "listen").mockImplementationOnce(function (this: InstanceType<typeof Server>) {
      queueMicrotask(() => this.emit("error", new Error("EACCES")));
      return this;
    });
    expect(await ask({ op: "signin_start", stay_signed_in: true })).toEqual(refusal("no_callback", true));
  });
});

describe("the store", () => {
  it("opens nothing before the first request, and never looks at ComfyUI's old sign-in", async () => {
    const empty = mkdtempSync(join(tmpdir(), "civitai-lazy-"));
    const lazy = new CivitaiPanelSessions({ fetch: civitai, home: empty });
    opened.push(lazy);
    expect(existsSync(join(empty, ".comfyui-mcp"))).toBe(false);
    await ask({ op: "status" }, { sessions: lazy });
    expect(existsSync(join(empty, ".comfyui-mcp", "civitai-panel"))).toBe(true);
    lazy.close();
    rmSync(empty, { recursive: true, force: true });
    for (const name of ["civitai-panel", "civitai-panel-session", "civitai-download-store"]) {
      expect(readFileSync(new URL(`../../services/${name}.ts`, import.meta.url), "utf8")).not.toContain("civitai-oauth.json");
    }
  });

  it.runIf(posix)("works in a folder made with a group-writable default mode", async () => {
    const parent = join(home, ".comfyui-mcp");
    chmodSync(parent, 0o3775);
    const special = statSync(parent).mode & 0o7000; // the system may refuse the group bit
    expect(special & 0o1000).toBe(0o1000);
    expect(await ask({ op: "status" })).toMatchObject({ ok: true });
    expect(await ask({ op: "status" })).toMatchObject({ ok: true });
    expect(statSync(parent).mode & 0o7777).toBe(special | 0o755); // only the write bits went
    expect(logs.filter((line) => line.includes("took write access"))).toHaveLength(1);
  });

  it.runIf(posix)("works through a link to the user's own folder, and says what is wrong with any other", async () => {
    const real = mkdtempSync(join(tmpdir(), "civitai-real-"));
    const linked = mkdtempSync(join(tmpdir(), "civitai-link-"));
    symlinkSync(real, join(linked, ".comfyui-mcp"));
    const through = new CivitaiPanelSessions({ fetch: civitai, home: linked });
    opened.push(through);
    expect(await ask({ op: "status" }, { sessions: through })).toMatchObject({ ok: true, signed_in: false });
    expect(existsSync(join(real, "civitai-panel"))).toBe(true);

    // Shared on purpose: nothing is changed there, and the log says what to do.
    chmodSync(real, 0o775);
    const shared = new CivitaiPanelSessions({ fetch: civitai, home: linked });
    expect(await ask({ op: "status" }, { sessions: shared })).toEqual(refusal("storage"));
    expect(statSync(real).mode & 0o777).toBe(0o775);
    expect(logs.filter((line) => line.includes("chmod go-w ~/.comfyui-mcp"))).toHaveLength(1);
    expect(logs.join()).not.toContain("took write access");

    const nowhere = mkdtempSync(join(tmpdir(), "civitai-file-"));
    writeFileSync(join(nowhere, ".comfyui-mcp"), "");
    const broken = new CivitaiPanelSessions({ fetch: civitai, home: nowhere });
    for (let i = 0; i < 2; i++) expect(await ask({ op: "status" }, { sessions: broken })).toEqual(refusal("storage"));
    expect(logs.filter((line) => line.includes("it is not a folder"))).toHaveLength(1);
    for (const dir of [real, linked, nowhere]) rmSync(dir, { recursive: true, force: true });
  });

  it("reports storage that cannot be used, while public searches go on signed out", async () => {
    const broken = mkdtempSync(join(tmpdir(), "civitai-broken-"));
    mkdirSync(join(broken, ".comfyui-mcp"));
    writeFileSync(join(broken, ".comfyui-mcp", "civitai-panel"), "");
    const deps = { sessions: new CivitaiPanelSessions({ fetch: civitai, home: broken }) };
    for (const frame of [
      { op: "status" }, { op: "signin_start", stay_signed_in: true }, { op: "signout" },
      { op: "api", call: "reaction.toggle", input: {} }, { op: "api", call: "collection.getAllUser", input: {} },
    ]) expect(await ask(frame, deps)).toEqual(refusal("storage"));
    expect(await call("semanticImageSearch.search", {}, deps)).toMatchObject({ ok: true, status: 200 });
    expect(seen.map((request) => request.auth)).toEqual([null]);
    rmSync(broken, { recursive: true, force: true });
  });
});

describe("signing out", () => {
  it("clears the store and tells CivitAI, whose answer changes nothing", async () => {
    for (const [reply, line] of [
      [() => json({}), "CivitAI was told"], [() => json({}, 503), "only here"], [() => new Error("reset"), "only here"],
    ] as const) {
      seen = [];
      logs = [];
      revoke = reply;
      await save();
      expect(await ask({ op: "signout" })).toEqual({ ok: true });
      expect(await saved()).toBeUndefined();
      expect(seen.map(({ url, method, body }) => [url, method, Object.fromEntries(new URLSearchParams(body))]))
        .toEqual([[`${HUB}/revoke`, "POST", { client_id: CLIENT, token: "one-use" }]]);
      expect(logs.join()).toContain(line);
    }
    await save({ refresh: undefined });
    await ask({ op: "signout" });
    expect(new URLSearchParams(seen.at(-1)!.body).get("token")).toBe("old");
    seen = [];
    await ask({ op: "signout" });
    expect(seen).toEqual([]);
  });

  it("tells a store that never held a sign-in from one that did", async () => {
    expect(await ask({ op: "status" })).toEqual({ ok: true, signed_in: false, refreshable: false, never: true });
    await save();
    await ask({ op: "signout" });
    expect(await ask({ op: "status" })).toEqual({ ok: true, signed_in: false, refreshable: false });
  });
});

describe("which page may ask", () => {
  const OPS = [
    { op: "status" }, { op: "signin_start", stay_signed_in: true }, { op: "signin_complete", attempt: "a", address: "b" },
    { op: "signin_cancel", attempt: "a" }, { op: "signout" },
    ...["semanticImageSearch.search", "image.getGenerationData", "collection.getAllUser", "image.getInfinite",
      "reaction.toggle", "collection.saveItem", "collection.upsert"].map((name) => ({ op: "api", call: name, input: {} })),
  ];
  const own = new URL(OWN);

  it.each(OPS)("answers $op $call only for its own ComfyUI's page", async (frame) => {
    await save();
    const before = await store.read();
    for (const origin of ["http://localhost:3000", `http://127.0.0.1:${Number(own.port) + 1}`, `https://127.0.0.1:${own.port}`, undefined]) {
      expect(await askAs(origin, frame), origin).toEqual(refusal("other_comfyui"));
    }
    expect(seen).toEqual([]);
    expect(await store.read()).toEqual(before);
  });

  it("leaves the public leaderboard to everybody", async () => {
    await save();
    expect(await askAs("http://localhost:3000", { op: "api", call: "leaderboard.getLeaderboard", input: {} })).toMatchObject({ status: 200 });
    expect(seen.map((request) => request.auth)).toEqual([null]);
  });

  it("asks for a workflow file without any credential for another page", async () => {
    await save();
    const asked: Array<[string, string | null]> = [];
    const fetchImpl = (async (url: string, init: RequestInit) => {
      asked.push([new URL(url).origin, new Headers(init.headers).get("authorization")]);
      return new Response("{}", { headers: { "content-type": "application/json" } });
    }) as unknown as typeof fetch;
    const files = async (origin: string) => answerCivitaiFileFrame({ cid: "f", version_id: 5 }, {
      token: "saved", ...(await fileCredentials(origin, 0, sessions)), fetchImpl,
    });
    expect(await files("http://localhost:3000")).toMatchObject({ ok: true });
    expect(asked.map(([, auth]) => auth)).toEqual([null]);
    expect(await files(OWN)).toMatchObject({ ok: true });
    expect(asked.at(-1)![1]).toBe("Bearer old");
  });

  it("keeps an open sign-in out of another page's reach", async () => {
    const { attempt } = await start();
    await askAs("http://localhost:3000", { op: "signin_start", stay_signed_in: true });
    await askAs("http://localhost:3000", { op: "signin_cancel", attempt });
    expect(await ask({ op: "status", attempt })).toMatchObject({ pending: true });
  });

  it("knows the page by another spelling, through a tunnel, and after the target moved on", async () => {
    const start = getComfyUIBaseUrl();
    await save();
    expect(await askAs(`http://localhost:${own.port}`, { op: "status" })).toMatchObject({ signed_in: true });
    // Another address, so another sign-in.
    expect(await askAs("https://comfy.example", { op: "status" })).toMatchObject({ ok: true, signed_in: false });
    // What answers there: nothing, a server with one page for every address, then a ComfyUI.
    let reply = "";
    const server = createServer((_req, res) => { res.end(reply); });
    await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
    const other = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      setComfyuiTarget("http://127.0.0.1:9"); // as a page's own hello can do when both are down
      expect(await askAs("http://127.0.0.1:9", { op: "status" })).toEqual(refusal("other_comfyui"));
      for (reply of ["<html>", "{}", '{"system":{}}']) {
        setComfyuiTarget(other);
        expect(await askAs(other, { op: "signout" }), reply).toEqual(refusal("other_comfyui"));
      }
      setComfyuiTarget(start);
      reply = '{"system":{"comfyui_version":"1"},"devices":[]}';
      // A new tab asks while this process still looks at its ComfyUI.
      const early = askAs(other, { op: "status" }, { originWaitMs: 2_000 });
      setTimeout(() => setComfyuiTarget(other), 120);
      expect(await early).toMatchObject({ ok: true, signed_in: false });
      setComfyuiTarget("https://pod.example");
      expect(await askAs(OWN, { op: "status" })).toMatchObject({ signed_in: true });
      expect(await askAs(other, { op: "status" })).toMatchObject({ ok: true, signed_in: false });
      expect(await askAs("https://pod.example", { op: "status" })).toMatchObject({ ok: true, signed_in: false });
      expect(await askAs("http://localhost:3000", { op: "status" })).toEqual(refusal("other_comfyui"));
    } finally {
      setComfyuiTarget(start);
      server.close();
    }
  });

  /** A folder on a local port, as `python3 -m http.server` serves one. */
  async function folder(files: Record<string, string>) {
    const server = createServer((req, res) => {
      const file = files[String(req.url)];
      if (file === undefined || (files.auth && req.headers.authorization !== files.auth)) return void res.writeHead(file === undefined ? 404 : 401).end();
      res.writeHead(200, { "content-type": "application/octet-stream" }).end(file);
    });
    await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
    return {
      files, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      stop: () => { server.closeAllConnections(); return new Promise((ok) => server.close(ok)); },
    };
  }
  const STATS = { "/system_stats": '{"system":{},"devices":[]}' };

  it("keeps the sign-in for the page that made it, whatever a folder says it is", async () => {
    const first = getComfyUIBaseUrl();
    const served = await folder({ ...STATS });
    try {
      await save();
      const before = await store.read();
      setComfyuiTarget(served.url); // its page's hello did that
      expect(await askAs(served.url, { op: "status" })).toEqual({ ok: true, signed_in: false, refreshable: false, never: true });
      for (const name of ["reaction.toggle", "collection.saveItem", "collection.upsert"]) {
        expect(await askAs(served.url, { op: "api", call: name, input: {} }), name).toEqual(refusal("not_signed_in"));
      }
      expect(await askAs(served.url, { op: "signout" })).toEqual({ ok: true });
      expect(await store.read()).toEqual(before);
      expect(seen).toEqual([]);
      for (const name of ["semanticImageSearch.search", "image.getGenerationData", "collection.getAllUser", "image.getInfinite"]) {
        await askAs(served.url, { op: "api", call: name, input: {} });
      }
      expect(seen.map(({ auth }) => auth)).toEqual([null, null, null, null]);
      const files = await fileCredentials(served.url, 0, sessions);
      expect([await files.signIn!(), files.withholdToken]).toEqual([undefined, true]);
      expect(await ask({ op: "status" })).toMatchObject({ signed_in: true });
    } finally {
      setComfyuiTarget(first);
      await served.stop();
    }
  });

  /** Sign in on the page at `origin`, up to the address that CivitAI would return to. */
  async function begin(origin: string) {
    const reply = await askAs(origin, { op: "signin_start", stay_signed_in: true });
    const query = new URL(String(reply.authorize_url)).searchParams;
    const address = `${query.get("redirect_uri")}?${new URLSearchParams({ code: "fixture-code", state: query.get("state")! })}`;
    return { attempt: String(reply.attempt), address };
  }

  it("keeps two pages with their own accounts apart: sign-in, renewal, files and sign-out", async () => {
    const first = getComfyUIBaseUrl();
    const [here, elsewhere] = [await folder({ ...STATS }), await folder({ ...STATS })];
    const later = storeOf(here.url);
    try {
      setComfyuiTarget(elsewhere.url);
      setComfyuiTarget(here.url);
      for (const own of [{}, null]) {
        // The page of the first ComfyUI is signed in, or signed out: neither changes.
        await save(own);
        const before = await store.read();
        const login = await begin(here.url);
        expect(await askAs(here.url, { op: "signin_complete", ...login })).toEqual({ ok: true });
        expect(await store.read()).toEqual(before);
        expect((await later.read()).grant?.access).toBe(NEW);
      }
      await save({ expires: clock + 9 * HOUR });
      const before = await store.read();
      for (const wait of [0, 2 * HOUR]) {
        clock += wait; // the second time the later one has to be renewed
        const asks = [here.url, here.url.replace("127.0.0.1", "localhost"), OWN, elsewhere.url].map((origin) => askAs(origin, { op: "status" }));
        expect((await Promise.all(asks)).map(({ signed_in }) => signed_in)).toEqual([true, true, true, false]);
      }
      expect(refreshes()).toEqual(["fixture-new-refresh"]);
      for (const [origin, access] of [[here.url, NEW], [OWN, "old"]]) {
        await askAs(origin, { op: "api", call: "collection.saveItem", input: {} });
        expect(seen.at(-1)!.auth).toBe(`Bearer ${access}`);
        expect(await (await fileCredentials(origin, 0, sessions)).signIn!()).toBe(access);
      }
      expect(await askAs(here.url, { op: "signout" })).toEqual({ ok: true });
      expect((await later.read()).grant).toBeUndefined();
      expect(await store.read()).toEqual(before);

      // And the reverse: the first page's sign-in and sign-out leave the later one alone.
      await askAs(here.url, { op: "signin_complete", ...(await begin(here.url)) });
      const kept = await later.read();
      await ask({ op: "signin_complete", ...(await start()) });
      await ask({ op: "signout" });
      expect(await later.read()).toEqual(kept);
      expect(await askAs(here.url, { op: "status" })).toMatchObject({ signed_in: true });
      expect(await ask({ op: "status" })).toMatchObject({ signed_in: false });
    } finally {
      later.close();
      setComfyuiTarget(first);
      await here.stop();
      await elsewhere.stop();
    }
  });

  it("leaves an open sign-in alone when another page starts, finishes or ends one", async () => {
    const first = getComfyUIBaseUrl();
    const served = await folder({ ...STATS });
    try {
      setComfyuiTarget(served.url);
      const mine = await start();
      const other = await begin(served.url);
      expect(await askAs(served.url, { op: "signin_cancel", attempt: mine.attempt })).toEqual({ ok: true });
      expect(await askAs(served.url, { op: "signin_complete", attempt: mine.attempt, address: mine.address })).toEqual(refusal("signin_failed"));
      expect(await askAs(served.url, { op: "status", attempt: mine.attempt })).toMatchObject({ pending: false });
      expect(await askAs(served.url, { op: "status", attempt: other.attempt })).toMatchObject({ pending: true });
      expect(await askAs(served.url, { op: "signout" })).toEqual({ ok: true });
      expect(seen).toEqual([]);
      expect(await ask({ op: "status", attempt: mine.attempt })).toMatchObject({ pending: true });
      expect((await fetch(mine.address)).status).toBe(200);
      await expect.poll(() => ask({ op: "status", attempt: mine.attempt })).toMatchObject({ signed_in: true, pending: false });
    } finally {
      setComfyuiTarget(first);
      await served.stop();
    }
  });

  it("says that the saved token is not for this page, only where that is so", async () => {
    const first = getComfyUIBaseUrl();
    const served = await folder({ ...STATS });
    const asked: Array<string | null> = [];
    const fetchImpl = (async (_url: string, init: RequestInit) => {
      asked.push(new Headers(init.headers).get("authorization"));
      return json({}, 401);
    }) as unknown as typeof fetch;
    const code = async (origin: string, token: string) =>
      (await answerCivitaiFileFrame({ cid: "f", version_id: 5 }, { token, ...(await fileCredentials(origin, 0, sessions)), fetchImpl })).code;
    try {
      setComfyuiTarget(served.url);
      expect(await code(served.url, "saved")).toBe("token_withheld");
      expect(await code(served.url, "")).toBe("no_token");
      expect(await code("http://localhost:3000", "saved")).toBe("no_token"); // learns nothing about a token
      expect(asked).toEqual([null, null, null]);
      expect(await code(OWN, "saved")).toBe("auth_required");
      expect(asked).toEqual([null, null, null, "Bearer saved", null]);
      // Signed in there: only the sign-in was refused. On the first page both were.
      const later = storeOf(served.url);
      await later.overwrite({ access: "theirs", expires: clock + HOUR });
      later.close();
      asked.length = 0;
      expect(await code(served.url, "saved")).toBe("signin_refused");
      expect(asked).toEqual(["Bearer theirs", null]);
      await save();
      expect(await code(OWN, "saved")).toBe("auth_required");
      expect(await code(OWN, "")).toBe("signin_refused");
    } finally {
      setComfyuiTarget(first);
      await served.stop();
    }
  });

  it("forgets a ComfyUI that is no longer at its port, but not one that is only slow", async () => {
    const first = getComfyUIBaseUrl();
    const served = await folder({ ...STATS });
    let at = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => at);
    try {
      setComfyuiTarget(served.url);
      expect(await askAs(served.url, { op: "status" })).toMatchObject({ ok: true });
      served.files["/system_stats"] = "<html>";
      expect(await askAs(served.url, { op: "status" })).toMatchObject({ ok: true }); // for some seconds
      at += 11_000;
      expect(await askAs(served.url, { op: "status" })).toEqual(refusal("other_comfyui"));
      served.files["/system_stats"] = STATS["/system_stats"];
      expect(await askAs(served.url, { op: "status" })).toMatchObject({ ok: true });
      at += 11_000;
      vi.spyOn(AbortSignal, "timeout").mockImplementationOnce(() => AbortSignal.abort());
      expect(await askAs(served.url, { op: "status" })).toMatchObject({ ok: true });
    } finally {
      setComfyuiTarget(first);
      await served.stop();
    }
  });

  it("asks a ComfyUI behind a login with that login", async () => {
    const first = getComfyUIBaseUrl();
    const served = await folder({ ...STATS, auth: "Bearer fixture-login" });
    try {
      setComfyuiTarget(served.url);
      expect(await askAs(served.url, { op: "status" })).toEqual(refusal("other_comfyui"));
      vi.stubEnv("COMFYUI_AUTH_TOKEN", "fixture-login");
      expect(await askAs(served.url, { op: "status" })).toMatchObject({ ok: true });
    } finally {
      vi.unstubAllEnvs();
      setComfyuiTarget(first);
      await served.stop();
    }
  });
});

describe("renewal", { timeout: 30_000 }, () => {
  it("ends a grant that was renewed while the person signed out", async () => {
    await save({ expires: clock - 1 });
    token = async () => { await ask({ op: "signout" }); return granted(); };
    expect(await ask({ op: "status" })).toMatchObject({ signed_in: false });
    expect(await saved()).toBeUndefined();
    expect(seen.filter(({ path }) => path === "/revoke").map(({ body }) => new URLSearchParams(body).get("token")))
      .toEqual(["one-use", "fixture-new-refresh"]);
  });

  it("renews an expiring sign-in once for many requests", async () => {
    await save({ expires: clock - 1 });
    const replies = await Promise.all(Array.from({ length: 12 }, () => ask({ op: "status" })));
    for (const reply of replies) expect(reply).toEqual({ ok: true, signed_in: true, refreshable: true });
    expect(refreshes()).toEqual(["one-use"]);
    expect(await saved()).toEqual({ access: NEW, refresh: "fixture-new-refresh", expires: clock + HOUR });
  });

  it("sends the refresh token once from two processes that share the store", async () => {
    await save({ expires: clock - 1 });
    token = async () => { await new Promise((ok) => setTimeout(ok, 50)); return granted(); };
    const other = service();
    const replies = await Promise.all([ask({ op: "status" }), ask({ op: "status" }, { sessions: other })]);
    for (const reply of replies) expect(reply).toMatchObject({ signed_in: true, refreshable: true });
    expect(refreshes()).toEqual(["one-use"]);
  });

  it("keeps others waiting while a renewal runs", async () => {
    await save({ expires: clock + 30_000 });
    let during: unknown;
    token = async () => { during = await store.read(); return granted(); };
    await ask({ op: "status" });
    expect(during).toMatchObject({ pendingUntil: clock + 32_000, grant: { access: "old" } });
  });

  it("keeps the sign-in when the renewal gets no answer or no clear one, and tries again", async () => {
    for (const reply of [
      () => new Error("reset"), () => json({}, 429), () => json({}, 500), () => new Response("<html>", { status: 502 }),
      () => json({ error: "temporarily_unavailable" }, 400), () => json({}, 400),
      () => new Response("<html>proxy</html>", { status: 401 }), () => new Response("<html>", { status: 200 }),
    ]) {
      seen = [];
      token = reply;
      await save({ expires: clock - 1 });
      const stored = await saved();
      for (let i = 0; i < 3; i++) expect(await ask({ op: "status" })).toEqual(refusal("unreachable", true));
      expect(refreshes()).toHaveLength(1); // not again at once
      expect(await call("reaction.toggle")).toEqual(refusal("unreachable", true));
      expect(paths()).not.toContain("reaction.toggle");
      expect(await saved()).toEqual(stored);
      clock += 5_001;
      token = () => granted();
      expect(await ask({ op: "status" })).toEqual({ ok: true, signed_in: true, refreshable: true });
      expect(refreshes()).toEqual(["one-use", "one-use"]);
    }
  });

  it("goes on with an access token that is still valid meanwhile", async () => {
    token = () => new Error("reset");
    await save({ expires: clock + 45_000 });
    for (let i = 0; i < 2; i++) expect(await ask({ op: "status" })).toEqual({ ok: true, signed_in: true, refreshable: true });
    expect(refreshes()).toHaveLength(1);
    clock += 45_000;
    expect(await ask({ op: "status" })).toEqual(refusal("unreachable", true));
    expect((await saved())?.refresh).toBe("one-use");
  });

  it("clears the sign-in when CivitAI itself declines the renewal", async () => {
    for (const [status, error] of [[400, "invalid_grant"], [401, "invalid_client"]] as const) {
      token = () => json({ error }, status);
      await save({ expires: clock + 45_000 });
      expect(await ask({ op: "status" })).toMatchObject({ signed_in: false });
      expect(await saved()).toBeUndefined();
    }
  });

  it("stays signed out after a sign-out during a renewal, also from another process", async () => {
    for (const by of [sessions, service()]) {
      let release = (): void => undefined;
      token = () => new Promise((ok) => { release = () => ok(granted()); });
      await save({ expires: clock - 1 });
      const before = seen.length;
      const asking = ask({ op: "status" });
      await expect.poll(() => seen.length).toBe(before + 1);
      expect(await ask({ op: "signout" }, { sessions: by })).toEqual({ ok: true });
      release();
      expect(await asking).toMatchObject({ signed_in: false });
      expect(await saved()).toBeUndefined();
    }
  });
});

describe("api calls", { timeout: 30_000 }, () => {
  const denied = (code = -32003, status = 403) => json({
    error: { json: { code, data: { code: "FORBIDDEN" }, message: "Your API key does not have the required scope for this action" } },
  }, status);

  it("asks the fixed addresses, with the sign-in only where it belongs", async () => {
    await save();
    userinfo = () => json({ email: "private@example.com" });
    const input = { json: { q: "a&b=ü" } };
    const query = `?input=${encodeURIComponent(JSON.stringify(input))}`;
    for (const [name, method, auth] of [
      ["semanticImageSearch.search", "GET", "Bearer old"], ["image.getGenerationData", "GET", "Bearer old"],
      ["collection.getAllUser", "GET", "Bearer old"], ["image.getInfinite", "GET", "Bearer old"],
      ["leaderboard.getLeaderboard", "GET", null],
      ["reaction.toggle", "POST", "Bearer old"], ["collection.saveItem", "POST", "Bearer old"], ["collection.upsert", "POST", "Bearer old"],
    ] as const) {
      expect(await call(name, input)).toEqual({ ok: true, status: 200, body: '{"ok":true}' });
      const sent = seen.at(-1)!;
      expect([sent.url, sent.method, sent.auth, sent.redirect]).toEqual([API + name + (method === "GET" ? query : ""), method, auth, "manual"]);
      expect(sent.body).toBe(method === "POST" ? JSON.stringify(input) : "");
      expect(sent.headers.get("user-agent")).toMatch(/^Mozilla\/5\.0 .*Chrome/);
      expect(sent.headers.get("referer")).toBe("https://civitai.red/");
    }
  });

  it.each([
    { op: "nope" }, {}, { op: "signin_start" }, { op: "signin_start", stay_signed_in: 1 }, { op: "signin_cancel" },
    { op: "signin_complete", attempt: "a" }, { op: "signin_complete", address: "a" }, { op: "status", attempt: 1 },
    { op: "api", input: {} }, { op: "api", call: "user.delete", input: {} }, { op: "api", call: "toString", input: {} },
    { op: "api", call: ["reaction.toggle"], input: {} }, { op: "api", call: "reaction.toggle" },
    { op: "api", call: "reaction.toggle", input: [] }, { op: "api", call: "reaction.toggle", input: "{}" },
    { op: "api", call: "https://example.org/", input: {}, url: "https://example.org/" },
  ])("refuses %j", async (frame) => {
    expect(await ask(frame)).toEqual(refusal("bad_request"));
    expect(seen).toEqual([]);
  });

  it("gives CivitAI's own answer back whatever its status", async () => {
    for (const [status, body] of [[400, '{"error":"x"}'], [404, ""], [500, "<html>down</html>"], [200, "ü"]] as const) {
      api = () => new Response(body, { status });
      expect(await call("collection.getAllUser")).toEqual({ ok: true, status, body });
    }
  });

  it("refuses an answer over the limit, and does not cut it", async () => {
    api = () => new Response("x".repeat(100));
    expect(await call("collection.getAllUser", {}, { maxBodyBytes: 100 })).toMatchObject({ body: "x".repeat(100) });
    expect(await call("collection.getAllUser", {}, { maxBodyBytes: 99 })).toEqual(refusal("too_large"));
  });

  it("does not follow a redirect", async () => {
    await save({ refresh: undefined });
    api = () => new Response(null, { status: 307, headers: { location: "https://example.org/" } });
    expect(await call("collection.getAllUser")).toEqual(refusal("redirected"));
    expect(await call("collection.upsert")).toEqual(refusal("redirected"));
    expect(seen).toHaveLength(2);
  });

  it("tries a read three times on 429, 503 or no answer", async () => {
    const replies: Reply[] = [json({}, 429), json({}, 503), json({ ok: 1 })];
    api = () => replies.shift()!;
    expect(await call("collection.getAllUser")).toMatchObject({ status: 200 });
    api = () => json({}, 503);
    expect(await call("collection.getAllUser")).toMatchObject({ ok: true, status: 503 });
    api = () => new Error("fixture-socket");
    expect(await call("collection.getAllUser")).toEqual(refusal("unreachable", true));
    expect(seen).toHaveLength(9);
  });

  it("answers before the panel gives up, and starts no write after that", async () => {
    api = async () => { await new Promise((ok) => setTimeout(ok, 60)); return json({}); };
    expect(await call("collection.getAllUser", {}, { deadlineMs: 30 })).toEqual(refusal("unreachable", true));
    await save({ expires: clock - 1 });
    token = async () => { await new Promise((ok) => setTimeout(ok, 60)); return granted(); };
    expect(await call("collection.upsert", {}, { deadlineMs: 30 })).toEqual(refusal("unreachable", true));
    expect(paths()).not.toContain("collection.upsert");
    expect((await saved())?.access).toBe(NEW); // the renewal itself was not cut off
  });

  it("sends no write without a sign-in", async () => {
    for (const name of ["reaction.toggle", "collection.saveItem", "collection.upsert"]) {
      expect(await call(name)).toEqual(refusal("not_signed_in"));
    }
    expect(seen).toEqual([]);
  });

  it("never repeats a write", async () => {
    userinfo = () => json({});
    for (const name of ["reaction.toggle", "collection.saveItem"]) {
      for (const status of [401, 403, 429, 503, 0]) {
        await save();
        seen = [];
        api = () => status ? denied(-32003, status) : new Error("reset");
        expect(await call(name)).toMatchObject(status ? { ok: true, status } : refusal("not_confirmed"));
        expect(paths().filter((path) => path === name)).toHaveLength(1);
      }
    }
    expect(refreshes()).toEqual([]);
  });

  describe("likes", () => {
    beforeEach(() => { api = ({ auth }) => json({}, auth === `Bearer ${NEW}` ? 200 : 401); });

    it("checks the grant first, and renews a rejected one before the only write", async () => {
      await save();
      const replies = await Promise.all([1, 2, 3, 4].map((id) => call("reaction.toggle", { json: { id } })));
      expect(replies.map((reply) => reply.status)).toEqual([200, 200, 200, 200]);
      expect(refreshes()).toEqual(["one-use"]);
      const likes = seen.filter((request) => request.path === "reaction.toggle");
      expect(likes.map((request) => request.auth)).toEqual(Array(4).fill(`Bearer ${NEW}`));
      expect(new Set(likes.map((request) => request.body)).size).toBe(4);
    });

    it("signs out a rejected grant that cannot be renewed, without an anonymous write", async () => {
      await save({ refresh: undefined });
      expect(await call("reaction.toggle")).toEqual(refusal("not_signed_in"));
      expect(await saved()).toBeUndefined();
      await save();
      token = () => json({ error: "invalid_grant" }, 400);
      expect(await call("reaction.toggle")).toEqual(refusal("not_signed_in"));
      expect(await ask({ op: "status" })).toMatchObject({ signed_in: false });
      expect(refreshes()).toHaveLength(1);
      expect(paths()).not.toContain("reaction.toggle");
    });

    it("keeps the sign-in when the issuer's answer proves nothing", async () => {
      for (const reply of [
        () => json({ error: "unknown" }, 401), () => json({}, 403), () => json({}, 503), () => new Error("reset"),
        () => new Response(null, { status: 307, headers: { location: "/x" } }),
        () => new Response('{"error":"invalid_token"}', { status: 401, headers: { "content-type": "text/html" } }),
        () => json({ error: "invalid_token", detail: "x".repeat(4096) }, 401),
      ]) {
        await save();
        userinfo = reply;
        expect(await call("reaction.toggle")).toMatchObject({ status: 401 });
        expect(await ask({ op: "status" })).toMatchObject({ signed_in: true, refreshable: true });
      }
      expect(refreshes()).toEqual([]);
    });
  });

  it("asks the issuer at the next status after a write was refused, for that grant only", async () => {
    api = () => json({}, 401);
    await save();
    expect(await call("collection.saveItem")).toMatchObject({ status: 401 });
    expect(paths()).toEqual(["collection.saveItem"]);
    expect(await ask({ op: "status" })).toMatchObject({ signed_in: true });
    expect(refreshes()).toEqual(["one-use"]);

    await save({ refresh: undefined });
    await call("collection.saveItem");
    expect(await ask({ op: "status" })).toMatchObject({ signed_in: false });

    await save();
    await call("collection.saveItem");
    await save({ access: "other-account" });
    seen = [];
    expect(await ask({ op: "status" })).toMatchObject({ signed_in: true });
    expect(seen).toEqual([]);
  });

  describe("generation data", () => {
    const GEN = "image.getGenerationData";
    let accepts: string | undefined;
    beforeEach(() => {
      accepts = `Bearer ${NEW}`;
      api = ({ auth }) => json({}, auth === accepts ? 200 : 401);
    });
    const reads = () => seen.filter((request) => request.path === GEN).map((request) => request.auth);

    it("renews once and retries once, also for parallel reads", async () => {
      await save();
      const replies = await Promise.all([1, 2, 3].map(() => call(GEN)));
      expect(replies.map((reply) => reply.status)).toEqual([200, 200, 200]);
      expect(refreshes()).toEqual(["one-use"]);
      expect(reads().sort()).toEqual([...Array(3).fill(`Bearer ${NEW}`), ...Array(3).fill("Bearer old")]);
    });

    it("stops at two reads", async () => {
      accepts = undefined;
      await save();
      expect(await call(GEN)).toMatchObject({ status: 401 });
      expect(reads()).toEqual(["Bearer old", `Bearer ${NEW}`]);
    });

    it("never retries signed out, nor renews a grant the issuer accepts", async () => {
      await save({ refresh: undefined });
      expect(await call(GEN)).toMatchObject({ status: 401 });
      await save();
      userinfo = () => json({});
      expect(await call(GEN)).toMatchObject({ status: 401 });
      expect(reads()).toEqual(["Bearer old", "Bearer old"]);
      expect(refreshes()).toEqual([]);
    });

    it("does not retry when the renewal got no answer", async () => {
      await save();
      token = () => new Error("reset");
      expect(await call(GEN)).toEqual(refusal("unreachable", true));
      expect(await ask({ op: "status" })).toEqual(refusal("unreachable", true));
      expect([reads().length, refreshes().length]).toEqual([1, 1]);
      expect((await saved())?.refresh).toBe("one-use");
    });

    it.each([["another account signs in", { access: NEW }], ["the user signs out", null]])(
      "does not finish with another sign-in when %s meanwhile", async (_, next) => {
        await save();
        api = async () => { await save(next); return json({}, 401); };
        expect(await call(GEN)).toMatchObject({ status: 401 });
        expect(paths()).toEqual([GEN]);
      });
  });

  describe("search", () => {
    const SEARCH = "semanticImageSearch.search";
    const auths = () => seen.map((request) => request.auth);
    beforeEach(() => save({ refresh: undefined }));

    it("asks once more signed out when the sign-in lacks the scope", async () => {
      const replies: Reply[] = [json({}, 429), json({}, 503), denied(), json({ public: 1 })];
      api = () => replies.shift()!;
      expect(await call(SEARCH)).toMatchObject({ status: 200, body: '{"public":1}' });
      expect(auths()).toEqual(["Bearer old", "Bearer old", "Bearer old", null]);
    });

    it("asks signed out at most once", async () => {
      for (const second of [denied(), json({}, 503), new Error("reset")]) {
        seen = [];
        const replies: Reply[] = [denied(), second];
        api = () => replies.shift()!;
        expect(await call(SEARCH)).toMatchObject(second instanceof Response ? { status: second.status } : refusal("unreachable", true));
        expect(auths()).toEqual(["Bearer old", null]);
      }
    });

    it("does so for no other answer and no other call", async () => {
      for (const [name, reply] of [
        [SEARCH, json({ error: "other" }, 403)], [SEARCH, denied(-32001)], [SEARCH, denied(-32003, 401)],
        ["collection.getAllUser", denied()], ["image.getGenerationData", denied()],
      ] as const) {
        seen = [];
        api = () => reply;
        expect(await call(name)).toMatchObject({ status: reply.status });
        expect(auths()).toEqual(["Bearer old"]);
      }
    });
  });
});

describe("with CivitAI switched off", () => {
  it("contacts nothing, but still signs out and cancels", async () => {
    await save({ expires: clock - 1 });
    const { attempt, address } = await start();
    process.env.CIVITAI_ENABLED = "0";
    for (const frame of [
      { op: "status" }, { op: "signin_start", stay_signed_in: true }, { op: "signin_complete", attempt, address },
      { op: "api", call: "leaderboard.getLeaderboard", input: {} }, { op: "api", call: "reaction.toggle", input: {} },
    ]) expect(await ask(frame)).toEqual(refusal("disabled"));
    expect(await ask({ op: "signin_cancel", attempt })).toEqual({ ok: true });
    expect(await ask({ op: "signout" })).toEqual({ ok: true });
    expect(await saved()).toBeUndefined();
    expect(seen).toEqual([]);
  });
});

describe("the bridge's handler", () => {
  let bridge: UiBridge;
  let port: number;
  const sockets: WebSocket[] = [];
  let others: string[];

  beforeEach(async () => {
    others = [];
    for (let attempt = 0; ; attempt++) {
      const free = createServer();
      await new Promise<void>((ok) => free.listen(0, "127.0.0.1", ok));
      port = (free.address() as AddressInfo).port;
      await new Promise((ok) => free.close(ok));
      bridge = new UiBridge(port);
      bridge.start();
      if (await bridge.whenReady()) break;
      await bridge.stop();
      if (attempt > 4) throw new Error("no free port");
    }
    bridge.onPanelMessage = (event) => {
      if (event.type === "civitai_request" && event.tab_id) {
        void handleCivitaiRequestFrame(bridge.asker(event)!, event.tab_id, event as Record<string, unknown>, { sessions, originWaitMs: 0 });
      } else others.push(event.type);
    };
  });
  afterEach(async () => {
    for (const socket of sockets.splice(0)) socket.close();
    await bridge.stop();
  });

  async function tab(id: string, origin = OWN) {
    const socket = new WebSocket(`ws://127.0.0.1:${port}`, { origin });
    sockets.push(socket);
    const got: Array<Record<string, unknown>> = [];
    socket.on("message", (data) => {
      const message = JSON.parse(String(data));
      if (String(message.type).startsWith("civitai_")) got.push(message);
    });
    await new Promise((ok, no) => socket.once("open", ok).once("error", no));
    socket.send(JSON.stringify({ type: "hello", tab_id: id, title: id }));
    await expect.poll(() => bridge.tabs().some((known) => known.tab_id === id)).toBe(true);
    return { got, send: (frame: object) => socket.send(JSON.stringify({ tab_id: id, ...frame })) };
  }

  it("sends the receipt before the work is done, and both only to the tab that asked", async () => {
    let release = (): void => undefined;
    api = () => new Promise((ok) => { release = () => ok(json({ ok: true })); });
    const asking = await tab("tab-a");
    const other = await tab("tab-b");
    asking.send({ type: "civitai_request", op: "status" }); // no cid: ignored
    asking.send({ type: "civitai_request", cid: "x1", op: "api", call: "leaderboard.getLeaderboard", input: {} });
    await expect.poll(() => seen.length).toBe(1);
    await expect.poll(() => asking.got).toEqual([{ type: "civitai_request_ack", cid: "x1" }]);
    release();
    await expect.poll(() => asking.got.length).toBe(2);
    expect(asking.got[1]).toEqual({ type: "civitai_request_result", cid: "x1", ok: true, status: 200, body: '{"ok":true}' });
    expect(other.got).toEqual([]);
  });

  it("goes by the connection that asked, also when it mirrors another tab", async () => {
    await save();
    const own = await tab("tab-a");
    const viewer = await tab("tab-b", "http://localhost:3000");
    viewer.send({ type: "attach_tab", target_tab_id: "tab-a", tab_id: "tab-b" });
    await new Promise((ok) => setTimeout(ok, 100));
    for (const [cid, frame] of [["v1", { op: "status" }], ["v2", { op: "signout" }]] as const) {
      viewer.send({ type: "civitai_request", cid, ...frame });
      viewer.send({ type: "civitai_request", cid: `${cid}-a`, ...frame, tab_id: "tab-a" });
    }
    await expect.poll(() => viewer.got.filter((m) => m.type === "civitai_request_result").length).toBe(4);
    for (const reply of viewer.got.filter((m) => m.type === "civitai_request_result")) {
      expect(reply).toMatchObject({ ok: false, code: "other_comfyui" });
    }
    own.send({ type: "civitai_request", cid: "o1", op: "status" });
    await expect.poll(() => own.got.length).toBe(2);
    expect(own.got[1]).toMatchObject({ cid: "o1", ok: true, signed_in: true });
    expect(viewer.got.some((m) => m.cid === "o1")).toBe(false); // the answer is not mirrored
  });

  it("leaves an older panel's frames to their own handlers", async () => {
    const old = await tab("tab-a");
    for (const type of ["civitai_return", "civitai_return_stop", "civitai_file"]) old.send({ type, cid: "o1" });
    await expect.poll(() => others.filter((type) => type.startsWith("civitai_")))
      .toEqual(["civitai_return", "civitai_return_stop", "civitai_file"]);
    expect(old.got).toEqual([]);
  });

  it("SOURCE: the orchestrator gives the request to this handler, and keeps the older frames", () => {
    const source = readFileSync(new URL("../../orchestrator/index.ts", import.meta.url), "utf8");
    const generic = source.indexOf('if (event.type !== "user_message" || !event.tab_id) {');
    const at = source.indexOf('if (event.type === "civitai_request" && event.tab_id) {');
    expect(at).toBeGreaterThan(-1);
    expect(generic).toBeGreaterThan(at); // everything after this line is dropped
    expect(source.slice(at, generic)).toContain(
      "trackWork(() => handleCivitaiRequestFrame(asker, tabId, event as CivitaiRequestFrame))",
    );
    for (const type of ["civitai_return", "civitai_return_stop", "civitai_file"]) {
      expect(source.indexOf(`if (event.type === "${type}"`)).toBeGreaterThan(-1);
    }
  });
});
