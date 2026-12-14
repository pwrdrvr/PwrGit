import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  FORGE_KINDS,
  FORGE_PRODUCTS,
  forgeCapabilities,
  type ForgeKind,
  type ForgeSignInEvent,
  type ForgeStatus
} from "@pwrgit/shared";
import type { CliRunOptions } from "./cli-runner";
import { ForgeSignInService, type SignInRecipe } from "./sign-in";

/**
 * `ForgeSignInService` against a scripted CLI and a reference model.
 *
 * The promises, each checked after every generated operation:
 *
 * 1. **One CLI per host.** At most one sign-in process is alive for a host;
 *    starting another — browser or token — kills the first.
 * 2. **Every attempt ends once.** A browser attempt's events start with
 *    `starting`, then carry codes, then exactly one of `done` / `failed` /
 *    `cancelled`, and nothing after it.
 * 3. **Success is the probe's answer, never the exit code.** `done` only when
 *    the host reads as signed in at verification; `failed` only when it does
 *    not; a cancelled attempt never claims either.
 * 4. **A CLI's output never opens a page elsewhere.** Any `url` is https on
 *    the attempt's own host.
 * 5. **A token never leaves.** No event, no thrown message, carries it.
 * 6. **GitLab self-managed has no browser door.** Refused, with no process.
 * 8. **An added account is the CLI's word.** An `addAccount` attempt is
 *    `done` only when its own CLI succeeded; its host read as signed in
 *    before it ran, so the probe proves nothing.
 * 7. **A remounted door resumes the live attempt.** `current(host)` is the
 *    latest step of the attempt still running there, or null.
 *
 * Simulated: the CLIs (`run` is a promise this test settles, and `onStderr`
 * output is a captured phrasing), and the probe (`readStatus` reads the
 * model's world). Real: the service, its per-host bookkeeping, the code and
 * URL parsing, and the verification order.
 */

const HOSTS: { kind: ForgeKind; host: string }[] = [
  { kind: "github", host: "github.com" },
  { kind: "github", host: "ghe.acme.test" },
  { kind: "gitlab", host: "gitlab.com" },
  { kind: "gitlab", host: "gitlab.acme.test" },
  { kind: "gitcafe", host: "git.cafe" }
];
const TOKEN_GOOD = "glpat-contrivedGOOD0123456789";
const TOKEN_BAD = "glpat-contrivedBAD9876543210";

type Proc = {
  id: number;
  host: string;
  mode: "browser" | "validate" | "store";
  options: CliRunOptions;
  input?: string;
  settled: boolean;
  resolve: (stdout: string) => void;
  reject: (error: Error) => void;
};

type Op =
  | { op: "start"; target: number; add: boolean }
  | { op: "print"; proc: number; foreign: boolean }
  | { op: "exit"; proc: number; approved: boolean }
  | { op: "cancel"; attempt: number }
  | { op: "token"; target: number; good: boolean; add?: boolean };

const opArb: fc.Arbitrary<Op> = fc.oneof(
  fc.record({ op: fc.constant("start" as const), target: fc.nat({ max: HOSTS.length - 1 }), add: fc.boolean() }),
  fc.record({ op: fc.constant("print" as const), proc: fc.nat({ max: 7 }), foreign: fc.boolean() }),
  fc.record({ op: fc.constant("exit" as const), proc: fc.nat({ max: 7 }), approved: fc.boolean() }),
  fc.record({ op: fc.constant("cancel" as const), attempt: fc.nat({ max: 7 }) }),
  fc.record({
    op: fc.constant("token" as const),
    target: fc.nat({ max: HOSTS.length - 1 }),
    good: fc.boolean(),
    add: fc.boolean()
  })
);

const settle = async (): Promise<void> => {
  for (let i = 0; i < 6; i += 1) await new Promise<void>((resolve) => setImmediate(resolve));
};

/** Self-hosted hosts are unknown to the directory until their CLI holds them. */
const SELF_HOSTED = new Set(["ghe.acme.test", "gitlab.acme.test"]);

async function replay(ops: Op[], off: readonly string[] = []): Promise<void> {
  const signedIn = new Set<string>();
  /** Browser processes whose CLI exited successfully. */
  const succeeded = new Set<Proc>();
  const browserProcOf = new Map<string, Proc>();
  const addMode = new Set<string>();
  const signedInAtEnd = new Map<string, boolean>();
  /** Token sign-ins that resolved, with whether they were add-account ones. */
  const tokenSuccesses: { host: string; add: boolean }[] = [];
  /** Store processes that exited successfully, by host. */
  const storedOn = new Set<string>();
  const procs: Proc[] = [];
  const events: ForgeSignInEvent[] = [];
  const attempts: string[] = [];
  const thrown: string[] = [];
  /** What the world said about a host when each attempt verified. */
  let nextProc = 0;

  const spawn = (host: string, mode: Proc["mode"], options: CliRunOptions): Promise<string> =>
    new Promise<string>((resolve, reject) => {
      const proc: Proc = {
        id: nextProc++,
        host,
        mode,
        options,
        ...(options.input === undefined ? {} : { input: options.input }),
        settled: false,
        resolve: (stdout) => {
          if (proc.settled) return;
          proc.settled = true;
          resolve(stdout);
        },
        reject: (error) => {
          if (proc.settled) return;
          proc.settled = true;
          reject(error);
        }
      };
      // As cli-runner does: an abort kills the process group and rejects.
      options.signal?.addEventListener("abort", () => proc.reject(new Error("command was canceled.")), {
        once: true
      });
      procs.push(proc);
    });

  const recipe = (kind: ForgeKind): SignInRecipe => ({
    run: (args, options) => {
      const host = args[args.indexOf(kind === "gitcafe" ? "--host" : "--hostname") + 1] ?? "";
      const bare = host.replace(/^https:\/\//, "").replace(/\/api$/, "");
      return spawn(bare, args.includes("--stdin") || args.includes("--with-token") ? "store" : "browser", options);
    },
    browser: (host) => (kind === "gitcafe" ? ["auth", "login", "--host", `https://${host}/api`] : ["auth", "login", "--hostname", host]),
    ...(kind === "gitcafe"
      ? {}
      : {
          token: {
            ...(kind === "gitlab"
              ? {
                  validate: async (host: string, token: string, signal: AbortSignal) => {
                    await spawn(host, "validate", { env: { GITLAB_TOKEN: token }, signal });
                    if (token !== TOKEN_GOOD) throw new Error("GitLab authentication is required. 401 Unauthorized");
                    return "o.dev";
                  }
                }
              : {}),
            store: (host: string) => ["auth", "login", "--hostname", host, kind === "github" ? "--with-token" : "--stdin"]
          }
        }),
    clearEnv: []
  });

  const service = new ForgeSignInService({
    recipes: Object.fromEntries(FORGE_KINDS.map((kind) => [kind, recipe(kind)])) as Record<ForgeKind, SignInRecipe>,
    refresh: async () => {},
    readStatus: async (): Promise<ForgeStatus[]> =>
      FORGE_KINDS.map((kind) => {
        const hosts = HOSTS.filter((entry) => entry.kind === kind).map(({ host }) => ({
          host,
          enabled: true,
          loggedIn: signedIn.has(host)
        }));
        return {
          kind,
          cli: FORGE_PRODUCTS[kind].cli,
          installed: true,
          loggedIn: hosts.some((entry) => entry.loggedIn),
          capabilities: forgeCapabilities(kind),
          hosts
        };
      }),
    accountFor: (host) => (signedIn.has(host) ? "o.dev" : undefined),
    hostSwitch: (host) =>
      SELF_HOSTED.has(host) && !signedIn.has(host) ? "unknown" : off.includes(host) ? "off" : "on",
    emit: (event) => {
      events.push(event);
      // What the world said when the attempt ended. A later sign-in on the
      // same host must not make an earlier, correct "failed" look wrong.
      if (event.phase === "done" || event.phase === "failed") {
        signedInAtEnd.set(event.attemptId, signedIn.has(event.host));
      }
    }
  });

  const live = (host: string) => procs.filter((proc) => proc.host === host && !proc.settled);

  for (const op of ops) {
    if (op.op === "start") {
      const { kind, host } = HOSTS[op.target]!;
      try {
        const { attemptId } = service.startBrowser(kind, host, op.add ? "addAccount" : "signIn");
        attempts.push(attemptId);
        if (op.add) addMode.add(attemptId);
        const spawned = procs[procs.length - 1];
        if (spawned !== undefined && spawned.host === host && spawned.mode === "browser") browserProcOf.set(attemptId, spawned);
        // Promise 6.
        expect(kind === "gitlab" && host !== "gitlab.com").toBe(false);
      } catch (cause) {
        thrown.push(String(cause));
        expect(kind === "gitlab" && host !== "gitlab.com").toBe(true);
      }
    } else if (op.op === "print") {
      const proc = procs.filter((p) => p.mode === "browser" && !p.settled)[op.proc % 8];
      const url = op.foreign ? "https://evil.example/login/device" : `https://${proc?.host ?? "x"}/login/device`;
      proc?.options.onStderr?.(`! First copy your one-time code: ABCD-${String(proc.id).padStart(4, "0")}\nOpen this URL: ${url}\n`);
    } else if (op.op === "exit") {
      const proc = procs.filter((p) => !p.settled)[op.proc % 8];
      if (proc !== undefined) {
        if (proc.mode === "browser") {
          if (op.approved) signedIn.add(proc.host);
          if (op.approved) succeeded.add(proc);
          if (op.approved) proc.resolve("");
          else proc.reject(new Error("timed out"));
        } else if (proc.mode === "validate") {
          proc.resolve('{"username":"o.dev"}');
        } else {
          // `gh auth login --with-token` validates and refuses a bad token;
          // `glab --stdin` stores anything — validate already ran.
          const token = proc.input?.trim();
          if (token === TOKEN_GOOD) {
            signedIn.add(proc.host);
            storedOn.add(proc.host);
            proc.resolve("");
          } else if (HOSTS.find((entry) => entry.host === proc.host)?.kind === "github") {
            proc.reject(new Error(`error validating token: HTTP 401: Bad credentials (${token ?? ""})`));
          } else {
            proc.resolve("");
          }
        }
      }
    } else if (op.op === "cancel") {
      service.cancel(attempts[op.attempt % Math.max(1, attempts.length)] ?? "nope");
    } else {
      const { kind, host } = HOSTS[op.target]!;
      const token = op.good ? TOKEN_GOOD : TOKEN_BAD;
      const add = op.add === true;
      void service.submitToken(kind, host, ` ${token}\n`, add ? "addAccount" : "signIn").then(
        () => {
          tokenSuccesses.push({ host, add });
        },
        (cause: unknown) => thrown.push(cause instanceof Error ? cause.message : String(cause))
      );
    }
    await settle();

    // Promise 1.
    for (const { host } of HOSTS) expect(live(host).length).toBeLessThanOrEqual(1);
    // Promise 7: what a remounted door resumes from is the live attempt's
    // latest step, never a finished or replaced one.
    for (const { host } of HOSTS) {
      const resumable = service.current(host);
      if (resumable === null) continue;
      const mine = events.filter((event) => event.attemptId === resumable.attemptId);
      expect(mine.some((event) => ["done", "failed", "cancelled"].includes(event.phase))).toBe(false);
      expect(resumable.phase).toBe(mine[mine.length - 1]?.phase);
      expect(resumable.host).toBe(host);
    }
    // `glab auth login --stdin` stores anything, so a GitLab token the
    // host refused must never reach a store.
    expect(
      procs.filter(
        (proc) => proc.mode === "store" && proc.host.includes("gitlab") && proc.input?.trim() === TOKEN_BAD
      )
    ).toEqual([]);
    // Promise 5.
    for (const text of [...events.map((event) => JSON.stringify(event)), ...thrown]) {
      expect(text).not.toContain(TOKEN_GOOD);
      expect(text).not.toContain(TOKEN_BAD);
    }
  }

  // Drain: every process still alive exits unapproved, so every attempt has
  // had the chance to end.
  for (const proc of procs.filter((p) => !p.settled)) {
    if (proc.mode === "validate") proc.resolve("{}");
    else proc.reject(new Error("timed out"));
    await settle();
  }

  // Promise 8, token side: an add-account token sign-in that resolved had a
  // store succeed on its host — never the probe alone.
  for (const success of tokenSuccesses.filter((entry) => entry.add)) {
    expect(storedOn.has(success.host)).toBe(true);
  }

  // Promises 2, 3 and 4, per attempt.
  for (const attemptId of attempts) {
    const mine = events.filter((event) => event.attemptId === attemptId);
    expect(mine[0]?.phase).toBe("starting");
    const terminals = mine.filter((event) => ["done", "failed", "cancelled"].includes(event.phase));
    expect(terminals).toHaveLength(1);
    expect(mine[mine.length - 1]).toBe(terminals[0]);
    for (const event of mine) {
      if (event.url !== undefined) {
        const url = new URL(event.url);
        expect(url.protocol).toBe("https:");
        expect(url.hostname).toBe(event.host);
      }
    }
    const terminal = terminals[0]!;
    const proc = browserProcOf.get(attemptId);
    // Promise 8: an added account is the CLI's word, never the probe's — the
    // host read as signed in before this attempt ran.
    if (addMode.has(attemptId) && terminal.phase === "done") {
      expect(proc !== undefined && succeeded.has(proc)).toBe(true);
    }
    const wasSignedIn = signedInAtEnd.get(attemptId) ?? signedIn.has(terminal.host);
    if (off.includes(terminal.host) && wasSignedIn) {
      // Switched off: the probe cannot answer, so only this attempt's own
      // CLI success may make it `done`.
      if (terminal.phase === "done") expect(proc !== undefined && succeeded.has(proc)).toBe(true);
      if (terminal.phase === "failed") expect(proc !== undefined && succeeded.has(proc)).toBe(false);
    } else {
      if (terminal.phase === "done") expect(wasSignedIn).toBe(true);
      // An add-account attempt fails on a host that is (still) signed in;
      // promise 8 is its rule.
      if (terminal.phase === "failed" && !addMode.has(attemptId)) expect(wasSignedIn).toBe(false);
    }
  }
}

describe("ForgeSignInService model", () => {
  it("keeps one CLI per host, ends every attempt once, and trusts only the probe", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(opArb, { minLength: 1, maxLength: 24 }),
        fc.subarray(HOSTS.map((entry) => entry.host)),
        (ops, off) => replay(ops, off)
      ),
      { numRuns: 120 }
    );
  });

  // Pinned cases, named for the promise each would break.

  it("a second start on the same host cancels the first, which says so", async () => {
    await replay([
      { op: "start", add: false, target: 2 },
      { op: "print", proc: 0, foreign: false },
      { op: "start", add: false, target: 2 },
      { op: "exit", proc: 0, approved: true }
    ]);
  });

  it("never opens a URL the CLI printed for another host", async () => {
    await replay([
      { op: "start", add: false, target: 0 },
      { op: "print", proc: 0, foreign: true },
      { op: "exit", proc: 0, approved: true }
    ]);
  });

  it("a bad GitLab token is refused before glab can store it", async () => {
    await replay([
      { op: "token", target: 2, good: false },
      { op: "exit", proc: 0, approved: true }
    ]);
  });

  // Found by the sweep: token validation ignored the attempt's signal, so a
  // browser start on the same host left `glab api user` running beside the
  // new device flow (promise 1).
  it("a browser start kills a GitLab token check still running on that host", async () => {
    await replay([
      { op: "token", target: 2, good: false },
      { op: "start", add: false, target: 2 },
      { op: "cancel", attempt: 0 }
    ]);
  });

  // Review finding: an unknown host read as "switched off", and a switched-off
  // host read as signed in whatever the CLI said, so an expired code on a new
  // Enterprise host reported `done`.
  it("an expired code on a host nothing lists yet fails, not done", async () => {
    await replay([
      { op: "start", add: false, target: 1 },
      { op: "exit", proc: 0, approved: false }
    ]);
  });

  it("a switched-off host is done only when its own CLI succeeded", async () => {
    await replay(
      [
        { op: "start", add: false, target: 0 },
        { op: "exit", proc: 0, approved: false }
      ],
      ["github.com"]
    );
  });

  it("an expired code on an already signed-in host is not an added account", async () => {
    await replay([
      { op: "start", target: 0, add: false },
      { op: "exit", proc: 0, approved: true },
      { op: "start", target: 0, add: true },
      { op: "exit", proc: 0, approved: false }
    ]);
  });

  // Shrunk from a wide sweep on #772: the oracle judged an earlier, correct
  // "failed" against the world AFTER a later token sign-in on the same host.
  it("a browser failure stays a failure when a later token signs that host in", async () => {
    await replay([
      { op: "start", target: 0, add: false },
      { op: "start", target: 1, add: false },
      { op: "exit", proc: 1, approved: false },
      { op: "token", target: 1, good: true, add: false },
      { op: "exit", proc: 1, approved: false },
      { op: "print", proc: 0, foreign: false }
    ]);
  });

  it("a token sign-in replaces a waiting browser one on the same host", async () => {
    await replay([
      { op: "start", add: false, target: 0 },
      { op: "token", target: 0, good: true },
      { op: "exit", proc: 0, approved: true }
    ]);
  });
});
