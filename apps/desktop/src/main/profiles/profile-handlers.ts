import {
  canonicalForgeHostname,
  err,
  isProfileAvatar,
  isProfileThemeOverride,
  ok,
  rootOverlapMessage,
  type Profile,
  type BranchReveal
} from "@pwrgit/shared";
import type { CommandBus } from "../command-bus";
import { emitEvent } from "../ipc";
import type { ProfileService } from "./profile-service";

export type ProfileHandlerDeps = {
  /** Rebuild profile-derived state and repaint an open profile window. */
  onChanged?: (profile: Profile) => void;
  /** Open-or-focus the window bound to a profile (one window per profile). */
  openWindow: (
    profileId: string,
    revealRepoId?: string,
    revealWorktreeId?: string,
    revealBranch?: BranchReveal
  ) => boolean;
  /** Hand a queued reveal to the window that just booted for a profile. */
  consumeReveal: (
    profileId: string
  ) => {
    repoId: string;
    worktreeId: string | null;
    branch: BranchReveal | null;
  } | null;
  /** Close any window bound to the deleted profile and move focus to the
   *  surviving active profile. */
  onDeleted?: (deletedProfileId: string, activeProfileId: string) => void;
  /** The profile order changed; the Profiles menu and its shortcuts follow. */
  onReordered?: () => void;
};

function invalidForgeHosts(value: unknown): string | null {
  if (!Array.isArray(value)) {
    return "Forge hosts must be a list of hostnames";
  }
  for (const entry of value) {
    if (typeof entry !== "string" || canonicalForgeHostname(entry) === null) {
      return "Each forge host must be a valid hostname";
    }
  }
  return null;
}

export function registerProfileHandlers(
  bus: CommandBus,
  profiles: ProfileService,
  deps: ProfileHandlerDeps
): void {
  const { onChanged, openWindow, consumeReveal, onDeleted } = deps;

  bus.register("profile:list", () => ok(profiles.snapshot()));
  bus.register("profile:openWindow", (req) => {
    const opened = openWindow(
      req.profileId,
      req.revealRepoId,
      req.revealWorktreeId,
      req.revealBranch
    );
    if (!opened) {
      return err({
        kind: "profile",
        code: "not_found",
        message: `No profile "${req.profileId}"`
      });
    }
    emitEvent("profile:changed", profiles.snapshot());
    return ok(null);
  });

  bus.register("window:consumeReveal", (req) => {
    const reveal = consumeReveal(req.profileId);
    return ok({
      repoId: reveal?.repoId ?? null,
      worktreeId: reveal?.worktreeId ?? null,
      branch: reveal?.branch ?? null
    });
  });

  bus.register("profile:update", (req) => {
    if (req.name !== undefined && req.name.trim() === "") {
      return err({
        kind: "validation",
        code: "name_required",
        message: "Profile name can't be empty"
      });
    }
    if (req.email !== undefined && req.email.trim() === "") {
      return err({
        kind: "validation",
        code: "email_required",
        message: "Commit email can't be empty"
      });
    }
    if (req.showInMenu !== undefined && typeof req.showInMenu !== "boolean") {
      return err({
        kind: "validation",
        code: "show_in_menu_invalid",
        message: "Show in Profiles menu must be on or off"
      });
    }
    if (
      req.theme !== undefined &&
      req.theme !== null &&
      !isProfileThemeOverride(req.theme)
    ) {
      return err({
        kind: "validation",
        code: "theme_invalid",
        message: "Profile theme must inherit the app setting, Dark, or Light"
      });
    }
    if (req.forgeHosts !== undefined && req.forgeHosts !== null) {
      const problem = invalidForgeHosts(req.forgeHosts);
      if (problem !== null) {
        return err({
          kind: "validation",
          code: "forge_hosts_invalid",
          message: problem
        });
      }
    }
    if (req.avatar !== undefined && req.avatar !== null && !isProfileAvatar(req.avatar)) {
      return err({
        kind: "validation",
        code: "avatar_invalid",
        message: "Profile icon must be the monogram or one of the domain's icons"
      });
    }
    const profile = profiles.update(req);
    if (profile === null) {
      return err({
        kind: "profile",
        code: "not_found",
        message: `No profile "${req.profileId}"`
      });
    }
    emitEvent("profile:changed", profiles.snapshot());
    onChanged?.(profile);
    return ok(profile);
  });

  bus.register("profile:reorder", (req) => {
    // The renderer is not trusted to send the shape the type promises; a
    // malformed list is a refused request, never a throw across the bus.
    if (
      !Array.isArray(req.profileIds) ||
      !req.profileIds.every((id) => typeof id === "string")
    ) {
      return err({
        kind: "validation",
        code: "profile_order_invalid",
        message: "A profile order must be a list of profile ids"
      });
    }
    const reordered = profiles.reorder(req.profileIds);
    if (!reordered.ok) return reordered;
    emitEvent("profile:changed", reordered.value);
    deps.onReordered?.();
    return reordered;
  });

  bus.register("profile:completeOnboarding", (req) => {
    const profile = profiles.completeOnboarding(req.profileId);
    if (profile === null) {
      return err({
        kind: "profile",
        code: "not_found",
        message: `No profile "${req.profileId}"`
      });
    }
    // The snapshot carries `onboardingCompleted`, and every window reads the
    // flag to decide whether to mount the wizard — so a second window on the
    // same profile stops offering setup the moment the first one finishes it.
    emitEvent("profile:changed", profiles.snapshot());
    onChanged?.(profile);
    return ok(profile);
  });

  bus.register("profile:create", (req) => {
    if (req.name.trim() === "") {
      return err({
        kind: "validation",
        code: "name_required",
        message: "Profile name is required"
      });
    }
    if (req.email.trim() === "") {
      return err({
        kind: "validation",
        code: "email_required",
        message: "Commit email is required"
      });
    }
    if (req.theme !== undefined && !isProfileThemeOverride(req.theme)) {
      return err({
        kind: "validation",
        code: "theme_invalid",
        message: "Profile theme must inherit the app setting, Dark, or Light"
      });
    }
    if (req.forgeHosts !== undefined) {
      const problem = invalidForgeHosts(req.forgeHosts);
      if (problem !== null) {
        return err({
          kind: "validation",
          code: "forge_hosts_invalid",
          message: problem
        });
      }
    }
    if (req.avatar !== undefined && !isProfileAvatar(req.avatar)) {
      return err({
        kind: "validation",
        code: "avatar_invalid",
        message: "Profile icon must be the monogram or one of the domain's icons"
      });
    }
    const overlap = profiles.addedRootOverlaps(null, req.roots ?? [])[0];
    if (overlap !== undefined) {
      return err({ kind: "validation", code: "root_overlap", message: rootOverlapMessage(overlap) });
    }
    const profile = profiles.create(req);
    emitEvent("profile:changed", profiles.snapshot());
    onChanged?.(profile);
    return ok(profile);
  });

  bus.register("profile:delete", (req) => {
    const result = profiles.delete(req);
    if (!result.ok) return result;

    onDeleted?.(
      result.value.deletedProfileId,
      result.value.activeProfileId
    );
    emitEvent("profile:changed", {
      activeProfileId: result.value.activeProfileId,
      profiles: result.value.profiles
    });
    const activeProfile = result.value.profiles.find(
      (profile) => profile.id === result.value.activeProfileId
    );
    if (activeProfile !== undefined) onChanged?.(activeProfile);
    return result;
  });
}
