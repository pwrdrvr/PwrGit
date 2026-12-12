import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { _electron as electron, expect, test, type ElectronApplication, type Page } from "@playwright/test";
import fc from "fast-check";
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
  reset: () => Promise<void>;
  checkPhases: (version: string) => Phase[];
  emit: (events: Phase["events"]) => Promise<void>;
  notice: (on: boolean) => Promise<void>;
  crowd: (n: number) => Promise<void>;
  add: (i: number) => Promise<void>;
  remove: (i: number) => Promise<void>;
  restartFails: (message: string | undefined) => void;
  click: (label: string) => Promise<boolean>;
  counts: () => Promise<{ observe: number; hostWrites: number }>;
  resetCounts: () => void;
  hostPointer: () => Promise<{ overflows: boolean; pointerEvents: string; attr: string | undefined; insets: number[]; crushed: string[] }>;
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
  // PWRGIT_HARNESS_SLOWRAF=<ms> rehearses a CI runner's starved frames.
  const search = new URLSearchParams();
  if (theme === "dark") search.set("theme", "dark");
  const slowRaf = process.env["PWRGIT_HARNESS_SLOWRAF"];
  if (slowRaf !== undefined && slowRaf !== "") search.set("slowraf", slowRaf);
  url.search = search.toString();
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
  await expect.poll(hostPointer).toMatchObject({ overflows: false, pointerEvents: "none", insets: [16], crushed: [] });
  const offer = (await measure()).card!;
  await page.evaluate(() => (window as unknown as { __harness: Harness }).__harness.crowd(12));
  // A full column scrolls: it never crushes a card below its own content,
  // and the 9px scrollbar it grows does not push the cards in (the update
  // card would narrow and rewrap).
  await expect.poll(hostPointer).toMatchObject({ overflows: true, pointerEvents: "auto", crushed: [] });
  const state = await hostPointer();
  expect(state.insets, JSON.stringify(state.insets)).toEqual(state.insets.map(() => 16));
  const crowded = (await measure()).card!;
  expect(crowded.width).toBeCloseTo(offer.width, 1);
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

// ---------------------------------------------------------------------------
// Models. Committed run counts stay small (each run reloads the page);
// PWRGIT_MODEL_RUNS raises them for a local search.

// The card model needs no frames, so it stays cheap even on a CI runner that
// draws about one frame a second; the stack model waits a frame per step, so
// CI keeps it short. Locally: 500 card and 200 stack runs found nothing past
// the pinned cases.
const CARD_RUNS = Number(process.env["PWRGIT_MODEL_RUNS"] ?? 25);
const RUNS = Number(process.env["PWRGIT_MODEL_RUNS"] ?? 4);
const call = <K extends keyof Harness>(name: K, ...args: unknown[]) =>
  page.evaluate(
    ([n, a]) => {
      const harness = (window as unknown as { __harness: Record<string, (...x: unknown[]) => unknown> }).__harness;
      return harness[n as string]!(...(a as unknown[]));
    },
    [name, args] as const
  ) as Promise<Harness[K] extends (...x: never[]) => infer R ? Awaited<R> : never>;

async function setHeight(width: number, height: number): Promise<void> {
  await app.evaluate(({ BrowserWindow }, [w, hh]) => {
    BrowserWindow.getAllWindows()[0]!.setContentSize(w!, hh!);
  }, [width, height]);
  await expect.poll(() => page.evaluate(() => innerHeight)).toBe(height);
}

const VERSION = fc.oneof(
  fc.constantFrom("0.75.1", "1.0.0"),
  fc.tuple(fc.nat(999), fc.nat(999), fc.nat(999), fc.option(fc.tuple(fc.constantFrom("alpha", "beta", "rc"), fc.nat(999)), { nil: undefined }))
    .map(([a, b, c, pre]) => `${a}.${b}.${c}${pre === undefined ? "" : `-${pre[0]}.${pre[1]}`}`)
);
const MB = 1024 * 1024;
type UpdateOp =
  | { kind: "menuCheck" }
  | { kind: "available"; version: string }
  | { kind: "downloading"; version: string; percent?: number; bytes?: { transferred: number; total: number; rate: number } }
  | { kind: "downloaded"; version: string; viaMenu: boolean }
  | { kind: "canceled"; version: string }
  | { kind: "failed" }
  | { kind: "restartFails" }
  | { kind: "dismiss" }
  | { kind: "cancelClick" };
const UPDATE_OP: fc.Arbitrary<UpdateOp> = fc.oneof(
  { arbitrary: fc.constant({ kind: "menuCheck" } as const), weight: 2 },
  { arbitrary: VERSION.map((version) => ({ kind: "available", version }) as const), weight: 1 },
  {
    arbitrary: fc.record({
      version: VERSION,
      percent: fc.option(fc.double({ min: -5, max: 120, noNaN: true }), { nil: undefined }),
      bytes: fc.option(fc.record({
        transferred: fc.integer({ min: 0, max: 4_000 * MB }),
        total: fc.integer({ min: 1, max: 4_000 * MB }),
        rate: fc.integer({ min: 0, max: 90 * MB })
      }), { nil: undefined })
    }).map((r) => ({ kind: "downloading", ...r }) as UpdateOp),
    weight: 4
  },
  { arbitrary: fc.record({ version: VERSION, viaMenu: fc.boolean() }).map((r) => ({ kind: "downloaded", ...r }) as const), weight: 2 },
  { arbitrary: VERSION.map((version) => ({ kind: "canceled", version }) as const), weight: 1 },
  { arbitrary: fc.constant({ kind: "failed" } as const), weight: 1 },
  { arbitrary: fc.constant({ kind: "restartFails" } as const), weight: 1 },
  { arbitrary: fc.constant({ kind: "dismiss" } as const), weight: 1 },
  { arbitrary: fc.constant({ kind: "cancelClick" } as const), weight: 1 }
);

/** What the app's two channels and the card's own buttons can do. */
async function apply(op: UpdateOp): Promise<void> {
  switch (op.kind) {
    case "menuCheck":
      return emitEvents([["app:updateCheckResult", { status: "checking" }], ["app:updateStatus", { status: "checking" }]]);
    case "available":
      return emitEvents([["app:updateStatus", { status: "available", version: op.version }]]);
    case "downloading":
      return emitEvents([["app:updateStatus", {
        status: "downloading", version: op.version,
        ...(op.percent === undefined ? {} : { percent: op.percent }),
        ...(op.bytes === undefined ? {} : { transferred: op.bytes.transferred, total: op.bytes.total, bytesPerSecond: op.bytes.rate })
      }]]);
    case "downloaded":
      return emitEvents([
        ["app:updateStatus", { status: "downloaded", version: op.version }],
        ...(op.viaMenu ? [["app:updateCheckResult", { status: "downloaded", version: op.version }] as [string, unknown]] : [])
      ]);
    case "canceled":
      return emitEvents([["app:updateStatus", { status: "canceled", version: op.version }], ["app:updateCheckResult", { status: "canceled", version: op.version }]]);
    case "failed":
      return emitEvents([["app:updateStatus", { status: "error", message: "Network down" }], ["app:updateCheckResult", { status: "error", message: "Network down" }]]);
    case "restartFails":
      await call("restartFails", "Restart refused.");
      await call("click", "Restart");
      return;
    case "dismiss":
      await call("click", "Dismiss");
      return;
    case "cancelClick":
      await call("click", "Cancel");
      return;
  }
}

test("model: any sequence the updater can send keeps the update card in one unclipped box", async () => {
  test.setTimeout(30_000 + CARD_RUNS * 10_000);
  await boot(1280);
  await fc.assert(
    fc.asyncProperty(
      fc.integer({ min: 440, max: 1600 }),
      fc.array(UPDATE_OP, { minLength: 1, maxLength: 12 }),
      async (width, ops) => {
        // A remount per run (shrinking included), not a reload: same clean
        // state, a fraction of the time.
        if ((await page.evaluate(() => innerWidth)) !== width) {
          await app.evaluate(({ BrowserWindow }, [w, hh]) => {
            BrowserWindow.getAllWindows()[0]!.setContentSize(w!, hh!);
          }, [width, HEIGHT]);
          await expect.poll(() => page.evaluate(() => innerWidth)).toBe(width);
        }
        await call("reset");
        let canonical: Measure | null = null;
        for (const [i, op] of ops.entries()) {
          await apply(op);
          const m = await measure();
          if (m.card === null || m.failure) continue;
          const where = `step ${i} ${JSON.stringify(op)}`;
          expect(m.clipped, where).toEqual([]);
          if (canonical === null) {
            canonical = m;
            continue;
          }
          expect(near(m.card, canonical.card!), `${where}: card ${JSON.stringify(m.card)} vs ${JSON.stringify(canonical.card)}`).toBe(true);
          expect(m.trailing, where).not.toBeNull();
          expect(near(m.trailing!.box, canonical.trailing!.box), `${where}: trailing ${JSON.stringify(m.trailing)} vs ${JSON.stringify(canonical.trailing)}`).toBe(true);
        }
      }
    ),
    { numRuns: CARD_RUNS }
  );
});

type StackOp = { kind: "add" } | { kind: "remove"; pick: number } | { kind: "height"; height: number } | { kind: "offer"; on: boolean };
const STACK_OP: fc.Arbitrary<StackOp> = fc.oneof(
  { arbitrary: fc.constant({ kind: "add" } as const), weight: 4 },
  { arbitrary: fc.nat().map((pick) => ({ kind: "remove", pick }) as const), weight: 2 },
  { arbitrary: fc.integer({ min: 600, max: 1100 }).map((height) => ({ kind: "height", height }) as const), weight: 1 },
  { arbitrary: fc.boolean().map((on) => ({ kind: "offer", on }) as const), weight: 1 }
);

test("model: the stack takes the pointer exactly while it scrolls, and never crushes a card", async () => {
  test.setTimeout(30_000 + RUNS * 10_000);
  await boot(1280);
  await fc.assert(
    fc.asyncProperty(fc.array(STACK_OP, { minLength: 1, maxLength: 24 }), async (ops) => {
      await setHeight(1280, HEIGHT);
      await call("reset");
      let next = 0;
      const live: number[] = [];
      for (const [i, op] of ops.entries()) {
        if (op.kind === "add") {
          live.push(next);
          await call("add", next++);
        } else if (op.kind === "remove") {
          if (live.length === 0) continue;
          await call("remove", live.splice(op.pick % live.length, 1)[0]!);
        } else if (op.kind === "height") {
          await setHeight(1280, op.height);
        } else {
          await emitEvents([["app:updateStatus", op.on ? { status: "downloaded", version: "0.75.1" } : { status: "idle" }]]);
        }
        const state = await call("hostPointer");
        const where = `step ${i} ${JSON.stringify(op)}: ${JSON.stringify(state)}`;
        expect(state.attr ?? "false", where).toBe(String(state.overflows));
        expect(state.pointerEvents, where).toBe(state.overflows ? "auto" : "none");
        expect(state.crushed, where).toEqual([]);
        // The column's scrollbar must not push the cards in when it appears:
        // every card keeps its 16px inset, scrolling or not.
        expect(state.insets.every((inset) => Math.abs(inset - 16) < 0.5), where).toBe(true);
      }
      await setHeight(1280, HEIGHT);
    }),
    { numRuns: RUNS }
  );
});

// ---------------------------------------------------------------------------
// Scaling: the host's overflow watch is work per card added, not per card
// standing. Re-observing every card on each arrival is O(n²) over a burst.

for (const n of [4, 8, 16]) {
  test(`adding ${n} cards one at a time observes each card once and writes only on a flip`, async () => {
    test.setTimeout(120_000);
    await boot(1280);
    await call("resetCounts");
    for (let i = 0; i < n; i++) await call("add", i);
    // Then a running download, which resizes nothing.
    await apply({ kind: "menuCheck" });
    for (let p = 0; p <= 100; p += 5) {
      await apply({ kind: "downloading", version: "0.75.1", percent: p, bytes: { transferred: p * MB, total: 100 * MB, rate: 8 * MB } });
    }
    const counts = await call("counts");
    test.info().annotations.push({ type: "work", description: `n=${n} ${JSON.stringify(counts)}` });
    // One observe per card that arrived (n cards, then the update card).
    expect(counts.observe, JSON.stringify(counts)).toBeLessThanOrEqual(n + 1);
    // The attribute changes at most once (false -> true when the column fills).
    expect(counts.hostWrites, JSON.stringify(counts)).toBeLessThanOrEqual(1);
  });
}
