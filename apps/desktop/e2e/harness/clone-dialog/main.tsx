import { createRoot, type Root } from "react-dom/client";
import {
  FORGE_KINDS,
  FORGE_PRODUCTS,
  err,
  forgeCapabilities,
  ok,
  type CloneDestination,
  type CloneRepository,
  type CloneSearchResult,
  type ForgeOwner,
  type ForgeStatus,
  type ForkPreflight,
  type Profile
} from "@pwrgit/shared";
import "../../../src/renderer/src/styles/app.css";
import { CloneRepoDialog } from "../../../src/renderer/src/features/sidebar/CloneRepoDialog";
import { inaccessibleRepositoryMessage } from "../../../src/main/git/clone-messages";

// The Clone dialog against a fake bridge. Every forge answer the dialog waits
// on that the layout depends on (the exact-name check, the search) is held
// until the spec settles it, so a spec can measure the frame before and after
// each answer. Every host, account and path is contrived.

/** A private GitHub Enterprise host, invented for this harness. */
export const ENTERPRISE_HOST = "github.northwind-labs.net";

type Settle<T> = (value: T) => void;
type Pending<T> = { name: string; request: unknown; settle: Settle<T> };

export type CheckOutcome =
  | { kind: "found"; repository: Partial<CloneRepository> }
  | { kind: "error"; code: string; message: string };

const pending: Pending<unknown>[] = [];
/** Every request the dialog sent, oldest first, for specs that check what a
 *  control asked main to do (`settings:open`). */
const sent: { name: string; request: unknown }[] = [];

function hold<T>(name: string, request: unknown): Promise<T> {
  return new Promise<T>((resolve) => {
    pending.push({ name, request, settle: resolve as Settle<unknown> });
  });
}

export function repository(
  nameWithOwner: string,
  hostname = "github.com",
  extra: Partial<CloneRepository> = {}
): CloneRepository {
  const [owner = "", name = ""] = nameWithOwner.split("/");
  return {
    name,
    owner,
    nameWithOwner,
    visibility: "public",
    host: "github",
    hostname,
    sshUrl: `git@${hostname}:${nameWithOwner}.git`,
    httpsUrl: `https://${hostname}/${nameWithOwner}.git`,
    localPaths: [],
    ...extra
  };
}

const BASE_OWNERS: ForgeOwner[] = [
  { login: "o-dev", kind: "user", host: "github" },
  { login: "northwind", kind: "organization", host: "github" }
];
/** Organizations a fork could land in, beyond the two above. A real account
 *  can belong to dozens. */
const MORE_ORGS = [
  "northwind-platform", "northwind-mobile", "northwind-data", "northwind-infra",
  "northwind-design", "northwind-labs", "northwind-security", "northwind-archive",
  "northwind-sandbox", "northwind-ml", "northwind-web", "northwind-ops"
];
let owners: ForgeOwner[] = BASE_OWNERS;

const destinations: CloneDestination[] = [
  { path: "/Users/o-dev/Code", root: "/Users/o-dev/Code", relativePath: "", repoCount: 12 },
  { path: "/Users/o-dev/Code/northwind", root: "/Users/o-dev/Code", relativePath: "northwind", repoCount: 4 }
];

/** The instances `gh` has reported so far. A mount can start with only
 *  github.com and let `discover()` add the rest while the dialog is open, the
 *  way a slow `gh auth status` enumeration lands after the first catalog read. */
let enterpriseKnown = true;
/** When set, `repo:forkTargets` and `repo:forkPreflight` wait for the spec. */
let holdFork = false;
/** An SSH clone failure and what main's host-key check answers, for the SSH
 *  card's shots. `null`: clones never settle, as before. */
let ssh: { gitError: string; proposal: unknown } | null = null;
/** Forks the signed-in account already holds, as `source>fork` slugs (any
 *  case). `repo:forkPreflight` answers one as `existing` only for its own
 *  source, the way main's lookup does. */
let existingForks = new Set<string>();
const listeners = new Map<string, Set<(event: unknown) => void>>();

function statuses(): ForgeStatus[] {
  return FORGE_KINDS.map((kind) => {
    const base = { kind, cli: FORGE_PRODUCTS[kind].cli, capabilities: forgeCapabilities(kind) };
    if (kind !== "github") return { ...base, installed: false, loggedIn: false, hosts: [] };
    return {
      ...base,
      installed: true,
      loggedIn: true,
      hosts: [
        { host: "github.com", enabled: true, loggedIn: true },
        ...(enterpriseKnown ? [{ host: ENTERPRISE_HOST, enabled: true, loggedIn: true }] : [])
      ]
    };
  });
}

type PreflightRequest = { source: string; hostname?: string; targetOwner: string; targetName?: string };

function preflight(request: PreflightRequest): ForkPreflight {
  const hostname = request.hostname ?? "github.com";
  const source = repository(request.source, hostname, {
    viewerCanPush: false
  });
  const name = request.targetName ?? source.name;
  const target = {
    owner: request.targetOwner,
    name,
    nameWithOwner: `${request.targetOwner}/${name}`
  };
  const existing = existingForks.has(`${source.nameWithOwner}>${target.nameWithOwner}`.toLowerCase())
    ? repository(target.nameWithOwner, hostname, {
        viewerCanPush: true,
        isFork: true,
        parent: { nameWithOwner: source.nameWithOwner, url: `https://${hostname}/${source.nameWithOwner}` }
      })
    : undefined;
  return { source, target, ...(existing === undefined ? {} : { existing }), upstreamChoices: [] };
}

const profile: Profile = {
  id: "demo",
  name: "Northwind",
  email: "o-dev@northwind-labs.net",
  mono: "N",
  roots: ["/Users/o-dev/Code"],
  onboardingCompleted: true,
  showInMenu: true
} as Profile;

const bridge = {
  profileId: "demo",
  platform: "darwin",
  appearance: { theme: "light", resolvedTheme: "light" },
  getAppMenuModel: async () => [],
  popupAppMenu: () => undefined,
  runWindowControl: async () => undefined,
  readWindowFrameState: async () => null,
  onWindowFrameState: () => () => undefined,
  dispatch: async (name: string, request: unknown): Promise<unknown> => {
    sent.push({ name, request });
    switch (name) {
      case "repo:cloneCatalog":
        return ok({ owners: owners.map((owner) => ({ ...owner, hostname: "github.com" })), forges: statuses() });
      case "repo:cloneDestinations":
        return ok(destinations);
      case "profile:suggestedRoots":
        return ok([]);
      case "forge:hosts":
        return ok({ hosts: [], overrides: { [ENTERPRISE_HOST]: "github" } });
      case "repo:forkTargets":
        if (holdFork) await hold<void>(name, request);
        return ok(owners);
      case "repo:forkPreflight":
        if (holdFork) await hold<void>(name, request);
        return ok(preflight(request as PreflightRequest));
      case "repo:clone":
        return ssh === null ? new Promise(() => undefined) : err({ code: "git_failed", message: ssh.gitError });
      case "forge:inspectSshHost":
        return ssh === null ? ok(null) : ok(ssh.proposal);
      case "repo:checkCloneSource": {
        const outcome = await hold<CheckOutcome>(name, request);
        const req = request as { nameWithOwner: string; hostname?: string };
        return outcome.kind === "found"
          ? ok(repository(req.nameWithOwner, req.hostname ?? "github.com", outcome.repository))
          : err({ kind: "remote", code: outcome.code, message: outcome.message });
      }
      case "repo:searchCloneSources": {
        // Rows alone, or rows with the instances an All search skipped.
        const answer = await hold<CloneRepository[] | CloneSearchResult>(name, request);
        return ok(Array.isArray(answer) ? { repositories: answer, skipped: [] } : answer);
      }
      default:
        return ok(null);
    }
  },
  on: (name: string, listener: (event: unknown) => void) => {
    const set = listeners.get(name) ?? new Set();
    set.add(listener);
    listeners.set(name, set);
    return () => set.delete(listener);
  }
};
(window as unknown as { pwrgit: typeof bridge }).pwrgit = bridge;
document.documentElement.dataset["platform"] = "darwin";

let root: Root | null = null;
const harness = {
  ready: (async () => {
    await Promise.all(
      [
        '400 13px "Geist Sans"', '500 11px "Geist Sans"', '600 13px "Geist Sans"', '700 14px "Geist Sans"',
        '400 11px "Geist Mono"', '500 10px "Geist Mono"', '600 11px "Geist Mono"'
      ].map((font) => document.fonts.load(font))
    );
    await document.fonts.ready;
  })(),
  mount(options: {
    theme?: "light" | "dark"; extraOrgs?: number; lateDiscovery?: boolean; holdFork?: boolean;
    ssh?: { gitError: string; proposal: unknown };
    existingForks?: { source: string; fork: string }[];
  } = {}): void {
    const theme = options.theme ?? "light";
    root?.unmount();
    pending.length = 0;
    sent.length = 0;
    enterpriseKnown = options.lateDiscovery !== true;
    holdFork = options.holdFork === true;
    ssh = options.ssh ?? null;
    existingForks = new Set((options.existingForks ?? []).map(({ source, fork }) => `${source}>${fork}`.toLowerCase()));
    owners = [
      ...BASE_OWNERS,
      ...MORE_ORGS.slice(0, options.extraOrgs ?? 0).map(
        (login): ForgeOwner => ({ login, kind: "organization", host: "github" })
      )
    ];
    if (theme === "light") document.documentElement.dataset["theme"] = "light";
    else delete document.documentElement.dataset["theme"];
    root = createRoot(document.getElementById("root")!);
    root.render(
      <CloneRepoDialog profile={profile} onCloned={() => undefined} onReveal={() => undefined} onClose={() => undefined} />
    );
  },
  /** Requests the dialog sent with this name since the last mount. */
  sent(name: string): unknown[] {
    return sent.filter((entry) => entry.name === name).map((entry) => entry.request);
  },
  /** Requests the dialog is waiting on, oldest first. */
  pending(): { name: string; request: unknown }[] {
    return pending.map(({ name, request }) => ({ name, request }));
  },
  /** Settles every held request of this name with the same answer. */
  settle(name: string, answer: unknown): number {
    let count = 0;
    for (let index = pending.length - 1; index >= 0; index--) {
      const entry = pending[index]!;
      if (entry.name !== name) continue;
      pending.splice(index, 1);
      entry.settle(answer);
      count++;
    }
    return count;
  },
  /** The CLI finishes enumerating: the Enterprise instance joins the catalog
   *  and main announces it, as `forge:statusChanged` does in the app. */
  discover(): void {
    enterpriseKnown = true;
    for (const listener of listeners.get("forge:statusChanged") ?? []) listener({});
  },
  repository,
  /** Main's own answer to a 404 on an exact name. */
  notFound(nameWithOwner: string): CheckOutcome {
    return {
      kind: "error",
      code: "repository_not_found",
      message: inaccessibleRepositoryMessage("github", nameWithOwner)
    };
  },
  /** The frame as the reader sees it, for the spec's oracle. */
  measure() {
    const body = document.querySelector<HTMLElement>(".clone-dialog__body");
    const dialog = document.querySelector<HTMLElement>(".clone-dialog");
    const results = document.querySelector<HTMLElement>(".clone-source-results");
    const below = document.querySelector<HTMLElement>(".clone-source-results ~ *, .clone-section + .clone-section");
    const scope = document.querySelector<HTMLElement>("[data-clone-scope]");
    const input = document.querySelector<HTMLElement>("#clone-source")?.closest<HTMLElement>(".clone-input-wrap") ?? null;
    if (body === null || dialog === null || results === null) return null;
    const rect = (el: HTMLElement | null) => {
      if (el === null) return null;
      const r = el.getBoundingClientRect();
      return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) };
    };
    return {
      bodyScrollWidth: body.scrollWidth,
      bodyClientWidth: body.clientWidth,
      dialogRight: Math.round(dialog.getBoundingClientRect().right),
      viewportWidth: window.innerWidth,
      resultsHeight: Math.round(results.getBoundingClientRect().height * 10) / 10,
      rows: results.querySelectorAll(".clone-source-row").length,
      resultsText: results.textContent ?? "",
      belowTop: below === null ? null : Math.round(below.getBoundingClientRect().top),
      scope: rect(scope),
      input: rect(input),
      bodyScrollTop: Math.round(body.scrollTop)
    };
  }
};
(window as unknown as { __harness: typeof harness }).__harness = harness;
