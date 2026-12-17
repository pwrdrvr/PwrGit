import { err, ok } from "@pwrgit/shared";
import type { CommandBus } from "../command-bus";
import { emitEvent } from "../ipc";
import type { CloneService } from "./clone-service";
import { runInNewRoot, type NewRootService } from "../profiles/new-root";

export function registerCloneHandlers(
  bus: CommandBus,
  clones: CloneService,
  /** Ask the forge about the new checkout, as a fetch does. The sidebar's
   *  reload would only ask from a window that is open on this profile. */
  refreshIdentity?: (repoId: string) => void,
  /** Clone into a folder the profile does not have yet (card 5a). */
  newRoots?: {
    service: NewRootService;
    rootsChanged: () => void;
    scanExisting: (profileId: string) => void;
  }
): void {
  const active = new Map<string, AbortController>();
  bus.register("repo:cloneCatalog", (req) => clones.catalog(req.profileId));
  bus.register("repo:cloneDestinations", (req) =>
    clones.destinations(req.profileId, req.includeNested)
  );
  bus.register("repo:searchCloneSources", (req) =>
    clones.searchSources(req.profileId, req.query, req.host, req.hostname, {
      viewerForks: req.viewerForks === true
    })
  );
  bus.register("repo:checkCloneSource", (req) =>
    clones.checkSource(req.profileId, req.nameWithOwner, req.host, req.hostname, {
      viewerForks: req.viewerForks === true
    })
  );
  bus.register("repo:checkLocalCloneSource", (req) =>
    clones.checkLocalSource(req.profileId, req.path)
  );
  bus.register("repo:clone", async (req, ctx) => {
    if (active.has(req.operationId)) {
      return err({
        kind: "validation",
        code: "duplicate_operation",
        message: "That clone operation is already running."
      });
    }
    const controller = new AbortController();
    active.set(req.operationId, controller);
    try {
      const result = await runInNewRoot(
        newRoots?.service,
        req.profileId,
        req.newRoot,
        req.parentPath,
        (parentPath) =>
          clones.clone(
            { ...req, parentPath },
            (progress) => {
              emitEvent("repo:cloneProgress", {
                operationId: req.operationId,
                profileId: req.profileId,
                progress
              });
            },
            ctx.signal ? AbortSignal.any([ctx.signal, controller.signal]) : controller.signal,
            ctx.checkCheckoutRoot
          ),
        {
          rootsChanged: () => newRoots?.rootsChanged(),
          scanExisting: () => newRoots?.scanExisting(req.profileId)
        }
      );
      if (result.ok) {
        emitEvent("repo:changed", { profileId: req.profileId });
        refreshIdentity?.(result.value.id);
      }
      return result;
    } finally {
      active.delete(req.operationId);
    }
  });
  bus.register("repo:cancelClone", (req) => {
    active.get(req.operationId)?.abort({
      kind: "git",
      code: "aborted",
      message: "Clone canceled."
    });
    return ok(null);
  });
}
