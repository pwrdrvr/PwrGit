import type { PwrGitError } from "@pwrgit/shared";

/**
 * Codes that already say more than "Git had no usable credential", whatever
 * their text mentions:
 * - `canceled` is the user's own decision, never a failure to remedy.
 * - `push_denied` means the forge accepted the credential and refused the
 *   account. Its remedy is the fork prompt; an SSH key signs in as the same
 *   account and would be refused the same way.
 * - `pull_stalled` / `pull_timed_out` are the watchdog's sentences, which
 *   name credentials as something to check, not as evidence.
 */
const NOT_AN_AUTH_FAILURE = new Set([
  "canceled",
  "push_denied",
  "pull_stalled",
  "pull_timed_out"
]);

/**
 * Read a failed fetch, pull or push as `authentication_required` when Git
 * could not get a credential it is not allowed to prompt for — the failure
 * the renderer answers by offering to switch an HTTPS remote to SSH.
 *
 * Both halves of the error are read: a push's `message` is PwrGit's headline
 * and Git's own stderr rides in `detail`. Both are kept, so the card still
 * quotes only what Git wrote.
 */
export function classifyAuthFailure(error: PwrGitError): PwrGitError {
  if (NOT_AN_AUTH_FAILURE.has(error.code)) return error;
  if (
    /http basic: access denied|authentication failed|authentication required|terminal prompts disabled|could not read (?:username|password)|username for ['"]|password for ['"]|permission denied \(publickey|credential[^\r\n]*(?:failed|unavailable)|git credentials for [^\r\n]+ not found/i.test(
      `${error.message}\n${error.detail ?? ""}`
    )
  ) {
    return {
      kind: "remote",
      code: "authentication_required",
      message: error.message,
      ...(error.detail === undefined ? {} : { detail: error.detail }),
      cause: error
    };
  }
  return error;
}
