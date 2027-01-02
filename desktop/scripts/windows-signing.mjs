// Signs every file in a folder with our Windows certificate:
//   node scripts/windows-signing.mjs sign <folder>
//   node scripts/windows-signing.mjs prepare        only fetches Microsoft's library and prints the command
// Azure keeps the certificate's key. signtool asks Azure to sign, as whoever is logged
// in to the Azure CLI. This runs next to that login, so it uses nothing from npm.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const SETTINGS = ["AZURE_SIGNING_ENDPOINT", "AZURE_SIGNING_ACCOUNT", "AZURE_SIGNING_PROFILE"];
const CLIENT = {
  url: "https://api.nuget.org/v3-flatcontainer/microsoft.artifactsigning.client/1.0.151/microsoft.artifactsigning.client.1.0.151.nupkg",
  sha256: "35375a4bc4e1102da729fc3d8d9925f774c3baae6b8b7ff6398d948ca9ab0d8a",
};

/** The newest 64-bit signtool in the Windows SDK. */
function signtool() {
  const kits = join(process.env["ProgramFiles(x86)"], "Windows Kits", "10", "bin");
  const found = readdirSync(kits)
    .filter((v) => /^10(\.\d+)+$/.test(v) && existsSync(join(kits, v, "x64", "signtool.exe")))
    .sort((a, b) => a.localeCompare(b, "en", { numeric: true }));
  if (!found.length) throw new Error(`No signtool.exe in ${kits}`);
  return join(kits, found.at(-1), "x64", "signtool.exe");
}

async function prepare() {
  const out = mkdtempSync(join(tmpdir(), "signing-"));
  const r = await fetch(CLIENT.url);
  if (!r.ok) throw new Error(`${CLIENT.url}: ${r.status}`);
  const archive = Buffer.from(await r.arrayBuffer());
  if (createHash("sha256").update(archive).digest("hex") !== CLIENT.sha256) throw new Error("Checksum mismatch for the signing library");
  writeFileSync(join(out, "client.zip"), archive);
  // Windows' own tar.exe reads zip; Git's GNU tar on the same PATH does not.
  execFileSync(join(process.env.SystemRoot, "System32", "tar.exe"), ["-xf", "client.zip"], { cwd: out, stdio: "inherit" });
  const metadata = join(out, "metadata.json");
  writeFileSync(metadata, JSON.stringify({
    Endpoint: process.env.AZURE_SIGNING_ENDPOINT,
    CodeSigningAccountName: process.env.AZURE_SIGNING_ACCOUNT,
    CertificateProfileName: process.env.AZURE_SIGNING_PROFILE,
    // Only the Azure CLI login. The others would try first and time out.
    ExcludeCredentials: [
      "EnvironmentCredential", "WorkloadIdentityCredential", "ManagedIdentityCredential", "SharedTokenCacheCredential",
      "VisualStudioCredential", "VisualStudioCodeCredential", "AzurePowerShellCredential",
      "AzureDeveloperCliCredential", "InteractiveBrowserCredential",
    ],
  }));
  // These certificates last days. The timestamp keeps the signature valid after that.
  return [signtool(), [
    "sign", "/fd", "SHA256", "/tr", "http://timestamp.acs.microsoft.com", "/td", "SHA256", "/d", "ComfyUI MCP",
    "/dlib", join(out, "bin", "x64", "Azure.CodeSigning.Dlib.dll"), "/dmdf", metadata,
  ]];
}

const [, , command, folder] = process.argv;
if (command !== "prepare" && !(command === "sign" && folder)) throw new Error("Use sign <folder> or prepare");
const missing = SETTINGS.filter((name) => !process.env[name]?.trim());
if (missing.length) throw new Error(`Windows can't be signed. Missing: ${missing.join(", ")}`);
const files = command === "sign" ? readdirSync(folder).map((f) => resolve(folder, f)) : [];
if (command === "sign" && !files.length) throw new Error(`Nothing to sign in ${folder}`);
const [tool, args] = await prepare();
if (command === "prepare") console.log(JSON.stringify([tool, ...args]));
else execFileSync(tool, [...args, ...files], { stdio: "inherit" });
