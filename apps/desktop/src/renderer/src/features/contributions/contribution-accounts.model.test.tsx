// @vitest-environment jsdom
import fc from "fast-check";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ContributionLedger } from "@pwrgit/shared";
import { contributionFixtureNow, contributionLedgerFixture } from "./contribution-fixture";

const mocks = vi.hoisted(() => ({ dispatchOrThrow: vi.fn() }));
vi.mock("../../lib/pwrgit", () => ({ ...mocks, PwrGitDispatchError: class extends Error {} }));

import { useContributionAccounts } from "./useContributionAccounts";

/**
 * The window's account state against an in-process main that keeps
 * `ContributionService`'s rules: one job per account, Stop and Clear abort it
 * and wait for it to unwind, and Clear empties the store before it waits.
 * Every network call waits in `net` until the test lets it finish, so a case is
 * an ordinary list of clicks and arrivals that fast-check can shrink.
 */
const HOSTS = ["github.com", "ghe.example.test"] as const;
type Host = (typeof HOSTS)[number];
type Mode = "refresh" | "rebuild" | "backfill";
type Op =
  | { op: "ask"; mode: Mode }
  | { op: "stop" }
  | { op: "clear"; fails: boolean }
  | { op: "toggle"; host: number }
  | { op: "focus" }
  | { op: "second" }
  | { op: "arrive"; pick: number; fails: boolean };

type Hook = ReturnType<typeof useContributionAccounts>;

class FakeMain {
  readonly saved = new Map<Host, ContributionLedger | null>();
  readonly calls: { host: Host; mode: string }[] = [];
  readonly stops: Host[] = [];
  readonly net: ((fails: boolean) => void)[] = [];
  clearFails = false;
  private readonly jobs = new Map<Host, { aborted: boolean; done: Promise<ContributionLedger | null> }>();
  private readonly lines = new Map<Host, { stage: "lines"; completed: number; total: number }>();
  private version = 0;

  constructor(private readonly base: ContributionLedger) {
    for (const host of HOSTS) this.saved.set(host, this.next(host));
  }

  private next(host: Host): ContributionLedger {
    return { ...this.base, identity: { ...this.base.identity, host }, lostRepoCount: ++this.version };
  }

  private arrives(): Promise<void> {
    return new Promise((resolve, reject) =>
      this.net.push((fails) => (fails ? reject(new Error("offline")) : resolve()))
    );
  }

  private sync(host: Host): Promise<ContributionLedger | null> {
    const running = this.jobs.get(host);
    if (running && !running.aborted) return running.done;
    const job = { aborted: false, done: Promise.resolve<ContributionLedger | null>(null) };
    job.done = (async () => {
      try {
        await this.arrives();
        if (job.aborted) return null;
        const landed = this.next(host);
        this.saved.set(host, landed);
        this.lines.set(host, { stage: "lines", completed: 1, total: 4 });
        // The line pass is best effort: a failure still lands the ledger.
        await this.arrives().catch(() => undefined);
        return job.aborted ? landed : (this.saved.get(host) ?? null);
      } finally {
        if (this.jobs.get(host) === job) {
          this.jobs.delete(host);
          this.lines.delete(host);
        }
      }
    })();
    this.jobs.set(host, job);
    return job.done;
  }

  private async stop(host: Host): Promise<void> {
    const job = this.jobs.get(host);
    if (job) job.aborted = true;
    await job?.done.catch(() => undefined);
  }

  async dispatch(name: string, req: { host: Host; mode?: string }): Promise<unknown> {
    switch (name) {
      case "forge:hosts":
        return { hosts: HOSTS.map((host) => ({ kind: "github", host, enabled: true, account: "demo-user" })) };
      case "contribution:ledger-hosts":
        return [];
      case "contribution:ledger-find":
      case "contribution:ledger-read":
        return this.saved.get(req.host) ?? null;
      case "contribution:ledger-progress":
        return this.lines.get(req.host) ?? null;
      case "contribution:ledger-verify":
        await this.arrives();
        return { identity: { ...this.base.identity, host: req.host }, ledger: this.saved.get(req.host) ?? null };
      case "contribution:ledger-sync":
        this.calls.push({ host: req.host, mode: req.mode! });
        return this.sync(req.host);
      case "contribution:ledger-cancel":
        this.stops.push(req.host);
        return this.stop(req.host);
      case "contribution:ledger-clear":
        if (this.clearFails) {
          // The database refused: main has already aborted the running pass.
          void this.stop(req.host);
          throw new Error("locked");
        }
        this.saved.set(req.host, null);
        return this.stop(req.host);
      default:
        throw new Error(`Unexpected command ${name}`);
    }
  }
}

let unmount: (() => Promise<void>) | undefined;

async function replay(ops: readonly Op[]): Promise<{ main: FakeMain; hook: () => Hook }> {
  await unmount?.();
  vi.setSystemTime(new Date(contributionFixtureNow));
  const main = new FakeMain(contributionLedgerFixture());
  mocks.dispatchOrThrow.mockImplementation((name, req) => main.dispatch(name, req));
  let hook!: Hook;
  function Probe() {
    hook = useContributionAccounts("demo-profile", "America/New_York");
    return null;
  }
  const root = createRoot(document.createElement("div"));
  await act(async () => root.render(<Probe />));
  unmount = async () => {
    unmount = undefined;
    await act(async () => root.unmount());
  };
  const settleAll = async () => {
    for (let turns = 0; main.net.length; turns++) {
      if (turns > 200) throw new Error("the accounts never settled");
      await act(async () => main.net.shift()!(false));
    }
  };
  // Both accounts signed in and up to date before the reader touches anything.
  await settleAll();
  main.calls.length = 0;

  /** The last thing asked of each account that nothing has withdrawn. */
  const owed = new Map<string, { mode: Mode; from: number }>();
  /** Accounts told to stop, or emptied, and not asked for since. */
  const held = new Map<string, number>();
  const pending: Promise<unknown>[] = [];
  for (const op of ops) {
    const selected = hook.accounts.filter((account) => account.selected);
    await act(async () => {
      switch (op.op) {
        case "ask":
          for (const { row, verified } of selected) {
            if (!verified) continue;
            owed.set(row.host, { mode: op.mode, from: main.calls.length });
            held.delete(row.host);
          }
          hook.sync(op.mode);
          break;
        case "stop":
          for (const { row, busy } of selected) {
            if (!busy) continue;
            owed.delete(row.host);
            held.set(row.host, main.calls.length);
          }
          pending.push(hook.cancel());
          break;
        case "clear":
          main.clearFails = op.fails;
          for (const { row } of selected) {
            owed.delete(row.host);
            if (!op.fails) held.set(row.host, main.calls.length);
          }
          pending.push(hook.clear());
          break;
        case "toggle":
          hook.toggle(hook.accounts[op.host]!);
          break;
        case "focus":
          vi.setSystemTime(Date.now() + 120_000);
          window.dispatchEvent(new Event("focus"));
          break;
        case "second":
          vi.advanceTimersByTime(1_000);
          break;
        case "arrive":
          if (main.net.length) main.net.splice(op.pick % main.net.length, 1)[0]!(op.fails);
      }
    });
    for (const [host, from] of held)
      expect(
        main.calls.slice(from).filter((call) => call.host === host),
        `${host} was started again by itself`
      ).toEqual([]);
  }
  await settleAll();
  await act(async () => void (await Promise.all(pending)));
  await settleAll();

  for (const account of hook.accounts) {
    const { host } = account.row;
    expect(account.busy, `${host} is idle`).toBe(false);
    expect(account.checking).toBe(false);
    expect(account.progress ?? null, `${host} shows no old progress`).toBeNull();
    expect(account.ledger?.lostRepoCount ?? null, `${host} shows what main saved`).toBe(
      main.saved.get(host as Host)?.lostRepoCount ?? null
    );
    const request = owed.get(host);
    if (request)
      expect(
        main.calls.slice(request.from).filter((call) => call.host === host).map((call) => call.mode),
        `${host} did what was asked`
      ).toContain(request.mode);
  }
  return { main, hook: () => hook };
}

const op: fc.Arbitrary<Op> = fc.oneof(
  { weight: 3, arbitrary: fc.record({ op: fc.constant("ask" as const), mode: fc.constantFrom<Mode>("refresh", "rebuild", "backfill") }) },
  { weight: 2, arbitrary: fc.constant<Op>({ op: "stop" }) },
  { weight: 2, arbitrary: fc.record({ op: fc.constant("clear" as const), fails: fc.boolean() }) },
  { weight: 2, arbitrary: fc.record({ op: fc.constant("toggle" as const), host: fc.nat(1) }) },
  { weight: 1, arbitrary: fc.constant<Op>({ op: "focus" }) },
  { weight: 2, arbitrary: fc.constant<Op>({ op: "second" }) },
  { weight: 5, arbitrary: fc.record({ op: fc.constant("arrive" as const), pick: fc.nat(3), fails: fc.boolean() }) }
);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
});
afterEach(async () => {
  await unmount?.();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("Contributions accounts", () => {
  it("settle on what main saved, whatever finishes first", { timeout: 120_000 }, async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(op, { maxLength: 14 }), async (ops) => {
        await replay(ops);
      }),
      { numRuns: Number(process.env["MBT_RUNS"] ?? 60) }
    );
  });

  const ask = (mode: Mode): Op => ({ op: "ask", mode });
  const arrive: Op = { op: "arrive", pick: 0, fails: false };
  const clear: Op = { op: "clear", fails: false };

  it("keeps a request made while Clear is still finishing", () =>
    replay([ask("refresh"), clear, ask("backfill")]));

  it("shows what a pass saved before the Clear that failed", () =>
    replay([{ op: "toggle", host: 1 }, arrive, { op: "clear", fails: true }]));

  it("drops the line-count progress when its account is cleared", () =>
    replay([ask("refresh"), arrive, { op: "second" }, clear]));

  it("does not start a stopped account again when the window is focused", () =>
    replay([ask("refresh"), { op: "stop" }, arrive, { op: "focus" }]));

  it("stops every account at once, though the first is slow to unwind", async () => {
    const { main, hook } = await replay([{ op: "toggle", host: 1 }, arrive, arrive]);
    await act(async () => hook().sync("refresh"));
    let stopped!: Promise<void>;
    await act(async () => {
      stopped = hook().cancel();
    });
    expect(main.stops).toEqual([...HOSTS]);
    while (main.net.length) await act(async () => main.net.shift()!(false));
    await act(async () => stopped);
  });

  it("keeps refreshing by itself after a Clear that failed", async () => {
    const { main } = await replay([{ op: "clear", fails: true }, { op: "focus" }]);
    expect(main.calls.map((call) => call.mode)).toEqual(["automatic"]);
  });
});
