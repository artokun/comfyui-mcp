/** The eight groups of an IPv6 address in its canonical spelling, or undefined when it is none. */
function groupsOf(ip: string): number[] | undefined {
  const [head, tail, more] = ip.split("::");
  if (more !== undefined) return undefined;
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const gap = 8 - left.length - right.length;
  if (tail === undefined ? gap !== 0 : gap < 1) return undefined;
  const groups = [...left, ...Array<string>(gap).fill("0"), ...right];
  return groups.every((g) => /^[0-9a-f]{1,4}$/.test(g)) ? groups.map((g) => Number.parseInt(g, 16)) : undefined;
}

/** The IPv4 address inside a mapped (::ffff:0:0/96) or NAT64 (64:ff9b::/96) one. An IPv6-only
 *  network reaches every IPv4 site through NAT64, so the address inside decides. */
export function innerIpv4(ip: string): string | undefined {
  const groups = ip.includes(":") ? groupsOf(ip) : undefined;
  const prefix = groups?.slice(0, 6).map((g) => g.toString(16)).join(":");
  if (!groups || (prefix !== "64:ff9b:0:0:0:0" && prefix !== "0:0:0:0:0:ffff")) return undefined;
  return groups.slice(6).flatMap((g) => [g >> 8, g & 255]).join(".");
}

/**
 * Addresses for a special use that no public site has, beside the loopback, private and
 * link-local ones that the callers know: IPv4 multicast and reserved, IPv6 multicast, 6to4,
 * Teredo, local-use NAT64 and the old IPv4-compatible form. Malformed IPv6 counts too.
 *
 * Not 198.18.0.0/15, see isStandIn.
 */
export function isSpecialUse(ip: string): boolean {
  if (!ip.includes(":")) return Number(ip.split(".")[0]) >= 224;
  const groups = groupsOf(ip);
  if (!groups) return true;
  const [a, b] = groups;
  return a >= 0xff00 || a === 0x2002 || (a === 0x2001 && b === 0) ||
    (a === 0x64 && b === 0xff9b && !innerIpv4(ip)) || groups.slice(0, 6).every((g) => g === 0);
}

/** 198.18.0.0/15. Many proxy tools answer the lookup of every public name with an address
 *  from it, so it is fine as an answer. Nobody has a reason to write one in a link. */
export function isStandIn(ipv4: string): boolean {
  return /^198\.1[89]\.\d+\.\d+$/.test(ipv4);
}
