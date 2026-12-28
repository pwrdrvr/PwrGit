import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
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
import { cleanEnv } from "./fixtures/electron-app";
import { expectHoldsStill } from "./fixtures/holds-still";
import { buildHarness } from "./harness/build";

/**
 * Model-based Chromium verification for the Contributions activity chart:
 * - Every point inside bar i's column hit-tests and hovers bar i (never
 *   hijacked by a sibling bar's overflowing `so far` / `now` or tick label).
 * - Sweeping from left to right across the chart reaches every bar up to Today
 *   without jumping early to the last day or flickering across inter-bar gaps.
 * - Optional `PWRGIT_HARNESS_SHOTS=<dir>` writes contrived hover captures.
 */

const HERE = dirname(fileURLToPath(import.meta.url));
const MAIN = join(HERE, "harness", "electron-main.cjs");

let out: string;
let distHtml: string;
let app: ElectronApplication;
let page: Page;

async function openPage(query: string, width = 1180, height = 860) {
  await page.setViewportSize({ width, height });
  await page.clock.setFixedTime(new Date("2026-10-11T16:00:00Z"));
  const url = `${pathToFileURL(distHtml).href}${query ? `?${query}` : ""}`;
  await page.goto(url);
}

async function openHarness(query: string, width = 1180, height = 860) {
  await openPage(query, width, height);
  await page.getByText(/^Synced /).waitFor();
  // Pin timezone to America/New_York before asserting the formatted sync time
  // so this spec is independent of the host/CI runner timezone.
  await page.getByLabel("Time zone").selectOption("America/New_York");
  await page.getByText("Synced 11:52 AM", { exact: true }).waitFor();
  await page.evaluate(() => document.fonts.ready);
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
      )
  );
}

test.beforeAll(async () => {
  test.setTimeout(120_000);
  out = mkdtempSync(join(tmpdir(), "pwrgit-contrib-chart-"));
  distHtml = await buildHarness("contributions", join(out, "dist"));
  app = await electron.launch({
    args: [
      "--disable-accelerated-video-decode",
      "--disable-accelerated-video-encode",
      ...(process.env["PWRGIT_E2E_DISABLE_GPU"] === "1" ? ["--disable-gpu"] : []),
      MAIN
    ],
    env: cleanEnv({
      TZ: "America/New_York",
      PWRGIT_HARNESS_HTML: distHtml,
      PWRGIT_HARNESS_WIDTH: "1180",
      PWRGIT_HARNESS_HEIGHT: "860"
    })
  });
  page = await app.firstWindow();
  await page.clock.install({ time: new Date("2026-10-11T16:00:00Z") });
});

test.afterAll(async () => {
  await app?.close();
  if (out !== undefined) rmSync(out, { recursive: true, force: true });
});

type HitFailure = {
  barIndex: number;
  barLabel: string;
  hitIndex: number;
  hitLabel: string | null;
  hitClass: string | null;
  x: number;
  y: number;
  band: string;
};

async function probeChartHitTesting(p: Page): Promise<{
  barCount: number;
  sofarRect: { left: number; right: number; top: number; bottom: number } | null;
  failures: HitFailure[];
}> {
  return p.evaluate(() => {
    const barsRoot = document.querySelector<HTMLElement>(".usage-overview__bars");
    if (!barsRoot) throw new Error("missing .usage-overview__bars");
    const bars = [...barsRoot.querySelectorAll<HTMLElement>(".usage-overview__bar")];
    const plotRect = barsRoot.getBoundingClientRect();
    const sofar = barsRoot.querySelector<HTMLElement>(".usage-overview__sofar");
    const sofarRect = sofar ? sofar.getBoundingClientRect() : null;

    const bands: Array<{ name: string; y: number }> = [
      { name: "top", y: plotRect.top + 8 },
      { name: "mid", y: plotRect.top + plotRect.height * 0.5 },
      { name: "bottom", y: plotRect.bottom - 8 }
    ];
    if (sofarRect && sofarRect.height > 0) {
      bands.push({
        name: "sofar",
        y: sofarRect.top + sofarRect.height / 2
      });
    }

    const failures: HitFailure[] = [];
    for (let i = 0; i < bars.length; i++) {
      const bar = bars[i]!;
      const rect = bar.getBoundingClientRect();
      if (rect.width <= 0) continue;
      const x = rect.left + rect.width / 2;
      for (const band of bands) {
        if (band.y < plotRect.top || band.y > plotRect.bottom) continue;
        const hit = document.elementFromPoint(x, band.y);
        const hitBar = hit?.closest<HTMLElement>(".usage-overview__bar") ?? null;
        if (hitBar !== bar) {
          failures.push({
            barIndex: i,
            barLabel: bar.getAttribute("aria-label")?.split(",")[0] ?? `#${i}`,
            hitIndex: hitBar ? bars.indexOf(hitBar) : -1,
            hitLabel: hitBar?.getAttribute("aria-label")?.split(",")[0] ?? null,
            hitClass: hit instanceof HTMLElement ? hit.className : null,
            x: Math.round(x),
            y: Math.round(band.y),
            band: band.name
          });
        }
      }
    }
    return {
      barCount: bars.length,
      sofarRect: sofarRect
        ? {
            left: sofarRect.left,
            right: sofarRect.right,
            top: sofarRect.top,
            bottom: sofarRect.bottom
          }
        : null,
      failures
    };
  });
}

test("sweeping left-to-right across 90-day Lines chart hovers each bar near Today without jumping to Today", async () => {
  await openHarness("lines&light", 1180, 860);
  await page.getByRole("radio", { name: "90 days", exact: true }).click();
  await page.getByRole("radio", { name: "Lines", exact: true }).click();

  const report = await probeChartHitTesting(page);
  expect(report.barCount).toBe(91);
  expect(report.sofarRect).not.toBeNull();
  expect(report.failures).toEqual([]);

  // Physically sweep the pointer left-to-right at the exact vertical band of
  // `so far` across the rightmost 10 bars (the exact reported failure zone).
  const sweepY =
    report.sofarRect!.top +
    (report.sofarRect!.bottom - report.sofarRect!.top) / 2;
  const targets = await page.evaluate(() => {
    const bars = [
      ...document.querySelectorAll<HTMLElement>(".usage-overview__bar")
    ];
    return bars.slice(-10).map((bar, offset) => {
      const r = bar.getBoundingClientRect();
      return {
        index: bars.length - 10 + offset,
        label: bar.getAttribute("aria-label")!.split(",")[0]!,
        x: r.left + r.width / 2
      };
    });
  });

  // Start far left on the chart, then sweep into the rightmost 10 days.
  const leftBar = await page.evaluate(() => {
    const r = document
      .querySelector<HTMLElement>(".usage-overview__bar")!
      .getBoundingClientRect();
    return { x: r.left + r.width / 2 };
  });
  await page.mouse.move(leftBar.x, sweepY);
  await expect(page.locator(".contributions-chart-tip strong")).toBeVisible();

  for (const target of targets) {
    await page.mouse.move(target.x, sweepY);
    const heading = await page
      .locator(".contributions-chart-tip strong")
      .textContent();
    expect(
      heading,
      `hovering bar ${target.index} (${target.label}) at y=${Math.round(sweepY)}`
    ).toContain(target.label);
  }
});

test("every bar column hit-tests its own bar across ranges, units, scale cut, and widths", async () => {
  const cases: Array<{
    name: string;
    query: string;
    width: number;
    range: string;
    unit: "PRs" | "Lines";
  }> = [
    { name: "90d-lines-1180", query: "lines&light", width: 1180, range: "90 days", unit: "Lines" },
    { name: "today-hourly-lines-1020", query: "lines&light", width: 1020, range: "Today", unit: "Lines" },
    { name: "90d-lines-cut-920", query: "lines&cut&light", width: 920, range: "90 days", unit: "Lines" },
    { name: "90d-prs-760", query: "light", width: 760, range: "90 days", unit: "PRs" },
    { name: "today-hourly-prs-760", query: "light", width: 760, range: "Today", unit: "PRs" },
    { name: "30d-lines-680", query: "lines", width: 680, range: "30 days", unit: "Lines" },
    { name: "1y-lines-1020", query: "lines", width: 1020, range: "1 year", unit: "Lines" }
  ];

  let loadedQuery: string | null = null;
  for (const c of cases) {
    if (c.query !== loadedQuery) {
      await openHarness(c.query, c.width, 860);
      loadedQuery = c.query;
    } else {
      await page.setViewportSize({ width: c.width, height: 860 });
      await page.evaluate(
        () =>
          new Promise<void>((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
          )
      );
    }
    await page.getByRole("radio", { name: c.range, exact: true }).click();
    await page.getByRole("radio", { name: c.unit, exact: true }).click();
    const report = await probeChartHitTesting(page);
    expect(report.failures, c.name).toEqual([]);

    // Axis ticks and `so far` / `now` labels must never intercept pointer events.
    const labelPointerEvents = await page.evaluate(() =>
      [
        ...document.querySelectorAll<HTMLElement>(
          ".usage-overview__sofar, .usage-overview__tick"
        )
      ].map((el) => ({
        className: el.className,
        text: el.textContent,
        pointerEvents: getComputedStyle(el).pointerEvents
      }))
    );
    for (const item of labelPointerEvents) {
      expect(
        item.pointerEvents,
        `${c.name}: ${item.className} (${item.text})`
      ).toBe("none");
    }
  }
});

test("sweeping smoothly across adjacent bars keeps the tooltip mounted with zero dead-zone unmounts", async () => {
  await openHarness("lines&light", 1180, 860);
  await page.getByRole("radio", { name: "90 days", exact: true }).click();
  await page.getByRole("radio", { name: "Lines", exact: true }).click();

  const sweep = await page.evaluate(() => {
    const plot = document
      .querySelector<HTMLElement>(".usage-overview__bars")!
      .getBoundingClientRect();
    const bars = [
      ...document.querySelectorAll<HTMLElement>(".usage-overview__bar")
    ].slice(10, 18);
    const xs: number[] = [];
    for (let i = 0; i < bars.length; i++) {
      const r = bars[i]!.getBoundingClientRect();
      xs.push(r.left + r.width / 2);
      if (i + 1 < bars.length) {
        const next = bars[i + 1]!.getBoundingClientRect();
        // Exact inter-bar boundary midpoint (hits the old 2px flex gap dead zone).
        xs.push((r.right + next.left) / 2);
      }
    }
    return {
      midY: plot.top + plot.height * 0.5,
      xs
    };
  });

  // Enter the first bar before starting the unmount counter.
  await page.mouse.move(sweep.xs[0]!, sweep.midY);
  await expect(page.locator(".contributions-chart-tip")).toBeVisible();

  await page.evaluate(() => {
    const layer = document.querySelector("[data-viewport-tooltip-layer]");
    (window as unknown as { __tooltipRemovals: number }).__tooltipRemovals = 0;
    if (!layer) return;
    const obs = new MutationObserver((records) => {
      for (const r of records) {
        for (const node of r.removedNodes) {
          if (
            node instanceof HTMLElement &&
            node.hasAttribute("data-viewport-tooltip")
          ) {
            (window as unknown as { __tooltipRemovals: number })
              .__tooltipRemovals++;
          }
        }
      }
    });
    obs.observe(layer, { childList: true });
    (
      window as unknown as { __tooltipObserver: MutationObserver }
    ).__tooltipObserver = obs;
  });

  // Sweep across bar centers and exact inter-bar boundary midpoints.
  for (let i = 1; i < sweep.xs.length; i++) {
    await page.mouse.move(sweep.xs[i]!, sweep.midY);
  }

  const removals = await page.evaluate(() => {
    const w = window as unknown as {
      __tooltipRemovals: number;
      __tooltipObserver?: MutationObserver;
    };
    w.__tooltipObserver?.disconnect();
    return w.__tooltipRemovals;
  });
  expect(removals).toBe(0);
});

test("captures contrived hover shot when PWRGIT_HARNESS_SHOTS is set", async () => {
  const dir = process.env["PWRGIT_HARNESS_SHOTS"];
  test.skip(!dir, "set PWRGIT_HARNESS_SHOTS=<dir> to write PR screenshots");
  mkdirSync(dir!, { recursive: true });
  const prefix = process.env["PWRGIT_SHOT_PREFIX"] || "shot";
  await openHarness("lines&light", 1180, 860);
  await page.getByRole("radio", { name: "90 days", exact: true }).click();
  await page.getByRole("radio", { name: "Lines", exact: true }).click();

  // Hover 3 days before Today at the exact vertical band of `so far` (the exact
  // position from the user's bug report).
  const target = await page.evaluate(() => {
    const bars = [
      ...document.querySelectorAll<HTMLElement>(".usage-overview__bar")
    ];
    const bar = bars[bars.length - 4]!; // 3 days before Today (Oct 8)
    const r = bar.getBoundingClientRect();
    const sofar = document
      .querySelector<HTMLElement>(".usage-overview__sofar")!
      .getBoundingClientRect();
    return {
      x: r.left + r.width / 2,
      y: sofar.top + sofar.height / 2
    };
  });
  await page.mouse.move(target.x, target.y);
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
      )
  );
  await page.screenshot({
    animations: "disabled",
    clip: { x: 0, y: 0, width: 1180, height: 560 },
    path: join(dir!, `${prefix}-90d-lines-hover.png`)
  });
});

test("a first sync fills the page in without moving anything", async () => {
  const dir = process.env["PWRGIT_HARNESS_SHOTS"];
  if (dir) mkdirSync(dir, { recursive: true });
  await openPage("late&light");
  await expect(page.getByText("Collecting…").first()).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
  if (dir) await page.screenshot({ path: join(dir, "contributions-collecting.png") });
  await expectHoldsStill(
    page,
    [
      ".activity-controls",
      ".activity-refresh",
      ".usage-overview",
      ".usage-overview__chart",
      ".usage-overview__stats",
      ".activity-flow",
      "#contributions-breakdown"
    ],
    async () => {
      await page.evaluate(() => (window as unknown as { __arrive: () => void }).__arrive());
      await page.getByText(/^Synced /).waitFor();
    }
  );
  if (dir) await page.screenshot({ path: join(dir, "contributions-synced.png") });
});

test("the Share image dialog keeps one size and its footer whatever is chosen", async () => {
  const dir = process.env["PWRGIT_HARNESS_SHOTS"];
  await openHarness("light");
  if (dir) await page.screenshot({ path: join(dir, "contributions-page.png") });
  await page.locator(".activity-section__actions").getByRole("button", { name: "Share", exact: true }).click();
  await page.getByRole("menuitem", { name: "Share image…" }).click();
  const dialog = page.getByRole("dialog", { name: "Share image" });
  await expect(dialog).toBeVisible();
  if (dir) await dialog.screenshot({ path: join(dir, "share-image.png") });
  for (const choice of ["Total only", "Repository", "Organization", "Dark"]) {
    await expectHoldsStill(
      page,
      [
        ".contributions-share",
        ".contributions-share__footer button",
        ".contributions-share__controls [aria-label='Break down by']",
        ".contributions-share__controls [aria-label='Background']"
      ],
      () => dialog.getByRole("radio", { name: choice, exact: true }).check({ force: true })
    );
  }
});
