import { NO_OPTIONAL_LOCKS, type GitExec } from "./dugite";

function capture(remoteRef: string, pattern: string): string | null {
  const star = pattern.indexOf("*");
  if (star === -1) return pattern === remoteRef ? "" : null;
  if (pattern.indexOf("*", star + 1) !== -1) return null;
  const prefix = pattern.slice(0, star);
  const suffix = pattern.slice(star + 1);
  return remoteRef.startsWith(prefix) && remoteRef.endsWith(suffix) && remoteRef.length >= prefix.length + suffix.length
    ? remoteRef.slice(prefix.length, remoteRef.length - suffix.length) : null;
}

/** Match exact and pattern fetch mappings, including negative exclusions.
 * Tracked Pull and automatic checks only write remote-tracking refs. */
export function mappedTrackingRefs(remoteRef: string, refspecs: readonly string[]): string[] {
  if (refspecs.some((refspec) => refspec.startsWith("^") && capture(remoteRef, refspec.slice(1)) !== null)) return [];
  const destinations = new Set<string>();
  for (const refspec of refspecs) {
    const positive = refspec.startsWith("+") ? refspec.slice(1) : refspec;
    const colon = positive.indexOf(":");
    if (colon === -1 || positive.startsWith("^")) continue;
    const from = positive.slice(0, colon);
    const to = positive.slice(colon + 1);
    const captured = capture(remoteRef, from);
    if (captured === null || from.includes("*") !== to.includes("*")) continue;
    const destination = to.replace("*", () => captured);
    if (destination.startsWith("refs/remotes/") && destination !== "refs/remotes/" && !destination.includes("*")) {
      destinations.add(destination);
    }
  }
  return [...destinations];
}

type WatchSource = { remote: string; branch: string };

/** Decode Git's NUL-separated config once per listing. Invert only the
 * requested page/preview, never every ref in the repository. */
export function watchMappings(stdout: string) {
  const config = new Map<string, string[]>();
  const mappings = new Map<string, string[]>();
  for (const record of stdout.split("\0")) {
    const newline = record.indexOf("\n");
    if (newline < 0) continue;
    const key = record.slice(0, newline);
    const values = config.get(key) ?? [];
    values.push(record.slice(newline + 1));
    config.set(key, values);
    const remote = /^remote\.(.+)\.fetch$/.exec(key)?.[1];
    if (remote) mappings.set(remote, values);
  }
  // Standard namespaces are indexed by remote name. Only custom patterns
  // need reverse matching on each page row. Prefer the longest configured
  // standard prefix when remote names themselves contain slashes.
  const standard = new Set<string>();
  const custom: Array<{ remote: string; from: string; to: string }> = [];
  for (const [remote, specs] of mappings) {
    for (const spec of specs) {
      const [from, to] = spec.replace(/^\+/, "").split(":");
      if (!from?.startsWith("refs/heads/") || !to) continue;
      if (from === "refs/heads/*" && to === `refs/remotes/${remote}/*`) standard.add(remote);
      else custom.push({ remote, from, to });
    }
  }
  const destination = ({ remote, branch }: WatchSource): string | null => {
    const refs = mappedTrackingRefs("refs/heads/" + branch, mappings.get(remote) ?? []);
    return refs.length === 1 ? refs[0]! : null;
  };
  function local(branch: string): WatchSource | null {
    const remote = config.get(`branch.${branch}.remote`)?.at(-1);
    const merges = config.get(`branch.${branch}.merge`);
    if (!remote || remote === "." || merges?.length !== 1 || !merges[0]?.startsWith("refs/heads/")) return null;
    const source = { remote, branch: merges[0].slice("refs/heads/".length) };
    return destination(source) ? source : null;
  }
  function tracking(ref: string): WatchSource | null {
    let found: WatchSource | null = null;
    const short = ref.slice("refs/remotes/".length);
    for (let i = short.lastIndexOf("/"); i > 0; i = short.lastIndexOf("/", i - 1)) {
      const remote = short.slice(0, i);
      if (!standard.has(remote)) continue;
      const source = { remote, branch: short.slice(i + 1) };
      if (destination(source) === ref) found = source;
      break;
    }
    for (const { remote, from, to } of custom) {
      const value = capture(ref, to);
      if (value === null) continue;
      const branch = from.slice("refs/heads/".length).replace("*", () => value);
      const source = { remote, branch };
      if (destination(source) !== ref) continue;
      if (found && (found.remote !== remote || found.branch !== branch)) return null;
      found = source;
    }
    return found;
  }
  return { local, tracking, destination };
}

export async function readWatchMappings(git: GitExec, cwd: string) {
  const raw = await git(["config", "--null", "--get-regexp", "^remote\\..*\\.fetch$"], cwd, NO_OPTIONAL_LOCKS);
  return watchMappings(raw.ok && raw.value.exitCode === 0 ? raw.value.stdout : "");
}
