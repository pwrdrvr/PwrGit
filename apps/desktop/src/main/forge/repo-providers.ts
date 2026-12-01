import { GitCafeRepoProvider } from "./gitcafe/repo-provider";
import { FORGE_KINDS, type ForgeKind } from "@pwrgit/shared";
import { GitHubRepoProvider } from "./github/repo-provider";
import { GitLabRepoProvider } from "./gitlab/repo-provider";
import type { ForgeRepoProvider, ForgeRepoRegistry } from "./repo-provider";

/**
 * How each product builds the repository provider the clone and fork dialogs
 * reach through `ForgeRepoRegistry`.
 *
 * Each factory builds both the implicit CLI default and explicitly targeted
 * instances, including the public SaaS hostname.
 *
 * The value is bound to its key (`ForgeRepoProvider & { host: K }`) because
 * `ForgeRepoRegistry.register` keys off `provider.host`, NOT off the key this
 * table is walked by. Without the binding, an entry whose builder returns the
 * wrong product type-checks, and `get("github", "ghe.acme.com")` then hands
 * back a provider that spawns the other product's CLI against a GitHub
 * Enterprise host.
 *
 * This was two hand-written `forges.register(...)` calls in `index.ts`, which
 * is the shape that loses a product in silence: an unregistered forge makes
 * `ForgeRepoRegistry.get()` answer null, and callers report that as
 * `unsupported_host` — so clone and fork would say the host is not supported on
 * a machine whose CLI is installed and signed in, with nothing naming the
 * omission. As a record, `tsc` asks for the entry.
 */
const REPO_PROVIDERS: Readonly<{
  [K in ForgeKind]: (hostname?: string) => ForgeRepoProvider & { host: K };
}> = {
  github: (hostname) => new GitHubRepoProvider(undefined, hostname),
  gitlab: (hostname) => new GitLabRepoProvider(undefined, hostname),
  gitcafe: (hostname) => new GitCafeRepoProvider(undefined, hostname)
};

/** Register every product's real repository provider. Not called under the E2E
 *  forge fixture, which supplies its own registry. */
export function registerRepoProviders(registry: ForgeRepoRegistry): void {
  for (const kind of FORGE_KINDS) {
    const build = REPO_PROVIDERS[kind];
    registry.register(build(), build);
  }
}
