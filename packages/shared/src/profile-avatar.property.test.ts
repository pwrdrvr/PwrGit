import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  chooseProfileIcon,
  emailIconDomain,
  isProfileAvatar,
  type DomainIcon,
  type DomainIconSet,
  type ProfileAvatar
} from "./profile-avatar";

const label = fc.stringMatching(/^[a-z0-9](?:[a-z0-9-]{0,10}[a-z0-9])?$/);
const publicTld = fc.constantFrom("com", "io", "dev", "co", "org", "me", "uk");

describe("emailIconDomain", () => {
  it("answers the lowercased domain of any address on a public name", () => {
    fc.assert(
      fc.property(fc.string({ minLength: 1, maxLength: 12 }), fc.array(label, { minLength: 1, maxLength: 3 }), publicTld, fc.boolean(), (local, labels, tld, shout) => {
        const domain = [...labels, tld].join(".");
        const email = `${local.replace(/@/g, "")}x@${shout ? domain.toUpperCase() : domain}`;
        expect(emailIconDomain(email)).toBe(domain);
      })
    );
  });

  it("never answers an address that would send a request to the user's own network", () => {
    const ipv4 = fc.tuple(fc.nat(255), fc.nat(255), fc.nat(255), fc.nat(255)).map((parts) => parts.join("."));
    const local = fc
      .tuple(fc.array(label, { minLength: 1, maxLength: 2 }), fc.constantFrom("localhost", "local", "internal", "lan", "home", "test"))
      .map(([labels, tld]) => [...labels, tld].join("."));
    const odd = fc.constantFrom("[::1]", "localhost", "host", "a..b.com", "-a.com", "a_b.com", "a.com:8080", "");
    fc.assert(
      fc.property(fc.oneof(ipv4, local, odd), (domain) => {
        expect(emailIconDomain(`me@${domain}`)).toBeNull();
      })
    );
  });

  it("never answers an address whose last label is still being typed", () => {
    fc.assert(
      fc.property(fc.array(label, { minLength: 1, maxLength: 3 }), fc.stringMatching(/^[a-z0-9]$/), (labels, tld) => {
        expect(emailIconDomain(`me@${[...labels, tld].join(".")}`)).toBeNull();
      })
    );
  });

  it("looks up an internationalized domain by its ASCII form", () => {
    expect(emailIconDomain("anna@Bücher.de")).toBe("xn--bcher-kva.de");
    expect(emailIconDomain("me@0x7f.1")).toBeNull();
  });

  it("is null without a local part or an @", () => {
    expect(emailIconDomain("pwrdrvr.com")).toBeNull();
    expect(emailIconDomain("@pwrdrvr.com")).toBeNull();
    expect(emailIconDomain("")).toBeNull();
  });
});

const iconId = fc.stringMatching(/^[a-f0-9]{24}$/);
const icons = fc.uniqueArray(iconId, { maxLength: 5 }).map((ids) =>
  ids.map((id): DomainIcon => ({ id, src: `data:image/png;base64,${id}`, label: id }))
);
const set = fc.option(
  icons.map((list): DomainIconSet => ({ domain: "pwrdrvr.com", state: list.length > 0 ? "ready" : "none", icons: list })),
  { nil: null }
);
const avatar: fc.Arbitrary<ProfileAvatar | undefined> = fc.oneof(
  fc.constant(undefined),
  fc.constant({ kind: "monogram" } as const),
  iconId.map((id) => ({ kind: "domain-icon", iconId: id }) as const)
);

describe("chooseProfileIcon", () => {
  it("matches the oracle: monogram wins, then the chosen icon if present, then the best", () => {
    fc.assert(
      fc.property(avatar, set, fc.nat(), (choice, iconSet, pick) => {
        const list = iconSet?.icons ?? [];
        // Pick an id the set really has about half the time.
        const real =
          choice?.kind === "domain-icon" && list.length > 0 && pick % 2 === 0
            ? { kind: "domain-icon" as const, iconId: list[pick % list.length]!.id }
            : choice;
        const expected =
          real?.kind === "monogram"
            ? null
            : list.find((icon) => real?.kind === "domain-icon" && icon.id === real.iconId) ?? list[0] ?? null;
        expect(chooseProfileIcon(real, iconSet)).toBe(expected);
      })
    );
  });
});

describe("isProfileAvatar", () => {
  it("accepts every avatar the app writes and nothing with extra keys", () => {
    fc.assert(
      fc.property(avatar, (choice) => {
        if (choice !== undefined) expect(isProfileAvatar(choice)).toBe(true);
      })
    );
    expect(isProfileAvatar({ kind: "monogram", extra: 1 })).toBe(false);
    expect(isProfileAvatar({ kind: "domain-icon", iconId: "../../etc" })).toBe(false);
    expect(isProfileAvatar({ kind: "url", src: "https://x" })).toBe(false);
    expect(isProfileAvatar(null)).toBe(false);
  });
});
