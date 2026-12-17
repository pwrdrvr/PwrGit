import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { _electron as electron, expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { cleanEnv } from "./fixtures/electron-app";
import { buildHarness } from "./harness/build";

/**
 * Same-named Clone results you can tell apart, in real Chromium layout
 * (`harness/clone-dialog`, a hidden window; jsdom has no layout):
 *
 * - The row you already forked leads, and says where ("your fork · o-dev +1").
 * - Each row's open button sits in the slot the row reserves for it: it never
 *   covers the row's text or chips, and nothing scrolls sideways, at the
 *   widest and the narrowest window the dialog is drawn at.
 * - Right-click opens the row's menu inside the window, with the original
 *   and each of your forks.
 *
 * `PWRGIT_HARNESS_SHOTS=<dir>` writes the rows and the open menu as PNGs.
 * Every account, repository and host is contrived.
 */

const HERE = dirname(fileURLToPath(import.meta.url));
const POLL_MS = 16;

type Harness = {
  ready: Promise<void>;
  mount: (options: object) => void;
  pending: () => { name: string; request: unknown }[];
  settle: (name: string, answer: unknown) => number;
  repository: (nameWithOwner: string, hostname?: string, extra?: object) => unknown;
};

const harness = <T, A = undefined>(page: Page, run: (h: Harness, arg: A) => T, arg?: A): Promise<T> =>
  page.evaluate(
    ([source, value]) =>
      // eslint-disable-next-line no-new-func
      new Function("h", "arg", `return (${source})(h, arg);`)(
        (window as unknown as { __harness: Harness }).__harness,
        value
      ) as T,
    [run.toString(), arg] as const
  );

async function frames(page: Page): Promise<void> {
  await page.evaluate(
    () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
  );
}

async function resize(app: ElectronApplication, page: Page, width: number, height: number): Promise<void> {
  await app.evaluate(({ BrowserWindow }, [w, h]) => {
    BrowserWindow.getAllWindows()[0]!.setContentSize(w!, h!);
  }, [width, height]);
  await page.waitForFunction(([w, h]) => window.innerWidth === w && window.innerHeight === h, [width, height], {
    polling: POLL_MS
  });
  await frames(page);
}

async function showLookalikes(page: Page): Promise<void> {
  await harness(page, (h) => h.mount({ existingForks: [
    { source: "KitewireMessenger/Courier-iOS", fork: "o-dev/Courier-iOS" },
    { source: "KitewireMessenger/Courier-iOS", fork: "northwind/courier-ios-next" }
  ] }));
  await page.waitForFunction(() =>
    document.querySelector(".clone-backdrop")?.getAnimations().every((a) => a.playState === "finished") ?? false,
  undefined, { polling: POLL_MS });
  await page.locator("#clone-source").fill("courier-ios");
  await page.waitForFunction(
    () => (window as unknown as { __harness: Harness }).__harness.pending().some((p) => p.name === "repo:searchCloneSources"),
    undefined,
    { timeout: 5_000, polling: POLL_MS }
  );
  // Three repositories with one name, the way a popular app's mirrors and
  // forks come back; the viewer forked the second one, twice.
  await harness(page, (h) => h.settle("repo:searchCloneSources", [
    h.repository("kitewire-labs/Courier-iOS", "github.com", {
      description: "Courier for iOS (mirror)", isFork: true,
      parent: { nameWithOwner: "KitewireMessenger/Courier-iOS", url: "https://github.com/KitewireMessenger/Courier-iOS" }
    }),
    h.repository("KitewireMessenger/Courier-iOS", "github.com", {
      description: "Courier for iOS",
      viewerForks: [
        { nameWithOwner: "o-dev/Courier-iOS", url: "https://github.com/o-dev/Courier-iOS" },
        { nameWithOwner: "northwind/courier-ios-next", url: "https://github.com/northwind/courier-ios-next" }
      ]
    }),
    h.repository("lanternfish/courier-ios", "github.com", {
      description: "Courier for iOS with a dark theme", isFork: true,
      parent: { nameWithOwner: "KitewireMessenger/Courier-iOS", url: "https://github.com/KitewireMessenger/Courier-iOS" }
    })
  ]));
  await expect(page.locator(".clone-source-row")).toHaveCount(3);
  await page.mouse.move(0, 0);
  await frames(page);
}

/** Every rectangle the row draws, against its open button's. */
function rowGeometry(page: Page) {
  return page.evaluate(() => {
    const body = document.querySelector<HTMLElement>(".clone-dialog__body")!;
    return {
      sideways: body.scrollWidth - body.clientWidth,
      rows: [...document.querySelectorAll<HTMLElement>(".clone-source-item")].map((item) => {
        const row = item.querySelector<HTMLElement>(".clone-source-row")!.getBoundingClientRect();
        const open = item.querySelector<HTMLElement>(".clone-source-row__open")!.getBoundingClientRect();
        const drawn = [...item.querySelectorAll<HTMLElement>(
          ".clone-source-row__copy strong, .clone-source-row__copy small, .clone-source-row .clone-chip"
        )]
          .map((el) => el.getBoundingClientRect())
          .filter((r) => r.width > 0);
        return {
          openInside: open.left >= row.left && open.right <= row.right && open.top >= row.top && open.bottom <= row.bottom,
          overlap: drawn.some((r) => r.right > open.left && r.left < open.right && r.bottom > open.top && r.top < open.bottom)
        };
      })
    };
  });
}

test.describe("Clone results you can tell apart", () => {
  let app: ElectronApplication;
  let page: Page;

  test.beforeAll(async () => {
    const out = mkdtempSync(join(tmpdir(), "pwrgit-clone-results-"));
    const html = await buildHarness("clone-dialog", join(out, "dist"));
    app = await electron.launch({
      args: [
        "--disable-accelerated-video-decode",
        "--disable-accelerated-video-encode",
        ...(process.env["PWRGIT_E2E_DISABLE_GPU"] === "1" ? ["--disable-gpu"] : []),
        join(HERE, "harness/electron-main.cjs")
      ],
      env: cleanEnv({ PWRGIT_HARNESS_HTML: html, PWRGIT_HARNESS_WIDTH: "1360", PWRGIT_HARNESS_HEIGHT: "860" })
    });
    page = await app.firstWindow();
    await page.waitForFunction(() => "__harness" in window, undefined, { polling: POLL_MS });
    await page.evaluate(() => (window as unknown as { __harness: Harness }).__harness.ready);
  });

  test.afterAll(async () => {
    await app?.close();
  });

  test("your fork leads, its button covers nothing, and its menu opens each fork", async () => {
    const shots = process.env["PWRGIT_HARNESS_SHOTS"];
    if (shots) mkdirSync(shots, { recursive: true });
    for (const [width, height] of [[1360, 860], [940, 700]] as const) {
      await resize(app, page, width, height);
      await showLookalikes(page);
      const rows = page.locator(".clone-source-row");
      await expect(rows.first()).toContainText("KitewireMessenger/Courier-iOS");
      await expect(rows.first().locator(".clone-chip--fork")).toHaveText("your fork · o-dev +1");
      // Picked (the first row is auto-picked), the fork card names the fork
      // that exists rather than offering to create one.
      const forkCard = page.locator(".clone-from__card", { hasText: "Your fork" });
      await expect(forkCard).toContainText("o-dev/Courier-iOS");
      await expect(forkCard).toContainText("on GitHub");
      await expect(forkCard).not.toContainText("will be created");
      const geometry = await rowGeometry(page);
      expect(geometry.sideways, `scrolls sideways at ${width}px`).toBeLessThanOrEqual(0);
      expect(geometry.rows, `open buttons at ${width}px`).toEqual(
        Array.from({ length: 3 }, () => ({ openInside: true, overlap: false }))
      );
      if (shots && width === 1360) {
        await page.locator(".clone-dialog").screenshot({ path: join(shots, "clone-results-forks.png") });
      }
    }

    await resize(app, page, 1360, 860);
    await showLookalikes(page);
    const box = (await page.locator(".clone-source-row").first().boundingBox())!;
    await page.mouse.click(box.x + box.width * 0.6, box.y + box.height / 2, { button: "right" });
    const menu = page.getByRole("menu", { name: "Actions for KitewireMessenger/Courier-iOS" });
    await expect(menu).toBeVisible();
    await expect(menu.getByRole("menuitem")).toHaveText([
      /^Open on GitHub/,
      /^Open o-dev\/Courier-iOS/,
      /^Open northwind\/courier-ios-next/,
      /^Copy link/,
      /^Copy owner\/name/
    ]);
    const inside = await menu.evaluate((el) => {
      const r = el.getBoundingClientRect();
      return r.left >= 0 && r.top >= 0 && r.right <= window.innerWidth && r.bottom <= window.innerHeight;
    });
    expect(inside).toBe(true);
    // Past the menu's fade-in, so the shot shows it as the reader sees it.
    await page.waitForFunction(
      () => document.getAnimations().every((a) => a.playState === "finished"),
      undefined,
      { polling: POLL_MS }
    );
    if (shots) await page.screenshot({ path: join(shots, "clone-results-menu.png") });
    await page.keyboard.press("Escape");
    await expect(menu).toBeHidden();
  });
});
