// @vitest-environment jsdom
import fc from "fast-check";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import {
  forgeCapabilities,
  ok,
  type CloneCatalog,
  type CloneRepository,
  type ForgeOwner,
  type ForkCheckoutPreflight,
  type ForkDialogPrepared
} from "@pwrgit/shared";
import { defaultForkTarget, forkTargets } from "./fork-dialog";

const dispatchMock = vi.hoisted(() => vi.fn());
vi.mock("../../lib/pwrgit", () => ({
  dispatch: dispatchMock,
  subscribe: () => () => undefined
}));
import { ForkRepoDialog } from "./ForkRepoDialog";

/*
 * Oracle: the dialog opened with `prepared` against the dialog left to ask
 * for every part itself. The per-part answers (`repo:forkTargets`,
 * `repo:forkCheckoutPreflight`) say exactly what `prepared` says, but arrive
 * late, as a forge's do. The first frame must already be the frame the
 * dialog settles on — nothing appears, disappears or changes wording once
 * the late answers are in — and nothing prepared answered is asked again.
 *
 * Generated: which accounts the user can fork into (none, the source's own
 * owner among them, organizations only), whether the source is itself a
 * fork (two upstream choices), whether `prepared` answered the in-place
 * upstream for the dialog's default choice, the branch the route is drawn
 * for, and whether the user's fork already exists.
 */

const PROFILE = {
  id: "p", name: "Work", email: "dev@example.com", mono: "W",
  roots: ["/src"], onboardingCompleted: true, showInMenu: true
};
const LATE_MS = 900;

const CATALOG: CloneCatalog = {
  owners: [],
  forges: [{
    kind: "github", cli: "gh", installed: true, loggedIn: true,
    capabilities: forgeCapabilities("github"),
    hosts: [{ host: "github.com", enabled: true, loggedIn: true }]
  }]
};

function repository(nameWithOwner: string, visibility: CloneRepository["visibility"]): CloneRepository {
  const slash = nameWithOwner.indexOf("/");
  return {
    name: nameWithOwner.slice(slash + 1), owner: nameWithOwner.slice(0, slash),
    nameWithOwner, visibility, host: "github", hostname: "github.com",
    sshUrl: `git@github.com:${nameWithOwner}.git`,
    httpsUrl: `https://github.com/${nameWithOwner}.git`, localPaths: []
  };
}

const OWNER_POOL: ForgeOwner[] = [
  { login: "me", kind: "user", host: "github" },
  { login: "acme", kind: "organization", host: "github" },
  { login: "orbit", kind: "organization", host: "github" },
  // The source's own owner: never a fork target.
  { login: "pwrdrvr", kind: "organization", host: "github" }
];

type Scenario = {
  owners: ForgeOwner[];
  forkOfFork: boolean;
  preparedForDefaultUpstream: boolean;
  branch: string | null;
  existing: boolean;
};

const scenarioArb: fc.Arbitrary<Scenario> = fc.record({
  owners: fc.subarray(OWNER_POOL),
  forkOfFork: fc.boolean(),
  preparedForDefaultUpstream: fc.boolean(),
  branch: fc.constantFrom<string | null>("main", null),
  existing: fc.boolean()
});

/** Main's answers for one scenario, by the dialog's own default-target rule. */
function answers(s: Scenario) {
  const seed = repository("pwrdrvr/PwrRoute", "unknown");
  const source = repository("pwrdrvr/PwrRoute", "public");
  const targetOwner = defaultForkTarget(forkTargets(s.owners, source))?.login ?? null;
  const root = "upstream-org/PwrRoute";
  const upstreamChoices = s.forkOfFork
    ? [
        { nameWithOwner: root, url: `https://github.com/${root}` },
        { nameWithOwner: source.nameWithOwner, url: `https://github.com/${source.nameWithOwner}` }
      ]
    : [{ nameWithOwner: source.nameWithOwner, url: `https://github.com/${source.nameWithOwner}` }];
  const owner = targetOwner ?? source.owner;
  const checkout = (upstreamFor: string): ForkCheckoutPreflight => ({
    fork: {
      source,
      target: { owner, name: "PwrRoute", nameWithOwner: `${owner}/PwrRoute` },
      upstreamChoices,
      ...(targetOwner === null
        ? { blocked: { code: "self_owned" as const, message: "pwrdrvr/PwrRoute is yours — clone it instead." } }
        : s.existing
          ? { existing: { ...repository(`${owner}/PwrRoute`, "public"), localPaths: [] } }
          : {})
    },
    origin: { url: "git@github.com:pwrdrvr/PwrRoute.git", nameWithOwner: source.nameWithOwner },
    protocol: "ssh",
    upstreamRemote: { name: "upstream", existing: false },
    upstreamFor
  });
  const defaultUpstream = upstreamChoices[0]!.nameWithOwner;
  const answered = checkout(
    s.preparedForDefaultUpstream ? defaultUpstream : source.nameWithOwner
  );
  const prepared: ForkDialogPrepared = {
    catalog: CATALOG,
    owners: s.owners,
    targetOwner,
    preflight: answered.fork,
    checkoutPreflight: answered,
    preflightError: null
  };
  return { seed, prepared, checkout, defaultUpstream };
}

function frame(container: HTMLElement) {
  const submit = container.querySelector<HTMLButtonElement>(".clone-dialog__submit")!;
  return {
    body: container.querySelector(".clone-dialog__body")!.textContent,
    sections: container.querySelectorAll(".clone-dialog__body .clone-section").length,
    name: container.querySelector<HTMLInputElement>("#fork-name")?.value ?? null,
    submit: `${submit.textContent}|${submit.disabled}`
  };
}

it("opens already drawn from a prepared frame, and never redraws or re-asks it", async () => {
  vi.useFakeTimers();
  try {
    await fc.assert(
      fc.asyncProperty(scenarioArb, async (s) => {
        const { seed, prepared, checkout, defaultUpstream } = answers(s);
        dispatchMock.mockReset();
        dispatchMock.mockImplementation((channel: string, req: { upstream?: string }) => {
          const late = <T,>(value: T) =>
            new Promise((resolve) => setTimeout(() => resolve(ok(value)), LATE_MS));
          if (channel === "repo:cloneCatalog") return Promise.resolve(ok(CATALOG));
          if (channel === "forge:hosts") return Promise.resolve(ok({ overrides: {} }));
          if (channel === "repo:cloneDestinations") return Promise.resolve(ok([]));
          if (channel === "repo:forkTargets") return late(s.owners);
          if (channel === "repo:forkCheckoutPreflight") {
            return late(checkout(req.upstream ?? seed.nameWithOwner));
          }
          if (channel === "repo:searchCloneSources") return late({ repositories: [], skipped: [] });
          return new Promise(() => undefined);
        });
        const container = document.createElement("div");
        document.body.append(container);
        const root = createRoot(container);
        try {
          await act(async () => root.render(
            <ForkRepoDialog
              profile={PROFILE}
              initialSource={seed}
              inPlace={{ repoId: "r1", repoName: "PwrRoute", branch: s.branch }}
              prepared={prepared}
              onForked={() => undefined}
              onReveal={() => undefined}
              onClose={() => undefined}
            />
          ));
          const first = frame(container);

          // Focused with the seed selected, so a paste replaces it.
          const input = container.querySelector<HTMLInputElement>("#fork-source")!;
          expect(document.activeElement).toBe(input);
          expect([input.selectionStart, input.selectionEnd]).toEqual([0, input.value.length]);

          await act(async () => { await vi.advanceTimersByTimeAsync(LATE_MS * 3); });
          const asked = dispatchMock.mock.calls.map(([channel]) => channel as string);
          expect(asked).not.toContain("repo:forkTargets");
          expect(asked).not.toContain("repo:forkPreflight");

          // A fork of a fork defaults `upstream` to the root, not origin.
          if (defaultUpstream !== seed.nameWithOwner && !s.preparedForDefaultUpstream) {
            // Prepared answered about another upstream than the one shown:
            // the dialog must ask, rather than keep a stale plan.
            expect(dispatchMock).toHaveBeenCalledWith(
              "repo:forkCheckoutPreflight",
              expect.objectContaining({ upstream: defaultUpstream })
            );
            return;
          }
          expect(asked).not.toContain("repo:forkCheckoutPreflight");
          expect(frame(container)).toEqual(first);
        } finally {
          await act(async () => root.unmount());
          container.remove();
        }
      }),
      { numRuns: Number(process.env.MBT_RUNS ?? 40) }
    );
  } finally {
    vi.useRealTimers();
    vi.resetAllMocks();
  }
});
