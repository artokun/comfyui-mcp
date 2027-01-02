import { networkInterfaces } from "node:os";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { __setLookupForTest, lookUp } from "../../services/host-addresses.js";
import { isLoopbackServerUrl, lookUpHosts, sameComputer } from "../../services/local-vram.js";
import { ollamaMaySlowRender, unloadOllamaForRender } from "../../services/ollama-vram.js";

vi.mock("node:os", async (original) => ({ ...(await original<typeof import("node:os")>()), networkInterfaces: vi.fn() }));

const LOCAL = "http://127.0.0.1:8188";
let names: Record<string, string[]>;
let asked: string[];

beforeEach(() => {
  vi.mocked(networkInterfaces).mockReturnValue({ en0: [{ address: "192.168.1.20" }, { address: "fd00::20" }] } as never);
  names = {
    mine: ["192.168.1.20"],
    debian: ["127.0.1.1"],
    "gpu-box": ["192.168.1.50"],
    "gpu-box.lan": ["192.168.1.50"],
    "both-families": ["fd00::50", "192.168.1.50"],
    mixed: ["192.168.1.20", "192.168.1.50"],
    container: ["172.18.0.4"],
    "host.docker.internal": ["192.168.65.254"],
  };
  asked = [];
  __setLookupForTest(async (name) => {
    asked.push(name);
    if (!names[name]) throw new Error("ENOTFOUND");
    return names[name].map((address) => ({ address }));
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  __setLookupForTest();
});

describe("a host name counts like the addresses it stands for", () => {
  it.each([
    ["another computer", "http://gpu-box:11434", LOCAL, "other"],
    ["another computer, by IPv4 and IPv6", "http://both-families:11434", LOCAL, "other"],
    ["ComfyUI on another computer", "http://127.0.0.1:11434", "http://gpu-box:8188", "other"],
    ["this computer", "http://mine:11434", LOCAL, "same"],
    ["this computer, as Debian names it", "http://debian:11434", LOCAL, "same"],
    ["two names of one computer", "http://gpu-box:11434", "http://gpu-box.lan:8188", "same"],
    ["a name and its address", "http://gpu-box:11434", "http://192.168.1.50:8188", "same"],
    ["two other computers", "http://gpu-box:11434", "http://192.168.1.51:8188", "unclear"],
    ["one of its addresses is ours", "http://mixed:11434", LOCAL, "unclear"],
    ["a name nobody knows", "http://nowhere:11434", LOCAL, "unclear"],
    ["a virtual network", "http://container:11434", LOCAL, "unclear"],
    ["a container's name for its host", "http://host.docker.internal:11434", LOCAL, "unclear"],
    ["https, which can be a tunnel back to us", "https://gpu-box", LOCAL, "unclear"],
  ])("%s", async (_what, ollama, comfyui, verdict) => {
    await lookUpHosts(ollama, comfyui);
    expect(sameComputer(ollama, comfyui)).toBe(verdict);
    expect(sameComputer(comfyui, ollama)).toBe(verdict);
  });

  it("stays unclear where ComfyUI's loopback address is a port-forward", async () => {
    await lookUpHosts("http://gpu-box:11434", "http://debian:11434");
    expect(sameComputer("http://gpu-box:11434", LOCAL, true)).toBe("unclear");
    expect(sameComputer("http://debian:11434", "http://192.168.1.20:8188", true)).toBe("unclear");
  });

  it("decides whether a chat waits, and never unloads on another computer", async () => {
    const handoff = { address: "http://gpu-box:11434", comfyuiUrl: LOCAL, model: "ours:e4b", forceRemote: false };
    const fetched = vi.fn();
    vi.stubGlobal("fetch", fetched);
    expect(ollamaMaySlowRender(handoff)).toBe(true); // not looked up yet
    await lookUp("gpu-box");
    expect(ollamaMaySlowRender(handoff)).toBe(false);
    expect(await unloadOllamaForRender(handoff)).toBe(false);
    expect(fetched).not.toHaveBeenCalled();
  });
});

describe("loopback URL classification", () => {
  it.each([
    "http://127.0.0.1:11434",
    "http://127.0.1.1:11434",
    "https://localhost:8188/path",
    "http://[::1]:8188",
    "http://[::ffff:127.0.0.1]:11434",
    "http://[::ffff:7f00:1]:11434",
  ])("recognizes %s as a local loopback route", (address) => {
    expect(isLoopbackServerUrl(address)).toBe(true);
  });

  it("treats an IPv4-mapped loopback as forwarded when force-remote is set", () => {
    const ollama = "http://[::ffff:127.0.0.1]:11434";
    const comfyui = "http://[::ffff:127.0.0.1]:8188";
    expect(sameComputer(ollama, comfyui)).toBe("same");
    expect(sameComputer(ollama, comfyui, true)).toBe("unclear");
    expect(ollamaMaySlowRender({ address: ollama, comfyuiUrl: comfyui, model: "ours:e4b", forceRemote: true })).toBe(true);
  });

  it.each([
    "http://[::ffff:192.0.2.9]:11434",
    "https://gpu-box.example:11434",
    "ftp://127.0.0.1:11434",
    "not a URL",
    "http:127.0.0.1:11434",
    "http://0.0.0.0:11434",
    "http://[::]:11434",
    "http://localhost:11434@192.0.2.9",
    "http://[::ffff:127.0.0.1",
  ])("does not classify %s as loopback", (address) => {
    expect(isLoopbackServerUrl(address)).toBe(false);
  });
});

describe("the lookup", () => {
  const verdict = () => sameComputer("http://gpu-box:11434", LOCAL);

  it("runs in the background, once for all who ask", async () => {
    expect([verdict(), verdict()]).toEqual(["unclear", "unclear"]);
    await lookUp("gpu-box");
    expect(verdict()).toBe("other");
    expect(asked).toEqual(["gpu-box"]);
  });

  it("is repeated after a minute, and the last answer counts meanwhile", async () => {
    vi.useFakeTimers();
    await lookUp("gpu-box");
    names["gpu-box"] = ["192.168.1.20"];
    vi.advanceTimersByTime(59_000);
    expect(verdict()).toBe("other");
    expect(asked).toHaveLength(1);
    vi.advanceTimersByTime(2000);
    expect(verdict()).toBe("other");
    await lookUp("gpu-box");
    expect(verdict()).toBe("same");
    expect(asked).toHaveLength(2);
  });

  it("is repeated at once when an address changes, and a failure drops the old answer", async () => {
    await lookUpHosts("http://gpu-box:11434", LOCAL);
    delete names["gpu-box"];
    await lookUpHosts("http://gpu-box:11434", LOCAL);
    expect(verdict()).toBe("unclear");
    expect(asked).toHaveLength(2);
  });

  it("gives up after 1.5 seconds, and tries again later", async () => {
    vi.useFakeTimers();
    __setLookupForTest(() => new Promise(() => {}));
    const first = lookUp("gpu-box");
    await vi.advanceTimersByTimeAsync(1500);
    await first;
    expect(verdict()).toBe("unclear");
  });

  it("isn't made for an address without a name to look up", async () => {
    await lookUpHosts("http://192.168.1.50:11434", "http://[fd00::50]:8188", LOCAL, "https://gpu-box", "not an address");
    expect(asked).toEqual([]);
  });
});
