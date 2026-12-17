import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  discoverDomainIcons,
  parseIconLinks,
  safeIconUrl,
  sniffIcon
} from "./domain-icons";
import { ico, png, SVG, tableTransport, text } from "./domain-icon-fixtures";

// The head of pwrdrvr.com's real home page, 2026-12.
const PWRDRVR_HEAD = `
<link rel="icon" type="image/x-icon" href="/favicon.ico">
<link rel="icon" type="image/svg+xml" href="/favicon.svg">
<link rel="icon" type="image/png" sizes="48x48" href="/favicon-48x48.png">
<link rel="icon" type="image/png" sizes="32x32" href="/favicon-32x32.png">
<link rel="apple-touch-icon" sizes="180x180" href="/apple-touch-icon.png">
<link rel="mask-icon" href="/safari-pinned-tab.svg" color="#6d4aff">`;

describe("parseIconLinks", () => {
  it("reads every icon link, resolved against the page, and skips mask icons", () => {
    const found = parseIconLinks(PWRDRVR_HEAD, "https://pwrdrvr.com/");
    expect(found.map((c) => c.url)).toEqual([
      "https://pwrdrvr.com/favicon.ico",
      "https://pwrdrvr.com/favicon.svg",
      "https://pwrdrvr.com/favicon-48x48.png",
      "https://pwrdrvr.com/favicon-32x32.png",
      "https://pwrdrvr.com/apple-touch-icon.png"
    ]);
    expect(found.find((c) => c.url.endsWith("apple-touch-icon.png"))?.expected).toBe(180);
  });

  it("drops links a lookup must never follow", () => {
    const html = `
      <link rel="icon" href="http://pwrdrvr.com/plain.png">
      <link rel=icon href=https://10.0.0.1/x.png>
      <link rel='shortcut icon' href='https://localhost/x.png'>
      <link rel="icon" href="javascript:alert(1)">
      <link rel="icon" href="https://cdn.example.net/ok.png?a=1&amp;b=2">`;
    expect(parseIconLinks(html, "https://pwrdrvr.com/").map((c) => c.url)).toEqual([
      "https://cdn.example.net/ok.png?a=1&b=2"
    ]);
  });
});

describe("parseIconLinks › <base href>", () => {
  it("resolves relative icon links against the page's base, not its address", () => {
    const html = '<base href="https://cdn.acme.dev/site/"><link rel="icon" href="icon.png"><link rel="icon" href="/root.png">';
    expect(parseIconLinks(html, "https://acme.dev/").map((c) => c.url)).toEqual([
      "https://cdn.acme.dev/site/icon.png",
      "https://cdn.acme.dev/root.png"
    ]);
  });

  it("ignores a base that a lookup may not follow", () => {
    const html = '<base href="http://10.0.0.1/"><link rel="icon" href="icon.png">';
    expect(parseIconLinks(html, "https://acme.dev/").map((c) => c.url)).toEqual(["https://acme.dev/icon.png"]);
  });
});

describe("safeIconUrl", () => {
  it("only ever answers https on a public name with no credentials or port", () => {
    const host = fc.oneof(
      fc.constantFrom("pwrdrvr.com", "localhost", "127.0.0.1", "[::1]", "printer.local", "a.internal", "192.168.1.1"),
      fc.domain()
    );
    fc.assert(
      fc.property(fc.constantFrom("https", "http", "file", "ftp"), fc.constantFrom("", "user:pw@"), host, fc.constantFrom("", ":8443"), (scheme, creds, h, port) => {
        const answer = safeIconUrl(`${scheme}://${creds}${h}${port}/favicon.ico`);
        if (answer === null) return;
        const url = new URL(answer);
        expect(url.protocol).toBe("https:");
        expect(url.username + url.password + url.port).toBe("");
        expect(url.hostname).not.toMatch(/^(?:\d+\.){3}\d+$|^\[|localhost|\.local$|\.internal$/);
      })
    );
  });
});

describe("sniffIcon", () => {
  it("reads the real type and width from the bytes", () => {
    expect(sniffIcon(png(180))).toEqual({ mimeType: "image/png", width: 180 });
    expect(sniffIcon(ico([16, 32, 0]))).toEqual({ mimeType: "image/x-icon", width: 256 });
    expect(sniffIcon(SVG)).toEqual({ mimeType: "image/svg+xml" });
  });

  it("refuses a soft 404 page served where an icon should be", () => {
    expect(sniffIcon(text("<!doctype html><html><body>Not found</body></html>"))).toBeNull();
    expect(sniffIcon(new Uint8Array())).toBeNull();
  });
});

describe("discoverDomainIcons", () => {
  it("ranks a domain's icons scalable first, then largest, and drops duplicates", async () => {
    const transport = tableTransport({
      "https://pwrdrvr.com/": { bytes: text(PWRDRVR_HEAD) },
      "https://pwrdrvr.com/favicon.ico": { bytes: ico([16, 32, 48]) },
      "https://pwrdrvr.com/favicon.svg": { bytes: SVG },
      "https://pwrdrvr.com/favicon-48x48.png": { bytes: png(48) },
      // Same bytes as the 48px file: one tile, not two.
      "https://pwrdrvr.com/favicon-32x32.png": { bytes: png(48) },
      "https://pwrdrvr.com/apple-touch-icon.png": { bytes: png(180) }
    });
    const found = await discoverDomainIcons("pwrdrvr.com", transport);
    expect(found.answered).toBe(true);
    if (!found.answered) return;
    expect(found.icons.map((icon) => [icon.mimeType, icon.width])).toEqual([
      ["image/svg+xml", undefined],
      ["image/png", 180],
      ["image/png", 48],
      ["image/x-icon", 48]
    ]);
    expect(transport.asked).not.toContain("https://www.pwrdrvr.com/");
  });

  it("goes to the mail product's icon for a webmail domain, never the sign-in page", async () => {
    const transport = tableTransport({
      "https://www.gstatic.com/images/branding/product/2x/gmail_2020q4_48dp.png": { bytes: png(96) }
    });
    const found = await discoverDomainIcons("gmail.com", transport);
    expect(found).toMatchObject({ answered: true, icons: [{ width: 96 }] });
    expect(transport.asked.some((url) => url.startsWith("https://gmail.com"))).toBe(false);
  });

  it("tries www. and then /favicon.ico when the bare domain does not answer", async () => {
    const transport = tableTransport({
      "https://www.acme.dev/": { url: "https://www.acme.dev/home", bytes: text("<title>no icons</title>") },
      "https://www.acme.dev/favicon.ico": { bytes: ico([32]) }
    });
    const found = await discoverDomainIcons("acme.dev", transport);
    expect(found).toMatchObject({ answered: true, icons: [{ mimeType: "image/x-icon", width: 32 }] });
  });

  it("is an answer with no icons when the domain answers but has none, and no answer when nothing does", async () => {
    const empty = tableTransport({
      "https://acme.dev/": { bytes: text("<title>hi</title>") },
      "https://acme.dev/favicon.ico": { status: 404, bytes: text("nope") }
    });
    expect(await discoverDomainIcons("acme.dev", empty)).toEqual({ answered: true, icons: [] });
    expect(await discoverDomainIcons("acme.dev", tableTransport({}))).toEqual({ answered: false });
  });
});

describe("discoverDomainIcons › concurrent downloads", () => {
  it("ranks and de-duplicates the same way whatever order the downloads answer in", async () => {
    const files: Record<string, Uint8Array> = {
      "https://pwrdrvr.com/favicon.ico": ico([16, 32, 48]),
      "https://pwrdrvr.com/favicon.svg": SVG,
      "https://pwrdrvr.com/favicon-48x48.png": png(48),
      "https://pwrdrvr.com/favicon-32x32.png": png(48),
      "https://pwrdrvr.com/apple-touch-icon.png": png(180)
    };
    const page = { "https://pwrdrvr.com/": { bytes: text(PWRDRVR_HEAD) } };
    await fc.assert(
      fc.asyncProperty(fc.scheduler(), fc.subarray(Object.keys(files)), async (s, failing) => {
        // Oracle: the same site, answered one request at a time in order.
        const answering = Object.fromEntries(
          Object.entries(files)
            .filter(([url]) => !failing.includes(url))
            .map(([url, bytes]) => [url, { bytes }])
        );
        const expected = await discoverDomainIcons("pwrdrvr.com", tableTransport({ ...page, ...answering }));
        const transport = {
          get: s.scheduleFunction(async (url: string) => {
            if (url === "https://pwrdrvr.com/") return { url, status: 200, bytes: text(PWRDRVR_HEAD) };
            if (failing.includes(url)) throw new Error("offline");
            return { url, status: 200, bytes: files[url]! };
          })
        };
        const found = discoverDomainIcons("pwrdrvr.com", transport);
        await s.waitFor(found);
        const ids = (r: Awaited<typeof found>) => (r.answered ? r.icons.map((icon) => [icon.id, icon.label]) : null);
        expect(ids(await found)).toEqual(ids(expected));
      }),
      { numRuns: Number(process.env["MBT_RUNS"] ?? 100) }
    );
  });
});
