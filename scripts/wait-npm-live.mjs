#!/usr/bin/env node
/**
 * Last step of the release workflow: do not call the release done until
 * `npx comfyui-mcp@<dist-tag>` can actually install it.
 *
 * `npm publish` succeeding is not that moment — the version is listed minutes
 * later — and checking by hand is how 0.52.212 was briefly uninstallable (see
 * scripts/lib/npm-live.mjs for the measurements and the safe order). With this
 * step a green release run MEANS installable, so nobody has a reason to poll.
 *
 * Usage:  node scripts/wait-npm-live.mjs [--tag latest] [--version X.Y.Z] [--timeout-min 20]
 * The version defaults to package.json's. Exits 1 on timeout. The publish has
 * already happened by then, so a failure here is a signal to look, never a
 * reason to re-run the workflow.
 */
import { readFileSync } from "node:fs";

import { waitForNpmRelease } from "./lib/npm-live.mjs";

const args = process.argv.slice(2);
const flag = (name, fallback) => {
  const at = args.indexOf(name);
  return at >= 0 && args[at + 1] ? args[at + 1] : fallback;
};
const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const version = flag("--version", pkg.version);
const tag = flag("--tag", "latest");
const timeoutMin = Number(flag("--timeout-min", "20"));
if (!Number.isFinite(timeoutMin) || timeoutMin <= 0) {
  console.error("usage: wait-npm-live.mjs [--tag latest] [--version X.Y.Z] [--timeout-min 20]");
  process.exit(2);
}

const result = await waitForNpmRelease({
  name: pkg.name,
  version,
  tag,
  nonce: process.env.GITHUB_RUN_ID ?? Date.now(),
  timeoutMs: timeoutMin * 60_000,
  log: (line) => console.log(`[${new Date().toISOString()}] ${line}`),
});
const seconds = Math.round(result.waitedMs / 1000);
if (result.live) {
  console.log(`npm serves ${pkg.name}@${version} on dist-tag "${tag}" (${seconds}s after this step started).`);
} else {
  console.error(
    `::error::npm does not serve ${pkg.name}@${version} on dist-tag "${tag}" after ${seconds}s: ${result.reason}. ` +
      `The publish step already succeeded; do NOT re-run this workflow. Check the registry again later.`,
  );
  process.exit(1);
}
