import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { isAbsolute } from "node:path";
import checkoutSkill from "../../../../../packages/mcp-server/skills/pwrgit-checkouts/SKILL.md?raw";
import { err, forgeAllowsPathDepth, forgeCapabilities, isSafeProjectPath, type ForgeKind, type ClonedRepo, type PwrGitError, type Result } from "@pwrgit/shared";
import type { AppBackend } from "@pwrgit/mcp-server";
import type { CommandBus, CommandContext } from "../command-bus";
import type { ProfileService } from "../profiles/profile-service";

function checkoutError(error: Pick<PwrGitError, "code" | "checkoutState">): Error {
  // Git and forge helpers may put credentials anywhere in stderr. Only send
  // application error codes and recovery guidance across the MCP boundary.
  const code = /^[a-z][a-z0-9_]{0,63}$/.test(error.code) ? error.code : "checkout_failed";
  const guidance = error.checkoutState === "remote_created"
    ? "The remote fork exists. Check the destination before recovering the checkout."
    : error.checkoutState === "cloned" || code === "clone_index_failed"
      ? "The checkout exists. Finish upstream setup or indexing in PwrGit."
      : "See the PwrGit desktop log for details.";
  return new Error(`${code}: ${guidance}`);
}

function checkoutResult(result: Result<ClonedRepo>, hostname: string, repository: string) {
  if (!result.ok) {
    const diagnostic = checkoutError(result.error);
    throw new Error(`${hostname}/${repository}: ${diagnostic.message}`);
  }
  const { id, profileId, path } = result.value;
  return { id, profileId, path, hostname, repository, ...(result.value.upstreamFailure ? { warning: "Checkout indexed. Finish upstream setup in Refs → Remotes." } : {}) };
}

export function createCheckoutBackend(
  bus: CommandBus,
  profiles: Pick<ProfileService, "get">,
  forgeForHostname: (hostname: string) => { kind: ForgeKind | null; enabled: boolean } | null
): NonNullable<AppBackend["checkouts"]> {
  function checkoutContext(profileId: string, parentPath: string, signal: AbortSignal): CommandContext {
    // MCP has authorized this canonical parent. Consult the live profile again
    // before the remote fork and directory creation after forge I/O.
    const checkCheckoutRoot = (parent: string) => {
      const allowed = parent === parentPath && profiles.get(profileId)?.roots.some(root => {
        try {
          return isAbsolute(root) && realpathSync.native(root) === parent;
        } catch {
          return false;
        }
      });
      if (!allowed) return err<PwrGitError>({
        kind: "validation",
        code: "checkout_root_required",
        message: "Choose a registered repository folder from the selected PwrGit profile."
      });
    };
    const denied = checkCheckoutRoot(parentPath);
    if (denied) throw new Error(`${denied.error.code}: ${denied.error.message}`);
    return { signal, checkCheckoutRoot };
  }
  const resolveKind = (hostname: string, hint: ForgeKind | undefined, needsCli: boolean): ForgeKind => {
    const forge = forgeForHostname(hostname);
    const known = forge?.kind;
    if (needsCli && !(known && forge.enabled)) throw new Error(`forge_host_off: Enable ${hostname} in Settings → Forges.`);
    if (known && hint && known !== hint) throw new Error(`PwrGit has ${hostname} configured as ${known}.`);
    const kind = known ?? hint;
    if (!kind) throw new Error(`Specify the forge product for ${hostname}, or configure it in Settings → Forges.`);
    return kind;
  };
  const validatePath = (host: ForgeKind, path: string) => {
    if (path.length > 1000 || !isSafeProjectPath(path) || !forgeAllowsPathDepth(host, path.split("/").length)) throw new Error(`invalid_repository: Invalid path depth for ${host}.`);
  };
  return {
    skill: checkoutSkill,
    async clone({ repository, history, upstream, host, ...destination }, signal) {
      signal.throwIfAborted();
      const context = checkoutContext(destination.profileId, destination.parentPath, signal);
      const kind = resolveKind(destination.hostname, host, destination.protocol === "cli" || upstream !== undefined);
      validatePath(kind, repository);
      if (upstream) validatePath(kind, upstream);
      return checkoutResult(await bus.dispatch("repo:clone", {
        ...destination, host: kind, operationId: randomUUID(), nameWithOwner: repository,
        ...(history ? { history } : {}), ...(upstream ? { upstream } : {})
      }, context), destination.hostname, repository.replace(/\.git$/i, ""));
    },
    async fork({ repository, targetOwner, targetName, host: hint, ...destination }, signal, authorizeWrite) {
      signal.throwIfAborted();
      const { hostname, profileId } = destination;
      const context = checkoutContext(profileId, destination.parentPath, signal);
      const host = resolveKind(hostname, hint, true);
      validatePath(host, repository);
      if (targetOwner) validatePath(host, targetOwner + "/" + (targetName ?? repository.split("/").at(-1)));
      if (destination.defaultBranchOnly && !forgeCapabilities(host).forkDefaultBranchOnly) {
        throw new Error(`Forking only the default branch is unsupported on ${hostname}.`);
      }
      const owners = await bus.dispatch("repo:forkTargets", { host, hostname });
      if (!owners.ok) throw checkoutError(owners.error);
      const owner = owners.value.find(candidate => targetOwner === undefined
        ? candidate.kind === "user" : candidate.login.toLowerCase() === targetOwner.toLowerCase());
      if (!owner) throw new Error(`Fork target ${targetOwner ?? "(signed-in user)"} unavailable on ${hostname}. Check the account in Settings → Forges.`);
      signal.throwIfAborted();
      const preflight = await bus.dispatch("repo:forkPreflight", {
        profileId, source: repository, host, hostname, targetOwner: owner.login,
        ...(targetName ? { targetName } : {})
      });
      if (!preflight.ok) throw checkoutError(preflight.error);
      if (preflight.value.blocked) throw checkoutError(preflight.value.blocked);
      const source = preflight.value.source.nameWithOwner;
      validatePath(host, source);
      validatePath(host, preflight.value.target.nameWithOwner);
      if (preflight.value.target.name !== preflight.value.target.nameWithOwner.split("/").at(-1)) {
        throw new Error("invalid_repository: The fork name must be one directory name.");
      }
      signal.throwIfAborted();
      return checkoutResult(await bus.dispatch("repo:fork", {
        ...destination, host, operationId: randomUUID(), source, upstream: source,
        defaultBranchOnly: destination.defaultBranchOnly ?? forgeCapabilities(host).forkDefaultBranchOnly,
        targetName: preflight.value.target.name,
        targetOwner: owner.login, targetOwnerKind: owner.kind
      }, { ...context, authorizeFork: async () => {
        await authorizeWrite();
        resolveKind(hostname, host, true);
        signal.throwIfAborted();
      } }), hostname, preflight.value.target.nameWithOwner);
    }
  };
}
