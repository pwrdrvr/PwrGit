import { useCallback, useEffect, useSyncExternalStore } from "react";
import { emailIconDomain, type DomainIconSet } from "@pwrgit/shared";
import { dispatch, subscribe } from "./pwrgit";

// One window-wide cache of each email domain's icons. Main keeps the durable
// cache and asks each domain once; this keeps a window from asking main more
// than once per domain, however many tiles draw the same profile.

/** Past main's own retry time, so main finds the domain due. */
const RETRY_SLACK_MS = 1000;

/**
 * The window's cache. Built by one call so its state and helpers live in this
 * function's bytecode, not in the renderer chunk's top-level function, which
 * every bundled module grows (`pnpm check:renderer-bytecode`).
 */
function createDomainIconCache() {
  const sets = new Map<string, DomainIconSet>();
  /** How many mounted hooks draw each domain; a retry is for these only. */
  const wanted = new Map<string, number>();
  /** One pending retry per unreachable domain. */
  const retries = new Map<string, ReturnType<typeof setTimeout>>();
  const asked = new Set<string>();
  const listeners = new Set<() => void>();
  let stopEvents: (() => void) | null = null;

  function notify(): void {
    for (const listener of listeners) listener();
  }

  /** Counts finished lookups per domain, so a reply can tell it is stale. */
  const landed = new Map<string, number>();

  function remember(set: DomainIconSet): void {
    sets.set(set.domain, set);
    scheduleRetry(set);
    notify();
  }

  /**
   * Main retries an unreachable domain only when it is read, and this window
   * reads each domain once. So while a tile still draws an unreachable domain,
   * ask main again when its retry time comes; main still decides whether the
   * domain is due.
   */
  function scheduleRetry(set: DomainIconSet): void {
    const pending = retries.get(set.domain);
    if (pending !== undefined) clearTimeout(pending);
    retries.delete(set.domain);
    if (set.state !== "unreachable" || set.nextRetryAt === undefined) return;
    const delay = Math.max(0, set.nextRetryAt - Date.now()) + RETRY_SLACK_MS;
    retries.set(
      set.domain,
      setTimeout(() => {
        retries.delete(set.domain);
        if ((wanted.get(set.domain) ?? 0) > 0) ask(set.domain, false, true);
      }, delay)
    );
  }

  function finished(set: DomainIconSet): void {
    landed.set(set.domain, (landed.get(set.domain) ?? 0) + 1);
    remember(set);
  }

  function listen(listener: () => void): () => void {
    if (stopEvents === null) {
      stopEvents = subscribe("profile:domainIconsChanged", finished);
    }
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }

  function ask(domain: string, refresh: boolean, again = false): void {
    if (!refresh && !again && asked.has(domain)) return;
    asked.add(domain);
    const before = landed.get(domain) ?? 0;
    void dispatch("profile:domainIcons", { domain, ...(refresh ? { refresh: true } : {}) })
      .then((result) => {
        if (!result.ok || result.value === null) {
          // No answer: let the next tile that mounts ask again.
          asked.delete(domain);
          return;
        }
        // A lookup that finished while this request was in flight already
        // landed through the event; its answer is newer than this reply.
        if ((landed.get(domain) ?? 0) !== before) return;
        remember(result.value);
      })
      .catch(() => {
        asked.delete(domain);
      });
  }

  /** Tests only: forget every cached answer. */
  function reset(): void {
    sets.clear();
    asked.clear();
    landed.clear();
    wanted.clear();
    for (const timer of retries.values()) clearTimeout(timer);
    retries.clear();
    stopEvents?.();
    stopEvents = null;
  }

  return { sets, wanted, listen, ask, reset };
}

const cache = createDomainIconCache();

/**
 * The icons for an email's domain, or null while unknown (or for an email
 * with no usable domain). `refresh` asks the domain again.
 */
export function useDomainIcons(email: string): {
  set: DomainIconSet | null;
  refresh: () => void;
} {
  const domain = emailIconDomain(email);
  const { sets, wanted, listen, ask } = cache;
  const set = useSyncExternalStore(
    listen,
    () => (domain === null ? null : sets.get(domain) ?? null)
  );
  useEffect(() => {
    if (domain === null) return;
    wanted.set(domain, (wanted.get(domain) ?? 0) + 1);
    ask(domain, false);
    return () => {
      const left = (wanted.get(domain) ?? 1) - 1;
      if (left > 0) wanted.set(domain, left);
      else wanted.delete(domain);
    };
  }, [domain, wanted, ask]);
  const refresh = useCallback(() => {
    if (domain !== null) ask(domain, true);
  }, [domain, ask]);
  return { set, refresh };
}

/** Tests only: forget every cached answer. */
export function resetDomainIconsForTests(): void {
  cache.reset();
}
