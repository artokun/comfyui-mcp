// ComfyUI-Manager's CSRF gate, and the one header that satisfies it.
//
// Manager 3.45 (`glob/manager_server.py::_reject_non_json_content_type`) and
// Manager 4.6 (`common/manager_security.py::reject_non_json_post`) refuse every
// state-changing POST whose Content-Type is not `application/json`:
//
//   HTTP 400  "Invalid Content-Type for this endpoint. Use application/json."
//
// The gate reads the HEADER only. It runs before the handler, and it applies
// whether or not the request has a body — a cross-origin page can make a browser
// send a body-less POST without a preflight, which is the case it exists to stop.
// So the body-less control routes are covered too: starting and resetting the
// queue, the two queue-update routes, saving a snapshot, and reboot.
//
// Every one of those was sent here with NO Content-Type, because each Manager
// helper attached the header only alongside a JSON body. The result on a current
// Manager: tasks were accepted by queue/task and then sat pending forever, since
// the queue/start that would run them answered 400. Reproduced against a live
// Manager 4.6 — the same POST is 400 without the header and 200 with it — and
// Manager's own suite pins the accepted shape
// (tests/e2e/test_e2e_csrf.py::test_json_post_without_body_accepted).
//
// This module is the RULE, shared so the five senders cannot drift apart again.
// It is deliberately not a Manager client: each service keeps its own fetch
// helper, error type and retry policy.

/** The text Manager's gate answers with. Matched as a prefix-free substring so a
 *  trailing "Use application/json." rewording does not unmatch it. */
const CONTENT_TYPE_GATE_TEXT = "Invalid Content-Type for this endpoint";

const JSON_CONTENT_TYPE = "application/json";

function isReadOnlyMethod(method: string | undefined): boolean {
  const m = (method ?? "GET").toUpperCase();
  return m === "GET" || m === "HEAD";
}

function plainHeaders(headers: RequestInit["headers"]): Record<string, string> {
  if (headers === undefined) return {};
  if (headers instanceof Headers || Array.isArray(headers)) {
    return Object.fromEntries(new Headers(headers).entries());
  }
  return { ...(headers as Record<string, string>) };
}

/**
 * Return `init` with `Content-Type: application/json` added when the request is
 * a Manager mutation that does not already declare a content type.
 *
 * - GET/HEAD are returned untouched: the gate is POST-only, and a Content-Type on
 *   a GET is noise.
 * - A content type the caller set is KEPT. The legacy git-URL route's raw text
 *   body is `application/octet-stream` on purpose (pre-3.45 handlers read
 *   `request.text()`); overriding it here would change what that body means.
 * - Otherwise the header is added, with or without a body.
 */
export function withManagerJsonContentType(init: RequestInit | undefined): RequestInit | undefined {
  if (isReadOnlyMethod(init?.method)) return init;
  if (new Headers(init?.headers).has("content-type")) return init;
  return { ...init, headers: { ...plainHeaders(init?.headers), "Content-Type": JSON_CONTENT_TYPE } };
}

/**
 * Is this response Manager's Content-Type gate refusing the request?
 *
 * A `true` here is proof that NO handler ran — the gate is the first statement of
 * every guarded route — so, unlike any other 400, it is safe to re-send the same
 * mutation in a shape the gate accepts.
 */
export function isManagerContentTypeRejection(status: number | undefined, body: unknown): boolean {
  return status === 400 && typeof body === "string" && body.includes(CONTENT_TYPE_GATE_TEXT);
}
