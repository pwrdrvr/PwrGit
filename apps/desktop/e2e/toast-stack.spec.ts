import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { _electron as electron, expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { cleanEnv } from "./fixtures/electron-app";
import { buildHarness } from "./harness/build";
import type { Box, Measure, Phase } from "./harness/toast-stack/main";

/**
 * The bottom-right toast stack, as properties over every phase of one update
 * check and every window width below.
 *
 * - **No layout shift.** From the first "Checking" tick to the Restart offer,
 *   the update card keeps one box and its trailing button one slot. The stack
 *   is bottom-anchored, so every pixel the card gained lifted its top and
 *   every card above it; and its message wrapped at a different width in each
 *   phase because the card was `max-content`.
 * - **The trailing slot is the way out.** Cancel there while downloading,
 *   Dismiss once ready: a click aimed at Cancel as the download lands must not
 *   hit Restart (PwrAgnt's Update Banner Phases review, finding 5).
 * - **No clipped shadows.** `.toast-host` scrolls, and a scroller clips its
 *   children's box-shadows to its own box. With one card that box IS the card,
 *   so the shadow vanished; with two, the shadow showed only where the host
 *   was wider than a card — a hard-edged grey slab beside the narrower one.
 *
 * Not the app: a Vite build of the real `ToastHost` and `app.css`
 * (`harness/toast-stack`) in a hidden Electron window, with contrived data.
 * `PWRGIT_HARNESS_SHOTS=<dir>` writes each phase and the two-card stack as PNGs.
 */

const HERE = dirname(fileURLToPath(import.meta.url));
const MAIN = join(HERE, "harness", "electron-main.cjs");
const WIDTHS = [1280, 640, 440];
const VERSIONS = ["0.75.1", "10.120.33-beta.12"];
const HEIGHT = 720;

type Harness = {
  ready: Promise<void>;
  checkPhases: (version: string) => Phase[];
  emit: (events: Phase["events"]) => Promise<void>;
  notice: (on: boolean) => Promise<void>;
  crowd: (n: number) => Promise<void>;
  hostPointer: () => { overflows: boolean; pointerEvents: string };
  measure: () => Measure;
};

let out: string;
let app: ElectronApplication;
let page: Page;

async function boot(width: number, theme: "light" | "dark" = "light"): Promise<void> {
  await app.evaluate(({ BrowserWindow }, [w, h]) => {
    BrowserWindow.getAllWindows()[0]!.setContentSize(w!, h!);
  }, [width, HEIGHT]);
  const url = new URL(page.url());
  url.search = theme === "dark" ? "?theme=dark" : "";
  await page.goto(url.toString());
  await page.waitForFunction(() => "__harness" in window);
  await page.evaluate(() => (window as unknown as { __harness: Harness }).__harness.ready);
  await expect.poll(() => page.evaluate(() => innerWidth)).toBe(width);
}

const phasesFor = (version: string) =>
  page.evaluate((v) => (window as unknown as { __harness: Harness }).__harness.checkPhases(v), version);
const emitEvents = (events: Phase["events"]) =>
  page.evaluate((e) => (window as unknown as { __harness: Harness }).__harness.emit(e), events);
const showNotice = () =>
  page.evaluate(() => (window as unknown as { __harness: Harness }).__harness.notice(true));
const measure = () =>
  page.evaluate(() => (window as unknown as { __harness: Harness }).__harness.measure());

async function walk(version: string, shots?: string): Promise<{ label: string; m: Measure }[]> {
  const phases = await phasesFor(version);
  const seen: { label: string; m: Measure }[] = [];
  for (const phase of phases) {
    await emitEvents(phase.events);
    const m = await measure();
    seen.push({ label: phase.label, m });
    if (shots !== undefined && m.card !== null) {
      await page.screenshot({
        path: join(shots, `phase-${seen.length}-${phase.label.replace(/[^\w]+/g, "-")}.png`),
        clip: { x: m.viewport.width - 520, y: m.viewport.height - 220, width: 520, height: 220 }
      });
    }
  }
  return seen;
}

const near = (a: Box, b: Box) =>
  Math.abs(a.x - b.x) < 0.5 && Math.abs(a.y - b.y) < 0.5 &&
  Math.abs(a.width - b.width) < 0.5 && Math.abs(a.height - b.height) < 0.5;

test.beforeAll(async () => {
  test.setTimeout(120_000);
  out = mkdtempSync(join(tmpdir(), "pwrgit-toast-stack-"));
  const html = await buildHarness("toast-stack", join(out, "dist"));
  app = await electron.launch({
    args: [
      "--disable-accelerated-video-decode",
      "--disable-accelerated-video-encode",
      ...(process.env["PWRGIT_E2E_DISABLE_GPU"] === "1" ? ["--disable-gpu"] : []),
      MAIN
    ],
    env: cleanEnv({
      PWRGIT_HARNESS_HTML: html,
      PWRGIT_HARNESS_WIDTH: String(WIDTHS[0]),
      PWRGIT_HARNESS_HEIGHT: String(HEIGHT)
    })
  });
  page = await app.firstWindow();
  await page.waitForFunction(() => "__harness" in window);
});

test.afterAll(async () => {
  await app?.close();
  if (out !== undefined) rmSync(out, { recursive: true, force: true });
});

for (const width of WIDTHS) {
  for (const version of VERSIONS) {
    test(`update card holds one box from Checking to Restart (${width}px, v${version})`, async () => {
      await boot(width);
      const seen = await walk(version);
      const first = seen[0]!;
      expect(first.m.card, "the checking card is drawn").not.toBeNull();
      for (const { label, m } of seen) {
        expect(m.card, `${label}: card drawn`).not.toBeNull();
        expect(near(m.card!, first.m.card!), `${label}: card ${JSON.stringify(m.card)} vs checking ${JSON.stringify(first.m.card)}`).toBe(true);
      }
    });

    test(`the trailing slot holds still and is always a way out (${width}px, v${version})`, async () => {
      await boot(width);
      const seen = await walk(version);
      const slot = seen.find(({ label }) => label === "available")!.m.trailing;
      expect(slot, "a version is known, so Cancel is offered").not.toBeNull();
      for (const { label, m } of seen) {
        expect(m.trailing, `${label}: trailing slot drawn (hidden while checking)`).not.toBeNull();
        expect(near(m.trailing!.box, slot!.box), `${label}: ${JSON.stringify(m.trailing)} vs ${JSON.stringify(slot)}`).toBe(true);
        if (label === "checking") continue;
        expect(m.trailing!.label, `${label}: trailing button`).toMatch(label === "downloaded" ? /^Dismiss/ : /^Cancel/);
      }
    });
  }

  test(`no card's shadow is clipped by the stack (${width}px)`, async () => {
    await boot(width);
    for (const cards of [1, 2]) {
      if (cards === 2) await showNotice();
      await emitEvents([["app:updateStatus", { status: "downloaded", version: "0.75.1" }]]);
      const m = await measure();
      expect(m.cards).toHaveLength(cards);
      for (const [i, { box, reach }] of m.cards.entries()) {
        // The window edge clips a shadow anyway; only what the host cuts off
        // inside the window is the bug.
        const left = Math.max(0, box.x - reach.left);
        const top = Math.max(0, box.y - reach.top);
        const right = Math.min(m.viewport.width, box.x + box.width + reach.right);
        const bottom = Math.min(m.viewport.height, box.y + box.height + reach.bottom);
        const where = `${cards} card(s), card ${i}: shadow ${JSON.stringify({ left, top, right, bottom })} vs clip ${JSON.stringify(m.clip)}`;
        expect(left, where).toBeGreaterThanOrEqual(m.clip.x - 0.5);
        expect(top, where).toBeGreaterThanOrEqual(m.clip.y - 0.5);
        expect(right, where).toBeLessThanOrEqual(m.clip.x + m.clip.width + 0.5);
        expect(bottom, where).toBeLessThanOrEqual(m.clip.y + m.clip.height + 0.5);
      }
    }
  });
}

test("the stack's scrollbar takes the pointer exactly while it scrolls", async () => {
  // The host lets the pointer through its padding so the shadow room around
  // the cards clicks through to the app. Its scrollbar is part of it, so an
  // overflowing column must take the pointer back or the bar can't be dragged.
  await boot(1280);
  const hostPointer = () =>
    page.evaluate(() => (window as unknown as { __harness: Harness }).__harness.hostPointer());
  await emitEvents([["app:updateStatus", { status: "downloaded", version: "0.75.1" }]]);
  await expect.poll(hostPointer).toEqual({ overflows: false, pointerEvents: "none" });
  await page.evaluate(() => (window as unknown as { __harness: Harness }).__harness.crowd(12));
  await expect.poll(hostPointer).toEqual({ overflows: true, pointerEvents: "auto" });
  // A full column scrolls; it never crushes a card below its own content.
  const crushed = await page.evaluate(() =>
    [...document.querySelectorAll<HTMLElement>(".toast-host > *")]
      .filter((card) => card.scrollHeight > card.clientHeight + 1)
      .map((card) => card.textContent?.slice(0, 40))
  );
  expect(crushed).toEqual([]);
});

test("shots", async () => {
  const shots = process.env["PWRGIT_HARNESS_SHOTS"];
  test.skip(shots === undefined || shots === "", "PWRGIT_HARNESS_SHOTS not set");
  mkdirSync(shots!, { recursive: true });
  for (const theme of ["light", "dark"] as const) {
    await boot(1280, theme);
    const dir = join(shots!, theme);
    mkdirSync(dir, { recursive: true });
    await walk("0.75.1", dir);
    await showNotice();
    const m = await measure();
    const top = Math.min(...m.cards.map((c) => c.box.y)) - 40;
    await page.screenshot({
      path: join(dir, "stack-two-cards.png"),
      clip: { x: m.viewport.width - 600, y: top, width: 600, height: m.viewport.height - top }
    });
  }
});
