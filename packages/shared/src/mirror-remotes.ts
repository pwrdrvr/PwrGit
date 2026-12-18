import { parseForgeRemote, type ForgeHostMap } from "./forge-remote";
import { matchesForkSyncRepository } from "./fork-sync";
import { isForgeKind, type RemoteEndpoint } from "./types";

/**
 * Mirror remotes: a remote the user declared should follow the repository's
 * source, the way a fork follows its upstream.
 *
 * A forge can confirm a fork on its own host (fork sync's siblings), but it
 * cannot vouch for a copy on another forge: a GitLab project made from a GitHub
 * repository is a fork to neither. So a mirror is never inferred. The user turns
 * it on, and from then on fork sync treats the remote like a confirmed sibling
 * fork with one restriction: a mirror follows only the source's default branch.
 */

/** One declared mirror eligible to receive the source's default branch. */
export type MirrorSyncRemote = {
  remote: string;
  hostname: string;
  nameWithOwner: string;
};

/** Why a remote cannot be a mirror, or null when it can. */
export type MirrorRefusal = "is_source" | "not_a_forge" | "push_url_differs" | "same_repository";

/**
 * Whether `remote` may be declared a mirror of `sourceRemote`.
 *
 * - The source itself is never its own mirror.
 * - The remote must name one forge repository, on fetch and on every push URL,
 *   so a push can be bound to that repository (`verifiedForkPushUrl`).
 * - A remote naming the same repository as the source is an alias, not a copy.
 */
export function mirrorRefusal(
  remote: string,
  endpoints: readonly RemoteEndpoint[],
  sourceRemote: string | null,
  hosts: ForgeHostMap = {}
): MirrorRefusal | null {
  if (remote === sourceRemote) return "is_source";
  const endpoint = endpoints.find((entry) => entry.name === remote);
  if (endpoint === undefined) return "not_a_forge";
  const repo = parseForgeRemote(endpoint.fetchUrl, hosts);
  if (repo === null || !isForgeKind(repo.host)) return "not_a_forge";
  const pushUrls = endpoint.pushUrls ?? [endpoint.pushUrl];
  if (pushUrls.length === 0 || !pushUrls.every((url) => matchesForkSyncRepository(url, repo, hosts))) {
    return "push_url_differs";
  }
  const source = sourceRemote === null
    ? undefined
    : endpoints.find((entry) => entry.name === sourceRemote);
  const sourceRepo = source === undefined ? null : parseForgeRemote(source.fetchUrl, hosts);
  if (
    sourceRepo !== null &&
    sourceRepo.hostname === repo.hostname &&
    sourceRepo.nameWithOwner.toLowerCase() === repo.nameWithOwner.toLowerCase()
  ) {
    return "same_repository";
  }
  return null;
}

/**
 * The declared mirrors that fork sync may push to, in remote order.
 *
 * `mirrors` is the stored declaration. A declared remote that no longer
 * qualifies (re-pointed at the source, given a second push URL) drops out here
 * rather than being pushed to: the declaration stays, and the Remotes section
 * says why it is idle.
 */
export function mirrorSyncRemotes(
  endpoints: readonly RemoteEndpoint[],
  mirrors: ReadonlySet<string>,
  options: { sourceRemote: string | null; trackedRemote: string | null; hosts?: ForgeHostMap }
): MirrorSyncRemote[] {
  if (mirrors.size === 0) return [];
  const hosts = options.hosts ?? {};
  const out: MirrorSyncRemote[] = [];
  for (const endpoint of endpoints) {
    if (!mirrors.has(endpoint.name) || endpoint.name === options.trackedRemote) continue;
    if (mirrorRefusal(endpoint.name, endpoints, options.sourceRemote, hosts) !== null) continue;
    const repo = parseForgeRemote(endpoint.fetchUrl, hosts)!;
    out.push({ remote: endpoint.name, hostname: repo.hostname, nameWithOwner: repo.nameWithOwner });
  }
  return out;
}

/**
 * A short remote name for a repository on `url`'s host, for a remote added
 * where its own name is taken: `gitlab` for gitlab.com or gitlab.example.com,
 * else the host's second-level label (`example` for git.example.com).
 * Suffixed `-2`, `-3`… past names in `taken`.
 */
export function remoteNameForHost(url: string, taken: ReadonlySet<string>, hosts: ForgeHostMap = {}): string {
  const parsed = parseForgeRemote(url, hosts);
  const hostname = parsed?.hostname ?? "";
  const labels = hostname.split(".").filter((label) => label !== "");
  const known = labels.find((label) => /^(github|gitlab|bitbucket|codeberg|gitea|forgejo)$/i.test(label));
  const base = (known ?? labels[labels.length - 2] ?? labels[0] ?? "mirror")
    .toLowerCase()
    .replace(/[^a-z0-9._-]/g, "-") || "mirror";
  if (!taken.has(base)) return base;
  for (let n = 2; n < 1000; n += 1) {
    const candidate = `${base}-${n}`;
    if (!taken.has(candidate)) return candidate;
  }
  return `${base}-${Date.now()}`;
}
