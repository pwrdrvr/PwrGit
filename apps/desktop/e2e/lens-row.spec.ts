import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { launchApp, type AppHandle } from "./fixtures/electron-app";
import { createGitSandbox, type GitSandbox } from "./fixtures/git-sandbox";
import { setSidebarWidth } from "./fixtures/sidebar-width";
import {
  collapseWorktrees,
  expandRepoGroup,
  expandWorktrees,
  lensChip,
  primaryShortcut,
  worktreeRow,
  clickAddFolders
} from "./fixtures/steps";

let sandbox: GitSandbox | null = null;
let handle: AppHandle | null = null;

test.afterEach(async () => {
  if (handle !== null) {
    await handle.cleanup();
    handle = null;
  }
  sandbox?.cleanup();
  sandbox = null;
});

/**
 * Does the lens row fit inside the sidebar?
 *
 * This replaces a per-chip glyph-clipping measurement. The old row was five
 * text chips in a fixed five-track grid, and the failure mode was a label
 * losing glyphs off both edges — so the guard had to measure content vs. track
 * with a Range. Icons are fixed-size, so the only thing that can go wrong now
 * is the ROW overflowing its container, which is one measurement.
 */
/**
 * Records where each press event lands from now on (target row, point,
 * drags, scrolls), plus the selected row after each one. Returns a reader
 * for a failure message.
 */
async function tracePress(window: Page): Promise<() => Promise<string>> {
  await window.evaluate(() => {
    const log: string[] = [];
    (window as unknown as { __pressTrace: string[] }).__pressTrace = log;
    const t0 = performance.now();
    const label = (el: EventTarget | null): string => {
      if (!(el instanceof Element)) return String(el);
      const row = el.closest(".wt-row");
      const wt = row === null ? "" : ` row=${row.getAttribute("data-wt-id")}`;
      return `${el.tagName.toLowerCase()}.${String(el.className)}${wt}`;
    };
    const selected = (): string =>
      [...document.querySelectorAll(".wt-row.is-selected")]
        .map((r) => r.getAttribute("data-wt-id"))
        .join(",") || "none";
    const types = ["pointerdown", "mousedown", "mouseup", "click", "dragstart", "dragend", "scroll"];
    for (const type of types) {
      document.addEventListener(
        type,
        (e) => {
          const at = e instanceof MouseEvent ? ` @${e.clientX},${e.clientY}` : "";
          const ms = (performance.now() - t0).toFixed(0);
          log.push(`${ms}ms ${type} ${label(e.target)}${at}`);
          requestAnimationFrame(() => log.push(`  selected=${selected()}`));
        },
        true
      );
    }
  });
  return () =>
    window.evaluate(() =>
      (window as unknown as { __pressTrace: string[] }).__pressTrace.join("\n")
    );
}

async function lensRowOverflow(window: Page): Promise<number> {
  return window.locator(".lens-filter").evaluate((el) => {
    const parent = el.parentElement;
    if (parent === null) return 0;
    return Math.round(
      (el.getBoundingClientRect().right - parent.getBoundingClientRect().right) *
        100
    ) / 100;
  });
}

test("the lens row fits, and names every lens for the keyboard", async () => {
  sandbox = createGitSandbox();
  // A three-digit "All" and a real "Behind" count — the pairing that used to
  // overrun the equal-width tracks.
  for (let i = 0; i < 12; i += 1) {
    sandbox.makeRepo(`repo-${String(i).padStart(2, "0")}`);
  }
  for (const name of ["behind-a", "behind-b", "behind-c"]) {
    sandbox.makeRepoBehindRemote(name, { behindBy: 2 });
  }

  handle = await launchApp();
  const { window } = handle;
  await handle.setPickDirectory(sandbox.reposDir);
  await clickAddFolders(window);
  await lensChip(window, "All").click();
  await expect(window.locator(".repo-row__name")).toHaveCount(15, {
    timeout: 20_000
  });

  // Icons carry no text, so the count each label used to show has to survive in
  // the accessible name — otherwise the information is simply gone. "All" is
  // the count to assert on: it's just repos.length, whereas Behind/Stale read
  // per-worktree state that is computed lazily when a repo is expanded, so
  // they are legitimately 0 on a list nobody has opened yet.
  await expect(lensChip(window, "All")).toHaveAttribute(
    "aria-label",
    /^All \(15\)$/
  );
  // A lens with nothing in it carries no parenthetical and no dot, so neither
  // is decoration. No repo has been opened, pinned, changed, or state-computed
  // yet, so the honest first-run Focused set is empty.
  await expect(lensChip(window, "Stale")).toHaveAttribute("aria-label", "Stale");
  await expect(lensChip(window, "Stale").locator(".lens-chip__dot")).toHaveCount(0);
  await expect(lensChip(window, "Focused")).toHaveAttribute(
    "aria-label",
    "Focused"
  );
  await expect(
    lensChip(window, "Focused").locator(".lens-chip__dot")
  ).toHaveCount(0);
  await expect(lensChip(window, "All").locator(".lens-chip__dot")).toHaveCount(1);
  // The active lens still spells its count out.
  await expect(window.locator(".lens-filter__count")).toHaveText("15");

  expect(await lensRowOverflow(window)).toBeLessThanOrEqual(0);

  // A large focused set is bounded without becoming unreachable. Pins are an
  // explicit Focus rule and update optimistically, so this does not depend on
  // lazy Git-state computation.
  const pins = window.locator(".repo-row .pin");
  for (let index = 0; index < 15; index += 1) await pins.nth(index).click();
  await lensChip(window, "Focused").click();
  await expect(window.locator(".repo-row__name")).toHaveCount(12);
  await expect(
    window.getByRole("button", { name: "Show all 15 focused" })
  ).toBeVisible();
  await window.getByRole("button", { name: "Show all 15 focused" }).click();
  await expect(window.locator(".repo-row__name")).toHaveCount(15);
});

test("the lens row survives the narrowest sidebar at the largest text size", async () => {
  sandbox = createGitSandbox();
  for (let i = 0; i < 12; i += 1) {
    sandbox.makeRepo(`repo-${String(i).padStart(2, "0")}`);
  }

  handle = await launchApp();
  const { window } = handle;
  await handle.setPickDirectory(sandbox.reposDir);
  await clickAddFolders(window);
  await lensChip(window, "All").click();
  await expect(window.locator(".repo-row__name")).toHaveCount(12, {
    timeout: 20_000
  });

  // 240 is useColumnResize's floor. Combined with the largest text notch this
  // is the case the OLD row could not survive at all: its own CSS note recorded
  // "Pinned 13" clearing by ~0.5px at 320px, so one notch overflowed it. Icons
  // don't read the type scale, which is the whole point of the change.
  await setSidebarWidth(window, 240);
  await expect(
    window.getByRole("separator", { name: "Resize sidebar" })
  ).toHaveAttribute("aria-valuenow", "240");
  await window.evaluate(() =>
    document.documentElement.setAttribute("data-sidebar-text", "xl")
  );
  await lensChip(window, "All").click();
  await expect(window.locator(".repo-row__name")).toHaveCount(12, {
    timeout: 20_000
  });

  // The names did grow — otherwise this asserts nothing about the notch.
  const nameSize = await window
    .locator(".repo-row__name")
    .first()
    .evaluate((el) => getComputedStyle(el).fontSize);
  expect(nameSize).toBe("15px");

  expect(await lensRowOverflow(window)).toBeLessThanOrEqual(0);
});

test("the lens chips divide the sidebar's surplus width", async () => {
  sandbox = createGitSandbox();
  for (let i = 0; i < 4; i += 1) sandbox.makeRepo(`repo-${i}`);

  handle = await launchApp();
  const { window } = handle;
  await handle.setPickDirectory(sandbox.reposDir);
  await clickAddFolders(window);
  await expect(window.locator(".repo-row__name")).toHaveCount(4, {
    timeout: 20_000
  });

  const chipWidth = (): Promise<number> =>
    window
      .locator(".lens-chip")
      .first()
      .evaluate((el) => el.getBoundingClientRect().width);

  // Establish each layout through the resizer and read its width back before
  // measuring. Storage belongs to the mounted hook; writing it behind the
  // hook's back and reloading races its pending 200ms persistence timer.
  const setWidth = async (px: string): Promise<void> => {
    await setSidebarWidth(window, Number(px));
    await expect(
      window.getByRole("separator", { name: "Resize sidebar" })
    ).toHaveAttribute("aria-valuenow", px);
  };

  // 240 is useColumnResize's floor. `min-content` is each track's floor, so no
  // chip can be squeezed under the 30px one glyph needs — but the row is free
  // to hand out whatever surplus the narrow layout leaves, and it does. This
  // asserts the floor and the fit, NOT a pixel count: the exact width here is
  // a function of the container query's padding, the options button and the
  // active count's digits, none of which this test is about.
  await setWidth("240");
  const atFloor = await chipWidth();
  expect(atFloor).toBeGreaterThanOrEqual(30);
  expect(await lensRowOverflow(window)).toBeLessThanOrEqual(0);

  // Widen, and the chips take the surplus instead of leaving it as dead space
  // between the last chip and the count. This was five 30px controls huddled
  // at the left of a pill built to hold them; PwrAgnt's `.lens-switch` is the
  // same control as one minmax(min-content, 1fr) grid, and its own CSS asks
  // for the two to be kept in step.
  await setWidth("420");
  const widened = await chipWidth();
  expect(widened).toBeGreaterThan(atFloor + 10);
  expect(await lensRowOverflow(window)).toBeLessThanOrEqual(0);

  // And the presence dot rides its own glyph rather than the chip's corner —
  // at this width a chip-anchored dot sat nearer the next icon than its own.
  const drift = await window
    .locator(".lens-chip", { has: window.locator(".lens-chip__dot") })
    .first()
    .evaluate((chip) => {
      const glyph = chip
        .querySelector(".lens-chip__glyph")!
        .getBoundingClientRect();
      const dot = chip.querySelector(".lens-chip__dot")!.getBoundingClientRect();
      return dot.left - glyph.right;
    });
  expect(Math.abs(drift)).toBeLessThanOrEqual(4);
});

test("sidebar rows are sized by their content, not by a fixed box", async () => {
  sandbox = createGitSandbox();
  sandbox.makeRepo("dense", { worktrees: ["feature/one"] });

  handle = await launchApp();
  const { window } = handle;
  await handle.setPickDirectory(sandbox.reposDir);
  await clickAddFolders(window);
  await lensChip(window, "All").click();
  const repoRow = window.locator(".repo-row", { hasText: "dense" });
  await expect(repoRow).toBeVisible({ timeout: 20_000 });

  // The point of content-sizing is that the row tracks its type. Guarding the
  // rendered height is the only way to catch the failure that actually
  // happened: `height` was removed, but a fixed 24px pin button silently
  // became the new floor, so the row stayed ~32px and the density work bought
  // nothing. Shrinking it to 20px still left the pin in charge at 30px.
  //
  // The floor here is arithmetic, not taste: a 13px name at line-height 1.25
  // is 16.25px, plus 4px padding top and bottom and a 1px border, so ~26px is
  // as short as Comfortable goes at the default notch. 28 leaves room for host
  // font rounding while still catching a fixed-size child (pin, badge, kebab)
  // taking the row over — the first two cuts of this change stalled at 32px
  // and 30px exactly that way, and a looser bound waved one of them through.
  const repoHeight = await repoRow.evaluate((el) => el.getBoundingClientRect().height);
  expect(repoHeight).toBeLessThanOrEqual(28);

  // Worktree rows have the same trap in a different child — the 24px kebab —
  // so guard them too. 11px mono at 1.25 is 13.75, + 3px padding each side + 2
  // border ≈ 22; 24 is the rounding allowance.
  await expandRepoGroup(window, "dense");
  await expandWorktrees(window, "dense");
  const wtRow = window.locator(".wt-row").first();
  await expect(wtRow).toBeVisible();
  const wtHeight = await wtRow.evaluate((el) => el.getBoundingClientRect().height);
  expect(wtHeight).toBeLessThanOrEqual(24);

  // Compact is the tight setting; Comfortable is not. Both must move.
  await window.evaluate(() =>
    document.documentElement.setAttribute("data-density", "compact")
  );
  const compactRepo = await repoRow.evaluate((el) => el.getBoundingClientRect().height);
  const compactWt = await wtRow.evaluate((el) => el.getBoundingClientRect().height);
  expect(compactRepo).toBeLessThan(repoHeight);
  expect(compactWt).toBeLessThan(wtHeight);
  await window.evaluate(() =>
    document.documentElement.removeAttribute("data-density")
  );

  // And it must actually GROW with the axis — a row that ignores the notch
  // would also pass the bound above.
  await window.evaluate(() =>
    document.documentElement.setAttribute("data-sidebar-text", "xl")
  );
  const grown = await repoRow.evaluate((el) => el.getBoundingClientRect().height);
  expect(grown).toBeGreaterThan(repoHeight);
});

test("every lens shares one left edge — the Pinned grip must not indent its rows", async () => {
  sandbox = createGitSandbox();
  for (const name of ["alpha", "bravo"]) sandbox.makeRepo(name);

  handle = await launchApp();
  const { window } = handle;
  await handle.setPickDirectory(sandbox.reposDir);
  await clickAddFolders(window);
  await lensChip(window, "All").click();
  await expect(window.locator(".repo-row__name")).toHaveCount(2, {
    timeout: 20_000
  });
  const nameLeft = async (): Promise<number> =>
    window
      .locator(".repo-row__name", { hasText: "alpha" })
      .evaluate((el) => el.getBoundingClientRect().left);
  const allLeft = await nameLeft();

  // Pin both and switch lens. The Pinned lens renders a drag grip that the
  // others don't; it is invisible at rest, but it used to be an in-flow flex
  // child, so it shifted every Pinned row's content right by its width and the
  // list read as indented next to Focused. Out of flow, the edges agree.
  for (const name of ["alpha", "bravo"]) {
    await window.locator(".repo-row", { hasText: name }).locator(".pin").click();
  }
  await lensChip(window, "Pinned").click();
  await expect(window.locator(".repo-row__name")).toHaveCount(2);
  const pinnedLeft = await nameLeft();
  expect(Math.abs(pinnedLeft - allLeft)).toBeLessThanOrEqual(0.5);
});

test("a long ref-list branch name ellipsises instead of hard-clipping", async () => {
  sandbox = createGitSandbox();
  const repo = sandbox.makeRepo("refs-overflow");
  repo.createBranch("feature/a-branch-name-far-wider-than-the-sidebar-can-show");

  handle = await launchApp();
  const { window } = handle;
  await handle.setPickDirectory(sandbox.reposDir);
  await clickAddFolders(window);
  await lensChip(window, "All").click();
  await expandRepoGroup(window, "refs-overflow");
  await window.getByRole("button", { name: /^Branches/ }).first().click();

  // The name span is a child of an inline-FLEX wrapper (it sits beside the
  // hover-revealed copy glyph). `text-overflow` does nothing on a flex
  // container, so when the name was a bare text node it clipped mid-glyph into
  // the status label — no ellipsis, no gutter. The fix gives the text its own
  // flex item; assert on the item, since that is where the property has to land.
  const name = window
    .locator(".ref-branch-row__name .refs-copyable-name__text")
    .filter({ hasText: "a-branch-name-far-wider" });
  await expect(name).toBeVisible({ timeout: 15_000 });

  const box = await name.evaluate((el) => {
    const style = getComputedStyle(el);
    return {
      display: style.display,
      textOverflow: style.textOverflow,
      overflows: el.scrollWidth > el.clientWidth
    };
  });
  // If it does not overflow, the test proves nothing — widen the branch name.
  expect(box.overflows).toBe(true);
  expect(box.textOverflow).toBe("ellipsis");
  // `flex`/`inline-flex` here is the regression: the property would be inert.
  expect(box.display).not.toContain("flex");
});

test("the selected worktree row clears BOTH sticky bars when grouped", async () => {
  sandbox = createGitSandbox();
  const repo = sandbox.makeRepo("grouped");
  for (let i = 0; i < 12; i += 1) repo.addWorktree(`feature/w-${i}`);
  // A second root is what turns group-by-folder on (it needs roots.length > 1),
  // and it is on by default from there.
  const otherRoot = sandbox.worktreeRoot;
  sandbox.git(otherRoot, "init", "-b", "main", "elsewhere");
  sandbox.commit(join(otherRoot, "elsewhere"), "README.md", "# elsewhere");

  handle = await launchApp();
  const { window } = handle;
  await handle.setPickDirectories([sandbox.reposDir, otherRoot]);
  await clickAddFolders(window);
  await lensChip(window, "All").click();
  await expect(window.locator(".repo-group__head")).not.toHaveCount(0, {
    timeout: 20_000
  });
  await expandRepoGroup(window, "grouped");
  await expandWorktrees(window, "grouped");

  const row = worktreeRow(window, "feature/w-1");
  await expect(row).toBeVisible({ timeout: 15_000 });
  const id = await row.getAttribute("data-wt-id");
  expect(id).not.toBeNull();
  // The primary worktree is already selected and sticky.  Chromium can leave
  // this row visible but directly underneath that sticky row after expanding
  // the section; a centre click then lands on the primary row's merged tag.
  // Centre the intended row first and prove its centre owns the hit point, so
  // the pointer gesture below selects the row this test is about.
  await row.evaluate((el) => el.scrollIntoView({ block: "center" }));
  await expect.poll(async () =>
    row.evaluate((el) => {
      const rect = el.getBoundingClientRect();
      return document
        .elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2)
        ?.closest<HTMLElement>("[data-wt-id]")
        ?.dataset["wtId"];
    })
  ).toBe(id);
  const pressTrace = await tracePress(window);
  await row.click();
  // Ask which row holds the selection, so a failure names it (or says none
  // does). This click once failed on one macOS runner, twice in a row, and
  // never locally; the trace says where the press went.
  try {
    await expect(window.locator(".wt-row.is-selected")).toHaveAttribute(
      "data-wt-id",
      id as string
    );
  } catch (error) {
    throw new Error(`${String(error)}\n\nPress trace:\n${await pressTrace()}`);
  }

  // Scroll far enough that the row would have left the viewport unaided. The
  // selected row is sticky so the active worktree stays reachable down a long
  // list — but the offset only cleared the repo header, and grouped there is a
  // 28px folder heading above THAT. The row parked at the header's top edge and
  // both opaque bars (z-index 4 and 5, against the row's 2) painted straight
  // over it: it vanished completely rather than staying put.
  await window.locator(".sidebar__list").evaluate((el) => {
    el.scrollTop = 300;
  });
  await window.waitForTimeout(300);

  const geom = await window.evaluate(() => {
    const rect = (s: string): DOMRect | null =>
      document.querySelector(s)?.getBoundingClientRect() ?? null;
    return {
      repoRow: rect(".repo-group .repo-row"),
      selected: rect(".wt-row.is-selected")
    };
  });
  expect(geom.repoRow).not.toBeNull();
  expect(geom.selected).not.toBeNull();
  const repoRow = geom.repoRow as DOMRect;
  const selected = geom.selected as DOMRect;
  // The whole point: it sits BELOW the repo header, not under it.
  expect(selected.top).toBeGreaterThanOrEqual(repoRow.bottom - 0.5);
});

test("the repo row counts linked worktrees only, and hides a zero", async () => {
  sandbox = createGitSandbox();
  sandbox.makeRepo("bare-checkout");
  sandbox.makeRepo("has-two", { worktrees: ["feature/a", "feature/b"] });

  handle = await launchApp();
  const { window } = handle;
  await handle.setPickDirectory(sandbox.reposDir);
  await clickAddFolders(window);
  await lensChip(window, "All").click();
  await expect(window.locator(".repo-row__name")).toHaveCount(2, {
    timeout: 20_000
  });

  // The primary checkout is the repo's own directory, not a worktree someone
  // added — counting it made every repo claim one more than it has.
  const bare = window.locator(".repo-row", { hasText: "bare-checkout" });
  await expect(bare.locator(".repo-row__wtcount")).toHaveCount(0);

  const two = window.locator(".repo-row", { hasText: "has-two" });
  await expect(two.locator(".repo-row__wtcount")).toHaveText("2 wts");
});

test("the section headings account for every worktree the repo row claims", async () => {
  sandbox = createGitSandbox();
  sandbox.makeRepo("split", {
    worktrees: ["feature/pinned-one", "feature/plain-one", "feature/plain-two"]
  });

  handle = await launchApp();
  const { window } = handle;
  await handle.setPickDirectory(sandbox.reposDir);
  await clickAddFolders(window);
  await lensChip(window, "All").click();
  await expandRepoGroup(window, "split");
  await expandWorktrees(window, "split");

  const row = window.locator(".repo-row", { hasText: "split" });
  await expect(row.locator(".repo-row__wtcount")).toHaveText("3 wts");
  // Nothing pinned yet, so the single disclosure holds all three and matches.
  await expect(
    window.getByRole("button", { name: /^Worktrees 3/ })
  ).toBeVisible();
  await expect(window.locator(".wt-subhead")).toHaveCount(0);

  // Pin one. It moves into the elevated block, which now names itself — the
  // regression this guards is the old "Worktrees 0" sitting under visible rows.
  const pinned = window.locator(".wt-row", { hasText: "feature/pinned-one" });
  await expect(async () => {
    await pinned.hover();
    const pin = pinned.getByRole("button", { name: "Pin worktree" });
    // A successful pointer action does not prove that Chromium delivered the
    // click to this hover-only control. Keep the state assertion inside the
    // retry so a swallowed click is attempted again instead of surfacing much
    // later as a missing section heading.
    if (await pin.isVisible()) await pin.click({ timeout: 1_000 });
    await expect(
      pinned.getByRole("button", { name: "Unpin worktree" })
    ).toBeVisible({ timeout: 1_000 });
  }).toPass({ timeout: 20_000 });

  await expect(window.locator(".wt-subhead")).toHaveCount(1);
  await expect(window.locator(".wt-subhead")).toContainText("Pinned");
  await expect(window.locator(".wt-subhead .ref-section__count")).toHaveText("1");
  await expect(
    window.getByRole("button", { name: /^Other worktrees 2/ })
  ).toBeVisible();
  // 1 + 2 = the 3 the repo row still claims.
  await expect(row.locator(".repo-row__wtcount")).toHaveText("3 wts");
});

test("the worktree row reserves no lane for the kebab", async () => {
  sandbox = createGitSandbox();
  sandbox.makeRepo("roomy", { worktrees: ["feature/one"] });

  handle = await launchApp();
  const { window } = handle;
  await handle.setPickDirectory(sandbox.reposDir);
  await clickAddFolders(window);
  await lensChip(window, "All").click();
  await expandRepoGroup(window, "roomy");
  await expandWorktrees(window, "roomy");

  const row = window.locator(".wt-row", { hasText: "feature/one" });
  await expect(row).toBeVisible({ timeout: 15_000 });

  // 31px of every row was held for a kebab that is invisible at rest — 13% of
  // the row at the 240px minimum, taken from the only field that shrinks. The
  // actions float over the row's tail on hover instead, so the resting reserve
  // should now be single-digit.
  const padRight = await row.evaluate((el) =>
    parseFloat(getComputedStyle(el).paddingRight)
  );
  expect(padRight).toBeLessThanOrEqual(10);

  // And the strip that replaced it must actually be opaque, or the branch name
  // reads straight through the buttons floating over it.
  const backdrop = await row
    .locator(".wt-row__hoveracts")
    .evaluate((el) => getComputedStyle(el).backgroundImage);
  expect(backdrop).toContain("gradient");

  // The strip spans the row's whole right edge now, so it must stay
  // click-through: only the button inside it takes pointer events. Otherwise it
  // swallows clicks meant for what it floats over — the PR chip is a real
  // role="button" sitting in exactly that slot.
  await row.hover();
  const events = await row.evaluate((el) => ({
    strip: getComputedStyle(
      el.querySelector(".wt-row__hoveracts") as Element
    ).pointerEvents,
    pin: getComputedStyle(
      el.querySelector(".wt-row__hoveracts .pin") as Element
    ).pointerEvents
  }));
  expect(events.strip).toBe("none");
  expect(events.pin).toBe("auto");
});

test("the worktree row's pin keeps a full target under the kebab", async () => {
  sandbox = createGitSandbox();
  sandbox.makeRepo("targets-wt", { worktrees: ["feature/one"] });

  handle = await launchApp();
  const { window } = handle;
  await handle.setPickDirectory(sandbox.reposDir);
  await clickAddFolders(window);
  await lensChip(window, "All").click();
  await expandRepoGroup(window, "targets-wt");
  await expandWorktrees(window, "targets-wt");

  const row = window.locator(".wt-row", { hasText: "feature/one" });
  await expect(row).toBeVisible({ timeout: 15_000 });
  await row.hover();

  // The pin's border box bleeds 4px right of its margin box (that negative
  // margin is how a 24px target occupies 16px), and the kebab hit-tests above
  // it as a later absolutely-positioned sibling. If the strip's right padding
  // does not clear the kebab's lane, the kebab silently eats part of the pin —
  // which is how the WCAG 2.5.8 fix would end up not applying to this row.
  const geom = await row.evaluate((el) => {
    const pin = el
      .querySelector(".wt-row__hoveracts .pin")!
      .getBoundingClientRect();
    const kebab = el.querySelector(".wt-row__menu")!.getBoundingClientRect();
    return { pinW: pin.width, pinH: pin.height, pinRight: pin.right, kebabLeft: kebab.left };
  });
  expect(geom.pinW).toBeGreaterThanOrEqual(24);
  expect(geom.pinH).toBeGreaterThanOrEqual(24);
  expect(geom.pinRight).toBeLessThanOrEqual(geom.kebabLeft + 0.5);
});

test("row focus is a solid ring, not a 12%-alpha whisper", async () => {
  sandbox = createGitSandbox();
  sandbox.makeRepo("focusable", { worktrees: ["feature/one"] });
  sandbox.makeRepo("neighbour");

  handle = await launchApp();
  const { window } = handle;
  await handle.setPickDirectory(sandbox.reposDir);
  await clickAddFolders(window);
  await lensChip(window, "All").click();
  const row = window.locator(".repo-row", { hasText: "focusable" });
  await expect(row).toBeVisible({ timeout: 20_000 });

  // These rows carry the roving tabindex, so they are the primary keyboard
  // target — and they had the weakest indicator in the sidebar (≈2.27:1,
  // under WCAG 2.4.11's 3:1) while small chrome buttons got a solid one.
  //
  // Arrow down and back rather than just calling focus(): `:focus-visible`
  // keys off the last INPUT MODALITY, and a bare programmatic focus with no
  // preceding key press leaves it at "pointer", so the rule under test simply
  // does not apply and every assertion below reads the unfocused values. The
  // round trip also lands focus through the roving tabindex, which is how a
  // user actually gets here.
  await row.focus();
  await window.keyboard.press("ArrowDown");
  await window.keyboard.press("ArrowUp");
  await expect(row).toBeFocused();

  const ring = await row.evaluate((el) => {
    const s = getComputedStyle(el);
    return { width: s.outlineWidth, style: s.outlineStyle, color: s.outlineColor };
  });
  expect(parseFloat(ring.width)).toBeGreaterThanOrEqual(2);
  expect(ring.style).toBe("solid");
  // --focus-ring is --accent at full strength; a transparent-ish ring is the
  // regression.
  expect(ring.color).not.toContain("rgba(0, 0, 0, 0)");
});

test("the row controls clear the 24px pointer-target floor", async () => {
  sandbox = createGitSandbox();
  sandbox.makeRepo("targets", { worktrees: ["feature/one"] });

  handle = await launchApp();
  const { window } = handle;
  await handle.setPickDirectory(sandbox.reposDir);
  await clickAddFolders(window);
  await lensChip(window, "All").click();
  await expandRepoGroup(window, "targets");

  // WCAG 2.5.8. Each of these is a 24px button collapsed by negative margins so
  // layout still sees a small box — measure the BORDER box, which is what the
  // pointer hits, not the space it occupies.
  for (const selector of [".repo-row .pin", ".wt-refresh", ".sort-cycle"]) {
    const box = await window
      .locator(selector)
      .first()
      .evaluate((el) => {
        const r = el.getBoundingClientRect();
        return { w: r.width, h: r.height };
      });
    expect(box.w, `${selector} width`).toBeGreaterThanOrEqual(24);
    expect(box.h, `${selector} height`).toBeGreaterThanOrEqual(24);
  }

  // …and collapsing them must not have grown the rows the density pass tuned.
  const repoHeight = await window
    .locator(".repo-row", { hasText: "targets" })
    .evaluate((el) => el.getBoundingClientRect().height);
  expect(repoHeight).toBeLessThanOrEqual(28);
});

test("a first run lands in the one lens that has anything in it", async () => {
  sandbox = createGitSandbox();
  sandbox.makeRepo("zulu");
  sandbox.makeRepo("alpha");
  sandbox.makeRepo("mike");

  handle = await launchApp();
  const { window } = handle;
  await handle.setPickDirectory(sandbox.reposDir);
  await clickAddFolders(window);

  // Per-worktree state is computed lazily per repo, so on a profile nobody has
  // opened yet Focused, Behind and Stale are empty by construction. This used
  // to land the user in Focused and leave them staring at "No focused repos
  // yet" with three more empty lenses behind it.
  await expect(lensChip(window, "All")).toHaveAttribute(
    "aria-selected",
    "true",
    { timeout: 20_000 }
  );
  await expect(window.locator(".repo-row__name")).toHaveCount(3);
  for (const lens of ["Focused", "Behind", "Stale"]) {
    await expect(lensChip(window, lens), `${lens} chip`).toHaveAttribute(
      "aria-disabled",
      "true"
    );
  }

  // With nothing pinned, All is by name. (A pin leads every lens, above a
  // seam: pinned-repos.spec.ts and repo-reorder.spec.ts own that rule.)
  expect(await window.locator(".repo-row__name").allTextContents()).toEqual([
    "alpha",
    "mike",
    "zulu"
  ]);

  // One pin is enough to give Focused something to show, and the chip opens
  // the moment it does.
  await window.locator(".repo-row", { hasText: "zulu" }).locator(".pin").click();
  await expect(lensChip(window, "Focused")).not.toHaveAttribute(
    "aria-disabled",
    "true"
  );
  await lensChip(window, "Focused").click();
  await expect(window.locator(".repo-row__name")).toHaveText(["zulu"]);
  await expect(window.locator(".repo-row__focus-reason")).toHaveText("Pinned");
});

test("a window with no remembered lens opens on Focused once it has one", async () => {
  sandbox = createGitSandbox();
  sandbox.makeRepo("alpha");
  sandbox.makeRepo("bravo");

  handle = await launchApp();
  const { window } = handle;
  await handle.setPickDirectory(sandbox.reposDir);
  await clickAddFolders(window);
  await expect(window.locator(".repo-row__name")).toHaveCount(2, {
    timeout: 20_000
  });

  // Pin one, so Focused holds something across a reload without depending on
  // lazily computed Git state.
  await window
    .locator(".repo-row", { hasText: "alpha" })
    .locator(".pin")
    .click();

  // Drop every stored preference, including the lens the pin click did NOT
  // set, and remount. This is the returning-user path: nothing remembered, but
  // a profile whose persisted state already fills Focused.
  await window.evaluate(() => window.localStorage.clear());
  await window.reload();

  // The landing has to wait for repos to arrive. Before, it settled on the
  // "ready" that useRepoTree reports for a window with no profile yet — an
  // empty tree — so this promotion never happened and every returning user
  // was dropped into All.
  await expect(lensChip(window, "Focused")).toHaveAttribute(
    "aria-selected",
    "true",
    { timeout: 20_000 }
  );
  await expect(window.locator(".repo-row__name")).toHaveText(["alpha"]);
});

test("selecting a worktree row does not move it", async () => {
  sandbox = createGitSandbox();
  sandbox.makeRepo("steady", { worktrees: ["feature/one"] });

  handle = await launchApp();
  const { window } = handle;
  await handle.setPickDirectory(sandbox.reposDir);
  await clickAddFolders(window);
  await lensChip(window, "All").click();
  await expandRepoGroup(window, "steady");
  await expandWorktrees(window, "steady");

  // The selected row is `position: sticky` so it stays visible under the repo
  // header while a long list scrolls. Its `top` used to be a literal 36px —
  // the header's OLD fixed height. Once the header became content-sized, a
  // row that sat closer than 36px to the scrollport was shoved down to 36 the
  // moment it was selected, so the row (and its icon) visibly jumped. The
  // offset now derives from the header token; this pins that.
  const row = window.locator(".wt-row", { hasText: "feature/one" });
  await expect(row).toBeVisible();
  const before = await row.evaluate((el) => el.getBoundingClientRect().top);
  await row.click();
  await expect(row).toHaveClass(/is-selected/);
  const after = await row.evaluate((el) => el.getBoundingClientRect().top);
  expect(Math.abs(after - before)).toBeLessThanOrEqual(0.5);
});

test("the chosen lens survives a reload", async () => {
  sandbox = createGitSandbox();
  for (const name of ["alpha", "bravo"]) sandbox.makeRepo(name);

  handle = await launchApp();
  const { window } = handle;
  await handle.setPickDirectory(sandbox.reposDir);
  await clickAddFolders(window);
  await lensChip(window, "All").click();
  await expect(window.locator(".repo-row__name")).toHaveCount(2, {
    timeout: 20_000
  });

  // Pin one repo so Pinned holds something: a lens that restores to an empty
  // list can't tell "restored" apart from "fell back and found nothing".
  await window
    .locator(".repo-row", { hasText: "alpha" })
    .locator(".pin")
    .click();
  await lensChip(window, "Pinned").click();
  await expect(window.locator(".repo-row__name")).toHaveCount(1);
  await expect(lensChip(window, "Pinned")).toHaveAttribute(
    "aria-selected",
    "true"
  );

  // A reload is the renderer-only restart: the same thing HMR does in dev, and
  // the same thing a relaunch does to component state. Focused must not win.
  await window.reload();
  await expect(lensChip(window, "Pinned")).toHaveAttribute(
    "aria-selected",
    "true",
    { timeout: 20_000 }
  );
  await expect(lensChip(window, "Focused")).toHaveAttribute(
    "aria-selected",
    "false"
  );
  await expect(window.locator(".repo-row__name")).toHaveCount(1, {
    timeout: 20_000
  });
});

test("a viewed repo remains in Focused after a reload", async () => {
  sandbox = createGitSandbox();
  for (const name of ["alpha", "bravo"]) sandbox.makeRepo(name);

  handle = await launchApp();
  const { window } = handle;
  await handle.setPickDirectory(sandbox.reposDir);
  await clickAddFolders(window);
  await lensChip(window, "All").click();
  await expect(window.locator(".repo-row__name")).toHaveCount(2, {
    timeout: 20_000
  });

  // Expanding selects the primary checkout. Current selection is the first
  // Focus rule now. Clear the separately tested selection preference before
  // reload so this test continues to isolate the durable visit history.
  await expandRepoGroup(window, "alpha");
  await lensChip(window, "Focused").click();
  await expect(window.locator(".repo-row__name")).toHaveText(["alpha"]);
  await expect(window.locator(".repo-row__focus-reason")).toHaveText("Current");
  await window.evaluate(() => {
    for (const key of Object.keys(window.localStorage)) {
      if (key.startsWith("pwrgit.worktreeSelection.")) {
        window.localStorage.removeItem(key);
      }
    }
  });

  await window.reload();
  await expect(lensChip(window, "Focused")).toHaveAttribute(
    "aria-selected",
    "true",
    { timeout: 20_000 }
  );
  await expect(window.locator(".repo-row__name")).toHaveText(["alpha"]);
  await expect(window.locator(".repo-row__focus-reason")).toHaveText("Viewed");
});

// Focused and Fetch/Pull recent share the authored-commit signal. Unpushed work
// alone no longer counts, since every agent worktree has some; a commit you
// authored in the last RECENT_DAYS does.
test("Focused takes in a repo you just committed in, not unpushed work alone", async () => {
  sandbox = createGitSandbox();
  const unpublished = sandbox.makeRepo("old-unpublished");
  sandbox.commitEmptyAt(
    unpublished.path,
    "local work not on a remote",
    Math.floor(Date.parse("2000-01-01T00:00:00Z") / 1000)
  );
  const mine = sandbox.makeRepo("mine");
  // The app reads "you" from the repo's user.email; the sandbox commits
  // through GIT_AUTHOR_EMAIL, so name the same address here.
  sandbox.git(mine.path, "config", "user.email", "test@pwrgit.com");
  sandbox.commit(mine.path, "mine.txt", "yours, today");

  handle = await launchApp();
  const { window } = handle;
  await handle.setPickDirectory(sandbox.reposDir);
  await clickAddFolders(window);
  await lensChip(window, "All").click();
  // On screen, both repos' snapshots are probed; main's sweep of your commits
  // (WorktreeStateService.sweepAuthored, ~15s after launch) covers the rest.
  await expandRepoGroup(window, "old-unpublished");
  await expandRepoGroup(window, "mine");

  // Remove the selection and visit signals and remount the renderer. The
  // only Focus reason left is your own commit.
  await window.evaluate(() => {
    window.localStorage.clear();
    window.localStorage.setItem("pwrgit.lens", "Focused");
  });
  await window.reload();

  await expect(lensChip(window, "Focused")).toHaveAttribute(
    "aria-selected",
    "true",
    { timeout: 20_000 }
  );
  // Long enough for the launch sweep if the on-screen probe hadn't landed.
  await expect(window.locator(".repo-row__name")).toHaveText(["mine"], {
    timeout: 40_000
  });
  await expect(window.locator(".repo-row__focus-reason")).toHaveText("Yours");
});

test(
  "Focused elevates the current linked worktree and reveals the rest on demand",
  async () => {
    sandbox = createGitSandbox();
    sandbox.makeRepo("working-set", {
      worktrees: [
        "feature/one",
        "feature/two",
        "feature/three",
        "feature/four",
        "feature/five",
        "feature/six",
        "feature/seven"
      ]
    });

    handle = await launchApp();
    const { window } = handle;
    await handle.setPickDirectory(sandbox.reposDir);
    await clickAddFolders(window);
    await lensChip(window, "All").click();
    await expandRepoGroup(window, "working-set");
    await expandWorktrees(window, "working-set");
    await window.locator(".wt-row", { hasText: "feature/one" }).click();
    await collapseWorktrees(window, "working-set");

    await lensChip(window, "Focused").click();
    // State hydration is asynchronous, especially on Windows. Wait until the
    // five-row Working cap has partitioned the complete seven-worktree list
    // before asserting that a keyboard gesture itself leaves the order still.
    const more = window.getByRole("button", { name: /^More worktrees 2/ });
    await expect(more).toHaveAttribute("aria-expanded", "false");
    await expect(
      window.locator(".wt-subhead", { hasText: "Working" })
    ).toBeVisible();
    await expect(
      window.locator(".wt-section__elevated .wt-row", {
        hasText: "feature/one"
      })
    ).toBeVisible();
    const working = window.locator(".wt-section__elevated .wt-row", {
      hasText: "feature/one"
    });
    await expect(working).toHaveAttribute("draggable", "false");
    await expect(working.locator(".wt-row__handle svg")).toHaveCount(0);
    const workingOrder = await window
      .locator(".wt-section__elevated .wt-row__branch")
      .allTextContents();
    await working.focus();
    await window.keyboard.press(primaryShortcut("Shift", "ArrowDown"));
    expect(
      await window
        .locator(".wt-section__elevated .wt-row__branch")
        .allTextContents()
    ).toEqual(workingOrder);

    await expect(window.locator(".wt-section__body .wt-row")).toHaveCount(0);
    await more.click();
    await expect(more).toHaveAttribute("aria-expanded", "true");
    const moreRows = window.locator(".wt-section__body .wt-row");
    await expect(moreRows).toHaveCount(2);
    await expect(moreRows.first()).toHaveAttribute("draggable", "true");
    await expect(moreRows.first().locator(".wt-row__handle svg")).toHaveCount(1);
    const before = await moreRows.locator(".wt-row__branch").allTextContents();
    await moreRows.first().focus();
    await window.keyboard.press(primaryShortcut("Shift", "ArrowDown"));
    await expect
      .poll(() => moreRows.locator(".wt-row__branch").allTextContents())
      .toEqual([...before].reverse());
  }
);

test("an automatic widen does not retire the lens the user chose", async () => {
  sandbox = createGitSandbox();
  for (const name of ["alpha", "bravo"]) sandbox.makeRepo(name);

  handle = await launchApp();
  const { window } = handle;
  await handle.setPickDirectory(sandbox.reposDir);
  await clickAddFolders(window);
  await lensChip(window, "All").click();
  await expect(window.locator(".repo-row__name")).toHaveCount(2, {
    timeout: 20_000
  });
  await window
    .locator(".repo-row", { hasText: "alpha" })
    .locator(".pin")
    .click();
  await lensChip(window, "Pinned").click();

  // ⌘K into bravo, which Pinned excludes. The sidebar widens to Focused so the
  // selected row is visible — that part is deliberate and must still happen.
  await window.keyboard.press("Meta+f");
  await window.locator(".overlay-search input").fill("bravo");
  await expect(window.locator(".overlay-result").first()).toContainText("bravo");
  await window.keyboard.press("Enter");
  await expect(lensChip(window, "Focused")).toHaveAttribute(
    "aria-selected",
    "true",
    { timeout: 20_000 }
  );

  // But the widen was the app's decision, not the user's, so it must not have
  // overwritten the stored pick: a restart still opens on Pinned.
  await window.reload();
  await expect(lensChip(window, "Pinned")).toHaveAttribute(
    "aria-selected",
    "true",
    { timeout: 20_000 }
  );
});
