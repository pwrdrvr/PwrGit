// What a profile shows in its avatar tile: its email domain's icon by
// default, or the name's monogram. Main looks a domain's icons up once and
// caches them (`profile:domainIcons`); this module holds the shapes and the
// one rule for which icon a profile draws.

/**
 * The profile's own choice. Absent means automatic: the domain's best icon
 * when it has one, otherwise the monogram.
 */
export type ProfileAvatar =
  | { kind: "monogram" }
  /** One of the domain's icons, by `DomainIcon.id`. A stale id (the
   *  domain was looked up again and that icon is gone) draws the best one. */
  | { kind: "domain-icon"; iconId: string };

/** One icon the email's domain offers, as bytes the renderer can draw. */
export type DomainIcon = {
  /** Stable while the icon's bytes are: a digest of them. */
  id: string;
  /** `data:` URL of the cached bytes; nothing ever loads from the network. */
  src: string;
  /** Where it came from, for the picker's tooltip, e.g. "apple-touch-icon · 180px". */
  label: string;
  /** Pixel width when known; absent for SVG. */
  width?: number;
};

/**
 * One domain's lookup. `icons` is best first. `checking` means no answer is
 * cached yet and main is asking; `none` means the domain answered and has no
 * usable icon; `unreachable` means the last look failed and main will try
 * again later on its own.
 */
export type DomainIconSet = {
  domain: string;
  state: "ready" | "none" | "checking" | "unreachable";
  icons: DomainIcon[];
  /** Epoch milliseconds the cached answer was taken, when there is one. */
  checkedAt?: number;
  /** For `unreachable`: when main will ask the domain again. A window still
   *  drawing the domain asks main then, since main retries only when read. */
  nextRetryAt?: number;
};

/**
 * The domain part of an email, lowercased, or null when the email has none a
 * lookup could use: no `@`, no dot, an IP literal, or a name that is local by
 * definition. The same rule runs in main before any request leaves the app.
 */
export function emailIconDomain(email: string): string | null {
  const at = email.lastIndexOf("@");
  if (at < 1) return null;
  const typed = email.slice(at + 1).trim().replace(/\.$/, "");
  // Only a bare name: anything URL syntax would read as a port, path,
  // credentials or escape is refused before parsing.
  if (typed === "" || /[\s:/?#@[\]\\%]/.test(typed)) return null;
  let domain: string;
  try {
    // The ASCII (punycode) form, lowercased: "bücher.de" → "xn--bcher-kva.de".
    domain = new URL(`https://${typed}/`).hostname;
  } catch {
    return null;
  }
  if (domain.length > 253 || !domain.includes(".")) return null;
  const labels = domain.split(".");
  if (labels.some((label) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) {
    return null;
  }
  const tld = labels[labels.length - 1]!;
  // An all-digit last label is an IPv4 literal, and these never name a
  // public site: asking them would probe the user's own network.
  if (/^\d+$/.test(tld)) return null;
  // Every top-level domain has at least two letters, so "me@acme.c" is an
  // address still being typed, not one to look up.
  if (tld.length < 2 || !/[a-z]/.test(tld)) return null;
  if (["localhost", "local", "internal", "lan", "home", "test", "invalid", "example"].includes(tld)) {
    return null;
  }
  return domain;
}

export function isProfileAvatar(value: unknown): value is ProfileAvatar {
  if (typeof value !== "object" || value === null) return false;
  const v = value as { kind?: unknown; iconId?: unknown };
  if (v.kind === "monogram") return Object.keys(v).length === 1;
  return (
    v.kind === "domain-icon" &&
    typeof v.iconId === "string" &&
    /^[a-f0-9]{8,64}$/.test(v.iconId) &&
    Object.keys(v).length === 2
  );
}

/**
 * The icon a profile draws, or null for its monogram. An explicit monogram
 * wins; otherwise the chosen icon if the domain still has it, else the best.
 */
export function chooseProfileIcon(
  avatar: ProfileAvatar | undefined,
  set: DomainIconSet | null
): DomainIcon | null {
  if (avatar?.kind === "monogram") return null;
  const icons = set?.icons ?? [];
  if (avatar?.kind === "domain-icon") {
    const chosen = icons.find((icon) => icon.id === avatar.iconId);
    if (chosen !== undefined) return chosen;
  }
  return icons[0] ?? null;
}

/** The first letter or number in the current workspace name. */
export function profileMonogram(name: string): string {
  return name.normalize("NFC").match(/[\p{L}\p{N}]\p{M}*/u)?.[0].toUpperCase() ?? "?";
}
