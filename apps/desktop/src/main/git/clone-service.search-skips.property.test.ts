import fc from "fast-check";
import { expect, it } from "vitest";
import { openDatabase } from "../persistence/db";
import { ProfileService } from "../profiles/profile-service";
import { ForgeRepoRegistry } from "../forge/repo-provider";
import { ForgeStatusService } from "../forge/status";
import { GitHubRepoProvider } from "../forge/github/repo-provider";
import { CloneService } from "./clone-service";
import { RepoIndexer } from "./repo-indexer";
import { createSystemGit } from "./test-support/system-git";

/**
 * Rule: an All search names every instance that failed, whatever the other
 * instances answered. It used to report a failure only when no instance
 * returned a row, so an expired Enterprise sign-in beside github.com's rows
 * read as "that repository does not exist".
 *
 * Oracle: per instance, the outcome the fake CLI was told to give. Every
 * instance told to fail is in `skipped` with the right code, no instance that
 * answered is, and every row an answering instance returned is listed.
 *
 * Every host, account and repository is contrived. `MBT_RUNS` widens it.
 */

const HOSTS = [
  "github.com",
  "github.northwind-labs.net",
  "code.fabrikam-tools.example",
  "git.contoso-outfitters.example"
];

type Outcome = { kind: "rows"; count: number } | { kind: "signed_out" } | { kind: "broken" };
const outcome: fc.Arbitrary<Outcome> = fc.oneof(
  fc.record({ kind: fc.constant("rows" as const), count: fc.integer({ min: 0, max: 2 }) }),
  fc.constant({ kind: "signed_out" as const }),
  fc.constant({ kind: "broken" as const })
);

const systemGit = createSystemGit();

it("an All search names every instance that failed, beside any rows", async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.integer({ min: 1, max: HOSTS.length }).chain((n) =>
        fc.array(outcome, { minLength: n, maxLength: n })
      ),
      async (outcomes) => {
        const hosts = HOSTS.slice(0, outcomes.length);
        const told = new Map(hosts.map((host, i) => [host, outcomes[i]!]));
        const db = openDatabase(":memory:");
        try {
          const profiles = new ProfileService(db);
          const profile = profiles.create({ name: "Northwind", email: "o-dev@northwind-labs.net", roots: [] });
          const provider = (hostname: string) => new GitHubRepoProvider(async () => {
            const said = told.get(hostname)!;
            if (said.kind === "signed_out") throw new Error("not logged into any GitHub hosts; run gh auth login");
            if (said.kind === "broken") throw new Error("HTTP 502: Bad Gateway");
            return JSON.stringify(Array.from({ length: said.count }, (_, i) => ({
              fullName: `paper/kite-${i}`, name: `kite-${i}`, visibility: "private"
            })));
          }, hostname);
          const registry = new ForgeRepoRegistry();
          registry.register(provider("github.com"), provider);
          const status = new ForgeStatusService({
            probes: [{ kind: "github", cli: "gh", installed: async () => true, loggedIn: async () => true }],
            hosts: () => hosts.map((host) => ({ kind: "github", host, enabled: true }))
          });
          const service = new CloneService(db, systemGit, new RepoIndexer(db, systemGit), profiles, registry, status);

          const result = await service.searchSources(profile.id, "kite", "all");

          expect(result.ok).toBe(true);
          if (!result.ok) return;
          const failed = hosts.filter((host) => told.get(host)!.kind !== "rows");
          expect(
            result.value.skipped.map(({ hostname, code }) => `${hostname}:${code}`).sort()
          ).toEqual(failed.map((host) =>
            `${host}:${told.get(host)!.kind === "signed_out" ? "forge_login_required" : "search_failed"}`
          ).sort());
          const answered = hosts.flatMap((host) => {
            const said = told.get(host)!;
            return said.kind === "rows"
              ? Array.from({ length: said.count }, (_, i) => `paper/kite-${i}@${host}`)
              : [];
          });
          expect(
            result.value.repositories.map((row) => `${row.nameWithOwner}@${row.hostname}`).sort()
          ).toEqual(answered.sort());
        } finally {
          db.close();
        }
      }
    ),
    { numRuns: Number(process.env["MBT_RUNS"] ?? 40) }
  );
}, 60_000);
