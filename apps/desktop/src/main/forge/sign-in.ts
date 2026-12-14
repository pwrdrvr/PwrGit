import { randomUUID } from "node:crypto";
import {
  canonicalForgeHostname,
  err,
  ok,
  pwrGitError,
  forgeProduct,
  forgeSignInCode,
  forgeSignInMethods,
  forgeSignInVerificationUrl,
  isForgeKind,
  normalizeForgeToken,
  type ForgeKind,
  type ForgeSignInEvent,
  type ForgeSignInMode,
  type ForgeStatus
} from "@pwrgit/shared";
import type { CommandBus } from "../command-bus";
import { createCliClient, type CliRunOptions } from "./cli-runner";
import { GH_CLI_SPEC } from "../github/gh-cli";
import { GLAB_CLI_SPEC } from "./gitlab/glab-cli";
import { cafeHostArgs, runCafe } from "./gitcafe/cafe-cli";

/**
 * Sign in to a forge host from inside PwrGit, by driving its CLI's own login.
 *
 * The credential still belongs to the CLI: `gh`, `glab` and `cafe` store it
 * where a terminal sign-in would have, and PwrGit keeps nothing. This service
 * is only the door — it starts the CLI's device flow and hands the one-time
 * code to the renderer, or pipes a pasted token to the CLI's stdin.
 *
 * **Success is the probe's answer, never the CLI's exit code.** A sign-in is
 * `done` only once the host list has been re-read and the host reads as signed
 * in. `glab auth login --stdin` exits 0 after storing a token gitlab.com
 * answers 401 to; trusting that exit would tell the reader they are signed in
 * beside a card that still says "Signed out".
 */

/** How long a device code can wait for the browser. GitHub's codes last 15
 *  minutes; past that the CLI is waiting on nothing. */
export const SIGN_IN_BROWSER_TIMEOUT_MS = 15 * 60_000;
/** A token check or store is one API call and a keychain write. */
export const SIGN_IN_TOKEN_TIMEOUT_MS = 45_000;
/** Bound on the output kept for parsing a code out of. The code and URL are
 *  in the first few hundred bytes; the rest is a CLI being chatty. */
const OUTPUT_KEEP_CHARS = 16 * 1024;

/** Runs one CLI invocation. Injected so tests drive a scripted CLI. */
export type SignInCliRun = (args: string[], options: CliRunOptions) => Promise<string>;

/** One product's way in, as CLI argv. Behaviour, so it lives in main; the
 *  words live in `FORGE_PRODUCTS.signIn`. */
export type SignInRecipe = {
  run: SignInCliRun;
  /** The device flow for `host`. */
  browser: (host: string) => string[];
  /**
   * Token sign-in. `validate`, when present, runs BEFORE the token is stored,
   * with the token in the environment only — for a CLI that stores whatever it
   * is given — and resolves to the account it reads as, or throws. `signal`
   * is the attempt's: a newer door on the same host kills the check too, or
   * it would run on beside the CLI that replaced it.
   */
  token?: {
    validate?: (host: string, token: string, signal: AbortSignal) => Promise<string | undefined>;
    store: (host: string) => string[];
  };
  /**
   * Environment cleared for every sign-in spawn. A token in the environment
   * makes `gh auth login` refuse ("The value of the GH_TOKEN environment
   * variable is being used…") and makes `glab` read with it instead of what
   * was just stored.
   */
  clearEnv: readonly string[];
};

const ghSignIn = createCliClient(GH_CLI_SPEC);
const glabSignIn = createCliClient(GLAB_CLI_SPEC);

const GH_TOKEN_ENV = ["GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN", "GH_HOST"];
const GLAB_TOKEN_ENV = ["GITLAB_TOKEN", "GITLAB_ACCESS_TOKEN", "OAUTH_TOKEN", "GITLAB_HOST"];

/** The real CLIs. Every argv here was run against the installed CLI with no
 *  TTY and a throwaway config dir (Forge Sign-In - UX Review, turn 0). */
export const SIGN_IN_RECIPES: Record<ForgeKind, SignInRecipe> = {
  github: {
    run: (args, options) => ghSignIn.run(args, options),
    // No `--git-protocol`: without a TTY gh writes none, and passing one would
    // overwrite the protocol `gh repo clone` already uses for this host.
    browser: (host) => ["auth", "login", "--hostname", host, "--web"],
    // gh checks the token itself ("error validating token") before storing.
    token: { store: (host) => ["auth", "login", "--hostname", host, "--with-token"] },
    clearEnv: GH_TOKEN_ENV
  },
  gitlab: {
    run: (args, options) => glabSignIn.run(args, options),
    // `--device`, not `--web`: the device flow prints the code and URL to
    // stderr and never opens a browser or a local callback port. gitlab.com
    // only — `forgeSignInMethods` keeps self-managed off this path.
    browser: (host) => ["auth", "login", "--hostname", host, "--device"],
    token: {
      // `glab auth login --stdin` stores ANY non-empty token, warning only, so
      // the token is asked about first, through glab itself (its proxy and TLS
      // settings), with nothing written anywhere.
      validate: async (host, token, signal) => {
        const stdout = await glabSignIn.run(["api", "--hostname", host, "user"], {
          env: { ...clearedEnv(GLAB_TOKEN_ENV), GITLAB_TOKEN: token },
          secrets: [token],
          signal,
          timeoutMs: SIGN_IN_TOKEN_TIMEOUT_MS
        });
        return usernameFrom(stdout);
      },
      store: (host) => ["auth", "login", "--hostname", host, "--stdin"]
    },
    clearEnv: GLAB_TOKEN_ENV
  },
  gitcafe: {
    // runCafe adds `--no-input --no-browser`; the device flow still prints its
    // code and URL, and the app opens the URL itself.
    run: (args, options) => runCafe(args, options),
    browser: (host) => ["auth", "login", ...cafeHostArgs(host)],
    clearEnv: ["CAFE_TOKEN"]
  }
};

export type ForgeSignInDeps = {
  recipes?: Record<ForgeKind, SignInRecipe>;
  /** Re-enumerate hosts and re-probe with fresh credentials — the pane's
   *  Re-check. Resolves once the new answer is in. */
  refresh: () => Promise<void>;
  /** The current status, as `forge:status` would answer. */
  readStatus: () => Promise<ForgeStatus[]>;
  /** The account a host's row reads as, if any. */
  accountFor: (host: string) => string | undefined;
  /** Every account the CLI reports holding on a host — what an `addAccount`
   *  attempt diffs against to name the account it added. */
  accountsFor?: (host: string) => readonly string[];
  /**
   * The host's switch. `off` is a known host the user (or an env allowlist)
   * switched off: it is never probed, so verification cannot ask about it.
   * `unknown` is a host the directory has not enumerated — NOT off, and never
   * signed in, or a sign-in that failed on a new host would read as done.
   */
  hostSwitch: (host: string) => "on" | "off" | "unknown";
  emit: (event: ForgeSignInEvent) => void;
  /** Off under the E2E forge fixture: a real sign-in would reach the
   *  developer's own accounts. */
  enabled?: boolean;
  newId?: () => string;
};

export class ForgeSignInError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ForgeSignInError";
  }
}

type Attempt = {
  id: string;
  kind: ForgeKind;
  host: string;
  controller: AbortController;
  cancelled: boolean;
  mode: ForgeSignInMode;
  /** The CLI's accounts on the host when the attempt began. */
  accountsBefore: readonly string[];
  /** The last step a browser attempt emitted, so a door that remounts (a
   *  Setup chip switched away and back, a row re-keyed) can pick it up. */
  last?: ForgeSignInEvent;
};

export class ForgeSignInService {
  private readonly recipes: Record<ForgeKind, SignInRecipe>;
  /** At most one attempt per host, browser or token. */
  private readonly byHost = new Map<string, Attempt>();
  private readonly byId = new Map<string, Attempt>();

  constructor(private readonly deps: ForgeSignInDeps) {
    this.recipes = deps.recipes ?? SIGN_IN_RECIPES;
  }

  /** Start a device-code sign-in. Answers with its id at once; the rest
   *  arrives through `emit`. */
  startBrowser(kind: unknown, rawHost: unknown, rawMode?: unknown): { attemptId: string } {
    const { product, host } = this.target(kind, rawHost);
    const mode = signInMode(rawMode);
    if (!forgeSignInMethods(product, host).browser) {
      throw new ForgeSignInError(
        `${forgeProduct(product).cli} can't sign in to ${host} with a browser. Use a token instead.`
      );
    }
    const attempt = this.begin(product, host, mode);
    void this.runBrowser(attempt);
    return { attemptId: attempt.id };
  }

  /** Sign in with a token. Resolves once the host reads as signed in. */
  async submitToken(
    kind: unknown,
    rawHost: unknown,
    rawToken: unknown,
    rawMode?: unknown
  ): Promise<{ account?: string }> {
    const { product, host } = this.target(kind, rawHost);
    const mode = signInMode(rawMode);
    const recipe = this.recipes[product];
    if (recipe.token === undefined || !forgeSignInMethods(product, host).token) {
      throw new ForgeSignInError(`${forgeProduct(product).cli} doesn't take a token. Sign in with a browser.`);
    }
    const token = typeof rawToken === "string" ? normalizeForgeToken(rawToken) : null;
    if (token === null) {
      throw new ForgeSignInError("That doesn't look like a token. Paste it again, on its own.");
    }
    const attempt = this.begin(product, host, mode);
    const cli = forgeProduct(product).cli;
    try {
      let account: string | undefined;
      if (recipe.token.validate !== undefined) {
        try {
          account = await recipe.token.validate(host, token, attempt.controller.signal);
        } catch (cause) {
          if (attempt.cancelled) throw new ForgeSignInError("Sign-in was cancelled.");
          throw new ForgeSignInError(tokenRejection(host, cause, token));
        }
      }
      if (attempt.cancelled) throw new ForgeSignInError("Sign-in was cancelled.");
      try {
        await recipe.run(recipe.token.store(host), {
          env: clearedEnv(recipe.clearEnv),
          input: `${token}\n`,
          secrets: [token],
          signal: attempt.controller.signal,
          timeoutMs: SIGN_IN_TOKEN_TIMEOUT_MS
        });
      } catch (cause) {
        if (attempt.cancelled) throw new ForgeSignInError("Sign-in was cancelled.");
        throw new ForgeSignInError(tokenRejection(host, cause, token));
      }
      const verified = await this.verify(attempt, true);
      if (!verified.signedIn) {
        throw new ForgeSignInError(
          `${cli} stored the token, but ${host} still reads as signed out. Check the token's scopes and try again.`
        );
      }
      const reported = verified.account ?? account;
      return reported === undefined ? {} : { account: reported };
    } finally {
      this.finish(attempt);
    }
  }

  /**
   * The browser sign-in still running on `host`, as its latest step, or null.
   *
   * An attempt outlives the door that started it: unmounting a door (Setup
   * shows one forge's panel at a time) must not kill a CLI waiting on a code
   * the reader is typing into a browser. A remounted door asks here and
   * resumes; only Cancel, a newer attempt on the host, the CLI's own timeout
   * or quitting ends it.
   */
  current(rawHost: unknown): ForgeSignInEvent | null {
    const host = typeof rawHost === "string" ? canonicalForgeHostname(rawHost) : null;
    if (host === null) return null;
    const attempt = this.byHost.get(host);
    const last = attempt?.last;
    if (attempt === undefined || attempt.cancelled || last === undefined) return null;
    return last.phase === "starting" || last.phase === "code" || last.phase === "verifying" ? last : null;
  }

  /** Stop an attempt and its CLI. Unknown or finished ids are a no-op. */
  cancel(attemptId: unknown): void {
    if (typeof attemptId !== "string") return;
    const attempt = this.byId.get(attemptId);
    if (attempt === undefined) return;
    attempt.cancelled = true;
    attempt.controller.abort();
  }

  /** Every attempt still running — the app is quitting. */
  dispose(): void {
    for (const attempt of [...this.byId.values()]) this.cancel(attempt.id);
  }

  private target(kind: unknown, rawHost: unknown): { product: ForgeKind; host: string } {
    if (this.deps.enabled === false) {
      throw new ForgeSignInError("Signing in is turned off in this build.");
    }
    if (!isForgeKind(kind)) throw new ForgeSignInError("Not a forge PwrGit knows.");
    const host = typeof rawHost === "string" ? canonicalForgeHostname(rawHost) : null;
    if (host === null) throw new ForgeSignInError("That is not a hostname.");
    return { product: kind, host };
  }

  private begin(kind: ForgeKind, host: string, mode: ForgeSignInMode): Attempt {
    // A second door on the same host replaces the first: two CLIs writing one
    // host's credential at once would leave whichever finished last.
    const previous = this.byHost.get(host);
    if (previous !== undefined) this.cancel(previous.id);
    const attempt: Attempt = {
      id: this.deps.newId?.() ?? randomUUID(),
      kind,
      host,
      controller: new AbortController(),
      cancelled: false,
      mode,
      accountsBefore: this.deps.accountsFor?.(host) ?? []
    };
    this.byHost.set(host, attempt);
    this.byId.set(attempt.id, attempt);
    return attempt;
  }

  private finish(attempt: Attempt): void {
    this.byId.delete(attempt.id);
    if (this.byHost.get(attempt.host) === attempt) this.byHost.delete(attempt.host);
  }

  private async runBrowser(attempt: Attempt): Promise<void> {
    const { kind, host } = attempt;
    const recipe = this.recipes[kind];
    const base = {
      attemptId: attempt.id,
      kind,
      host,
      ...(attempt.mode === "signIn" ? {} : { mode: attempt.mode })
    };
    const emit = (event: Omit<ForgeSignInEvent, "attemptId" | "kind" | "host">): void => {
      const full: ForgeSignInEvent = { ...base, ...event };
      // A step without the code keeps the code: `verifying` must still let a
      // remounted door show what it is waiting on until it lands.
      attempt.last = event.phase === "verifying" && attempt.last?.code !== undefined
        ? { ...full, code: attempt.last.code, ...(attempt.last.url === undefined ? {} : { url: attempt.last.url }) }
        : full;
      this.deps.emit(full);
    };
    emit({ phase: "starting" });
    let output = "";
    let announced: string | null = null;
    const listen = (chunk: string): void => {
      output = (output + chunk).slice(-OUTPUT_KEEP_CHARS);
      const code = forgeSignInCode(output);
      if (code === null || code === announced) return;
      announced = code;
      const url = forgeSignInVerificationUrl(output, host);
      emit({ phase: "code", code, ...(url === null ? {} : { url }) });
    };
    let failure: string | undefined;
    try {
      await recipe.run(recipe.browser(host), {
        env: clearedEnv(recipe.clearEnv),
        onStdout: listen,
        onStderr: listen,
        signal: attempt.controller.signal,
        timeoutMs: SIGN_IN_BROWSER_TIMEOUT_MS
      });
    } catch (cause) {
      failure = cause instanceof Error ? cause.message : String(cause);
    }
    try {
      if (attempt.cancelled) {
        emit({ phase: "cancelled" });
        return;
      }
      emit({ phase: "verifying" });
      const verified = await this.verify(attempt, failure === undefined);
      if (verified.signedIn) {
        emit({ phase: "done", ...(verified.account === undefined ? {} : { account: verified.account }) });
        return;
      }
      emit({
        phase: "failed",
        message:
          failure === undefined
            ? `${forgeProduct(kind).cli} finished, but ${host} still reads as signed out.`
            : browserFailure(kind, host, failure)
      });
    } catch (cause) {
      emit({ phase: "failed", message: cause instanceof Error ? cause.message : String(cause) });
    } finally {
      this.finish(attempt);
    }
  }

  /**
   * Re-read the hosts and ask whether this one now reads as signed in.
   *
   * `cliSucceeded` decides two cases the probe cannot: a switched-off host,
   * which is never probed, and an `addAccount` attempt, whose host already
   * read as signed in before the CLI ran — the probe would call a cancelled
   * or expired code a success.
   */
  private async verify(
    attempt: Attempt,
    cliSucceeded: boolean
  ): Promise<{ signedIn: boolean; account?: string }> {
    const { kind, host } = attempt;
    if (attempt.mode === "addAccount" && !cliSucceeded) return { signedIn: false };
    await this.deps.refresh();
    // The account the sign-in added, when the CLI now reports one it did not
    // hold before; otherwise the account the host reads as.
    const added = (this.deps.accountsFor?.(host) ?? []).find((login) => !attempt.accountsBefore.includes(login));
    const account = attempt.mode === "addAccount" ? (added ?? this.deps.accountFor(host)) : this.deps.accountFor(host);
    const toggle = this.deps.hostSwitch(host);
    // Not enumerated even after the refresh: the CLI does not hold it.
    if (toggle === "unknown") return { signedIn: false };
    // A switched-off host is never probed, so it can never read as signed in.
    // The CLI's own success is the only evidence, and the row's switch says
    // the rest.
    if (toggle === "off") {
      if (!cliSucceeded) return { signedIn: false };
      return account === undefined ? { signedIn: true } : { signedIn: true, account };
    }
    const status = (await this.deps.readStatus()).find((entry) => entry.kind === kind);
    const signedIn =
      status?.hosts.some((entry) => entry.host === host && entry.loggedIn) === true ||
      (status?.assumedHost?.host === host && status.assumedHost.loggedIn);
    if (!signedIn) return { signedIn: false };
    return account === undefined ? { signedIn: true } : { signedIn: true, account };
  }
}

function signInMode(value: unknown): ForgeSignInMode {
  return value === "addAccount" ? "addAccount" : "signIn";
}

/** Unset each name for the child. `undefined` drops a variable from a spawn. */
function clearedEnv(names: readonly string[]): Record<string, undefined> {
  return Object.fromEntries(names.map((name) => [name, undefined]));
}

/** `glab api user` answers with the user object. */
function usernameFrom(stdout: string): string | undefined {
  try {
    const parsed = JSON.parse(stdout) as unknown;
    if (typeof parsed === "object" && parsed !== null) {
      const username = (parsed as Record<string, unknown>).username;
      if (typeof username === "string" && username.trim() !== "") return username.trim();
    }
  } catch {
    // Not JSON — the token still worked, the name is just not known yet.
  }
  return undefined;
}

/** A token the host or the CLI turned down, in the reader's words. The token
 *  itself is scrubbed even though the runner already redacts it. */
function tokenRejection(host: string, cause: unknown, token: string): string {
  const raw = cause instanceof Error ? cause.message : String(cause);
  const text = raw.split(token).join("[REDACTED]");
  if (/\b401\b|unauthori[sz]ed|bad credentials|authentication (?:is )?required|invalid token|error validating token/i.test(text)) {
    return `${host} turned that token down. Check it was copied whole and has not expired.`;
  }
  if (/\b403\b|insufficient[_ ]scope|forbidden|missing required scope/i.test(text)) {
    return `${host} accepted that token, but it is missing a scope PwrGit needs.`;
  }
  if (/timed out/i.test(text)) return `${host} didn't answer in time. Try again.`;
  return firstLine(text) ?? `Couldn't sign in to ${host}.`;
}

function browserFailure(kind: ForgeKind, host: string, message: string): string {
  if (/timed out/i.test(message)) {
    return `The code expired before ${host} approved it. Start again for a new one.`;
  }
  if (/client_id/i.test(message)) {
    return `${host} has no sign-in app for ${forgeProduct(kind).cli}. Use a token instead.`;
  }
  return firstLine(message) ?? `Couldn't sign in to ${host}.`;
}

function firstLine(text: string): string | undefined {
  const line = text
    .split(/\r?\n/)
    .map((part) => part.trim())
    .find((part) => part !== "" && !/^[-─━=*]+$/.test(part) && !/^error$/i.test(part));
  return line === undefined ? undefined : line.slice(0, 240);
}

/**
 * `forge:signInStart`, `forge:signInToken`, `forge:signInCancel`.
 *
 * Every refusal is a `Result` error, never a throw across IPC; the messages
 * are written for the reader because the pane prints them as they are.
 */
export function registerForgeSignInHandlers(bus: CommandBus, service: ForgeSignInService): void {
  const refusal = (cause: unknown) =>
    err(
      pwrGitError(
        "remote",
        "forge_sign_in",
        cause instanceof Error ? cause.message : String(cause)
      )
    );
  bus.register("forge:signInStart", async (req) => {
    try {
      return ok(service.startBrowser(req.kind, req.host, req.mode));
    } catch (cause) {
      return refusal(cause);
    }
  });
  bus.register("forge:signInToken", async (req) => {
    try {
      return ok(await service.submitToken(req.kind, req.host, req.token, req.mode));
    } catch (cause) {
      return refusal(cause);
    }
  });
  bus.register("forge:signInCurrent", async (req) => ok({ event: service.current(req.host) }));
  bus.register("forge:signInCancel", async (req) => {
    service.cancel(req.attemptId);
    return ok(null);
  });
}
