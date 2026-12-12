import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { _electron as electron, expect, test, type ElectronApplication, type Page } from "@playwright/test";
import fc from "fast-check";
import { cleanEnv } from "./fixtures/electron-app";
import { buildHarness } from "./harness/build";
import type { EntrySpec, MenuGeometry } from "./harness/menu-geometry/main";

/**
 * `ContextMenu`'s geometry, modelled in Chromium against a Vite build of the
 * real component and stylesheet (`harness/menu-geometry`). jsdom cannot see
 * any of this.
 *
 * The promises, for any menu the `MenuItem` type can describe:
 *
 * 1. **A one-line entry is 24px tall; an entry with a hint is at least 36px.**
 *    Its label stays on one line.
 * 2. **Labels share a left edge.** An entry's label starts after the 8px
 *    padding, plus the 14px check slot and 6px gap when the entry has a slot
 *    (the menu has a check column, or the entry is `inset`).
 * 3. **A heading's label starts where its group's labels start:** at the
 *    check column when the menu has one, at the padding when it does not.
 *    "Edit history from here" sat 20px right of its entries, which have no
 *    check column.
 * 4. **Nothing scrolls sideways, and the menu stays in the window.**
 *
 * `MBT_RUNS` widens the search locally (`MBT_RUNS=500`).
 * `PWRGIT_HARNESS_SHOTS=<dir>` writes the pinned heading case as a PNG.
 */

const HERE = dirname(fileURLToPath(import.meta.url));
const POLL_MS = 25;
/** The menu's 1px border and 4px padding, then the entry's 8px padding. */
const LABEL_INSET = 1 + 4 + 8;
/** The 14px check slot and the entry's 6px gap. */
const SLOT = 14 + 6;

type Harness = {
  ready: Promise<void>;
  mount: (entries: EntrySpec[], theme?: "light" | "dark") => void;
  measure: () => MenuGeometry | null;
};

async function measureMenu(page: Page, entries: EntrySpec[]): Promise<MenuGeometry> {
  await page.evaluate((list) => (window as unknown as { __harness: Harness }).__harness.mount(list), entries);
  // Placement runs in a layout effect; read after the next two frames.
  const geometry = await page.evaluate(
    () =>
      new Promise<MenuGeometry | null>((resolve) =>
        requestAnimationFrame(() =>
          requestAnimationFrame(() => resolve((window as unknown as { __harness: Harness }).__harness.measure()))
        )
      )
  );
  if (geometry === null) throw new Error("the menu did not render");
  return geometry;
}

/** Every promise above, checked against one rendered menu. */
function check(entries: EntrySpec[], g: MenuGeometry): void {
  const checkColumn = entries.some((e) => e.type === "item" && e.checked !== undefined);
  const visible = entries.filter((e) => e.type !== "sep");
  expect(g.entries.length, "one rendered row per item and heading").toBe(visible.length);
  const base = g.menu.left + LABEL_INSET;

  visible.forEach((spec, i) => {
    const row = g.entries[i]!;
    const where = `${spec.type} ${i} "${spec.label}"`;
    expect(row.overflowX, `${where} is wider than its row`).toBe(false);
    expect(row.labelLines, `${where}'s label wraps`).toBe(1);
    if (spec.type === "item") {
      if (spec.hint === undefined) expect(row.box.height, `${where} height`).toBeCloseTo(24, 1);
      else expect(row.box.height, `${where} height`).toBeGreaterThanOrEqual(35.9);
      const slot = checkColumn || spec.inset === true;
      expect(row.labelLeft - base, `${where} label left`).toBeCloseTo(slot ? SLOT : 0, 0);
    } else {
      expect(row.labelLeft - base, `${where} label left`).toBeCloseTo(checkColumn ? SLOT : 0, 0);
    }
  });

  expect(g.menuOverflowX, "the menu scrolls sideways").toBe(false);
  expect(g.menu.right).toBeLessThanOrEqual(g.viewport.width);
  expect(g.menu.bottom).toBeLessThanOrEqual(g.viewport.height);
}

const LABELS = [
  "Copy path",
  "Reveal in Finder",
  "Pause scheduled sync",
  "Squash 12 commits into one…",
  "Every 15 minutes",
  "Remove repository…",
  "Pull automatically"
];
const HINTS = [
  "Nothing has run yet",
  "At most hourly. Never changes a tag.",
  "Paused after Git used 4m 12s of CPU",
  "Fast-forward clean fork branches during Pull"
];

const item: fc.Arbitrary<EntrySpec> = fc.record(
  {
    type: fc.constant("item" as const),
    label: fc.constantFrom(...LABELS),
    hint: fc.constantFrom(...HINTS),
    checked: fc.boolean(),
    radio: fc.boolean(),
    inset: fc.constant(true),
    shortcut: fc.constantFrom("⌘C", "⇧⌘R"),
    disabled: fc.constant(true),
    danger: fc.constant(true)
  },
  { requiredKeys: ["type", "label"] }
);
const heading: fc.Arbitrary<EntrySpec> = fc.record(
  {
    type: fc.constant("heading" as const),
    label: fc.constantFrom("Edit history from here", "Fetch automatically", "Sync"),
    hint: fc.constantFrom("2 of these 5 commits are already pushed.")
  },
  { requiredKeys: ["type", "label"] }
);
const menu = fc
  .array(fc.oneof({ arbitrary: item, weight: 5 }, { arbitrary: heading, weight: 1 }, { arbitrary: fc.constant<EntrySpec>({ type: "sep" }), weight: 1 }), {
    minLength: 1,
    maxLength: 12
  })
  .filter((entries) => entries.some((e) => e.type === "item"));

test.describe("Context menu geometry", () => {
  let app: ElectronApplication;
  let page: Page;

  test.beforeAll(async () => {
    const out = mkdtempSync(join(tmpdir(), "pwrgit-menu-geometry-"));
    const html = await buildHarness("menu-geometry", join(out, "dist"));
    app = await electron.launch({
      args: [
        "--disable-accelerated-video-decode",
        "--disable-accelerated-video-encode",
        ...(process.env["PWRGIT_E2E_DISABLE_GPU"] === "1" ? ["--disable-gpu"] : []),
        join(HERE, "harness/electron-main.cjs")
      ],
      env: cleanEnv({ PWRGIT_HARNESS_HTML: html, PWRGIT_HARNESS_WIDTH: "1000", PWRGIT_HARNESS_HEIGHT: "800" })
    });
    page = await app.firstWindow();
    await page.waitForFunction(() => "__harness" in window, undefined, { polling: POLL_MS });
    await page.evaluate(() => (window as unknown as { __harness: Harness }).__harness.ready);
  });

  test.afterAll(async () => {
    await app?.close();
  });

  // The shrunk counterexample: a heading over plain entries (the commit
  // menu's "Edit history from here") was indented as if for a check column.
  test("a heading over entries without a check column starts at their labels", async () => {
    const entries: EntrySpec[] = [
      { type: "item", label: "Copy path" },
      { type: "sep" },
      { type: "heading", label: "Edit history from here", hint: "2 of these 5 commits are already pushed." },
      { type: "item", label: "Squash 12 commits into one…" }
    ];
    const geometry = await measureMenu(page, entries);
    const shots = process.env["PWRGIT_HARNESS_SHOTS"];
    if (shots !== undefined) {
      mkdirSync(shots, { recursive: true });
      await page.locator(".pop-menu").screenshot({ path: join(shots, "menu-heading.png") });
    }
    check(entries, geometry);
  });

  test("a heading over a checked group starts at the check column", async () => {
    const entries: EntrySpec[] = [
      { type: "heading", label: "Fetch automatically" },
      { type: "item", label: "Every 15 minutes", checked: true, radio: true },
      { type: "item", label: "Every 30 minutes", checked: false, radio: true },
      { type: "sep" },
      { type: "item", label: "Show last run", inset: true, hint: "Nothing has run yet" }
    ];
    check(entries, await measureMenu(page, entries));
  });

  test("any menu keeps its rows, labels and headings on the grid", async () => {
    const runs = Number(process.env["MBT_RUNS"] ?? 40);
    test.setTimeout(30_000 + runs * 500);
    await fc.assert(
      fc.asyncProperty(menu, async (entries) => check(entries, await measureMenu(page, entries))),
      { numRuns: runs }
    );
  });
});
