import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, it } from "vitest";
import { checkoutPlan, fullPlan, isFullProductPlan, planChanges } from "./test-plan.mjs";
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
    [".github/dependabot.yml", "docs"], [unit, "gitUnit"], [spec, "spec"], [renderer, "renderer"],
    ["apps/desktop/src/renderer/src/lib/platform.test.ts", "rendererUnit"],
    ["apps/desktop/src/renderer/src/App.test.tsx", "rendererUnit"],
    [main, "full"], [".github/workflows/ci.yml", "full"], [".agents/skills-other/tool.py", "full"],
    ["package.json", "full"], ["apps/desktop/e2e/harness/build.ts", "full"],
  ];
  for (const [a, x] of cases) for (const [b, y] of cases) {
    const kinds = new Set([x, y]);
    kinds.delete("docs");
    const result = plan(a, b);
    const counts = !kinds.size ? [0, 0, 0]
      : [...kinds].every((kind) => ["gitUnit", "rendererUnit"].includes(kind)) ? [1, 0, 0]
      : kinds.size === 1 && kinds.has("spec") ? [0, 1, 1]
      : [...kinds].every((kind) => ["rendererUnit", "renderer", "spec"].includes(kind)) ? [kinds.has("rendererUnit") ? 1 : 0, 4, 1]
      : [2, 4, 4];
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

it("requires transport on native sources, Cargo configuration, selection wiring, and unverified events", () => {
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
    const merge = git("rev-parse", "HEAD");
    expect(checkoutPlan("push", { before: base, after: merge, forced: false }, cwd)).toEqual(checkoutPlan("pull_request", event, cwd));
    writeFileSync(join(cwd, "README.md"), "edited");
    git("commit", "-qam", "docs");
    const after = git("rev-parse", "HEAD");
    const push = { before: merge, after, forced: false };
    expect(checkoutPlan("push", push, cwd).code).toBe(false);
    for (const mismatch of [{ forced: true }, { before: base }, { after: merge }]) {
      expect(checkoutPlan("push", { ...push, ...mismatch }, cwd)).toEqual(fullPlan("Unverified push range"));
    }
    writeFileSync(join(cwd, "CHANGELOG.md"), "release");
    git("add", "CHANGELOG.md");
    git("commit", "-qm", "release checkpoint");
    expect(checkoutPlan("push", { before: after, after: git("rev-parse", "HEAD"), forced: false }, cwd))
      .toMatchObject({ code: false, windowsUnit: [], linuxE2e: [], nativeE2e: [] });
    git("checkout", "-q", merge);
    event.pull_request.head.sha = base;
    expect(checkoutPlan("pull_request", event, cwd)).toMatchObject({ rust: true, nativeE2e: full.nativeE2e });
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

it("ignores only the desktop version change when classifying a main push", () => {
  const cwd = mkdtempSync(join(tmpdir(), "pwrgit-ci-version-"));
  const git = (...args) => execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.com",
    "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const manifest = "apps/desktop/package.json";
  try {
    git("init", "-q", "-b", "main");
    mkdirSync(join(cwd, "apps/desktop"), { recursive: true });
    writeFileSync(join(cwd, manifest), '{"version":"1.0.0","scripts":{"build":"old"}}');
    git("add", ".");
    git("commit", "-qm", "base");
    const classify = (files) => {
      const before = git("rev-parse", "HEAD");
      for (const [path, content] of Object.entries(files)) {
        mkdirSync(dirname(join(cwd, path)), { recursive: true });
        writeFileSync(join(cwd, path), content);
      }
      git("add", ".");
      git("commit", "-qm", "change");
      return checkoutPlan("push", { before, after: git("rev-parse", "HEAD"), forced: false }, cwd);
    };
    expect(classify({ [manifest]: '{"version":"1.0.1","scripts":{"build":"old"}}' }).code).toBe(false);
    expect(classify({ [manifest]: '{"version":"1.0.2","scripts":{"build":"old"}}', "CHANGELOG.md": "notes" }).code).toBe(false);
    expect(classify({ [manifest]: '{"version":"1.0.3","scripts":{"build":"old"}}', [renderer]: "renderer" })).toEqual(plan(renderer));
    expect(isFullProductPlan(classify({ [manifest]: '{"version":"1.0.4","scripts":{"build":"new"}}' }))).toBe(true);
    expect(isFullProductPlan(classify({ [manifest]: "invalid JSON" }))).toBe(true);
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

it("adding a renderer suite preserves desktop coverage and exercises the edited suite on Windows", () => {
  for (const area of ["diff", "file-tree", "stacks", "chrome"]) {
    const prefix = `apps/desktop/src/renderer/src/features/${area}/View`;
    const product = prefix + ".tsx";
    const tests = prefix + ".test.tsx";
    for (const paths of [[product, tests], [tests, product]]) {
      const result = plan(...paths);
      expect(result).toEqual({ ...plan(product), windowsUnit: [1], windowsUnitFiles: [tests] });
      expect(laneCommand("unit", result, "win32", 1)).toContain(tests);
      expect(laneCommand("unit", result, "linux", 1)).not.toContain(tests);
    }
  }
});

it("portable view edits spend their unit and desktop lanes on Linux", () => {
  const test = "apps/desktop/src/renderer/src/features/diff/ImageDiff.test.tsx";
  expect(plan(test)).toMatchObject({ unitFiles: [test], windowsUnit: [], linuxE2e: [], nativeE2e: [] });
  expect(plan(test, unit)).toMatchObject({ unitFiles: [test, unit], windowsUnit: [1] });
  const result = plan("apps/desktop/src/renderer/src/features/diff/Hunk.tsx");
  expect(result).toMatchObject({ windowsUnit: [], nativeE2e: [], linuxE2e: [1, 2, 3, 4], unitFiles: [] });
});

it("validates Git operations on Windows and includes edited specs in the native smoke lane", () => {
  const inputs = ["apps/desktop/src/main/git/bulk-sync.ts", unit, spec];
  const result = plan(...inputs);
  for (const unknown of ["apps/desktop/e2e/harness/boot/main.tsx", "packages/shared/src/types.ts",
    "apps/desktop/src/main/persistence/store.ts", "apps/desktop/e2e/harness/other/main.tsx", "apps/desktop/e2e/fixtures/steps.ts",
    "apps/desktop/src/preload/index.ts", "pnpm-lock.yaml"]) {
    expect(plan(...inputs, unknown).nativeE2e).toEqual(full.nativeE2e);
  }
  expect(result).toMatchObject({ windowsUnit: [1, 2], nativeE2e: [1], linuxE2e: [1, 2, 3, 4] });
  expect(result.nativeSpecs).toEqual(expect.arrayContaining([spec, "apps/desktop/e2e/git-runtime.spec.ts"]));
});

it("keeps all native consumers of a changed harness, even when a spec has its basename", () => {
  const harness = "apps/desktop/e2e/harness/pinned-repos/main.tsx";
  const specs = ["pinned-repos", "repo-index-menu"].map((name) => `apps/desktop/e2e/${name}.spec.ts`);
  for (const product of [renderer, "apps/desktop/src/main/git/bulk-sync.ts"]) {
    for (const paths of [[product, specs[0], harness], [harness, specs[0], product]]) {
      const result = plan(...paths);
      expect(result.nativeE2e.length).toBeGreaterThan(0);
      if (result.nativeSpecs.length) expect(result.nativeSpecs).toEqual(expect.arrayContaining(specs));
    }
  }
});

it.each(["documents/AppDocumentWindow.tsx", "logs/LogsWindow.tsx"])("exercises native auxiliary chrome for %s", (file) => {
  const result = plan("apps/desktop/src/renderer/src/features/" + file);
  expect(result.nativeE2e.length).toBeGreaterThan(0);
  if (result.nativeSpecs.length) expect(result.nativeSpecs).toContain("apps/desktop/e2e/auxiliary-chrome.spec.ts");
});

it("runs renderer suites that exercise real Git on Windows alone and alongside renderer edits", () => {
  const suite = "apps/desktop/src/renderer/src/features/diff/parse-diff.property.test.ts";
  for (const paths of [[suite], [renderer, suite], [suite, renderer]]) {
    const result = plan(...paths);
    expect(result.windowsUnit.length).toBeGreaterThan(0);
    expect(laneCommand("unit", result, "win32", 1)).toContain(suite);
  }
});

it("retains native consumers of shared runtime modules when a Git source is also edited", () => {
  const git = "apps/desktop/src/main/git/bulk-sync.ts";
  const shared = "packages/shared/src/forge-product.ts";
  for (const paths of [[shared], [shared, git], [git, shared]]) {
    const result = plan(...paths);
    expect(result.nativeE2e.length).toBeGreaterThan(0);
    if (result.nativeSpecs.length) expect(result.nativeSpecs).toContain("apps/desktop/e2e/forge-settings.spec.ts");
  }
});

it("marks only unrestricted product matrices as full release evidence", () => {
  expect(isFullProductPlan(full)).toBe(true);
  expect(isFullProductPlan(plan(main))).toBe(true);
  for (const field of ["windowsUnit", "linuxE2e", "nativeE2e"]) {
    expect(isFullProductPlan({ ...full, [field]: full[field].slice(1) })).toBe(false);
  }
  for (const field of ["unitFiles", "windowsUnitFiles", "linuxSpecs", "nativeSpecs"]) {
    expect(isFullProductPlan({ ...full, [field]: ["restricted"] })).toBe(false);
  }
  for (const scoped of [plan("README.md"), plan(unit), plan(spec), plan(renderer)]) {
    expect(isFullProductPlan(scoped)).toBe(false);
  }
});
