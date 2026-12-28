import { describe, expect, it } from "vitest";
import { findings, MAX_LENGTH } from "./lint-ui-copy.mjs";

const rules = (source) => findings(source).map((found) => found.rule);

describe("UI copy lint", () => {
  it.each([
    ["<p>Click to copy</p>", "input-tutorial"],
    ['const t = "Drag to reorder";', "input-tutorial"],
    ["const t = `Pinned branch. Enter opens a worktree for ${x}`;", "input-tutorial"],
    ['<i aria-label="Move it. Use the up and down arrow keys." />', "input-tutorial"],
    ["<span>↑↓ navigate</span>", "input-tutorial"],
    ["<span>esc</span>", "key-as-label"],
    ["<p>One commit — nothing else</p>", "em-dash"],
    ["<p>Restore it at any time.</p>", "filler"],
    [`<p>${"word ".repeat(MAX_LENGTH / 4)}</p>`, "too-long"]
  ])("rejects %s", (source, rule) => {
    expect(rules(source)).toContain(rule);
  });

  it.each([
    ["<p>Click-through rate</p>"],
    ['const t = "Close (Esc)";'],
    ['<b className="click to nothing" />'],
    ['import x from "a — b";'],
    ["// Click to copy\nconst x = 1;"],
    ['console.warn("lost — retrying");'],
    ["<p>Enter a commit, branch or tag.</p>"],
    ["<p>Right-click menu</p>"],
    ['// ui-copy-ok: a title separator\nconst t = a ? "x — y" : z;']
  ])("allows %s", (source) => {
    expect(rules(source)).toEqual([]);
  });

  it("reports the line", () => {
    expect(findings("<div>\n  <p>\n    Click to copy\n  </p>\n</div>")[0].line).toBeGreaterThan(1);
  });
});
