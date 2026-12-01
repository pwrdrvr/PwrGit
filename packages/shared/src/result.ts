// Result-pattern for cross-process error handling.
//
// Electron's `ipcRenderer.invoke` strips `instanceof Error` and reduces
// thrown errors to `{ message, name, stack }` — which loses any
// discriminator we'd dispatch on (`error.kind`, `error.code`). Instead every
// command-bus handler returns `Result<T, PwrGitError>` and the transport
// carries the typed error envelope directly. Nothing throws across the
// process boundary.

import type { HookRun } from "./git-discovery";

export type Ok<T> = { ok: true; value: T };
export type Err<E> = { ok: false; error: E };
export type Result<T, E = PwrGitError> = Ok<T> | Err<E>;

export function ok<T>(value: T): Ok<T> {
  return { ok: true, value };
}

export function err<E>(error: E): Err<E> {
  return { ok: false, error };
}

export type PwrGitErrorKind =
  | "git" // git process failed (non-zero exit, parse error)
  | "repo" // repo/worktree discovery or lifecycle
  | "remote" // fetch/pull/push (network, credentials, non-fast-forward)
  | "rebase" // local history-editing / rebase tool
  | "profile"
  | "settings"
  | "persistence"
  | "validation"
  | "unknown";

export type PwrGitError = {
  kind: PwrGitErrorKind;
  code: string;
  message: string;
  /**
   * The tool's own output behind `message`, when `message` is PwrGit's reading
   * of it rather than the output itself — a rejected push says "The remote has
   * newer commits" and carries Git's stderr here. Surfaces that show evidence
   * (the status card's Git output, Copy, the log) read this, so they quote only
   * what the tool actually wrote. Absent means `message` IS the output.
   */
  detail?: string;
  /** Present only when trace2 proves a hook refused this Git operation. */
  hook?: HookRun;
  /** Last durable step when a remote fork succeeds but its checkout fails. */
  checkoutState?: "remote_created" | "cloned";
  /**
   * The files Git named when it refused, for a refusal about particular files
   * (`switch_would_overwrite`: the local changes a checkout would overwrite).
   * Parsed from Git's own list, so the reader sees exactly what Git meant.
   */
  paths?: string[];
  cause?: unknown;
};

export function pwrGitError(
  kind: PwrGitErrorKind,
  code: string,
  message: string,
  cause?: unknown
): PwrGitError {
  return cause === undefined
    ? { kind, code, message }
    : { kind, code, message, cause };
}
