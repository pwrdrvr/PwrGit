import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { isCliEntrypoint } from "../lib/cli-entrypoint.mjs";
import { desktopManifest, isDesktopVersionOnlyChange } from "../lib/desktop-version-change.mjs";

export const reporterContract = "scripts/ci/ci-reporters.test.mjs";

const renderer = /^apps\/desktop\/src\/renderer\/(?:src\/.*\.(?:tsx?|css)|index\.html)$/;
// Feature views exercised by the Linux renderer suite. Shell and window chrome keep native smoke coverage.
const portableView = /^apps\/desktop\/src\/renderer\/src\/features\/(?:change-request|contributions|diff|file-tree|remote|stacks)\//;
const gitOrForge = /^apps\/desktop\/src\/main\/(?:git|forge)\/.+\.ts$/;
// Only reviewed, browser-only suites can skip Windows. Other renderer tests may invoke Git.
const portableUnit = new Set(["apps/desktop/src/renderer/src/features/diff/ImageDiff.test.tsx"]);
const unit = /^(?:apps\/desktop\/src\/.+\.test\.tsx?|packages\/[^/]+\/src\/.+\.test\.ts|scripts\/.+\.test\.mjs|apps\/desktop\/(?:scripts\/.+\.test\.(?:ts|mjs)|test-support\/.+\.test\.mjs))$/;
const spec = /^apps\/desktop\/e2e\/[\w.-]+\.spec\.ts$/;
const nativeSmoke = ["platform-affordances", "window-chrome", "keyboard-navigation", "auxiliary-chrome"]
  .map((name) => `apps/desktop/e2e/${name}.spec.ts`);
const docs = (path) => path === ".github/dependabot.yml" || path.startsWith(".agents/skills/")
  || path.startsWith("docs/") || path.toLowerCase().endsWith(".md");
const rustInput = /^(?:\.gitattributes$|\.gitmodules$|crates\/|(?:.*\/)?(?:\.cargo\/|Cargo\.(?:toml|lock)$|(?:rust-toolchain|\.?rustfmt|\.?clippy)(?:\.toml)?$)|\.github\/workflows\/(?:ci|mcp-transport)\.yml$|scripts\/ci\/test-plan\.mjs$)/;

export function fullPlan(reason) {
  return { reason, code: true, rust: true, windowsUnit: [1, 2], linuxE2e: [1, 2, 3, 4], nativeE2e: [1, 2, 3, 4],
    unitFiles: [], linuxSpecs: [], nativeSpecs: [] };
}

function noProductPlan(reason) {
  return { ...fullPlan(reason), code: false, rust: false,
    windowsUnit: [], linuxE2e: [], nativeE2e: [] };
}

export function isFullProductPlan(plan) {
  // Native transport has separate exact-SHA evidence on release branches.
  return isDeepStrictEqual(plan, { ...fullPlan(plan.reason), rust: plan.rust });
}

export function unitFilesForPlatform(plan, platform) {
  return platform === "win32" ? plan.windowsUnitFiles ?? plan.unitFiles : plan.unitFiles;
}

function windowsShardsForSuites(files) {
  if (!files.length) return [];
  return files.length > 25 ? [1, 2] : [1];
}

// Git emits both paths of a move as D + A with --no-renames. A removal
// participates in scope but can never be passed to a narrowed test command.
export function planChanges(records) {
  const full = fullPlan("Full product coverage");
  if (!records.length || records.some(({ status, path }) => !["A", "M", "D", "T"].includes(status) || !path)) {
    return fullPlan("Incomplete change records");
  }
  const changes = records.filter(({ path }) => !docs(path));
  if (!changes.length) return noProductPlan("Documentation only");
  const paths = changes.map(({ path }) => path);
  full.rust = paths.some((path) => rustInput.test(path));
  // Bound job outputs, command lines and test filters. Unusual paths,
  // deleted tests and type changes still get normal test discovery.
  if (changes.length > 100 || paths.join("").length > 6000 ||
    changes.some(({ status, path }) => !["A", "M"].includes(status) || !/^[\w./-]+$/.test(path))) return full;
  if (paths.every((path) => unit.test(path))) {
    const windowsUnit = paths.every((path) => portableUnit.has(path)) ? [] : windowsShardsForSuites(paths);
    return { ...full, reason: "Changed unit suites", unitFiles: paths,
      windowsUnit, linuxE2e: [], nativeE2e: [] };
  }
  const specs = paths.filter((path) => spec.test(path));
  if (specs.length > 4) return full;
  if (specs.length === paths.length) {
    return { ...full, reason: "Changed desktop specs", windowsUnit: [], linuxE2e: [1], nativeE2e: [1],
      linuxSpecs: [...new Set([nativeSmoke[0], ...specs])], nativeSpecs: [...new Set([nativeSmoke[0], ...specs])] };
  }
  // A harness can be used by multiple specs, including specs with a different basename.
  const source = paths.filter((path) => !spec.test(path));
  if (source.length > 0 && source.every((path) => renderer.test(path))) {
    const needsNative = specs.length > 0 || source.some((path) => !portableView.test(path));
    const windowsUnitFiles = source.filter((path) => unit.test(path) && !portableUnit.has(path));
    return { ...full, reason: needsNative ? "Renderer with native window and input coverage" : "Portable renderer views",
      windowsUnit: windowsShardsForSuites(windowsUnitFiles),
      windowsUnitFiles, nativeE2e: needsNative ? [1] : [],
      nativeSpecs: needsNative ? [...new Set([...nativeSmoke, ...specs])] : [] };
  }
  if (source.some((path) => gitOrForge.test(path) && !unit.test(path)) &&
      source.every((path) => gitOrForge.test(path) || renderer.test(path))) {
    const names = ["git-runtime", "git-discovery", "destructive-workflows"];
    if (source.some((path) => path.startsWith("apps/desktop/src/main/forge/"))) names.push("forge-settings");
    return { ...full, reason: "Git and forge changes with native integration coverage", nativeE2e: [1],
      nativeSpecs: [...new Set([...nativeSmoke, ...names.map((name) => `apps/desktop/e2e/${name}.spec.ts`), ...specs])] };
  }
  return full;
}

export function checkoutPlan(eventName, event, cwd) {
  if (!["push", "pull_request"].includes(eventName) || event.pull_request?.labels.some(({ name }) => name === "ci:full")) {
    return fullPlan("Full run requested by event or label");
  }
  const git = (...args) => execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: 8 * 1024 * 1024 });
  try {
    if (eventName === "push") {
      // Depth two is sufficient for merges and single-commit pushes. A
      // force push or an unobserved intermediate commit gets full discovery.
      if (event.forced !== false || git("rev-parse", "HEAD^1", "HEAD").trim() !==
        [event.before, event.after].join("\n")) return fullPlan("Unverified push range");
    } else if (git("rev-parse", "HEAD^1", "HEAD^2").trim() !==
      [event.pull_request.base.sha, event.pull_request.head.sha].join("\n")) return fullPlan("Unexpected merge parents");
    const fields = git("diff", "--no-renames", "--name-status", "-z", "HEAD^1", "HEAD", "--").split("\0");
    if (fields.pop() !== "" || fields.length % 2) return fullPlan("Incomplete Git diff");
    const records = [];
    for (let i = 0; i < fields.length; i += 2) records.push({ status: fields[i], path: fields[i + 1] });
    if (eventName === "push" && records.some(({ status, path }) => path === desktopManifest && status === "M") &&
        isDesktopVersionOnlyChange(git("show", `HEAD^1:${desktopManifest}`), git("show", `HEAD:${desktopManifest}`))) {
      const remaining = records.filter(({ path }) => path !== desktopManifest);
      return remaining.length ? planChanges(remaining) : noProductPlan("Desktop version only");
    }
    return planChanges(records);
  } catch {
    return fullPlan("Merge diff unavailable");
  }
}

if (isCliEntrypoint(import.meta.url)) {
  const plan = checkoutPlan(process.env.GITHUB_EVENT_NAME, JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, "utf8")), process.cwd());
  appendFileSync(process.env.GITHUB_OUTPUT, `code_impacting=${plan.code}\nfull_product=${isFullProductPlan(plan)}\nplan=${JSON.stringify(plan)}\n`);
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### ${plan.reason}\n\n\`\`\`json\n${JSON.stringify(plan, null, 2)}\n\`\`\`\n`);
}
