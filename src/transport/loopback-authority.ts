/** Exact HTTP authorities only. Never resolve a caller-supplied name to decide
 * whether it is local. The actual socket port also covers ephemeral listeners. */
export function loopbackAuthorities(port: number): string[] {
  const hosts = ["localhost", "127.0.0.1", "[::1]", "[::ffff:7f00:1]", "[::ffff:127.0.0.1]"];
  return [...hosts.map((host) => host + ":" + port), ...(port === 80 ? hosts : [])];
}
