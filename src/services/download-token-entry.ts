/**
 * Where a person saves a model-download token, and which hosts are CivitAI's.
 *
 * ONE PLACE FOR EACH, because both were spelled in several files and had drifted:
 *
 * - The panel's token entry moved. CivitAI and HuggingFace tokens are entered in
 *   the API Keys card (the credentials console this orchestrator serves, opened
 *   from the menu behind the panel's status pill). Panels up to 0.15.189 also
 *   had a button per token under ComfyUI Settings; newer panels do not. A message
 *   written here can be read on either, so it names the card first and the old
 *   path second.
 *
 * - CivitAI serves the same account system on two domains. A download addressed
 *   to the second one got no token at all, because every host check here knew
 *   only the first.
 */

/** CivitAI's own sites: the main one and its adult-content domain. */
const CIVITAI_SITE_DOMAINS = ["civitai.com", "civitai.red"] as const;

/**
 * True when `hostname` is one of CivitAI's sites or a subdomain of one. Takes a
 * PARSED hostname — never a URL string — so a lookalike
 * (`civitai.com.evil.example`) or a mention in a query string can never match.
 */
export function isCivitaiHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return CIVITAI_SITE_DOMAINS.some((d) => host === d || host.endsWith(`.${d}`));
}

/** How the API Keys card is reached in the panel, for messages a person acts on. */
const API_KEYS_CARD =
  "the panel's API Keys card (open the menu behind the status pill at the top of the panel, then “API Keys”)";

/** The panel releases that still have a per-token button under ComfyUI Settings. */
const LEGACY_SETTINGS_PANEL = "panel 0.15.189 and older";

const LEGACY_SETTINGS_LABEL = {
  CIVITAI_API_TOKEN: "Set CivitAI token…",
  HF_TOKEN: "Set HuggingFace token…",
} as const;

/**
 * "…in <where>": the places a download token can be saved, the current panel's
 * first, then the older panel's, then the environment variable.
 */
export function tokenEntryPlaces(envVar: keyof typeof LEGACY_SETTINGS_LABEL): string {
  return (
    `${API_KEYS_CARD}; ${LEGACY_SETTINGS_PANEL}: Settings › “${LEGACY_SETTINGS_LABEL[envVar]}”; ` +
    `or the ${envVar} env var`
  );
}
