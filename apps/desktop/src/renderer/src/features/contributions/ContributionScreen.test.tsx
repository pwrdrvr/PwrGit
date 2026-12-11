// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ContributionLedger, ContributionRecord } from "@pwrgit/shared";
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
      (item) => item.textContent?.includes("Stop this pass")
    );
    expect(stop).toBeDefined();
    mocks.dispatchOrThrow.mockImplementationOnce(async () => null);
    await act(async () => stop!.click());
    expect(mocks.dispatchOrThrow).toHaveBeenCalledWith(
      "contribution:ledger-cancel",
      expect.objectContaining({ host: "github.com" })
    );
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
});
