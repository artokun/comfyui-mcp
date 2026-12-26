const REDIRECTS = new Set([301, 302, 303, 307, 308]);

/** Does this address ask for a sign-in, as Cloudflare Access and other gateways do? */
export function isSignInPage(address: string): boolean {
  const { hostname, pathname } = new URL(address);
  return (
    hostname.endsWith(".cloudflareaccess.com") ||
    /^(login|signin|sso|auth|accounts?)\./.test(hostname) ||
    /\/(cdn-cgi\/access|login|log-in|signin|sign-in|sso|saml2?|oauth2?|authorize)(\/|$)/i.test(pathname)
  );
}

/** `fetch` that follows redirects itself, because `fetch` removes only some headers when it
 *  goes to another origin. `leaving` is called before that, and removes what must not go
 *  along, or throws. */
export async function fetchFollowing(
  target: string | URL | Request,
  init: RequestInit & { headers: Headers },
  leaving: (from: string, to: string, headers: Headers) => void,
): Promise<Response> {
  const from = target instanceof Request ? target : undefined;
  const mode = init.redirect ?? from?.redirect ?? "follow";
  if (mode !== "follow") return fetch(target, init);
  const spare = from?.body && !init.body ? from.clone() : undefined;
  let url = from ? from.url : String(target);
  let next: RequestInit & { headers: Headers } = { ...init, redirect: "manual" };
  let method = (init.method ?? from?.method ?? "GET").toUpperCase();
  let res = await fetch(target, next);
  for (let hops = 0; REDIRECTS.has(res.status); hops++) {
    const location = res.headers.get("location");
    if (!location) return res;
    if (hops === 20) throw new TypeError("fetch failed", { cause: new Error("redirect count exceeded") });
    const to = new URL(location, url);
    const headers = new Headers(next.headers);
    if (to.origin !== new URL(url).origin) {
      leaving(url, to.href, headers);
      for (const name of ["authorization", "cookie", "proxy-authorization", "host"]) headers.delete(name);
    }
    next = { ...next, headers };
    if ((res.status === 303 && method !== "HEAD") || (res.status < 303 && method === "POST")) {
      method = "GET";
      next.body = undefined;
      for (const name of ["content-type", "content-length", "content-encoding", "content-language", "content-location"]) {
        headers.delete(name);
      }
    } else if (spare && !spare.bodyUsed) {
      next.body = await spare.arrayBuffer();
    } else if (next.body instanceof ReadableStream) {
      throw new TypeError("fetch failed", { cause: new Error("a redirect asks for a body that can't be sent twice") });
    }
    next.method = method;
    await res.body?.cancel().catch(() => {});
    url = to.href;
    res = await fetch(url, next);
    Object.defineProperty(res, "redirected", { value: true, configurable: true });
  }
  return res;
}
