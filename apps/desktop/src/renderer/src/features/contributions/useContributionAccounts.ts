import { useEffect, useRef, useState } from "react";
import {
  CONTRIBUTION_CAPABILITIES,
  type ContributionCoverage,
  type ContributionIdentity,
  type ContributionLedger,
  type ContributionProgress,
  type ContributionSyncMode,
  type ForgeHostRow
} from "@pwrgit/shared";
import { dispatchOrThrow, PwrGitDispatchError } from "../../lib/pwrgit";

export type ContributionAccount = {
  row: Pick<ForgeHostRow, "host" | "enabled" | "account" | "chosenAccount">;
  identity?: ContributionIdentity | undefined;
  ledger?: ContributionLedger | null | undefined;
  selected: boolean;
  verified: boolean;
  busy: boolean;
  checking: boolean;
  error?: string | undefined;
  retryAt?: string | undefined;
  autoPaused?: boolean | undefined;
  /** A short pass's progress, polled on its own (its ledger reads carry none). */
  progress?: ContributionProgress | null | undefined;
};

const message = (cause: unknown) =>
  cause instanceof Error ? cause.message : "Could not read Contributions.";
const syncAge = (account: ContributionAccount) =>
  Date.now() -
  Date.parse(account.ledger?.syncedThrough ?? "1970-01-01T00:00:00Z");
export const accountRetryAt = (account: ContributionAccount) =>
  account.retryAt ?? account.ledger?.retryAt ?? undefined;
const retryInFuture = (account: ContributionAccount) =>
  Date.parse(accountRetryAt(account) ?? "") > Date.now();
const resetTime = (cause: unknown) =>
  cause instanceof PwrGitDispatchError &&
  cause.error.code === "contribution_rate_limited"
    ? cause.error.detail
    : undefined;

export function useContributionAccounts(profileId: string, timezone: string) {
  const [accounts, setAccounts] = useState<ContributionAccount[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string>();
  const current = useRef<ContributionAccount[]>([]);
  const active = useRef(false);
  const zone = useRef(timezone);
  // An explicit request (Backfill, Re-check, Rebuild, Retry) that arrives
  // while a pass is running waits for it instead of being dropped.
  const queued = useRef(
    new Map<string, { mode: ContributionSyncMode; requested?: ContributionCoverage }>()
  );
  // Incremented whenever clear() starts for a host so an in-flight sync/poll
  // resolving during clear cannot resurrect the cleared ledger or clear busy.
  const clearGeneration = useRef(new Map<string, number>());
  // Hosts with a pass (and the generation it started in) or a clear that has
  // not come back from main yet.
  const syncing = useRef(new Map<string, number>());
  const clearing = useRef(new Set<string>());
  useEffect(() => {
    zone.current = timezone;
  }, [timezone]);

  function patch(host: string, fields: Partial<ContributionAccount>) {
    if (!active.current) return;
    current.current = current.current.map((account) =>
      account.row.host === host ? { ...account, ...fields } : account
    );
    setAccounts(current.current);
  }

  /** Start the request that waited for this host's pass or clear to end. */
  function runQueued(host: string) {
    const next = queued.current.get(host);
    queued.current.delete(host);
    const fresh = current.current.find((item) => item.row.host === host);
    if (next && fresh && active.current)
      void syncAccount(fresh, next.mode, next.requested);
  }

  async function syncAccount(
    account: ContributionAccount,
    mode: ContributionSyncMode,
    requested?: ContributionCoverage
  ) {
    const { identity, row } = account;
    if (account.busy && mode !== "automatic") {
      queued.current.set(row.host, { mode, ...(requested ? { requested } : {}) });
      return;
    }
    if (
      !identity ||
      !account.verified ||
      account.busy ||
      retryInFuture(account) ||
      (mode === "automatic" && account.autoPaused)
    )
      return;
    const scope = { profileId, host: row.host, viewerId: identity.id };
    const generation = clearGeneration.current.get(row.host) ?? 0;
    const stale = () => (clearGeneration.current.get(row.host) ?? 0) !== generation;
    patch(row.host, {
      busy: true,
      error: undefined,
      retryAt: undefined,
      autoPaused: false
    });
    let running = true;
    syncing.current.set(row.host, generation);
    // A top-up returns its ledger in a few requests; only a long pass streams
    // progress, since each read ships the whole ledger across IPC.
    const long =
      (mode !== "automatic" && mode !== "refresh") ||
      !account.ledger?.coveredFrom ||
      !account.ledger.accessibleComplete;
    const poll = long
      ? setInterval(() => {
          void dispatchOrThrow("contribution:ledger-read", scope)
            .then((ledger) => {
              if (running && !stale() && ledger) patch(row.host, { ledger });
            })
            .catch(() => undefined);
        }, 1_000)
      : // A refresh is a few requests, but the line-count pass after it can
        // take minutes; poll its progress alone, not the whole ledger.
        setInterval(() => {
          void dispatchOrThrow("contribution:ledger-progress", scope)
            .then((progress) => {
              const was = current.current.find((item) => item.row.host === row.host)?.progress;
              const same =
                was?.stage === progress?.stage &&
                was?.completed === progress?.completed &&
                was?.total === progress?.total;
              if (running && !stale() && !same) patch(row.host, { progress });
            })
            .catch(() => undefined);
        }, 1_000);
    try {
      const ledger = await dispatchOrThrow("contribution:ledger-sync", {
        ...scope,
        mode,
        timezone: zone.current,
        ...(requested ? { requested } : {})
      });
      if (stale()) return;
      if (ledger) patch(row.host, { ledger });
      else {
        const saved = await dispatchOrThrow(
          "contribution:ledger-read",
          scope
        ).catch(() => null);
        if (!stale() && saved) patch(row.host, { ledger: saved });
      }
    } catch (cause) {
      if (stale()) return;
      const error = message(cause);
      patch(row.host, {
        error,
        retryAt: resetTime(cause),
        ...(/active (?:GitHub )?account changed/i.test(error)
          ? { verified: false }
          : {})
      });
    } finally {
      running = false;
      clearInterval(poll);
      if (syncing.current.get(row.host) === generation)
        syncing.current.delete(row.host);
      if (!stale()) {
        patch(row.host, { busy: false, progress: undefined });
        runQueued(row.host);
      }
    }
  }

  async function verify(
    account: ContributionAccount,
    alive = () => active.current
  ) {
    const { host, enabled } = account.row;
    const login = account.row.account ?? account.row.chosenAccount;
    if (account.checking || retryInFuture(account)) return;
    patch(host, { checking: true, error: undefined, retryAt: undefined });
    const lookup = { profileId, host };
    try {
      const saved = await dispatchOrThrow("contribution:ledger-find", {
        ...lookup,
        ...(login ? { login } : {})
      });
      if (!alive()) return;
      if (saved) {
        patch(host, { identity: saved.identity, ledger: saved });
        if (saved.retryAt && Date.parse(saved.retryAt) > Date.now()) return;
      }
      if (!enabled) {
        patch(host, { error: "Enable this host in Forge settings." });
        return;
      }
      const { identity, ledger } = await dispatchOrThrow(
        "contribution:ledger-verify",
        lookup
      );
      if (!alive()) return;
      patch(host, { identity, ledger, verified: true, checking: false });
      const selected = current.current.find((item) => item.row.host === host);
      if (selected?.selected) void syncAccount(selected, "automatic");
    } catch (cause) {
      if (alive())
        patch(host, {
          verified: false,
          error: message(cause),
          retryAt: resetTime(cause)
        });
    } finally {
      if (alive()) patch(host, { checking: false });
    }
  }

  useEffect(() => {
    let alive = true;
    active.current = true;
    void Promise.allSettled([
      dispatchOrThrow("forge:hosts", {}),
      dispatchOrThrow("contribution:ledger-hosts", { profileId })
    ])
      .then(([directory, savedHosts]) => {
        if (!alive) return;
        const eligible: ContributionAccount["row"][] =
          directory.status === "fulfilled"
            ? directory.value.hosts.filter(
                (row) => CONTRIBUTION_CAPABILITIES[row.kind]
              )
            : [];
        const existingHosts = new Set(eligible.map((row) => row.host));
        if (savedHosts.status === "fulfilled")
          eligible.push(
            ...savedHosts.value.filter((row) => !existingHosts.has(row.host))
          );
        if (!eligible.length && directory.status === "rejected")
          setError(message(directory.reason));
        const selected =
          eligible.find((row) => row.enabled && row.account) ??
          eligible.find((row) => row.enabled) ??
          eligible[0];
        current.current = eligible.map((row) => ({
          row,
          selected: row === selected,
          verified: false,
          busy: false,
          checking: false
        }));
        setAccounts(current.current);
        // Identify every enabled host so its chip can say who is signed in.
        for (const account of current.current)
          void verify(account, () => alive);
      })
      .catch((cause) => {
        if (alive) setError(message(cause));
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    const autoSync = (minimumAge: number) => {
      if (document.visibilityState !== "visible") return;
      for (const account of current.current)
        if (account.selected && syncAge(account) >= minimumAge)
          void syncAccount(account, "automatic");
    };
    const focus = () => autoSync(60_000);
    const periodic = setInterval(() => autoSync(0), 300_000);
    window.addEventListener("focus", focus);
    document.addEventListener("visibilitychange", focus);
    return () => {
      alive = false;
      active.current = false;
      window.removeEventListener("focus", focus);
      document.removeEventListener("visibilitychange", focus);
      clearInterval(periodic);
    };
    // The zone is read at dispatch time. A re-bucket is purely local.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [profileId]);

  const retryAt = accounts
    .filter((account) => account.selected)
    .map((account) => Date.parse(accountRetryAt(account) ?? ""))
    .filter((at) => at > Date.now())
    .sort((a, b) => a - b)[0];
  useEffect(() => {
    if (retryAt === undefined) return;
    const timer = setTimeout(
      () => {
        if (document.visibilityState !== "visible") return;
        for (const account of current.current) {
          if (
            !account.selected ||
            !accountRetryAt(account) ||
            retryInFuture(account)
          )
            continue;
          if (account.verified) void syncAccount(account, "automatic");
          else void verify(account);
        }
      },
      Math.min(2_147_483_647, Math.max(0, retryAt - Date.now() + 50))
    );
    return () => clearTimeout(timer);
    // The latest zone and account state are read when the timer fires.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [retryAt, profileId]);

  function toggle(account: ContributionAccount) {
    patch(account.row.host, { selected: !account.selected });
    if (!account.selected && !account.verified) void verify(account);
    else if (!account.selected && syncAge(account) >= 60_000)
      void syncAccount(account, "automatic");
  }

  function sync(mode: ContributionSyncMode, requested?: ContributionCoverage) {
    for (const account of current.current)
      if (account.selected) void syncAccount(account, mode, requested);
  }

  // Both reach every account at once: main answers only when a pass has
  // unwound, and one slow host must not hold up the others.
  async function cancel() {
    await Promise.all(
      current.current.map(async (account) => {
        const { host } = account.row;
        if (!account.selected || !account.identity || !account.busy) return;
        queued.current.delete(host);
        // Stopped means stopped: focus and the timer leave it alone until the
        // reader asks for a pass again.
        patch(host, { autoPaused: true });
        try {
          await dispatchOrThrow("contribution:ledger-cancel", {
            profileId,
            host,
            viewerId: account.identity.id
          });
        } catch (cause) {
          patch(host, { error: message(cause) });
        }
      })
    );
  }

  async function clearAccount(account: ContributionAccount) {
    const { host } = account.row;
    // Clearing aborts a running pass in main; nothing queued survives it.
    queued.current.delete(host);
    if (!account.identity || clearing.current.has(host)) return;
    clearing.current.add(host);
    const generation = clearGeneration.current.get(host) ?? 0;
    clearGeneration.current.set(host, generation + 1);
    patch(host, { busy: true, autoPaused: true, progress: undefined });
    const scope = { profileId, host, viewerId: account.identity.id };
    try {
      await dispatchOrThrow("contribution:ledger-clear", scope);
      patch(host, { ledger: null });
    } catch (cause) {
      // Nothing was removed. The pass it aborted may have saved more first.
      const saved = await dispatchOrThrow("contribution:ledger-read", scope).catch(
        () => null
      );
      clearGeneration.current.set(host, generation);
      patch(host, {
        error: message(cause),
        autoPaused: account.autoPaused,
        ...(saved ? { ledger: saved } : {})
      });
    } finally {
      clearing.current.delete(host);
      // A pass that outlived a failed clear still owns `busy` and the queue.
      if (syncing.current.get(host) !== clearGeneration.current.get(host)) {
        patch(host, { busy: false });
        runQueued(host);
      }
    }
  }

  async function clear() {
    await Promise.all(
      current.current.filter((account) => account.selected).map(clearAccount)
    );
  }

  return { accounts, loading, error, toggle, sync, cancel, clear, verify };
}
