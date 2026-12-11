import { err, ok } from "@pwrgit/shared";
import type { CommandBus } from "../command-bus";
import { ContributionRateLimitError } from "./github/contribution-provider";
import type { ContributionService } from "./contribution-service";

export function registerContributionHandlers(
  bus: CommandBus,
  service: ContributionService
): void {
  // Only generic/sanitized errors cross IPC; do not log private forge payloads.
  const failure = (cause: unknown) =>
    err({
      kind: "remote" as const,
      code:
        cause instanceof ContributionRateLimitError
          ? "contribution_rate_limited"
          : "contribution_read_failed",
      ...(cause instanceof ContributionRateLimitError
        ? { detail: cause.retryAt }
        : {}),
      message:
        cause instanceof Error
          ? cause.message
          : "Contribution analytics could not be read."
    });
  bus.register("contribution:ledger-hosts", ({ profileId }) => {
    try {
      return ok(service.savedHosts(profileId));
    } catch (cause) {
      return failure(cause);
    }
  });
  bus.register("contribution:ledger-find", ({ profileId, host, login }) => {
    try {
      return ok(service.findLedger(profileId, host, login));
    } catch (cause) {
      return failure(cause);
    }
  });
  bus.register("contribution:ledger-verify", async ({ profileId, host }) => {
    try {
      return ok(await service.verifyLedger(profileId, host));
    } catch (cause) {
      return failure(cause);
    }
  });
  bus.register("contribution:ledger-read", (req) => {
    try {
      return ok(service.readLedger(req));
    } catch (cause) {
      return failure(cause);
    }
  });
  bus.register("contribution:ledger-progress", (req) => {
    try {
      return ok(service.ledgerProgress(req));
    } catch (cause) {
      return failure(cause);
    }
  });
  bus.register("contribution:ledger-sync", async (req) => {
    try {
      return ok(
        await service.syncLedger(req, req.mode, req.timezone, req.requested)
      );
    } catch (cause) {
      return failure(cause);
    }
  });
  bus.register("contribution:ledger-cancel", async (req) => {
    try {
      await service.cancelLedger(req);
      return ok(null);
    } catch (cause) {
      return failure(cause);
    }
  });
  bus.register("contribution:ledger-clear", async (req) => {
    try {
      await service.clearLedger(req);
      return ok(null);
    } catch (cause) {
      return failure(cause);
    }
  });
}
