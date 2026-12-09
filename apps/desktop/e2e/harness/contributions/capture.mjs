import { chromium } from "@playwright/test";

const browser = await chromium.launch({
  executablePath: process.env.PWRGIT_REVIEW_CHROMIUM || undefined
});
const baseUrl = process.env.PWRGIT_REVIEW_URL ?? "http://127.0.0.1:43821";
const directory =
  process.env.PWRGIT_HARNESS_SHOTS ?? "/tmp/pwrgit-contributions-review";
try {
  for (const [name, width, query, range, popover] of [
    ["after-30-dark", 1180, "", null, null],
    ["after-30-light", 1180, "light", null, null],
    ["after-today", 1180, "", "Today", null],
    ["after-year-backfill", 1180, "", "1 year", null],
    ["after-partial-sso", 1180, "sso", null, "Partial coverage"],
    ["after-partial-sso-640", 640, "sso", null, "Partial coverage"],
    ["after-rate-limited", 1180, "rate", null, null],
    ["after-collecting", 1180, "collecting", null, null],
    ["after-720", 720, "", null, null],
    ["after-640", 640, "", null, null],
    ["after-refresh-options", 720, "", null, "Refresh options"],
    ["after-authored-flow", 1180, "about", null, null]
  ]) {
    const page = await browser.newPage({
      viewport: { width, height: width <= 720 ? 930 : 865 },
      timezoneId: "America/New_York"
    });
    const errors = [];
    page.on("pageerror", (error) => errors.push(error));
    await page.clock.setFixedTime(new Date("2026-10-11T16:00:00Z"));
    await page.goto(`${baseUrl}/e2e/harness/contributions/?${query}`);
    await page
      .getByText(
        query === "collecting"
          ? "Collecting…"
          : query === "rate"
            ? "Saved 11:52 AM"
            : "Synced 11:52 AM",
        { exact: true }
      )
      .waitFor();
    if (range)
      await page.getByRole("radio", { name: range, exact: true }).click();
    if (popover)
      await page.getByRole("button", { name: popover, exact: true }).click();
    if (query === "about") {
      await page.getByText("About these numbers", { exact: false }).click();
      await page
        .getByRole("button", { name: "Clear saved data…" })
        .scrollIntoViewIfNeeded();
    }
    await page.evaluate(() => document.fonts.ready);
    const geometry = await page.evaluate(() => {
      const root = document.querySelector(".contributions");
      const bounds = (selector) =>
        document.querySelector(selector).getBoundingClientRect().toJSON();
      return {
        viewport: root.clientWidth,
        scrollWidth: root.scrollWidth,
        accounts: bounds(".activity-controls__accounts"),
        panel: document
          .querySelector(".activity-popover__surface, .pop-menu")
          ?.getBoundingClientRect()
          .toJSON(),
        windowWidth: window.innerWidth,
        windowHeight: window.innerHeight,
        range: bounds(".activity-controls__range"),
        sync: bounds(".activity-controls__sync"),
        stats: [...document.querySelectorAll(".usage-overview__stat")].map(
          (node) => node.getBoundingClientRect().top
        ),
        chart: bounds(".usage-overview__bars"),
        overview: bounds(".usage-overview__body")
      };
    });
    if (geometry.viewport < geometry.scrollWidth)
      throw new Error(
        `${name} overflowed the contribution scroller: ${JSON.stringify(geometry)}`
      );
    if (geometry.chart.height !== 156)
      throw new Error(`${name} changed chart height`);
    if (
      width === 1180 &&
      !["sso", "collecting"].includes(query) &&
      (Math.abs(geometry.range.y - geometry.sync.y) > 5 ||
        Math.abs(geometry.range.y - geometry.accounts.y) > 5)
    )
      throw new Error(`${name} unexpectedly wrapped its wide toolbar`);
    if (
      geometry.panel &&
      (geometry.panel.left < 0 ||
        geometry.panel.right > geometry.windowWidth ||
        geometry.panel.bottom > geometry.windowHeight)
    )
      throw new Error(`${name} clipped its open control`);
    if (width <= 720) {
      if (
        geometry.accounts.bottom > geometry.range.y ||
        geometry.range.bottom > geometry.sync.y
      )
        throw new Error(`${name} lost its narrow controls order`);
      if (
        geometry.stats[0] !== geometry.stats[2] ||
        geometry.stats[0] >= geometry.stats[3] ||
        geometry.stats[3] !== geometry.stats[4]
      )
        throw new Error(`${name} lost its 3 + 2 stats layout`);
      if (geometry.chart.width / geometry.overview.width < 0.9)
        throw new Error(`${name} did not stack the chart`);
    }
    if (errors.length) throw errors[0];
    await page.screenshot({ animations: "disabled", path: `${directory}/${name}.png` });
    console.log(
      `${name}: ${geometry.viewport}px wide, ${geometry.chart.height}px plot, ${new Set(geometry.stats).size} stats rows`
    );
    await page.close();
  }
} finally {
  await browser.close();
}
