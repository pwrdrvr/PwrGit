import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { canonicalForgeHostname } from "./forge-remote";
import {
  FORGE_TOKEN_MAX,
  forgeSignInCode,
  forgeSignInMethods,
  forgeSignInVerificationUrl,
  forgeTokenCreateUrl,
  normalizeForgeToken,
  parseForgeHostInput
} from "./forge-sign-in";
import { FORGE_KINDS } from "./types";

const label = fc.stringMatching(/^[a-z0-9](?:[a-z0-9-]{0,8}[a-z0-9])?$/);
/**
 * Hostnames a forge can live at. Precondition: the last label has a letter.
 * No DNS name ends in an all-numeric label (RFC 3696 §2), and the URL parser
 * reads one as IPv4 shorthand (`0.0` is `0.0.0.0`) — so such a "host" can
 * never match, and the scan fails closed on it, which is the safe answer.
 * Real dotted-quad addresses are kept: a self-managed instance at an IP is
 * plausible, and those must still be found.
 */
const hostname = fc.oneof(
  fc
    .array(label, { minLength: 2, maxLength: 4 })
    .map((labels) => labels.join("."))
    .filter(
      (host) =>
        !host.startsWith("www.") &&
        /[a-z]/.test(host.slice(host.lastIndexOf(".") + 1)) &&
        canonicalForgeHostname(host) === host
    ),
  fc.ipV4()
);

/**
 * The promise: a CLI's output never makes PwrGit open a page on another host.
 * The oracle is the WHATWG URL parser, not the implementation's own scan: any
 * URL returned must parse as https, carry no credentials or port, and name
 * exactly the host being signed in to.
 */
describe("forgeSignInVerificationUrl", () => {
  const hostileUrl = (expected: string) =>
    fc.oneof(
      hostname.map((other) => `https://${other}/login/device`),
      fc.constant(`https://${expected}.evil.example/login/device`),
      fc.constant(`https://evil.example/${expected}/login/device`),
      fc.constant(`https://${expected}@evil.example/device`),
      fc.constant(`https://evil.example@${expected}/device`),
      fc.constant(`https://${expected}:8443/device`),
      fc.constant(`http://${expected}/device`),
      fc.constant(`https://${expected.replace(".", "")}/device`),
      fc.constant(`javascript:alert(1)//${expected}`)
    );

  it("only ever returns an https URL on the expected host", () => {
    fc.assert(
      fc.property(
        hostname.chain((expected) =>
          fc.tuple(
            fc.constant(expected),
            fc.array(hostileUrl(expected), { maxLength: 5 }),
            fc.array(fc.oneof(fc.string(), fc.constant("\n")), { maxLength: 6 }),
            fc.boolean()
          )
        ),
        ([expected, hostile, noise, includeGood]) => {
          const good = `https://${expected}/oauth/device`;
          const output = [...noise, ...hostile, ...(includeGood ? [good] : [])].join(" ");
          const found = forgeSignInVerificationUrl(output, expected);
          if (found !== null) {
            const url = new URL(found);
            expect(url.protocol).toBe("https:");
            expect(url.username).toBe("");
            expect(url.password).toBe("");
            expect(url.port).toBe("");
            expect(canonicalForgeHostname(url.hostname)).toBe(expected);
          }
          // Completeness: a well-formed URL on the host, set off by
          // whitespace, is found even among hostile ones.
          if (includeGood) expect(found).not.toBeNull();
        }
      ),
      { numRuns: 300 }
    );
  });

  it("strips the punctuation a sentence puts after a URL", () => {
    expect(forgeSignInVerificationUrl("Open (https://gitlab.com/oauth/device).", "gitlab.com")).toBe(
      "https://gitlab.com/oauth/device"
    );
  });
});

/**
 * Every phrasing below was captured from the installed CLI with no TTY and a
 * throwaway config dir (Forge Sign-In - UX Review, turn 0).
 */
describe("forgeSignInCode", () => {
  const TEMPLATES: ((code: string) => string)[] = [
    (code) => `! First copy your one-time code: ${code}\nOpen this URL to continue in your web browser: https://github.com/login/device\n`,
    (code) => `\n! One-time code (${code}) copied to clipboard\nOpen this URL to continue in your web browser: https://github.com/login/device\n`,
    (code) => `- Signing into gitlab.com\n\nFirst copy your one-time code: ${code}\nThen open this URL on any device to authorize: https://gitlab.com/oauth/device\n\nWaiting for authorization...`,
    (code) => `To authorize this device, open:\n  https://git.cafe/device?user_code=${code}\nand confirm code ${code}\nWaiting for authorization...\n`
  ];
  const code = fc.oneof(
    fc.stringMatching(/^[A-Z0-9]{8}$/),
    fc.tuple(fc.stringMatching(/^[A-Z0-9]{4}$/), fc.stringMatching(/^[A-Z0-9]{4}$/)).map(([a, b]) => `${a}-${b}`)
  );

  it("finds the code in each CLI's own wording", () => {
    fc.assert(
      fc.property(code, fc.integer({ min: 0, max: TEMPLATES.length - 1 }), fc.string(), (value, index, prefix) => {
        const output = `${prefix.replace(/code/gi, "")}\n${TEMPLATES[index]!(value)}`;
        expect(forgeSignInCode(output)).toBe(value);
      })
    );
  });

  it("finds nothing before the CLI has printed a code", () => {
    expect(forgeSignInCode("- Signing into gitlab.com\n")).toBeNull();
    expect(forgeSignInCode("")).toBeNull();
  });
});

describe("parseForgeHostInput", () => {
  it("takes an address-bar URL or a bare host as that host, canonicalized", () => {
    fc.assert(
      fc.property(
        hostname,
        fc.constantFrom("", "https://", "http://", "HTTPS://"),
        fc.constantFrom("", "/", "/users/sign_in", "?x=1", "#top", "/a/b?c=d#e"),
        fc.constantFrom("", "   ", "\t"),
        fc.boolean(),
        (host, scheme, rest, pad, upper) => {
          const typed = `${pad}${scheme}${upper ? host.toUpperCase() : host}${rest}${pad}`;
          expect(parseForgeHostInput(typed)).toBe(canonicalForgeHostname(host));
        }
      )
    );
  });

  it("refuses a port, credentials, or another scheme instead of guessing", () => {
    fc.assert(
      fc.property(hostname, fc.constantFrom(":8443", "@evil.example"), (host, tail) => {
        expect(parseForgeHostInput(`https://${host}${tail}/`)).toBeNull();
      })
    );
    expect(parseForgeHostInput("ssh://gitlab.example.com")).toBeNull();
    expect(parseForgeHostInput("git@gitlab.example.com:group/repo.git")).toBeNull();
    expect(parseForgeHostInput("")).toBeNull();
  });
});

describe("normalizeForgeToken", () => {
  it("accepts exactly a trimmed, whitespace-free, bounded token", () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 80, unit: "binary" }), fc.constantFrom("", " ", "\n", "\t "), (raw, pad) => {
        const value = `${pad}${raw}${pad}`;
        const trimmed = value.trim();
        const valid = trimmed !== "" && trimmed.length <= FORGE_TOKEN_MAX && !/[\s\u0000-\u001f\u007f]/u.test(trimmed);
        expect(normalizeForgeToken(value)).toBe(valid ? trimmed : null);
      })
    );
    expect(normalizeForgeToken("x".repeat(FORGE_TOKEN_MAX + 1))).toBeNull();
    expect(normalizeForgeToken("glpat-abc\nsecond line")).toBeNull();
  });
});

describe("forgeSignInMethods / forgeTokenCreateUrl", () => {
  it("always offers a way in, and a token link only where a token is taken", () => {
    fc.assert(
      fc.property(fc.constantFrom(...FORGE_KINDS), hostname, (kind, host) => {
        const methods = forgeSignInMethods(kind, host);
        expect(methods.browser || methods.token).toBe(true);
        const link = forgeTokenCreateUrl(kind, host);
        expect(link === null).toBe(!methods.token);
        if (link !== null) expect(new URL(link).hostname).toBe(host);
      })
    );
  });

  it("pre-fills the token forms each forge documents", () => {
    expect(forgeTokenCreateUrl("gitlab", "gitlab.com")).toBe(
      "https://gitlab.com/-/user_settings/personal_access_tokens?name=PwrGit&scopes=api,write_repository"
    );
    expect(forgeTokenCreateUrl("github", "github.com")).toBe(
      "https://github.com/settings/tokens/new?description=PwrGit&scopes=repo,read%3Aorg,gist"
    );
    expect(forgeSignInMethods("gitlab", "gitlab.acme.dev")).toEqual({ browser: false, token: true });
    expect(forgeSignInMethods("gitlab", "gitlab.com")).toEqual({ browser: true, token: true });
    expect(forgeSignInMethods("gitcafe", "git.cafe")).toEqual({ browser: true, token: false });
  });
});
