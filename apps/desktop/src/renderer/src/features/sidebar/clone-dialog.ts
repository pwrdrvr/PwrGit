import {
  forgeCliNames,
  forgeCloneUrls,
  forgeKindForCli,
  forgeProduct,
  forgeSaasHost,
  forgeSignInCommand,
  isForgeKind,
  publishesSshHostKeys,
  searchableForgeInstances,
  isSafeProjectPath,
  parseForgeRemote,
  type CloneDestination,
  type CloneRepository,
  type CloneSearchSkip,
  type ForgeHost,
  type ForgeHostMap,
  type ForgeKind,
  type ForgeStatus
} from "@pwrgit/shared";

/** One forge instance the Clone dialog can name before anything is typed. */
export type CloneSearchInstance = {
  host: ForgeKind;
  hostname: string;
  /** `searched`: enabled and signed in, so "All" asks it. The other two are
   *  shown, muted, with the reason, so a missing instance is not a mystery. */
  state: "searched" | "signed_out" | "off";
  /** What to do about it, for the muted states. */
  hint?: string;
};

/**
 * Every instance an installed CLI knows about, in inventory order, each
 * marked with whether "All" searches it.
 *
 * The searched subset is exactly `searchableForgeInstances` — that function
 * decides what the search asks, and this one only adds the instances it
 * skips, so the list the user reads cannot disagree with the search that
 * runs (`clone-dialog.property.test.ts` holds that).
 */
export function cloneSearchInstances(statuses: readonly ForgeStatus[]): CloneSearchInstance[] {
  const searched = new Set(
    searchableForgeInstances(statuses).map((instance) => `${instance.host}|${instance.hostname}`)
  );
  const seen = new Set<string>();
  const rows: CloneSearchInstance[] = [];
  for (const status of statuses) {
    if (!status.installed) continue;
    const hosts = status.assumedHost ? [...status.hosts, status.assumedHost] : status.hosts;
    const named = hosts.length === 0 && status.loggedIn
      ? [{ host: forgeProduct(status.kind).saasHost, enabled: true, loggedIn: true }]
      : hosts;
    for (const row of named) {
      const key = `${status.kind}|${row.host}`;
      if (seen.has(key)) continue;
      seen.add(key);
      if (searched.has(key)) {
        rows.push({ host: status.kind, hostname: row.host, state: "searched" });
      } else if (!row.enabled) {
        rows.push({ host: status.kind, hostname: row.host, state: "off", hint: "Off in Settings → Forges" });
      } else {
        rows.push({
          host: status.kind,
          hostname: row.host,
          state: "signed_out",
          hint: `Signed out. Run ${forgeSignInCommand(status.kind, row.host)}`
        });
      }
    }
  }
  return rows;
}

/**
 * The "Search in" select's entries that open Settings → Forges on one
 * product's card, one per product in Settings' order.
 *
 * They make the select worth opening with one signed-in instance or none: it
 * used to be disabled then, while still drawn as live, and nothing in the
 * dialog said where another forge is added. The value is never a hostname (a
 * hostname has no `/`), so a pick of one can never be read as a scope.
 */
export function cloneScopeSettingsValue(kind: ForgeKind): string {
  return `settings/forges/${kind}`;
}

/** Keys that step a CLOSED native select to another option and fire
 *  `change` on the spot, with no menu shown and nothing picked. Typeahead does
 *  that everywhere; plain arrows, Home/End and PageUp/PageDown do it on Windows
 *  and Linux, where Alt+arrow, F4 and Space open the menu instead. On macOS the
 *  arrows open the menu. Space opens the menu too, except while a typeahead
 *  is live (`typing`: a printable key landed under a second ago), when
 *  Chromium searches with it: "add gitl" steps onto GitLab's entry. A Settings
 *  entry reached this way is passed over: typing "a" on "Search in" opened
 *  Settings in real Chromium. */
export function stepsClosedSelect(key: string, altKey: boolean, mac: boolean, typing: boolean): boolean {
  if (key === " ") return typing;
  if (key.length === 1) return true;
  if (mac || altKey) return false;
  return ["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End", "PageUp", "PageDown"].includes(key);
}

/** The product a "Search in" value opens in Settings, or null for a scope. */
export function cloneScopeSettingsKind(value: string): ForgeKind | null {
  const kind = value.startsWith("settings/forges/") ? value.slice("settings/forges/".length) : null;
  return isForgeKind(kind) ? kind : null;
}

/**
 * One line naming every instance an All search asked that failed, or null.
 *
 * Drawn under the rows, so a repository missing from them is not read as
 * "does not exist" when its instance was never searched. A lapsed sign-in
 * names the CLI command that fixes it.
 */
export function skippedInstancesLine(skipped: readonly CloneSearchSkip[]): string | null {
  if (skipped.length === 0) return null;
  const reasons = skipped.map((skip) => {
    if (skip.code === "forge_login_required" && skip.host !== "other") {
      return `${skip.hostname} (signed out: run ${forgeSignInCommand(skip.host, skip.hostname)})`;
    }
    return `${skip.hostname} (${skip.message})`;
  });
  return `Not searched: ${reasons.join("; ")}`;
}

/** `gh repo clone X` / `glab repo clone X` pasted straight from a terminal.
 *  The CLI in the command names the forge, which is worth honouring — it is
 *  more specific than the dialog's current host. Built from the product
 *  registry so a product whose CLI nobody remembered to add to a hand-written
 *  alternation is not silently unrecognised here.
 *
 *  Escaped, because a registry entry is data and this is the one place data
 *  becomes code: an unescaped `.` in a CLI name would widen the match, and an
 *  unbalanced `(` or `[` would throw `SyntaxError` while this module is being
 *  evaluated — taking the whole clone dialog down rather than failing on the
 *  paste. The alternation stays capturing: `forgeKindForCli` reads group 1. */
const CLI_CLONE = new RegExp(
  `^(${forgeCliNames().map(escapeRegExp).join("|")})\\s+repo\\s+clone\\s+(\\S+)$`,
  "i"
);

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** A terminal handshake for the exact SSH endpoint, with no trust bypass. */
export function sshHostVerificationCommand(error: string, remote: string): string | null {
  if (!/host key verification failed|REMOTE HOST IDENTIFICATION HAS CHANGED/i.test(error)) return null;
  let target: string;
  let port = "";
  if (remote.startsWith("ssh://")) {
    try {
      const url = new URL(remote);
      if (url.password !== "") return null;
      target = `${url.username === "" ? "" : `${url.username}@`}${url.hostname}`;
      port = url.port;
    } catch {
      return null;
    }
  } else {
    if (remote.includes("://")) return null;
    const match = /^(?:([\w.-]+)@)?(\[[\da-fA-F:]+\]|[\w.-]+):.+$/.exec(remote);
    if (match === null) return null;
    target = `${match[1] === undefined ? "" : `${match[1]}@`}${match[2]}`;
  }
  // Keep the copied command safe in both POSIX shells and PowerShell.
  if (!/^[\w.\-@:[\]]+$/.test(target)) return null;
  return `ssh -T -o StrictHostKeyChecking=ask${port === "" ? "" : ` -p ${port}`} -- '${target}'`;
}

/** How the SSH card opens, before anything has been checked.
 *
 *  - `changed`: SSH already holds a different key for this server. That is
 *    the one failure worth alarm, and the card stays red.
 *  - `check-published`: a first connection to a host whose forge publishes
 *    its keys (github.com, gitlab.com on port 22). This is the normal path for
 *    a new machine and PwrGit can answer it, so the card is calm and leads with
 *    a green check. Trusting still takes a click after the check matches.
 *  - `check-yourself`: a first connection anywhere else. Nothing can vouch
 *    for the key, so the user compares it with the host's administrator. */
export type SshHostCardStance = "changed" | "check-published" | "check-yourself";

export function sshHostCardStance(
  error: string,
  remote: string,
  kind: ForgeHost,
  hostname: string
): SshHostCardStance {
  if (/REMOTE HOST IDENTIFICATION HAS CHANGED/i.test(error)) return "changed";
  if (kind === "other" || !publishesSshHostKeys(kind, hostname)) return "check-yourself";
  // Main compares against the published list on port 22 only; a card that
  // promised a check main then answers with "unpublished" would mislead.
  if (remote.startsWith("ssh://")) {
    try {
      const port = new URL(remote).port;
      if (port !== "" && port !== "22") return "check-yourself";
    } catch {
      return "check-yourself";
    }
  }
  return "check-published";
}

/** Path forms whose meaning does not depend on the app process's cwd. Actual
 * existence and Git validity are checked in main, where filesystem access
 * belongs. */
export function localRepositoryPath(input: string): string | null {
  const trimmed = input.trim();
  if (
    /^~(?:$|[\\/])/.test(trimmed) ||
    /^[\\/]/.test(trimmed) ||
    /^[A-Za-z]:[\\/]/.test(trimmed)
  ) {
    return trimmed;
  }
  return null;
}

export function defaultHostname(host: ForgeHost): string {
  return forgeSaasHost(host);
}

/** What a row you have already forked gains. Less than the 40 points that
 *  separate an exact name (110) from the best partial match (70), so a fork
 *  leads among rows that match equally well and never jumps an exact name or
 *  an exact slug. `clone-dialog.property.test.ts` holds both promises. */
export const VIEWER_FORK_BONUS = 35;

/**
 * Order search results for display. Ranks, never filters.
 *
 * The forge did the matching — it can hit a description or a topic this
 * scoring knows nothing about — so a row that survived the search always
 * survives this. All this decides is what lands under the cursor: an exact
 * slug first, then a name that starts with what was typed. A repository you
 * have forked (`viewerForks`, answered with the rows) leads among equals.
 */
export function rankCloneRepositories(
  repositories: CloneRepository[],
  query: string,
  limit = 80
): CloneRepository[] {
  const exact = query.trim().toLowerCase();
  return repositories
    .map((repository) => {
      const name = repository.name.toLowerCase();
      const full = repository.nameWithOwner.toLowerCase();
      const score =
        (full === exact ? 100 : 0) +
        (name === exact ? 60 : 0) +
        (name.startsWith(exact) ? 40 : 0) +
        (full.startsWith(exact) ? 20 : 0) +
        (name.includes(exact) ? 10 : 0) +
        ((repository.viewerForks?.length ?? 0) > 0 ? VIEWER_FORK_BONUS : 0);
      return { repository, score };
    })
    .sort(
      (a, b) =>
        b.score - a.score ||
        (b.repository.updatedAt ?? "").localeCompare(
          a.repository.updatedAt ?? ""
        ) ||
        a.repository.nameWithOwner.localeCompare(b.repository.nameWithOwner)
    )
    .slice(0, limit)
    .map((entry) => entry.repository);
}

function pathSegments(path: string): string[] {
  return path.split(/[\\/]+/).filter(Boolean);
}

export function cloneDestinationLabel(destination: CloneDestination): string {
  const rootName = pathSegments(destination.root).at(-1) ?? destination.root;
  const relative = destination.relativePath.replaceAll("\\", "/");
  return relative === "" ? `${rootName}/` : `${rootName}/${relative}/`;
}

export function filterCloneDestinations(
  destinations: CloneDestination[],
  query: string
): CloneDestination[] {
  const terms = query
    .trim()
    .toLowerCase()
    .split(/[^a-z0-9_.-]+/)
    .filter(Boolean);
  return destinations.filter((destination) => {
    const text = `${cloneDestinationLabel(destination)} ${destination.path}`.toLowerCase();
    return terms.every((term) => text.includes(term));
  });
}

export function cloneDestinationSelectionIndex(
  destinations: CloneDestination[],
  selectedPath: string | null
): number {
  if (selectedPath === null) return 0;
  const index = destinations.findIndex(
    (destination) => destination.path === selectedPath
  );
  return index === -1 ? 0 : index;
}

/** An input that names one exact repository, and the forge it names it on. */
export type ExactRepository = {
  host: ForgeHost;
  hostname: string;
  nameWithOwner: string;
};

/**
 * Resolve an exact repository from what the user typed or pasted.
 *
 * A full remote URL names its own forge and wins. A bare `owner/name` cannot
 * — the same slug exists on both — so it falls back to `defaultHost`, which
 * is the selected instance's kind. With a null default, only inputs that
 * name their own forge resolve.
 *
 * `hosts` is the map `useForgeHostMap` reads over `forge:hosts`, and it is
 * what makes a self-managed instance resolve at all: a hostname is not
 * evidence of which forge runs on it, so without an entry `gitlab.acme.io` is
 * `other` — the same honest no-op `git.acme.com` has always been.
 */
export function exactRepository(
  input: string,
  defaultHost: ForgeHost | null = "github",
  hosts: ForgeHostMap = {},
  hostname?: string
): ExactRepository | null {
  const trimmed = input.trim();
  if (localRepositoryPath(trimmed) !== null) return null;
  const cliClone = CLI_CLONE.exec(trimmed);
  const candidate = cliClone?.[2] ?? trimmed;
  const cliHost: ForgeHost | null =
    cliClone?.[1] === undefined ? null : forgeKindForCli(cliClone[1]);

  // A URL is only parsed as one when it actually carries a scheme or an
  // scp-style `user@host:` prefix. `parseForgeRemote` would otherwise read a
  // bare `owner/name` as an scp remote whose host is the owner.
  const isUrl =
    /^(?:https?|ssh|git):\/\//i.test(candidate) ||
    /^[^\s/]+@[^\s:/]+:/.test(candidate);
  if (isUrl) {
    const remote = parseForgeRemote(candidate, hosts);
    if (remote === null || !isSafeProjectPath(remote.nameWithOwner)) return null;
    return {
      host: remote.host,
      hostname: remote.hostname,
      nameWithOwner: remote.nameWithOwner
    };
  }

  const nameWithOwner = candidate.replace(/\.git$/i, "").replace(/^\/+|\/+$/g, "");
  if (!isSafeProjectPath(nameWithOwner)) return null;
  const host = cliHost ?? defaultHost;
  if (host === null) return null;
  return { host, hostname: (host === defaultHost ? hostname : undefined) ?? defaultHostname(host), nameWithOwner };
}

/** A stand-in for a repository the forge would not confirm — no CLI, not
 *  signed in, or a host PwrGit cannot place. Its visibility is `unknown`, not
 *  `public`: the whole point of the third state is that we must not guess
 *  this one.
 *
 *  Takes the already-resolved `ExactRepository` rather than the raw input.
 *  Re-parsing is what loses the instance: by the time this is needed the
 *  dialog may have rewritten its query to the bare slug, and a slug resolves
 *  to the forge's SaaS hostname — so the URLs offered would point at
 *  github.com's repository of that name, not the one the user pasted. */
export function unverifiedCloneRepository(
  exact: ExactRepository | null
): CloneRepository | null {
  if (exact === null) return null;
  const slash = exact.nameWithOwner.lastIndexOf("/");
  return {
    name: exact.nameWithOwner.slice(slash + 1),
    owner: exact.nameWithOwner.slice(0, slash),
    nameWithOwner: exact.nameWithOwner,
    description: "Not verified — clone with SSH or HTTPS",
    visibility: "unknown",
    host: exact.host,
    hostname: exact.hostname,
    ...forgeCloneUrls(exact.hostname, exact.nameWithOwner),
    localPaths: []
  };
}

export function moveCloneSelection(
  current: number,
  direction: -1 | 1,
  resultCount: number
): number {
  if (resultCount === 0) return 0;
  return Math.min(Math.max(current + direction, 0), resultCount - 1);
}

export function cloneRepositoryAtSelection(
  repositories: CloneRepository[],
  selection: number
): CloneRepository | undefined {
  return repositories[selection] ?? repositories[0];
}
