import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { _electron as electron, expect, test, type ElectronApplication, type Page } from "@playwright/test";
import type { OpenChangeRequest, RepoSearchHit, SearchHitStatus } from "@pwrgit/shared";
import { cleanEnv } from "./fixtures/electron-app";
import { buildHarness } from "./harness/build";
import type { PaletteScene } from "./harness/palette-status/main";

const HERE = dirname(fileURLToPath(import.meta.url));
const MINIMUM = [940, 600] as const;
const DEFAULT = [1360, 860] as const;
let out: string;
let app: ElectronApplication;
let page: Page;

test.beforeAll(async () => {
  test.setTimeout(120_000);
  out = mkdtempSync(join(tmpdir(), "pwrgit-palette-"));
  const html = await buildHarness("palette-status", join(out, "dist"));
  app = await electron.launch({
    args: [
      "--disable-accelerated-video-decode",
      "--disable-accelerated-video-encode",
      ...(process.env["PWRGIT_E2E_DISABLE_GPU"] === "1" ? ["--disable-gpu"] : []),
      join(HERE, "harness", "electron-main.cjs")
    ],
    env: cleanEnv({ PWRGIT_HARNESS_HTML: html })
  });
  page = await app.firstWindow();
});

test.afterAll(async () => {
  await app?.close();
  if (out !== undefined) rmSync(out, { recursive: true, force: true });
});

const repo: RepoSearchHit = {
  kind: "repo", repoId: "atlas", name: "atlas-tools", path: "/projects/atlas-tools",
  profileId: "studio", profileName: "Studio", worktreeCount: 2, pinned: false
};

const ageOnly = (): SearchHitStatus => ({
  dirty: null, ahead: null, behind: null, lastActivityAt: new Date().toISOString()
});

function mixedScene(long: boolean): PaletteScene {
  const worktreeName = long ? "feature/atlas-release-package-source-reconciliation" : "atlas-fix";
  const repoName = long ? "atlas-tools-source-repository-for-release-engineering-and-integration" : repo.name;
  const otherRepo = { ...repo, repoId: "partner-atlas", profileId: "partner", profileName: "Partner engineering" };
  const pr: OpenChangeRequest = {
    number: 123, title: "Atlas release fix", state: "open", isDraft: false,
    url: "https://github.com/example/atlas-tools/pull/123", headRefName: worktreeName
  };
  const hash = "abcdef0123456789abcdef0123456789abcdef01";
  const dir = long ? "packages/atlas/release-engineering/source-reconciliation/build-tools" : "scripts";
  const fileName = long ? "atlas-release-package-reconciliation.ts" : "atlas.ts";
  return {
    hits: [
      { ...repo, name: repoName, path: `/projects/${repoName}` },
      { ...repo, kind: "worktree", name: worktreeName, repoName, worktreeId: "checkout",
        path: long ? "/worktrees/atlas-release-source-reconciliation-with-package-audit" : "/worktrees/atlas-patch",
        pr, pinned: true },
      { ...repo, kind: "local_branch", name: "atlas-docs", repoName },
      { ...otherRepo, kind: "remote_branch", name: "atlas-migration", repoName, remoteName: "origin",
        remoteRef: "origin/atlas-migration" },
      { ...otherRepo, kind: "change_request", name: "Atlas configuration cleanup", repoName,
        pr: { ...pr, number: 124, url: "https://github.com/example/atlas-tools/pull/124",
          headRefName: "atlas-config", headRepoPath: "example-fork/atlas-tools" } }
    ],
    query: "atlas",
    commit: {
      hash, shortHash: hash.slice(0, 7), subject: "Atlas build cleanup", parents: [],
      authorName: "Casey Example", authorEmail: "casey@example.com",
      committedAt: "2026-11-25T12:00:00.000Z", isMerge: false
    },
    file: { name: fileName, path: `${dir}/${fileName}`, dir }
  };
}

async function mount(scene: PaletteScene, [width, height]: readonly [number, number], keys: string[], zoom = 1) {
  const browserWindow = await app.browserWindow(page);
  try {
    await browserWindow.evaluate((win, size) => {
      win.setContentSize(size.width, size.height);
      win.webContents.setZoomFactor(size.zoom);
    }, { width, height, zoom });
  } finally {
    await browserWindow.dispose();
  }
  await page.reload();
  const viewportWidth = await page.evaluate(() => innerWidth);
  expect(viewportWidth).toBeCloseTo(width / zoom, 0);
  await page.waitForFunction(() => "__paletteStatusHarness" in window);
  await page.evaluate((scene) => window.__paletteStatusHarness.mount(scene), scene);
  if (scene.query !== undefined) {
    // Populate the real React search field without trusted input, which would
    // exclude the following shifts from Chromium's layout-shift metric.
    await page.getByRole("textbox").evaluate((input, query) => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, query);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    }, scene.query);
  }
  await expect(page.getByRole("option")).toHaveCount(scene.hits.length + Number(!!scene.commit) + Number(!!scene.file));
  await page.waitForFunction((keys) => keys.every((key) => window.__paletteStatusHarness.pending().includes(key)), keys);
  await page.evaluate(() => window.__paletteStatusHarness.settle());
  expect((await page.getByRole("dialog").boundingBox())!.width)
    .toBeCloseTo(Math.min(620, viewportWidth * 0.92), 0);
  await expect(page.locator(".hit-status")).toHaveCount(0);
  await page.evaluate(() => window.__paletteStatusHarness.start());
}

async function release(key: string, status: SearchHitStatus, filledRows: number) {
  await page.evaluate(({ key, status }) => window.__paletteStatusHarness.release(key, status), { key, status });
  await expect(page.locator(".hit-status")).toHaveCount(filledRows);
  await page.evaluate(() => window.__paletteStatusHarness.settle());
}

async function expectStableTargets() {
  const result = await page.evaluate(() => window.__paletteStatusHarness.finish());
  test.info().annotations.push({ type: "Chromium layout shift", description: JSON.stringify(result) });
  expect(result.scrolled).toBe(false);
  expect(result.movement, `control movement in CSS px, lost targets: ${result.lostTargets.join(", ")}, layout shift score: ${result.cls}`).toEqual([]);
  expect(result.lostTargets).toEqual([]);
  expect(result.problems).toEqual([]);
  expect(result.recentInputShifts).toBe(0);
}

test("a repository pin keeps its hit area when tip age arrives at the minimum window width", async () => {
  await mount({ hits: [{ ...repo, worktreeCount: 1 }] }, MINIMUM, ["atlas"]);
  const pin = page.getByRole("button", { name: "Pin repo" });
  await expect(pin).toBeVisible();
  expect(await pin.boundingBox()).toMatchObject({ width: 24, height: 24 });
  await release("atlas", ageOnly(), 1);
  await expect(page.locator(".hit-status__age")).toHaveText("just now");
  const shots = process.env["PWRGIT_HARNESS_SHOTS"];
  if (shots) {
    mkdirSync(shots, { recursive: true });
    await page.getByRole("dialog").screenshot({ path: join(shots, "palette-status.png"), scale: "css" });
  }
  await expectStableTargets();
});

test("worktree controls keep their hit areas at 200% zoom with a long profile name", async () => {
  const checkout = mixedScene(false).hits[1]!;
  const profileName = "Infrastructure and Release Tools";
  await mount({ hits: [{ ...checkout, profileName }], query: "atlas" }, MINIMUM, ["checkout"], 2);
  const row = page.getByRole("option");
  const actionAtRowCenter = () => row.evaluate((element) => {
    const { x, y, width, height } = element.getBoundingClientRect();
    const target = document.elementFromPoint(x + width / 2, y + height / 2);
    if (!element.contains(target)) return "outside row";
    return target?.closest("button, [role=button]")?.getAttribute("aria-label") ?? null;
  });
  const before = await actionAtRowCenter();
  await release("checkout", { ...ageOnly(), dirty: 17, ahead: 3, behind: 21 }, 1);
  await expect(page.locator(".hit-status__b")).toHaveText(["17", "↑3", "↓21"]);
  test.info().annotations.push({
    type: "action at row center",
    description: JSON.stringify({ before, after: await actionAtRowCenter() })
  });
  const shots = process.env["PWRGIT_HARNESS_SHOTS"];
  if (shots) {
    mkdirSync(shots, { recursive: true });
    // Capture the native-size viewport. Playwright's screenshot clip uses
    // document coordinates and crops Electron's zoomed content.
    const browserWindow = await app.browserWindow(page);
    try {
      const png = await browserWindow.evaluate(async (win) =>
        (await win.capturePage(undefined, { stayHidden: true })).toPNG().toString("base64")
      );
      writeFileSync(join(shots, "palette-zoom.png"), png, "base64");
    } finally {
      await browserWindow.dispose();
    }
  }
  await expectStableTargets();
  expect(await page.locator(".hit-status__b").evaluateAll((badges) =>
    badges.every((badge) => badge.scrollWidth <= badge.clientWidth)
  )).toBe(true);
  expect(await actionAtRowCenter()).toBeNull();
  expect(before).toBeNull();
});

for (const size of [MINIMUM, DEFAULT]) {
  for (const long of [false, true]) {
    for (const order of [["atlas", "checkout"], ["checkout", "atlas"]]) {
      test(`status replies preserve control positions at ${size.join("×")} with ${long ? "long" : "short"} names and ${order.join(" then ")}`, async () => {
        await mount(mixedScene(long), size, order);
        for (const [index, key] of order.entries()) {
          const age = ageOnly();
          const status = key === "checkout" ? { ...age, dirty: 17, ahead: 3, behind: 21 } : age;
          await release(key, status, index + 1);
        }
        await expect(page.locator(".hit-status__b")).toHaveText(["17", "↑3", "↓21"]);
        await expectStableTargets();
      });
    }
  }
}
