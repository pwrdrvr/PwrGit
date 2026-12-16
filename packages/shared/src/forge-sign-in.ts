import { forgeProduct } from "./forge-product";
import { canonicalForgeHostname } from "./forge-remote";
import type { ForgeKind } from "./types";

/**
 * Signing in to a forge from inside PwrGit.
 *
 * PwrGit still stores no credential of its own: every sign-in here drives the
 * product's CLI (`gh auth login`, `glab auth login`, `cafe auth login`), so the
 * token lands where a terminal sign-in would have put it, and a terminal
 * sign-in keeps working exactly as before. What this adds is the door — a
 * button that names the hosted service, a device code shown in the app, and a
 * token form for the self-hosted case — instead of "run this in a terminal".
 *
 * Design: Forge Sign-In - UX Review (turn 3a, turn 4).
 */

/**
 * What a sign-in is for.
 *
 * `signIn` gets a signed-out host a credential. `addAccount` runs the same
 * CLI login on a host that already reads as signed in: `gh` keeps several
 * accounts per host and adds this one (making it active), while `glab` and
 * `cafe` hold one per host and replace it. The difference that matters to
 * main: on such a host the probe says "signed in" whatever the CLI did, so
 * only the CLI's own success can make an `addAccount` attempt `done`.
 */
export type ForgeSignInMode = "signIn" | "addAccount";

/** Where a sign-in attempt is. `code` carries the one-time code to show. */
export type ForgeSignInPhase =
  | "starting"
  | "code"
  | "verifying"
  | "done"
  | "failed"
  | "cancelled";

/**
 * One step of a browser (device-code) sign-in, pushed by main.
 *
 * `url` is only ever a URL the CLI printed AND whose host is the host being
 * signed in to — main drops anything else (`forgeSignInVerificationUrl`), so
 * the renderer can open it without re-checking.
 */
export type ForgeSignInEvent = {
  attemptId: string;
  kind: ForgeKind;
  host: string;
  phase: ForgeSignInPhase;
  code?: string;
  url?: string;
  /** The account the host now reads as, once `done` — for `addAccount`, the
   *  account the sign-in added when the CLI reports one it did not hold. */
  account?: string;
  mode?: ForgeSignInMode;
  /** Why it failed, sanitized; absent on every other phase. */
  message?: string;
};

/** How one host can be signed in to from the app. */
export type ForgeSignInMethods = {
  /** A device-code flow driven through the CLI. */
  browser: boolean;
  /** A pasted token, handed to the CLI on stdin. */
  token: boolean;
};

/**
 * The ways in for this host.
 *
 * The hosted service always has the browser. A self-hosted instance has it only
 * where the product's CLI can run its device flow against an arbitrary
 * instance: `gh` can (GitHub Enterprise Server ships the CLI's OAuth app),
 * `cafe` can, and `glab` cannot — it refuses without an OAuth `client_id`
 * registered on that instance, so a self-managed GitLab goes straight to a
 * token.
 */
export function forgeSignInMethods(kind: ForgeKind, host: string): ForgeSignInMethods {
  const product = forgeProduct(kind);
  const saas = canonicalForgeHostname(host) === product.saasHost;
  return {
    browser: saas || product.signIn.browserSelfHosted,
    token: product.signIn.token !== undefined
  };
}

/**
 * The host's own "new token" form, with PwrGit's name and the CLI's required
 * scopes already filled in — GitKraken's "Generate a token" button, which is
 * the one piece of token help that saves the reader real work.
 *
 * Null when the product takes no token, or the host is not a hostname.
 */
export function forgeTokenCreateUrl(kind: ForgeKind, host: string): string | null {
  const token = forgeProduct(kind).signIn.token;
  const canonical = canonicalForgeHostname(host);
  if (token === undefined || canonical === null) return null;
  const query = token.createQuery
    .replace("{name}", encodeURIComponent("PwrGit"))
    .replace("{scopes}", token.scopes.map(encodeURIComponent).join(","));
  const link = `https://${canonical}${token.createPath}?${query}`;
  // Numeric final labels can make HTTPS reject or reinterpret the host as IPv4.
  return URL.parse(link)?.hostname === canonical ? link : null;
}

/**
 * Pull the one-time code out of a CLI's sign-in output.
 *
 * The three CLIs word it differently — `gh` "First copy your one-time code:
 * 6FE0-0737" or "One-time code (6FE0-0737) copied to clipboard", `glab` "First
 * copy your one-time code: SLUTMU5U", `cafe` "and confirm code NDPZ-57VF" —
 * and every one was captured from the installed CLI with no TTY, which is how
 * the app runs it.
 */
export function forgeSignInCode(output: string): string | null {
  const match = /(?:one-time code|confirm code)\s*[:(]?\s*([A-Z0-9]{4,}(?:-[A-Z0-9]{4,})*)\b/i.exec(output);
  return match?.[1]?.toUpperCase() ?? null;
}

/**
 * The verification URL the CLI printed, but only one that points at the host
 * being signed in to, over https.
 *
 * The rule the safety note on the design board asks for: a CLI's output never
 * gets to make PwrGit open an arbitrary page. A URL on any other host — or a
 * lookalike such as `gitlab.com.evil.example` — is ignored, and the reader
 * falls back to the code alone.
 */
export function forgeSignInVerificationUrl(output: string, host: string): string | null {
  const expected = canonicalForgeHostname(host);
  if (expected === null) return null;
  for (const match of output.matchAll(/https:\/\/[^\s"'<>`]+/gi)) {
    const candidate = match[0].replace(/[).,;:!?\]]+$/, "");
    let url: URL;
    try {
      url = new URL(candidate);
    } catch {
      continue;
    }
    // No port: a forge host here is a bare hostname (`canonicalForgeHostname`
    // refuses `host:port`), so a port can only be a different service.
    if (url.protocol !== "https:" || url.username !== "" || url.password !== "" || url.port !== "") continue;
    if (canonicalForgeHostname(url.hostname) === expected) return url.toString();
  }
  return null;
}

/** Longest token any of the CLIs is handed. A real one is under 300 chars. */
export const FORGE_TOKEN_MAX = 2_048;

/**
 * A pasted token, trimmed, or null when it cannot be one.
 *
 * Whitespace inside a token is never part of it — it is a second line from the
 * clipboard, or the label the forge printed next to it — and handing it to a
 * CLI on stdin would store the wrong credential.
 */
export function normalizeForgeToken(value: string): string | null {
  const token = value.trim();
  if (token === "" || token.length > FORGE_TOKEN_MAX) return null;
  if (/[\s\u0000-\u001f\u007f]/.test(token)) return null;
  return token;
}

/**
 * What the reader typed in a hostname box, as a canonical hostname.
 *
 * People paste what is in their address bar — `https://gitlab.acme.dev/`,
 * `gitlab.acme.dev/users/sign_in` — and the box should take it, rather than
 * refuse it as "not a hostname" the way the old add-host field did. Only a
 * scheme, a path, a query or a fragment is dropped; a port or credentials make
 * it a different thing, and are refused.
 */
export function parseForgeHostInput(value: string): string | null {
  let rest = value.trim();
  const scheme = /^[a-z][a-z0-9+.-]*:\/\//i.exec(rest);
  if (scheme !== null) {
    if (!/^https?:\/\/$/i.test(scheme[0])) return null;
    rest = rest.slice(scheme[0].length);
  }
  const host = rest.split(/[/?#]/, 1)[0] ?? "";
  if (host.includes("@") || host.includes(":")) return null;
  return canonicalForgeHostname(host);
}
