/**
 * Wait until npm really serves a version that `npm publish` just accepted.
 *
 * Two facts about the registry, both measured on the 0.52.211 and 0.52.212
 * releases, shape everything here:
 *
 *  1. `npm publish` returns several minutes before the version is listed. The
 *     publish step for 0.52.212 finished at 02:02:28Z and the registry listed
 *     it at 02:08:39Z. Until then `latest` still names the previous version,
 *     which is harmless.
 *
 *  2. The CDN caches a 404 for a package file for five minutes
 *     (`cache-control: public, max-age=300`). Anything that asks for
 *     `/-/<name>-<version>.tgz` BEFORE the version is listed plants that 404,
 *     and it outlives the listing: `latest` then names a version whose file
 *     answers "Not Found", and `npx <name>@latest` fails with E404. A release
 *     watcher polling that URL did exactly this to 0.52.212 — the 404 was
 *     cached 13 seconds before the version went live and was served to a real
 *     `npx … @latest` four minutes later.
 *
 * So the order below is not a preference, it is the fix:
 *
 *   listing  read the package listing (always HTTP 200, cannot plant a 404)
 *            until the dist-tag names this version;
 *   origin   only then ask for the package file, and under a query string that
 *            changes on every attempt, so a miss is cached under a URL no
 *            installer will ever request;
 *   served   only once that has answered 200 ask for the real URL, which can no
 *            longer miss at the registry. If it still answers 404 somebody else
 *            planted one; it expires by itself, so keep waiting.
 */

export const NPM_REGISTRY = "https://registry.npmjs.org";

/** What `npm install` asks for: dist-tags plus each version's `dist`. */
const INSTALL_LISTING = "application/vnd.npm.install-v1+json";

export function listingUrl(name, registry = NPM_REGISTRY) {
  return `${registry}/${name.replace("/", "%2f")}`;
}

/** The package file under a throwaway cache key. Never the bare URL. */
export function probeUrl(tarball, nonce, attempt) {
  const url = new URL(tarball);
  url.searchParams.set("release-check", `${nonce}-${attempt}`);
  return url.href;
}

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * @returns {Promise<{ live: true, tarball: string, waitedMs: number }
 *   | { live: false, stage: "listing" | "origin" | "served", reason: string, waitedMs: number }>}
 */
export async function waitForNpmRelease({
  name,
  version,
  tag = "latest",
  nonce = Date.now(),
  registry = NPM_REGISTRY,
  timeoutMs = 20 * 60_000,
  intervalMs = 15_000,
  fetchImpl = fetch,
  sleep = defaultSleep,
  now = Date.now,
  log = () => {},
}) {
  const started = now();
  let stage = "listing";
  let tarball = "";
  let attempt = 0;
  for (;;) {
    let reason;
    try {
      if (stage === "listing") {
        const res = await fetchImpl(listingUrl(name, registry), { headers: { accept: INSTALL_LISTING } });
        if (!res.ok) {
          reason = `the registry answered HTTP ${res.status} for the package listing`;
        } else {
          const doc = await res.json();
          const listed = doc?.versions?.[version];
          const tagged = doc?.["dist-tags"]?.[tag];
          if (listed?.dist?.tarball && tagged === version) {
            tarball = listed.dist.tarball;
            stage = "origin";
            log(`${name}@${version} is listed and dist-tag "${tag}" names it`);
            continue;
          }
          reason = listed
            ? `${version} is listed but dist-tag "${tag}" still names ${tagged ?? "nothing"}`
            : `${version} is not listed yet (dist-tag "${tag}" names ${tagged ?? "nothing"})`;
        }
      } else if (stage === "origin") {
        attempt += 1;
        const res = await fetchImpl(probeUrl(tarball, nonce, attempt), { method: "HEAD" });
        if (res.status === 200) {
          stage = "served";
          continue;
        }
        reason = `the registry does not have the package file yet (HTTP ${res.status})`;
      } else {
        const res = await fetchImpl(tarball, { method: "HEAD" });
        if (res.status === 200) return { live: true, tarball, waitedMs: now() - started };
        reason =
          `the registry has the package file, but its public URL answers HTTP ${res.status}: ` +
          `a cached miss planted by an earlier request, which expires within 5 minutes`;
      }
    } catch (error) {
      reason = `request failed: ${error instanceof Error ? error.message : String(error)}`;
    }
    if (now() - started + intervalMs > timeoutMs) {
      return { live: false, stage, reason, waitedMs: now() - started };
    }
    log(reason);
    await sleep(intervalMs);
  }
}
