import { readFileSync } from "node:fs";
import fc from "fast-check";
import { expect, it } from "vitest";

const read = (name) => readFileSync(new URL(`../${name}`, import.meta.url), "utf8");
const packages = {
  root: JSON.parse(read("package.json")).scripts,
  desktop: JSON.parse(read("apps/desktop/package.json")).scripts,
  server: JSON.parse(read("packages/mcp-server/package.json")).scripts
};

// Model pnpm's pre/post lifecycle and explicit workspace-script calls. The
// oracle is the user's boundary: ordinary commands must never reach Rust.
function reachable(scope, name, seen = new Set(), installationHook = false) {
  if (scope === "root" && name === "install" && !installationHook) {
    if (seen.has("install-lifecycle")) return [];
    seen.add("install-lifecycle");
    return Object.entries(packages).flatMap(([workspace, scripts]) =>
      ["preinstall", "install", "postinstall", "prepare"].filter((hook) => scripts[hook]).flatMap((hook) => reachable(workspace, hook, seen, true)));
  }
  const key = `${scope}:${name}`;
  if (seen.has(key)) return [];
  seen.add(key);
  const script = packages[scope][name];
  if (!script) return [];
  const commands = [script];
  for (const hook of [`pre${name}`, `post${name}`]) commands.push(...reachable(scope, hook, seen));
  for (const call of script.matchAll(/\bpnpm\s+(?:--filter\s+(@pwrgit\/(?:desktop|mcp-server))\s+)?(?:run\s+)?([\w:-]+)/g)) {
    const target = call[1] === "@pwrgit/desktop" ? "desktop" : call[1] === "@pwrgit/mcp-server" ? "server" : scope;
    commands.push(...reachable(target, call[2], seen));
  }
  return commands;
}

it("ordinary install, Dev, JS build and tests never invoke Rust implicitly", () => {
  const ordinary = fc.constantFrom(["root", "install"], ["root", "dev"], ["root", "build"], ["root", "test"], ["root", "test:e2e"], ["desktop", "build"], ["desktop", "test:e2e"]);
  fc.assert(fc.property(fc.array(ordinary, { minLength: 1, maxLength: 20 }), (commands) => {
    for (const [scope, name] of commands) {
      for (const command of reachable(scope, name)) expect(command, `${scope}:${name}`).not.toMatch(/\bcargo\b|\brustup\b|build-mcp\.mjs|\bbuild:(?:mcp|native)\b/);
    }
  }));
});

it("explicit native build reaches the host builder and packaging requests universal explicitly", () => {
  expect(reachable("root", "build:native").join("\n")).toMatch(/build-mcp\.mjs/);
  expect(read("apps/desktop/scripts/release.mjs")).toContain('"build:native", "--universal"');
});

it("CI compiles the helper explicitly before suites that use it", () => {
  const ci = read(".github/workflows/ci.yml");
  const job = (name) => ci.split(`\n  ${name}:\n`)[1]?.split(/\n  [\w-]+:\n/)[0];
  const stage = read(".github/actions/stage-ci-build/action.yml");
  const restore = read(".github/actions/restore-ci-build/action.yml");
  expect(stage).toContain("run: pnpm build:native");
  expect(stage).toContain("apps/desktop/build/mcp");
  for (const action of [stage, restore]) expect(action).toContain("name: ci-build-${{ runner.os }}-${{ runner.arch }}");
  for (const [producer, consumers] of [
    ["install-deps", ["linux-test", "desktop-e2e"]],
    ["windows-install-deps", ["windows-test", "windows-unit-replay", "windows-e2e"]],
    ["macos-install-deps", ["macos-e2e"]],
  ]) {
    expect(job(producer)).toContain("uses: ./.github/actions/stage-ci-build");
    for (const consumer of consumers) {
      const body = job(consumer);
      expect(body).toContain(`needs: [changes, ${producer}${consumer === "windows-unit-replay" ? ", windows-unit-results" : ""}]`);
      const restored = body.indexOf("uses: ./.github/actions/restore-ci-build");
      expect(restored).toBeGreaterThan(-1);
      expect(restored).toBeLessThan(body.indexOf("id: " + (consumer === "windows-unit-replay" ? "unit-replay" : consumer.endsWith("test") ? "unit-tests" : "e2e-tests")));
    }
  }
  expect(read(".github/workflows/docs-screenshots.yml")).toContain("pnpm build:native");
  const release = read(".github/workflows/release.yml");
  const prepare = release.split("\n  prepare:\n")[1].split(/\n  [\w-]+:\n/)[0];
  const tests = release.split("\n  macos-test:\n")[1].split(/\n  [\w-]+:\n/)[0];
  const replay = release.split("\n  macos-unit-replay:\n")[1].split(/\n  [\w-]+:\n/)[0];
  expect(prepare).toContain("if: hashFiles('scripts/release/mac-signing-paths.mjs') == ''");
  expect(prepare).toContain("release.mjs --prepare-only");
  expect(prepare.indexOf("--prepare-only")).toBeLessThan(prepare.indexOf("tar -cf"));
  expect(prepare).toContain('tar -cf "$RUNNER_TEMP/mac-test-helper.tar" apps/desktop/build/mcp/pwrgit-mcp');
  expect(tests).toContain("needs: prepare");
  expect(tests).toContain("name: mac-test-helper");
  expect(tests).toContain('tar -xf "$RUNNER_TEMP/mac-test-helper.tar"');
  expect(tests).toContain("pnpm test --shard=${{ matrix.shard }}/${{ strategy.job-total }}");
  expect(tests).not.toContain("pnpm build:native");
  expect(replay).toContain("needs: [prepare, macos-unit-results]");
  expect(replay).toContain("name: mac-test-helper");
  expect(replay).toContain('tar -xf "$RUNNER_TEMP/mac-test-helper.tar"');
  expect(replay.indexOf('tar -xf "$RUNNER_TEMP/mac-test-helper.tar"')).toBeLessThan(replay.indexOf("id: unit-replay"));
  expect(replay).not.toContain("pnpm build:native");
});

it("every pnpm staging command consumes the prepared tree without an implicit install", () => {
  const steps = read(".github/actions/stage-ci-build/action.yml").split(/^    - /m)
    .filter((step) => step.includes("run: pnpm"));
  expect(steps.length).toBeGreaterThan(0);
  for (const step of steps) expect(step).toContain('PNPM_CONFIG_VERIFY_DEPS_BEFORE_RUN: "false"');
});

it("retains the shared platform build through the 30-day failed-job rerun window", () => {
  const upload = read(".github/actions/stage-ci-build/action.yml").split("uses: actions/upload-artifact@")[1];
  expect(Number(upload.match(/retention-days: (\d+)/)?.[1])).toBeGreaterThanOrEqual(30);
});
