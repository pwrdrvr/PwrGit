import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  LARGE_CHECKOUT_INDEX_BYTES,
  LARGE_CHECKOUT_INDEX_ENTRIES,
  SLOW_STATUS_DURATION_MS,
  canonicalizeConeDirectories,
  classifyCheckoutCost,
  coneCoverageForDirectory,
  createConeMatcher,
  isPathInCone,
  normalizeConeDirectory,
  parseSparseCheckoutPatterns
} from "./sparse-checkout";

const segmentArb = fc.stringMatching(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,8}$/);
const dirPathArb = fc
  .array(segmentArb, { minLength: 1, maxLength: 4 })
  .map((parts) => parts.join("/"));
const filePathArb = fc
  .array(segmentArb, { minLength: 1, maxLength: 5 })
  .map((parts) => parts.join("/"));

function renderGitConeFile(cones: readonly string[]): string {
  const lines = ["/*", "!/*/"];
  const emitted = new Set<string>();
  const sorted = [...cones].sort();
  for (const cone of sorted) {
    const parts = cone.split("/");
    for (let i = 1; i < parts.length; i += 1) {
      const parent = parts.slice(0, i).join("/");
      if (!emitted.has(parent)) {
        emitted.add(parent);
        lines.push(`/${parent}/`, `!/${parent}/*/`);
      }
    }
    if (!emitted.has(cone)) {
      emitted.add(cone);
      lines.push(`/${cone}/`);
    }
  }
  return `${lines.join("\n")}\n`;
}

describe("sparse-checkout pure rules (property)", () => {
  it("normalizeConeDirectory is idempotent on valid paths and rejects traversal/.git/backslashes", () => {
    fc.assert(
      fc.property(dirPathArb, (dir) => {
        const once = normalizeConeDirectory(`/${dir}/`);
        expect(once).toBe(dir);
        expect(normalizeConeDirectory(once!)).toBe(once);
      })
    );

    for (const bad of [
      "",
      "/",
      ".",
      "..",
      "a/../b",
      "a/./b",
      "a//b",
      ".git",
      "a/.git/hooks",
      "a/.GIT",
      "a\\b",
      "a\0b",
      "a\nb"
    ]) {
      expect(normalizeConeDirectory(bad)).toBeNull();
    }
  });

  it("canonicalizeConeDirectories is idempotent and preserves cone membership for every file path", () => {
    fc.assert(
      fc.property(
        fc.array(dirPathArb, { minLength: 0, maxLength: 8 }),
        fc.array(filePathArb, { minLength: 1, maxLength: 12 }),
        (rawDirs, files) => {
          const first = canonicalizeConeDirectories(rawDirs);
          expect(first.ok).toBe(true);
          if (!first.ok) return;

          const second = canonicalizeConeDirectories(first.cones);
          expect(second).toEqual({
            ok: true,
            cones: first.cones,
            subsumed: []
          });

          // No cone in the canonical set may be a strict child of another.
          for (const a of first.cones) {
            for (const b of first.cones) {
              if (a !== b) expect(a.startsWith(`${b}/`)).toBe(false);
            }
          }

          // Membership is invariant under canonicalization.
          for (const file of files) {
            expect(isPathInCone(file, first.cones)).toBe(
              isPathInCone(file, rawDirs)
            );
          }
        }
      )
    );
  });

  it("isPathInCone always includes root files and ancestor direct files, and agrees with coneCoverageForDirectory", () => {
    fc.assert(
      fc.property(
        fc.array(dirPathArb, { minLength: 0, maxLength: 6 }),
        segmentArb,
        dirPathArb,
        (rawCones, fileName, dir) => {
          const canonical = canonicalizeConeDirectories(rawCones);
          if (!canonical.ok) return;
          const cones = canonical.cones;

          // Root files are always included in cone mode.
          expect(isPathInCone(fileName, cones)).toBe(true);

          // Direct file in `dir` is in cone iff `dir` is included or an ancestor.
          const coverage = coneCoverageForDirectory(dir, cones);
          expect(isPathInCone(`${dir}/${fileName}`, cones)).toBe(
            coverage !== "excluded"
          );

          // A nested file under `dir/sub` is in cone if `dir` itself is included.
          if (coverage === "included") {
            expect(isPathInCone(`${dir}/sub/${fileName}`, cones)).toBe(true);
          }

          // O(depth) ConeMatcher must match the reference linear predicates identically.
          const matcher = createConeMatcher(cones);
          expect(matcher.isPathInCone(fileName)).toBe(isPathInCone(fileName, cones));
          expect(matcher.isPathInCone(`${dir}/${fileName}`)).toBe(
            isPathInCone(`${dir}/${fileName}`, cones)
          );
          expect(matcher.isPathInCone(`${dir}/sub/${fileName}`)).toBe(
            isPathInCone(`${dir}/sub/${fileName}`, cones)
          );
          expect(matcher.coverageForDirectory(dir)).toBe(coverage);
          expect(matcher.hasDirectCone(dir)).toBe(cones.includes(dir));
        }
      )
    );
  });

  it("parseSparseCheckoutPatterns round-trips canonical Git cone files and rejects non-cone rules", () => {
    fc.assert(
      fc.property(
        fc.array(dirPathArb, { minLength: 0, maxLength: 8 }),
        (rawCones) => {
          const canonical = canonicalizeConeDirectories(rawCones);
          if (!canonical.ok) return;
          const content = renderGitConeFile(canonical.cones);
          const parsed = parseSparseCheckoutPatterns(content);
          expect(parsed).toEqual({ isCone: true, cones: canonical.cones });
        }
      )
    );

    for (const nonCone of [
      "*.md\n",
      "src/*.ts\n!src/generated/\n",
      "/*\n!/*/\n/src/*.ts\n",
      "/*\n/src/\n", // missing !/*/
      "/*\n!/*/\n!/src/*/\n", // missing /src/ parent
      "/*\n!/*/\n/a/\n!/a/*/\n", // dangling excluded parent with no leaf cone
      "/*\n!/*/\n/a/b/\n", // missing /a/ and !/a/*/ ancestor rules
      ""
    ]) {
      expect(parseSparseCheckoutPatterns(nonCone).isCone, nonCone).toBe(false);
    }

    // Git writes `/app/\[slug]/` (escaping `[` but leaving `]` unescaped).
    expect(
      parseSparseCheckoutPatterns("/*\n!/*/\n/app/\n!/app/*/\n/app/\\[slug]/\n")
    ).toEqual({
      isCone: true,
      cones: ["app/[slug]"]
    });

    // Overlapping leaf cones canonicalize to the minimal parent cone set.
    expect(
      parseSparseCheckoutPatterns("/*\n!/*/\n/a/\n/a/b/\n")
    ).toEqual({
      isCone: true,
      cones: ["a"]
    });
  });

  it("classifyCheckoutCost is monotonic and flags any single threshold breach", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: LARGE_CHECKOUT_INDEX_ENTRIES * 3 }),
        fc.integer({ min: 0, max: LARGE_CHECKOUT_INDEX_BYTES * 3 }),
        fc.integer({ min: 0, max: SLOW_STATUS_DURATION_MS * 3 }),
        (entries, bytes, durationMs) => {
          const cost = classifyCheckoutCost({
            indexEntries: entries,
            indexBytes: bytes,
            lastStatusDurationMs: durationMs
          });
          const expectedLarge =
            entries >= LARGE_CHECKOUT_INDEX_ENTRIES ||
            bytes >= LARGE_CHECKOUT_INDEX_BYTES ||
            durationMs >= SLOW_STATUS_DURATION_MS;
          expect(cost.level).toBe(expectedLarge ? "large" : "normal");

          // Increasing any metric must never downgrade "large" back to "normal".
          if (cost.level === "large") {
            const larger = classifyCheckoutCost({
              indexEntries: entries + 1,
              indexBytes: bytes + 1,
              lastStatusDurationMs: durationMs + 1
            });
            expect(larger.level).toBe("large");
          }
        }
      )
    );
  });
});
