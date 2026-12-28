// @vitest-environment jsdom
/**
 * Two promises every dialog that waits on Git makes, checked under every order
 * of edits, closes and late answers:
 *
 * 1. A review on screen is about the picks in the form.
 * 2. Work that outlives its dialog never closes the next one, and its failure
 *    is still reported.
 */
import fc from "fast-check";
import { act, useState, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  err,
  ok,
  type LocalBranchSummary,
  type PushRefPlan,
  type RemoteSummary,
  type RemoteTagPlan,
  type Repo,
  type RepoRefs,
  type RepositorySetup,
  type SparseCheckoutPlan,
  type TagSummary,
  type Worktree
} from "@pwrgit/shared";

const mocks = vi.hoisted(() => ({
  dispatch: vi.fn(),
  subscribe: vi.fn(() => () => undefined),
  error: vi.fn()
}));
vi.mock("../../lib/pwrgit", () => ({
  dispatch: mocks.dispatch,
  subscribe: mocks.subscribe,
  windowProfileId: () => "p"
}));
vi.mock("../../lib/toast", async (original) => ({
  ...(await original<typeof import("../../lib/toast")>()),
  showErrorToast: mocks.error,
  showInfoToast: vi.fn()
}));
vi.mock("../shell/BranchRefPicker", () => ({
  BranchRefPicker: ({ onChange }: { onChange: (option: unknown) => void }) => (
    <button data-pick onClick={() => onChange({ ref: "refs/heads/main", label: "main", kind: "local", head: "a".repeat(40) })}>
      pick
    </button>
  )
}));

import { SparseCheckoutDialog } from "../graph/SparseCheckoutDialog";
import { BranchRenameDialog } from "./BranchRenameDialog";
import { CreateTagDialog } from "./CreateTagDialog";
import { ProfileModal } from "./ProfileModal";
import { PushRefsDialog } from "./PushRefsDialog";
import { RemoteEditorDialog } from "./RemoteEditorDialog";
import { RepositorySetupSheet } from "./RepositorySetupSheet";
import { TagRemoteDialog } from "./TagRemoteDialog";

const sha = "a".repeat(40);
const repo: Repo = { id: "r", name: "lumen", path: "/repos/lumen", profileId: "p", pinned: false, worktrees: [] };
const worktree: Worktree = {
  id: "w", repoId: "r", branch: "main", path: "/repos/lumen", dirty: 0, ahead: 0, behind: 0, behindDefault: 0,
  defaultBranch: "main", mergedIntoDefault: false, divergedFromDefault: false, isDefaultBranch: true, pinned: false, isPrimary: true
};
const tag: TagSummary = {
  name: "v1", fullName: "refs/tags/v1", kind: "lightweight", objectId: sha, objectType: "commit", targetId: sha, targetType: "commit"
};
const NAMES = ["one", "two", "three"] as const;
const remotes: RemoteSummary[] = NAMES.map((name) => ({
  name, fetchUrl: `git@example.com:demo/${name}.git`, pushUrl: `git@example.com:demo/${name}.git`,
  skipFetchAll: false, previewBranches: [], branchCount: 0
}));
const branch: LocalBranchSummary = { name: "topic", fullName: "refs/heads/topic", head: sha } as LocalBranchSummary;
const setup: RepositorySetup = {
  hooks: {
    directory: "/r/.git/hooks", displayDirectory: ".git/hooks", configuredPath: null, origin: null, manager: null,
    active: [], shadowed: [], sampleCount: 0, lfsShadowed: false, worktreeCount: 1
  },
  ignore: [{ destination: "gitignore", path: "/r/.gitignore", displayPath: ".gitignore", scope: "team", lines: [], content: "" }],
  ghDefault: null
};

type Held = { name: string; request: Record<string, unknown>; settle: (failed: boolean) => void };
let held: Held[] = [];
let container: HTMLDivElement;
let root: Root;

/** What Git would answer, built from the request so a review names its picks. */
const answers: Record<string, (request: never) => unknown> = {
  "remote:planPushRefs": (request: { destinations: { remote: string; branch: string }[] }): PushRefPlan[] =>
    request.destinations.map(({ remote, branch: name }) => ({
      sourceRef: "refs/heads/main", sourceLabel: "main", sourceHead: sha,
      destinationRemote: remote, destinationBranch: name, relation: "create"
    }) as unknown as PushRefPlan),
  "remote:pushRefs": () => [],
  "tag:planRemote": (request: { remote: string }) => ({
    action: "push", remote: request.remote, pushUrl: "x", tagName: "v1", fullName: "refs/tags/v1", status: "create", localObjectId: sha
  }) as unknown as RemoteTagPlan,
  "repo:testIgnorePath": (request: { path: string }) => ({ ignored: true, source: ".gitignore", line: 1, pattern: request.path }),
  "worktree:sparsePlan": (request: { action: { directories?: string[] } }) => ({
    targetMode: "cone", targetCones: [], addedCones: [], removedCones: [], subsumedCones: [], warnings: [], dirtyOutsideTarget: [],
    blockers: [{ code: "dirty", message: `plan:${[...(request.action.directories ?? [])].sort().join(",")}` }],
    currentStatus: sparseStatus, currentMode: "full", currentCones: [], fingerprint: "f", siblingWorktreeCount: 1,
    willUseSparseIndex: false, willEnableWorktreeConfig: false, isNoOp: false,
    requiresLegacyConversionConfirm: false, requiresIgnoredRemovalConfirm: false
  }) as unknown as SparseCheckoutPlan,
  "tag:create": () => tag,
  "branch:rename": () => null,
  "remote:add": () => null,
  "profile:create": () => null
};
const sparseStatus = {
  worktreeId: "w", worktreePath: "/repos/lumen", isPrimary: true, branch: "main", head: sha, mode: "full", cones: [],
  legacyPatterns: [], sparseIndexEnabled: false, sparseIndexSupported: true, worktreeConfigEnabled: false, configScope: "none",
  siblingWorktreeCount: 1, cost: { indexEntries: 1, indexBytes: 1, lastStatusDurationMs: 1, level: "normal", reasons: [] }
};

const flush = (): Promise<void> => act(async () => { for (let i = 0; i < 6; i++) await Promise.resolve(); });

beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  mocks.dispatch.mockImplementation((name: string, request: Record<string, unknown>) => {
    if (name in answers) {
      return new Promise((resolve) => held.push({
        name, request,
        settle: (failed) => resolve(failed
          ? err({ kind: "git", code: "failed", message: `${name} failed` } as never)
          : ok(answers[name]!(request as never)))
      }));
    }
    if (name === "remote:activities") return Promise.resolve(ok([]));
    if (name === "repo:setup") return Promise.resolve(ok(setup));
    if (name === "worktree:sparseInspect") return Promise.resolve(ok(sparseStatus));
    if (name === "worktree:sparseListDirs") {
      return Promise.resolve(ok({
        parent: "", total: 3, truncated: false,
        entries: NAMES.map((path) => ({ path, name: path, hasChildren: false }))
      }));
    }
    if (name === "tag:resolveCommit") {
      return Promise.resolve(ok({ commitId: sha, shortId: "aaaaaaa", subject: "s", authorName: "Rowan" }));
    }
    if (name === "forge:hosts") return Promise.resolve(ok({ hosts: [], overrides: {} }));
    return Promise.resolve(ok(null));
  });
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.clearAllMocks();
});

const $ = <T extends HTMLElement>(selector: string): T | null => container.querySelector<T>(selector);
const button = (label: string): HTMLButtonElement | undefined =>
  [...container.querySelectorAll("button")].find((el) =>
    el.getAttribute("aria-label") === label ||
    (el.querySelector("[data-idle]")?.textContent ?? el.textContent ?? "").startsWith(label));
const type = (el: HTMLInputElement | HTMLSelectElement | null, value: string): void => {
  if (el === null || el.disabled) return;
  const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, value);
  el.dispatchEvent(new Event(el instanceof HTMLSelectElement ? "change" : "input", { bubbles: true }));
};
const visible = (el: HTMLElement | null): boolean => el !== null && el.closest("[hidden]") === null;

type ReviewCase = {
  element: () => ReactElement;
  setUp?: () => void;
  /** Changes a pick if the form is on screen; returns the picks after it. */
  edit: (name: string, picks: string) => string;
  review: () => void;
  back: () => void;
  /** The picks the review on screen is about, or null when none is drawn. */
  shown: () => string | null;
  initial: string;
};

const REVIEWS: Record<string, ReviewCase> = {
  "push to remotes": {
    element: () => <PushRefsDialog repo={repo} refs={{ branches: [branch], remotes, tags: [] } as unknown as RepoRefs} onCompleted={vi.fn()} onClose={vi.fn()} />,
    setUp: () => { $("[data-pick]")!.click(); $<HTMLInputElement>('.refs-destination input[type="checkbox"]')!.click(); },
    edit: (name, picks) => {
      const field = $<HTMLInputElement>('.refs-field input');
      if (!visible(field)) return picks;
      type(field, name);
      return name;
    },
    review: () => button("Review push")?.click(),
    back: () => button("Edit")?.click(),
    shown: () => $(".refs-plan__target button, .refs-plan__target .copyable")?.textContent?.replace("one/", "") ?? null,
    initial: "main"
  },
  "remote tag": {
    element: () => <TagRemoteDialog repo={repo} tag={tag} remotes={remotes} onCompleted={vi.fn()} onClose={vi.fn()} />,
    edit: (name, picks) => {
      const field = $<HTMLSelectElement>('select[aria-label="Remote"]');
      if (!visible(field)) return picks;
      type(field, name);
      return name;
    },
    review: () => button("Review")?.click(),
    back: () => button("Edit")?.click(),
    shown: () => $(".refs-plan__notice .copyable")?.textContent?.replace("/v1", "") ?? null,
    initial: "one"
  },
  "ignore path test": {
    element: () => <RepositorySetupSheet repo={repo} initialPage="ignore" onClose={vi.fn()} platform="darwin" />,
    edit: (name) => { type($<HTMLInputElement>("#repository-setup-test"), name); return name; },
    review: () => button("Test")?.click(),
    back: () => undefined,
    shown: () => $('.repository-setup__tester p[role="status"] code:last-of-type')?.textContent ?? null,
    initial: ""
  },
  "sparse checkout": {
    element: () => <SparseCheckoutDialog worktree={worktree} onClose={vi.fn()} />,
    edit: (name, picks) => {
      const box = [...container.querySelectorAll<HTMLLabelElement>(".sparse-tree__pick")]
        .find((el) => el.textContent?.startsWith(name))?.querySelector("input");
      if (box === undefined || box === null || box.disabled) return picks;
      box.click();
      const set = new Set(picks === "" ? [] : picks.split(","));
      if (!set.delete(name)) set.add(name);
      return [...set].sort().join(",");
    },
    review: () => button("Review change")?.click(),
    back: () => button("Back")?.click(),
    shown: () => $('.sparse-callout--danger[role="alert"]')?.textContent?.match(/plan:([a-z,]*)/)?.[1] ?? null,
    initial: ""
  }
};

type ReviewOp =
  | { kind: "edit"; name: string }
  | { kind: "review" }
  | { kind: "back" }
  | { kind: "settle"; at: number; failed: boolean };

const reviewOp: fc.Arbitrary<ReviewOp> = fc.oneof(
  { weight: 3, arbitrary: fc.record({ kind: fc.constant("edit" as const), name: fc.constantFrom(...NAMES) }) },
  { weight: 3, arbitrary: fc.record({ kind: fc.constant("review" as const) }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("back" as const) }) },
  { weight: 3, arbitrary: fc.record({ kind: fc.constant("settle" as const), at: fc.nat(3), failed: fc.boolean() }) }
);

async function replayReview(subject: ReviewCase, ops: ReviewOp[]): Promise<void> {
  held = [];
  await act(async () => root.unmount());
  root = createRoot(container);
  await act(async () => root.render(subject.element()));
  await flush();
  await act(async () => subject.setUp?.());
  let picks = subject.initial;
  const check = (after: string): void => {
    const shown = subject.shown();
    if (shown !== null) expect(shown, `review on screen after ${after}`).toBe(picks);
  };
  const run = async (op: ReviewOp): Promise<void> => {
    await act(async () => {
      if (op.kind === "edit") picks = subject.edit(op.name, picks);
      else if (op.kind === "review") subject.review();
      else if (op.kind === "back") subject.back();
      else if (held.length > 0) held.splice(op.at % held.length, 1)[0]!.settle(op.failed);
    });
    await flush();
    check(JSON.stringify(op));
  };
  for (const op of ops) await run(op);
  // Fair ending: everything lands, then one undisturbed review shows the picks.
  while (held.length > 0) await run({ kind: "settle", at: 0, failed: false });
  await run({ kind: "back" });
  if (picks === "") await run({ kind: "edit", name: "one" });
  await run({ kind: "review" });
  while (held.length > 0) await run({ kind: "settle", at: 0, failed: false });
  expect(subject.shown(), "a review nobody disturbed is shown").toBe(picks);
}

describe.each(Object.keys(REVIEWS))("%s", (name) => {
  const subject = REVIEWS[name]!;

  it("drops the answer about picks that changed while it was on its way", async () => {
    await replayReview(subject, [
      { kind: "edit", name: "one" }, { kind: "review" }, { kind: "edit", name: "two" }, { kind: "settle", at: 0, failed: false }
    ]);
  });

  it("only ever shows a review of the picks in the form", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(reviewOp, { maxLength: 12, size: "max" }), (ops) => replayReview(subject, ops)),
      { numRuns: 20 }
    );
  });
});

type CloseCase = { element: (onClose: () => void) => ReactElement; submit: () => void | Promise<void>; channel: string };

/** `ProfileModal` is handed its commands; these go through the same held queue. */
const viaBridge = async (name: string): Promise<string | null> => {
  const result = await mocks.dispatch(name, {});
  return result.ok ? null : result.error.message;
};

const CLOSES: Record<string, CloseCase> = {
  "create tag": {
    channel: "tag:create",
    element: (onClose) => <CreateTagDialog repoId="r" repoName="lumen" onCreated={vi.fn()} onClose={onClose} />,
    submit: async () => {
      type($<HTMLInputElement>('[aria-label="Tag name"]'), "v2");
      await new Promise((resolve) => setTimeout(resolve, 260));
    }
  },
  "rename branch": {
    channel: "branch:rename",
    element: (onClose) => <BranchRenameDialog repoId="r" branch={branch} existingBranches={["topic"]} onRenamed={async () => undefined} onClose={onClose} />,
    submit: () => type($<HTMLInputElement>('[aria-label="New branch name"]'), "renamed")
  },
  "add remote": {
    channel: "remote:add",
    element: (onClose) => <RemoteEditorDialog repo={repo} onSaved={vi.fn()} onClose={onClose} />,
    submit: () => {
      const [first, second] = [...container.querySelectorAll<HTMLInputElement>(".refs-field input")];
      type(first!, "backup");
      type(second!, "git@example.com:demo/backup.git");
    }
  },
  "new profile": {
    channel: "profile:create",
    element: (onClose) => (
      <ProfileModal
        mode="create" onCreate={() => viaBridge("profile:create")} onUpdate={async () => null}
        onSetRoots={async () => null} pickDirectories={async () => []} onClose={onClose}
      />
    ),
    submit: () => {
      type($<HTMLInputElement>('input[placeholder="Acme"]'), "Work");
      type($<HTMLInputElement>('input[placeholder^="you@"], input[type="email"]'), "demo@example.com");
    }
  }
};

let openDialog: () => void = () => undefined;
function Host({ subject }: { subject: CloseCase }): ReactElement | null {
  const [open, setOpen] = useState(false);
  openDialog = () => setOpen(true);
  return open ? subject.element(() => setOpen(false)) : null;
}

type CloseOp = { kind: "open" } | { kind: "submit" } | { kind: "close" } | { kind: "settle"; at: number; failed: boolean };
const closeOp: fc.Arbitrary<CloseOp> = fc.oneof(
  fc.record({ kind: fc.constant("open" as const) }),
  fc.record({ kind: fc.constant("submit" as const) }),
  fc.record({ kind: fc.constant("close" as const) }),
  fc.record({ kind: fc.constant("settle" as const), at: fc.nat(2), failed: fc.boolean() })
);

async function replayClose(subject: CloseCase, ops: CloseOp[]): Promise<void> {
  held = [];
  mocks.error.mockClear();
  await act(async () => root.unmount());
  root = createRoot(container);
  await act(async () => root.render(<Host subject={subject} />));
  let open = 0; // The open dialog's number, or 0.
  let next = 1;
  const owner = new Map<Held, number>();
  const isOpen = (): boolean => $('[role="dialog"]') !== null;
  for (const op of ops) {
    if (op.kind === "open" && open === 0) {
      await act(async () => openDialog());
      open = next++;
    } else if (op.kind === "submit" && open !== 0 && ![...owner].some(([entry, by]) => by === open && held.includes(entry))) {
      await act(async () => { await subject.submit(); });
      await flush();
      const before = held.length;
      await act(async () => $("button.modal__create")!.click());
      expect(held.length, "submit reached Git").toBe(before + 1);
      owner.set(held.at(-1)!, open);
    } else if (op.kind === "close" && open !== 0) {
      await act(async () => {
        document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
      });
      if (!isOpen()) open = 0; // A dialog may refuse to close while it works.
    } else if (op.kind === "settle" && held.length > 0) {
      const entry = held.splice(op.at % held.length, 1)[0]!;
      const by = owner.get(entry)!;
      mocks.error.mockClear();
      await act(async () => entry.settle(op.failed));
      await flush();
      if (by === open && !op.failed) open = 0;
      if (by !== open && op.failed) expect(mocks.error, "a failure after closing is reported").toHaveBeenCalledTimes(1);
    }
    expect(isOpen(), `dialog on screen after ${JSON.stringify(op)}`).toBe(open !== 0);
  }
}

describe.each(Object.keys(CLOSES))("%s", (name) => {
  const subject = CLOSES[name]!;
  const reopened: CloseOp[] = [{ kind: "open" }, { kind: "submit" }, { kind: "close" }, { kind: "open" }];

  it("finishing after it was closed leaves the reopened dialog alone", async () => {
    await replayClose(subject, [...reopened, { kind: "settle", at: 0, failed: false }]);
  });

  it("reports a failure that lands after it was closed", async () => {
    await replayClose(subject, [...reopened.slice(0, 3), { kind: "settle", at: 0, failed: true }]);
  });

  it("closes only for its own result or its own close", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(closeOp, { maxLength: 9, size: "max" }), (ops) => replayClose(subject, ops)),
      { numRuns: 8 }
    );
  });
});

it("reports a push that fails after its dialog was closed", async () => {
  held = [];
  const subject = REVIEWS["push to remotes"]!;
  await act(async () => root.render(subject.element()));
  await act(async () => subject.setUp?.());
  await act(async () => subject.review());
  await act(async () => held.shift()!.settle(false));
  await flush();
  await act(async () => button("Push to 1 remote")!.click());
  await act(async () => root.render(null));
  await act(async () => held.shift()!.settle(true));
  await flush();
  expect(mocks.error).toHaveBeenCalledWith(expect.objectContaining({ title: "Push failed", message: "remote:pushRefs failed" }));
});

it("keeps focus in the push dialog when its footer goes", async () => {
  held = [];
  const subject = REVIEWS["push to remotes"]!;
  await act(async () => root.render(subject.element()));
  await act(async () => subject.setUp?.());
  await act(async () => subject.review());
  await act(async () => held.shift()!.settle(false));
  await flush();
  button("Push to 1 remote")!.focus();
  await act(async () => button("Push to 1 remote")!.click());
  await act(async () => held.shift()!.settle(false));
  await flush();
  expect(button("Push to 1 remote")).toBeUndefined();
  expect(document.activeElement).toBe(document.querySelector('[role="dialog"]'));
});
