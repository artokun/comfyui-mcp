import { isIP } from "node:net";
import { describe, expect, it } from "vitest";
import { classifyAddress } from "../../services/outbound-url-guard.js";
import { isBlockedHost, isLocalHost } from "../../services/workflow-url.js";

describe("isBlockedHost", () => {
  it.each([
    ["IPv4 multicast and reserved", ["224.0.0.1", "239.255.255.250", "240.0.0.1", "255.255.255.255", "::ffff:e000:1"]],
    ["NAT64 around a private address", ["64:ff9b::7f00:1", "64:ff9b::10.0.0.1", "64:ff9b::a9fe:a9fe", "[64:ff9b::c0a8:1]"]],
    ["local-use NAT64", ["64:ff9b:1::808:808", "64:ff9b:1:2::1"]],
    ["6to4", ["2002:7f00:1::", "2002:808:808::1"]],
    ["Teredo", ["2001::1", "2001:0:4136:e378:8000:63bf:3fff:fdd2"]],
    ["IPv4-compatible", ["::7f00:1", "::127.0.0.1", "::808:808", "::1", "::"]],
    ["IPv6 multicast", ["ff02::1", "ff0e::1"]],
    ["malformed", ["1::2::3", "1:2:3", "::zzzz"]],
    ["what was refused before", ["127.0.0.1", "10.1.2.3", "169.254.169.254", "::ffff:7f00:1", "fe80::1", "fd00::1", "localhost"]],
  ])("refuses %s", (_name, hosts) => {
    for (const host of hosts) {
      expect(isBlockedHost(host), host).toBe(true);
      // The check when the connection opens agrees. It sees addresses only.
      if (isIP(host)) expect(classifyAddress(host), host).not.toBe("public");
    }
  });

  it("lets public addresses through, right up to the edges", () => {
    for (const host of [
      "198.17.255.255", "198.20.0.1", "198.18.0.1", "198.19.255.254", // stand-ins from proxy tools
      "64:ff9b::c612:1", "223.255.255.254", "8.8.8.8", "civitai.com",
      "64:ff9b::808:808", "2001:4860:4860::8888", "2001:1::1", "2003::1", "2606:4700::1111", "::ffff:808:808",
    ]) {
      expect(isBlockedHost(host), host).toBe(false);
      expect(classifyAddress(host), host).toBe("public");
    }
  });

  it("calls only this computer and private networks local, as the download proxy needs", () => {
    for (const host of ["224.0.0.1", "240.0.0.1", "198.18.0.1", "2002:808:808::1", "2001::1", "64:ff9b::7f00:1", "ff0e::1", "::808:808"]) {
      expect(isLocalHost(host), host).toBe(false);
    }
    for (const host of ["127.0.0.1", "10.1.2.3", "::ffff:7f00:1", "fd00::1", "localhost"]) expect(isLocalHost(host), host).toBe(true);
  });
});
