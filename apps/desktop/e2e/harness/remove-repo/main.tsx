import { createRoot, type Root } from "react-dom/client";
import { ok, type RemovalBranch, type RemovalCheckout, type Repo, type RepoRemovalReview } from "@pwrgit/shared";
import "../../../src/renderer/src/styles/app.css";
import { RemoveRepositoryDialog } from "../../../src/renderer/src/features/sidebar/RemoveRepositoryDialog";

// The Remove repository dialog against a fake bridge, with a review of as many
// loose branches as a scenario asks for. Every name, path and count is
// contrived. The spec answers every row, then measures what is left of the
// list once the discard warning and the name gate are showing.

const DAY = 86_400_000;
const daysAgo = (days: number): string => new Date(Date.now() - days * DAY).toISOString();

const TOPICS = [
  "ledger-rounding", "cache-warmup", "invoice-retry", "harbor-tls", "queue-backoff",
  "audit-export", "search-ranking", "batch-import", "rate-limits", "session-expiry",
  "pdf-render", "locale-dates", "webhook-replay", "tenant-split", "metrics-gauge"
];
const PREFIXES = ["fix", "feat", "chore", "perf", "refactor"];

function branch(index: number): RemovalBranch {
  const prefix = PREFIXES[index % PREFIXES.length]!;
  const topic = TOPICS[index % TOPICS.length]!;
  return {
    name: `${prefix}/${topic}${index >= TOPICS.length ? `-${Math.floor(index / TOPICS.length) + 1}` : ""}`,
    unpushed: 1 + ((index * 7) % 19),
    pushRemote: null,
    committedAt: daysAgo(95 + ((index * 13) % 60))
  };
}

const checkout = (over: Partial<RemovalCheckout>): RemovalCheckout => ({
  worktreeId: "wt",
  branch: "feat/x",
  head: "4b1d2c9e0f7a6b5c4d3e2f1a0b9c8d7e6f5a4b3c",
  path: "/Users/demo/src/harbor-api",
  isPrimary: false,
  missing: false,
  locked: false,
  uncommitted: 0,
  untracked: 0,
  conflicted: 0,
  unpushed: 0,
  upstream: null,
  inProgress: null,
  pushRemote: null,
  bytes: 1_800_000_000,
  bytesPartial: false,
  inspectError: null,
  committedAt: daysAgo(92),
  ...over
});

function review(branches: number): RepoRemovalReview {
  return {
    repoId: "repo-harbor",
    profileId: "demo",
    name: "HarborAPI",
    path: "/Users/demo/src/HarborAPI",
    remotes: [],
    checkouts: [
      checkout({
        worktreeId: "wt-ledger",
        branch: "feat/ledger-export",
        path: "/Users/demo/src/HarborAPI-ledger-export",
        uncommitted: 4,
        untracked: 2,
        unpushed: 3,
        committedAt: daysAgo(101)
      }),
      checkout({
        worktreeId: "wt-main",
        branch: "main",
        path: "/Users/demo/src/HarborAPI",
        isPrimary: true,
        uncommitted: 2,
        untracked: 3,
        bytes: 5_400_000_000,
        committedAt: daysAgo(90)
      })
    ],
    stashes: { count: 0, newestSubject: null, newestAt: null },
    branches: Array.from({ length: branches }, (_, i) => branch(i)),
    reviewedAt: new Date().toISOString()
  };
}

let current = review(27);
const bridge = {
  profileId: "demo",
  platform: "darwin",
  appearance: { theme: "light" },
  dispatch: async (name: string) => {
    switch (name) {
      case "repo:removalReview":
        return ok(current);
      case "appearance:read":
        return ok({ theme: "light" });
      default:
        return ok(null);
    }
  },
  on: () => () => undefined
};
(window as unknown as { pwrgit: typeof bridge }).pwrgit = bridge;
document.documentElement.dataset["platform"] = "darwin";

const repo: Repo = {
  id: "repo-harbor",
  name: "HarborAPI",
  path: "/Users/demo/src/HarborAPI",
  profileId: "demo",
  pinned: false,
  worktrees: []
};

const rect = (el: Element | null) => {
  if (el === null) return null;
  const r = el.getBoundingClientRect();
  return { top: r.top, bottom: r.bottom, height: r.height };
};

let root: Root | null = null;
const harness = {
  ready: (async () => {
    await Promise.all(
      ['500 12.5px "Geist Sans"', '600 13px "Geist Sans"', '600 11px "Geist Sans"', '600 13px "Geist Mono"'].map((font) =>
        document.fonts.load(font)
      )
    );
    await document.fonts.ready;
  })(),
  mount(options: { branches: number; theme?: "light" | "dark" }): void {
    current = review(options.branches);
    if ((options.theme ?? "light") === "light") document.documentElement.dataset["theme"] = "light";
    else delete document.documentElement.dataset["theme"];
    root?.unmount();
    root = createRoot(document.getElementById("root")!);
    root.render(
      <RemoveRepositoryDialog repo={repo} platform="darwin" onClose={() => undefined} onOpenWorktree={() => undefined} />
    );
  },
  /** The frame as the reader sees it. */
  measure() {
    const dialog = document.querySelector(".modal--remove-repo");
    const list = document.querySelector(".remove-repo__list");
    const button = document.querySelector(".modal__create--danger");
    return {
      viewportHeight: window.innerHeight,
      dialog: rect(dialog),
      list: rect(list),
      listClientHeight: list?.clientHeight ?? 0,
      discards: rect(document.querySelector(".remove-repo__discards")),
      gate: rect(document.querySelector(".remove-repo__gate input")),
      button: rect(button),
      undecided: /need(s)? a choice/.test(document.querySelector(".remove-repo__status")?.textContent ?? "")
    };
  }
};
(window as unknown as { __harness: typeof harness }).__harness = harness;
