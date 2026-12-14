// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import fc from "fast-check";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ok, type CloneRepository, type ForgeOwner, type ForkPreflight } from "@pwrgit/shared";

const dispatchMock = vi.hoisted(() => vi.fn());
const subscribeMock = vi.hoisted(() => vi.fn());
vi.mock("../../lib/pwrgit", () => ({
  dispatch: dispatchMock,
  subscribe: subscribeMock
}));
import { CloneRepoDialog } from "./CloneRepoDialog";
import { cloneFromDefault, forkCardState } from "./clone-from";

/*
 * Model: CloneRepoDialog's "Clone from" default under arbitrary async answer
 * orderings and pick timings.
 *
 * Promise: when a forge repository is selected (automatically after debounce
 * or explicitly clicked before, during, or after the 300ms follow-up debounce),
 * and the forge's exact-check, search, forkTargets, and forkPreflight replies
 * arrive in any order, once pending timers and replies settle the "Clone from"
 * pair, submit button, and clone URL match `cloneFromDefault(viewerCanPush,
 * forkCardState(...))` — unless the user explicitly clicked a card.
 *
 * Also pins the v0.77.1 macOS CI flake mechanism: after an automatic pick at
 * 300ms, clicking the row cancels the 300ms auto-pick preflight timer and
 * schedules a 0ms user-pick timer. Returning from `act()` without advancing
 * that 0ms timer leaves `forkPreflight` undispatched and "Your fork" at
 * `aria-pressed="false"`, whereas advancing the 0ms timer settles it to
 * `aria-pressed="true"`.
 */

const OWNERS: ForgeOwner[] = [
  { login: "riverbend", kind: "user", host: "github" },
  { login: "lumen-co", kind: "organization", host: "github" }
];

function makeSource(viewerCanPush: boolean): CloneRepository {
  return {
    name: "sparkline",
    owner: "octo-labs",
    nameWithOwner: "octo-labs/sparkline",
    visibility: "public",
    host: "github",
    hostname: "github.com",
    viewerCanPush,
    sshUrl: "git@github.com:octo-labs/sparkline.git",
    httpsUrl: "https://github.com/octo-labs/sparkline.git",
    localPaths: []
  };
}

function makeFork(source: CloneRepository, localPaths: string[] = []): CloneRepository {
  return {
    ...source,
    owner: "riverbend",
    nameWithOwner: "riverbend/sparkline",
    viewerCanPush: true,
    sshUrl: "git@github.com:riverbend/sparkline.git",
    httpsUrl: "https://github.com/riverbend/sparkline.git",
    localPaths
  };
}

type ForkOutcome = "none" | "exists" | "checked_out" | "blocked";

function makePreflight(source: CloneRepository, outcome: ForkOutcome): ForkPreflight {
  const base: ForkPreflight = {
    source,
    target: { owner: "riverbend", name: "sparkline", nameWithOwner: "riverbend/sparkline" },
    upstreamChoices: [
      { nameWithOwner: "octo-labs/sparkline", url: "https://github.com/octo-labs/sparkline" }
    ]
  };
  if (outcome === "exists") return { ...base, existing: makeFork(source) };
  if (outcome === "checked_out") return { ...base, existing: makeFork(source, ["/src/github/sparkline"]) };
  if (outcome === "blocked") {
    return {
      ...base,
      blocked: {
        code: "forking_disabled",
        message: "riverbend/sparkline already exists and is not a fork of octo-labs/sparkline."
      }
    };
  }
  return base;
}

type PendingCall = {
  channel: string;
  resolve: () => void;
};

type ClickTiming =
  | "none"
  | "before_preflight_debounce"
  | "during_preflight_inflight"
  | "after_preflight_settled";

type Scenario = {
  viewerCanPush: boolean;
  outcome: ForkOutcome;
  clickTiming: ClickTiming;
  clickDelayMs: number;
  forkTargetsLate: boolean;
  resolveSeed: number[];
  explicitOverride: "none" | "original" | "fork";
};

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.useFakeTimers();
  subscribeMock.mockImplementation(() => () => undefined);
  (window as unknown as { pwrgit: { platform: string } }).pwrgit = { platform: "darwin" };
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.resetAllMocks();
});

async function advance(ms: number): Promise<void> {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
}

const card = (title: string): HTMLButtonElement | undefined =>
  [...container.querySelectorAll<HTMLButtonElement>(".clone-from__card")].find(
    (b) => b.querySelector("strong")?.textContent === title
  );

const submit = (): HTMLButtonElement =>
  container.querySelector<HTMLButtonElement>(".clone-dialog__submit")!;

async function replayScenario(scenario: Scenario): Promise<void> {
  await act(async () => root.unmount());
  vi.clearAllTimers();
  root = createRoot(container);
  vi.resetAllMocks();
  subscribeMock.mockImplementation(() => () => undefined);

  const source = makeSource(scenario.viewerCanPush);
  const preflight = makePreflight(source, scenario.outcome);
  const pending: PendingCall[] = [];
  let cursor = 0;

  const hold = <T,>(channel: string, value: T): Promise<T> =>
    new Promise<T>((resolve) => {
      pending.push({ channel, resolve: () => resolve(value) });
    });

  dispatchMock.mockImplementation((channel: string) => {
    if (channel === "repo:cloneCatalog") {
      return Promise.resolve(ok({
        owners: [],
        forges: [{
          kind: "github", cli: "gh", installed: true, loggedIn: true,
          capabilities: {
            batchedBranchLookup: true, batchedCommitAssociation: true,
            changeSizeAndTimeline: true, commitAuthorIdentity: true,
            commitSignatures: true, forkDefaultBranchOnly: true, addToMergeQueue: false
          },
          hosts: [{ host: "github.com", enabled: true, loggedIn: true }]
        }]
      }));
    }
    if (channel === "forge:hosts") return Promise.resolve(ok({ overrides: {} }));
    if (channel === "repo:cloneDestinations") {
      return Promise.resolve(ok([
        { path: "/src/github", root: "/src", relativePath: "github", repoCount: 3 }
      ]));
    }
    if (channel === "repo:checkCloneSource") return hold(channel, ok(source));
    if (channel === "repo:searchCloneSources") return hold(channel, ok({ repositories: [], skipped: [] }));
    if (channel === "repo:forkTargets") return hold(channel, ok(OWNERS));
    if (channel === "repo:forkPreflight") return hold(channel, ok(preflight));
    return Promise.resolve(ok([]));
  });

  const drainPending = async (filter?: (call: PendingCall) => boolean): Promise<void> => {
    while (true) {
      const candidates = filter === undefined ? pending : pending.filter(filter);
      if (candidates.length === 0) break;
      const pickIndex = (scenario.resolveSeed[cursor++ % scenario.resolveSeed.length] ?? 0) % candidates.length;
      const chosen = candidates[pickIndex]!;
      pending.splice(pending.indexOf(chosen), 1);
      await act(async () => { chosen.resolve(); });
    }
  };

  await act(async () => root.render(
    <CloneRepoDialog
      profile={{
        id: "p", name: "Test", email: "test@example.com", mono: "T",
        roots: ["/src"], onboardingCompleted: true, showInMenu: true
      }}
      onCloned={() => undefined}
      onReveal={() => undefined}
      onClose={() => undefined}
    />
  ));

  const input = container.querySelector<HTMLInputElement>("#clone-source")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!
      .set!.call(input, "octo-labs/sparkline");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });

  // Trigger the 300ms exact-slug, search, and forkTargets debounces.
  await advance(300);
  await drainPending((call) =>
    call.channel !== "repo:forkPreflight" &&
    (!scenario.forkTargetsLate || call.channel !== "repo:forkTargets")
  );

  const clickRow = async (): Promise<void> => {
    const row = container.querySelector<HTMLButtonElement>(".clone-source-row");
    expect(row).not.toBeNull();
    await act(async () => { row!.click(); });
  };

  if (scenario.clickTiming === "before_preflight_debounce") {
    // Click strictly before the 300ms automatic-pick preflight timer fires.
    await advance(scenario.clickDelayMs);
    await clickRow();
    // Flush any 0ms user-pick timers, including forkTargets -> forkPreflight chaining.
    await advance(0);
    await drainPending((call) => call.channel !== "repo:forkPreflight");
    await advance(0);
    await drainPending();
  } else if (scenario.clickTiming === "during_preflight_inflight") {
    // Resolve late forkTargets so the 300ms automatic-pick timer can arm and fire.
    await drainPending((call) => call.channel !== "repo:forkPreflight");
    await advance(300);
    await clickRow();
    await advance(0);
    await drainPending();
  } else if (scenario.clickTiming === "after_preflight_settled") {
    await drainPending((call) => call.channel !== "repo:forkPreflight");
    await advance(300);
    await drainPending();
    await clickRow();
    await advance(0);
    await drainPending();
  } else {
    // Pure automatic pick — never click the row.
    await drainPending((call) => call.channel !== "repo:forkPreflight");
    await advance(300);
    await drainPending();
  }

  if (scenario.explicitOverride === "original") {
    await act(async () => { card("The original")!.click(); });
  } else if (scenario.explicitOverride === "fork" && scenario.outcome !== "blocked") {
    await act(async () => { card("Your fork")!.click(); });
  }

  // Oracle: compare settled UI against `cloneFromDefault` + `forkCardState`.
  const expectedCard = forkCardState({
    preflight,
    checkError: null,
    targets: OWNERS,
    cliLabel: "GitHub CLI"
  });
  const defaultChoice =
    expectedCard.kind === "unavailable"
      ? "original"
      : cloneFromDefault(scenario.viewerCanPush, expectedCard);
  const expectedChoice =
    scenario.explicitOverride === "none"
      ? defaultChoice
      : scenario.explicitOverride === "fork" && scenario.outcome === "blocked"
        ? defaultChoice
        : scenario.explicitOverride;
  const expectFork = expectedChoice === "fork";

  expect(card("Your fork")?.getAttribute("aria-pressed")).toBe(String(expectFork));
  expect(card("The original")?.getAttribute("aria-pressed")).toBe(String(!expectFork));

  const expectedSubmit = !expectFork
    ? "Clone repository"
    : scenario.outcome === "checked_out"
      ? "Reveal checkout"
      : scenario.outcome === "exists"
        ? "Clone your fork"
        : "Fork & clone";
  expect(submit().textContent).toBe(expectedSubmit);

  if (scenario.outcome !== "checked_out" || !expectFork) {
    const expectedUrl = expectFork
      ? "git@github.com:riverbend/sparkline.git"
      : "git@github.com:octo-labs/sparkline.git";
    expect(container.querySelector(".clone-protocol small")?.textContent).toBe(expectedUrl);
  }
}

it("settles Clone from default to match the oracle across async delivery orders and pick timings", async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.record<Scenario>({
        viewerCanPush: fc.boolean(),
        outcome: fc.constantFrom<ForkOutcome>("none", "exists", "checked_out", "blocked"),
        clickTiming: fc.constantFrom<ClickTiming>(
          "none",
          "before_preflight_debounce",
          "during_preflight_inflight",
          "after_preflight_settled"
        ),
        clickDelayMs: fc.integer({ min: 0, max: 250 }),
        forkTargetsLate: fc.boolean(),
        resolveSeed: fc.array(fc.nat(10), { minLength: 4, maxLength: 8 }),
        explicitOverride: fc.constantFrom("none" as const, "original" as const, "fork" as const)
      }),
      replayScenario
    ),
    { numRuns: Number(process.env["MBT_RUNS"] ?? 60) }
  );
});

it("pins v0.77.1 flake: clicking before auto-pick preflight fires schedules a 0ms timer that act() alone does not flush", async () => {
  const source = makeSource(false);
  const preflight = makePreflight(source, "exists");
  dispatchMock.mockImplementation((channel: string) => {
    if (channel === "repo:cloneCatalog") {
      return Promise.resolve(ok({
        owners: [],
        forges: [{
          kind: "github", cli: "gh", installed: true, loggedIn: true,
          capabilities: {
            batchedBranchLookup: true, batchedCommitAssociation: true,
            changeSizeAndTimeline: true, commitAuthorIdentity: true,
            commitSignatures: true, forkDefaultBranchOnly: true, addToMergeQueue: false
          },
          hosts: [{ host: "github.com", enabled: true, loggedIn: true }]
        }]
      }));
    }
    if (channel === "forge:hosts") return Promise.resolve(ok({ overrides: {} }));
    if (channel === "repo:cloneDestinations") {
      return Promise.resolve(ok([{ path: "/src/github", root: "/src", relativePath: "github", repoCount: 3 }]));
    }
    if (channel === "repo:checkCloneSource") return Promise.resolve(ok(source));
    if (channel === "repo:searchCloneSources") return Promise.resolve(ok({ repositories: [], skipped: [] }));
    if (channel === "repo:forkTargets") return Promise.resolve(ok(OWNERS));
    if (channel === "repo:forkPreflight") return Promise.resolve(ok(preflight));
    return Promise.resolve(ok([]));
  });

  await act(async () => root.render(
    <CloneRepoDialog
      profile={{
        id: "p", name: "Test", email: "test@example.com", mono: "T",
        roots: ["/src"], onboardingCompleted: true, showInMenu: true
      }}
      onCloned={() => undefined}
      onReveal={() => undefined}
      onClose={() => undefined}
    />
  ));
  const input = container.querySelector<HTMLInputElement>("#clone-source")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!
      .set!.call(input, "octo-labs/sparkline");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  // Exact-slug check and forkTargets fire at 300ms; auto-pick schedules a 300ms
  // forkPreflight timer that has not fired yet at 350ms.
  await advance(350);
  await act(async () => {
    container.querySelector<HTMLButtonElement>(".clone-source-row")!.click();
  });

  // Before flushing the 0ms user-pick timer, preflight has not dispatched yet
  // and "Your fork" is still unselected — the exact v0.77.1 macOS CI failure.
  expect(dispatchMock.mock.calls.filter(([c]) => c === "repo:forkPreflight")).toHaveLength(0);
  expect(card("Your fork")?.getAttribute("aria-pressed")).toBe("false");

  // Flushing the 0ms timer deterministically dispatches and settles preflight.
  await advance(0);
  expect(dispatchMock.mock.calls.filter(([c]) => c === "repo:forkPreflight")).toHaveLength(1);
  expect(card("Your fork")?.getAttribute("aria-pressed")).toBe("true");
  expect(submit().textContent).toBe("Clone your fork");
});
