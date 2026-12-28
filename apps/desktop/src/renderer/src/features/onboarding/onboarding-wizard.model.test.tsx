// @vitest-environment jsdom
import fc from "fast-check";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { err, ok, type Profile, type RepoSearchResult } from "@pwrgit/shared";

const mocks = vi.hoisted(() => ({ dispatch: vi.fn() }));
vi.mock("../../lib/pwrgit", () => ({ dispatch: mocks.dispatch, subscribe: () => () => undefined }));
vi.mock("../settings/useForgeStatuses", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../settings/useForgeStatuses")>()),
  useForgeStatuses: () => undefined
}));

import { OnboardingWizard } from "./OnboardingWizard";

/**
 * Setup against an in-process main that answers late, out of order, with a
 * refusal, or not at all. The reader presses what is on screen and enabled.
 *
 * - Only the reader changes the step. A folder being made may open Done, and
 *   only for a reader still waiting on that step.
 * - The folders shown are the folders the profile has.
 * - Setup closes once, and never before it saved what it was closed with.
 */
const HOME = "/Users/rowan";
/** Another profile's folder: main refuses it (`root_overlap`). */
const TAKEN = `${HOME}/client`;
const FOLDERS = [`${HOME}/code`, `${HOME}/oss`, TAKEN] as const;
const REFUSED = "~/client is already in the profile “Client”.";

type Op =
  | { op: "next" }
  | { op: "back" }
  | { op: "close" }
  | { op: "choose"; answer: "find" | "pick" | "home" }
  | { op: "add" }
  | { op: "remove"; index: number }
  | { op: "name"; value: string }
  | { op: "answer"; pick: number; how: "ok" | "refused" | "throws"; folder: number };

type Pending = { name: string; settle: (how: "ok" | "refused" | "throws", folder: number) => void };

const PROFILE: Profile = {
  id: "personal",
  name: "Personal",
  email: "",
  mono: "P",
  roots: [],
  onboardingCompleted: false,
  showInMenu: true
};
const FOUND: RepoSearchResult = {
  home: HOME,
  folders: [
    {
      path: FOLDERS[1],
      display: "~/oss",
      isRepository: false,
      repositories: [{ key: "k", name: "acme", checkouts: [`${FOLDERS[1]}/acme`], primaryFound: true, indexable: true }],
      worktreeCount: 0,
      ownerFolders: 0,
      checked: true,
      selectable: true,
      note: null
    }
  ],
  foldersOpened: 4,
  stoppedEarly: null,
  includedProtected: false,
  protectedSkipped: [],
  refused: [],
  cloudSkipped: [],
  protectedAskFirst: false,
  homeIsRepository: false
};
const TITLES: Record<string, string> = {
  "Welcome to PwrGit": "welcome",
  "Commit author": "identity",
  "Where are your repositories?": "repos-choose",
  "Choose folders": "repos-pick",
  "Choose a folder for your repositories": "repos-home",
  "No repositories yet": "done",
  "Setup complete": "done"
};

let container: HTMLDivElement | undefined;
let root: Root | undefined;
async function close(): Promise<void> {
  if (root !== undefined) await act(async () => root!.unmount());
  container?.remove();
  root = container = undefined;
}

type Run = {
  roots: string[];
  identity: { authorName: string; email: string } | null;
  dismissed: number;
  opened: number;
  pending: Pending[];
  step: () => string;
  text: () => string;
  shown: () => string[];
};

async function replay(ops: readonly Op[], start: "identity" | "repos-choose" = "identity"): Promise<Run> {
  await close();
  const run: Run = {
    roots: [],
    identity: null,
    dismissed: 0,
    opened: 0,
    pending: [],
    text: () => container?.textContent ?? "",
    step: () => {
      const title = container?.querySelector(".onboarding-wizard__title")?.textContent ?? "";
      if (container?.querySelector(".repo-search") != null) return "repos-find";
      if (/ is ready$/.test(title)) return "done";
      if (/^(Scanning|Found|No folders added|No repositories found)/.test(title)) return "repos-scan";
      return TITLES[title] ?? (container?.querySelector(".forge-strip, [role=tablist]") != null ? "forges" : title);
    },
    shown: () =>
      [...(container?.querySelectorAll(".onboarding-wizard__root-path") ?? [])].map((el) => el.textContent ?? "")
  };
  const later = <T,>(name: string, answer: (how: "ok" | "refused", folder: number) => T): Promise<T> =>
    new Promise((resolve, reject) =>
      run.pending.push({
        name,
        settle: (how, folder) =>
          how === "throws" ? reject(new Error(`${name} threw`)) : resolve(answer(how, folder))
      })
    );
  const refusal = { kind: "validation" as const, code: "refused", message: "refused" };
  mocks.dispatch.mockImplementation((name: string) => {
    switch (name) {
      case "git:readIdentity":
        return later(name, () => ok({ name: "Rowan Vale", email: "rowan@example.test", conditionalDirs: [] }));
      case "profile:suggestedRoots":
        return Promise.resolve(
          ok(["projects", "github", "git"].map((leaf) => ({ name: leaf, path: `${HOME}/${leaf}`, display: `~/${leaf}`, exists: false })))
        );
      case "repo:searchHome":
        // Another view in this window can take the search over (`superseded`).
        return later(name, (how) =>
          how === "ok" ? ok(FOUND) : err({ ...refusal, code: "superseded", message: "A newer search replaced this one." })
        );
      case "profile:createRoot": {
        // Main makes and adds the folder at once; the scan after it is slow.
        const path = `${HOME}/projects`;
        return later(name, (how) => {
          if (how === "refused") return err(refusal);
          if (!run.roots.includes(path)) run.roots = [...run.roots, path];
          return ok({ path, created: true, repos: [] });
        });
      }
      default:
        return Promise.resolve(ok({ forges: [], hosts: [] }));
    }
  });

  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () =>
    root!.render(
      <OnboardingWizard
        profile={PROFILE}
        repos={[]}
        isReplay={false}
        initialStep={start}
        pickDirectories={() =>
          later("pick", (how, folder) => (how === "ok" ? [FOLDERS[folder % FOLDERS.length]!] : []))
        }
        onSetRoots={async (_id, next) => {
          // Main stores or refuses the list as it arrives; only the scan waits.
          if (next.some((path) => path === TAKEN && !run.roots.includes(path)))
            return later("setRoots", () => REFUSED);
          run.roots = next;
          return new Promise((resolve) =>
            // A handler answers with a Result; it does not throw.
            run.pending.push({ name: "setRoots", settle: () => resolve(null) })
          );
        }}
        onSetIdentity={async (_id, identity) => {
          return later("identity", (how) => {
            if (how === "refused") return "refused";
            run.identity = identity;
            return null;
          });
        }}
        onDismiss={() => {
          run.dismissed += 1;
        }}
        onOpenClone={() => {
          run.opened += 1;
        }}
      />
    )
  );

  const press = (label: RegExp): boolean => {
    const found = [...container!.querySelectorAll("button")].find((b) => label.test((b.getAttribute("aria-label") ?? b.textContent ?? "").trim()));
    if (found === undefined || found.disabled) return false;
    found.click();
    return true;
  };
  const NEXT = ".onboarding-wizard__next";
  for (const op of ops) {
    if (run.dismissed > 0) break;
    const before = run.step();
    let arrived: string | undefined;
    await act(async () => {
      switch (op.op) {
        case "next": {
          const next = container!.querySelector<HTMLButtonElement>(NEXT)!;
          if (!next.disabled) next.click();
          break;
        }
        case "back":
          press(/^Back$/);
          break;
        case "close":
          press(/^Close setup$/);
          break;
        case "choose":
          container!.querySelector<HTMLInputElement>(`.repo-choice__input[value="${op.answer}"]`)?.click();
          break;
        case "add":
          press(/^Add folders…$/);
          break;
        case "remove":
          container!.querySelectorAll<HTMLButtonElement>(".onboarding-wizard__root-remove")[op.index]?.click();
          break;
        case "name": {
          const input = container!.querySelector<HTMLInputElement>(".onboarding-wizard__input");
          if (input === null) break;
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, op.value);
          input.dispatchEvent(new Event("input", { bubbles: true }));
          break;
        }
        case "answer": {
          const next = run.pending.splice(op.pick % Math.max(1, run.pending.length), 1)[0];
          arrived = next?.name;
          next?.settle(op.how, op.folder);
        }
      }
    });
    if (op.op === "answer" && !(arrived === "profile:createRoot" && before === "repos-home"))
      expect(run.step(), `${arrived} moved the reader off ${before}`).toBe(before);
    expect(run.dismissed).toBeLessThanOrEqual(1);
  }
  return run;
}

async function settle(run: Run): Promise<void> {
  for (let turns = 0; run.pending.length; turns++) {
    if (turns > 100) throw new Error("setup never settled");
    await act(async () => run.pending.shift()!.settle("ok", 0));
  }
}

/** Walk to the folder list the way a reader would, and read it. */
async function foldersShown(run: Run): Promise<string[]> {
  for (let guard = 0; run.step() !== "repos-pick"; guard++) {
    if (guard > 12) throw new Error(`stuck on ${run.step()}`);
    const early = ["welcome", "identity", "forges", "repos-choose"].includes(run.step());
    await act(async () => {
      if (run.step() === "repos-choose")
        container!.querySelector<HTMLInputElement>('.repo-choice__input[value="pick"]')!.click();
    });
    await act(async () => {
      const buttons = [...container!.querySelectorAll("button")];
      if (early) container!.querySelector<HTMLButtonElement>(".onboarding-wizard__next")!.click();
      else buttons.find((b) => b.textContent === "Back")!.click();
    });
    while (run.pending.length) await act(async () => run.pending.shift()!.settle("refused", 0));
  }
  return run.shown();
}

const op: fc.Arbitrary<Op> = fc.oneof(
  { weight: 5, arbitrary: fc.constant<Op>({ op: "next" }) },
  { weight: 3, arbitrary: fc.constant<Op>({ op: "back" }) },
  { weight: 2, arbitrary: fc.record({ op: fc.constant("choose" as const), answer: fc.constantFrom("find" as const, "pick" as const, "home" as const) }) },
  { weight: 2, arbitrary: fc.constant<Op>({ op: "add" }) },
  { weight: 2, arbitrary: fc.record({ op: fc.constant("remove" as const), index: fc.nat(2) }) },
  { weight: 1, arbitrary: fc.record({ op: fc.constant("name" as const), value: fc.constantFrom("", "Rowan") }) },
  {
    weight: 6,
    arbitrary: fc.record({
      op: fc.constant("answer" as const),
      pick: fc.nat(3),
      how: fc.constantFrom("ok" as const, "ok" as const, "refused" as const, "throws" as const),
      folder: fc.nat(2)
    })
  }
);

afterEach(close);

const next: Op = { op: "next" };
const back: Op = { op: "back" };
const choose = (answer: "find" | "pick" | "home"): Op => ({ op: "choose", answer });
const answer = (how: "ok" | "refused" | "throws" = "ok", folder = 0, pick = 1): Op => ({ op: "answer", how, folder, pick });

describe("Setup", () => {
  it("moves only for the reader and shows the profile's folders", { timeout: 120_000 }, async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(op, { maxLength: 24 }), async (ops) => {
        const run = await replay(ops, "repos-choose");
        if (run.dismissed > 0) return;
        await settle(run);
        if (run.dismissed > 0) return;
        const shown = await foldersShown(run);
        expect([...shown].sort()).toEqual([...run.roots].sort());
      }),
      { numRuns: Number(process.env["MBT_RUNS"] ?? 40) }
    );
  });

  it("leaves a reader who went Back where they are when the new folder is ready", () =>
    replay([choose("home"), next, next, back, answer()], "repos-choose"));

  it("does not list a folder another profile has, and says why", async () => {
    const run = await replay([choose("pick"), next, answer("ok", 2), answer()], "repos-choose");
    expect(run.step()).toBe("repos-pick");
    expect(run.shown()).toEqual([]);
    expect(run.text()).toContain(REFUSED);
  });

  it("keeps a folder removed while the picker was open removed", async () => {
    const run = await replay(
      [choose("pick"), next, answer("ok", 0), answer(), { op: "add" }, { op: "remove", index: 0 }, answer("ok", 1)],
      "repos-choose"
    );
    await settle(run);
    expect(run.roots).toEqual([FOLDERS[1]]);
    expect(run.shown()).toEqual([FOLDERS[1]]);
  });

  it("does not fill in a name the reader has cleared", async () => {
    await replay([{ op: "name", value: "R" }, { op: "name", value: "" }, answer("ok", 0, 0)]);
    expect(container!.querySelector<HTMLInputElement>(".onboarding-wizard__input")!.value).toBe("");
  });

  it("stays open and says so when the commit author could not be saved", async () => {
    const run = await replay(
      [{ op: "name", value: "Rowan" }, answer("ok", 0, 0), next, next, choose("home"), next, next, answer("ok", 0, 0), next, answer("refused", 0, 0)]
    );
    expect(run.step()).toBe("done");
    expect(run.dismissed).toBe(0);
    expect(run.text()).toContain("refused");
  });

  it("does not open Clone for a reader who closed Setup first", async () => {
    const run = await replay(
      [answer("ok", 0, 0), next, next, choose("home"), next, next, answer("ok", 0, 0)]
    );
    await act(async () => container!.querySelector<HTMLButtonElement>(".start-door")!.click());
    await act(async () => container!.querySelector<HTMLButtonElement>("[aria-label='Close setup']")!.click());
    await settle(run);
    expect([run.dismissed, run.opened]).toEqual([1, 0]);
  });

  it("says why when a search could not be asked for", async () => {
    const run = await replay([choose("find"), next, answer("throws")], "repos-choose");
    expect(run.text()).toContain("Try again");
  });

  it("stops saying it is searching when another view took the search", async () => {
    const run = await replay([choose("find"), next, answer("refused")], "repos-choose");
    expect(run.text()).not.toContain("Searching");
    expect(run.text()).toContain("Try again");
  });
});
