import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { checkoutPlan, fullPlan, planChanges } from "./test-plan.mjs";
import { laneCommand } from "./run-test-lane.mjs";

const unit = "apps/desktop/src/main/git/submodule-handlers.property.test.ts";
const renderer = "apps/desktop/src/renderer/src/App.tsx";
const spec = "apps/desktop/e2e/boot.spec.ts";
const main = "apps/desktop/src/main/index.ts";
const full = fullPlan("fixture");
const plan = (...paths) => planChanges(paths.map((path) => ({ path, status: "M" })));

it("test-only changes schedule the edited suite once per unit platform and no desktop shards", () => {
  expect(plan(unit)).toMatchObject({ unitFiles: [unit], windowsUnit: [1], linuxE2e: [], nativeE2e: [] });
});

it("matches the lane inventory for every mixed pair, independent of order", () => {
  const cases = [
    ["docs/operator.json", "docs"], ["README.MD", "docs"], [".agents/skills/example/tool.py", "docs"],
    [".github/dependabot.yml", "docs"], [unit, "unit"], [spec, "spec"], [renderer, "renderer"],
    ["apps/desktop/src/renderer/src/lib/platform.test.ts", "unit"],
    ["apps/desktop/src/renderer/src/App.test.tsx", "unit"],
    [main, "full"], [".github/workflows/ci.yml", "full"], [".agents/skills-other/tool.py", "full"],
    ["package.json", "full"], ["apps/desktop/e2e/harness/build.ts", "full"],
  ];
  for (const [a, x] of cases) for (const [b, y] of cases) {
    const kinds = new Set([x, y]);
    kinds.delete("docs");
    const result = plan(a, b);
    const counts = !kinds.size ? [0, 0, 0]
      : kinds.size === 1 && kinds.has("unit") ? [1, 0, 0]
      : kinds.size === 1 && kinds.has("spec") ? [0, 1, 1]
      : kinds.has("renderer") && !kinds.has("full") && !kinds.has("unit") ? [0, 2, 1]
      : [2, 2, 4];
    expect([result.windowsUnit.length, result.linuxE2e.length, result.nativeE2e.length], [a, b].join(" + ")).toEqual(counts);
    expect(result.code).toBe(kinds.size > 0);
  }
});

it("retains full discovery for deletions, unsafe filters, unknown records, and oversized plans", () => {
  for (const result of [planChanges([]), planChanges([{ status: "R", path: "docs/old" }]),
    planChanges([{ status: "D", path: unit }, { status: "A", path: "docs/new.md" }]),
    plan("scripts/odd\nname.test.mjs"), plan(...Array(101).fill(unit))]) {
    expect(result).toMatchObject({ code: true, linuxE2e: full.linuxE2e, nativeE2e: full.nativeE2e, unitFiles: [] });
  }
});

it("requires transport on native sources, Cargo configuration, selection wiring, and every push", () => {
  for (const path of ["crates/pwrgit-mcp/src/windows.rs", ".cargo/config.toml", "rust-toolchain.toml",
    ".github/workflows/mcp-transport.yml", ".github/workflows/ci.yml", "scripts/ci/test-plan.mjs"]) {
    expect(plan(path).rust, path).toBe(true);
  }
  expect(plan(renderer).rust).toBe(false);
  for (const event of ["push", "workflow_dispatch"]) expect(checkoutPlan(event, {})).toMatchObject({ rust: true, nativeE2e: full.nativeE2e });
  expect(checkoutPlan("pull_request", { pull_request: { labels: [{ name: "ci:full" }] } })).toMatchObject({ rust: true, nativeE2e: full.nativeE2e });
});

it("uses the actual merge parents, with a move out of product code still scheduling product checks", () => {
  const cwd = mkdtempSync(join(tmpdir(), "pwrgit-ci-plan-"));
  const git = (...args) => execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.com",
    "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  try {
    git("init", "-q", "-b", "base");
    writeFileSync(join(cwd, "input.ts"), "content");
    git("add", ".");
    git("commit", "-qm", "base");
    const base = git("rev-parse", "HEAD");
    git("switch", "-qc", "pr");
    git("mv", "input.ts", "README.md");
    git("commit", "-qm", "move");
    const head = git("rev-parse", "HEAD");
    git("switch", "-q", "base");
    git("merge", "--no-ff", "-qm", "merge", head);
    const event = { pull_request: { labels: [], head: { sha: head }, base: { sha: base } } };
    expect(checkoutPlan("pull_request", event, cwd)).toMatchObject({ reason: "Full product coverage", code: true, rust: false });
    event.pull_request.head.sha = base;
    expect(checkoutPlan("pull_request", event, cwd)).toMatchObject({ rust: true, nativeE2e: full.nativeE2e });
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

it("partitions each scheduled selection and passes exact Playwright filename filters on both path conventions", () => {
  const many = plan(...Array.from({ length: 26 }, (_, i) => `scripts/test-${i}.test.mjs`));
  for (const result of [full, many, plan(unit), plan(spec), plan(renderer)]) {
    for (const [kind, os, shards] of [["unit", "linux", [1]], ["unit", "win32", result.windowsUnit],
      ["e2e", "linux", result.linuxE2e], ["e2e", "darwin", result.nativeE2e], ["e2e", "win32", result.nativeE2e]]) {
      for (const lane of shards) {
        const command = laneCommand(kind, result, os, lane);
        expect(command).toContain(`--shard=${lane}/${shards.length}`);
        if (kind === "unit") expect(command).toEqual(expect.arrayContaining(result.unitFiles));
      }
      expect(() => laneCommand(kind, result, os, shards.length + 1)).toThrow(/Unscheduled/);
    }
  }
  const filters = laneCommand("e2e", plan(spec), "win32", 1).filter((arg) => arg.endsWith("$")).map((arg) => new RegExp(arg));
  for (const path of ["/repo/e2e/boot.spec.ts", "D:\\repo\\e2e\\boot.spec.ts"]) expect(filters.some((re) => re.test(path))).toBe(true);
  expect(filters.some((re) => re.test("/repo/e2e/reboot.spec.ts"))).toBe(false);
});
