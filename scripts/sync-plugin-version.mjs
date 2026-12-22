// Run during npm version, after npm has written package.json. Claude Code
// uses the plugin manifest first and falls back to the marketplace entry.
// Keep both on the same stable version so updates invalidate cached copies.
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dirname, "..");
const manifest = "plugin/.claude-plugin/plugin.json";
const catalog = ".claude-plugin/marketplace.json";
const read = (file) => readFileSync(join(root, file), "utf8");
const { version } = JSON.parse(read("package.json"));
if (typeof version !== "string" || !/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(version)) {
  throw new Error("Expected an npm release version in package.json");
}

if (!version.includes("-")) {
  const plugin = JSON.parse(read(manifest));
  const marketplace = JSON.parse(read(catalog));
  const entries = marketplace.plugins.filter((entry) => entry.name === "comfy");
  if (plugin.name !== "comfy" || entries.length !== 1 || entries[0].source !== "./plugin") {
    throw new Error("Expected a single comfy marketplace entry pointing to ./plugin");
  }

  plugin.version = entries[0].version = version;
  for (const [file, data] of [[manifest, plugin], [catalog, marketplace]]) {
    const eol = read(file).includes("\r\n") ? "\r\n" : "\n";
    writeFileSync(join(root, file), JSON.stringify(data, null, 2).replaceAll("\n", eol) + eol);
  }
  execFileSync("git", ["add", "--", manifest, catalog], { cwd: root });
}
