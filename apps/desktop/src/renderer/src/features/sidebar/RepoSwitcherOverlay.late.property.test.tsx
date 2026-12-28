// @vitest-environment jsdom
/**
 * The palette stays usable while Git answers, so answers land in any order:
 * only the latest pick opens, and a star ends at what was saved.
 */
import fc from "fast-check";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { err, ok, type RepoSearchHit } from "@pwrgit/shared";

const mocks = vi.hoisted(() => ({ dispatch: vi.fn() }));
vi.mock("../../lib/pwrgit", () => ({
  dispatch: mocks.dispatch, subscribe: () => () => undefined, windowProfileId: () => "p"
}));

import { RepoSwitcherOverlay } from "./RepoSwitcherOverlay";

const hits = ["one", "two", "three"].map((name): RepoSearchHit => ({
  kind: "local_branch", repoId: "r", name, path: "", profileId: "p", profileName: "Demo", worktreeCount: 0, pinned: false
}));
/** A pull request nothing here holds: picking it fetches its head first. */
const REQUEST = hits.length;
hits.push({
  ...hits[0]!, kind: "change_request", name: "four",
  pr: { number: 4, url: "https://example.com/4", title: "four", state: "open", isDraft: false, headRefName: "four" }
});
type Held = { name: string; request: { branch: string; pinned?: boolean }; settle: (failed: boolean) => void };
let held: Held[] = [];
let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IntersectionObserver", class { observe() {} disconnect() {} });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  mocks.dispatch.mockImplementation((name: string, request: Held["request"]) => {
    if (name === "settings:read") return Promise.resolve(ok({ general: { searchAllProfiles: false } }));
    if (name === "repo:search") return Promise.resolve(ok(hits));
    if (name === "pr:fetchHead") {
      return new Promise((resolve) => held.push({
        name, request: { branch: "four" }, settle: (failed) => resolve(failed
          ? err({ kind: "git", code: "failed", message: "Busy" } as never)
          : ok({ kind: "remote", branch: "four", fullName: "refs/remotes/origin/four" }))
      }));
    }
    if (name !== "search:branchWorktree" && name !== "branch:setPin") return Promise.resolve(ok([]));
    return new Promise((resolve) => held.push({
      name, request, settle: (failed) => resolve(failed ? err({ kind: "git", code: "failed", message: "Busy" } as never) : ok(null))
    }));
  });
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

type Op = { kind: "pick" | "pin"; at: number } | { kind: "settle"; at: number; failed: boolean };
const opArb: fc.Arbitrary<Op> = fc.oneof(
  fc.record({ kind: fc.constant("pick" as const), at: fc.nat(REQUEST) }),
  fc.record({ kind: fc.constant("pin" as const), at: fc.nat(REQUEST - 1) }),
  fc.record({ kind: fc.constant("settle" as const), at: fc.nat(3), failed: fc.boolean() })
);

async function replay(ops: Op[]): Promise<void> {
  held = [];
  let opened: string[] = [];
  let latest: string | null = null;
  const saved = new Map<string, boolean>();
  await act(async () => root.unmount());
  root = createRoot(container);
  await act(async () => root.render(
    <RepoSwitcherOverlay
      commits={[]} commitContext={null} onClose={vi.fn()} onPick={(hit) => { opened = [...opened, hit.name]; }}
      onPickCommit={vi.fn()} onPickFile={vi.fn()} platform="darwin" profileCount={1}
    />
  ));
  const row = (name: string): HTMLElement =>
    [...container.querySelectorAll<HTMLElement>(".overlay-result")].find((el) => el.textContent?.includes(name))!;
  const settle = async (index: number, failed: boolean): Promise<void> => {
    const entry = held.splice(index, 1)[0]!;
    const before = opened.length;
    await act(async () => entry.settle(failed));
    if (entry.name === "branch:setPin") {
      if (!failed) saved.set(entry.request.branch, entry.request.pinned!);
      return;
    }
    const expected = !failed && latest === entry.request.branch ? 1 : 0;
    expect(opened.length - before, `${entry.request.branch} opens only as the latest pick`).toBe(expected);
  };
  for (const op of ops) {
    if (opened.length > 0) break; // The palette closes on a pick.
    if (op.kind === "settle") {
      if (held.length === 0) continue;
      // Main runs one repository's pin writes in order; a read may overtake them.
      let index = op.at % held.length;
      if (held[index]!.name === "branch:setPin") index = held.findIndex((entry) => entry.name === "branch:setPin");
      await settle(index, op.failed);
    } else {
      const name = hits[op.at]!.name;
      if (op.kind === "pick") {
        if (held.some((entry) => entry.name === "search:branchWorktree" && entry.request.branch === name)) continue;
        latest = name;
      }
      await act(async () => (op.kind === "pick" ? row(name) : row(name).querySelector<HTMLElement>("button.pin")!).click());
    }
  }
  for (let index = held.findIndex((entry) => entry.name === "branch:setPin"); index >= 0;
    index = held.findIndex((entry) => entry.name === "branch:setPin")) await settle(index, false);
  for (const { name } of hits.slice(0, REQUEST)) {
    expect(row(name).querySelector("button.pin")!.getAttribute("aria-label"), `${name}'s star`)
      .toBe(saved.get(name) === true ? "Unpin branch" : "Pin branch");
  }
}

it("opens the latest pick when an earlier one answers first", async () => {
  await replay([{ kind: "pick", at: 0 }, { kind: "pick", at: 1 }, { kind: "settle", at: 0, failed: false }]);
});

it("opens a pull request picked again while its head is fetched", async () => {
  await replay([{ kind: "pick", at: REQUEST }, { kind: "pick", at: REQUEST }, { kind: "settle", at: 0, failed: false }]);
});

it("puts a star back, and says why, when the pin was not saved", async () => {
  await replay([{ kind: "pin", at: 0 }, { kind: "settle", at: 0, failed: true }]);
  expect(container.querySelector('[role="alert"]')?.textContent).toBe("Busy");
});

it("opens only the latest pick and ends every star at what was saved", async () => {
  await fc.assert(fc.asyncProperty(fc.array(opArb, { maxLength: 10, size: "max" }), replay), {
    numRuns: 40
  });
});
