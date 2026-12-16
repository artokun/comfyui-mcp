// Log lines as cloudflared prints them on stderr (2026.12), for tests that feed
// a fake cloudflared. The shapes are real; every address and id is made up
// (documentation IP ranges, a nil-style connection id).

const AT = "2026-01-01T00:00:00Z";
const CONN = "connIndex=0 event=0 ip=198.51.100.7";

/** The machine has no route out: cloudflared cannot even send. */
export const NETWORK_UNREACHABLE =
  `${AT} ERR Failed to dial a quic connection error="failed to dial to edge with quic: write udp4 ` +
  `192.0.2.5:50000->198.51.100.7:7844: sendmsg: network is unreachable" ${CONN}`;

/** Packets leave but nothing comes back. */
export const NO_NETWORK_ACTIVITY =
  `${AT} ERR Failed to dial a quic connection error="failed to dial to edge with quic: timeout: no recent ` +
  `network activity" ${CONN}`;

/** The established connection is lost (first line of a network drop). */
export const SERVE_TUNNEL_ERROR =
  `${AT} WRN Serve tunnel error error="accept stream listener error: failed to accept QUIC stream: write udp4 ` +
  `192.0.2.5:50000->198.51.100.7:7844: sendmsg: network is unreachable" ${CONN}`;

/** Printed after every failed attempt, whatever the reason. */
export const RETRYING = `${AT} INF Retrying connection in up to 32s ${CONN}`;

/** The connection to the edge is (back) up. */
export const REGISTERED =
  `${AT} INF Registered tunnel connection connIndex=0 connection=00000000-0000-4000-8000-000000000000 event=0 ` +
  `ip=198.51.100.7 location=xxx01 protocol=quic`;

/** The edge is reachable and says the tunnel does not exist any more. */
export const TUNNEL_NOT_FOUND =
  `${AT} ERR Register tunnel error from server side error="Unauthorized: Tunnel not found" ${CONN}`;
