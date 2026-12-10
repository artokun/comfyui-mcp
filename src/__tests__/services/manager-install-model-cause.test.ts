// #1326 — an install-model failure on legacy Manager asserted one cause for every
// failure, and threw away the evidence that would have decided it.
//
// The reporter dispatched three Hugging Face URLs to a ComfyUI running Manager 3.x and
// got, three times:
//
//   MODEL_ERROR: ComfyUI-Manager API 500 Internal Server Error for
//   /manager/queue/install_model. Arbitrary-URL model installs REQUIRE Manager v4+
//   (3.x only accepts whitelisted catalog models).
//
// The second sentence was appended unconditionally — `kind === "install-model"` was the
// whole test. It is the likeliest cause and it was probably right here, but the same
// line is produced by a security_level refusal, a 404 URL, and a full disk, and it sends
// the reader through a Manager migration that would not fix any of those.
//
// Meanwhile Manager's own response body was captured in `details.body` and never shown:
// explainManagerForbidden only speaks for 403, so a 500 reached the user as a bare
// status. Same defect as #1300 (a download that reported a status instead of a reason).
//
// WHY NOT A BLANKET PREFLIGHT, which the report suggested. Manager 3.x does accept an
// install whose URL is in its model-list catalog — `legacyTaskRequest` sends the same
// body and 3.x validates it. Refusing every install-model on 3.x would therefore break
// the whitelisted case that works today, which is the over-broad direction of a blocking
// guard: invisible in its own output, and it un-ships a working feature.
//
// THE SENTENCE ITSELF WAS WRONG, TOO. "Arbitrary-URL model installs REQUIRE Manager
// v4+", with the 3.x -> v4 migration as the recovery, was true of Manager 4.0-4.3
// only. Manager's `check_whitelist_for_model` passes an install only when its save
// path, base, filename and URL match an entry of Manager's own model list, and the v4
// line applies it from 4.4 on — so `pip install -U comfyui_manager` lands on a build
// that refuses the same URL. A model-install failure is now told that, and pointed at
// the route that does take an arbitrary URL: the comfyui-mcp-panel pack's downloader.
// The three-state attribution this file pins is unchanged; what each state SAYS is not.

import { describe, expect, it } from "vitest";

import { __managerCauseTestHooks } from "../../services/node-management.js";

const { annotateLegacyError, NodeManagementError } = __managerCauseTestHooks;

/** The shape managerFetch throws on a non-2xx: status and body ARE captured. */
function managerHttpError(status: number, body: string, url = "http://pod:8188/manager/queue/install_model") {
  return new NodeManagementError(`ComfyUI-Manager API ${status} Internal Server Error for /manager/queue/install_model`, {
    url,
    status,
    body,
  });
}

describe("an install-model failure only claims a cause it can support (#1326)", () => {
  it("PROVEN model-list rejection: says so definitely, and does NOT send the reader to migrate Manager", () => {
    // When Manager names the model list the answer is definite. What it must not do
    // any more is offer the 3.x -> v4 migration as the fix: a current v4 applies the
    // same check, so that is a Manager swap and a restart for nothing.
    const msg = annotateLegacyError(
      managerHttpError(500, '{"error": "not found in the model list"}'),
      "install-model",
    ).message;

    expect(msg).toContain("This is Manager's model-list check");
    expect(msg).toMatch(/Do NOT re-dispatch/);
    expect(msg).not.toContain("REQUIRE Manager v4+");
    expect(msg).not.toContain("pip install -U comfyui_manager");
    // The correction, stated: both Manager lines enforce it, and no setting lifts it.
    expect(msg).toMatch(/Every released Manager 3\.x enforces that, and so does v4 from 4\.4 on/);
    expect(msg).toMatch(/does NOT make an unlisted URL installable/);
    expect(msg).toMatch(/does not read security_level or network_mode/);
    // …and the route that works instead, with the one thing its operator must do.
    expect(msg).toMatch(/comfyui-mcp-panel pack's own download route/);
    expect(msg).toContain("COMFYUI_MCP_MODEL_DOWNLOAD=1");
    expect(msg).not.toContain("did NOT say so explicitly");
  });

  it("UNDETERMINED cause: keeps the likely diagnosis, drops only the certainty", () => {
    // The reporter's actual response: a 500 with nothing in it.
    //
    // My first version of this hedged the whole thing away — "this did NOT say why …".
    // The pre-existing #553 test caught it, correctly: on a legacy Manager the model
    // list IS the usual cause, so burying it under a disclaimer trades a probably-right
    // answer for a definitely-useless one. Precision is not the defect; false certainty
    // and the discarded evidence are.
    const msg = annotateLegacyError(managerHttpError(500, ""), "install-model").message;

    // The likely diagnosis survives, and so does a route that actually works.
    expect(msg).toMatch(/usual cause is its model-list check/);
    expect(msg).toMatch(/comfyui-mcp-panel pack's own download route/);
    // The migration is gone: it does not lift the check it was offered for.
    expect(msg).not.toMatch(/REQUIRE Manager v4\+/);
    expect(msg).not.toContain("pip install -U comfyui_manager");
    // …stated as likely rather than established, with the alternatives it hid.
    expect(msg).toMatch(/did NOT say so explicitly/);
    expect(msg).toMatch(/security_level/);
    expect(msg).toMatch(/unreachable URL|no space/);
  });

  it("a 403 is a security refusal — the model list is EXCLUDED, not offered", () => {
    // Adding the model-list explanation beside the security_level one would give two
    // causes for one failure, one of them wrong.
    const msg = annotateLegacyError(
      managerHttpError(403, '{"error": "security_level"}'),
      "install-model",
    ).message;

    expect(msg).not.toContain("REQUIRE Manager v4+");
    expect(msg).not.toContain("model-list check");
    expect(msg).not.toContain("fetches a model only when");
    expect(msg).not.toContain("did NOT say so explicitly");
  });

  it("shows Manager's OWN words — the evidence that was being discarded", () => {
    const msg = annotateLegacyError(
      managerHttpError(500, '{"error": "No space left on device"}'),
      "install-model",
    ).message;

    expect(msg).toContain("ComfyUI-Manager said:");
    expect(msg).toContain("No space left on device");
  });

  it("never echoes the MODEL url's token — the path an endpoint-only redaction misses", () => {
    // THE ONE THAT NEARLY SHIPPED A LEAK. My first version redacted only the query
    // values of `details.url`, and my first test fed the secret in through exactly
    // that — so it passed while proving nothing.
    //
    // `details.url` is the Manager ENDPOINT (…/manager/queue/install_model). The model
    // url, which is the one carrying a Hugging Face / CivitAI token, is sent in the
    // POST BODY (installModelViaManager -> taskParams.url). Manager echoes it back on a
    // failed download, so the secret arrives by a route the endpoint url never covers.
    // The secret is deliberately OPAQUE — no `hf_`/`sk-` prefix. An earlier version of
    // this test used `hf_…`, which the token-SHAPE fallback catches, so it passed with
    // the url redaction mutated away: it proved the fallback, not the thing it names.
    // Verified by deleting the body-url redaction — this must fail.
    const secret = "9f3a71c05b2e4d8899ab13ff5027cc41";
    const msg = annotateLegacyError(
      managerHttpError(
        500,
        `failed fetching https://civitai.com/api/download/models/123?token=${secret}&x=1`,
        "http://pod:8188/manager/queue/install_model", // NO credential here
      ),
      "install-model",
    ).message;

    expect(msg).not.toContain(secret);
    expect(msg).toContain("«redacted»");
    // The shape survives so the reader can still see a token was involved.
    expect(msg).toContain("token=");
  });

  it("redacts a token that is not a query value at all", () => {
    const secret = "hf_ANOTHERSECRETTOKEN9876";
    const msg = annotateLegacyError(
      managerHttpError(500, `Traceback: Authorization: Bearer abcdefghijklmnop123456 / ${secret}`),
      "install-model",
    ).message;
    expect(msg).not.toContain(secret);
    expect(msg).not.toContain("abcdefghijklmnop123456");
  });

  it("keeps short structural query values readable", () => {
    // Over-redaction would destroy the evidence this change exists to surface.
    const msg = annotateLegacyError(
      managerHttpError(500, "failed fetching https://host/m.safetensors?type=vae&page=2"),
      "install-model",
    ).message;
    expect(msg).toContain("type=vae");
    expect(msg).toContain("page=2");
  });

  it("an HTML error page is never 'proven' — certainty needs Manager, not a proxy", () => {
    // "proven" is the only branch that speaks with certainty, so it must not be
    // reachable from a page that merely contains the words.
    const msg = annotateLegacyError(
      managerHttpError(502, "<html><body>Bad Gateway: upstream model list unavailable</body></html>"),
      "install-model",
    ).message;
    expect(msg).toMatch(/did NOT say so explicitly/);
  });

  it("a 403 that is NOT security_level stays undetermined, not excluded", () => {
    // A proxy or auth gate in front of ComfyUI also answers 403, and that is not
    // Manager speaking — treating it as a security_level refusal would suppress the
    // only guidance the caller gets.
    const msg = annotateLegacyError(managerHttpError(403, "Forbidden by corporate proxy"), "install-model").message;
    expect(msg).toMatch(/did NOT say so explicitly/);
  });

  it("bounds the excerpt so a huge HTML error page cannot flood the reply", () => {
    const msg = annotateLegacyError(managerHttpError(500, "x".repeat(5000)), "install-model").message;
    expect(msg).toContain("(truncated)");
    expect(msg.length).toBeLessThan(2500);
  });

  it("a NON-install failure is untouched — the scope did not widen", () => {
    // Only install-model ever carried a cause sentence; nothing else should gain one.
    const msg = annotateLegacyError(managerHttpError(500, "boom"), "install").message;
    expect(msg).not.toContain("REQUIRE Manager v4+");
    expect(msg).not.toContain("model-list check");
    expect(msg).not.toContain("did NOT say so explicitly");
    expect(msg).not.toContain("ComfyUI-Manager said:");
    // A custom-node operation on 3.x still gets the migration hint — that part of
    // the advice was never about models, and it no longer claims to be.
    expect(msg).toContain("pip install -U comfyui_manager");
    expect(msg).not.toMatch(/model downloads/);
    expect(msg).not.toContain("comfyui-mcp-panel");
  });

  it("survives an error carrying no details at all", () => {
    const msg = annotateLegacyError(new Error("socket hang up"), "install-model").message;
    expect(msg).toContain("socket hang up");
    expect(msg).toContain("did NOT say so explicitly"); // undetermined, and says so
    expect(msg).not.toContain("ComfyUI-Manager said:");
  });
});
