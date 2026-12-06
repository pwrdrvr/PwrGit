// @vitest-environment jsdom
import fc from "fast-check";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { forgeCapabilities, ok, type CloneRepository, type ForgeOwner } from "@pwrgit/shared";

const dispatchMock = vi.hoisted(() => vi.fn());
vi.mock("../../lib/pwrgit", () => ({
  dispatch: dispatchMock,
  subscribe: () => () => undefined
}));
import { ForkRepoDialog } from "./ForkRepoDialog";

/*
 * Model: the Fork… dialog, opened on a checkout (in place) or not, against a
 * forge whose preflight answers arrive
 * late and in any order. The user types a fork name, switches accounts,
 * pastes another source, lets time pass, and presses the button or Enter in
 * Check out to, in any order.
 *
 * Promise: what is submitted was answered. A `repo:fork` names a source,
 * account and fork name that some preflight answer was about — the answer
 * that decided the button's label, the "name is free" chip and whether an
 * existing fork or a collision blocks it. Submitting anything else forks on
 * an answer about a different repository.
 *
 * The fake echoes each request faithfully, so "answered" is: a preflight
 * for exactly (source, targetOwner, targetName) was resolved before the
 * submit.
 */

const OWNERS: ForgeOwner[] = [
  { login: "me", kind: "user", host: "github" },
  { login: "acme-org", kind: "organization", host: "github" }
];
const SOURCES = ["orbit/rocket", "glide/kite"];
const NAMES = ["", "rocket", "rocket-2", "kite"];

function repo(nameWithOwner: string): CloneRepository {
  const slash = nameWithOwner.indexOf("/");
  return {
    name: nameWithOwner.slice(slash + 1), owner: nameWithOwner.slice(0, slash), nameWithOwner,
    visibility: "public", host: "github", hostname: "github.com",
    sshUrl: `git@github.com:${nameWithOwner}.git`, httpsUrl: "", localPaths: []
  };
}

type Op =
  | { kind: "name"; value: string }
  | { kind: "owner"; index: number }
  | { kind: "source"; value: string }
  | { kind: "wait"; ms: number }
  | { kind: "answer"; pick: number }
  | { kind: "click" }
  | { kind: "enter" };

// Weighted towards answers, time and presses, so most runs reach a submit.
const opArb: fc.Arbitrary<Op> = fc.oneof(
  { arbitrary: fc.record({ kind: fc.constant("name" as const), value: fc.constantFrom(...NAMES) }), weight: 2 },
  { arbitrary: fc.record({ kind: fc.constant("owner" as const), index: fc.nat(1) }), weight: 1 },
  { arbitrary: fc.record({ kind: fc.constant("source" as const), value: fc.constantFrom(...SOURCES) }), weight: 1 },
  { arbitrary: fc.record({ kind: fc.constant("wait" as const), ms: fc.constantFrom(50, 200, 400) }), weight: 3 },
  { arbitrary: fc.record({ kind: fc.constant("answer" as const), pick: fc.nat(3) }), weight: 4 },
  { arbitrary: fc.constant({ kind: "click" as const }), weight: 2 },
  { arbitrary: fc.constant({ kind: "enter" as const }), weight: 2 }
);

type Preflight = { source: string; targetOwner?: string; targetName?: string; checkout: boolean };

async function replay(inPlace: boolean, ops: Op[]): Promise<void> {
  const held: { req: Preflight; resolve: (value: unknown) => void }[] = [];
  const answered = new Set<string>();
  const key = (source: string, owner: string, name: string) =>
    `${source}|${owner}|${name}`.toLowerCase();
  dispatchMock.mockReset();
  dispatchMock.mockImplementation((channel: string, req: Record<string, unknown>) => {
    switch (channel) {
      case "repo:cloneCatalog":
        return Promise.resolve(ok({ owners: [], forges: [{
          kind: "github", cli: "gh", installed: true, loggedIn: true,
          capabilities: forgeCapabilities("github"),
          hosts: [{ host: "github.com", enabled: true, loggedIn: true }]
        }] }));
      case "forge:hosts": return Promise.resolve(ok({ overrides: {} }));
      case "repo:forkTargets": return Promise.resolve(ok(OWNERS));
      case "repo:cloneDestinations":
        return Promise.resolve(ok([{ path: "/src", root: "/src", relativePath: "", repoCount: 1 }]));
      case "repo:searchCloneSources": {
        const query = String(req["query"]);
        return Promise.resolve(ok({ repositories: SOURCES.includes(query) ? [repo(query)] : [], skipped: [] }));
      }
      case "repo:forkPreflight": {
        const request = { ...(req as unknown as Preflight), checkout: false };
        return new Promise((resolve) => held.push({ req: request, resolve }));
      }
      // In place the source is the checkout's origin.
      case "repo:forkCheckoutPreflight": {
        const request = { ...(req as unknown as Preflight), source: SOURCES[0]!, checkout: true };
        return new Promise((resolve) => held.push({ req: request, resolve }));
      }
      case "repo:fork":
      case "repo:forkCheckout":
        return new Promise(() => undefined);
      default: return Promise.resolve(ok([]));
    }
  });
  const settle = (index: number) => {
    const [entry] = held.splice(index, 1);
    if (entry === undefined) return;
    const source = repo(entry.req.source);
    const owner = entry.req.targetOwner ?? "me";
    const name = entry.req.targetName ?? source.name;
    answered.add(key(source.nameWithOwner, owner, name));
    const fork = {
      source,
      target: { owner, name, nameWithOwner: `${owner}/${name}` },
      upstreamChoices: [{ nameWithOwner: source.nameWithOwner, url: "" }]
    };
    entry.resolve(ok(entry.req.checkout
      ? {
          fork,
          origin: { url: `git@github.com:${source.nameWithOwner}.git`, nameWithOwner: source.nameWithOwner },
          protocol: "ssh",
          upstreamRemote: { name: "upstream", existing: false },
          upstreamFor: source.nameWithOwner
        }
      : fork));
  };

  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const setValue = (input: HTMLInputElement, value: string) => act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  try {
    await act(async () => root.render(
      <ForkRepoDialog
        profile={{ id: "p", name: "Demo", email: "dev@example.com", mono: "D",
          roots: ["/src"], onboardingCompleted: true, showInMenu: true }}
        initialSource={repo(SOURCES[0]!)}
        {...(inPlace ? { inPlace: { repoId: "r1", repoName: "rocket", branch: "main" } } : {})}
        onForked={() => undefined} onReveal={() => undefined} onClose={() => undefined}
      />
    ));
    for (const op of ops) {
      if (op.kind === "name") {
        const input = container.querySelector<HTMLInputElement>("#fork-name");
        if (input !== null) await setValue(input, op.value);
      } else if (op.kind === "owner") {
        const card = [...container.querySelectorAll<HTMLButtonElement>(".clone-protocol")]
          .find((button) => button.querySelector("strong")?.textContent === OWNERS[op.index]!.login);
        if (card !== undefined) await act(async () => card.click());
      } else if (op.kind === "source") {
        await setValue(container.querySelector<HTMLInputElement>("#fork-source")!, op.value);
      } else if (op.kind === "wait") {
        await act(async () => { await vi.advanceTimersByTimeAsync(op.ms); });
      } else if (op.kind === "answer") {
        if (held.length > 0) await act(async () => settle(op.pick % held.length));
      } else if (op.kind === "click") {
        await act(async () => container.querySelector<HTMLButtonElement>(".clone-dialog__submit")!.click());
      } else {
        const destination = container.querySelector<HTMLInputElement>("#fork-destination");
        if (destination !== null) {
          await act(async () => {
            destination.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
          });
        }
      }
      const fork = dispatchMock.mock.calls.find(
        ([channel]) => channel === "repo:fork" || channel === "repo:forkCheckout"
      );
      if (fork !== undefined) {
        const req = {
          source: SOURCES[0]!,
          ...(fork[1] as { source?: string; targetOwner: string; targetName: string })
        };
        expect(
          answered.has(key(req.source, req.targetOwner, req.targetName)),
          `submitted ${req.targetOwner}/${req.targetName} from ${req.source}; answered: ${[...answered].join(", ")}`
        ).toBe(true);
        return;
      }
    }
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
}

it("a submitted fork names a source, account and name that a preflight answered", async () => {
  vi.useFakeTimers();
  try {
    await fc.assert(
      fc.asyncProperty(fc.boolean(), fc.array(opArb, { minLength: 4, maxLength: 18 }), replay),
      { numRuns: Number(process.env.MBT_RUNS ?? 60) }
    );
  } finally {
    vi.useRealTimers();
    vi.resetAllMocks();
  }
});

// Shrunk from the model: a name typed and submitted inside its 300ms
// debounce went out with the previous name's answer still on screen.
it("Enter in Check out to right after typing a fork name waits for that name's answer", async () => {
  vi.useFakeTimers();
  try {
    await replay(false, [
      { kind: "answer", pick: 3 }, { kind: "name", value: "rocket-2" }, { kind: "answer", pick: 0 },
      { kind: "wait", ms: 50 }, { kind: "answer", pick: 0 }, { kind: "enter" }
    ]);
  } finally {
    vi.useRealTimers();
    vi.resetAllMocks();
  }
});

it("Fork in place right after typing a fork name waits for that name's answer", async () => {
  vi.useFakeTimers();
  try {
    await replay(true, [
      { kind: "name", value: "rocket" }, { kind: "owner", index: 1 }, { kind: "name", value: "kite" },
      { kind: "answer", pick: 0 }, { kind: "answer", pick: 3 }, { kind: "click" }
    ]);
  } finally {
    vi.useRealTimers();
    vi.resetAllMocks();
  }
});
