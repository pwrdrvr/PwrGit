// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fc from "fast-check";
import { err, ok, type CloneRepository, type ForkPreflight } from "@pwrgit/shared";

const dispatchMock = vi.hoisted(() => vi.fn());
const subscribeMock = vi.hoisted(() => vi.fn<(channel: string, listener: (event: unknown) => void) => () => void>());
vi.mock("../../lib/pwrgit", () => ({
  dispatch: dispatchMock,
  subscribe: subscribeMock
}));
import { CloneRepoDialog } from "./CloneRepoDialog";
import * as cloneDialog from "./clone-dialog";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean })
  .IS_REACT_ACT_ENVIRONMENT = true;

const source: CloneRepository = {
  name: "sparkline",
  owner: "octo-labs",
  nameWithOwner: "octo-labs/sparkline",
  visibility: "public",
  host: "github",
  hostname: "github.com",
  viewerCanPush: false,
  sshUrl: "git@github.com:octo-labs/sparkline.git",
  httpsUrl: "https://github.com/octo-labs/sparkline.git",
  localPaths: []
};

const fork: CloneRepository = {
  ...source,
  owner: "riverbend",
  nameWithOwner: "riverbend/sparkline",
  viewerCanPush: true,
  sshUrl: "git@github.com:riverbend/sparkline.git",
  httpsUrl: "https://github.com/riverbend/sparkline.git"
};

function preflight(existing?: CloneRepository): ForkPreflight {
  return {
    source,
    target: { owner: "riverbend", name: "sparkline", nameWithOwner: "riverbend/sparkline" },
    upstreamChoices: [
      { nameWithOwner: "octo-labs/sparkline", url: "https://github.com/octo-labs/sparkline" }
    ],
    ...(existing === undefined ? {} : { existing })
  };
}

function mockForge(answer: ForkPreflight): void {
  dispatchMock.mockImplementation((channel: string) => {
    if (channel === "repo:cloneCatalog") {
      return Promise.resolve(ok({ owners: [], forges: [{
        kind: "github", cli: "gh", installed: true, loggedIn: true,
        capabilities: {
          batchedBranchLookup: true, batchedCommitAssociation: true,
          changeSizeAndTimeline: true, commitAuthorIdentity: true,
          commitSignatures: true,
          forkDefaultBranchOnly: true,
          addToMergeQueue: false
        },
        hosts: [{ host: "github.com", enabled: true, loggedIn: true }]
      }] }));
    }
    if (channel === "forge:hosts") return Promise.resolve(ok({ overrides: {} }));
    if (channel === "repo:cloneDestinations") {
      return Promise.resolve(ok([
        { path: "/src/github", root: "/src", relativePath: "github", repoCount: 3 }
      ]));
    }
    if (channel === "repo:checkCloneSource") return Promise.resolve(ok(source));
    if (channel === "repo:forkTargets") {
      return Promise.resolve(ok([
        { login: "riverbend", kind: "user", host: "github" },
        { login: "lumen-co", kind: "organization", host: "github" }
      ]));
    }
    if (channel === "repo:forkPreflight") return Promise.resolve(ok(answer));
    // Submits stay in flight; the request is what is asserted.
    if (channel === "repo:fork" || channel === "repo:clone") return new Promise(() => undefined);
    if (channel === "repo:searchCloneSources") return Promise.resolve(ok({ repositories: [], skipped: [] }));
    return Promise.resolve(ok([]));
  });
}

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.useFakeTimers();
  subscribeMock.mockImplementation(() => () => undefined);
  // "Will create" joins the path in the platform's own spelling.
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

async function advance(ms = 0): Promise<void> {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
}

async function openDialog(onReveal = vi.fn(), roots: string[] = ["/src"]): Promise<void> {
  await act(async () => root.render(
    <CloneRepoDialog
      profile={{
        id: "p", name: "Test", email: "test@example.com", mono: "T",
        roots, onboardingCompleted: true,
        showInMenu: true
      }}
      onCloned={() => undefined}
      onReveal={onReveal}
      onClose={() => undefined}
    />
  ));
}

async function openAndPick(onReveal = vi.fn(), roots: string[] = ["/src"]): Promise<void> {
  await openDialog(onReveal, roots);
  const input = container.querySelector<HTMLInputElement>("#clone-source")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!
      .set!.call(input, "octo-labs/sparkline");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  // The exact-slug check, search, and forkTargets are debounced 300ms.
  await advance(300);
  await act(async () => {
    container.querySelector<HTMLButtonElement>(".clone-source-row")!.click();
  });
  // A user pick cancels the 300ms auto-pick follow-up timers and schedules
  // 0ms timers for forkTargets / forkPreflight / lineage; flush both passes.
  await advance(0);
  await advance(0);
}

const submit = (): HTMLButtonElement =>
  container.querySelector<HTMLButtonElement>(".clone-dialog__submit")!;
const card = (title: string): HTMLButtonElement =>
  [...container.querySelectorAll<HTMLButtonElement>(".clone-from__card")].find(
    (b) => b.querySelector("strong")?.textContent === title
  )!;

it("defaults to cloning your fork when you can't push and it already exists", async () => {
  mockForge(preflight(fork));
  await openAndPick();

  expect(card("Your fork").getAttribute("aria-pressed")).toBe("true");
  expect(card("Your fork").textContent).toContain("on GitHub");
  expect(card("The original").textContent).toContain("read-only");
  expect(submit().textContent).toBe("Clone your fork");
  // Everything that names the new checkout names the fork.
  expect(container.querySelector(".clone-protocol small")?.textContent).toBe(
    "git@github.com:riverbend/sparkline.git"
  );

  await act(async () => submit().click());
  expect(dispatchMock).toHaveBeenCalledWith("repo:fork", expect.objectContaining({
    source: "octo-labs/sparkline",
    targetOwner: "riverbend",
    targetOwnerKind: "user",
    targetName: "sparkline",
    parentPath: "/src/github",
    upstream: "octo-labs/sparkline",
    defaultBranchOnly: false
  }));
});

// design/New User Journey - UX Review, card 5a: with no folder, the
// destination step offers to create one, and the request carries the choice
// so main creates and adds it only as the clone starts.
it("offers to create a folder when the profile has none, and sends it with the clone", async () => {
  mockForge(preflight());
  const base = dispatchMock.getMockImplementation()!;
  dispatchMock.mockImplementation((channel: string, req: unknown) => {
    if (channel === "profile:suggestedRoots") {
      return Promise.resolve(ok(["projects", "github", "git"].map((name) => ({
        name, path: `/Users/t/${name}`, display: `~/${name}`, exists: false
      }))));
    }
    if (channel === "repo:cloneDestinations") return Promise.resolve(ok([]));
    return base(channel, req);
  });
  await openAndPick(vi.fn(), []);

  expect(container.textContent).toContain("Where should it go?");
  expect(container.textContent).toContain("create and add to Test");
  expect(container.textContent).not.toContain("Add a repo folder");
  const github = [...container.querySelectorAll<HTMLInputElement>('input[name="clone-new-root"]')][1]!;
  await act(async () => github.click());
  expect(container.querySelector("#clone-destination-choice")?.textContent).toContain(
    "github/sparkline"
  );
  await act(async () => submit().click());
  expect(dispatchMock).toHaveBeenCalledWith("repo:clone", expect.objectContaining({
    parentPath: "/Users/t/github",
    newRoot: { kind: "suggested", name: "github" }
  }));
});

it("sends no new folder once the profile has one", async () => {
  mockForge(preflight());
  await openAndPick();
  await act(async () => submit().click());
  const call = dispatchMock.mock.calls.find(([channel]) => channel === "repo:clone");
  expect(call?.[1]).not.toHaveProperty("newRoot");
});

it.each([true, false])("creates a fork with default branch only set to %s", async (only) => {
  mockForge(preflight());
  await openAndPick();
  await act(async () => card("Your fork").click());
  const scope = container.querySelector<HTMLInputElement>("#clone-from-hint input")!;
  expect(scope.checked).toBe(true);
  if (!only) await act(async () => scope.click());
  await act(async () => submit().click());
  expect(dispatchMock).toHaveBeenCalledWith("repo:fork", expect.objectContaining({
    defaultBranchOnly: only
  }));
});

it("keeps the original as the default when no fork exists, and forks on request", async () => {
  mockForge(preflight());
  await openAndPick();

  expect(card("The original").getAttribute("aria-pressed")).toBe("true");
  expect(card("Your fork").textContent).toContain("will be created");
  expect(submit().textContent).toBe("Clone repository");
  // The account row belongs to the fork, so it waits for it to be chosen —
  // hidden, but holding its line, so a switch to the fork moves nothing.
  const into = (): HTMLElement => container.querySelector(".clone-from__into")!;
  expect(into().classList.contains("is-held")).toBe(true);
  expect(into().getAttribute("aria-hidden")).toBe("true");
  expect(into().hasAttribute("inert")).toBe(true);

  await act(async () => card("Your fork").click());
  expect(submit().textContent).toBe("Fork & clone");
  expect(into().classList.contains("is-held")).toBe(false);
  expect(into().hasAttribute("aria-hidden")).toBe(false);
  expect(into().hasAttribute("inert")).toBe(false);
  expect(into().textContent).toContain("lumen-co");

  await act(async () => card("The original").click());
  await act(async () => submit().click());
  expect(dispatchMock).toHaveBeenCalledWith("repo:clone", expect.objectContaining({
    nameWithOwner: "octo-labs/sparkline",
    parentPath: "/src/github"
  }));
  expect(dispatchMock.mock.calls.some(([channel]) => channel === "repo:fork")).toBe(false);
});

it("reveals a fork that is already checked out instead of cloning it again", async () => {
  mockForge(preflight({ ...fork, localPaths: ["/src/github/sparkline"] }));
  const onReveal = vi.fn();
  await openAndPick(onReveal);

  expect(submit().textContent).toBe("Reveal checkout");
  expect(container.querySelector("#clone-destination")).toBeNull();
  await act(async () => submit().click());
  expect(onReveal).toHaveBeenCalledWith("/src/github/sparkline");
});

it("offers no pair for a repository you own", async () => {
  mockForge(preflight());
  dispatchMock.mockImplementation(((base) => (channel: string, ...rest: unknown[]) => {
    if (channel === "repo:checkCloneSource") {
      return Promise.resolve(ok({ ...source, owner: "riverbend", nameWithOwner: "riverbend/sparkline" }));
    }
    return base(channel, ...rest);
  })(dispatchMock.getMockImplementation()!));
  await openAndPick();

  expect(container.querySelector(".clone-from")).toBeNull();
  expect(submit().textContent).toBe("Clone repository");
});

it("keeps an explicit fork pick when the forge then refuses it, rather than cloning the original", async () => {
  mockForge(preflight());
  let answer!: (value: unknown) => void;
  dispatchMock.mockImplementation(((base) => (channel: string, ...rest: unknown[]) => {
    if (channel === "repo:forkPreflight") {
      return new Promise((resolve) => { answer = resolve; });
    }
    return base(channel, ...rest);
  })(dispatchMock.getMockImplementation()!));
  await openAndPick();

  await act(async () => card("Your fork").click());
  const refused: ForkPreflight = {
    ...preflight(),
    blocked: {
      code: "forking_disabled",
      message: "riverbend/sparkline already exists and is not a fork of octo-labs/sparkline."
    }
  };
  await act(async () => answer(ok(refused)));

  expect(card("Your fork").getAttribute("aria-pressed")).toBe("true");
  expect(card("Your fork").textContent).toContain("already exists and is not a fork");
  expect(submit().textContent).not.toBe("Clone repository");
  expect(submit().disabled).toBe(true);
});

it("offers no pair when the account lookup fails", async () => {
  mockForge(preflight());
  dispatchMock.mockImplementation(((base) => (channel: string, ...rest: unknown[]) => {
    if (channel === "repo:forkTargets") {
      return Promise.resolve({ ok: false, error: { kind: "remote", code: "x", message: "gh: not logged in" } });
    }
    return base(channel, ...rest);
  })(dispatchMock.getMockImplementation()!));
  await openAndPick();

  expect(container.querySelector(".clone-from")).toBeNull();
  expect(submit().textContent).toBe("Clone repository");
});

// ── Upstream when the picked repository is itself a fork ────────────────────
// design/Upstream When Cloning a Fork - UX Review.dc.html, 2a and 3.

const parentRef = { nameWithOwner: "octo-labs/sparkline", url: "https://github.com/octo-labs/sparkline" };
const yourFork: CloneRepository = { ...fork, parent: parentRef };

/** The forge as `mockForge` answers it, except for what the exact-name check
 *  says the picked repository is, and which accounts a fork could land in. */
function mockPick(
  picked: (call: number) => CloneRepository,
  targets = [
    { login: "riverbend", kind: "user", host: "github" },
    { login: "lumen-co", kind: "organization", host: "github" }
  ]
): void {
  mockForge(preflight());
  let checks = 0;
  dispatchMock.mockImplementation(((base) => (channel: string, ...rest: unknown[]) => {
    if (channel === "repo:checkCloneSource") return Promise.resolve(ok(picked(checks++)));
    if (channel === "repo:forkTargets") return Promise.resolve(ok(targets));
    return base(channel, ...rest);
  })(dispatchMock.getMockImplementation()!));
}

const upstreamOption = (): HTMLInputElement | null =>
  container.querySelector<HTMLInputElement>(".fork-option input[type=checkbox]");
const willCreate = (): string =>
  container.querySelector("#clone-destination-choice")?.textContent ?? "";

it("keeps your fork's parent as upstream unless you opt out", async () => {
  mockPick(() => yourFork);
  await openAndPick();

  // Your own fork: no Clone from pair, just the option row.
  expect(container.querySelector(".clone-from")).toBeNull();
  expect(upstreamOption()?.checked).toBe(true);
  expect(container.querySelector(".fork-option")?.textContent).toContain(
    "Add upstream → octo-labs/sparkline"
  );
  expect(willCreate()).toContain("upstream octo-labs/sparkline");

  await act(async () => submit().click());
  expect(dispatchMock).toHaveBeenCalledWith("repo:clone", expect.objectContaining({
    nameWithOwner: "riverbend/sparkline",
    upstream: "octo-labs/sparkline"
  }));
});

it("sends no upstream once the option is cleared", async () => {
  mockPick(() => yourFork);
  await openAndPick();

  await act(async () => upstreamOption()!.click());
  expect(willCreate()).not.toContain("upstream");

  await act(async () => submit().click());
  const request = dispatchMock.mock.calls.find(([channel]) => channel === "repo:clone")?.[1];
  expect(request).toMatchObject({ nameWithOwner: "riverbend/sparkline" });
  expect(request).not.toHaveProperty("upstream");
});

it("asks which repository upstream is for a fork of a fork, the parent first", async () => {
  mockPick(() => ({
    ...fork,
    parent: { nameWithOwner: "lumen-co/sparkline", url: "https://github.com/lumen-co/sparkline" },
    root: parentRef
  }));
  await openAndPick();

  const radios = [...container.querySelectorAll<HTMLInputElement>("input[name=clone-upstream]")];
  expect(radios.map((radio) => radio.closest("label")?.querySelector("strong")?.textContent)).toEqual([
    "lumen-co/sparkline",
    "octo-labs/sparkline"
  ]);
  expect(radios[0]?.checked).toBe(true);
  expect(willCreate()).toContain("upstream lumen-co/sparkline");

  await act(async () => radios[1]!.click());
  expect(willCreate()).toContain("upstream octo-labs/sparkline");
  await act(async () => submit().click());
  expect(dispatchMock).toHaveBeenCalledWith("repo:clone", expect.objectContaining({
    upstream: "octo-labs/sparkline"
  }));
});

it("reads the lineage once more for a search row, and waits for it before cloning", async () => {
  // A search row carries no parent, and with no other account to fork into
  // there is no preflight to supply one. The exact-name check is refused
  // here, so the row picked is the search row.
  mockForge(preflight());
  let lookup!: (value: unknown) => void;
  let checks = 0;
  dispatchMock.mockImplementation(((base) => (channel: string, ...rest: unknown[]) => {
    if (channel === "repo:checkCloneSource") {
      return checks++ === 0
        ? Promise.resolve({ ok: false, error: { kind: "remote", code: "repository_not_found", message: "not found" } })
        : new Promise((resolve) => { lookup = resolve; });
    }
    if (channel === "repo:searchCloneSources") return Promise.resolve(ok({ repositories: [fork], skipped: [] }));
    if (channel === "repo:forkTargets") {
      return Promise.resolve(ok([{ login: "riverbend", kind: "user", host: "github" }]));
    }
    return base(channel, ...rest);
  })(dispatchMock.getMockImplementation()!));
  await openAndPick();

  // Not known yet: Clone waits rather than sending no upstream.
  expect(checks).toBe(2);
  // Only the drawn exact-name check asks about your forks; the lineage
  // lookup Clone waits on does not, so it never waits on them either.
  const checkRequests = dispatchMock.mock.calls
    .filter(([channel]) => channel === "repo:checkCloneSource")
    .map(([, req]) => (req as { viewerForks?: boolean }).viewerForks);
  expect(checkRequests).toEqual([true, undefined]);
  expect(upstreamOption()).toBeNull();
  expect(submit().disabled).toBe(true);
  await act(async () => submit().click());
  expect(dispatchMock.mock.calls.some(([channel]) => channel === "repo:clone")).toBe(false);

  await act(async () => lookup(ok(yourFork)));
  expect(dispatchMock.mock.calls.some(([channel]) => channel === "repo:forkPreflight")).toBe(false);
  expect(upstreamOption()?.checked).toBe(true);
  expect(submit().disabled).toBe(false);
  await act(async () => submit().click());
  expect(dispatchMock).toHaveBeenCalledWith("repo:clone", expect.objectContaining({
    upstream: "octo-labs/sparkline"
  }));
});

/** The search row `fork` comes back as, with the exact-name check refused so
 *  the search row is the one picked; the lineage lookup waits for `lookup`. */
function mockSearchPick(row: CloneRepository): { lookups: () => number; answer: (value: unknown) => void } {
  mockForge(preflight());
  let lookup: (value: unknown) => void = () => undefined;
  let checks = 0;
  dispatchMock.mockImplementation(((base) => (channel: string, ...rest: unknown[]) => {
    if (channel === "repo:checkCloneSource") {
      return checks++ === 0
        ? Promise.resolve({ ok: false, error: { kind: "remote", code: "repository_not_found", message: "not found" } })
        : new Promise((resolve) => { lookup = resolve; });
    }
    if (channel === "repo:searchCloneSources") return Promise.resolve(ok({ repositories: [row], skipped: [] }));
    if (channel === "repo:forkTargets") {
      return Promise.resolve(ok([{ login: "riverbend", kind: "user", host: "github" }]));
    }
    return base(channel, ...rest);
  })(dispatchMock.getMockImplementation()!));
  return { lookups: () => checks - 1, answer: (value) => lookup(value) };
}

it("draws the upstream row at the pick when the search row says it is a fork", async () => {
  // Inserting it when the lineage landed pushed Clone with and Check out to
  // down 66px about a second after the pick. Now the answer fills it in.
  const search = mockSearchPick({ ...fork, isFork: true });
  await openAndPick();

  const row = container.querySelector(".fork-option");
  expect(row?.textContent).toContain("Add upstream → checking…");
  expect(upstreamOption()?.checked).toBe(true);
  // Still not known: Clone waits rather than sending no upstream.
  expect(submit().disabled).toBe(true);

  await act(async () => search.answer(ok(yourFork)));
  expect(container.querySelector(".fork-option")).toBe(row);
  expect(row?.textContent).toContain("Add upstream → octo-labs/sparkline");
  expect(row?.querySelector(".is-pending")).toBeNull();
  expect(submit().disabled).toBe(false);
});

it("asks nothing more about a search row that says it is not a fork", async () => {
  const search = mockSearchPick({ ...fork, isFork: false });
  await openAndPick();

  expect(search.lookups()).toBe(0);
  expect(upstreamOption()).toBeNull();
  expect(submit().disabled).toBe(false);
});

it("asks for your accounts while you type, so the pair is drawn with the pick", async () => {
  mockForge(preflight());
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
  const targets = () => dispatchMock.mock.calls.filter(([channel]) => channel === "repo:forkTargets");
  // Never on open.
  expect(targets()).toHaveLength(0);

  const input = container.querySelector<HTMLInputElement>("#clone-source")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!
      .set!.call(input, "octo-labs/sparkline");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await advance(300);
  expect(targets()).toEqual([["repo:forkTargets", { host: "github", hostname: "github.com" }]]);

  await act(async () => {
    container.querySelector<HTMLButtonElement>(".clone-source-row")!.click();
  });
  // The pick reuses that answer: the pair is there in the same frame, and the
  // forge was not asked again.
  expect(container.querySelector(".clone-from")).not.toBeNull();
  expect(targets()).toHaveLength(1);
});

it("keeps an accounts lookup in flight when the query is edited away and back", async () => {
  mockForge(preflight());
  let answer!: (value: unknown) => void;
  dispatchMock.mockImplementation(((base) => (channel: string, ...rest: unknown[]) =>
    channel === "repo:forkTargets"
      ? new Promise((resolve) => { answer = resolve; })
      : base(channel, ...rest)
  )(dispatchMock.getMockImplementation()!));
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
  const type = async (value: string) => {
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!
        .set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await advance(300);
  };
  const targets = () => dispatchMock.mock.calls.filter(([channel]) => channel === "repo:forkTargets");

  await type("octo-labs/sparkline");
  await type("");
  await type("octo-labs/sparkline");
  expect(targets()).toHaveLength(1);

  // The answer that lands after the edits still counts for the pick.
  await act(async () => answer(ok([
    { login: "riverbend", kind: "user", host: "github" }
  ])));
  await act(async () => {
    container.querySelector<HTMLButtonElement>(".clone-source-row")!.click();
  });
  expect(container.querySelector(".clone-from")).not.toBeNull();
  expect(targets()).toHaveLength(1);
});

it("takes the exact-name check as the answer, and asks nothing more", async () => {
  mockPick(() => ({ ...fork }), [{ login: "riverbend", kind: "user", host: "github" }]);
  await openAndPick();

  expect(
    dispatchMock.mock.calls.filter(([channel]) => channel === "repo:checkCloneSource")
  ).toHaveLength(1);
  expect(upstreamOption()).toBeNull();
  expect(submit().disabled).toBe(false);
});

it("shows the checkout instead of retrying when only the upstream remote failed", async () => {
  mockPick(() => yourFork);
  const cloned = {
    id: "r1", name: "sparkline", path: "/src/github/sparkline", profileId: "p",
    pinned: false, worktrees: [],
    upstreamFailure: "Cloned to /src/github/sparkline, but couldn't add octo-labs/sparkline as a remote: locked. Add it from Refs → Remotes."
  };
  dispatchMock.mockImplementation(((base) => (channel: string, ...rest: unknown[]) =>
    channel === "repo:clone" ? Promise.resolve(ok(cloned)) : base(channel, ...rest)
  )(dispatchMock.getMockImplementation()!));
  const onCloned = vi.fn();
  await act(async () => root.render(
    <CloneRepoDialog
      profile={{
        id: "p", name: "Test", email: "test@example.com", mono: "T",
        roots: ["/src"], onboardingCompleted: true, showInMenu: true
      }}
      onCloned={onCloned}
      onReveal={() => undefined}
      onClose={() => undefined}
    />
  ));
  const input = container.querySelector<HTMLInputElement>("#clone-source")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!
      .set!.call(input, "riverbend/sparkline");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await advance(300);
  await act(async () => {
    container.querySelector<HTMLButtonElement>(".clone-source-row")!.click();
  });
  await advance(0);

  await act(async () => submit().click());
  expect(onCloned).not.toHaveBeenCalled();
  expect(container.querySelector(".clone-submit-error")?.textContent).toContain(
    "couldn't add octo-labs/sparkline as a remote"
  );
  expect(submit().textContent).toBe("Show repository");
  expect(submit().disabled).toBe(false);

  await act(async () => submit().click());
  expect(onCloned).toHaveBeenCalledWith(cloned);
  expect(dispatchMock.mock.calls.filter(([channel]) => channel === "repo:clone")).toHaveLength(1);
});

// The failure card is the body's last child and the button that failed is in
// the footer, so with the destination list open the card landed below the fold
// and a failed clone looked like nothing had happened. Whatever failed, and
// however many times in a row, the card that answers it is scrolled to.
it("every failed submit scrolls its error card into view", async () => {
  const failures = {
    generic: () => err({ code: "git_failed", message: "fatal: repository not found" }),
    ssh: () => err({
      code: "git_failed",
      message: "Host key verification failed.\nfatal: Could not read from remote repository."
    })
  };
  const scrolled: Element[] = [];
  const original = Object.getOwnPropertyDescriptor(Element.prototype, "scrollIntoView");
  Object.defineProperty(Element.prototype, "scrollIntoView", {
    configurable: true,
    value(this: Element) { scrolled.push(this); }
  });
  try {
    await fc.assert(fc.asyncProperty(
      fc.array(fc.constantFrom("generic", "ssh" as const), { minLength: 1, maxLength: 3 }),
      fc.boolean(),
      async (kinds, endsWithUpstreamFailure) => {
        await act(async () => root.unmount());
        vi.clearAllTimers();
        root = createRoot(container);
        vi.resetAllMocks();
        subscribeMock.mockImplementation(() => () => undefined);
        (window as unknown as { pwrgit: { platform: string } }).pwrgit = { platform: "darwin" };
        mockForge(preflight());
        const answers: (() => unknown)[] = kinds.map((kind) => failures[kind]);
        if (endsWithUpstreamFailure) {
          answers.push(() => ok({
            id: "r1", name: "sparkline", path: "/src/github/sparkline", profileId: "p",
            pinned: false, worktrees: [],
            upstreamFailure: "Cloned, but couldn't add octo-labs/sparkline as a remote."
          }));
        }
        const base = dispatchMock.getMockImplementation()!;
        let next = 0;
        dispatchMock.mockImplementation((channel: string, ...rest: unknown[]) =>
          channel === "repo:clone"
            ? Promise.resolve(answers[next++]!())
            : channel === "forge:inspectSshHost"
              ? Promise.resolve(err({ code: "unknown", message: "Custom SSH commands require terminal verification." }))
              : base(channel, ...rest)
        );
        await openAndPick();
        for (const _ of answers) {
          scrolled.length = 0;
          await act(async () => submit().click());
          const card = container.querySelector(".clone-submit-error");
          expect(card).not.toBeNull();
          expect(scrolled.at(-1)).toBe(card);
        }
        expect(next).toBe(answers.length);
      }
    ), { numRuns: 12 });
  } finally {
    if (original === undefined) delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView;
    else Object.defineProperty(Element.prototype, "scrollIntoView", original);
  }
});

// design/SSH First Connection - UX Review.dc.html, 2c. After `Host key
// verification failed`, the card checks the key on open and the FOOTER button
// becomes the answer: green "Trust & clone" for a key GitHub publishes,
// "Replace key & clone" for a published rotation, "Clone over HTTPS" for a key
// that must not be trusted. The old card opened red with a forensic "Inspect
// host key", and the footer kept offering a "Clone repository" that failed
// the same way again.
describe("the SSH card's footer button", () => {
  const PROPOSAL = {
    id: "proposal", hostname: "github.com", port: 22, algorithm: "ssh-ed25519",
    fingerprint: "SHA256:contrived", sourceUrl: "https://api.github.com/meta", message: "",
    previous: [] as { algorithm: string; fingerprint: string }[],
    keyExchange: { algorithm: "mlkem768x25519-sha256", postQuantum: true, clientSupportsPostQuantum: true }
  };
  async function failOnce(
    gitMessage: string,
    proposal: Partial<typeof PROPOSAL> & { verification: string; canTrust: boolean }
  ): Promise<{ clones: () => unknown[][] }> {
    await act(async () => root.unmount());
    vi.clearAllTimers();
    root = createRoot(container);
    vi.resetAllMocks();
    subscribeMock.mockImplementation(() => () => undefined);
    (window as unknown as { pwrgit: { platform: string } }).pwrgit = { platform: "darwin" };
    mockForge(preflight());
    const base = dispatchMock.getMockImplementation()!;
    let clones = 0;
    dispatchMock.mockImplementation((channel: string, ...rest: unknown[]) => {
      if (channel === "repo:clone") {
        clones += 1;
        return clones === 1 ? Promise.resolve(err({ code: "git_failed", message: gitMessage })) : new Promise(() => undefined);
      }
      if (channel === "forge:inspectSshHost") return Promise.resolve(ok({ ...PROPOSAL, ...proposal }));
      if (channel === "forge:trustSshHost") return Promise.resolve(ok(null));
      return base(channel, ...rest);
    });
    await openAndPick();
    // Let the pick's own focus move (one frame) land first, as it does
    // long before a person reaches the button.
    await advance(50);
    // A real click focuses the button; the clone then disables it, which
    // drops focus to the page — where the card's answer picks it back up.
    await act(async () => { submit().focus(); submit().click(); submit().blur(); });
    return { clones: () => dispatchMock.mock.calls.filter(([channel]) => channel === "repo:clone") };
  }
  const card = (): Element => container.querySelector(".ssh-trust")!;

  it("is one green Trust & clone for a key GitHub publishes, and retries the clone after saving", async () => {
    const { clones } = await failOnce("Host key verification failed.", { verification: "published-match", canTrust: true });
    expect(card().querySelector(".ssh-trust__title")?.textContent).toBe("First connection to github.com");
    expect(card().textContent).toContain("Matches GitHub’s published key");
    expect(submit().textContent).toBe("Trust & clone");
    expect(submit().classList.contains("clone-dialog__submit--go")).toBe(true);
    expect(submit().disabled).toBe(false);
    // Focus lands on the next step, so Enter approves.
    expect(document.activeElement).toBe(submit());
    await act(async () => submit().click());
    expect(dispatchMock).toHaveBeenCalledWith("forge:trustSshHost", { proposalId: "proposal" });
    expect(clones()).toHaveLength(2);
    expect(clones()[1]![1]).toMatchObject({ protocol: "ssh" });
  });

  it("offers Replace key & clone for a rotation the forge publishes, and shows the key being replaced", async () => {
    await failOnce(
      "@@@ WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED! @@@\nHost key verification failed.",
      { verification: "changed-published", canTrust: true, previous: [{ algorithm: "ssh-rsa", fingerprint: "SHA256:old" }] }
    );
    expect(card().querySelector(".ssh-trust__title")?.textContent).toBe("github.com’s key has changed");
    expect(submit().textContent).toBe("Replace key & clone");
    expect(submit().classList.contains("clone-dialog__submit--go")).toBe(true);
  });

  // Review finding: Enter in the destination field re-ran the SSH clone that
  // had just failed, bypassing the card's answer.
  it("makes Enter in the destination field do what the footer button does", async () => {
    const { clones } = await failOnce("Host key verification failed.", { verification: "published-match", canTrust: true });
    const field = container.querySelector<HTMLInputElement>("#clone-destination")!;
    await act(async () => {
      field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(dispatchMock).toHaveBeenCalledWith("forge:trustSshHost", { proposalId: "proposal" });
    expect(clones()).toHaveLength(2);
  });

  it("turns into Clone over HTTPS for a key that must not be trusted, and that retry uses HTTPS", async () => {
    const { clones } = await failOnce("Host key verification failed.", { verification: "mismatch", canTrust: false });
    expect(card().classList.contains("ssh-trust--danger")).toBe(true);
    expect(submit().textContent).toBe("Clone over HTTPS");
    expect(submit().classList.contains("clone-dialog__submit--go")).toBe(false);
    await act(async () => submit().click());
    expect(dispatchMock).not.toHaveBeenCalledWith("forge:trustSshHost", expect.anything());
    expect(clones()[1]![1]).toMatchObject({ protocol: "https" });
  });
});

it("offers no upstream for a repository that is not a fork", async () => {
  mockPick(() => ({ ...fork, owner: "riverbend" }));
  await openAndPick();

  expect(upstreamOption()).toBeNull();
  expect(willCreate()).not.toContain("upstream");
});

const historyRow = (): HTMLElement => container.querySelector<HTMLElement>(".clone-history")!;
const historyBox = (): HTMLInputElement => historyRow().querySelector<HTMLInputElement>("input[type=checkbox]")!;
const choice = (label: string): HTMLButtonElement | undefined =>
  [...historyRow().querySelectorAll<HTMLButtonElement>(".clone-history__choice")].find((b) => b.textContent === label);
const customAmount = (): HTMLInputElement | null => historyRow().querySelector<HTMLInputElement>(".clone-history__custom input");
async function setValue(element: HTMLInputElement | HTMLSelectElement, value: string): Promise<void> {
  const proto = element instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  await act(async () => {
    Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(element, value);
    element.dispatchEvent(new Event(element instanceof HTMLSelectElement ? "change" : "input", { bubbles: true }));
  });
}

it("clones full history by default: the history row is off, shows no choices, and sends no limit", async () => {
  mockForge(preflight());
  await openAndPick();
  expect(historyBox().checked).toBe(false);
  expect(choice("1 year")).toBeUndefined();
  await act(async () => submit().click());
  const request = dispatchMock.mock.calls.find(([channel]) => channel === "repo:clone")?.[1];
  expect(request).not.toHaveProperty("history");
});

it("offers age and commit presets once on, with one year chosen, and sends the pick", async () => {
  mockForge(preflight());
  await openAndPick();
  await act(async () => historyBox().click());
  expect(
    [...historyRow().querySelectorAll(".clone-history__choice")].map((b) => b.textContent)
  ).toEqual(["90 days", "180 days", "1 year", "100 commits", "1,000 commits", "5,000 commits", "Custom…"]);
  expect(choice("1 year")!.getAttribute("aria-pressed")).toBe("true");
  // No free-form field until Custom is picked.
  expect(customAmount()).toBeNull();

  await act(async () => choice("1,000 commits")!.click());
  expect(choice("1,000 commits")!.getAttribute("aria-pressed")).toBe("true");
  expect(historyRow().textContent).toContain("Each branch and tag keeps the latest 1,000 commits");
  await act(async () => submit().click());
  expect(dispatchMock).toHaveBeenCalledWith("repo:clone", expect.objectContaining({
    nameWithOwner: "octo-labs/sparkline",
    history: { kind: "commits", commits: 1000 }
  }));
});

it("shows a compact amount and unit only for Custom, and blocks Clone until it is valid", async () => {
  mockForge(preflight());
  await openAndPick();
  await act(async () => historyBox().click());
  await act(async () => choice("Custom…")!.click());
  expect(choice("Custom…")).toBeUndefined();
  expect(customAmount()).not.toBeNull();
  expect(submit().disabled).toBe(true);
  expect(historyRow().textContent).toContain("Enter a number of commits.");

  await setValue(customAmount()!, "0");
  expect(submit().disabled).toBe(true);
  await setValue(customAmount()!, "45");
  await setValue(historyRow().querySelector("select")!, "days");
  expect(submit().disabled).toBe(false);
  await act(async () => submit().click());
  expect(dispatchMock).toHaveBeenCalledWith("repo:clone", expect.objectContaining({
    history: { kind: "days", days: 45 }
  }));
});

it("does not offer recent history only while cloning your fork, and never sends it to repo:fork", async () => {
  mockForge(preflight(fork));
  await openAndPick();
  expect(card("Your fork").getAttribute("aria-pressed")).toBe("true");
  expect(historyBox().disabled).toBe(true);
  expect(historyRow().textContent).toContain("Not available when cloning your fork");
  await act(async () => submit().click());
  const request = dispatchMock.mock.calls.find(([channel]) => channel === "repo:fork")?.[1];
  expect(request).not.toHaveProperty("history");
});

it("searches the latest CLI inventory even when discovery finishes after the dialog opens", async () => {
  mockForge(preflight());
  const base = dispatchMock.getMockImplementation()!;
  const catalog = (hosts: string[]) => ok({
    owners: [],
    forges: [{ kind: "gitlab", cli: "glab", installed: true, loggedIn: true,
      hosts: hosts.map((host) => ({ host, enabled: true, loggedIn: true })) }]
  });
  const initial = ["gitlab.com", "studio.example"];
  let hosts = initial;
  dispatchMock.mockImplementation((channel: string, ...args: unknown[]) =>
    channel === "repo:cloneCatalog" ? Promise.resolve(catalog(hosts)) : base(channel, ...args));
  await openDialog();
  const input = container.querySelector<HTMLInputElement>("#clone-source")!;
  await setValue(input, "glider");
  const settle = () => advance(300);
  await settle();
  const searches = () => dispatchMock.mock.calls.filter(([channel]) => channel === "repo:searchCloneSources");
  expect(searches()).toHaveLength(1);

  const publish = async (next: string[]) => {
    hosts = next;
    await act(async () => {
      for (const [channel, listener] of subscribeMock.mock.calls) {
        if (channel === "forge:statusChanged") listener({ forges: catalog(hosts).value.forges });
      }
    });
    await settle();
  };
  await publish([...initial, "lab.example"]);
  const scope = container.querySelector<HTMLSelectElement>(".clone-search-scope select")!;
  // The scopes only: the Settings → Forges group after them is held by
  // clone-scope-settings.property.test.tsx.
  expect(
    [...scope.options].filter((option) => option.parentElement === scope).map((option) => option.value)
  ).toEqual(["", ...hosts]);
  expect(searches()).toHaveLength(2);
  await setValue(scope, "lab.example");
  await settle();
  expect(searches().at(-1)?.[1]).toMatchObject({ host: "gitlab", hostname: "lab.example" });
  await publish(initial);
  expect(searches()).toHaveLength(3);
  expect(scope.value).toBe("lab.example");
});

// ── Search results hold still ─────────────────────────────────────────────
// Two instances, so a bare slug searches both and the list can hold the same
// owner/name twice. Every search answer is held until the test releases it.
const LAB_HOST = "github.northwind-labs.net";
function mockTwoInstances(): { answer: (rows: CloneRepository[]) => Promise<void>; searches: () => unknown[] } {
  mockForge(preflight());
  const base = dispatchMock.getMockImplementation()!;
  const held: ((value: unknown) => void)[] = [];
  dispatchMock.mockImplementation((channel: string, ...args: unknown[]) => {
    if (channel === "repo:cloneCatalog") {
      return Promise.resolve(ok({ owners: [], forges: [{
        kind: "github", cli: "gh", installed: true, loggedIn: true,
        hosts: [
          { host: "github.com", enabled: true, loggedIn: true },
          { host: LAB_HOST, enabled: true, loggedIn: true },
          { host: "github.quarry.example", enabled: true, loggedIn: false }
        ]
      }] }));
    }
    if (channel === "repo:searchCloneSources") return new Promise((resolve) => held.push(resolve));
    return base(channel, ...args);
  });
  return {
    answer: async (rows) => {
      await advance(300);
      await act(async () => { for (const resolve of held.splice(0)) resolve(ok({ repositories: rows, skipped: [] })); });
    },
    searches: () => dispatchMock.mock.calls.filter(([channel]) => channel === "repo:searchCloneSources").map(([, r]) => r)
  };
}
const row = (nameWithOwner: string, hostname: string): CloneRepository => ({
  ...source,
  name: nameWithOwner.split("/")[1]!,
  owner: nameWithOwner.split("/")[0]!,
  nameWithOwner,
  hostname,
  sshUrl: `git@${hostname}:${nameWithOwner}.git`,
  httpsUrl: `https://${hostname}/${nameWithOwner}.git`
});
const listed = (): string[] =>
  [...container.querySelectorAll<HTMLElement>(".clone-source-row")].map((r) =>
    `${r.querySelector(".clone-source-row__copy strong")?.textContent}@${r.querySelector(".clone-source-row__host")?.textContent}`);

it("lists every instance before anything is typed, the skipped ones with the reason", async () => {
  mockTwoInstances();
  await openDialog();
  const preview = container.querySelector<HTMLElement>(".clone-scope-preview")!;
  expect(preview.querySelector(".clone-scope-preview__lead")?.textContent).toBe("Searches 2 signed-in instances");
  expect([...preview.querySelectorAll(".clone-instance.is-searched")].map((n) => n.textContent))
    .toEqual(["GitHubgithub.com", `GitHub${LAB_HOST}`]);
  expect([...preview.querySelectorAll(".clone-instance:not(.is-searched)")].map((n) => n.textContent))
    .toEqual(["GitHubgithub.quarry.example · signed out"]);
  const scope = container.querySelector<HTMLSelectElement>("[data-clone-scope]")!;
  await setValue(scope, LAB_HOST);
  expect(preview.querySelector(".clone-scope-preview__lead")?.textContent).toBe(`Searches ${LAB_HOST} only`);
  expect([...preview.querySelectorAll(".clone-instance.is-searched")].map((n) => n.textContent))
    .toEqual([`GitHub${LAB_HOST}`]);
});

it("keeps the last rows, in their order, while the next search runs", async () => {
  const forge = mockTwoInstances();
  await openDialog();
  const input = container.querySelector<HTMLInputElement>("#clone-source")!;
  await setValue(input, "kite");
  await forge.answer([row("paper/kite", "github.com"), row("paper/kite", LAB_HOST), row("glide/kite-docs", LAB_HOST)]);
  const first = listed();
  expect(first).toHaveLength(3);
  // "paper/kite" would rank the rows differently; they answered "kite".
  await setValue(input, "paper/kite");
  expect(listed()).toEqual(first);
  expect(container.querySelector(".clone-source-results")!.classList.contains("is-stale")).toBe(true);
  await forge.answer([row("paper/kite", LAB_HOST)]);
  expect(listed()).toEqual([`paper/kite@${LAB_HOST}`]);
  expect(container.querySelector(".clone-source-results")!.classList.contains("is-stale")).toBe(false);
});

it("a pick never reorders, drops, or relabels the rows it was picked from", async () => {
  const hosts = ["github.com", LAB_HOST];
  const slugs = ["paper/kite", "paper/kite-docs", "glide/kite"];
  await fc.assert(fc.asyncProperty(
    fc.uniqueArray(fc.tuple(fc.constantFrom(...slugs), fc.constantFrom(...hosts)), {
      minLength: 1, maxLength: 4, selector: ([slug, host]) => `${slug}@${host}`
    }),
    fc.nat(),
    fc.constantFrom("kite", "paper/kite"),
    async (rows, pickSeed, query) => {
      await act(async () => root.unmount());
      root = createRoot(container);
      vi.resetAllMocks();
      subscribeMock.mockImplementation(() => () => undefined);
      const forge = mockTwoInstances();
      await openDialog();
      await setValue(container.querySelector<HTMLInputElement>("#clone-source")!, query);
      await forge.answer(rows.map(([slug, host]) => row(slug, host)));
      const before = listed();
      const index = pickSeed % before.length;
      await act(async () => container.querySelectorAll<HTMLButtonElement>(".clone-source-row")[index]!.click());
      await advance(0);
      expect(listed()).toEqual(before);
      const picked = [...container.querySelectorAll(".clone-source-row")].findIndex((r) => r.classList.contains("is-picked"));
      expect(picked).toBe(index);
      expect(container.querySelector(".clone-input-host")?.textContent).toBe(before[index]!.split("@")[1]);
    }
  ), { numRuns: 15 });
});

// Tab out of the source field after a pick picked the same row again, which
// reset a "Clone from" choice the user had already made below it.
it("tabbing through the source field after a pick keeps the Clone from choice", async () => {
  mockForge(preflight());
  await openAndPick();
  expect(card("Your fork").getAttribute("aria-pressed")).toBe("false");
  await act(async () => card("Your fork").click());
  expect(card("Your fork").getAttribute("aria-pressed")).toBe("true");
  const input = container.querySelector<HTMLInputElement>("#clone-source")!;
  input.focus();
  await act(async () => {
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true }));
  });
  expect(card("Your fork").getAttribute("aria-pressed")).toBe("true");
  expect(document.activeElement?.id).toBe("clone-destination");
});

it("explains when a profile has no forges selected instead of asking to sign in to GitHub", async () => {
  dispatchMock.mockImplementation((channel: string) => {
    if (channel === "repo:cloneCatalog") {
      return Promise.resolve(ok({
        owners: [],
        forges: [
          { kind: "github", cli: "gh", installed: true, loggedIn: false, hosts: [] },
          { kind: "gitlab", cli: "glab", installed: true, loggedIn: false, hosts: [] }
        ]
      }));
    }
    if (channel === "repo:cloneDestinations") {
      return Promise.resolve(ok([{ path: "/src/northwind", root: "/src", relativePath: "northwind", repoCount: 0 }]));
    }
    if (channel === "forge:hosts") return Promise.resolve(ok({ hosts: [], overrides: {} }));
    return Promise.resolve(ok(null));
  });
  await act(async () => {
    root.render(
      <CloneRepoDialog
        profile={{
          id: "northwind",
          name: "Northwind",
          email: "dev@northwind-labs.net",
          mono: "N",
          roots: ["/src/northwind"],
          forgeHosts: [],
          onboardingCompleted: true,
          showInMenu: true
        }}
        onCloned={() => undefined}
        onReveal={() => undefined}
        onClose={() => undefined}
      />
    );
  });
  await advance(0);
  expect(container.querySelector(".clone-empty")?.textContent).toContain(
    "No forges are enabled for this profile"
  );
});

it("names the GitLab CLI when a GitLab-only profile's self-managed instance is signed out", async () => {
  dispatchMock.mockImplementation((channel: string) => {
    if (channel === "repo:cloneCatalog") {
      return Promise.resolve(ok({
        owners: [],
        forges: [
          { kind: "github", cli: "gh", installed: true, loggedIn: false, hosts: [] },
          {
            kind: "gitlab",
            cli: "glab",
            installed: true,
            loggedIn: false,
            hosts: [{ host: "gitlab.northwind-labs.net", enabled: true, loggedIn: false }]
          }
        ]
      }));
    }
    if (channel === "repo:cloneDestinations") {
      return Promise.resolve(ok([{ path: "/src/northwind", root: "/src", relativePath: "northwind", repoCount: 0 }]));
    }
    if (channel === "forge:hosts") return Promise.resolve(ok({ hosts: [], overrides: {} }));
    return Promise.resolve(ok(null));
  });
  await act(async () => {
    root.render(
      <CloneRepoDialog
        profile={{
          id: "northwind",
          name: "Northwind",
          email: "dev@northwind-labs.net",
          mono: "N",
          roots: ["/src/northwind"],
          forgeHosts: ["gitlab.northwind-labs.net"],
          onboardingCompleted: true,
          showInMenu: true
        }}
        onCloned={() => undefined}
        onReveal={() => undefined}
        onClose={() => undefined}
      />
    );
  });
  await advance(0);
  expect(container.querySelector(".clone-scope-preview__hint")?.textContent).toContain("GitLab CLI");
  expect(container.querySelector(".clone-scope-preview__hint")?.textContent).not.toContain("GitHub CLI");
});

it("does not resolve a bare owner/name to github.com when a profile restricts forgeHosts to empty", async () => {
  dispatchMock.mockImplementation((channel: string) => {
    if (channel === "repo:cloneCatalog") {
      return Promise.resolve(ok({
        owners: [],
        forges: [
          { kind: "github", cli: "gh", installed: true, loggedIn: false, hosts: [] },
          { kind: "gitlab", cli: "glab", installed: true, loggedIn: false, hosts: [] }
        ]
      }));
    }
    if (channel === "repo:cloneDestinations") {
      return Promise.resolve(ok([{ path: "/src/northwind", root: "/src", relativePath: "northwind", repoCount: 0 }]));
    }
    if (channel === "forge:hosts") return Promise.resolve(ok({ hosts: [], overrides: {} }));
    return Promise.resolve(ok(null));
  });
  await act(async () => {
    root.render(
      <CloneRepoDialog
        profile={{
          id: "northwind",
          name: "Northwind",
          email: "dev@northwind-labs.net",
          mono: "N",
          roots: ["/src/northwind"],
          forgeHosts: [],
          onboardingCompleted: true,
          showInMenu: true
        }}
        onCloned={() => undefined}
        onReveal={() => undefined}
        onClose={() => undefined}
      />
    );
  });
  await advance(0);
  await setValue(container.querySelector<HTMLInputElement>("#clone-source")!, "tools/iris");
  await advance(300);
  expect(dispatchMock).not.toHaveBeenCalledWith("repo:checkCloneSource", expect.anything());
  expect(container.querySelectorAll(".clone-source-row")).toHaveLength(0);
});

it("resolves a bare owner/name to the sole signed-out self-hosted instance instead of SaaS", async () => {
  dispatchMock.mockImplementation((channel: string) => {
    if (channel === "repo:cloneCatalog") {
      return Promise.resolve(ok({
        owners: [],
        forges: [
          { kind: "github", cli: "gh", installed: true, loggedIn: false, hosts: [] },
          {
            kind: "gitlab",
            cli: "glab",
            installed: true,
            loggedIn: false,
            hosts: [{ host: "gitlab.northwind-labs.net", enabled: true, loggedIn: false }]
          }
        ]
      }));
    }
    if (channel === "repo:cloneDestinations") {
      return Promise.resolve(ok([{ path: "/src/northwind", root: "/src", relativePath: "northwind", repoCount: 0 }]));
    }
    if (channel === "forge:hosts") {
      return Promise.resolve(ok({ hosts: [], overrides: { "gitlab.northwind-labs.net": "gitlab" } }));
    }
    if (channel === "repo:checkCloneSource") {
      return Promise.resolve({
        ok: false,
        error: { kind: "remote", code: "forge_login_required", message: "Sign in with glab" }
      });
    }
    return Promise.resolve(ok(null));
  });
  await act(async () => {
    root.render(
      <CloneRepoDialog
        profile={{
          id: "northwind",
          name: "Northwind",
          email: "dev@northwind-labs.net",
          mono: "N",
          roots: ["/src/northwind"],
          forgeHosts: ["gitlab.northwind-labs.net"],
          onboardingCompleted: true,
          showInMenu: true
        }}
        onCloned={() => undefined}
        onReveal={() => undefined}
        onClose={() => undefined}
      />
    );
  });
  await advance(0);
  await setValue(container.querySelector<HTMLInputElement>("#clone-source")!, "platform/tools/iris");
  await advance(300);
  expect(dispatchMock).toHaveBeenCalledWith("repo:checkCloneSource", {
    profileId: "northwind",
    nameWithOwner: "platform/tools/iris",
    host: "gitlab",
    hostname: "gitlab.northwind-labs.net",
    viewerForks: true
  });
  expect(container.querySelector(".clone-source-row__host")?.textContent).toBe("gitlab.northwind-labs.net");
});

it("auto-selects a pasted repository URL once confirmed so Clone repository is ready without clicking", async () => {
  mockForge(preflight());
  await openDialog();
  const input = container.querySelector<HTMLInputElement>("#clone-source")!;
  await setValue(input, "https://github.com/octo-labs/sparkline");
  await advance(300);

  const rowEl = container.querySelector<HTMLButtonElement>(".clone-source-row")!;
  expect(rowEl.classList.contains("is-picked")).toBe(true);
  expect(input.value).toBe("https://github.com/octo-labs/sparkline");
  expect(submit().disabled).toBe(false);

  await act(async () => submit().click());
  expect(dispatchMock).toHaveBeenCalledWith("repo:clone", expect.objectContaining({
    nameWithOwner: "octo-labs/sparkline",
    host: "github",
    hostname: "github.com"
  }));
});

it("moves an automatic pick with ArrowDown/ArrowUp across settled search results", async () => {
  const forge = mockTwoInstances();
  await openDialog();
  const input = container.querySelector<HTMLInputElement>("#clone-source")!;
  await setValue(input, "paper/kite");
  await forge.answer([row("paper/kite", "github.com"), row("paper/kite", LAB_HOST)]);

  const rows = () => [...container.querySelectorAll<HTMLButtonElement>(".clone-source-row")];
  expect(rows()[0]!.classList.contains("is-picked")).toBe(true);
  expect(container.querySelector(".clone-protocol small")?.textContent).toBe("git@github.com:paper/kite.git");

  await act(async () => {
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
  });
  expect(rows()[1]!.classList.contains("is-picked")).toBe(true);
  expect(container.querySelector(".clone-protocol small")?.textContent).toBe(`git@${LAB_HOST}:paper/kite.git`);
});

it("keeps stepping an automatic pick on a bare owner/name in a single-instance scope", async () => {
  mockForge(preflight());
  const base = dispatchMock.getMockImplementation()!;
  const docs = row("octo-labs/sparkline-docs", "github.com");
  const cli = row("octo-labs/sparkline-cli", "github.com");
  dispatchMock.mockImplementation((channel: string, req: unknown) => {
    if (channel === "repo:searchCloneSources") {
      return Promise.resolve(ok({ repositories: [docs, cli], skipped: [] }));
    }
    if (channel === "repo:checkCloneSource") {
      const slug = (req as { nameWithOwner: string }).nameWithOwner;
      if (slug === "octo-labs/sparkline") return Promise.resolve(ok(source));
      if (slug === docs.nameWithOwner) return Promise.resolve(ok(docs));
      return Promise.resolve(ok(cli));
    }
    return base(channel, req);
  });
  await openDialog();
  const input = container.querySelector<HTMLInputElement>("#clone-source")!;
  await setValue(input, "octo-labs/sparkline");
  await advance(300);

  const press = (key: string) => act(async () => {
    input.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
  });
  const pickedSlug = () =>
    container.querySelector(".clone-source-row.is-picked .clone-source-row__copy strong")?.textContent;

  expect(pickedSlug()).toBe("octo-labs/sparkline");
  await press("ArrowDown");
  expect(pickedSlug()).toBe("octo-labs/sparkline-cli");
  // Wait past the 300ms follow-up check debounce for sparkline-cli.
  await advance(300);
  await press("ArrowDown");
  expect(pickedSlug()).toBe("octo-labs/sparkline-docs");
  await press("ArrowUp");
  await press("ArrowUp");
  expect(pickedSlug()).toBe("octo-labs/sparkline");
});

it("debounces forkPreflight and forkTargets while stepping an automatic pick with arrows", async () => {
  const forge = mockTwoInstances();
  await openDialog();
  const input = container.querySelector<HTMLInputElement>("#clone-source")!;
  await setValue(input, "kite");
  await forge.answer([
    row("paper/kite", "github.com"),
    row("paper/kite-docs", LAB_HOST),
    row("glide/kite", "github.com")
  ]);

  const preflights = () => dispatchMock.mock.calls.filter(([channel]) => channel === "repo:forkPreflight");
  const targets = () => dispatchMock.mock.calls.filter(([channel]) => channel === "repo:forkTargets");
  // Stepping rapidly through rows must not fire preflight/targets per keypress.
  expect(preflights()).toHaveLength(0);
  expect(targets()).toHaveLength(0);
  await act(async () => {
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
  });
  await act(async () => {
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
  });
  expect(preflights()).toHaveLength(0);
  expect(targets()).toHaveLength(0);

  // Settling on the final row (paper/kite-docs on LAB_HOST) asks only for that
  // row's instance and repository — never for the intermediate rows.
  await advance(300);
  expect(targets()).toEqual([["repo:forkTargets", { host: "github", hostname: LAB_HOST }]]);
  await advance(300);
  expect(preflights()).toHaveLength(1);
  expect(preflights()[0]?.[1]).toMatchObject({ source: "paper/kite-docs", hostname: LAB_HOST });
});

it("keeps an active clone's auto-pick intact if forge status changes mid-clone", async () => {
  mockForge(preflight());
  let secondHost = false;
  const base = dispatchMock.getMockImplementation()!;
  dispatchMock.mockImplementation((channel: string, req: unknown) => {
    if (channel === "repo:cloneCatalog") {
      return Promise.resolve(ok({
        owners: [],
        forges: [{
          kind: "github", cli: "gh", installed: true, loggedIn: true,
          hosts: [
            { host: "github.com", enabled: true, loggedIn: true },
            ...(secondHost ? [{ host: LAB_HOST, enabled: true, loggedIn: true }] : [])
          ]
        }]
      }));
    }
    if (channel === "repo:searchCloneSources") {
      return Promise.resolve(ok({ repositories: [{ ...source, isFork: false }], skipped: [] }));
    }
    return base(channel, req);
  });
  await openDialog();
  const input = container.querySelector<HTMLInputElement>("#clone-source")!;
  await setValue(input, "sparkline");
  await advance(300);
  expect(submit().disabled).toBe(false);

  await act(async () => submit().click());
  expect(submit().textContent).toContain("Cloning");

  secondHost = true;
  await act(async () => {
    for (const [channel, listener] of subscribeMock.mock.calls) {
      if (channel === "forge:statusChanged") listener({});
    }
  });
  expect(container.querySelector(".clone-source-row.is-picked")).not.toBeNull();
});

it("does not flash or fire a spurious preflight when adding a trailing space after a settled query", async () => {
  const forge = mockTwoInstances();
  await openDialog();
  const input = container.querySelector<HTMLInputElement>("#clone-source")!;
  await setValue(input, "kite");
  await forge.answer([row("paper/kite", "github.com")]);
  // Let the initial auto-pick's forkTargets + forkPreflight settle first.
  await advance(300);
  await advance(300);
  const searchesBefore = forge.searches().length;
  const preflightsBefore = dispatchMock.mock.calls.filter(([c]) => c === "repo:forkPreflight").length;
  const checksBefore = dispatchMock.mock.calls.filter(([c]) => c === "repo:checkCloneSource").length;

  for (const next of ["kite ", "kite", "kite  ", "kite"]) {
    await setValue(input, next);
    expect(container.querySelector(".clone-source-results")!.classList.contains("is-stale")).toBe(false);
    await advance(300);
  }
  expect(forge.searches().length).toBe(searchesBefore);
  expect(dispatchMock.mock.calls.filter(([c]) => c === "repo:forkPreflight").length).toBe(preflightsBefore);
  expect(dispatchMock.mock.calls.filter(([c]) => c === "repo:checkCloneSource").length).toBe(checksBefore);
});

it("auto-picking and arrow-stepping search rows does not dispatch redundant checkCloneSource calls or re-sort", async () => {
  const forge = mockTwoInstances();
  await openDialog();
  const input = container.querySelector<HTMLInputElement>("#clone-source")!;
  const rows = [
    row("paper/kite", "github.com"),
    row("paper/kite-docs", LAB_HOST),
    row("glide/kite", "github.com"),
    row("glide/kite-ui", LAB_HOST)
  ];
  await setValue(input, "kite");
  await forge.answer(rows);
  await advance(300);
  await advance(300);

  const rankSpy = vi.spyOn(cloneDialog, "rankCloneRepositories");
  for (let i = 1; i < rows.length; i++) {
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
    });
    await advance(300);
  }
  expect(rankSpy).toHaveBeenCalledTimes(0);
  expect(dispatchMock.mock.calls.filter(([c]) => c === "repo:checkCloneSource")).toHaveLength(0);
  rankSpy.mockRestore();
});

// design/Clone Results You Can Tell Apart - UX Review.dc.html
describe("results you can tell apart", () => {
  const forked: CloneRepository = {
    ...source,
    viewerForks: [{ nameWithOwner: "lumen-co/sparkline-mine", url: "https://github.com/lumen-co/sparkline-mine" }]
  };

  function mockForkedSource(): void {
    mockForge(preflight());
    const base = dispatchMock.getMockImplementation()!;
    dispatchMock.mockImplementation((channel: string, req: unknown) => {
      if (channel === "repo:checkCloneSource") return Promise.resolve(ok(forked));
      if (channel === "shell:openExternal") return Promise.resolve(ok(null));
      return base(channel, req);
    });
  }

  const menuItem = (label: string): HTMLElement =>
    [...document.querySelectorAll<HTMLElement>('[role="menu"] [role^="menuitem"]')].find(
      (item) => item.textContent?.startsWith(label)
    )!;

  it("marks where you forked it, starts Fork into there, and asks about the fork's real name", async () => {
    mockForkedSource();
    await openAndPick();

    expect(container.querySelector(".clone-chip--fork")?.textContent).toBe("your fork · lumen-co");
    // Clone draws the forks, so its search asks for them; Fork… does not.
    expect(dispatchMock).toHaveBeenCalledWith("repo:searchCloneSources", expect.objectContaining({
      query: "octo-labs/sparkline",
      viewerForks: true
    }));
    const into = container.querySelector<HTMLSelectElement>("#clone-fork-into")!;
    expect(into.value).toBe("lumen-co");
    expect([...into.options].map((option) => option.textContent)).toEqual([
      "riverbend",
      "lumen-co · has fork"
    ]);
    expect(dispatchMock).toHaveBeenCalledWith("repo:forkPreflight", expect.objectContaining({
      source: "octo-labs/sparkline",
      targetOwner: "lumen-co",
      targetName: "sparkline-mine"
    }));
    // Choosing an account with no fork asks about the source's name again.
    await act(async () => {
      into.value = "riverbend";
      into.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await advance(0);
    const last = dispatchMock.mock.calls.filter(([channel]) => channel === "repo:forkPreflight").at(-1)?.[1];
    expect(last).toMatchObject({ targetOwner: "riverbend" });
    expect(last).not.toHaveProperty("targetName");
  });

  // A pick belongs to the source it was made for: the next row's own fork
  // must still lead its Fork into, or Fork would make a second one.
  it("starts Fork into at the next result's fork after an account was chosen for another", async () => {
    const other: CloneRepository = {
      ...source,
      name: "sparkline-two",
      nameWithOwner: "octo-labs/sparkline-two",
      sshUrl: "git@github.com:octo-labs/sparkline-two.git",
      httpsUrl: "https://github.com/octo-labs/sparkline-two.git",
      viewerForks: [{ nameWithOwner: "riverbend/sparkline-two", url: "https://github.com/riverbend/sparkline-two" }]
    };
    mockForge(preflight());
    const base = dispatchMock.getMockImplementation()!;
    dispatchMock.mockImplementation((channel: string, req: unknown) => {
      if (channel === "repo:searchCloneSources") return Promise.resolve(ok({ repositories: [other], skipped: [] }));
      return base(channel, req);
    });
    await openAndPick();
    const into = (): HTMLSelectElement => container.querySelector<HTMLSelectElement>("#clone-fork-into")!;
    expect(into().value).toBe("riverbend");
    await act(async () => {
      into().value = "lumen-co";
      into().dispatchEvent(new Event("change", { bubbles: true }));
    });
    await advance(0);
    expect(into().value).toBe("lumen-co");

    const row = [...container.querySelectorAll<HTMLButtonElement>(".clone-source-row")].find(
      (button) => button.textContent?.includes("sparkline-two")
    )!;
    await act(async () => row.click());
    await advance(0);
    await advance(0);
    expect(into().value).toBe("riverbend");
    const last = dispatchMock.mock.calls.filter(([channel]) => channel === "repo:forkPreflight").at(-1)?.[1];
    expect(last).toMatchObject({ source: "octo-labs/sparkline-two", targetOwner: "riverbend", targetName: "sparkline-two" });
  });

  it("opens a result, or your fork of it, from its menu and from its button", async () => {
    mockForkedSource();
    await openAndPick();
    const row = container.querySelector<HTMLButtonElement>(".clone-source-row")!;

    await act(async () => {
      row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 40, clientY: 60 }));
    });
    expect(document.querySelector('[role="menu"]')?.getAttribute("aria-label")).toBe("Actions for octo-labs/sparkline");
    await act(async () => menuItem("Open lumen-co/sparkline-mine").click());
    expect(dispatchMock).toHaveBeenCalledWith("shell:openExternal", { url: "https://github.com/lumen-co/sparkline-mine" });
    expect(document.querySelector('[role="menu"]')).toBeNull();

    const open = container.querySelector<HTMLButtonElement>(".clone-source-row__open")!;
    expect(open.getAttribute("aria-label")).toBe("Open on GitHub: octo-labs/sparkline");
    expect(open.tabIndex).toBe(-1);
    await act(async () => open.click());
    expect(dispatchMock).toHaveBeenCalledWith("shell:openExternal", { url: "https://github.com/octo-labs/sparkline" });

    // The keyboard reaches the same menu from the focused row.
    await act(async () => {
      row.dispatchEvent(new KeyboardEvent("keydown", { key: "F10", shiftKey: true, bubbles: true, cancelable: true }));
    });
    expect(menuItem("Open on GitHub")).toBeDefined();
  });
});
