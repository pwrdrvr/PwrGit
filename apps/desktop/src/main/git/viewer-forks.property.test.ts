import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CloneRepository, ForgeRepoRef } from "@pwrgit/shared";
import type { ForgeRepoProvider } from "../forge/repo-provider";
import { ViewerForkReads } from "./viewer-forks";

/**
 * The clone dialog's "your fork" answers, against a forge whose truth can
 * change (a fork is made), whose answers are slow, out of order, or fail.
 *
 * Rules held:
 * - A row carries `viewerForks` only as the forge last said it, never from
 *   before a change, and never `[]` from a failure (absent = not asked).
 * - No repository is asked about while a request for it is still in flight,
 *   or while a fresh answer is cached.
 * - `annotate` returns within its budget, however slow the forge.
 */

const RUNS = Number(process.env.MBT_RUNS ?? 60);
const BUDGET = 2_000;
const SLUGS = ["a/one", "a/two", "b/one", "c/three", "d/four"];

function row(nameWithOwner: string): CloneRepository {
  const [owner, name] = nameWithOwner.split("/") as [string, string];
  return {
    name, owner, nameWithOwner, visibility: "public", host: "github", hostname: "github.com",
    sshUrl: "", httpsUrl: "", localPaths: []
  };
}

type Command =
  | { kind: "search"; slugs: string[] }
  | { kind: "fork"; slug: string }
  | { kind: "wait"; ms: number };

const command: fc.Arbitrary<Command> = fc.oneof(
  { weight: 4, arbitrary: fc.subarray(SLUGS, { minLength: 1 }).map((slugs) => ({ kind: "search" as const, slugs })) },
  { weight: 1, arbitrary: fc.constantFrom(...SLUGS).map((slug) => ({ kind: "fork" as const, slug })) },
  { weight: 2, arbitrary: fc.integer({ min: 0, max: 4_000 }).map((ms) => ({ kind: "wait" as const, ms })) }
);

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("ViewerForkReads", () => {
  it("never shows a stale, invented or failed answer, and never asks twice at once", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(command, { minLength: 1, maxLength: 25 }),
        fc.infiniteStream(fc.tuple(fc.integer({ min: 0, max: 5_000 }), fc.boolean())),
        async (commands, behaviour) => {
          vi.clearAllTimers();
          let clock = 0;
          vi.setSystemTime(0);
          const truth = new Map<string, ForgeRepoRef[]>(SLUGS.map((slug) => [slug, []]));
          let version = 0;
          const inflight = new Map<string, number>();
          const plays = behaviour[Symbol.iterator]();
          const provider: ForgeRepoProvider = {
            host: "github",
            hostname: "github.com",
            viewerForks: (asked: readonly string[]) => {
              // After a fork the old answer is stale, so asking again while
              // it is still on its way is right; within one version it is not.
              const snapshot = version;
              for (const slug of asked) {
                const key = `${slug}@${snapshot}`;
                expect(inflight.get(key) ?? 0, `asked ${slug} twice at once`).toBe(0);
                inflight.set(key, 1);
              }
              const [delay, fails] = plays.next().value as [number, boolean];
              const answer = new Map(asked.map((slug): [string, ForgeRepoRef[]] => [slug, [...(truth.get(slug) ?? [])]]));
              return new Promise((resolve, reject) => {
                setTimeout(() => {
                  for (const slug of asked) inflight.set(`${slug}@${snapshot}`, 0);
                  if (fails) reject(new Error("gh: HTTP 502"));
                  else resolve(answer);
                }, delay);
              });
            }
          } as unknown as ForgeRepoProvider;
          const reads = new ViewerForkReads(() => clock, BUDGET);

          for (const step of commands) {
            if (step.kind === "wait") {
              clock += step.ms;
              await vi.advanceTimersByTimeAsync(step.ms);
              continue;
            }
            if (step.kind === "fork") {
              const me = `me/${step.slug.split("/")[1]}-${version}`;
              truth.set(step.slug, [...(truth.get(step.slug) ?? []), { nameWithOwner: me, url: `https://github.com/${me}` }]);
              version += 1;
              reads.invalidate();
              continue;
            }
            const started = clock;
            const pending = reads.annotate(provider, step.slugs.map(row));
            let rows: CloneRepository[] | undefined;
            void pending.then((value) => { rows = value; });
            await vi.advanceTimersByTimeAsync(BUDGET);
            clock = started + BUDGET;
            expect(rows, "annotate outlived its budget").toBeDefined();
            for (const annotated of rows!) {
              if (annotated.viewerForks === undefined) continue;
              // Whatever is shown is what the forge says now.
              expect(annotated.viewerForks).toEqual(truth.get(annotated.nameWithOwner));
            }
          }
          await vi.runAllTimersAsync();
        }
      ),
      { numRuns: RUNS }
    );
  });

  it("asks once for a repeated search, and again only after it expires", async () => {
    const lookup = vi.fn(async (slugs: readonly string[]) =>
      new Map(slugs.map((slug) => [slug, [{ nameWithOwner: "me/x", url: "https://github.com/me/x" }]]))
    );
    const provider = { host: "github", hostname: "github.com", viewerForks: lookup } as unknown as ForgeRepoProvider;
    let clock = 0;
    const reads = new ViewerForkReads(() => clock, BUDGET, 60_000);
    const first = await reads.annotate(provider, [row("a/one"), row("a/two")]);
    expect(first.map((r) => r.viewerForks?.length)).toEqual([1, 1]);
    await reads.annotate(provider, [row("a/one"), row("a/two")]);
    expect(lookup).toHaveBeenCalledTimes(1);
    await reads.annotate(provider, [row("a/one"), row("b/one")]);
    expect(lookup).toHaveBeenLastCalledWith(["b/one"]);
    clock = 61_000;
    await reads.annotate(provider, [row("a/one")]);
    expect(lookup).toHaveBeenLastCalledWith(["a/one"]);
  });

  it("leaves local rows, other forges' rows and providers without the lookup alone", async () => {
    const lookup = vi.fn(async () => new Map<string, ForgeRepoRef[]>());
    const reads = new ViewerForkReads(() => 0, BUDGET);
    const local = { ...row("x/y"), localPath: "/src/y" };
    const gitlab = { ...row("x/z"), host: "gitlab" as const };
    const out = await reads.annotate(
      { host: "github", hostname: "github.com", viewerForks: lookup } as unknown as ForgeRepoProvider,
      [local, gitlab]
    );
    expect(lookup).not.toHaveBeenCalled();
    expect(out).toEqual([local, gitlab]);
    const none = await reads.annotate({ host: "gitlab", hostname: "gitlab.com" } as unknown as ForgeRepoProvider, [gitlab]);
    expect(none[0]).not.toHaveProperty("viewerForks");
  });
});
