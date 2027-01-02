import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "cmcp-winsign-")); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("Windows signing", () => {
  const run = (script: string, args: string[], env: Record<string, string> = {}) =>
    spawnSync(process.execPath, [resolve("desktop/scripts", script), ...args], { encoding: "utf8", env: { PATH: process.env.PATH, ...env } as NodeJS.ProcessEnv });

  // An empty string is what GitHub passes for a setting that doesn't exist.
  it("stops when a setting is missing, so nothing goes out unsigned", () => {
    const ALL = { AZURE_SIGNING_ENDPOINT: "https://e", AZURE_SIGNING_ACCOUNT: "a", AZURE_SIGNING_PROFILE: "p" };
    for (const name of Object.keys(ALL)) {
      const r = run("windows-signing.mjs", ["sign", dir], { ...ALL, [name]: "" });
      expect(r.status).toBe(1);
      expect(r.stderr).toContain(`Missing: ${name}`);
    }
    expect(run("windows-signing.mjs", ["sign", dir], ALL).stderr).toContain("Nothing to sign");
  });

  describe("files on their way to the signing job and back", () => {
    const file = (name: string, text: string) => { writeFileSync(join(dir, name), text); return join(dir, name); };
    const signed = () => { mkdirSync(join(dir, "signed"), { recursive: true }); return join(dir, "signed"); };

    it("takes and puts the app, the plugins and the uninstaller", () => {
      for (const [name, stored] of [["comfyui-mcp-desktop.exe", "comfyui-mcp-desktop.exe"], ["System.dll", "System.dll"], ["nst1A2B.tmp", "uninstall.exe"]]) {
        const f = file(name, "plain");
        expect(run("windows-files.mjs", ["take", signed(), f]).status).toBe(0);
        expect(readFileSync(join(signed(), stored), "utf8")).toBe("plain");
        writeFileSync(join(signed(), stored), "signed");
        expect(run("windows-files.mjs", ["put", signed(), f]).status).toBe(0);
        expect(readFileSync(f, "utf8")).toBe("signed");
      }
    });

    it("leaves the installer alone", () => {
      const f = file("ComfyUI MCP_0.1.0_x64-setup.exe", "plain");
      expect(run("windows-files.mjs", ["put", signed(), f]).status).toBe(0);
      expect(readFileSync(f, "utf8")).toBe("plain");
    });

    it("refuses to replace Node, or to go on without a signed file", () => {
      expect(run("windows-files.mjs", ["take", signed(), file("comfyui-mcp-node.exe", "node")]).stderr).toContain("must keep its own signature");
      expect(run("windows-files.mjs", ["put", signed(), file("System.dll", "plain")]).status).toBe(1);
    });
  });
});

describe.skipIf(process.platform === "win32")("Azure setup script", () => {
  const SUB = "11111111-1111-1111-1111-111111111111";
  const OTHER = "22222222-2222-2222-2222-222222222222";
  const IDENTITY = "33333333-3333-3333-3333-333333333333";
  // Stands in for `az`: notes each call and its login folder, and answers from the environment.
  const FAKE = `#!/bin/bash
printf '%s|%s\\n' "$AZURE_CONFIG_DIR" "$*" >> "$LOG"
case "$*" in
  "account show --query id "*) [ -n "$LOGGED_IN" ] && echo "$LOGGED_IN" || exit 1 ;;
  "account show --query tenantId"*) echo tenant-id ;;
  *check-name-availability*) echo "\${NAME_FREE:-true}" ;;
  "artifact-signing show"*) echo https://eus.codesigning.azure.net/ ;;
  *signed-in-user*) echo my-object-id ;;
  "artifact-signing list"* | "artifact-signing certificate-profile list"*) [ -z "$EXISTS" ] || echo there ;;
  "ad app list"* | "ad app create"*) [[ "$*" == *list* && -z "$EXISTS" ]] || echo client-id ;;
  "ad sp list"* | "ad sp create"*) [[ "$*" == *list* && -z "$EXISTS" ]] || echo principal-id ;;
  "ad app federated-credential list"*) [ -z "$EXISTS" ] || echo there ;;
esac
`;
  const run = (args: string[], env: Record<string, string> = {}, input = "yes\n") => {
    writeFileSync(join(dir, "az"), FAKE, { mode: 0o755 });
    const log = join(dir, "log");
    rmSync(log, { force: true });
    const r = spawnSync("bash", [resolve("desktop/scripts/windows-signing-azure.sh"), ...args], {
      encoding: "utf8", input,
      // An inherited login folder must not win.
      env: { PATH: `${dir}:/usr/bin:/bin`, HOME: dir, LOG: log, AZURE_CONFIG_DIR: join(dir, ".azure"), LOGGED_IN: SUB, ...env } as unknown as NodeJS.ProcessEnv,
    });
    const calls = existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [];
    return { ...r, folders: new Set(calls.map((c) => c.split("|")[0])), calls: calls.map((c) => c.slice(c.indexOf("|") + 1)) };
  };
  const changes = (calls: string[]) => calls.filter((c) => /\b(create|register|add|delete|update|set)\b/.test(c));

  it("needs a subscription ID", () => {
    for (const args of [["account"], ["account", "--subscription", "work"], ["signer", "--subscription", SUB]]) {
      const r = run(args);
      expect(r.status).toBe(1);
      expect(r.calls).toEqual([]);
    }
  });

  it("stops at another subscription and doesn't print it", () => {
    const r = run(["account", "--subscription", SUB], { LOGGED_IN: OTHER });
    expect(r.status).toBe(1);
    expect(r.calls).toEqual(["account show --query id --output tsv"]);
    expect(r.stdout + r.stderr).not.toContain(OTHER);
  });

  it("stops without a login of its own, or when that is a link to the normal one", () => {
    expect(run(["account", "--subscription", SUB], { LOGGED_IN: "" })).toMatchObject({ status: 1, calls: ["account show --query id --output tsv"] });
    mkdirSync(join(dir, ".azure"));
    symlinkSync(join(dir, ".azure"), join(dir, ".azure-comfyui-mcp"));
    expect(run(["account", "--subscription", SUB])).toMatchObject({ status: 1, calls: [] });
  });

  it("changes nothing before a yes", () => {
    for (const input of ["", "n\n", "y\n"]) {
      const r = run(["account", "--subscription", SUB], {}, input);
      expect(r.status).toBe(1);
      expect(r.stdout).toContain("COSTS MONEY");
      expect(changes(r.calls)).toEqual([]);
    }
  });

  it("creates the account, always in its own login folder", () => {
    const r = run(["account", "--subscription", SUB]);
    expect(r.stderr).toBe("");
    expect(r.status).toBe(0);
    expect([...r.folders]).toEqual([join(dir, ".azure-comfyui-mcp")]);
    expect(changes(r.calls)).toEqual([
      "extension add --name artifact-signing --version 1.0.0 --allow-preview true --yes --only-show-errors",
      `provider register --namespace Microsoft.CodeSigning --wait --subscription ${SUB}`,
      `group create --name comfyui-mcp-signing --location eastus --output none --subscription ${SUB}`,
      `artifact-signing create --name comfyui-mcp-signing --resource-group comfyui-mcp-signing --location eastus --sku Basic --output none --subscription ${SUB}`,
      expect.stringContaining("role assignment create --role Artifact Signing Identity Verifier --assignee-object-id my-object-id"),
    ]);
    expect(run(["account", "--subscription", SUB], { NAME_FREE: "false" }).stderr).toContain("is taken");
  });

  it("lets GitHub sign with that one profile, from the release environment only", () => {
    const r = run(["signer", "--subscription", SUB, "--identity", IDENTITY]);
    expect(r.stderr).toBe("");
    expect(r.status).toBe(0);
    const all = r.calls.join("\n");
    expect(all).toMatch(/certificate-profile create .*--profile-type PublicTrust .*--include-street-address false --include-postal-code false/);
    expect(all).toContain('"subject": "repo:artokun/comfyui-mcp:environment:desktop-release"');
    const roles = r.calls.filter((c) => c.startsWith("role assignment"));
    expect(roles).toHaveLength(1);
    expect(roles[0]).toContain("--role Artifact Signing Certificate Profile Signer --assignee-object-id principal-id");
    expect(roles[0]).toContain("/codeSigningAccounts/comfyui-mcp-signing/certificateProfiles/comfyui-mcp-desktop ");
    expect(all).not.toMatch(/credential reset|password/);
  });

  it("creates nothing twice", () => {
    const again = run(["signer", "--subscription", SUB, "--identity", IDENTITY], { EXISTS: "1" });
    expect(again.status).toBe(0);
    expect(changes(again.calls).map((c) => c.split(" ").slice(0, 3).join(" "))).toEqual(["extension add --name", "role assignment create"]);
  });
});
