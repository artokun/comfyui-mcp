import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";

// The credential store is stood in for by a plain object, so a test controls
// exactly which (fake) token is "saved".
vi.mock("../../config.js", () => ({
  config: { civitaiApiToken: undefined as string | undefined },
}));
// Only the CivitAI kill switch is read from the resolver; mocking it keeps the
// resolver's own (large) import graph out of this test.
vi.mock("../../services/model-resolver.js", () => ({
  civitaiDisabled: () => process.env.CIVITAI_ENABLED === "0",
  CIVITAI_DISABLED_MESSAGE: "Civitai access is disabled by config (CIVITAI_ENABLED=0)",
}));
// Signed out, and no look at this computer's own store, unless a test passes a sign-in.
vi.mock("../../services/civitai-panel-session.js", () => ({
  CIVITAI_HEADERS: { "User-Agent": "Mozilla/5.0 fixture", Referer: "https://civitai.red/" },
  civitaiPanel: { access: async () => undefined },
}));

import { config } from "../../config.js";
import {
  answerCivitaiFileFrame,
  civitaiFileAck,
  CivitaiVersionFileError,
  fetchCivitaiVersionFile,
} from "../../services/civitai-version-file.js";

const ZIP = Buffer.from("PK\x03\x04 a workflow", "latin1");
/** Obviously fake, and distinctive enough that any leak is findable by search. */
const FAKE_TOKEN = "fake-civitai-token-0123456789abcdef";
const SIGNED_CDN =
  "https://delivery.example-storage.com/1/workflow.zip?X-Amz-Signature=fakesignature0001";

interface SeenRequest {
  url: string;
  headers: Record<string, string>;
  redirect?: string;
}

function recorder(responses: Array<Response | Error>) {
  const seen: SeenRequest[] = [];
  const fetchImpl = (async (input: unknown, init?: RequestInit) => {
    seen.push({
      url: String(input),
      headers: { ...((init?.headers as Record<string, string>) ?? {}) },
      redirect: init?.redirect,
    });
    const next = responses.shift();
    if (!next) throw new Error("no response queued");
    if (next instanceof Error) throw next;
    return next;
  }) as unknown as typeof fetch;
  return { seen, fetchImpl };
}

const redirectTo = (location: string, status = 307): Response =>
  new Response(null, { status, headers: { location } });
const file = (bytes: Uint8Array, headers: Record<string, string> = {}): Response =>
  new Response(bytes, { status: 200, headers: { "content-type": "application/zip", ...headers } });
const publicHost = async (): Promise<void> => undefined;

/** Everything a caller could show or log about a failure. */
function everythingSaid(err: unknown): string {
  const e = err as CivitaiVersionFileError;
  return `${e.name} ${e.message} ${e.code} ${e.status} ${String(e.stack)}`;
}

beforeEach(() => {
  config.civitaiApiToken = undefined;
  delete process.env.CIVITAI_ENABLED;
});
afterEach(() => {
  delete process.env.CIVITAI_ENABLED;
});

describe("fetchCivitaiVersionFile", () => {
  it("sends the saved token as a bearer header to CivitAI, never in the URL", async () => {
    config.civitaiApiToken = FAKE_TOKEN;
    const { seen, fetchImpl } = recorder([file(ZIP)]);

    const bytes = await fetchCivitaiVersionFile(
      { versionId: 4242, type: "Training Data", format: "Other" },
      { fetchImpl, resolvesPublic: publicHost },
    );

    expect(bytes.equals(ZIP)).toBe(true);
    expect(seen).toHaveLength(1);
    expect(seen[0].url).toBe(
      "https://civitai.com/api/download/models/4242?type=Training+Data&format=Other",
    );
    expect(seen[0].headers).toEqual({ Authorization: `Bearer ${FAKE_TOKEN}` });
    expect(seen[0].url).not.toContain(FAKE_TOKEN);
    // Redirects are followed by hand, so the credential can be dropped on the hop.
    expect(seen[0].redirect).toBe("manual");
  });

  it("drops the token when CivitAI redirects to its storage host", async () => {
    const { seen, fetchImpl } = recorder([redirectTo(SIGNED_CDN), file(ZIP)]);

    await fetchCivitaiVersionFile(
      { versionId: 7 },
      { token: FAKE_TOKEN, fetchImpl, resolvesPublic: publicHost },
    );

    expect(seen.map((r) => r.url)).toEqual(["https://civitai.com/api/download/models/7", SIGNED_CDN]);
    expect(seen[0].headers.Authorization).toBe(`Bearer ${FAKE_TOKEN}`);
    expect(seen[1].headers).toEqual({});
  });

  it("asks without a credential when none is saved, which is enough for a public file", async () => {
    const { seen, fetchImpl } = recorder([redirectTo(SIGNED_CDN), file(ZIP)]);
    const bytes = await fetchCivitaiVersionFile({ versionId: 7 }, { fetchImpl, resolvesPublic: publicHost });
    expect(bytes.equals(ZIP)).toBe(true);
    expect(seen.map((request) => request.url)).toEqual(["https://civitai.red/api/download/models/7", SIGNED_CDN]);
    for (const request of seen) expect(request.headers).not.toHaveProperty("Authorization");
  });

  it("says that a credential is missing when CivitAI wants one", async () => {
    for (const no of [redirectTo("/login?reason=download-auth"), new Response(null, { status: 401 })]) {
      const { seen, fetchImpl } = recorder([no]);
      const err = await fetchCivitaiVersionFile({ versionId: 7 }, { fetchImpl }).catch((e) => e);
      expect(err).toBeInstanceOf(CivitaiVersionFileError);
      expect([err.code, err.status, seen.length]).toEqual(["no_token", 401, 1]);
    }
  });

  it("reads a redirect to CivitAI's sign-in page as a refused token, and does not follow it", async () => {
    const { seen, fetchImpl } = recorder([
      redirectTo("/login?returnUrl=%2Fmodel-versions%2F7&reason=download-auth"),
      new Response(null, { status: 401 }),
    ]);
    const err = await fetchCivitaiVersionFile(
      { versionId: 7 },
      { token: FAKE_TOKEN, fetchImpl, resolvesPublic: publicHost },
    ).catch((e) => e);
    expect(err.code).toBe("auth_required");
    expect(err.status).toBe(401);
    expect(seen).toHaveLength(2); // the second without a credential
    expect(seen[1].headers).not.toHaveProperty("Authorization");
    expect(everythingSaid(err)).not.toContain(FAKE_TOKEN);
  });

  it("reads a rendered web page and a 401/403 as a refused token", async () => {
    for (const response of [
      new Response("<html>sign in</html>", { status: 200, headers: { "content-type": "text/html; charset=utf-8" } }),
      new Response("Unauthorized", { status: 401 }),
      new Response("Forbidden", { status: 403 }),
    ]) {
      const { fetchImpl } = recorder([response, new Response(null, { status: 401 })]);
      const err = await fetchCivitaiVersionFile(
        { versionId: 7 },
        { token: FAKE_TOKEN, fetchImpl, resolvesPublic: publicHost },
      ).catch((e) => e);
      expect(err.code).toBe("auth_required");
      expect(everythingSaid(err)).not.toContain(FAKE_TOKEN);
    }
  });

  it("refuses a redirect to a non-https or internal address, without requesting it", async () => {
    for (const target of [
      "http://delivery.example-storage.com/f.zip",
      "https://127.0.0.1/f.zip",
      "https://169.254.169.254/latest/meta-data",
    ]) {
      const { seen, fetchImpl } = recorder([redirectTo(target)]);
      const err = await fetchCivitaiVersionFile(
        { versionId: 7 },
        { token: FAKE_TOKEN, fetchImpl, resolvesPublic: publicHost },
      ).catch((e) => e);
      expect(err.code, target).toBe("http_error");
      expect(seen, target).toHaveLength(1);
    }
  });

  it("refuses a redirect whose host resolves to a private address", async () => {
    const { seen, fetchImpl } = recorder([redirectTo(SIGNED_CDN)]);
    const err = await fetchCivitaiVersionFile(
      { versionId: 7 },
      {
        token: FAKE_TOKEN,
        fetchImpl,
        resolvesPublic: async () => {
          throw new Error("resolves to 10.0.0.5");
        },
      },
    ).catch((e) => e);
    expect(err.code).toBe("http_error");
    expect(seen).toHaveLength(1);
    // The signed link is a credential too; it must not be quoted back.
    expect(everythingSaid(err)).not.toContain("fakesignature0001");
  });

  it("refuses a file over the cap, declared or not", async () => {
    const declared = recorder([file(new Uint8Array(4), { "content-length": "999999" })]);
    const a = await fetchCivitaiVersionFile(
      { versionId: 7 },
      { token: FAKE_TOKEN, fetchImpl: declared.fetchImpl, resolvesPublic: publicHost, maxBytes: 16 },
    ).catch((e) => e);
    expect(a.code).toBe("too_large");

    const undeclared = recorder([file(new Uint8Array(64))]);
    const b = await fetchCivitaiVersionFile(
      { versionId: 7 },
      { token: FAKE_TOKEN, fetchImpl: undeclared.fetchImpl, resolvesPublic: publicHost, maxBytes: 16 },
    ).catch((e) => e);
    expect(b.code).toBe("too_large");
    expect(b.status).toBe(413);
  });

  it("rejects a malformed request before any network call", async () => {
    const { seen, fetchImpl } = recorder([]);
    for (const req of [
      { versionId: 0 },
      { versionId: -3 },
      { versionId: Number.NaN },
      { versionId: 1.5 },
      { versionId: 7, type: "x&token=steal" },
      { versionId: 7, format: "a/../b" },
    ]) {
      const err = await fetchCivitaiVersionFile(req, { token: FAKE_TOKEN, fetchImpl }).catch((e) => e);
      expect(err.code, JSON.stringify(req)).toBe("bad_request");
    }
    expect(seen).toHaveLength(0);
  });

  it("names a network failure by kind only, quoting neither the token nor a signed link", async () => {
    const boom = new TypeError(`fetch failed for ${SIGNED_CDN} with Bearer ${FAKE_TOKEN}`);
    const { fetchImpl } = recorder([redirectTo(SIGNED_CDN), boom]);
    const err = await fetchCivitaiVersionFile(
      { versionId: 7 },
      { token: FAKE_TOKEN, fetchImpl, resolvesPublic: publicHost },
    ).catch((e) => e);
    expect(err.code).toBe("unreachable");
    expect(err.message).not.toContain(FAKE_TOKEN);
    expect(err.message).not.toContain("fakesignature0001");
  });

  it("honours the CivitAI kill switch", async () => {
    process.env.CIVITAI_ENABLED = "0";
    const { seen, fetchImpl } = recorder([]);
    const err = await fetchCivitaiVersionFile({ versionId: 7 }, { token: FAKE_TOKEN, fetchImpl }).catch(
      (e) => e,
    );
    expect(err.code).toBe("disabled");
    expect(seen).toHaveLength(0);
  });
});

describe("the CivitAI sign-in", () => {
  const SIGN_IN = "fake-civitai-sign-in-fedcba9876543210";
  const signIn = async () => SIGN_IN;
  const refused = () => redirectTo("/login?reason=download-auth");
  const get = (responses: Array<Response | Error>, deps: Parameters<typeof fetchCivitaiVersionFile>[1] = {}) => {
    const { seen, fetchImpl } = recorder(responses);
    return fetchCivitaiVersionFile({ versionId: 7, format: "Other" }, { signIn, fetchImpl, resolvesPublic: publicHost, ...deps })
      .then((bytes) => ({ bytes, err: undefined, seen }), (err) => ({ bytes: undefined, err, seen }));
  };
  const auths = (seen: SeenRequest[]) => seen.map((request) => request.headers.Authorization);

  it("is tried first, asked like the tab's other calls, and dropped at the storage host", async () => {
    const { bytes, seen } = await get([redirectTo(SIGNED_CDN), file(ZIP)], { token: FAKE_TOKEN });
    expect(bytes?.equals(ZIP)).toBe(true);
    expect(seen.map((request) => request.url)).toEqual(["https://civitai.red/api/download/models/7?format=Other", SIGNED_CDN]);
    expect(auths(seen)).toEqual([`Bearer ${SIGN_IN}`, undefined]);
    expect(seen[0].headers.Referer).toBe("https://civitai.red/");
  });

  it("is enough without a saved token", async () => {
    expect((await get([file(ZIP)])).bytes?.equals(ZIP)).toBe(true);
    const { err } = await get([refused(), refused()]);
    expect(err.code).toBe("signin_refused");
    expect(err.message).toContain("the CivitAI sign-in");
    expect(err.message).not.toContain("token");
  });

  it("gives way to the saved token when CivitAI refuses it", async () => {
    for (const no of [refused(), new Response(null, { status: 401 }), new Response(null, { status: 403 })]) {
      const { bytes, seen } = await get([no, file(ZIP)], { token: FAKE_TOKEN });
      expect(bytes?.equals(ZIP)).toBe(true);
      expect(seen[1].url).toBe("https://civitai.com/api/download/models/7?format=Other");
      expect(auths(seen)).toEqual([`Bearer ${SIGN_IN}`, `Bearer ${FAKE_TOKEN}`]);
    }
    const { err } = await get([refused(), refused(), refused()], { token: FAKE_TOKEN });
    expect(err.code).toBe("auth_required");
    expect(err.message).toContain("the CivitAI sign-in or the saved token");
    for (const secret of [SIGN_IN, FAKE_TOKEN]) expect(everythingSaid(err)).not.toContain(secret);
  });

  it("does not stand in the way of a public file when CivitAI refuses every credential", async () => {
    const { bytes, seen } = await get([refused(), refused(), file(ZIP)], { token: FAKE_TOKEN });
    expect(bytes?.equals(ZIP)).toBe(true);
    expect(auths(seen)).toEqual([`Bearer ${SIGN_IN}`, `Bearer ${FAKE_TOKEN}`, undefined]);
  });

  it("is the only one tried when the failure is not a refusal", async () => {
    for (const [response, code] of [[new Error("reset"), "unreachable"], [new Response(null, { status: 404 }), "http_error"]] as const) {
      const { err, seen } = await get([response], { token: FAKE_TOKEN });
      expect([err.code, seen.length]).toEqual([code, 1]);
    }
  });

  it("leaves the saved token usable when it cannot be read, and is then not called missing", async () => {
    const broken = async () => { throw new Error(SIGN_IN); };
    expect((await get([file(ZIP)], { signIn: broken, token: FAKE_TOKEN })).bytes?.equals(ZIP)).toBe(true);
    const { err } = await get([refused()], { signIn: broken });
    expect(err.code).toBe("http_error");
    expect(everythingSaid(err)).not.toContain(SIGN_IN);
    expect((await get([refused()], { signIn: async () => undefined })).err.code).toBe("no_token");
  });
});

describe("only a workflow file", () => {
  const get = (bytes: Uint8Array) => {
    const { fetchImpl } = recorder([file(bytes)]);
    return fetchCivitaiVersionFile({ versionId: 7 }, { token: FAKE_TOKEN, fetchImpl, resolvesPublic: publicHost });
  };
  it("comes back whole, judged by its first bytes", async () => {
    for (const text of ["PK\x03\x04", "{}", " \r\n\t[1]", '\xef\xbb\xbf {"nodes":[]}', `{${" ".repeat(5000)}}`]) {
      const bytes = Buffer.from(text, "latin1");
      expect((await get(bytes)).equals(bytes), text.slice(0, 9)).toBe(true);
    }
    for (const text of ["", "PK", "<html>", "\x89PNG", "GGUF", "\x08\0\0\0\0\0\0\0{}", " ".repeat(600) + "{}"]) {
      const err = await get(Buffer.from(text, "latin1")).catch((e) => e);
      expect([err.code, err.message], text.slice(0, 9)).toEqual(["http_error", expect.stringContaining("workflow file")]);
    }
  });
});

describe("answerCivitaiFileFrame", () => {
  it("returns the file as base64 under the request's correlation id", async () => {
    const { fetchImpl } = recorder([file(Buffer.from("{}"))]);
    const reply = await answerCivitaiFileFrame(
      { cid: "cf-1", version_id: 7, file_type: "Training Data" },
      { token: FAKE_TOKEN, fetchImpl, resolvesPublic: publicHost },
    );
    expect(reply).toEqual({
      type: "civitai_file_result",
      cid: "cf-1",
      ok: true,
      data_base64: Buffer.from("{}").toString("base64"),
      bytes: 2,
    });
  });

  it("turns every failure into a reply, and no reply carries the token", async () => {
    const cases: Array<[Record<string, unknown>, Array<Response | Error>, string]> = [
      [{ cid: "a", version_id: "7" }, [], "bad_request"],
      [{ cid: "b", version_id: 7 }, [redirectTo("/login?reason=download-auth"), new Response(null, { status: 401 })], "auth_required"],
      [{ cid: "c", version_id: 7 }, [new Error(`socket hang up ${FAKE_TOKEN}`)], "unreachable"],
      [{ cid: "d", version_id: 7 }, [new Response("nope", { status: 404 })], "http_error"],
    ];
    for (const [frame, responses, code] of cases) {
      const { fetchImpl } = recorder(responses);
      const reply = await answerCivitaiFileFrame(frame, {
        token: FAKE_TOKEN,
        fetchImpl,
        resolvesPublic: publicHost,
      });
      expect(reply.ok, code).toBe(false);
      expect(reply.code, code).toBe(code);
      expect(reply.cid).toBe(frame.cid);
      expect(reply.data_base64).toBeUndefined();
      expect(JSON.stringify(reply)).not.toContain(FAKE_TOKEN);
    }
  });

  it("says so when no token is saved, as a 401 the panel already knows how to show", async () => {
    const { fetchImpl } = recorder([new Response(null, { status: 401 })]);
    const reply = await answerCivitaiFileFrame({ cid: "n", version_id: 7 }, { fetchImpl });
    expect(reply).toMatchObject({ ok: false, status: 401, code: "no_token" });
  });
});

describe("civitaiFileAck", () => {
  it("echoes the correlation id so the panel can match it to its request", () => {
    expect(civitaiFileAck({ cid: "cf-9" })).toEqual({ type: "civitai_file_ack", cid: "cf-9" });
  });

  it("carries no id when the frame had none worth echoing", () => {
    expect(civitaiFileAck({ cid: 5 })).toEqual({ type: "civitai_file_ack" });
  });
});
