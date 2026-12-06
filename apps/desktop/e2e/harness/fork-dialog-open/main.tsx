import { createRoot, type Root } from "react-dom/client";
import {
  ok,
  type CloneRepository,
  type ForgeOwner,
  type ForkCheckoutPreflight,
  type ForkDialogPrepared,
  type ForgeStatus,
  type Profile
} from "@pwrgit/shared";
import "../../../src/renderer/src/styles/app.css";
import { ForkRepoDialog } from "../../../src/renderer/src/features/sidebar/ForkRepoDialog";

/*
 * Fork… pressed on a checkout, with a forge as slow as a real one: accounts
 * answer at 1.5s and the in-place preflight at 2.2s, the timings that moved
 * the dialog three times (see `fork-dialog-open.spec.ts`). `repo:forkDialogPrepare`
 * answers all of it at once, at 1s.
 *
 * Two ways to open it:
 * - `fill`: the dialog mounts at once and asks for each part itself — what
 *   it did before, and what it still does when prepare is too slow;
 * - `prepared`: the App's way now: a status pill while prepare runs, then the
 *   dialog, mounted once with the answer.
 *
 * Everything is contrived: an invented person, accounts and repository.
 */

const TARGETS_MS = 1500;
const PREFLIGHT_MS = 2200;
const PREPARE_MS = 1000;
const noop = (): void => undefined;
const later = <T,>(ms: number, value: T): Promise<T> =>
  new Promise((resolve) => setTimeout(() => resolve(value), ms));

const github: ForgeStatus = {
  kind: "github", cli: "gh", installed: true, loggedIn: true,
  capabilities: {
    batchedBranchLookup: true, batchedCommitAssociation: true, changeSizeAndTimeline: true,
    commitAuthorIdentity: true, commitSignatures: true, forkDefaultBranchOnly: true, addToMergeQueue: false
  },
  hosts: [{ host: "github.com", enabled: true, loggedIn: true }]
};
const catalog = { owners: [], forges: [github] };

const seed: CloneRepository = {
  owner: "orbit-labs", name: "rocket", nameWithOwner: "orbit-labs/rocket", visibility: "unknown",
  host: "github", hostname: "github.com", sshUrl: "", httpsUrl: "", localPaths: []
};
const source: CloneRepository = {
  ...seed, visibility: "public", viewerCanPush: true,
  sshUrl: "git@github.com:orbit-labs/rocket.git", httpsUrl: "https://github.com/orbit-labs/rocket.git"
};
const owners: ForgeOwner[] = [
  { login: "dana", kind: "user", host: "github" },
  { login: "northwind", kind: "organization", host: "github" },
  { login: "acme-tools", kind: "organization", host: "github" }
];
const checkout: ForkCheckoutPreflight = {
  fork: {
    source,
    target: { owner: "dana", name: "rocket", nameWithOwner: "dana/rocket" },
    upstreamChoices: [{ nameWithOwner: "orbit-labs/rocket", url: "https://github.com/orbit-labs/rocket" }]
  },
  origin: { url: "git@github.com:orbit-labs/rocket.git", nameWithOwner: "orbit-labs/rocket" },
  protocol: "ssh",
  upstreamRemote: { name: "upstream", existing: false },
  upstreamFor: "orbit-labs/rocket"
};
/** What a paste over the seed finds: another team's repository. */
const comet: CloneRepository = {
  owner: "northwind", name: "comet", nameWithOwner: "northwind/comet", visibility: "public",
  host: "github", hostname: "github.com", viewerCanPush: false,
  sshUrl: "git@github.com:northwind/comet.git", httpsUrl: "https://github.com/northwind/comet.git", localPaths: []
};
const prepared: ForkDialogPrepared = {
  catalog, owners, targetOwner: "dana",
  preflight: checkout.fork, checkoutPreflight: checkout, preflightError: null
};

const bridge = {
  profileId: "personal",
  platform: "darwin",
  appearance: { theme: "dark", resolvedTheme: "dark" },
  dispatch: async (name: string) => {
    switch (name) {
      case "repo:cloneCatalog": return ok(catalog);
      case "forge:hosts": return ok({ overrides: {} });
      case "repo:cloneDestinations":
        return ok([{ path: "/Users/dana/src", root: "/Users/dana/src", relativePath: "", repoCount: 12 }]);
      case "repo:searchCloneSources": return later(400, ok({ repositories: [comet], skipped: [] }));
      case "repo:forkPreflight":
        return later(600, ok({
          source: comet,
          target: { owner: "dana", name: "comet", nameWithOwner: "dana/comet" },
          upstreamChoices: [{ nameWithOwner: "northwind/comet", url: "https://github.com/northwind/comet" }]
        }));
      case "repo:forkTargets": return later(TARGETS_MS, ok(owners));
      case "repo:forkCheckoutPreflight": return later(PREFLIGHT_MS, ok(checkout));
      default: return new Promise(() => undefined);
    }
  },
  on: () => () => undefined
};
(window as unknown as { pwrgit: typeof bridge }).pwrgit = bridge;
document.documentElement.dataset["platform"] = "darwin";

const PROFILE: Profile = {
  id: "personal", name: "Personal", email: "dana@example.com", mono: "P",
  roots: ["/Users/dana/src"], onboardingCompleted: true, showInMenu: true
};

function Dialog({ withPrepared }: { withPrepared?: ForkDialogPrepared }) {
  return (
    <ForkRepoDialog
      profile={PROFILE}
      initialSource={seed}
      inPlace={{ repoId: "r1", repoName: "rocket", branch: "main" }}
      {...(withPrepared === undefined ? {} : { prepared: withPrepared })}
      onForked={noop}
      onReveal={noop}
      onClose={noop}
    />
  );
}

function Pill() {
  return (
    <div className="removal-toast" role="status">
      <span className="removal-toast__spinner" />
      <span>Getting ready to fork {seed.nameWithOwner}…</span>
    </div>
  );
}

/** Layout shift and control movement from the dialog's first frame on. */
type Metrics = { cls: number; submitMoved: number; heights: number[]; mountedAt: number | null };
let metrics: Metrics = { cls: 0, submitMoved: 0, heights: [], mountedAt: null };
let stop: (() => void) | null = null;

function watch(startedAt: number): void {
  stop?.();
  metrics = { cls: 0, submitMoved: 0, heights: [], mountedAt: null };
  const observer = new PerformanceObserver((list) => {
    for (const entry of list.getEntries() as (PerformanceEntry & { value: number; hadRecentInput: boolean })[]) {
      if (!entry.hadRecentInput) metrics.cls += entry.value;
    }
  });
  observer.observe({ type: "layout-shift" });
  let firstTop: number | null = null;
  let frame = 0;
  const sample = () => {
    const dialog = document.querySelector<HTMLElement>(".clone-dialog");
    const submit = document.querySelector<HTMLElement>(".clone-dialog__submit");
    // From the end of the panel's entry rise (a transform, not layout).
    const rising =
      dialog !== null &&
      [dialog, dialog.parentElement].some((el) =>
        el?.getAnimations().some((animation) => animation.playState === "running")
      );
    if (dialog !== null && submit !== null && !rising) {
      metrics.mountedAt ??= performance.now() - startedAt;
      const top = submit.getBoundingClientRect().top;
      firstTop ??= top;
      metrics.submitMoved = Math.max(metrics.submitMoved, Math.abs(top - firstTop));
      const height = Math.round(dialog.getBoundingClientRect().height);
      if (metrics.heights.at(-1) !== height) metrics.heights.push(height);
    }
    frame = requestAnimationFrame(sample);
  };
  sample();
  stop = () => {
    observer.disconnect();
    cancelAnimationFrame(frame);
  };
}

let root: Root | null = null;
const harness = {
  ready: Promise.all(
    ['400 13px "Geist Sans"', '600 12px "Geist Sans"', '500 11px "Geist Mono"', '600 9px "Geist Mono"'].map((f) => document.fonts.load(f))
  ),
  mount(variant: "fill" | "prepared", theme: "light" | "dark"): void {
    root?.unmount();
    if (theme === "light") document.documentElement.dataset["theme"] = "light";
    else delete document.documentElement.dataset["theme"];
    root = createRoot(document.getElementById("root")!);
    const startedAt = performance.now();
    watch(startedAt);
    if (variant === "fill") {
      root.render(<Dialog />);
      return;
    }
    const mine = root;
    mine.render(<Pill />);
    void later(PREPARE_MS, prepared).then((answer) => {
      if (root === mine) mine.render(<Dialog withPrepared={answer} />);
    });
  },
  metrics: (): Metrics => metrics
};
(window as unknown as { __harness: typeof harness }).__harness = harness;
