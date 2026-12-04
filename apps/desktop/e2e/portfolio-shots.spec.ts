import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test, type CDPSession, type Page } from "@playwright/test";
import { launchApp, type AppHandle } from "./fixtures/electron-app";
import { DOCS_AUTHOR } from "./fixtures/docs-world";
import { createPortfolioWorld, type PortfolioWorld } from "./fixtures/portfolio-world";
import { setSidebarWidth } from "./fixtures/sidebar-width";
import {
  addRootAndExpand,
  branchRow,
  expandRepoGroup,
  expandWorktrees,
  primaryShortcut,
  repoGroup
} from "./fixtures/steps";

/**
 * Print-resolution captures of the built app in its LIGHT theme: 1600x1000
 * CSS px rendered at 2x, so every PNG is 3200x2000. `portfolio-renders.spec.ts`
 * is the harness half, for views the built app cannot reach without a forge.
 *
 * Opt-in, like the docs and design captures, and for the same reasons:
 *
 *   pnpm --filter @pwrgit/desktop test:portfolio-shots
 *
 * It launches the real app, so it runs in the PwrSuiteLab E2E VM
 * (docs/headed-e2e-pwrsuitelab.md). PNGs land in
 * `test-results/portfolio-shots/` unless PWRGIT_PORTFOLIO_SHOTS_DIR says
 * otherwise. Window content only: the capture comes from the page's own
 * compositor over CDP, never from the screen.
 */

const HERE = dirname(fileURLToPath(import.meta.url));
const OUT =
  process.env["PWRGIT_PORTFOLIO_SHOTS_DIR"] ??
  join(HERE, "..", "test-results", "portfolio-shots");
const SIZE = { width: 1600, height: 1000 };
const SCALE = 2;

let world: PortfolioWorld | null = null;
let handle: AppHandle | null = null;
let cdp: CDPSession | null = null;

test.skip(
  process.env["PWRGIT_PORTFOLIO_SHOTS"] !== "1",
  "opt-in: set PWRGIT_PORTFOLIO_SHOTS=1"
);

test.beforeAll(() => {
  mkdirSync(OUT, { recursive: true });
});

test.afterEach(async ({}, testInfo) => {
  const h = handle;
  const w = world;
  handle = null;
  world = null;
  cdp = null;
  try {
    if (h === null) return;
    if (testInfo.status !== testInfo.expectedStatus) {
      // A blind capture run is only debuggable from what it leaves behind.
      const stem = join(OUT, `_failed-${testInfo.title.replace(/[^a-z0-9]+/gi, "-")}-r${testInfo.retry}`);
      try {
        await h.window.screenshot({ path: `${stem}.png` });
        writeFileSync(`${stem}.txt`, await h.window.locator("body").innerText());
      } catch {
        /* the window may already be gone */
      }
    }
    await h.cleanup();
  } finally {
    // Even when the app's own cleanup throws: the repositories are temp trees
    // outside the checkout, and nothing else ever removes them.
    w?.cleanup();
  }
});

async function session(window: Page): Promise<CDPSession> {
  cdp ??= await window.context().newCDPSession(window);
  return cdp;
}

/** Give the page exactly SIZE to lay out in. A guest display smaller than the
 *  window cannot grant it, so fall back to a viewport override: layout and the
 *  capture below both follow the override, not the native window. */
async function sizeWindow(h: AppHandle): Promise<void> {
  const win = await h.app.browserWindow(h.window);
  await win.evaluate((w, size) => {
    w.setPosition(0, 0);
    w.setContentSize(size.width, size.height);
    // Every shot parks the pointer and waits, so the host's own cursor must
    // not be able to re-hover a row meanwhile (e2e/AGENTS.md, "where the
    // pointer is left resting"). Injected input still arrives.
    w.setIgnoreMouseEvents(true);
  }, SIZE);
  const read = (): Promise<{ w: number; h: number }> =>
    h.window.evaluate(() => ({ w: window.innerWidth, h: window.innerHeight }));
  await h.window.waitForTimeout(300);
  let inner = await read();
  if (inner.w !== SIZE.width || inner.h !== SIZE.height) {
    console.warn(`[portfolio] native content is ${inner.w}x${inner.h}; overriding the viewport`);
    await (await session(h.window)).send("Emulation.setDeviceMetricsOverride", {
      width: SIZE.width,
      height: SIZE.height,
      deviceScaleFactor: 0,
      mobile: false
    });
    await h.window.waitForTimeout(300);
    inner = await read();
  }
  expect(inner, "layout viewport").toEqual({ w: SIZE.width, h: SIZE.height });
}

async function openApp(): Promise<{ h: AppHandle; w: PortfolioWorld }> {
  const w = createPortfolioWorld();
  world = w;
  const h = await launchApp({
    theme: "light",
    worktreeRoot: w.box.worktreeRoot,
    identity: DOCS_AUTHOR
  });
  handle = h;
  await expect(h.window.locator("html")).toHaveAttribute("data-theme", "light");
  await sizeWindow(h);
  return { h, w };
}

/** Render the viewport at SCALE device pixels per CSS pixel, whatever the
 *  display's own factor is, and refuse anything that is not print-sized. */
async function shoot(window: Page, name: string): Promise<void> {
  await expect(window.locator("html")).toHaveAttribute("data-theme", "light");
  await window.evaluate(() => document.fonts.ready.then(() => undefined));
  // Off every row and control, so no hover strip or tooltip is in frame.
  await window.mouse.move(6, 6);
  await window.waitForTimeout(700);
  const client = await session(window);
  // `devicePixelRatio` is not the factor a capture is rendered at (a viewport
  // override reports 1 on a 2x display), so measure it from a probe capture.
  const probe = await client.send("Page.captureScreenshot", {
    format: "png",
    captureBeyondViewport: false,
    clip: { x: 0, y: 0, width: 16, height: 16, scale: 1 }
  });
  const native = Buffer.from(probe.data, "base64").readUInt32BE(16) / 16;
  const { data } = await client.send("Page.captureScreenshot", {
    format: "png",
    captureBeyondViewport: false,
    clip: { x: 0, y: 0, width: SIZE.width, height: SIZE.height, scale: SCALE / native }
  });
  const png = Buffer.from(data, "base64");
  const got = { w: png.readUInt32BE(16), h: png.readUInt32BE(20) };
  const want = { w: SIZE.width * SCALE, h: SIZE.height * SCALE };
  const sized = got.w === want.w && got.h === want.h;
  writeFileSync(join(OUT, `${sized ? "" : "_wrongsize-"}${name}.png`), png);
  expect(got, `${name}.png pixel size (native factor ${native})`).toEqual(want);
}

/** Put the lineage graph on its first row, so none is cut by the pane's edge.
 *  The graph centres HEAD in an animation frame once its rows land; a reset
 *  made before that scroll finishes is simply overridden. */
async function graphFromTheTop(window: Page): Promise<void> {
  const scroller = window.locator(".graph-scroll:visible").first();
  const top = (): Promise<number> => scroller.evaluate((el) => el.scrollTop);
  // Best effort: a HEAD near the top never scrolls at all.
  await expect
    .poll(top, { timeout: 5_000 })
    .toBeGreaterThan(0)
    .catch(() => undefined);
  let last = Number.NaN;
  await expect
    .poll(
      async () => {
        const now = await top();
        const still = now === last;
        last = now;
        return still;
      },
      { intervals: [300] }
    )
    .toBe(true);
  await scroller.evaluate((el) => el.scrollTo({ top: 0, behavior: "instant" }));
  await window.waitForTimeout(400);
  expect(await top(), "lineage graph is on its first row").toBe(0);
}

/** Add the world and open the repositories a visitor would have open. */
async function openWorkingSet(h: AppHandle, w: PortfolioWorld): Promise<void> {
  const { window } = h;
  await addRootAndExpand(window, h, w.box, "acme-api");
  // Wide enough that repository and branch names print whole.
  await setSidebarWidth(window, 420);
  await expandRepoGroup(window, w.primary);
  await expandWorktrees(window, w.primary);
}

test("01 main window: repositories, lineage and changes", async () => {
  test.setTimeout(180_000);
  const { h, w } = await openApp();
  const { window } = h;
  await openWorkingSet(h, w);

  await branchRow(window, "fix/session-timeout").first().click();
  await expect(window.getByTestId("rail")).toBeVisible();
  await expect(window.locator(".file-row").first()).toBeVisible({ timeout: 20_000 });
  await expect(
    window.locator(".ref-chip", { hasText: "fix/session-timeout" }).first()
  ).toBeVisible({ timeout: 20_000 });
  await graphFromTheTop(window);
  await shoot(window, "01-main-window");
  expect(
    await window.locator(".graph-scroll:visible").first().evaluate((el) => el.scrollTop),
    "lineage graph stayed on its first row through the capture"
  ).toBe(0);

  // A second composition of the same window, on the branch with two lanes of
  // work ahead of its upstream, to choose between when laying out the page.
  await branchRow(window, "feat/checkout-redesign").first().click();
  await expect(
    window.locator(".ref-chip", { hasText: "feat/checkout-redesign" }).first()
  ).toBeVisible({ timeout: 20_000 });
  await shoot(window, "alt-01-main-window-checkout-redesign");
});

test("02 an agent's rebase in progress", async () => {
  test.setTimeout(180_000);
  const { h, w } = await openApp();
  const { window } = h;
  await openWorkingSet(h, w);

  const banner = window.getByTestId("operation-banner");
  const rows = window
    .locator(".repo-block", { has: repoGroup(window, w.primary) })
    .locator(".wt-row");
  // Mid-rebase HEAD is detached, so the row may be labelled by branch or by
  // folder. Prefer either spelling; otherwise walk the rows to the banner.
  const named = rows.filter({ hasText: /cart-rounding/ });
  if ((await named.count()) > 0) {
    await named.first().click();
  } else {
    const count = await rows.count();
    for (let i = 0; i < count; i += 1) {
      await rows.nth(i).click();
      try {
        await banner.waitFor({ state: "visible", timeout: 4_000 });
        break;
      } catch {
        /* not this one */
      }
    }
  }
  await expect(banner).toBeVisible({ timeout: 20_000 });
  await expect(banner).toContainText("Rebase");
  await expect(banner).toContainText("step 1 of 3");
  await expect(banner).toContainText("1 conflicted path");
  await expect(window.getByRole("button", { name: /Abort rebase/ })).toBeVisible();
  await expect(window.getByRole("button", { name: /Continue rebase/ })).toBeVisible();
  await expect(
    window.locator(".file-row", { hasText: "totals.ts" }).first()
  ).toBeVisible({ timeout: 20_000 });
  await shoot(window, "02-agent-rebase-in-progress");
});

test("03 command palette across the working set", async () => {
  test.setTimeout(180_000);
  const { h, w } = await openApp();
  const { window } = h;
  await openWorkingSet(h, w);
  await branchRow(window, "feat/checkout-redesign").first().click();
  await expect(
    window.locator(".ref-chip", { hasText: "feat/checkout-redesign" }).first()
  ).toBeVisible({ timeout: 20_000 });

  const panel = window.locator(".overlay-panel");
  for (const [query, name] of [
    ["checkout", "03-command-palette"],
    ["acme", "alt-03-command-palette-acme"]
  ] as const) {
    await window.keyboard.press(primaryShortcut("k"));
    await expect(panel).toBeVisible();
    await window.locator(".overlay-search input").fill(query);
    await expect(window.locator(".overlay-result").first()).toBeVisible({ timeout: 20_000 });
    // Files trail the repository search, and status chips fill in lazily.
    await window.waitForTimeout(1_500);
    writeFileSync(join(OUT, `${name}.txt`), await panel.innerText());
    await shoot(window, name);
    await window.keyboard.press("Escape");
    await expect(panel).toBeHidden();
  }
});
