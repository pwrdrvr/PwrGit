import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import type { DomainIconSet } from "@pwrgit/shared";
import { openDatabase, type DB } from "../persistence/db";
import {
  DOMAIN_ICON_INITIAL_BACKOFF_MS,
  DOMAIN_ICON_MAX_BACKOFF_MS,
  DomainIconStore
} from "./domain-icon-store";
import type { IconTransport } from "./domain-icons";
import { png, text } from "./domain-icon-fixtures";

const databases: DB[] = [];
afterEach(() => {
  for (const db of databases.splice(0)) db.close();
});

/**
 * How acme.dev answers. `icons` and `no-icons` are definitive answers. The
 * rest are outages a lookup can meet: nothing reachable, the page up but the
 * icon host down, the server failing (5xx), or rate limiting (429).
 */
type Network = "icons" | "no-icons" | "down" | "icon-host-down" | "server-error" | "rate-limited";
const DEFINITIVE = new Set<Network>(["icons", "no-icons"]);

/** acme.dev's site, switchable between having an icon, having none, and the outages above. */
function switchableSite() {
  let network: Network = "icons";
  let lookups = 0;
  const transport: IconTransport = {
    get: async (url) => {
      if (url === "https://acme.dev/") lookups += 1;
      if (network === "down") throw new Error("offline");
      if (network === "server-error") return { url, status: 503, bytes: text("unavailable") };
      if (network === "rate-limited") return { url, status: 429, bytes: text("slow down") };
      if (url === "https://acme.dev/") {
        return { url, status: 200, bytes: text('<link rel="apple-touch-icon" href="/touch.png">') };
      }
      if (network === "icon-host-down") throw new Error("icon host offline");
      if (url === "https://acme.dev/touch.png" && network === "icons") {
        return { url, status: 200, bytes: png(180) };
      }
      return { url, status: 404, bytes: text("not found") };
    }
  };
  return {
    transport,
    setNetwork: (next: Network) => {
      network = next;
    },
    lookups: () => lookups
  };
}

function store(site: ReturnType<typeof switchableSite>, clock: { now: number }, events: DomainIconSet[] = []) {
  const db = openDatabase(":memory:");
  databases.push(db);
  return new DomainIconStore(db, {
    transport: site.transport,
    now: () => clock.now,
    onChanged: (set) => events.push(set)
  });
}

const settle = async (s: DomainIconStore): Promise<void> => {
  await s.lookup("acme.dev").catch(() => undefined);
};

type ModelAnswer = { state: "ready" | "none" | "unreachable"; failures: number; retryAt: number };

type Op =
  | { kind: "read"; refresh: boolean }
  | { kind: "network"; to: Network }
  | { kind: "wait"; ms: number };

const op: fc.Arbitrary<Op> = fc.oneof(
  { weight: 4, arbitrary: fc.nat(3).map((n) => ({ kind: "read" as const, refresh: n === 0 })) },
  { weight: 2, arbitrary: fc.constantFrom<Network>("icons", "no-icons", "down", "icon-host-down", "server-error", "rate-limited").map((to) => ({ kind: "network" as const, to })) },
  {
    weight: 2,
    arbitrary: fc
      .constantFrom(1000, DOMAIN_ICON_INITIAL_BACKOFF_MS, 3 * DOMAIN_ICON_INITIAL_BACKOFF_MS, DOMAIN_ICON_MAX_BACKOFF_MS)
      .map((ms) => ({ kind: "wait" as const, ms }))
  }
);

/**
 * Replays operations against a fresh store and a reference model. The model:
 * a domain is asked when it has no answer, on refresh, or when an unreachable
 * answer's retry time has come; a definitive answer replaces what was held;
 * anything else keeps a held answer, or backs off from no answer.
 */
async function replay(ops: Op[]): Promise<void> {
  const site = switchableSite();
  const clock = { now: 1_000_000 };
  const s = store(site, clock);
  let network: Network = "icons";
  let model = null as ModelAnswer | null;
  let lookups = 0;

  for (const step of ops) {
    if (step.kind === "network") {
      network = step.to;
      site.setNetwork(step.to);
      continue;
    }
    if (step.kind === "wait") {
      clock.now += step.ms;
      continue;
    }
    const due =
      step.refresh ||
      model === null ||
      (model.state === "unreachable" && model.retryAt <= clock.now);
    const answer = s.read("acme.dev", { refresh: step.refresh });
    if (!due) {
      expect(answer.state).toBe(model!.state);
      expect(answer.icons.length > 0).toBe(model!.state === "ready");
      // A window re-asks at this time; main must say when it is.
      expect(answer.nextRetryAt).toBe(model!.state === "unreachable" ? model!.retryAt : undefined);
      continue;
    }
    expect(answer.state).toBe("checking");
    lookups += 1;
    await settle(s);
    if (!DEFINITIVE.has(network)) {
      // An answer already held survives a failed look.
      const held: ModelAnswer | null = model;
      if (held === null || held.state === "unreachable") {
        const failures: number = (held?.failures ?? 0) + 1;
        model = {
          state: "unreachable",
          failures,
          retryAt:
            clock.now +
            Math.min(DOMAIN_ICON_MAX_BACKOFF_MS, DOMAIN_ICON_INITIAL_BACKOFF_MS * 2 ** (failures - 1))
        };
      }
    } else {
      model = { state: network === "icons" ? "ready" : "none", failures: 0, retryAt: 0 };
    }
    expect(site.lookups()).toBe(lookups);
  }
  expect(site.lookups()).toBe(lookups);
}

const read = (refresh = false): Op => ({ kind: "read", refresh });
const net = (to: Network): Op => ({ kind: "network", to });

describe("DomainIconStore (model)", () => {
  it("asks a domain once, keeps the answer, and retries only an unreachable domain on its backoff", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(op, { maxLength: 30 }), replay),
      { numRuns: Number(process.env["MBT_RUNS"] ?? 150) }
    );
  }, 600_000);

  // Shrunk counterexamples from the sweep above, each a broken promise.
  it("a server error is not an answer: the domain is retried, never marked iconless", async () => {
    await replay([net("server-error"), read(true), read()]);
  });

  it("rate limiting is not an answer: the domain is retried, never marked iconless", async () => {
    await replay([net("rate-limited"), read(), read()]);
  });

  it("the icon host being down keeps the icons a domain already had", async () => {
    await replay([read(), net("icon-host-down"), read(true), read()]);
  });

  it("joins one lookup however many windows ask while it runs", async () => {
    const site = switchableSite();
    const events: DomainIconSet[] = [];
    const s = store(site, { now: 1 }, events);
    for (let i = 0; i < 5; i += 1) expect(s.read("acme.dev").state).toBe("checking");
    await settle(s);
    expect(site.lookups()).toBe(1);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ domain: "acme.dev", state: "ready", icons: [{ width: 180 }] });
    expect(s.read("ACME.dev").icons[0]?.src).toMatch(/^data:image\/png;base64,/);
  });

  it("never sends a request for a domain on the user's own network", () => {
    const site = switchableSite();
    const s = store(site, { now: 1 });
    for (const domain of ["localhost", "10.0.0.1", "nas.local", "corp.internal"]) {
      expect(s.read(domain)).toEqual({ domain, state: "none", icons: [] });
    }
    expect(site.lookups()).toBe(0);
  });
});
