import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fc from "fast-check";
import { expect, it } from "vitest";
import { planReviewedRemoteFetch } from "./bulk-fetch-collisions";

const branchPairs = [
  ["fast-CI", "fast-ci"],
  ["Team/one", "team/two"],
  ["Straße", "STRASSE"],
  ["Σ", "ς"],
  ["ẞ", "ss"],
  ["ﬀ", "FF"],
  ["İ", "i"],
  ["ı", "I"],
  ["É", "e\u0301"]
] as const;

// Ask the filesystem itself whether writing the first ref or one of its
// directories changes the spelling under which the second can be created.
function physicalAlias(first: string, second: string): boolean {
  const root = mkdtempSync(join(tmpdir(), "pwrgit-ref-alias-"));
  try {
    const firstParts = first.split("/");
    const secondParts = second.split("/");
    for (let i = 0; i < Math.min(firstParts.length, secondParts.length); i++) {
      if (firstParts[i] === secondParts[i]) continue;
      writeFileSync(join(root, firstParts[i]!), "");
      return existsSync(join(root, secondParts[i]!));
    }
    return false;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function verifyPair(first: string, second: string, reverse: boolean, local: boolean, aliases = physicalAlias(first, second)) {
  if (!aliases) return; // This oracle asserts safety for aliases observed on disk.
  const unrelated = "main";
  const names = local ? [second, unrelated] : [first, second, unrelated];
  if (reverse) names.reverse();
  const result = planReviewedRemoteFetch(
    "upstream",
    new Map(names.map((name) => [`refs/heads/${name}`, "a".repeat(40)])),
    local ? [{ name: `refs/remotes/upstream/${first}`, oid: "a".repeat(40), symbolic: false }] : []
  );
  expect(new Set(result.heldBackBranches)).toEqual(new Set(local ? [second] : [first, second]));
  expect([...result.fetchedRefs.keys()]).toEqual(["refs/remotes/upstream/main"]);
}

it("never plans writes through a physical alias, in either advertisement order", () => {
  fc.assert(fc.property(fc.constantFrom(...branchPairs), fc.boolean(), fc.boolean(),
    ([first, second], reverse, local) => verifyPair(first, second, reverse, local)));
});

it("holds back Greek final sigma and a differently cased local spelling", () => {
  verifyPair("Σ", "ς", false, true, true);
});

it("holds back both spellings of a full Unicode case fold", () => {
  verifyPair("Straße", "STRASSE", true, false, true);
});

it("holds back a ligature and its ASCII case expansion", () => {
  verifyPair("ﬀ", "FF", false, false, true);
});

it.each([2_500, 5_000, 10_000])("uses object IDs for %i refs to avoid Git's per-name advertisement scan", (size) => {
  const heads = new Map(Array.from({ length: size }, (_, i) => [
    `refs/heads/topic-${i}`, (i + 1).toString(16).padStart(40, "0")
  ]));
  const plan = planReviewedRemoteFetch("origin", heads, []);
  expect(plan.refspecs).toEqual([...heads].map(([source, oid]) =>
    `+${oid}:refs/remotes/origin/${source.slice("refs/heads/".length)}`));
});
