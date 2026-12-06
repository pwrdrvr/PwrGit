// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ok,
  type RemoteSummary,
  type RepoRefs,
  type Repo,
  type TagSourceState,
  type TagStatusPage,
  type TagStatusRow,
  type TagSummary
} from "@pwrgit/shared";

const dispatchMock = vi.hoisted(() => vi.fn());
vi.mock("../../lib/pwrgit", () => ({ dispatch: dispatchMock, subscribe: () => () => undefined }));
vi.mock("../../lib/toast", () => ({ showErrorToast: vi.fn(), showInfoToast: vi.fn() }));

import { RepoRefsModal } from "./RepoRefsModal";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/*
 * A fork that moved on from its source (design: Upstream Tags After Moving
 * On): the source's tags are hidden, the Tags tab lists them under their own
 * filter, offers once to stop fetching them, and each remote's card carries
 * its Tags setting.
 */

const repo: Repo = { id: "repo-1", name: "PwrDisk", path: "/r/PwrDisk", profileId: "profile-1", pinned: false, worktrees: [] };
const remote = (name: string, patch: Partial<RemoteSummary> = {}): RemoteSummary => ({
  name,
  fetchUrl: `/${name}.git`,
  pushUrl: `/${name}.git`,
  skipFetchAll: false,
  previewBranches: [],
  branchCount: 1,
  ...patch
});
const refs: RepoRefs = {
  branches: [],
  previewTags: [],
  tagCount: 24,
  tagPublisher: "origin",
  hiddenTags: { count: 2, remotes: ["upstream"] },
  remotes: [remote("origin"), remote("upstream", { tagVisibility: { mode: "hide", auto: true, tagOptSetByPwrGit: false } })]
};

const id = (c: string): string => c.repeat(40);
const tag = (name: string, objectId: string): TagSummary => ({
  name,
  fullName: `refs/tags/${name}`,
  kind: "annotated",
  objectId,
  objectType: "tag",
  targetId: objectId,
  targetType: "commit"
});
const visible: TagStatusRow[] = [
  { name: "v0.27.1", status: "same", local: tag("v0.27.1", id("a")), published: { remote: "origin", objectId: id("a"), targetId: id("a"), kind: "annotated", available: true } }
];
const hidden: TagStatusRow[] = [
  { name: "v1.5.0", status: "local_only", local: tag("v1.5.0", id("b")), published: null, hiddenBy: "upstream" },
  { name: "v1.0.0", status: "local_only", local: tag("v1.0.0", id("c")), published: null, hiddenBy: "upstream" }
];
const source = (patch: Partial<TagSourceState> = {}): TagSourceState => ({
  remotes: ["origin", "upstream"],
  primary: "origin",
  chosen: false,
  tagOpt: null,
  checkedAt: new Date(Date.now() - 3 * 60_000).toISOString(),
  publishedCount: 24,
  error: null,
  stale: false,
  hidden: [{ remote: "upstream", mode: "hide", auto: true }],
  ...patch
});
const page = (filter: string | undefined, patch: Partial<TagSourceState> = {}): TagStatusPage => {
  const rows = filter === "hidden" ? hidden : visible;
  return {
    rows,
    total: rows.length,
    counts: { all: 24, differs: 0, keptLocal: 0, remoteOnly: 0, localOnly: 0, hidden: 2 },
    source: source(patch)
  };
};

let container: HTMLDivElement;
let root: Root;
let sourcePatch: Partial<TagSourceState>;
const onRefresh = vi.fn(async () => undefined);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  window.localStorage.clear();
  sourcePatch = {};
  dispatchMock.mockImplementation((channel: string, request?: { filter?: string; mode?: string }) => {
    if (channel === "repo:tagStatus") return Promise.resolve(ok(page(request?.filter, sourcePatch)));
    if (channel === "tag:refreshRemote") return Promise.resolve(ok({ checked: false, source: source(sourcePatch) }));
    if (channel === "remote:setTagVisibility") {
      return Promise.resolve(ok({ mode: request?.mode, auto: false, tagOptSetByPwrGit: request?.mode === "skip" }));
    }
    if (channel === "forge:hosts") return Promise.resolve(ok({ hosts: [], overrides: {} }));
    if (channel === "pr:openList") return Promise.resolve(ok({ forge: null, fetchedAt: null, truncated: false, entries: [], remotes: [] }));
    return Promise.resolve(ok({ rows: [], total: 0 }));
  });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.useRealTimers();
  vi.resetAllMocks();
});

async function open(tab: "tags" | "remotes", initialTagFilter?: "hidden", currentRefs = refs): Promise<void> {
  await act(async () => {
    root.render(
      <RepoRefsModal
        repo={repo}
        refs={currentRefs}
        focusedWorktree={null}
        now={Date.now()}
        initialTab={tab}
        {...(initialTagFilter === undefined ? {} : { initialTagFilter })}
        onRefresh={onRefresh}
        onRevealWorktree={() => undefined}
        onCreateWorktree={() => undefined}
        onClose={() => undefined}
      />
    );
  });
  await act(async () => {
    vi.advanceTimersByTime(250);
  });
  await act(async () => undefined);
}

const chip = (label: string): HTMLButtonElement | undefined =>
  [...container.querySelectorAll<HTMLButtonElement>(".refs-tag-filter")].find((b) => b.textContent?.startsWith(label));
const tagNames = (): string[] =>
  [...container.querySelectorAll<HTMLElement>(".refs-tag-table__row[data-tag-status] strong")].map((el) => el.textContent ?? "");

describe("the Tags tab with a remote's tags hidden", () => {
  it("lists them only under their own chip, saying whose they are", async () => {
    await open("tags");
    expect(tagNames()).toEqual(["v0.27.1"]);
    const hiddenChip = chip("From upstream · hidden");
    expect(hiddenChip?.textContent).toBe("From upstream · hidden 2");
    await act(async () => hiddenChip?.click());
    await act(async () => {
      vi.advanceTimersByTime(250);
    });
    await act(async () => undefined);
    expect(dispatchMock).toHaveBeenCalledWith("repo:tagStatus", expect.objectContaining({ filter: "hidden" }));
    expect(tagNames()).toEqual(["v1.5.0", "v1.0.0"]);
    expect(container.querySelector(".refs-tag-pill--hidden")?.textContent).toBe("upstream's · hidden");
  });

  it("opens on the hidden filter from the sidebar's line", async () => {
    await open("tags", "hidden");
    expect(chip("From upstream · hidden")?.getAttribute("aria-pressed")).toBe("true");
    expect(tagNames()).toEqual(["v1.5.0", "v1.0.0"]);
  });

  it("offers once to stop fetching a hidden remote's tags", async () => {
    await open("tags");
    const offer = container.querySelector(".refs-tag-hidden-offer");
    expect(offer?.textContent).toContain("You moved on from upstream, so its tags are hidden.");
    const stop = [...(offer?.querySelectorAll("button") ?? [])].find((b) => b.textContent === "Stop fetching its tags");
    await act(async () => stop?.click());
    expect(dispatchMock).toHaveBeenCalledWith("remote:setTagVisibility", { repoId: "repo-1", remote: "upstream", mode: "skip" });

    // Not now: remembered, so the offer stays gone on the next visit.
    await act(async () => root.unmount());
    root = createRoot(container);
    await open("tags");
    const notNow = [...container.querySelectorAll<HTMLButtonElement>(".refs-tag-hidden-offer button")].find(
      (b) => b.textContent === "Not now"
    );
    await act(async () => notNow?.click());
    expect(container.querySelector(".refs-tag-hidden-offer")).toBeNull();
    await act(async () => root.unmount());
    root = createRoot(container);
    await open("tags");
    expect(container.querySelector(".refs-tag-hidden-offer")).toBeNull();
  });

  it("does not offer it once the remote is already set to Don't fetch", async () => {
    sourcePatch = { hidden: [{ remote: "upstream", mode: "skip", auto: false }] };
    await open("tags");
    expect(container.querySelector(".refs-tag-hidden-offer")).toBeNull();
    expect(chip("From upstream · hidden")).toBeDefined();
  });

  it("shows no hidden chip when nothing is hidden", async () => {
    sourcePatch = { hidden: [] };
    await open("tags");
    expect(chip("From")).toBeUndefined();
  });
});

describe("a remote's Tags setting", () => {
  const card = (name: string): HTMLElement =>
    [...container.querySelectorAll<HTMLElement>(".refs-remote-card")].find(
      (el) => el.querySelector(".refs-remote-card__head strong")?.textContent === name
    )!;

  it("shows each remote's setting, and never offers to hide the published remote's tags", async () => {
    await open("remotes");
    expect(card("origin").querySelectorAll('input[type="radio"]')).toHaveLength(0);
    expect(card("origin").querySelector(".refs-remote-card__tags")?.textContent).toContain("Published");
    const upstream = card("upstream");
    const checked = upstream.querySelector<HTMLInputElement>('input[type="radio"]:checked');
    expect(checked?.value).toBe("hide");
    expect(upstream.querySelector(".refs-remote-card__tags-note")?.textContent).toContain(
      "Hidden because you moved on from upstream."
    );
  });

  // Review of #740: a setting from before the remote became the publisher
  // stays undoable, and nothing but Show is offered for it.
  it("lets the published remote's old setting go back to Show, and offers nothing else new", async () => {
    await open("remotes", undefined, {
      ...refs,
      remotes: [remote("origin", { tagVisibility: { mode: "skip", auto: false, tagOptSetByPwrGit: true }, tagOpt: "no-tags" }), remote("upstream")]
    });
    const origin = card("origin");
    expect([...origin.querySelectorAll<HTMLInputElement>('input[type="radio"]')].map((input) => input.value)).toEqual([
      "show",
      "skip"
    ]);
    expect(origin.querySelector<HTMLInputElement>('input[type="radio"]:checked')?.value).toBe("skip");
    expect(origin.querySelector(".refs-remote-card__tags-note")?.textContent).toContain("Published: its tags always show");
    await act(async () => origin.querySelector<HTMLInputElement>('input[value="show"]')?.click());
    expect(dispatchMock).toHaveBeenCalledWith("remote:setTagVisibility", { repoId: "repo-1", remote: "origin", mode: "show" });
  });

  it("writes the pick and re-reads the refs", async () => {
    await open("remotes");
    const skip = card("upstream").querySelector<HTMLInputElement>('input[value="skip"]');
    await act(async () => skip?.click());
    expect(dispatchMock).toHaveBeenCalledWith("remote:setTagVisibility", { repoId: "repo-1", remote: "upstream", mode: "skip" });
    expect(onRefresh).toHaveBeenCalled();
  });

  it("says when tagOpt was set by hand", async () => {
    const { hiddenTags: _none, ...rest } = refs;
    await open("remotes", undefined, {
      ...rest,
      remotes: [remote("origin"), remote("upstream", { tagOpt: "no-tags" })]
    });
    expect(card("upstream").querySelector<HTMLInputElement>('input[type="radio"]:checked')?.value).toBe("show");
    expect(card("upstream").querySelector(".refs-remote-card__tags-note")?.textContent).toContain(
      "tagOpt --no-tags is set for upstream in this clone’s config"
    );
  });
});
