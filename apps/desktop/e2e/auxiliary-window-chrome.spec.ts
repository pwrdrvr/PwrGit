import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  _electron as electron,
  expect,
  test,
  type ElectronApplication,
  type Page
} from "@playwright/test";
import { cleanEnv } from "./fixtures/electron-app";
import { buildHarness } from "./harness/build";
import type {
  ChromeScene,
  PlatformKind,
  SceneMeasure,
  ThemeKind
} from "./harness/auxiliary-window-chrome/main";

const HERE = dirname(fileURLToPath(import.meta.url));
const MAIN = join(HERE, "harness", "electron-main.cjs");

let out: string;
let app: ElectronApplication;
let page: Page;

test.beforeAll(async () => {
  test.setTimeout(120_000);
  out = mkdtempSync(join(tmpdir(), "pwrgit-aux-chrome-"));
  const html = await buildHarness("auxiliary-window-chrome", join(out, "dist"));
  app = await electron.launch({
    args: [
      "--disable-accelerated-video-decode",
      "--disable-accelerated-video-encode",
      ...(process.env["PWRGIT_E2E_DISABLE_GPU"] === "1" ? ["--disable-gpu"] : []),
      MAIN
    ],
    env: cleanEnv({
      PWRGIT_HARNESS_HTML: html,
      PWRGIT_HARNESS_WIDTH: "900",
      PWRGIT_HARNESS_HEIGHT: "640"
    })
  });
  page = await app.firstWindow();
  await page.waitForFunction(() => "__harness" in window);
  await page.evaluate(
    () => (window as unknown as { __harness: { ready: Promise<void> } }).__harness.ready
  );
});

test.afterAll(async () => {
  await app?.close();
  if (out !== undefined) rmSync(out, { recursive: true, force: true });
});

async function resizeAndMount(opts: {
  width: number;
  height: number;
  scene: ChromeScene;
  platform: PlatformKind;
  theme?: ThemeKind;
  maximized?: boolean;
  detail?: string;
}): Promise<SceneMeasure> {
  await app.evaluate(
    ({ BrowserWindow }, { width, height }) => {
      const win = BrowserWindow.getAllWindows()[0];
      win?.setContentSize(width, height);
    },
    { width: opts.width, height: opts.height }
  );
  await page.evaluate((arg) => {
    const h = (
      window as unknown as {
        __harness: { mount: (o: typeof arg) => void };
      }
    ).__harness;
    h.mount(arg);
  }, opts);
  // Let async fixture dispatches and layout frames settle.
  await page.waitForTimeout(80);
  return page.evaluate(() =>
    (window as unknown as { __harness: { measure: () => SceneMeasure } }).__harness.measure()
  );
}

const WINDOWS_AT_MIN_WIDTH: Array<{ scene: ChromeScene; minWidth: number; height: number }> = [
  { scene: "settings", minWidth: 760, height: 520 },
  { scene: "logs", minWidth: 700, height: 480 },
  { scene: "document", minWidth: 640, height: 480 },
  { scene: "contributions", minWidth: 640, height: 480 },
  { scene: "consent", minWidth: 500, height: 480 },
  { scene: "narrow-strip", minWidth: 420, height: 320 }
];

test("Linux auxiliary windows render full-size caption buttons, no macOS gutter, and hairline edge at every minWidth", async () => {
  for (const { scene, minWidth, height } of WINDOWS_AT_MIN_WIDTH) {
    const m = await resizeAndMount({
      width: minWidth,
      height,
      scene,
      platform: "linux",
      maximized: false
    });
    expect(m.titlebarHeight, scene).toBe(41);
    expect(m.gutterWidth, scene).toBe(0);
    expect(m.controlSizes.map((c) => c.label), scene).toEqual([
      "Minimize",
      "Maximize",
      "Close"
    ]);
    for (const control of m.controlSizes) {
      expect(control.width, `${scene} ${control.label} width`).toBe(24);
      expect(control.height, `${scene} ${control.label} height`).toBe(24);
      expect(control.right, `${scene} ${control.label} right`).toBeLessThanOrEqual(
        m.viewportWidth
      );
    }
    expect(m.controlsLeft, scene).not.toBeNull();
    if (m.breadcrumbRight !== null) {
      expect(m.breadcrumbRight, `${scene} breadcrumb vs controls`).toBeLessThanOrEqual(
        m.controlsLeft!
      );
    }
    if (m.detailRight !== null) {
      expect(m.detailRight, `${scene} detail vs controls`).toBeLessThanOrEqual(
        m.controlsLeft!
      );
    }
    expect(m.rootAfterBorderTopWidth, `${scene} restored hairline`).toBe("1px");
  }

  // Maximized Linux window drops the 1px edge hairline and swaps Maximize -> Restore.
  const maximized = await resizeAndMount({
    width: 760,
    height: 520,
    scene: "settings",
    platform: "linux",
    maximized: true
  });
  expect(maximized.controlSizes.map((c) => c.label)).toEqual([
    "Minimize",
    "Restore",
    "Close"
  ]);
  expect(maximized.rootAfterContent).toBe("none");
});

test("Windows auxiliary windows keep strip content clear of the 150px WCO gutter and draw no Linux buttons", async () => {
  for (const { scene, minWidth, height } of WINDOWS_AT_MIN_WIDTH) {
    const m = await resizeAndMount({
      width: minWidth,
      height,
      scene,
      platform: "win32"
    });
    expect(m.titlebarHeight, scene).toBe(41);
    expect(m.gutterWidth, scene).toBe(0);
    expect(m.controlSizes, scene).toEqual([]);
    const wcoLeft = m.viewportWidth - 150 + 1;
    if (m.breadcrumbRight !== null) {
      expect(m.breadcrumbRight, `${scene} breadcrumb vs WCO`).toBeLessThanOrEqual(wcoLeft);
    }
    if (m.detailRight !== null) {
      expect(m.detailRight, `${scene} detail vs WCO`).toBeLessThanOrEqual(wcoLeft);
    }
  }
});

test("macOS auxiliary windows preserve the 80px traffic-light gutter at x=96 and draw no Linux buttons", async () => {
  for (const { scene, minWidth, height } of WINDOWS_AT_MIN_WIDTH.filter(
    (entry) => entry.scene !== "narrow-strip"
  )) {
    const m = await resizeAndMount({
      width: minWidth,
      height,
      scene,
      platform: "darwin"
    });
    expect(m.titlebarHeight, scene).toBe(41);
    expect(m.gutterWidth, scene).toBe(80);
    expect(m.brandLeft, scene).toBe(96);
    expect(m.controlSizes, scene).toEqual([]);
  }
});

test("Linux root error fallback keeps painted caption buttons inside the viewport", async () => {
  const m = await resizeAndMount({
    width: 500,
    height: 480,
    scene: "root-error",
    platform: "linux"
  });
  expect(m.controlSizes.map((c) => c.label)).toEqual([
    "Minimize",
    "Maximize",
    "Close"
  ]);
  for (const control of m.controlSizes) {
    expect(control.width).toBe(24);
    expect(control.height).toBe(24);
    expect(control.right).toBeLessThanOrEqual(m.viewportWidth);
  }
});

test("captures PR harness screenshots when PWRGIT_HARNESS_SHOTS is set", async () => {
  const shots = process.env["PWRGIT_HARNESS_SHOTS"];
  test.skip(shots === undefined || shots === "", "opt-in screenshot capture");
  mkdirSync(shots!, { recursive: true });

  await resizeAndMount({
    width: 900,
    height: 620,
    scene: "settings",
    platform: "linux",
    theme: "dark"
  });
  await page.screenshot({ path: join(shots!, "settings-linux-dark.png") });

  await resizeAndMount({
    width: 620,
    height: 660,
    scene: "consent",
    platform: "linux",
    theme: "dark"
  });
  await page.screenshot({ path: join(shots!, "consent-linux-dark.png") });

  await resizeAndMount({
    width: 900,
    height: 620,
    scene: "settings",
    platform: "linux",
    theme: "light"
  });
  await page.screenshot({ path: join(shots!, "settings-linux-light.png") });
});
