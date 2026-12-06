import {
  DEFAULT_GIT_LAUNCH_COOLDOWN_MS,
  DEFAULT_GIT_LAUNCH_LOG_INTERVAL_MS,
  DEFAULT_GIT_LAUNCH_MAX_LAUNCHES,
  DEFAULT_GIT_LAUNCH_WINDOW_MS,
  extractGitSubcommand,
  formatGitLaunchCircuitLogPayload,
  GitLaunchCircuitBreaker,
  GitLaunchCircuitOpenError,
  gitLaunchCircuitBreaker,
  isGitLaunchCircuitOpenError,
  sanitizeGitArgsForLog,
  type GitLaunchCircuitBreakerOptions,
  type GitLaunchCircuitLogDetails,
  type GitLaunchCircuitLogger,
  type GitLaunchPurpose,
  type GitLaunchSite
} from "@pwrgit/mcp-server";
import { logMain } from "../logs";

function logCircuitEvent(details: GitLaunchCircuitLogDetails): void {
  const payload = formatGitLaunchCircuitLogPayload(details);
  if (details.event === "closed") {
    logMain(
      "warn",
      "git-launch-circuit",
      "Git subprocess launch circuit breaker closed after cooldown",
      payload
    );
    return;
  }
  logMain(
    "error",
    "git-launch-circuit",
    details.event === "opened"
      ? "Git subprocess launch circuit breaker tripped; disallowing Git spawns"
      : "Git subprocess launch circuit breaker remains open; suppressing Git spawns",
    payload
  );
}

// Wire the process-wide singleton (shared with `@pwrgit/mcp-server`) into
// PwrGit's main logger so trip/still-open/recovery events land in main.log and
// the Logs window.
gitLaunchCircuitBreaker.setLogger(logCircuitEvent);

export {
  DEFAULT_GIT_LAUNCH_COOLDOWN_MS,
  DEFAULT_GIT_LAUNCH_LOG_INTERVAL_MS,
  DEFAULT_GIT_LAUNCH_MAX_LAUNCHES,
  DEFAULT_GIT_LAUNCH_WINDOW_MS,
  extractGitSubcommand,
  formatGitLaunchCircuitLogPayload,
  GitLaunchCircuitBreaker,
  GitLaunchCircuitOpenError,
  gitLaunchCircuitBreaker,
  isGitLaunchCircuitOpenError,
  sanitizeGitArgsForLog,
  type GitLaunchCircuitBreakerOptions,
  type GitLaunchCircuitLogDetails,
  type GitLaunchCircuitLogger,
  type GitLaunchPurpose,
  type GitLaunchSite
};
