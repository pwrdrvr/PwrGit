import fc from "fast-check";
import { expect, it } from "vitest";
import {
  FORGE_KINDS,
  canonicalForgeHostname,
  filterForgeStatusesForProfile,
  forgeCapabilities,
  forgeProduct,
  searchableForgeInstances,
  type ForgeHostStatus,
  type ForgeStatus
} from "@pwrgit/shared";
import { cloneSearchInstances } from "./clone-dialog";

// The Clone dialog lists, before anything is typed, which instances "All"
// will search. `searchableForgeInstances` decides what the search actually
// asks; this holds the list the user reads to that oracle, over arbitrary
// inventories (hosts off, signed out, assumed SaaS hosts, CLIs missing).

const HOSTS = ["github.com", "gitlab.com", "github.northwind-labs.net", "git.quarry.example", "code.fernhill.example"];
const hostStatus: fc.Arbitrary<ForgeHostStatus> = fc
  .record({ host: fc.constantFrom(...HOSTS), enabled: fc.boolean(), loggedIn: fc.boolean() })
  .map((row) => ({ ...row, loggedIn: row.enabled && row.loggedIn }));
const status = (kind: (typeof FORGE_KINDS)[number]): fc.Arbitrary<ForgeStatus> =>
  fc.record({
    installed: fc.boolean(),
    loggedIn: fc.boolean(),
    hosts: fc.uniqueArray(hostStatus, { maxLength: 4, selector: (row) => row.host }),
    assumed: fc.option(hostStatus, { nil: undefined })
  }).map(({ installed, loggedIn, hosts, assumed }) => ({
    kind,
    cli: forgeProduct(kind).cli,
    capabilities: forgeCapabilities(kind),
    installed,
    loggedIn: installed && loggedIn,
    hosts: installed ? hosts : [],
    // `assumedHost` is by definition a host no row names.
    ...(installed && assumed !== undefined && !hosts.some((row) => row.host === assumed.host)
      ? { assumedHost: assumed }
      : {})
  }));
const inventory = fc.tuple(...FORGE_KINDS.map(status));

it("lists as searched exactly the instances the search asks, and every other known instance once with a reason", () => {
  fc.assert(fc.property(inventory, (statuses) => {
    const listed = cloneSearchInstances(statuses);
    const asked = searchableForgeInstances(statuses).map((i) => `${i.host}|${i.hostname}`);
    const searched = listed.filter((i) => i.state === "searched").map((i) => `${i.host}|${i.hostname}`);
    expect(searched).toEqual([...new Set(asked)]);

    const keys = listed.map((i) => `${i.host}|${i.hostname}`);
    expect(new Set(keys).size).toBe(keys.length);
    for (const instance of listed) {
      if (instance.state === "searched") expect(instance.hint).toBeUndefined();
      else expect(instance.hint).toBeTruthy();
    }
    // Nothing from a missing CLI, and nothing a CLI did not report.
    for (const instance of listed) {
      const owner = statuses.find((s) => s.kind === instance.host)!;
      expect(owner.installed).toBe(true);
    }
    // A host the user switched off is never worded as a sign-in problem.
    for (const s of statuses) {
      for (const row of [...s.hosts, ...(s.assumedHost ? [s.assumedHost] : [])]) {
        const shown = listed.find((i) => i.host === s.kind && i.hostname === row.host);
        if (s.installed && !row.enabled && shown !== undefined) expect(shown.state).toBe("off");
      }
    }
  }), { numRuns: 400 });
});

it("per-profile forgeHosts filtering never leaks excluded hosts or re-invents SaaS fallbacks", () => {
  const allowlist = fc.option(
    fc.subarray([...HOSTS, "WWW.GITHUB.COM", "GitLab.Com"], { minLength: 0, maxLength: 5 }),
    { nil: undefined }
  );
  fc.assert(fc.property(inventory, allowlist, (statuses, profileHosts) => {
    const filtered = filterForgeStatusesForProfile(statuses, profileHosts);
    const listed = cloneSearchInstances(filtered);
    const asked = searchableForgeInstances(filtered).map((i) => `${i.host}|${i.hostname}`);
    const searched = listed.filter((i) => i.state === "searched").map((i) => `${i.host}|${i.hostname}`);
    expect(searched).toEqual([...new Set(asked)]);

    if (profileHosts === undefined) {
      expect(asked).toEqual(searchableForgeInstances(statuses).map((i) => `${i.host}|${i.hostname}`));
      return;
    }
    const allowed = new Set(
      profileHosts.map((h) => canonicalForgeHostname(h)).filter((h): h is string => h !== null)
    );
    for (const instance of listed) {
      expect(allowed.has(instance.hostname)).toBe(true);
    }
    for (const instance of searchableForgeInstances(filtered)) {
      expect(allowed.has(instance.hostname)).toBe(true);
    }
    if (allowed.size === 0) {
      expect(listed).toEqual([]);
      expect(asked).toEqual([]);
    }
  }), { numRuns: 400 });
});
