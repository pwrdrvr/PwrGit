// @vitest-environment jsdom
import fc from "fast-check";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  ContributionCollectionStage,
  ContributionLedger,
  ContributionProgress,
  ContributionRecord
} from "@pwrgit/shared";
import { summarizeCollectionProgress } from "./contribution-view";
import { installObjectUrlLedger } from "../../test-support/object-urls";
import {
  contributionLedgerFixture,
  contributionFixtureNow
} from "./contribution-fixture";

const mocks = vi.hoisted(() => ({
  dispatchOrThrow: vi.fn(),
  dispatch: vi.fn()
}));
vi.mock("../../lib/pwrgit", () => mocks);

import { ContributionScreen } from "./ContributionScreen";

let container: HTMLDivElement;
let root: Root;
let fixture: ContributionLedger;
let syncResult: () => Promise<ContributionLedger | null>;
let progressResult: ContributionProgress | null;
let urls: ReturnType<typeof installObjectUrlLedger>;
const button = (text: string) =>
  [...document.querySelectorAll("button")].find(
    (node) =>
      node.getAttribute("aria-label") === text || node.textContent === text
  )!;
const click = (name: string) => act(async () => button(name).click());
const selectZone = (zone: string) =>
  act(async () => {
    const select = container.querySelector<HTMLSelectElement>(
      '[aria-label="Time zone"]'
    )!;
    select.value = zone;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
const total = () =>
  container.querySelector(".usage-overview__figure strong")?.textContent;
const average = () =>
  container.querySelectorAll(".usage-overview__stat strong")[1]?.textContent;
function escape() {
  return act(async () => {
    (document.activeElement ?? document.body).dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
        cancelable: true
      })
    );
  });
}
function blobText(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = reject;
    reader.readAsText(blob);
  });
}
const mount = async () => {
  await act(async () =>
    root.render(<ContributionScreen profileId="demo-profile" />)
  );
  await selectZone("America/New_York");
};

beforeEach(() => {
  vi.useFakeTimers({
    toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"]
  });
  vi.setSystemTime(new Date(contributionFixtureNow));
  fixture = contributionLedgerFixture();
  syncResult = async () => fixture;
  progressResult = null;
  mocks.dispatchOrThrow.mockReset().mockImplementation(async (name) => {
    if (name === "forge:hosts")
      return {
        hosts: [
          {
            kind: "github",
            host: "github.com",
            enabled: true,
            account: "demo-user"
          },
          { kind: "gitlab", host: "gitlab.com", enabled: true }
        ]
      };
    if (name === "contribution:ledger-hosts") return [];
    if (
      name === "contribution:ledger-find" ||
      name === "contribution:ledger-read"
    )
      return fixture;
    if (name === "contribution:ledger-verify")
      return { identity: fixture.identity, ledger: fixture };
    if (name === "contribution:ledger-sync") return syncResult();
    if (name === "contribution:ledger-progress") return progressResult;
    throw new Error(`Unexpected command ${name}`);
  });
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  urls = installObjectUrlLedger();
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  window.localStorage.clear();
  urls.restore();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("live Contributions window", () => {
  it("re-buckets the same ledger at Tokyo midnight without any IPC", async () => {
    await mount();
    expect(container.textContent).not.toContain("gitlab.com");
    expect(
      container.querySelector(".usage-overview__stat--today strong")
        ?.textContent
    ).toBe("5");
    await click("Today");
    expect(total()).toBe("5");
    expect(average()).toBe("4.7");
    mocks.dispatchOrThrow.mockClear();
    await selectZone("Asia/Tokyo");
    expect(total()).toBe("2");
    expect(container.querySelectorAll(".activity-feed li")).toHaveLength(2);
    await selectZone("America/New_York");
    expect(total()).toBe("5");
    expect(mocks.dispatchOrThrow).not.toHaveBeenCalled();
  });

  it("counts later-arriving merges without freezing Today or changing the complete-days average", async () => {
    await mount();
    await click("Today");
    const oldAverage = average();
    const first = fixture.records.at(-1)!;
    const next: ContributionRecord = {
      ...first,
      id: "LATER_MERGE",
      number: 991,
      mergedAt: "2026-10-11T16:01:00Z"
    };
    await act(async () => vi.advanceTimersByTimeAsync(2 * 60_000));
    fixture = {
      ...fixture,
      records: [...fixture.records, next],
      syncedThrough: "2026-10-11T16:02:00Z"
    };
    await click("Refresh");
    expect(total()).toBe("6");
    expect(average()).toBe(oldAverage);
    expect(container.textContent).toContain("#991");
  });

  it("keeps each breakdown row's Avg / day on complete days, so today's merges never move it", async () => {
    await mount();
    const rows = () =>
      [...container.querySelectorAll(".activity-breakdown tbody tr")].map(
        (row) => {
          const cells = row.querySelectorAll("td");
          return {
            name: row.querySelector("th")!.textContent,
            prs: Number(cells[1]!.textContent!.replace(/,/g, "")),
            avg: cells[2]!.textContent
          };
        }
      );
    const before = rows();
    // Oracle: the rows partition the complete-day merges, so their averages
    // add up to the stats strip's Avg / day.
    const sum = before.reduce((total, row) => total + Number(row.avg), 0);
    expect(sum).toBeCloseTo(Number(average()), 1);
    const first = fixture.records.at(-1)!;
    await act(async () => vi.advanceTimersByTimeAsync(2 * 60_000));
    fixture = {
      ...fixture,
      records: [
        ...fixture.records,
        { ...first, id: "TODAY_EXTRA", number: 992, mergedAt: "2026-10-11T16:01:00Z" }
      ],
      syncedThrough: "2026-10-11T16:02:00Z"
    };
    await click("Refresh");
    const byName = (list: ReturnType<typeof rows>) =>
      Object.fromEntries(list.map((row) => [row.name, row]));
    const was = byName(before);
    const now = byName(rows());
    expect(Object.keys(now).sort()).toEqual(Object.keys(was).sort());
    expect(
      Object.values(now).filter((row) => row.prs !== was[row.name!]!.prs)
    ).toHaveLength(1);
    for (const row of Object.values(now))
      expect(row.avg).toBe(was[row.name!]!.avg);
  });

  it("keeps stale saved history visible, then restarts sync after the quota reset", async () => {
    fixture = {
      ...contributionLedgerFixture("rate-limited"),
      retryAt: "2026-10-11T16:00:30Z"
    };
    await mount();
    expect(total()).toBe("145");
    expect(container.textContent).toContain("Saved 11:52 AM");
    expect(button("Refresh").getAttribute("aria-disabled")).toBe("true");
    await click("Refresh");
    expect(
      mocks.dispatchOrThrow.mock.calls.filter(
        ([name]) => name === "contribution:ledger-sync"
      )
    ).toHaveLength(0);
    fixture = contributionLedgerFixture();
    await act(async () => vi.advanceTimersByTimeAsync(31_000));
    expect(mocks.dispatchOrThrow).toHaveBeenCalledWith(
      "contribution:ledger-sync",
      expect.objectContaining({ mode: "automatic" })
    );
  });

  it("opens with a local ledger and never fetches older history until Backfill is confirmed", async () => {
    await mount();
    mocks.dispatchOrThrow.mockClear();
    await click("1 year");
    expect(container.textContent).toContain("183 collected days");
    expect(container.textContent).toContain("Saved history is incomplete");
    expect(mocks.dispatchOrThrow).not.toHaveBeenCalled();
    await click("Backfill");
    expect(container.querySelector('[role="dialog"]')?.textContent).toContain(
      "Backfill this range?"
    );
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>(
          '[role="dialog"] .activity-control--primary'
        )!
        .click()
    );
    expect(mocks.dispatchOrThrow).toHaveBeenCalledWith(
      "contribution:ledger-sync",
      expect.objectContaining({
        mode: "backfill",
        requested: {
          start: "2025-10-11T04:00:00.000Z",
          end: "2026-10-11T04:00:00.000Z"
        }
      })
    );
  });

  it("runs a Backfill asked for during a running pass once that pass ends, and can stop a pass", async () => {
    await mount();
    let finish!: (ledger: ContributionLedger) => void;
    syncResult = () => new Promise((resolve) => (finish = resolve));
    await click("Refresh");
    const syncs = () =>
      mocks.dispatchOrThrow.mock.calls.filter(
        ([name]) => name === "contribution:ledger-sync"
      );
    const before = syncs().length;
    await click("1 year");
    await click("Backfill");
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>(
          '[role="dialog"] .activity-control--primary'
        )!
        .click()
    );
    // Queued behind the running pass, not dropped and not run concurrently.
    expect(syncs()).toHaveLength(before);
    syncResult = async () => fixture;
    await act(async () => finish(fixture));
    expect(syncs()).toHaveLength(before + 1);
    expect(syncs().at(-1)![1]).toMatchObject({ mode: "backfill" });

    syncResult = () => new Promise(() => {});
    await click("Refresh");
    await click("Refresh options");
    const stop = [...document.querySelectorAll<HTMLElement>("[role=menuitem]")].find(
      (item) => item.textContent?.startsWith("Stop")
    );
    expect(stop).toBeDefined();
    mocks.dispatchOrThrow.mockImplementationOnce(async () => null);
    await act(async () => stop!.click());
    expect(mocks.dispatchOrThrow).toHaveBeenCalledWith(
      "contribution:ledger-cancel",
      expect.objectContaining({ host: "github.com" })
    );
  });

  // The timer is the oracle: the stamp may promise updates only if it syncs.
  it.each([
    ["nothing", [], true],
    ["Stop", ["stop"], false],
    ["Clear", ["clear"], false],
    ["Stop, then Refresh", ["stop", "refresh"], true]
  ] as const)("says whether the page updates itself after %s", async (_name, steps, updates) => {
    const base = mocks.dispatchOrThrow.getMockImplementation()!;
    let finish = (_: ContributionLedger | null) => {};
    mocks.dispatchOrThrow.mockImplementation(async (name, ...rest) => {
      if (name === "contribution:ledger-cancel") return finish(null);
      if (name === "contribution:ledger-clear") return null;
      return base(name, ...rest);
    });
    await mount();
    for (const step of steps) {
      if (step === "clear") {
        await click("Clear saved data…");
        await click("Clear saved data");
        continue;
      }
      if (step === "stop") syncResult = () => new Promise((resolve) => (finish = resolve));
      await click("Refresh");
      if (step === "stop") {
        await click("Refresh options");
        const stop = [...document.querySelectorAll<HTMLElement>("[role=menuitem]")].find((item) =>
          item.textContent?.startsWith("Stop")
        )!;
        await act(async () => stop.click());
        syncResult = async () => fixture;
      }
    }
    const stamp = container.querySelector(".activity-stamp small")!.textContent;
    mocks.dispatchOrThrow.mockClear();
    await act(async () => vi.advanceTimersByTimeAsync(300_000));
    const synced = mocks.dispatchOrThrow.mock.calls.some(
      ([name]) => name === "contribution:ledger-sync"
    );
    expect(synced).toBe(updates);
    expect(stamp).toBe(updates ? "Updates while open" : "Updates paused");
  });

  it("keeps saved activity visible when a running pass is stopped and sync resolves to null", async () => {
    await mount();
    const beforeTotal = total();
    expect(Number(beforeTotal)).toBeGreaterThan(0);
    let resolveSync!: (value: ContributionLedger | null) => void;
    syncResult = () => new Promise((resolve) => (resolveSync = resolve));
    await click("Refresh");
    await act(async () => resolveSync(null));
    expect(total()).toBe(beforeTotal);
  });

  it("does not resurrect a cleared ledger when an aborted sync resolves to null during clear", async () => {
    await mount();
    expect(Number(total())).toBeGreaterThan(0);
    let resolveSync!: (value: ContributionLedger | null) => void;
    let resolveClear!: () => void;
    let resolveRead: ((value: ContributionLedger | null) => void) | undefined;
    syncResult = () => new Promise((resolve) => (resolveSync = resolve));
    const originalImpl = mocks.dispatchOrThrow.getMockImplementation()!;
    mocks.dispatchOrThrow.mockImplementation(async (name, payload) => {
      if (name === "contribution:ledger-clear")
        return new Promise<null>((resolve) => {
          resolveClear = () => resolve(null);
        });
      if (name === "contribution:ledger-read")
        return new Promise<ContributionLedger | null>((resolve) => {
          resolveRead = resolve;
        });
      return originalImpl(name, payload);
    });
    // Open Clear confirmation dialog, then a periodic auto-sync starts before Confirm.
    await act(async () => {
      container.querySelector<HTMLElement>(".activity-about summary")!.click();
    });
    await click("Clear saved data…");
    await act(async () => vi.advanceTimersByTimeAsync(300_000));
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[role="dialog"] .activity-control--primary'
        )!
        .click();
    });
    // Sync aborts and resolves to null before clear finishes, then clear finishes.
    await act(async () => resolveSync(null));
    await act(async () => resolveClear());
    // Even if a stale ledger-read resolves after clear, the UI must stay cleared.
    if (resolveRead) await act(async () => resolveRead!(fixture));
    expect(total()).toBe("0");
  });

  // Typing a date passes through an empty or impossible one.
  it("keeps the last valid range on screen while a date is being typed", async () => {
    await mount();
    await click("Custom");
    const before = total();
    const from = container.querySelector<HTMLInputElement>('input[type="date"]')!;
    const type = (value: string) =>
      act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(from, value);
        from.dispatchEvent(new Event("input", { bubbles: true }));
      });
    const valid = from.value;
    for (const value of ["", "2031-01-01", "1990-01-01"]) {
      await type(value);
      expect(container.querySelector(".activity-controls__custom [role=alert]")).not.toBeNull();
      expect(total()).toBe(before);
      expect(container.querySelector("#contributions-breakdown")).not.toBeNull();
    }
    await type(valid);
    expect(container.querySelector(".activity-controls__custom [role=alert]")).toBeNull();
    expect(total()).toBe(before);
  });

  it("cycles a namespace from include to exclude to neutral without changing saved data", async () => {
    await mount();
    const first = container.querySelector<HTMLButtonElement>(
      ".usage-overview__org"
    )!;
    const baseline = Number(total());
    const count = Number(first.querySelector("b")!.textContent);
    await act(async () => first.click());
    expect(Number(total())).toBe(count);
    expect(first.dataset["filter"]).toBe("include");
    await act(async () => first.click());
    expect(Number(total())).toBe(baseline - count);
    await act(async () => first.click());
    expect(Number(total())).toBe(baseline);
  });

  it("shows SSO detail and exports the current view without bypassing image masking", async () => {
    fixture = contributionLedgerFixture("partial");
    await mount();
    await click("Partial coverage");
    expect(document.body.textContent).toContain(
      "demo-security, demo-enterprise"
    );
    await escape();
    await click("Share");
    await click("Export CSV");
    expect([...urls.minted.values()][0]?.type).toBe("text/csv");
    await click("Share");
    await click("Export JSON");
    expect([...urls.minted.values()].map((blob) => blob.type)).toEqual([
      "text/csv",
      "application/json"
    ]);
    await click("Share");
    const [csv, json] = [...urls.minted.values()];
    const report = JSON.parse(await blobText(json!));
    expect(report.total).toBe(Number(total()));
    expect(report.records).toHaveLength(Number(total()));
    expect(await blobText(csv!)).toContain('"America/New_York","merged","partial"');
    await click("Share image…");
    const image = container.querySelector('[role="dialog"] img')!;
    const preview = decodeURIComponent(
      image.getAttribute("src")!.split(",")[1]!
    );
    expect(preview).not.toContain("demo-org0");
    expect(preview).toContain("Org A");
    await escape();
    expect(container.querySelector('[role="dialog"]')).toBeNull();
    await escape();
    expect(
      container.querySelector('main[aria-label="Contributions"]')
    ).not.toBeNull();
  });

  it("shows the line-count pass that follows a quick Refresh, then clears it", async () => {
    await mount();
    let resolveSync!: (value: ContributionLedger | null) => void;
    syncResult = () => new Promise((resolve) => (resolveSync = resolve));
    const stamp = () => container.querySelector(".activity-stamp small")?.textContent;
    const banner = () => container.querySelector(".activity-banner--collecting");
    const bar = () =>
      container.querySelector<HTMLProgressElement>(".activity-banner--collecting progress");
    await click("Refresh");
    progressResult = { stage: "lines", completed: 1_200, total: 6_500 };
    await act(async () => vi.advanceTimersByTimeAsync(1_000));
    expect(stamp()).toBe("1,200 of 6,500 line counts");
    expect(banner()?.textContent).toContain("Adding line counts (1,200 of 6,500)");
    expect(bar()?.value).toBe(1_200);
    expect(bar()?.max).toBe(6_500);
    progressResult = { stage: "commits", completed: 3, total: 9 };
    await act(async () => vi.advanceTimersByTimeAsync(1_000));
    expect(stamp()).toBe("Direct commits · 3 of 9 repos");
    expect(banner()?.textContent).toContain("(3 of 9 repositories)");
    progressResult = null;
    await act(async () => resolveSync(fixture));
    expect(banner()).toBeNull();
  });

  it("never draws an owner with no line counts as +0 −0 in the Lines unit", async () => {
    const base = contributionLedgerFixture();
    const owners = new Map(base.records.map((r) => [r.repo.ownerId, r.repo.owner]));
    await fc.assert(
      fc.asyncProperty(fc.subarray([...owners.keys()]), async (countedOwners) => {
        const counted = new Set(countedOwners);
        fixture = {
          ...base,
          records: base.records.map((record, index) =>
            counted.has(record.repo.ownerId)
              ? { ...record, additions: 10 + (index % 7), deletions: index % 3, changedFiles: 1 }
              : record
          )
        };
        await act(async () => root.unmount());
        root = createRoot(container);
        await mount();
        await click("Lines");
        const figure = container.querySelector(".usage-overview__figure strong")!.textContent!;
        const anyShown = [...container.querySelectorAll<HTMLElement>(".usage-overview__org")].length > 0;
        expect(anyShown).toBe(true);
        if (!counted.size) {
          expect(figure).not.toMatch(/\+0/);
          expect(figure).toContain("—");
        }
        for (const row of container.querySelectorAll<HTMLElement>(".usage-overview__org")) {
          const label = row.getAttribute("aria-label")!;
          const id = [...owners].find(([, login]) => label.startsWith(`${login},`))?.[0];
          if (!id) continue;
          const cell = row.querySelector(".lines-counts")!.textContent!;
          if (counted.has(id)) expect(cell).toMatch(/^\+\d/);
          else expect(cell).toBe("—");
        }
        // A bar whose landings are all uncounted says so, in its label and
        // its tooltip, instead of +0 −0.
        if (!counted.size) {
          const bars = [
            ...container.querySelectorAll<HTMLElement>(".usage-overview__bar")
          ].filter((bar) => /without line counts/.test(bar.getAttribute("aria-label")!));
          expect(bars.length).toBeGreaterThan(0);
          for (const bar of bars) {
            expect(bar.getAttribute("aria-label")).not.toMatch(/\b0 lines added/);
            await act(async () => {
              bar.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
            });
            const heading = document.querySelector(".contributions-chart-tip strong")!;
            expect(heading.textContent).not.toMatch(/\+0/);
            for (const row of document.querySelectorAll(".contributions-chart-tip > span"))
              expect(row.textContent).not.toMatch(/\+0/);
            await act(async () => {
              bar.dispatchEvent(new MouseEvent("mouseout", { bubbles: true }));
            });
          }
        }
        await click("PRs");
        // The PR unit's readout of the same PRs' lines.
        const readout = container.querySelector(".lines-readout")?.textContent ?? "";
        if (!counted.size) expect(readout).not.toMatch(/\+0/);
        else if (readout) expect(readout).toMatch(/\+\d/);
      }),
      { numRuns: 8 }
    );
  });

  it("exports a Lines series with activity but no counts as an empty cell, never 0", async () => {
    const base = contributionLedgerFixture();
    const owners = [...new Set(base.records.map((r) => r.repo.ownerId))];
    const counted = owners[0]!;
    fixture = {
      ...base,
      records: base.records.map((record, index) =>
        record.repo.ownerId === counted
          ? { ...record, additions: 10 + (index % 7), deletions: index % 3, changedFiles: 1 }
          : record
      )
    };
    await mount();
    await click("Lines");
    await click("Share");
    await click("Export CSV");
    await click("Share");
    const text = await blobText([...urls.minted.values()][0]!);
    const rows = text
      .trim()
      .split("\n")
      .map((line) => line.slice(1, -1).split('","'));
    const header = rows[0]!;
    expect(header.slice(5, 7)).toEqual(["Landed", "Counted"]);
    const uncountedLogin = base.records.find((r) => r.repo.ownerId !== counted)!.repo.owner;
    const column = header.findIndex((cell) => cell === `${uncountedLogin} +`);
    expect(column).toBeGreaterThan(0);
    const cells = rows.slice(1).map((row) => row[column]);
    // Nothing of this owner's was counted: a cell is empty where it landed
    // work, and 0 only where it landed none, even in a period where another
    // owner's lines were counted.
    expect(cells.every((cell) => cell === "" || cell === "0")).toBe(true);
    const mixed = rows.slice(1).filter((row) => Number(row[6]) > 0 && Number(row[6]) < Number(row[5]));
    expect(mixed.map((row) => row[column])).toContain("");
  });

  it("renders live multi-stage progress and a determinate progress bar during initial collection", async () => {
    fixture = {
      ...contributionLedgerFixture("collecting"),
      repoIndex: 0,
      repoCount: 623,
      progress: { stage: "authored", completed: 420, total: 650 }
    };
    let resolveSync!: (value: ContributionLedger | null) => void;
    syncResult = () => new Promise((resolve) => (resolveSync = resolve));
    await mount();

    const stamp = () => container.querySelector(".activity-stamp small")?.textContent;
    const banner = () => container.querySelector(".activity-banner--collecting");
    const bar = () =>
      container.querySelector<HTMLProgressElement>(
        ".activity-banner--collecting progress"
      );

    expect(stamp()).toBe("420 of 650 PRs");
    expect(stamp()).not.toContain("0 of 623 repos");
    expect(banner()?.textContent).toContain("Reading authored PRs (420 of 650)…");
    expect(bar()?.value).toBe(420);
    expect(bar()?.max).toBe(650);

    // Advance to repository scanning via the 1s progress poll.
    fixture = {
      ...fixture,
      repoIndex: 240,
      progress: { stage: "repositories", completed: 240, total: 623 }
    };
    await act(async () => vi.advanceTimersByTimeAsync(1_000));
    expect(stamp()).toBe("240 of 623 repos");
    expect(banner()?.textContent).toContain("Scanning repositories (240 of 623)…");
    expect(bar()?.value).toBe(240);
    expect(bar()?.max).toBe(623);

    // Advance to PR timelines stage.
    fixture = {
      ...fixture,
      repoIndex: 623,
      progress: { stage: "timelines", completed: 12, total: 20 }
    };
    await act(async () => vi.advanceTimersByTimeAsync(1_000));
    expect(stamp()).toBe("12 of 20 histories");
    expect(banner()?.textContent).toContain("Reading PR histories (12 of 20)…");
    expect(bar()?.value).toBe(12);
    expect(bar()?.max).toBe(20);

    // Indeterminate stage renders native indeterminate progress (no value attr).
    fixture = {
      ...fixture,
      progress: { stage: "discovering", completed: 0, total: null }
    };
    await act(async () => vi.advanceTimersByTimeAsync(1_000));
    expect(stamp()).toBe("Finding repos…");
    expect(bar()?.hasAttribute("value")).toBe(false);

    fixture = contributionLedgerFixture();
    await act(async () => resolveSync(fixture));
    expect(banner()).toBeNull();
  });

  it("summarizeCollectionProgress ignores completed accounts and clamps totals across multi-account states", () => {
    const stageArb = fc.constantFrom<ContributionCollectionStage>(
      "discovering",
      "authored",
      "repositories",
      "timelines"
    );
    let nextId = 0;
    const ledgerArb = fc
      .record({
        complete: fc.boolean(),
        stage: stageArb,
        total: fc.option(fc.integer({ min: 1, max: 1000 }), { nil: null }),
        completed: fc.integer({ min: 0, max: 1200 }),
        legacy: fc.boolean()
      })
      .map((item): ContributionLedger => {
        const idx = nextId++;
        const base = contributionLedgerFixture("collecting");
        const identity = {
          id: `U${idx}`,
          login: `user${idx}`,
          host: `host${idx}.test`
        };
        if (item.complete) {
          return {
            ...base,
            identity,
            status: "complete",
            accessibleComplete: true,
            repoIndex: 50,
            repoCount: 50,
            progress: null
          };
        }
        if (item.legacy) {
          const { progress: _omit, ...withoutProgress } = base;
          return {
            ...withoutProgress,
            identity,
            status: "collecting",
            accessibleComplete: false,
            repoIndex: item.completed,
            repoCount: item.total ?? 100
          };
        }
        return {
          ...base,
          identity,
          status: "collecting",
          accessibleComplete: false,
          progress: {
            stage: item.stage,
            completed: item.completed,
            total: item.total
          }
        };
      });

    fc.assert(
      fc.property(fc.array(ledgerArb, { minLength: 0, maxLength: 5 }), (ledgers) => {
        const summary = summarizeCollectionProgress(ledgers);
        const activeLedgers = ledgers.filter((ledger) => !ledger.accessibleComplete);
        if (!activeLedgers.length) {
          expect(summary).toBeNull();
          return;
        }
        expect(summary).not.toBeNull();
        expect(summary!.completed).toBeGreaterThanOrEqual(0);
        if (summary!.total !== null) {
          expect(summary!.completed).toBeLessThanOrEqual(summary!.total);
        }
        const withExtraComplete = [
          ...ledgers,
          {
            ...contributionLedgerFixture("complete"),
            repoIndex: 999,
            repoCount: 999,
            progress: null
          }
        ];
        expect(summarizeCollectionProgress(withExtraComplete)).toEqual(summary);
      }),
      { numRuns: 100 }
    );
  });

  it("keeps the chart tooltip mounted when moving between sibling bars and hides on chart exit", async () => {
    await mount();
    const barsGroup = container.querySelector<HTMLElement>(".usage-overview__bars")!;
    const bars = [
      ...barsGroup.querySelectorAll<HTMLElement>(".usage-overview__bar")
    ];
    expect(bars.length).toBeGreaterThan(2);
    const first = bars[0]!;
    const second = bars[1]!;

    await act(async () => {
      first.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
    });
    const tooltipEl = document.querySelector("[data-viewport-tooltip]");
    expect(tooltipEl).not.toBeNull();
    const firstHeading = document.querySelector(
      ".contributions-chart-tip strong"
    )?.textContent;
    expect(firstHeading).toBeTruthy();

    // Leaving bar 0 while staying inside the chart group must not unmount the
    // tooltip before the next sibling bar enters.
    await act(async () => {
      first.dispatchEvent(
        new MouseEvent("mouseout", { bubbles: true, relatedTarget: barsGroup })
      );
    });
    expect(document.querySelector("[data-viewport-tooltip]")).toBe(tooltipEl);

    await act(async () => {
      barsGroup.dispatchEvent(
        new MouseEvent("mouseout", { bubbles: true, relatedTarget: second })
      );
    });
    expect(document.querySelector("[data-viewport-tooltip]")).toBe(tooltipEl);
    const secondHeading = document.querySelector(
      ".contributions-chart-tip strong"
    )?.textContent;
    expect(secondHeading).toBeTruthy();
    expect(secondHeading).not.toBe(firstHeading);

    // Leaving the chart altogether dismisses the tooltip.
    await act(async () => {
      second.dispatchEvent(
        new MouseEvent("mouseout", { bubbles: true, relatedTarget: document.body })
      );
    });
    expect(document.querySelector(".contributions-chart-tip")).toBeNull();

    // Keyboard focus transfer between sibling bars also keeps the tooltip mounted
    // across the blur → focus boundary, and hides when focus leaves the chart.
    await act(async () => {
      first.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    });
    const focusTooltipEl = document.querySelector("[data-viewport-tooltip]");
    expect(focusTooltipEl).not.toBeNull();
    await act(async () => {
      first.dispatchEvent(
        new FocusEvent("focusout", { bubbles: true, relatedTarget: second })
      );
    });
    expect(document.querySelector("[data-viewport-tooltip]")).toBe(focusTooltipEl);
    await act(async () => {
      second.dispatchEvent(
        new FocusEvent("focusin", { bubbles: true, relatedTarget: first })
      );
    });
    expect(document.querySelector("[data-viewport-tooltip]")).toBe(focusTooltipEl);
    await act(async () => {
      second.dispatchEvent(
        new FocusEvent("focusout", { bubbles: true, relatedTarget: document.body })
      );
    });
    expect(document.querySelector(".contributions-chart-tip")).toBeNull();
  });
});
