import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fc from "fast-check";
import { expect, it } from "vitest";
import { type DiffLine, parseUnifiedDiff } from "./parse-diff";

function expectReplacement({
  before,
  after,
  suppressBlankEmpty,
  finalNewline,
  contextLines = 3
}: {
  before: string[];
  after: string[];
  suppressBlankEmpty: boolean;
  finalNewline: boolean;
  contextLines?: number;
}): void {
  const dir = mkdtempSync(join(tmpdir(), "pwrgit-parse-diff-"));
  try {
    const oldText = [...before, "old", ...after];
    const newText = [...before, "new", ...after];
    const encode = (lines: string[]) => lines.join("\n") + (finalNewline ? "\n" : "");
    writeFileSync(join(dir, "old.txt"), encode(oldText));
    writeFileSync(join(dir, "new.txt"), encode(newText));
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null"
    };
    // Git gives GIT_DIFF_OPTS precedence over --unified.
    delete env.GIT_DIFF_OPTS;
    // Keep the launcher's native cwd outside the fixture for Windows cleanup.
    const git = spawnSync("git", [
      "-C", dir,
      "-c", `diff.suppressBlankEmpty=${suppressBlankEmpty}`,
      "diff", "--no-index", "--no-color", "--no-ext-diff", `--unified=${contextLines}`, "--",
      "old.txt", "new.txt"
    ], { env, encoding: "utf8" });
    // A successful --no-index diff exits 1 when the files differ.
    expect(git.status, git.error?.message ?? git.stderr).toBe(1);

    // The single replacement and its surrounding rows come from the input files.
    const start = Math.max(0, before.length - contextLines);
    const end = before.length + 1 + contextLines;
    const rows = oldText.slice(start, end).flatMap<DiffLine>((text, offset) => {
      const index = start + offset;
      const line = index + 1;
      return index === before.length
        ? [
            { kind: "del", oldNo: line, text },
            { kind: "add", newNo: line, text: newText[index]! }
          ]
        : [{ kind: "ctx", oldNo: line, newNo: line, text }];
    });
    const parsed = parseUnifiedDiff(git.stdout);
    expect(parsed.files).toHaveLength(1);
    expect(parsed.files[0]?.hunks.map((hunk) => hunk.lines)).toEqual([rows]);
    expect([parsed.additions, parsed.deletions]).toEqual([1, 1]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

it("preserves Git's context and change coordinates with or without blank context prefixes", () => {
  const context = fc.array(fc.constantFrom("", " ", "context", "--- text", "+++ text"), { maxLength: 8 });
  const inputs = fc.record({
    before: context,
    after: context,
    suppressBlankEmpty: fc.boolean(),
    finalNewline: fc.boolean(),
    contextLines: fc.integer({ min: 0, max: 3 })
  });
  fc.assert(fc.property(inputs, (input) => {
    // A final empty line needs its delimiter to exist as a line in the file.
    expectReplacement({ ...input, finalNewline: input.finalNewline || input.after.at(-1) === "" });
  }), { numRuns: 50 });
});

it("keeps an unprefixed blank context row at the end of a hunk", () => {
  expectReplacement({ before: [], after: [""], suppressBlankEmpty: true, finalNewline: true });
});

it("keeps changes after an unprefixed blank context row", () => {
  expectReplacement({ before: [""], after: [], suppressBlankEmpty: true, finalNewline: false });
});
