import { createHash } from "node:crypto";
import { emailIconDomain } from "@pwrgit/shared";

// Finding the icons an email domain offers, for a profile's avatar tile. The
// domain is asked directly: its home page's <link rel=icon> tags, then
// /favicon.ico. No third-party favicon service sees the domain. Electron-free
// so the store's tests can drive it with a fake transport.

/** Each downloaded icon is capped; a favicon past this is not a favicon. */
export const DOMAIN_ICON_MAX_BYTES = 256 * 1024;
/** Only the head of a home page is read for its icon links. */
export const DOMAIN_ICON_MAX_HTML_BYTES = 512 * 1024;
/** At most this many candidate icons are downloaded per lookup. */
export const DOMAIN_ICON_MAX_DOWNLOADS = 6;
/** At most this many distinct icons are kept for the picker. */
export const DOMAIN_ICON_MAX_KEPT = 5;

/**
 * Domains whose home page is a sign-in redirect or refuses non-browser
 * clients, so their own site never shows the mail product's icon. Webmail
 * domains get the mail product's icon; GitHub's no-reply addresses get
 * GitHub's.
 */
type KnownSource = { pages?: string[]; icons?: string[] };
const GMAIL: KnownSource = {
  icons: [
    "https://www.gstatic.com/images/branding/product/2x/gmail_2020q4_48dp.png",
    "https://ssl.gstatic.com/ui/v1/icons/mail/rfr/gmail.ico"
  ]
};
const OUTLOOK: KnownSource = {
  icons: ["https://res.cdn.office.net/assets/mail/pwa/v1/pngs/apple-touch-icon.png"]
};
const ICLOUD: KnownSource = { pages: ["https://www.icloud.com/"] };
const YAHOO: KnownSource = { pages: ["https://mail.yahoo.com/"] };
const PROTON: KnownSource = { pages: ["https://proton.me/"] };
const GITHUB: KnownSource = { pages: ["https://github.com/"] };
const KNOWN_SOURCES = new Map<string, KnownSource>([
  ["gmail.com", GMAIL],
  ["googlemail.com", GMAIL],
  ["outlook.com", OUTLOOK],
  ["hotmail.com", OUTLOOK],
  ["live.com", OUTLOOK],
  ["msn.com", OUTLOOK],
  ["icloud.com", ICLOUD],
  ["me.com", ICLOUD],
  ["mac.com", ICLOUD],
  ["yahoo.com", YAHOO],
  ["ymail.com", YAHOO],
  ["proton.me", PROTON],
  ["protonmail.com", PROTON],
  ["pm.me", PROTON],
  ["users.noreply.github.com", GITHUB]
]);

export type IconFetchResult = {
  /** The URL that answered, after redirects. */
  url: string;
  status: number;
  bytes: Uint8Array;
};

/** One GET with no credentials. Throws when nothing answered (offline, DNS,
 *  TLS, timeout, an unsafe redirect); any HTTP status is an answer. */
export type IconTransport = {
  get(url: string, kind: "page" | "icon", maxBytes: number): Promise<IconFetchResult>;
};

export type FoundIcon = {
  id: string;
  label: string;
  mimeType: IconMimeType;
  width?: number;
  bytes: Uint8Array;
};

export type IconDiscovery =
  /** The domain answered; `icons` may be empty (state `none`). */
  | { answered: true; icons: FoundIcon[] }
  /** Nothing answered at all: try again later. */
  | { answered: false };

type IconMimeType =
  | "image/png"
  | "image/x-icon"
  | "image/svg+xml"
  | "image/gif"
  | "image/jpeg"
  | "image/webp";

type Candidate = { url: string; label: string; expected: number };

/**
 * An https URL PwrGit may fetch for an icon: default port, no credentials,
 * and a host that is a public name by `emailIconDomain`'s rule (no IP
 * literals, no localhost).
 */
export function safeIconUrl(raw: string, base?: string): string | null {
  let url: URL;
  try {
    url = base === undefined ? new URL(raw) : new URL(raw, base);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.port !== "" || url.username !== "" || url.password !== "") {
    return null;
  }
  if (emailIconDomain(`icon@${url.hostname}`) === null) return null;
  url.hash = "";
  return url.toString();
}

/**
 * The icon links in a page's HTML, with the size each promises. Mask icons are
 * left out: they are one-colour silhouettes meant to be tinted.
 */
export function parseIconLinks(html: string, baseUrl: string): Candidate[] {
  const found: Candidate[] = [];
  // Relative hrefs resolve against the page's <base href> when it has one.
  const baseTag = /<base\b[^>]*>/i.exec(html)?.[0];
  const baseHref = baseTag === undefined ? undefined : parseAttributes(baseTag.replace(/^<base\b/i, "<link")).get("href");
  const base = baseHref === undefined ? baseUrl : safeIconUrl(decodeEntities(baseHref.trim()), baseUrl) ?? baseUrl;
  const tags = html.match(/<link\b[^>]*>/gi) ?? [];
  for (const tag of tags) {
    const attrs = parseAttributes(tag);
    const rel = (attrs.get("rel") ?? "").toLowerCase().split(/\s+/).filter(Boolean);
    if (rel.includes("mask-icon")) continue;
    const kind = rel.find((token) => token === "icon" || token.startsWith("apple-touch-icon") || token === "fluid-icon");
    if (kind === undefined) continue;
    const href = attrs.get("href");
    if (href === undefined || href.trim() === "") continue;
    const url = safeIconUrl(decodeEntities(href.trim()), base);
    if (url === null) continue;
    const type = (attrs.get("type") ?? "").toLowerCase();
    const declared = largestDeclaredSize(attrs.get("sizes") ?? "");
    const isSvg = type === "image/svg+xml" || /\.svg(?:$|\?)/i.test(url);
    const expected = isSvg
      ? SVG_SCORE
      : declared ?? (kind.startsWith("apple-touch-icon") ? 180 : kind === "fluid-icon" ? 512 : 32);
    const label = kind === "icon" ? (isSvg ? "icon · SVG" : `icon${declared === null ? "" : ` · ${declared}px`}`) : kind;
    found.push({ url, label, expected });
  }
  return found;
}

/**
 * Ask a domain for its icons: known sources first, then its home page's links
 * and /favicon.ico. Icons are ranked best first: scalable, then largest.
 */
export async function discoverDomainIcons(
  domain: string,
  transport: IconTransport
): Promise<IconDiscovery> {
  const known = KNOWN_SOURCES.get(domain);
  const candidates: Candidate[] = (known?.icons ?? []).map((url) => ({
    url,
    label: "mail icon",
    expected: 96
  }));
  // Any request that got no definitive answer (offline, timeout, 5xx, 429)
  // makes an empty result a non-answer: "this domain has no icon" is cached
  // for good, so it may only be concluded from definitive answers.
  let uncertain = false;
  const fetchDefinitive = async (url: string, kind: "page" | "icon", maxBytes: number): Promise<IconFetchResult | null> => {
    try {
      const result = await transport.get(url, kind, maxBytes);
      if (isDefinitiveStatus(result.status)) return result;
    } catch {
      // Falls through: no answer.
    }
    uncertain = true;
    return null;
  };

  const pages =
    known?.pages ??
    (known?.icons !== undefined
      ? []
      : [`https://${domain}/`, ...(domain.startsWith("www.") ? [] : [`https://www.${domain}/`])]);
  for (const page of pages) {
    const result = await fetchDefinitive(page, "page", DOMAIN_ICON_MAX_HTML_BYTES);
    if (result === null) continue;
    if (result.status >= 200 && result.status < 300) {
      const html = new TextDecoder().decode(result.bytes);
      candidates.push(...parseIconLinks(html, result.url));
    }
    const favicon = safeIconUrl("/favicon.ico", result.url);
    if (favicon !== null) candidates.push({ url: favicon, label: "favicon.ico", expected: 24 });
    break;
  }

  const ordered = uniqueByUrl(candidates)
    .sort((a, b) => b.expected - a.expected)
    .slice(0, DOMAIN_ICON_MAX_DOWNLOADS);
  // Downloaded together: a slow or dead icon URL costs one timeout, not one
  // per candidate. Results are read back in candidate order, so ranking and
  // duplicate removal do not depend on which answered first.
  const results = await Promise.all(
    ordered.map((candidate) => fetchDefinitive(candidate.url, "icon", DOMAIN_ICON_MAX_BYTES))
  );
  const icons: FoundIcon[] = [];
  const seen = new Set<string>();
  ordered.forEach((candidate, index) => {
    const result = results[index];
    if (result === null || result === undefined || result.status < 200 || result.status >= 300) return;
    const sniffed = sniffIcon(result.bytes);
    if (sniffed === null) return;
    if (sniffed.width !== undefined && sniffed.width < 16) return;
    const id = createHash("sha256").update(result.bytes).digest("hex").slice(0, 24);
    if (seen.has(id)) return;
    seen.add(id);
    icons.push({
      id,
      label: sniffed.width === undefined ? candidate.label : `${candidate.label.replace(/ · \d+px$/, "")} · ${sniffed.width}px`,
      mimeType: sniffed.mimeType,
      ...(sniffed.width === undefined ? {} : { width: sniffed.width }),
      bytes: result.bytes
    });
  });
  if (icons.length === 0 && uncertain) return { answered: false };
  // A stable sort keeps candidate order among equal scores.
  icons.sort((a, b) => iconScore(b) - iconScore(a));
  return { answered: true, icons: icons.slice(0, DOMAIN_ICON_MAX_KEPT) };
}

/** A status that says what the URL holds: anything but a server failure or
 *  rate limiting, which say only "not now". */
function isDefinitiveStatus(status: number): boolean {
  return status < 500 && status !== 429 && status !== 408;
}

const SVG_SCORE = 1024;

function iconScore(icon: FoundIcon): number {
  if (icon.mimeType === "image/svg+xml") return SVG_SCORE;
  return icon.width ?? 64;
}

/** What the bytes really are, by their magic numbers, and how wide. A soft
 *  404 that answers 200 with an HTML page is refused here. */
export function sniffIcon(bytes: Uint8Array): { mimeType: IconMimeType; width?: number } | null {
  const b = bytes;
  if (b.length >= 24 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) {
    return { mimeType: "image/png", width: readU32BE(b, 16) };
  }
  if (b.length >= 22 && b[0] === 0 && b[1] === 0 && b[2] === 1 && b[3] === 0) {
    const count = b[4]! | (b[5]! << 8);
    if (count === 0) return null;
    let width = 0;
    for (let i = 0; i < count && 6 + i * 16 < b.length; i += 1) {
      const w = b[6 + i * 16]!;
      width = Math.max(width, w === 0 ? 256 : w);
    }
    return { mimeType: "image/x-icon", width };
  }
  if (b.length >= 10 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38) {
    return { mimeType: "image/gif", width: b[6]! | (b[7]! << 8) };
  }
  if (b.length >= 4 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) {
    const width = jpegWidth(b);
    return width === undefined ? { mimeType: "image/jpeg" } : { mimeType: "image/jpeg", width };
  }
  if (
    b.length >= 12 &&
    String.fromCharCode(b[0]!, b[1]!, b[2]!, b[3]!) === "RIFF" &&
    String.fromCharCode(b[8]!, b[9]!, b[10]!, b[11]!) === "WEBP"
  ) {
    return { mimeType: "image/webp" };
  }
  const head = new TextDecoder().decode(b.subarray(0, 2048)).replace(/^﻿/, "").trimStart();
  if (/^(?:<\?xml[^>]*>\s*)?(?:<!--[\s\S]*?-->\s*|<!DOCTYPE[^>]*>\s*)*<svg[\s>]/i.test(head)) {
    return { mimeType: "image/svg+xml" };
  }
  return null;
}

function readU32BE(b: Uint8Array, at: number): number {
  return ((b[at]! << 24) | (b[at + 1]! << 16) | (b[at + 2]! << 8) | b[at + 3]!) >>> 0;
}

function jpegWidth(b: Uint8Array): number | undefined {
  let i = 2;
  while (i + 9 < b.length) {
    if (b[i] !== 0xff) return undefined;
    const marker = b[i + 1]!;
    const length = (b[i + 2]! << 8) | b[i + 3]!;
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return (b[i + 7]! << 8) | b[i + 8]!;
    }
    i += 2 + length;
  }
  return undefined;
}

function parseAttributes(tag: string): Map<string, string> {
  const attrs = new Map<string, string>();
  const pattern = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*(?:=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  // Skip the tag name itself.
  const body = tag.replace(/^<link\b/i, "").replace(/\/?>$/, "");
  for (const match of body.matchAll(pattern)) {
    const name = match[1]!.toLowerCase();
    if (!attrs.has(name)) attrs.set(name, match[2] ?? match[3] ?? match[4] ?? "");
  }
  return attrs;
}

function largestDeclaredSize(sizes: string): number | null {
  if (sizes.toLowerCase().includes("any")) return SVG_SCORE;
  let largest: number | null = null;
  for (const match of sizes.matchAll(/(\d+)x(\d+)/gi)) {
    const width = Number(match[1]);
    if (Number.isSafeInteger(width) && (largest === null || width > largest)) largest = width;
  }
  return largest;
}

function decodeEntities(value: string): string {
  return value
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#x2f;|&#47;/gi, "/");
}

function uniqueByUrl(candidates: Candidate[]): Candidate[] {
  const byUrl = new Map<string, Candidate>();
  for (const candidate of candidates) {
    const existing = byUrl.get(candidate.url);
    if (existing === undefined || candidate.expected > existing.expected) byUrl.set(candidate.url, candidate);
  }
  return [...byUrl.values()];
}
