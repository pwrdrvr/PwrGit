import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { GitHubRepoProvider, VIEWER_FORKS_BATCH, VIEWER_FORKS_CONCURRENCY } from "./repo-provider";
import { ViewerForkReads } from "../../git/viewer-forks";
import type { CloneRepository } from "@pwrgit/shared";

/**
 * The fork lookup's `gh` processes, across everything that can overlap: a
 * search per settled keystroke, each instance of an All search, and lookups
 * that outlive the search's 2s budget. Main decides how many processes
 * exist, so the ceiling holds over all of them, not per lookup.
 */

const RUNS = Number(process.env.MBT_RUNS ?? 25);

function row(nameWithOwner: string, hostname: string): CloneRepository {
  const [owner, name] = nameWithOwner.split("/") as [string, string];
  return {
    name, owner, nameWithOwner, visibility: "public", host: "github", hostname,
    sshUrl: "", httpsUrl: "", localPaths: []
  };
}

function countingGh() {
  const stats = { running: 0, peak: 0, calls: 0 };
  const gh = async (args: string[]): Promise<string> => {
    stats.calls += 1;
    stats.running += 1;
    stats.peak = Math.max(stats.peak, stats.running);
    await new Promise((resolve) => setTimeout(resolve, 2));
    stats.running -= 1;
    const count = args.filter((arg) => /^o\d+=/.test(arg)).length;
    return JSON.stringify({
      data: Object.fromEntries(Array.from({ length: count }, (_, i) => [`r${i}`, { forks: { nodes: [] } }]))
    });
  };
  return { gh, stats };
}

describe("viewer-fork lookups in flight", () => {
  it("never run more than the ceiling of gh processes, however many searches and instances overlap", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 8 }),
        fc.integer({ min: 1, max: 3 }),
        fc.integer({ min: 1, max: 40 }),
        async (searches, instances, rows) => {
          const { gh, stats } = countingGh();
          const hostnames = ["github.com", "ghe.one.example", "ghe.two.example"].slice(0, instances);
          const providers = hostnames.map((hostname, i) => new GitHubRepoProvider(gh, i === 0 ? undefined : hostname));
          const reads = new ViewerForkReads(Date.now, 60_000);
          await Promise.all(
            Array.from({ length: searches }, (_, search) =>
              Promise.all(providers.map((provider) =>
                reads.annotate(
                  provider,
                  Array.from({ length: rows }, (_, i) => row(`o${search}/r${i}`, provider.hostname))
                )
              ))
            )
          );
          expect(stats.peak).toBeLessThanOrEqual(VIEWER_FORKS_CONCURRENCY);
          // Every distinct row is asked once, ten to a request.
          expect(stats.calls).toBe(searches * instances * Math.ceil(rows / VIEWER_FORKS_BATCH));
        }
      ),
      { numRuns: RUNS }
    );
  });
});
