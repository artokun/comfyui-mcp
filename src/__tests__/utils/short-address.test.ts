import { afterEach, describe, expect, it, vi } from "vitest";
import { isOtherComfy } from "../../orchestrator/index.js";
import { logger } from "../../utils/logger.js";
import { keepAddressShort, shortenAddresses } from "../../utils/short-address.js";

const ID = "abcd1234efgh56";

afterEach(() => vi.restoreAllMocks());

describe("addresses in the log", () => {
  it("cannot be opened, neither the address nor the pod's id", () => {
    const line = shortenAddresses(`pod ${ID} ready: https://${ID}-8188.proxy.runpod.net/x`);
    expect(line).toBe("pod abcd… ready: https://abcd…-8188.proxy.runpod.net/x");
    expect(shortenAddresses(`stopping ${ID}.`)).toBe("stopping abcd….");
    expect(shortenAddresses("pod zyxw9876vuts54 never answered")).toBe("pod zyxw… never answered");
  });

  it("shortens another ComfyUI once it is in use, and nothing on this network", () => {
    expect(shortenAddresses("https://comfy.example.com/api")).toContain("comfy.example.com");
    for (const u of ["https://comfy.example.com:8443", "http://127.0.0.1:8188", "http://192.168.1.20:8188", "http://studio.local:8188", "http://localhost:8188"]) keepAddressShort(u);
    expect(shortenAddresses("at https://comfy.example.com:8443/api, not mycomfy.example.com")).toBe("at https://comf…:8443/api, not mycomfy.example.com");
    const local = "http://127.0.0.1:8188 http://192.168.1.20:8188 http://studio.local:8188 http://localhost:8188 https://registry.npmjs.org";
    expect(shortenAddresses(local)).toBe(local);
  });

  it("goes for everything the logger writes", () => {
    const out = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    logger.warn(`to https://${ID}-3000.proxy.runpod.net`, { url: `https://${ID}-3000.proxy.runpod.net` });
    expect(String(out.mock.calls[0]?.[0])).not.toContain(ID);
  });
});

it("a page of the ComfyUI on this computer does not count for a remote one", () => {
  const pod = `https://${ID}-8188.proxy.runpod.net`;
  expect(isOtherComfy("http://127.0.0.1:8188", pod)).toBe(true);
  expect(isOtherComfy(pod, pod)).toBe(false);
  expect(isOtherComfy("http://localhost:8188", "http://127.0.0.1:8188")).toBe(false);
  expect(isOtherComfy(undefined, pod)).toBe(false);
});
