import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { isCliEntrypoint } from "../lib/cli-entrypoint.mjs";

export const reporterContract = "scripts/ci/ci-reporters.test.mjs";

const portableRenderer = /^apps\/desktop\/src\/renderer\/(?:src\/.*\.(?:tsx?|css)|index\.html)$/;
const unit = /^(?:apps\/desktop\/src\/.+\.test\.tsx?|packages\/[^/]+\/src\/.+\.test\.ts|scripts\/.+\.test\.mjs|apps\/desktop\/(?:scripts\/.+\.test\.(?:ts|mjs)|test-support\/.+\.test\.mjs))$/;
const spec = /^apps\/desktop\/e2e\/[\w.-]+\.spec\.ts$/;
const nativeSmoke = ["platform-affordances", "window-chrome", "keyboard-navigation", "auxiliary-chrome"]
  .map((name) => `apps/desktop/e2e/${name}.spec.ts`);
const docs = (path) => path === ".github/dependabot.yml" || path.startsWith(".agents/skills/")
  || path.startsWith("docs/") || path.toLowerCase().endsWith(".md");
const rustInput = /^(?:\.gitattributes$|\.gitmodules$|crates\/|(?:.*\/)?(?:\.cargo\/|Cargo\.(?:toml|lock)$|(?:rust-toolchain|\.?rustfmt|\.?clippy)(?:\.toml)?$)|\.github\/workflows\/(?:ci|mcp-transport)\.yml$|scripts\/ci\/test-plan\.mjs$)/;

export function fullPlan(reason) {
  return { reason, code: true, rust: true, windowsUnit: [1, 2], linuxE2e: [1, 2], nativeE2e: [1, 2, 3, 4],
    unitFiles: [], linuxSpecs: [], nativeSpecs: [] };
}

// Git emits both paths of a move as D + A with --no-renames. A removal
// participates in scope but can never be passed to a narrowed test command.
export function planChanges(records) {
  const full = fullPlan("Full product coverage");
  if (!records.length || records.some(({ status, path }) => !["A", "M", "D", "T"].includes(status) || !path)) {
    return fullPlan("Incomplete change records");
  }
  const changes = records.filter(({ path }) => !docs(path));
  if (!changes.length) return { ...full, reason: "Documentation only", code: false, rust: false,
    windowsUnit: [], linuxE2e: [], nativeE2e: [] };
  const paths = changes.map(({ path }) => path);
  full.rust = paths.some((path) => rustInput.test(path));
  // Bound job outputs, command lines and test filters. Unusual paths,
  // deleted tests and type changes still get normal test discovery.
  if (changes.length > 100 || paths.join("").length > 6000 ||
    changes.some(({ status, path }) => !["A", "M"].includes(status) || !/^[\w./-]+$/.test(path))) return full;
  if (paths.every((path) => unit.test(path))) {
    return { ...full, reason: "Changed unit suites", unitFiles: paths,
      windowsUnit: paths.length > 25 ? [1, 2] : [1], linuxE2e: [], nativeE2e: [] };
  }
  const specs = paths.filter((path) => spec.test(path));
  if (specs.length > 4) return full;
  if (specs.length === paths.length) {
    return { ...full, reason: "Changed desktop specs", windowsUnit: [], linuxE2e: [1], nativeE2e: [1],
      linuxSpecs: [...new Set([nativeSmoke[0], ...specs])], nativeSpecs: [...new Set([nativeSmoke[0], ...specs])] };
  }
  if (paths.every((path) => (portableRenderer.test(path) && !unit.test(path)) || spec.test(path))) {
    return { ...full, reason: "Renderer change with native window and input coverage", windowsUnit: [],
      nativeE2e: [1], nativeSpecs: [...new Set([...nativeSmoke, ...specs])] };
  }
  return full;
}

export function checkoutPlan(eventName, event, cwd) {
  if (eventName !== "pull_request" || event.pull_request.labels.some(({ name }) => name === "ci:full")) {
    return fullPlan("Full run requested by event or label");
  }
  const git = (...args) => execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: 8 * 1024 * 1024 });
  try {
    if (git("rev-parse", "HEAD^1", "HEAD^2").trim() !==
      [event.pull_request.base.sha, event.pull_request.head.sha].join("\n")) return fullPlan("Unexpected merge parents");
    const fields = git("diff", "--no-renames", "--name-status", "-z", "HEAD^1", "HEAD", "--").split("\0");
    if (fields.pop() !== "" || fields.length % 2) return fullPlan("Incomplete Git diff");
    const records = [];
    for (let i = 0; i < fields.length; i += 2) records.push({ status: fields[i], path: fields[i + 1] });
    return planChanges(records);
  } catch {
    return fullPlan("Merge diff unavailable");
  }
}

if (isCliEntrypoint(import.meta.url)) {
  const plan = checkoutPlan(process.env.GITHUB_EVENT_NAME, JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, "utf8")), process.cwd());
  appendFileSync(process.env.GITHUB_OUTPUT, `code_impacting=${plan.code}\nplan=${JSON.stringify(plan)}\n`);
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### ${plan.reason}\n\n\`\`\`json\n${JSON.stringify(plan, null, 2)}\n\`\`\`\n`);
}
