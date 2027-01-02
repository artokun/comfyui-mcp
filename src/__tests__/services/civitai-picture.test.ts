import { afterEach, describe, expect, it, vi } from "vitest";
import { civitaiPictureUrl, fetchCivitaiPicture } from "../../services/civitai-picture.js";

const BASE = "https://image.civitai.com/xG1nkqKTMzGDvpLrqFT7WA";
const URL_ = `${BASE}/7e831eea-50e7/anim=false,width=450/x.jpeg`;
const STORED = "https://blobs-b2.civitai.com/file/blobs-managed-public/A.jpg";
const R2 = "https://civitai-delivery-worker-prod.5ac0637cfd0766c97916cefa3764fbdf.r2.cloudflarestorage.com/A?X-Amz-Signature=f";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

const picture = (length: number | null = 4, type = "image/jpeg") => new Response(new Uint8Array(4), {
  headers: { "content-type": type, ...(length === null ? {} : { "content-length": String(length) }) },
});
const to = (location: string) => new Response(null, { status: 301, headers: { location } });

async function get(replies: Response[], resolvesPublic = async (_host: string): Promise<void> => undefined) {
  const asked: string[] = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    expect(init.redirect).toBe("manual");
    expect(new Headers(init.headers).has("authorization")).toBe(false);
    asked.push(url);
    return replies.shift() ?? to(STORED);
  });
  const bytes = await fetchCivitaiPicture(URL_, { maxBytes: 4, timeoutMs: 5_000, resolvesPublic });
  return { length: bytes?.length, asked };
}

describe("a sample picture from CivitAI", () => {
  it("is asked for only at the picture server's own address", () => {
    expect(civitaiPictureUrl(URL_)).toBe(URL_);
    for (const raw of [
      "", "/comfyui_mcp_panel/civitai/media?uuid=a", URL_.replace("https", "http"), URL_.replace("civitai.com", "civitai.com.example.org"),
      URL_.replace("image.", "user@image."), URL_.replace(".com/", ".com:444/"), URL_.replace("xG1", "xG2"), `${URL_}?a=1`, `${URL_}#a`, ` ${URL_}`, `${URL_}\n`,
      `${BASE}/../a/x.jpeg`, `${BASE}/a/b/c/x.jpeg`, `${BASE}/a/%2e%2e/x.jpeg`, `${BASE}/a/width=450/y.jpeg`,
      `${BASE}/a/width=450/x.svg`, `${BASE}/a/width=450/x.mp4`, `${BASE}/${"a".repeat(129)}/w/x.jpeg`,
    ]) expect(civitaiPictureUrl(raw), raw).toBeUndefined();
  });

  it("is followed to CivitAI's storage", async () => {
    for (const next of [STORED, R2, "https://f001.backblazeb2.com/A", "https://civitai.red/A"]) {
      expect(await get([to(next), picture()])).toEqual({ length: 4, asked: [URL_, next] });
    }
  });

  it("is followed nowhere else", async () => {
    for (const next of [
      STORED.replace("https", "http"), "https://example.org/A", "https://civitai.com.example.org/A", "https://evilcivitai.com/A",
      "https://127.0.0.1/A", "https://abc.r2.cloudflarestorage.com/A", "https://civitai-delivery-worker-prod.abc.r2.cloudflarestorage.com/A", R2.replace(".com", ".com.example.org"),
      STORED.replace(".com/", ".com:8443/"), "file:///etc/hosts",
    ]) expect(await get([to(next), picture()]), next).toEqual({ length: undefined, asked: [URL_] });
    await expect(get([to(STORED)], async () => { throw new Error("private"); })).rejects.toThrow("private");
    expect((await get([])).asked).toHaveLength(4);
  });

  it("must be a picture within the limit, whether its length is stated or not", async () => {
    expect((await get([picture(null)])).length).toBe(4);
    for (const reply of [
      picture(5), new Response(new Uint8Array(5), { headers: { "content-type": "image/png" } }),
      picture(4, "video/mp4"), picture(4, "text/html"), new Response(null, { status: 404 }),
    ]) expect((await get([reply])).length).toBeUndefined();
  });

  it("is not asked for when CivitAI is switched off", async () => {
    vi.stubEnv("CIVITAI_ENABLED", "0");
    expect((await get([picture()])).asked).toEqual([]);
  });
});
