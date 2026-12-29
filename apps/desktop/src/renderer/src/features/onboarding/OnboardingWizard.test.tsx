// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProposedFolder, Profile, Repo, RepoSearchResult } from "@pwrgit/shared";

const mocks = vi.hoisted(() => ({
  dispatch: vi.fn(),
  subscribe: vi.fn(() => () => undefined),
  useForgeStatuses: vi.fn()
}));

vi.mock("../../lib/pwrgit", () => ({
  dispatch: mocks.dispatch,
  subscribe: mocks.subscribe
}));
vi.mock("../settings/useForgeStatuses", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../settings/useForgeStatuses")>()),
  useForgeStatuses: mocks.useForgeStatuses
}));

import { OnboardingWizard } from "./OnboardingWizard";

const PROFILE: Profile = {
  id: "personal",
  name: "Personal",
  email: "",
  mono: "P",
  roots: [],
  onboardingCompleted: false,
  showInMenu: true
};

const SUGGESTED = ["projects", "github", "git"].map((name) => ({
  name,
  path: `/Users/dana/${name}`,
  display: `~/${name}`,
  exists: name === "github"
}));

const EMPTY_SEARCH: RepoSearchResult = {
  home: "/Users/dana",
  folders: [],
  foldersOpened: 40,
  stoppedEarly: null,
  includedProtected: false,
  protectedSkipped: ["/Users/dana/Documents"],
  refused: [],
  cloudSkipped: [],
  protectedAskFirst: true,
  homeIsRepository: false
};

function folder(path: string, repos: string[], extra: Partial<ProposedFolder> = {}): ProposedFolder {
  return {
    path,
    display: path.replace("/Users/dana", "~"),
    isRepository: false,
    repositories: repos.map((name) => ({
      key: `${path}/${name}/.git`,
      name,
      checkouts: [`${path}/${name}`],
      primaryFound: true,
      indexable: true
    })),
    worktreeCount: 0,
    ownerFolders: 0,
    checked: true,
    selectable: true,
    note: null,
    ...extra
  };
}

let identity: { name: string | null; email: string | null; conditionalDirs: string[] };
let search: RepoSearchResult;
let container: HTMLDivElement;
let root: Root;

function text(): string {
  return container.textContent ?? "";
}

function button(label: string): HTMLButtonElement {
  const found = [...container.querySelectorAll("button")].find((b) =>
    (b.textContent ?? "").trim().startsWith(label)
  );
  if (found === undefined) throw new Error(`no button starting "${label}"`);
  return found as HTMLButtonElement;
}

async function click(label: string): Promise<void> {
  await act(async () => {
    button(label).click();
  });
}

function railLabels(): string[] {
  return [...container.querySelectorAll(".onboarding-wizard__rail-label")].map(
    (e) => (e.textContent ?? "").trim()
  );
}

async function mount(
  overrides: Partial<Parameters<typeof OnboardingWizard>[0]> = {}
): Promise<{ onDismiss: ReturnType<typeof vi.fn> }> {
  const onDismiss = vi.fn();
  await act(async () => {
    root.render(
      <OnboardingWizard
        profile={PROFILE}
        repos={[]}
        isReplay={false}
        pickDirectories={vi.fn(async () => [])}
        onSetRoots={vi.fn(async () => null)}
        onSetIdentity={vi.fn(async () => null)}
        onDismiss={onDismiss}
        {...overrides}
      />
    );
  });
  return { onDismiss };
}

beforeEach(() => {
  mocks.dispatch.mockReset();
  identity = {
    name: "Dana Whitfield",
    email: "dana@example.com",
    conditionalDirs: []
  };
  search = EMPTY_SEARCH;
  mocks.dispatch.mockImplementation(async (name: string, req: unknown) => {
    switch (name) {
      case "git:readIdentity":
        return { ok: true, value: identity };
      case "profile:suggestedRoots":
        return { ok: true, value: SUGGESTED };
      case "repo:searchHome":
        return { ok: true, value: search };
      case "repo:stopSearch":
        return { ok: true, value: null };
      case "profile:createRoot": {
        const root = (req as { root: { kind: string; name?: string; path?: string } }).root;
        const path = root.kind === "suggested" ? `/Users/dana/${root.name}` : root.path!;
        return { ok: true, value: { path, created: true, repos: [] } };
      }
      default:
        return { ok: false, error: { kind: "unknown", code: "unmocked", message: name } };
    }
  });
  mocks.useForgeStatuses.mockReturnValue([]);
  (window as unknown as { pwrgit: { platform: string } }).pwrgit = { platform: "darwin" };
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

async function toStep3(): Promise<void> {
  await click("Continue");
  await click("Continue");
  await click("Continue");
}

describe("OnboardingWizard", () => {
  it("opens on Welcome, with no step current and Back unavailable", async () => {
    await mount();
    expect(text()).toContain("Welcome to PwrGit");
    expect(container.querySelectorAll(".onboarding-wizard__rail-step.is-pending")).toHaveLength(4);
    expect(container.querySelector('[aria-current="step"]')).toBeNull();
    expect(button("Back").disabled).toBe(true);
  });

  it("opens at the step Finish setup names, when given one", async () => {
    await mount({ initialStep: "forges", isReplay: true });
    expect(container.querySelector('[aria-current="step"]')?.textContent).toContain("Forges");
  });

  it("seeds identity from git config, not from the profile's stored email", async () => {
    await mount();
    await click("Continue");
    const inputs = [...container.querySelectorAll("input")];
    expect(inputs.map((i) => i.value)).toEqual([
      "Dana Whitfield",
      "dana@example.com"
    ]);
    expect(mocks.dispatch).toHaveBeenCalledWith("git:readIdentity", undefined);
  });

  it("names the directories a conditional include re-points", async () => {
    identity = { ...identity, conditionalDirs: ["~/work/"] };
    await mount();
    await click("Continue");
    expect(text()).toContain("Commits under");
    expect(text()).toContain("~/work/");
  });

  // Card 3d: a blank field no longer blocks. The start screen names what is
  // missing instead, and a half-filled pair is not written to the profile.
  it("lets Continue through Identity with a blank field, and does not save it", async () => {
    identity = { name: null, email: null, conditionalDirs: [] };
    const onSetIdentity = vi.fn(async () => null);
    const { onDismiss } = await mount({ onSetIdentity });
    await click("Continue");
    expect(button("Continue").disabled).toBe(false);
    await click("Continue");
    expect(container.querySelector('[aria-current="step"]')?.textContent).toContain("Forges");
    await click("Skip setup");
    expect(onDismiss).toHaveBeenCalledWith(true);
    expect(onSetIdentity).not.toHaveBeenCalled();
  });

  it("Skip dismisses and persists completion — closing is not deferring", async () => {
    const { onDismiss } = await mount();
    await click("Skip setup");
    expect(onDismiss).toHaveBeenCalledWith(true);
  });

  it("a replay dismisses WITHOUT persisting, so the flag it never set stays", async () => {
    const { onDismiss } = await mount({ isReplay: true });
    await click("Skip setup");
    expect(onDismiss).toHaveBeenCalledWith(false);
  });

  it("opens step 3 on the choice, says what the search reads, and searches only on Continue", async () => {
    await mount();
    await toStep3();
    expect(text()).toContain("Where are your repositories?");
    expect(railLabels()[2]).toBe("Repositories");
    expect(text()).toContain("reads folder names, not files");
    expect(text()).toContain(".ssh");
    expect(text()).toContain("It asks before opening Documents, Desktop or Downloads.");
    expect(mocks.dispatch).not.toHaveBeenCalledWith("repo:searchHome", expect.anything());
  });

  it("searches on the button, checks what the search proposes, and adds what is checked", async () => {
    search = {
      ...EMPTY_SEARCH,
      folders: [
        folder("/Users/dana/code", ["api", "web"]),
        folder("/Users/dana/trees", [], {
          checked: false,
          worktreeCount: 2,
          note: { kind: "worktrees-of", repositoryFolders: ["/Users/dana/code"] }
        })
      ]
    };
    const onSetRoots = vi.fn(async () => null);
    await mount({ onSetRoots });
    await toStep3();
    await click("Continue");
    expect(mocks.dispatch).toHaveBeenCalledWith(
      "repo:searchHome",
      expect.objectContaining({ profileId: "personal", includeProtected: false })
    );
    expect(text()).toContain("Found 2 repositories in 1 folder");
    expect(text()).toContain("already included with ~/code");
    expect(text()).toContain("Also search Documents, Desktop and Downloads");
    await click("Add 1 folder");
    expect(onSetRoots).toHaveBeenCalledWith("personal", ["/Users/dana/code"]);
    expect(railLabels()[2]).toBe("Repositories");
  });

  it("keeps the boxes the user changed when a wider search runs", async () => {
    search = {
      ...EMPTY_SEARCH,
      folders: [folder("/Users/dana/code", ["api"]), folder("/Users/dana/work", ["billing"])]
    };
    const onSetRoots = vi.fn(async () => null);
    await mount({ onSetRoots });
    await toStep3();
    await click("Continue");
    const work = container.querySelector<HTMLInputElement>('input[id="repo-search-/Users/dana/work"]')!;
    await act(async () => work.click());
    expect(work.checked).toBe(false);
    // The second answer proposes ~/work checked again, plus a new folder.
    search = {
      ...search,
      includedProtected: true,
      folders: [...search.folders, folder("/Users/dana/Documents/site", ["site"])]
    };
    await click("Also search Documents, Desktop and Downloads");
    expect(
      container.querySelector<HTMLInputElement>('input[id="repo-search-/Users/dana/work"]')!.checked
    ).toBe(false);
    await click("Add 2 folders");
    expect(onSetRoots).toHaveBeenCalledWith("personal", ["/Users/dana/code", "/Users/dana/Documents/site"]);
  });

  it("offers the protected folders, the picker and a new folder when the search finds nothing", async () => {
    await mount();
    await toStep3();
    await click("Continue");
    expect(text()).toContain("No repositories found");
    expect(text()).toContain("Documents, Desktop and Downloads were not searched.");
    await click("Search Documents, Desktop and Downloads");
    expect(mocks.dispatch).toHaveBeenCalledWith(
      "repo:searchHome",
      expect.objectContaining({ includeProtected: true })
    );
    await click("Start with a new folder");
    expect(text()).toContain("Choose a folder for your repositories");
  });

  it("says Scanning until the scan reports, then the count", async () => {
    let finish: () => void = () => undefined;
    const onSetRoots = vi.fn(
      () => new Promise<null>((resolve) => {
        finish = () => resolve(null);
      })
    );
    const pickDirectories = vi.fn(async () => ["/Users/dana/code"]);
    await mount({ onSetRoots, pickDirectories });
    await toStep3();
    const radios = [...container.querySelectorAll<HTMLInputElement>('input[type="radio"]')];
    await act(async () => radios[1]!.click());
    await click("Continue");
    expect(pickDirectories).toHaveBeenCalled();
    await click("Continue");
    expect(text()).toContain("Scanning 1 folder…");
    await act(async () => finish());
    expect(text()).toContain("No repositories found");
    expect(text()).toContain("Search my home folder");
  });

  it("A new folder: creates the suggested folder, then Done offers Clone", async () => {
    const onOpenClone = vi.fn();
    const { onDismiss } = await mount({ onOpenClone });
    await toStep3();
    const radios = [...container.querySelectorAll<HTMLInputElement>('input[type="radio"]')];
    await act(async () => radios[2]!.click());
    await click("Continue");
    expect(text()).toContain("~/projects will be created.");
    await click("Create folder");
    expect(mocks.dispatch).toHaveBeenCalledWith("profile:createRoot", {
      profileId: "personal",
      root: { kind: "suggested", name: "projects" }
    });
    // Card 3c: next moves, not a key to empty chips.
    expect(text()).toContain("~/projects is ready");
    expect(button("Done")).toBeTruthy();
    await click("Clone a repository…");
    expect(onDismiss).toHaveBeenCalledWith(true);
    expect(onOpenClone).toHaveBeenCalled();
  });

  it("says Use for a suggested folder that already exists", async () => {
    await mount();
    await toStep3();
    const radios = [...container.querySelectorAll<HTMLInputElement>('input[type="radio"]')];
    await act(async () => radios[2]!.click());
    await click("Continue");
    const github = [...container.querySelectorAll<HTMLInputElement>('input[name="home-root"]')][1]!;
    await act(async () => github.click());
    expect(button("Use folder")).toBeTruthy();
    expect(text()).toContain("~/github already exists. It will be scanned.");
  });

  it("warns when a home directory is added as a root", async () => {
    await mount({
      profile: { ...PROFILE, roots: ["/Users/dana"] },
      pickDirectories: vi.fn(async () => [])
    });
    await toStep3();
    const radios = [...container.querySelectorAll<HTMLInputElement>('input[type="radio"]')];
    await act(async () => radios[1]!.click());
    await click("Continue");
    expect(text()).toContain("Every rescan walks your whole home folder");
  });

  it("Done counts what the scan found", async () => {
    const repo = {
      id: "r1",
      path: "/code/ledger-api",
      worktrees: [{ id: "w1" }, { id: "w2" }]
    } as unknown as Repo;
    await mount({ profile: { ...PROFILE, roots: ["/code"] }, repos: [repo] });
    await toStep3();
    const radios = [...container.querySelectorAll<HTMLInputElement>('input[type="radio"]')];
    await act(async () => radios[1]!.click());
    await click("Continue");
    await click("Continue");
    await click("Continue");
    expect(text()).toContain("1 repository and 2 worktrees in 1 folder.");
  });

  it("Done reports a scan still running, not zero repositories", async () => {
    let saved!: (error: string | null) => void;
    await mount({
      pickDirectories: vi.fn(async () => ["/code"]),
      onSetRoots: vi.fn(() => new Promise<string | null>((resolve) => (saved = resolve)))
    });
    await toStep3();
    const radios = [...container.querySelectorAll<HTMLInputElement>('input[type="radio"]')];
    await act(async () => radios[1]!.click());
    await click("Continue");
    await click("Continue");
    await click("Continue");
    expect(text()).toContain("Setup complete");
    expect(text()).toContain("Scanning 1 folder…");
    expect(text()).not.toContain("0 repositories");
    await act(async () => saved(null));
    expect(text()).toContain("/code is ready");
  });

  it("does not count ~/code2 in ~/code", async () => {
    const repo = { id: "r1", path: "/Users/dana/code2/api", worktrees: [] } as unknown as Repo;
    await mount({
      profile: { ...PROFILE, roots: ["/Users/dana/code", "/Users/dana/code2"] },
      repos: [repo],
      initialStep: "repos-scan"
    });
    expect(
      [...container.querySelectorAll(".onboarding-wizard__root")].map((row) => row.textContent)
    ).toEqual(["/Users/dana/code0 repos", "/Users/dana/code21 repo"]);
  });
});
