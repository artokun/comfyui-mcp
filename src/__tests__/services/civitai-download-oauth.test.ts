import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DownloadGrantStore } from "../../services/civitai-download-store.js";
import { CivitaiDownloader, assertDownloadEndpoint } from "../../services/civitai-download-oauth.js";
import { resolveCivitaiModelVersion } from "../../services/civitai-resolver.js";

let home: string;
let store: DownloadGrantStore;
const client = "dedicated-native-client";
const now = 9_000_000;
const access = randomBytes(20).toString("hex");
const refresh = randomBytes(20).toString("hex");
const hub = "https://auth.civitai.com/api/auth/oauth";
const granted = {
  access_token: access, refresh_token: refresh, expires_in: 3600, scope: ["5"], token_type: "Bearer",
};
let auth: URL;
async function browser(url: string) {
  auth = new URL(url);
  const dest = new URL(auth.searchParams.get("redirect_uri")!);
  dest.searchParams.set("state", auth.searchParams.get("state")!);
  dest.searchParams.set("code", "single-use-code");
  await fetch(dest);
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "civitai-local-"));
  store = new DownloadGrantStore(home, client, "local1");
});
afterEach(() => {
  store.close();
  rmSync(home, { recursive: true, force: true });
  vi.unstubAllGlobals();
});

describe("download-only Civitai sign-in (#3026)", { timeout: 30000 }, () => {
  it("uses loopback S256, a dedicated public client and read-only scopes, then revokes by POST", async () => {
    const issuer = vi.fn(async (target: unknown) =>
      target === hub + "/token" ? Response.json(granted) : new Response(null));
    const service = new CivitaiDownloader(store, client, { openBrowser: browser, fetch: issuer, now: () => now });
    expect(await service.login()).toMatch(/renewal is enabled/);
    expect(auth.origin + auth.pathname).toBe(hub + "/authorize");
    expect(auth.searchParams.get("scope")).toBe("5 offline_access");
    expect(auth.searchParams.get("client_id")).toBe(client);
    const redirect = auth.searchParams.get("redirect_uri");
    expect(redirect).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/civitai\/download\/callback$/);
    const [endpoint, init] = issuer.mock.calls[0] as unknown as [string, RequestInit];
    expect(endpoint).toBe(hub + "/token");
    expect(init.redirect).toBe("error");
    const data = new URLSearchParams(String(init.body));
    expect(data.get("redirect_uri")).toBe(redirect);
    expect(data.get("code")).toBe("single-use-code");
    expect(data.get("client_secret")).toBeNull();
    expect(auth.searchParams.get("code_challenge_method")).toBe("S256");
    expect(createHash("sha256").update(data.get("code_verifier")!).digest("base64url"))
      .toBe(auth.searchParams.get("code_challenge"));
    expect(await service.access()).toBe(access);
    const status = await service.status();
    for (const field of [auth.href, status]) {
      expect(field).not.toContain(access);
      expect(field).not.toContain(refresh);
    }
    expect(status).toContain("renewal enabled");
    const dir = join(home, ".comfyui-mcp", "civitai-downloader");
    const file = join(dir, readdirSync(dir)[0]);
    if (process.platform === "win32") {
      expect(readFileSync(file).includes(access)).toBe(false);
      expect(readFileSync(file).includes(refresh)).toBe(false);
    } else {
      expect(statSync(dir).mode & 0o777).toBe(0o700);
      expect(statSync(file).mode & 0o777).toBe(0o600);
    }
    expect(await service.logout(true)).toMatch(/received/);
    expect(issuer).toHaveBeenLastCalledWith(hub + "/revoke", expect.objectContaining({
      method: "POST", redirect: "error", body: "client_id=" + client + "&token=" + refresh,
    }));
    expect(await service.access()).toBeUndefined();
    expect(readFileSync(file).includes(refresh)).toBe(false);
  });

  it.each([{ mask: "917537" }, { mask: 13 }, { mask: "4" }, { mask: ["5", "8"] }, { mask: undefined }])(
    "rejects missing, partial or broader grants ($mask)", async ({ mask }) => {
      const service = new CivitaiDownloader(store, client, {
        openBrowser: browser, fetch: async () => Response.json({ ...granted, scope: mask }),
      });
      await expect(service.login()).rejects.toThrow(/exactly/);
      expect(await service.access()).toBeUndefined();
    },
  );

  it("allows an access-only response, without promising renewal or replaying the code", async () => {
    let clock = now;
    const issuer = vi.fn(async () => Response.json({ ...granted, scope: "5", refresh_token: undefined }));
    const service = new CivitaiDownloader(store, client, {
      now: () => clock, openBrowser: browser, fetch: issuer,
    });
    expect(await service.login()).toContain("until expiry");
    expect(await service.access()).toBe(access);
    clock += 3600_000;
    await expect(service.access()).rejects.toThrow(/login/);
    expect(issuer).toHaveBeenCalledTimes(1);
    expect(await service.logout(true)).toMatch(/received/);
    expect(issuer).toHaveBeenLastCalledWith(hub + "/revoke", expect.objectContaining({
      body: "client_id=" + client + "&token=" + access,
    }));
  });

  it("shares a single rotation across independent database connections, never across clients or instances", async () => {
    await store.replace(0, { access: "old", refresh: "one-use", expires: now - 1 });
    const issuer = vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 70));
      return Response.json({ ...granted, scope: "5" });
    });
    const other = new DownloadGrantStore(home, client, "local1");
    const second = new DownloadGrantStore(home, client, "local2");
    const foreign = new DownloadGrantStore(home, "different-client", "local1");
    try {
      const deps = { now: () => now, fetch: issuer };
      const a = new CivitaiDownloader(store, client, deps);
      const b = new CivitaiDownloader(other, client, deps);
      expect(await Promise.all([a.access(), b.access()])).toEqual([access, access]);
      expect(issuer).toHaveBeenCalledTimes(1);
      expect(issuer).toHaveBeenCalledWith(hub + "/token", expect.objectContaining({
        redirect: "error", method: "POST",
        body: "client_id=" + client + "&grant_type=refresh_token&refresh_token=one-use",
      }));
      expect((await other.read()).grant?.refresh).toBe(refresh);
      expect((await second.read()).grant).toBeUndefined();
      expect((await foreign.read()).grant).toBeUndefined();
    } finally {
      other.close();
      second.close();
      foreign.close();
    }
  });

  it.each(["dropped", "broader", "replayed", "bad-response"])(
    "retires a rotating token before a %s response and never retries it", async (failure) => {
      await store.replace(0, { access: "old", refresh: "one-use", expires: now - 1 });
      const issuer = vi.fn(async () => {
        if (failure === "dropped") throw new Error("request lost " + refresh);
        if (failure === "broader") return Response.json({ ...granted, scope: ["13"] });
        if (failure === "replayed") return Response.json({ ...granted, refresh_token: "one-use" });
        return new Response(refresh, { status: 503 });
      });
      const service = new CivitaiDownloader(store, client, { now: () => now, fetch: issuer });
      for (let i = 0; i < 2; i++) {
        await expect(service.access()).rejects.toThrow(/^Civitai download sign-in expired.*again\.$/);
      }
      expect((await store.read()).grant).toBeUndefined();
      expect(issuer).toHaveBeenCalledTimes(1);
    },
  );

  it("does not resurrect a session if logout wins while the browser is open", async () => {
    const service = new CivitaiDownloader(store, client, {
      fetch: async () => Response.json(granted),
      openBrowser: async (url) => {
        await service.logout(true);
        await browser(url);
      },
    });
    await expect(service.login()).rejects.toThrow(/changed during sign-in/);
    expect(await service.access()).toBeUndefined();
  });

  it("clears the local grant even when the issuer cannot confirm revocation", async () => {
    await store.replace(0, { access, refresh, expires: now + 60000 });
    const service = new CivitaiDownloader(store, client, {
      fetch: async () => { throw new Error("request lost " + refresh); },
    });
    await expect(service.logout(true)).rejects.toThrow(/^Signed out locally\. Revoke this app.*disconnecting\.$/);
    expect(await service.access()).toBeUndefined();
  });

  it("sends model metadata credentials to the fixed API only and never echoes an error body", async () => {
    const request = vi.fn(async () => new Response(access, { status: 401, statusText: refresh }));
    vi.stubGlobal("fetch", request);
    const err = await resolveCivitaiModelVersion(123, access).catch((e) => e);
    expect(err.message).toContain("401");
    expect(err.message + JSON.stringify(err)).not.toContain(access);
    expect(err.message + JSON.stringify(err)).not.toContain(refresh);
    expect(request).toHaveBeenCalledWith("https://civitai.com/api/v1/model-versions/123", expect.objectContaining({
      headers: { Authorization: "Bearer " + access }, redirect: "error",
    }));
  });

  it("pins the file endpoint to the selected version and excludes credential-bearing URLs", () => {
    const route = "/api/download/models/123";
    const good = "https://civitai.com" + route;
    assertDownloadEndpoint(good + "?type=Model&format=SafeTensor&fp=fp16", 123);
    for (const url of [
      "https://civitai.com.example.com" + route, "http://civitai.com" + route,
      "https://civitai.com:1234" + route, "https://civitai.com/api/trpc/reaction.toggle",
      "https://someone@civitai.com" + route, "https://cdn.civitai.com" + route,
      good + "?token=x", good + "4", good + "#invalid", "invalid",
    ]) expect(() => assertDownloadEndpoint(url, 123)).toThrow(/unexpected/);
  });
});
