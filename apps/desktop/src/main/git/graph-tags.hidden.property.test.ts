import fc from "fast-check";
import { ok } from "@pwrgit/shared";
import { describe, expect, it } from "vitest";
import type { GitExec } from "./dugite";
import { readGraphTagIndex, withoutHiddenTags, type GraphLocalTag } from "./graph-tags";

/*
 * The lineage's hidden-tag chip swap (design: Upstream Tags After Moving On).
 *
 * Differential oracle: the scan itself. A commit whose chip was a hidden
 * remote's tag must show exactly what `readGraphTagIndex` would have drawn
 * had the hidden tags never been there, and every other chip stays.
 *
 * Work: the swap reads the repository's tags once per graph request. It read
 * them once per hidden chip, so a fork with thousands of the original's tags
 * on drawn commits paid chips x tags on every lineage load.
 */

type Fixture = { name: string; annotated: boolean; commit: string; index: number };

const COMMITS = ["a", "b", "c", "d"].map((c) => c.repeat(40));
const NAMES = ["v1.5.0", "v1.0.0", "v0.27.1", "v0.2.0", "v2.0.0-rc.1", "nightly", "release-x", "v3.1.0+build.7"];

const fixtures = fc
  .uniqueArray(
    fc.record({ name: fc.constantFrom(...NAMES), annotated: fc.boolean(), commit: fc.constantFrom(...COMMITS) }),
    { selector: (tag) => tag.name, minLength: 1 }
  )
  .map((tags) => tags.map((tag, index) => ({ ...tag, index })));

const objectOf = (tag: Fixture): string => (tag.annotated ? String(tag.index).padStart(40, "f") : tag.commit);

/** `for-each-ref` output in the order given (the scan's order), as Git prints it. */
function fakeGit(tags: readonly Fixture[]): GitExec {
  const stdout = tags
    .map((tag) =>
      tag.annotated
        ? [tag.name, "tag", objectOf(tag), "commit", tag.commit].join("\0")
        : [tag.name, "commit", tag.commit, "", ""].join("\0")
    )
    .join("\n");
  return (async () => ok({ stdout: `${stdout}\n`, stderr: "", exitCode: 0 })) as unknown as GitExec;
}

async function scan(tags: readonly Fixture[]) {
  const index = await readGraphTagIndex(fakeGit(tags), "/repo");
  if (!index.ok) throw new Error(index.error.message);
  return index.value;
}

/** Yields `all` and counts what it yields. */
function counting(all: readonly GraphLocalTag[]): { iterable: Iterable<GraphLocalTag>; reads: () => number } {
  let reads = 0;
  return {
    iterable: {
      *[Symbol.iterator]() {
        for (const tag of all) {
          reads += 1;
          yield tag;
        }
      }
    },
    reads: () => reads
  };
}

describe("withoutHiddenTags", () => {
  it("draws what the scan would have drawn without the hidden tags", async () => {
    await fc.assert(
      fc.asyncProperty(fixtures, fc.array(fc.nat(), { maxLength: NAMES.length }), async (tags, picks) => {
        const hidden = new Map(picks.map((pick) => [tags[pick % tags.length]!.name, "upstream"]));
        const withAll = await scan(tags);
        const withoutHidden = await scan(tags.filter((tag) => !hidden.has(tag.name)));
        const got = withoutHiddenTags(withAll.prominent, withAll.all, hidden);
        expect(got).toEqual(withoutHidden.prominent);
      })
    );
  });

  it("reads the repository's tags once, however many chips are hidden", async () => {
    // Shrunk from the scaling probe: four drawn commits, each chip the
    // original's tag, among the fork's own on the same commits.
    const tags: Fixture[] = COMMITS.flatMap((commit, i) => [
      { name: `v9.${i}.0`, annotated: true, commit, index: i * 2 },
      { name: `v0.${i}.0`, annotated: false, commit, index: i * 2 + 1 }
    ]);
    const { prominent, all } = await scan(tags);
    const hidden = new Map(COMMITS.map((_, i) => [`v9.${i}.0`, "upstream"]));
    const reads = counting(all);
    const got = withoutHiddenTags(prominent, reads.iterable, hidden);
    expect(Object.values(got).map((tag) => tag.name)).toEqual(COMMITS.map((_, i) => `v0.${i}.0`));
    expect(reads.reads()).toBeLessThanOrEqual(all.length);
  });
});
