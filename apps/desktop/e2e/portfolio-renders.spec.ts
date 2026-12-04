import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  _electron as electron,
  expect,
  test,
  type ElectronApplication,
  type Page
} from "@playwright/test";
import { execFileSync } from "node:child_process";
import { cleanEnv } from "./fixtures/electron-app";
import { DOCS_AUTHOR } from "./fixtures/docs-world";
import { createPortfolioWorld } from "./fixtures/portfolio-world";
import { buildHarness } from "./harness/build";

/**
 * Print-resolution LIGHT-theme renders of real renderer components, from
 * harness pages: a fake preload bridge, contrived data, a window that is never
 * shown. They are harness renders, not captures of the running app, so they
 * are safe to run on a developer's machine. `portfolio-shots.spec.ts` is the
 * built-app half.
 *
 *   pnpm --filter @pwrgit/desktop test:portfolio-renders
 *
 * Every PNG is 1600x1000 CSS px at 2x (3200x2000), in
 * `test-results/portfolio-shots/` unless PWRGIT_PORTFOLIO_SHOTS_DIR says
 * otherwise. The request view is fed git's own output for a sandbox branch.
 */

const HERE = dirname(fileURLToPath(import.meta.url));
const OUT =
  process.env["PWRGIT_PORTFOLIO_SHOTS_DIR"] ??
  join(HERE, "..", "test-results", "portfolio-shots");
const SIZE = { width: 1600, height: 1000 };
const SCALE = 2;

test.skip(
  process.env["PWRGIT_PORTFOLIO_SHOTS"] !== "1",
  "opt-in: set PWRGIT_PORTFOLIO_SHOTS=1"
);

let app: ElectronApplication | null = null;
let out: string | null = null;
/** Uncaught errors from the harness page: a page that threw is not a render. */
let pageErrors: string[] = [];

test.afterEach(async () => {
  try {
    await app?.close();
  } finally {
    app = null;
    if (out !== null) rmSync(out, { recursive: true, force: true });
    out = null;
    pageErrors = [];
  }
});

async function openHarness(name: string, query = "", data?: unknown): Promise<Page> {
  out = mkdtempSync(join(tmpdir(), `pwrgit-portfolio-${name}-`));
  const html = await buildHarness(name, join(out, "dist"));
  app = await electron.launch({
    args: [
      "--disable-accelerated-video-decode",
      "--disable-accelerated-video-encode",
      join(HERE, "harness", "electron-main.cjs")
    ],
    env: cleanEnv({
      PWRGIT_HARNESS_HTML: html,
      PWRGIT_HARNESS_WIDTH: String(SIZE.width),
      PWRGIT_HARNESS_HEIGHT: String(SIZE.height)
    })
  });
  const page = await app.firstWindow();
  await page.setViewportSize(SIZE);
  // Before the page's own scripts, so every component mounts in light. An init
  // script runs before the root element exists, hence the observer.
  await page.addInitScript(() => {
    const apply = (): boolean => {
      const root = document.documentElement;
      if (root === null) return false;
      root.dataset["theme"] = "light";
      return true;
    };
    if (apply()) return;
    const observer = new MutationObserver(() => {
      if (apply()) observer.disconnect();
    });
    observer.observe(document, { childList: true });
  });
  if (data !== undefined) {
    await page.addInitScript((value) => {
      (window as unknown as { __portfolio: unknown }).__portfolio = value;
    }, data);
  }
  page.on("pageerror", (error) => pageErrors.push(`[harness ${name}] ${error.message}`));
  await page.goto(pathToFileURL(html).href + query);
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  return page;
}

/** `region` crops to part of the page, re-rendered (not resampled) at whatever
 *  factor makes it 3200 px wide: for a component smaller than a window. */
async function shoot(
  page: Page,
  name: string,
  region?: { x: number; y: number; width: number; height: number }
): Promise<void> {
  mkdirSync(OUT, { recursive: true });
  expect(pageErrors, `${name}: uncaught errors in the harness page`).toEqual([]);
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  await page.mouse.move(6, 6);
  await page.waitForTimeout(600);
  const metrics = await page.evaluate(() => ({
    w: globalThis.innerWidth,
    h: globalThis.innerHeight,
    dpr: globalThis.devicePixelRatio
  }));
  expect({ w: metrics.w, h: metrics.h }, "layout viewport").toEqual({ w: SIZE.width, h: SIZE.height });
  const cdp = await page.context().newCDPSession(page);
  // `devicePixelRatio` is not the factor a capture is rendered at (a viewport
  // override reports 1 on a 2x display), so measure it from a probe capture.
  const probe = await cdp.send("Page.captureScreenshot", {
    format: "png",
    captureBeyondViewport: false,
    clip: { x: 0, y: 0, width: 16, height: 16, scale: 1 }
  });
  const native = Buffer.from(probe.data, "base64").readUInt32BE(16) / 16;
  const { data } = await cdp.send("Page.captureScreenshot", {
    format: "png",
    captureBeyondViewport: false,
    clip:
      region === undefined
        ? { x: 0, y: 0, width: SIZE.width, height: SIZE.height, scale: SCALE / native }
        : { ...region, scale: (SIZE.width * SCALE) / region.width / native }
  });
  await cdp.detach();
  const png = Buffer.from(data, "base64");
  const got = { w: png.readUInt32BE(16), h: png.readUInt32BE(20) };
  const want = { w: SIZE.width * SCALE, h: SIZE.height * SCALE };
  const sized = got.w === want.w && got.h === want.h;
  // A wrong-size render must not sit in the folder under a deliverable's name.
  writeFileSync(join(OUT, `${sized ? "" : "_wrongsize-"}${name}.png`), png);
  expect(got, `${name}.png pixel size (native factor ${native})`).toEqual(want);
}

test("06 a branch stack with a restack preview", async () => {
  test.setTimeout(120_000);
  const page = await openHarness("stacks", "?portfolio");
  await expect(page.getByText("Compute totals in minor units").first()).toBeVisible();
  await page.evaluate(() => (window as unknown as { showStacks(): void }).showStacks());
  await page.getByRole("combobox", { name: "Pull request order" }).selectOption("stack");
  await page.locator(".graph-row").getByRole("button", { name: /position 2 of 3\. Show stack/ }).click();
  await page.getByRole("button", { name: "Open stack view" }).click();
  await expect(page.getByRole("region", { name: "Stack", exact: true })).toBeVisible();
  await page.evaluate(() => (window as unknown as { showOperations(): void }).showOperations());
  await page.getByRole("button", { name: "Restack", exact: true }).click();
  await expect(page.getByRole("complementary", { name: "Stack operation plan" })).toBeVisible();
  await expect(page.getByText("1 patch preserved")).toBeVisible();
  await shoot(page, "06-stack-restack-preview");
});

test("04 a pull request in the request view", async () => {
  test.setTimeout(120_000);
  const world = createPortfolioWorld();
  let data: unknown;
  try {
    const base = dirname(world.box.reposDir);
    const wt = join(base, "worktrees", world.primary, "feat-checkout-redesign");
    const git = (...args: string[]): string =>
      execFileSync("git", args, {
        cwd: wt,
        encoding: "utf8",
        env: {
          ...process.env,
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_CONFIG_SYSTEM: "/dev/null",
          GIT_AUTHOR_NAME: DOCS_AUTHOR.name,
          GIT_AUTHOR_EMAIL: DOCS_AUTHOR.email,
          GIT_COMMITTER_NAME: DOCS_AUTHOR.name,
          GIT_COMMITTER_EMAIL: DOCS_AUTHOR.email
        }
      });
    // The forge's head is the pushed one, so the two ends are the same commit.
    git("push", "origin", "feat/checkout-redesign");
    const branch = "feat/checkout-redesign";
    const head = git("rev-parse", "HEAD").trim();
    const baseOid = git("rev-parse", "origin/main").trim();
    const mergeBase = git("merge-base", "origin/main", "HEAD").trim();
    const commits = git("log", "--format=%H%x1f%s%x1f%an%x1f%at", `${mergeBase}..HEAD`)
      .trim()
      .split("\n")
      .map((line) => {
        const [hash, subject, author, at] = line.split("\x1f");
        return { hash, subject, author, at: Number(at) * 1000 };
      });
    const commitPatches = Object.fromEntries(
      commits.map((commit) => [commit.hash, git("diff", `${commit.hash}^`, commit.hash!)])
    );
    const now = Date.now();
    const HOUR = 3_600_000;
    const forgeRepo = "github.com/example/acme-web";
    const worktree = (id: string, name: string, slug: string): Record<string, unknown> => ({
      id, repoId: "acme-web", branch: name, path: `/Users/dana/src/acme-web-worktrees/${slug}`, dirty: 0, ahead: 0,
      behind: 0, behindDefault: 0, defaultBranch: "main", mergedIntoDefault: false, divergedFromDefault: false,
      isDefaultBranch: false, pinned: false, isPrimary: false
    });
    const pr = (number: number, title: string, headRefName: string, extra: Record<string, unknown>): Record<string, unknown> => ({
      number, title, url: `https://example.invalid/acme-web/pull/${number}`, state: "open", isDraft: false,
      forge: "github", headRefName, baseRefName: "main", author: "dana-reyes", checkState: "passing", ...extra
    });
    const entries = [
      { pr: pr(482, "Redesign the checkout order summary", branch, { headOid: head, commitCount: commits.length, createdAt: now - 70 * HOUR, updatedAt: now - 2 * HOUR }),
        remote: "origin", forgeRepo, location: { kind: "worktree", branch, worktreeId: "wt-checkout" } },
      { pr: pr(479, "Refresh the session token before it expires", "fix/session-timeout", { checkState: "pending", checksStillRunning: true, updatedAt: now - 5 * HOUR }),
        remote: "origin", forgeRepo, location: { kind: "worktree", branch: "fix/session-timeout", worktreeId: "wt-session" } },
      { pr: pr(476, "Bump the pinned toolchain", "chore/bump-deps", { author: "sam-okafor", checkState: "failing", updatedAt: now - 30 * HOUR }),
        remote: "origin", forgeRepo, location: { kind: "local", branch: "chore/bump-deps" } },
      { pr: pr(471, "Add gift card redemption", "feat/gift-cards", { author: "sam-okafor", isDraft: true, updatedAt: now - 52 * HOUR }),
        remote: "origin", forgeRepo, location: { kind: "unfetched", branch: "feat/gift-cards", remote: "origin" } }
    ];
    data = {
      number: 482,
      now,
      repo: {
        id: "acme-web", name: "acme-web", path: "/Users/dana/src/acme-web", profileId: "demo", pinned: false,
        worktrees: [worktree("wt-checkout", branch, "checkout-redesign"), worktree("wt-session", "fix/session-timeout", "session-timeout")],
        identity: { host: "github", hostname: "github.com", owner: "example", name: "acme-web", nameWithOwner: "example/acme-web", visibility: "private" }
      },
      list: {
        forge: "github", fetchedAt: now - 60_000, truncated: false, entries,
        remotes: [{ forge: "github", name: "origin", forgeRepo, path: "example/acme-web", truncated: false, fetchedAt: now - 60_000 }]
      },
      view: {
        state: "ready", entry: entries[0],
        local: { oid: head, holder: { kind: "worktree", branch, worktreeId: "wt-checkout" } },
        forge: { oid: head, holder: { kind: "remote", name: `origin/${branch}` } },
        relation: { kind: "same" },
        head: { oid: head, holder: { kind: "worktree", branch, worktreeId: "wt-checkout" } },
        shown: "local",
        base: { name: "origin/main", oid: baseOid, mergeBase },
        commits, commitsTruncated: false,
        patch: git("diff", mergeBase, head)
      },
      commitPatches
    };
  } finally {
    world.cleanup();
  }
  const page = await openHarness("portfolio", "", data);
  await expect(page.getByTestId("change-request-view")).toBeVisible();
  await expect(page.locator(".diff-file").first()).toBeVisible();
  // The rail's Changes tree lists the diff's files, not just its tabs.
  await expect(page.getByTestId("rail").getByText("totals.test.ts", { exact: true })).toBeVisible();
  await shoot(page, "04-pull-request-view");
  await page.getByTestId("rail").locator("button.rail-tab", { hasText: "Commits" }).click();
  await shoot(page, "alt-04-pull-request-commits");
  console.warn("unanswered bridge calls:", await page.evaluate(() => (window as unknown as { __unanswered: string[] }).__unanswered));
});

test("05 maintenance: a combined run with clones", async () => {
  test.setTimeout(120_000);
  const page = await openHarness("portfolio-maintenance");
  await page.waitForFunction(() => "__harness" in window);
  await page.evaluate(() => (window as unknown as { __harness: { ready: Promise<void> } }).__harness.ready);
  await expect(page.locator(".maintenance__done-status")).toContainText("Maintenance finished", { timeout: 40_000 });
  await page.evaluate(() => Promise.all(document.getAnimations().map((animation) => animation.finished)));
  await shoot(page, "alt-05-maintenance-receipt-collapsed");
  // Open both receipts: which repositories now share their files, and what
  // garbage collection packed.
  for (const step of ["Clones", "Garbage collection"]) {
    await page.locator(".maintenance__receipt-step").filter({ hasText: step }).getByRole("button", { name: "Show" }).click();
  }
  await shoot(page, "05-maintenance-clones-result");
});

test("07 fork sync: the Pull menu's routes", async () => {
  test.setTimeout(120_000);
  type ForkHarness = { ready: Promise<void>; mount: (scene: string) => void };
  const page = await openHarness("multi-fork-sync");
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.waitForFunction(() => "multiForkHarness" in window);
  await page.evaluate(() => (window as unknown as { multiForkHarness: ForkHarness }).multiForkHarness.ready);
  await page.evaluate(() => (window as unknown as { multiForkHarness: ForkHarness }).multiForkHarness.mount("pull-after"));
  await page.locator(".wt-split__caret").click();
  await expect(page.locator(".pull-menu")).toBeVisible();
  // The scene is one framed toolbar, not a window: crop to it at 16:10.
  const box = await page.locator(".shot-frame").boundingBox();
  if (box === null) throw new Error("no .shot-frame to crop to");
  const width = Math.ceil(box.width) + 32;
  const height = (width * SIZE.height) / SIZE.width;
  await shoot(page, "07-fork-sync-pull-menu", {
    x: Math.max(0, box.x - 16),
    y: Math.max(0, box.y + box.height / 2 - height / 2),
    width,
    height
  });
});
