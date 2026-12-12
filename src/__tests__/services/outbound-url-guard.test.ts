import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  assertOutboundHttpTarget,
  classifyAddress,
  guardedDispatcher,
  privateUploadTargetsAllowed,
} from "../../services/outbound-url-guard.js";

// #3008: shared guard for caller-chosen outbound URLs (upload_image http destination).

describe("classifyAddress", () => {
  it.each([
    ["169.254.169.254", "link-local"],
    ["169.254.170.2", "link-local"],
    ["fe80::1", "link-local"],
    ["febf::1", "link-local"],
    ["::ffff:169.254.169.254", "link-local"],
    ["fd00:ec2::254", "metadata"],
    ["100.100.100.200", "metadata"],
    ["127.0.0.1", "private"],
    ["0.0.0.0", "private"],
    ["10.0.0.5", "private"],
    ["172.16.0.1", "private"],
    ["192.168.1.10", "private"],
    ["100.64.0.1", "private"],
    ["::1", "private"],
    ["::", "private"],
    ["fd12:3456::1", "private"],
    ["::ffff:127.0.0.1", "private"],
    ["8.8.8.8", "public"],
    ["172.32.0.1", "public"],
    ["2606:4700::1111", "public"],
  ])("%s → %s", (addr, cls) => {
    expect(classifyAddress(addr)).toBe(cls);
  });
});

describe("assertOutboundHttpTarget", () => {
  const resolvesTo = (address: string, family = 4) => async () => [{ address, family }];

  it("always refuses link-local and metadata targets, even with the private opt-in", async () => {
    for (const url of [
      "http://169.254.169.254/latest/meta-data/",
      "http://[fe80::1]/",
      "http://[fd00:ec2::254]/",
      "http://metadata.google.internal/",
      "http://METADATA.goog./",
    ]) {
      await expect(assertOutboundHttpTarget(url, { allowPrivate: true })).rejects.toThrow(
        /link-local and cloud-metadata/,
      );
    }
  });

  it("refuses a hostname that resolves to a link-local address", async () => {
    await expect(
      assertOutboundHttpTarget("https://rebind.example/", {
        allowPrivate: true,
        lookup: resolvesTo("169.254.169.254"),
      }),
    ).rejects.toThrow(/resolves to 169\.254\.169\.254/);
  });

  it("refuses loopback and private targets unless allowPrivate is set", async () => {
    await expect(assertOutboundHttpTarget("http://127.0.0.1:1/", { allowPrivate: false })).rejects.toThrow(
      /COMFYUI_MCP_ALLOW_PRIVATE_UPLOAD=1/,
    );
    await expect(
      assertOutboundHttpTarget("http://nas.example/", { allowPrivate: false, lookup: resolvesTo("10.0.0.7") }),
    ).rejects.toThrow(/resolves to 10\.0\.0\.7/);
    await expect(assertOutboundHttpTarget("http://localhost:9000/", { allowPrivate: false })).rejects.toThrow(
      /loopback or private/,
    );
    await expect(assertOutboundHttpTarget("http://127.0.0.1:1/", { allowPrivate: true })).resolves.toBeInstanceOf(URL);
    await expect(
      assertOutboundHttpTarget("http://nas.example/", { allowPrivate: true, lookup: resolvesTo("10.0.0.7") }),
    ).resolves.toBeInstanceOf(URL);
  });

  it("refuses when ANY resolved address is internal", async () => {
    await expect(
      assertOutboundHttpTarget("https://mixed.example/", {
        allowPrivate: false,
        lookup: async () => [
          { address: "203.0.113.5", family: 4 },
          { address: "127.0.0.1", family: 4 },
        ],
      }),
    ).rejects.toThrow(/loopback or private/);
  });

  it("allows public targets and rejects non-http schemes", async () => {
    await expect(
      assertOutboundHttpTarget("https://uploads.example/x", {
        allowPrivate: false,
        lookup: resolvesTo("203.0.113.5"),
      }),
    ).resolves.toBeInstanceOf(URL);
    await expect(assertOutboundHttpTarget("file:///etc/hosts", { allowPrivate: true })).rejects.toThrow(
      /Only http/,
    );
  });
});

describe("privateUploadTargetsAllowed", () => {
  it("is off unless the env is 1 or true", () => {
    expect(privateUploadTargetsAllowed({})).toBe(false);
    expect(privateUploadTargetsAllowed({ COMFYUI_MCP_ALLOW_PRIVATE_UPLOAD: "0" })).toBe(false);
    expect(privateUploadTargetsAllowed({ COMFYUI_MCP_ALLOW_PRIVATE_UPLOAD: "1" })).toBe(true);
    expect(privateUploadTargetsAllowed({ COMFYUI_MCP_ALLOW_PRIVATE_UPLOAD: " TRUE " })).toBe(true);
  });
});

describe("guardedDispatcher (connect-time check)", () => {
  let server: http.Server;
  let port: number;
  beforeAll(async () => {
    server = http.createServer((_req, res) => res.end("ok"));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    port = (server.address() as AddressInfo).port;
  });
  afterAll(() => new Promise<void>((r) => server.close(() => r())));

  it("refuses to connect when the hostname resolves to a private address at connect time", async () => {
    const init = { dispatcher: guardedDispatcher({ allowPrivate: false }) } as unknown as RequestInit;
    const err = await fetch(`http://localhost:${port}/`, init).then(
      () => undefined,
      (e: unknown) => e as Error & { cause?: Error },
    );
    expect(err).toBeDefined();
    expect(String(err?.cause?.message ?? err?.message)).toMatch(/loopback or private/);
  });

  it("connects when private targets are allowed", async () => {
    const init = { dispatcher: guardedDispatcher({ allowPrivate: true }) } as unknown as RequestInit;
    const res = await fetch(`http://localhost:${port}/`, init);
    expect(await res.text()).toBe("ok");
  });
});
