// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { err, forgeCapabilities, ok, type CloneCatalog } from "@pwrgit/shared";

const dispatchMock = vi.hoisted(() => vi.fn());
const listeners = vi.hoisted(() => new Map<string, Set<() => void>>());
vi.mock("../../lib/pwrgit", () => ({
  dispatch: dispatchMock,
  subscribe: (channel: string, listener: () => void) => {
    const set = listeners.get(channel) ?? new Set();
    set.add(listener);
    listeners.set(channel, set);
    return () => set.delete(listener);
  }
}));
import { ForkRepoDialog } from "./ForkRepoDialog";

/** A preflight answer for whatever source was asked about, for tests whose
 *  subject is the source box: an automatic pick asks for one. */
function preflightAnswer(req: { source: string; host: "github" | "gitlab"; hostname?: string }) {
  const slash = req.source.lastIndexOf("/");
  const name = req.source.slice(slash + 1);
  return ok({
    source: {
      name, owner: req.source.slice(0, slash), nameWithOwner: req.source,
      visibility: "public" as const, host: req.host,
      hostname: req.hostname ?? "github.com", sshUrl: "", httpsUrl: "", localPaths: []
    },
    target: { owner: "me", name, nameWithOwner: `me/${name}` },
    upstreamChoices: []
  });
}

it("preserves a search typed before the catalog chooses the usable forge", async () => {
  vi.useFakeTimers();
  let resolveCatalog!: (value: ReturnType<typeof ok<CloneCatalog>>) => void;
  const catalog = new Promise<ReturnType<typeof ok<CloneCatalog>>>((resolve) => {
    resolveCatalog = resolve;
  });
  dispatchMock.mockImplementation((channel: string, req: never) => {
    if (channel === "repo:cloneCatalog") return catalog;
    if (channel === "repo:forkPreflight") return Promise.resolve(preflightAnswer(req));
    if (channel === "forge:hosts") return Promise.resolve(ok({ overrides: {} }));
    if (channel === "repo:searchCloneSources") return Promise.resolve(ok({ repositories: [], skipped: [] }));
    return Promise.resolve(ok([]));
  });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(
      <ForkRepoDialog
        profile={{
          id: "p", name: "Test", email: "test@example.com", mono: "T",
          roots: ["/src"], onboardingCompleted: true,
          showInMenu: true
        }}
        onForked={() => undefined}
        onReveal={() => undefined}
        onClose={() => undefined}
      />
    ));
    const input = container.querySelector<HTMLInputElement>("#fork-source")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!
        .set!.call(input, "upstream/team/repo");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => resolveCatalog(ok({ owners: [], forges: [{
      kind: "gitlab", cli: "glab", installed: true, loggedIn: true,
      capabilities: {
        batchedBranchLookup: true, batchedCommitAssociation: true,
        changeSizeAndTimeline: true, commitAuthorIdentity: true,
        commitSignatures: true,
        forkDefaultBranchOnly: false,
        addToMergeQueue: false
      },
      hosts: [{ host: "gitlab.com", enabled: true, loggedIn: true }]
    }] })));
    expect(input.value).toBe("upstream/team/repo");
    await act(async () => { vi.advanceTimersByTime(300); });
    expect(dispatchMock).toHaveBeenCalledWith("repo:searchCloneSources", {
      profileId: "p", query: "upstream/team/repo", host: "gitlab", hostname: "gitlab.com"
    });
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.useRealTimers();
    vi.resetAllMocks();
  }
});

it("forks the seeded checkout in place, and only while it is the source", async () => {
  const source = {
    name: "diskhound", owner: "tzarebczan",
    nameWithOwner: "tzarebczan/diskhound", visibility: "public" as const,
    host: "github" as const, hostname: "github.com",
    sshUrl: "", httpsUrl: "", localPaths: []
  };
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
    if (channel === "repo:forkTargets") {
      return Promise.resolve(ok([{ login: "huntharo", kind: "user", host: "github" }]));
    }
    if (channel === "repo:forkCheckoutPreflight") {
      return Promise.resolve(ok({
        fork: {
          source,
          target: { owner: "huntharo", name: "diskhound", nameWithOwner: "huntharo/diskhound" },
          upstreamChoices: [
            { nameWithOwner: "tzarebczan/diskhound", url: "https://github.com/tzarebczan/diskhound" }
          ]
        },
        origin: {
          url: "git@github.com:tzarebczan/diskhound.git",
          nameWithOwner: "tzarebczan/diskhound"
        },
        protocol: "ssh",
        upstreamRemote: { name: "upstream", existing: false },
        upstreamFor: "tzarebczan/diskhound"
      }));
    }
    // The clone-shaped question stays in flight: in place it must not be
    // asked at all, and after opting out it is enough that it was.
    if (channel === "repo:forkPreflight") return new Promise(() => undefined);
    if (channel === "repo:forkCheckout") return new Promise(() => undefined);
    if (channel === "repo:searchCloneSources") return Promise.resolve(ok({ repositories: [], skipped: [] }));
    return Promise.resolve(ok([]));
  });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const submit = () =>
    container.querySelector<HTMLButtonElement>(".clone-dialog__submit")!;
  try {
    await act(async () => root.render(
      <ForkRepoDialog
        profile={{
          id: "p", name: "Test", email: "test@example.com", mono: "T",
          roots: ["/src"], onboardingCompleted: true,
          showInMenu: true
        }}
        initialSource={source}
        inPlace={{ repoId: "r1", repoName: "diskhound" }}
        onForked={() => undefined}
        onReveal={() => undefined}
        onClose={() => undefined}
      />
    ));
    // In place by default: the button says so, nothing asks how or where to
    // clone, and the remote layout it will write is on screen.
    expect(container.querySelector(".fork-in-place")?.textContent).toContain(
      "Forking this checkout in place: diskhound"
    );
    expect(submit().textContent).toBe("Fork in place");
    expect(container.querySelector("#fork-destination")).toBeNull();
    expect(
      [...container.querySelectorAll(".fork-remote-plan__name")].map((n) => n.textContent)
    ).toEqual(["origin", "upstream"]);
    expect(dispatchMock).toHaveBeenCalledWith(
      "repo:forkCheckoutPreflight",
      expect.objectContaining({ profileId: "p", repoId: "r1", targetOwner: "huntharo" })
    );
    expect(
      dispatchMock.mock.calls.some(([channel]) => channel === "repo:forkPreflight")
    ).toBe(false);

    await act(async () => submit().click());
    expect(dispatchMock).toHaveBeenCalledWith(
      "repo:forkCheckout",
      expect.objectContaining({
        repoId: "r1",
        defaultBranchOnly: true,
        targetOwner: "huntharo",
        targetOwnerKind: "user",
        targetName: "diskhound",
        upstream: "tzarebczan/diskhound"
      })
    );
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.resetAllMocks();
  }

  // A fresh dialog for the way out, since the first is now mid-fork.
  dispatchMock.mockImplementation((channel: string) => {
    if (channel === "repo:cloneCatalog") return Promise.resolve(ok({ owners: [], forges: [] }));
    if (channel === "forge:hosts") return Promise.resolve(ok({ overrides: {} }));
    if (channel === "repo:forkPreflight") return new Promise(() => undefined);
    if (channel === "repo:forkCheckoutPreflight") return new Promise(() => undefined);
    if (channel === "repo:searchCloneSources") return Promise.resolve(ok({ repositories: [], skipped: [] }));
    return Promise.resolve(ok([]));
  });
  const container2 = document.createElement("div");
  document.body.append(container2);
  const root2 = createRoot(container2);
  const buttonNamed2 = (name: string) =>
    [...container2.querySelectorAll("button")].find(
      (candidate) => candidate.textContent?.trim() === name
    );
  try {
    await act(async () => root2.render(
      <ForkRepoDialog
        profile={{
          id: "p", name: "Test", email: "test@example.com", mono: "T",
          roots: ["/src"], onboardingCompleted: true,
          showInMenu: true
        }}
        initialSource={source}
        inPlace={{ repoId: "r1", repoName: "diskhound" }}
        onForked={() => undefined}
        onReveal={() => undefined}
        onClose={() => undefined}
      />
    ));
    // Opting out restores today's dialog, with the way back offered.
    await act(async () => buttonNamed2("Clone a separate copy instead")?.click());
    expect(container2.querySelector(".fork-in-place")?.textContent).toContain(
      "Already checked out here, as diskhound"
    );
    expect(container2.querySelector("#fork-destination")).not.toBeNull();
    expect(
      container2.querySelector<HTMLButtonElement>(".clone-dialog__submit")!.textContent
    ).toBe("Fork & clone");
    expect(
      dispatchMock.mock.calls.some(([channel]) => channel === "repo:forkPreflight")
    ).toBe(true);
    await act(async () => buttonNamed2("Fork in place")?.click());
    expect(container2.querySelector("#fork-destination")).toBeNull();

    // Searching for something else leaves that checkout out of it.
    const input = container2.querySelector<HTMLInputElement>("#fork-source")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!
        .set!.call(input, "someone/else");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(container2.querySelector(".fork-in-place")).toBeNull();
  } finally {
    await act(async () => root2.unmount());
    container2.remove();
    vi.resetAllMocks();
  }
});

// The search hook holds the last answer's rows while the next query is
// asked. Typing past an answer and pressing Enter picked the top row of the
// previous query's answer as the fork source.
it("Enter while the next query is asked does not pick the last query's rows", async () => {
  vi.useFakeTimers();
  const held: ((value: unknown) => void)[] = [];
  dispatchMock.mockImplementation((channel: string, req: never) => {
    if (channel === "repo:forkPreflight") return Promise.resolve(preflightAnswer(req));
    if (channel === "repo:cloneCatalog") {
      return Promise.resolve(ok({ owners: [], forges: [{
        kind: "github", cli: "gh", installed: true, loggedIn: true,
        capabilities: forgeCapabilities("github"),
        hosts: [{ host: "github.com", enabled: true, loggedIn: true }]
      }] }));
    }
    if (channel === "forge:hosts") return Promise.resolve(ok({ overrides: {} }));
    if (channel === "repo:searchCloneSources") return new Promise((resolve) => held.push(resolve));
    return Promise.resolve(ok([]));
  });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const type = (input: HTMLInputElement, value: string) => act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  try {
    await act(async () => root.render(
      <ForkRepoDialog
        profile={{ id: "p", name: "Demo", email: "o-dev@northwind-labs.net", mono: "D",
          roots: ["/src"], onboardingCompleted: true, showInMenu: true }}
        onForked={() => undefined} onReveal={() => undefined} onClose={() => undefined}
      />
    ));
    const input = container.querySelector<HTMLInputElement>("#fork-source")!;
    await type(input, "glide");
    await act(async () => { await vi.advanceTimersByTimeAsync(300); });
    await act(async () => {
      for (const resolve of held.splice(0)) {
        resolve(ok({ repositories: [{ name: "kite", owner: "glide", nameWithOwner: "glide/kite", visibility: "public",
          host: "github", hostname: "github.com", sshUrl: "", httpsUrl: "", localPaths: [] }], skipped: [] }));
      }
    });
    expect(container.querySelectorAll(".clone-source-row")).toHaveLength(1);
    // The lone answer to what is typed is picked without a click, and the box
    // keeps the user's text.
    expect(container.querySelector(".clone-source-row.is-picked")?.textContent).toContain("glide/kite");
    expect(input.value).toBe("glide");
    await type(input, "kite-");
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });
    expect(container.querySelector(".clone-source-row.is-picked")).toBeNull();
    expect(input.value).toBe("kite-");
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.useRealTimers();
    vi.resetAllMocks();
  }
});

it("updates the synthetic bare-slug row hostname and empty prompt once a self-hosted catalog loads", async () => {
  vi.useFakeTimers();
  let resolveCatalog!: (value: ReturnType<typeof ok<CloneCatalog>>) => void;
  const catalog = new Promise<ReturnType<typeof ok<CloneCatalog>>>((resolve) => {
    resolveCatalog = resolve;
  });
  dispatchMock.mockImplementation((channel: string, req: never) => {
    if (channel === "repo:cloneCatalog") return catalog;
    if (channel === "repo:forkPreflight") return Promise.resolve(preflightAnswer(req));
    if (channel === "forge:hosts") {
      return Promise.resolve(ok({ overrides: { "github.northwind-labs.net": "github" } }));
    }
    if (channel === "repo:searchCloneSources") return Promise.resolve(ok({ repositories: [], skipped: [] }));
    if (channel === "repo:forkTargets") {
      return Promise.resolve(ok([{ login: "o-dev", kind: "user", host: "github" }]));
    }
    if (channel === "repo:forkPreflight") return new Promise(() => undefined);
    return Promise.resolve(ok([]));
  });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(
      <ForkRepoDialog
        profile={{
          id: "northwind", name: "Northwind", email: "dev@northwind-labs.net", mono: "N",
          roots: ["/src"], forgeHosts: ["github.northwind-labs.net"],
          onboardingCompleted: true, showInMenu: true
        }}
        onForked={() => undefined} onReveal={() => undefined} onClose={() => undefined}
      />
    ));
    const input = container.querySelector<HTMLInputElement>("#fork-source")!;
    // Type bare owner/name BEFORE catalog finishes loading.
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "tools/iris");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    // Catalog lands with SaaS github.com off and private GHE signed in.
    await act(async () => resolveCatalog(ok({
      owners: [],
      forges: [{
        kind: "github", cli: "gh", installed: true, loggedIn: true,
        capabilities: forgeCapabilities("github"),
        hosts: [
          { host: "github.com", enabled: false, loggedIn: false },
          { host: "github.northwind-labs.net", enabled: true, loggedIn: true }
        ]
      }]
    })));
    // Picking the synthetic row must target the self-hosted GHE, not github.com.
    const row = container.querySelector<HTMLButtonElement>(".clone-source-row")!;
    await act(async () => row.click());
    expect(dispatchMock).toHaveBeenCalledWith("repo:forkPreflight", expect.objectContaining({
      source: "tools/iris",
      host: "github",
      hostname: "github.northwind-labs.net"
    }));

    // Clearing the query shows the search prompt — never "Turn this host on in Settings → Forges".
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(container.querySelector(".clone-empty")?.textContent).toContain("Type a name to search");
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.useRealTimers();
    vi.resetAllMocks();
    listeners.clear();
  }
});

it("drops stale out-of-order catalog replies and clears catalogError on a fresh reload", async () => {
  const catalogReplies: Array<(value: ReturnType<typeof ok<CloneCatalog>> | ReturnType<typeof err>) => void> = [];
  dispatchMock.mockImplementation((channel: string) => {
    if (channel === "repo:cloneCatalog") {
      return new Promise((resolve) => {
        catalogReplies.push(resolve);
      });
    }
    if (channel === "forge:hosts") return Promise.resolve(ok({ overrides: {} }));
    return Promise.resolve(ok([]));
  });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(
      <ForkRepoDialog
        profile={{
          id: "northwind", name: "Northwind", email: "dev@northwind-labs.net", mono: "N",
          roots: ["/src"], onboardingCompleted: true, showInMenu: true
        }}
        onForked={() => undefined} onReveal={() => undefined} onClose={() => undefined}
      />
    ));
    expect(catalogReplies).toHaveLength(1);
    // First load fails.
    await act(async () => {
      catalogReplies[0]!(err({ kind: "remote", code: "failed", message: "Temporary catalog failure" }));
    });
    expect(container.querySelector(".clone-empty")?.textContent).toContain("Temporary catalog failure");

    // Two reloads race: second succeeds before first (older) fails.
    await act(async () => {
      for (const listener of listeners.get("profile:changed") ?? []) listener();
      for (const listener of listeners.get("forge:statusChanged") ?? []) listener();
    });
    expect(catalogReplies).toHaveLength(3);
    await act(async () => {
      catalogReplies[2]!(ok({
        owners: [],
        forges: [{
          kind: "github", cli: "gh", installed: true, loggedIn: true,
          capabilities: forgeCapabilities("github"),
          hosts: [{ host: "github.northwind-labs.net", enabled: true, loggedIn: true }]
        }]
      }));
    });
    expect(container.querySelector(".clone-empty")?.textContent).toContain("Type a name to search");

    // Late arrival of the older reload must not overwrite the newer success.
    await act(async () => {
      catalogReplies[1]!(err({ kind: "remote", code: "failed", message: "Stale error" }));
    });
    expect(container.querySelector(".clone-empty")?.textContent).not.toContain("Stale error");
    expect(container.querySelector(".clone-empty")?.textContent).toContain("Type a name to search");
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.resetAllMocks();
    listeners.clear();
  }
});

it("after a pick, the fork's name and the button describe the new source, never the last one", async () => {
  vi.useFakeTimers();
  const held: ((value: unknown) => void)[] = [];
  dispatchMock.mockImplementation((channel: string, req: { source: string; host: "github" }) => {
    if (channel === "repo:cloneCatalog") {
      return Promise.resolve(ok({ owners: [], forges: [{
        kind: "github", cli: "gh", installed: true, loggedIn: true,
        capabilities: forgeCapabilities("github"),
        hosts: [{ host: "github.com", enabled: true, loggedIn: true }]
      }] }));
    }
    if (channel === "forge:hosts") return Promise.resolve(ok({ overrides: {} }));
    if (channel === "repo:forkTargets") return Promise.resolve(ok([{ login: "me", kind: "user", host: "github" }]));
    if (channel === "repo:cloneDestinations") {
      return Promise.resolve(ok([{ path: "/src", root: "/src", relativePath: "", repoCount: 1 }]));
    }
    if (channel === "repo:searchCloneSources") {
      return Promise.resolve(ok({ repositories: [{ name: "kite", owner: "glide", nameWithOwner: "glide/kite",
        visibility: "public", host: "github", hostname: "github.com", sshUrl: "", httpsUrl: "", localPaths: [] }], skipped: [] }));
    }
    // The seed's preflight answers; the new source's is held, as a slow
    // forge's would be.
    if (channel === "repo:forkPreflight") {
      return req.source === "acme/rocket"
        ? Promise.resolve(preflightAnswer(req))
        : new Promise((resolve) => held.push(resolve));
    }
    return Promise.resolve(ok([]));
  });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const submit = () => container.querySelector<HTMLButtonElement>(".clone-dialog__submit")!;
  const name = () => container.querySelector<HTMLInputElement>("#fork-name")!.value;
  try {
    await act(async () => root.render(
      <ForkRepoDialog
        profile={{ id: "p", name: "Demo", email: "dev@example.com", mono: "D",
          roots: ["/src"], onboardingCompleted: true, showInMenu: true }}
        initialSource={{ name: "rocket", owner: "acme", nameWithOwner: "acme/rocket", visibility: "public",
          host: "github", hostname: "github.com", sshUrl: "", httpsUrl: "", localPaths: [] }}
        onForked={() => undefined} onReveal={() => undefined} onClose={() => undefined}
      />
    ));
    expect(name()).toBe("rocket");
    expect(submit().disabled).toBe(false);

    const input = container.querySelector<HTMLInputElement>("#fork-source")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "glide");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(300); });
    expect(container.querySelector(".clone-source-row.is-picked")?.textContent).toContain("glide/kite");
    // Its preflight is still out: the name is already the new source's, and
    // the button does not offer to create anything yet.
    expect(name()).toBe("kite");
    expect(submit().disabled).toBe(true);
    // Enter in Check out to keeps the button's rule: nothing is forked.
    const destination = container.querySelector<HTMLInputElement>("#fork-destination")!;
    await act(async () => {
      destination.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });
    expect(dispatchMock.mock.calls.some(([channel]) => channel === "repo:fork")).toBe(false);
    await act(async () => {
      for (const resolve of held.splice(0)) resolve(preflightAnswer({ source: "glide/kite", host: "github" }));
    });
    expect(name()).toBe("kite");
    expect(submit().disabled).toBe(false);
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.useRealTimers();
    vi.resetAllMocks();
  }
});

it("a pointer resting over the list does not choose the automatic pick", async () => {
  vi.useFakeTimers();
  const held: ((value: unknown) => void)[] = [];
  const row = (nameWithOwner: string) => ({
    name: nameWithOwner.split("/")[1]!, owner: nameWithOwner.split("/")[0]!, nameWithOwner,
    visibility: "public", host: "github", hostname: "github.com", sshUrl: "", httpsUrl: "", localPaths: []
  });
  dispatchMock.mockImplementation((channel: string) => {
    if (channel === "repo:cloneCatalog") {
      return Promise.resolve(ok({ owners: [], forges: [{
        kind: "github", cli: "gh", installed: true, loggedIn: true,
        capabilities: forgeCapabilities("github"),
        hosts: [{ host: "github.com", enabled: true, loggedIn: true }]
      }] }));
    }
    if (channel === "forge:hosts") return Promise.resolve(ok({ overrides: {} }));
    if (channel === "repo:searchCloneSources") return new Promise((resolve) => held.push(resolve));
    if (channel === "repo:forkPreflight") return new Promise(() => undefined);
    return Promise.resolve(ok([]));
  });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const type = (input: HTMLInputElement, value: string) => act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  try {
    await act(async () => root.render(
      <ForkRepoDialog
        profile={{ id: "p", name: "Demo", email: "dev@example.com", mono: "D",
          roots: ["/src"], onboardingCompleted: true, showInMenu: true }}
        onForked={() => undefined} onReveal={() => undefined} onClose={() => undefined}
      />
    ));
    const input = container.querySelector<HTMLInputElement>("#fork-source")!;
    await type(input, "rock");
    await act(async () => { await vi.advanceTimersByTimeAsync(300); });
    // A first answer, then the next query typed while its rows are held.
    await act(async () => {
      held.splice(0)[0]!(ok({ repositories: [row("acme/rock"), row("acme/rocker"), row("zed/rocks")], skipped: [] }));
    });
    expect(container.querySelector(".clone-source-row.is-picked")?.textContent).toContain("acme/rock");
    await type(input, "rocket");
    // The pointer comes to rest over the held third row.
    const rows = container.querySelectorAll<HTMLElement>(".clone-source-row");
    await act(async () => {
      rows[2]!.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(300); });
    await act(async () => {
      held.splice(0)[0]!(ok({ repositories: [row("acme/rocket"), row("acme/rocket-docs"), row("zed/rocket")], skipped: [] }));
    });
    // The top answer, not whichever row now sits at the hovered index.
    expect(container.querySelector(".clone-source-row.is-picked strong")?.textContent).toBe("acme/rocket");
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.useRealTimers();
    vi.resetAllMocks();
  }
});
