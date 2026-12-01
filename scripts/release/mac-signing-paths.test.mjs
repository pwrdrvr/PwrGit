import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { expect, test } from "vitest";

const root = new URL("../../", import.meta.url);

// Exercise the actual bsdtar command and inspect its members. The package
// graph contains a cycle, a shared scoped dependency, and an unrelated tool.
test.skipIf(process.platform !== "darwin")("archives the signing dependency closure and the production stage", () => {
  const work = mkdtempSync(join(tmpdir(), "pwrgit-signing-"));
  function file(path, contents = "") {
    mkdirSync(dirname(join(work, path)), { recursive: true });
    writeFileSync(join(work, path), contents);
  }
  function link(path, target) {
    mkdirSync(dirname(join(work, path)), { recursive: true });
    symlinkSync(relative(dirname(path), target), join(work, path));
  }
  try {
    // Supply the actual release code and small manifests needed by both modern
    // and historical dispatches. Only the dependency trees are fixtures.
    for (const path of ["apps/desktop/scripts", "apps/desktop/resources", "apps/desktop/custom-git-runtime.json",
      "apps/desktop/package.json", "apps/desktop/electron-builder.yml", "package.json", "pnpm-lock.yaml",
      "pnpm-workspace.yaml", "CHANGELOG.md", "scripts/check-desktop-release-metadata.mjs",
      "scripts/lib/cli-entrypoint.mjs", "scripts/release/mac-signing-paths.mjs", ".github/actions/select-xcode-for-actool"]) {
      const target = join(work, path);
      mkdirSync(dirname(target), { recursive: true });
      cpSync(new URL(path, root), target, { recursive: true });
    }

    const desktop = "apps/desktop/node_modules";
    const stage = "apps/desktop/release-stage";
    const entry = name => `node_modules/.pnpm/${name.replace("/", "+")}@1/node_modules`;
    const pkg = name => `${entry(name)}/${name}`;
    const required = ["electron-builder", "@electron/asar", "@scope/helper"];
    for (const name of [...required, "vitest"]) file(pkg(name) + "/index.js");
    for (const name of ["electron-builder", "@electron/asar", "vitest"]) link(`${desktop}/${name}`, pkg(name));
    for (const [from, to] of [["electron-builder", "@scope/helper"], ["@electron/asar", "@scope/helper"], ["@scope/helper", "electron-builder"]]) {
      link(`${entry(from)}/${to}`, pkg(to));
    }
    const unused = [pkg("vitest") + "/index.js", `${stage}/src/source.ts`,
      `${stage}/node_modules/.pnpm/dugite@1/node_modules/dugite/git/bin/git`];
    for (const path of unused) file(path);
    const sqlite = `${stage}/node_modules/.pnpm/sqlite@1/node_modules/sqlite/prebuilds/darwin-x64/native.node`;
    file(sqlite);
    link(`${stage}/node_modules/sqlite`, `${stage}/node_modules/.pnpm/sqlite@1/node_modules/sqlite`);
    link(`${stage}/node_modules/dugite`, `${stage}/node_modules/.pnpm/dugite@1/node_modules/dugite`);
    unused.push(`${stage}/node_modules/.pnpm/@/sqlite/1/native.node`);
    file(unused.at(-1));
    const workflow = readFileSync(new URL(".github/workflows/release.yml", root), "utf8");
    const archiveStep = workflow.split("      - name: Archive signing input\n")[1].split("      - name:")[0];
    const command = archiveStep.split("        run: |\n")[1].replace(/^ {10}/gm, "");
    const input = join(work, "desktop-release-signing-input.tgz");
    const archive = () => {
      execFileSync("bash", ["-c", command], { cwd: work, env: { ...process.env, RUNNER_TEMP: work, GITHUB_OUTPUT: join(work, "outputs") } });
      return new Set(execFileSync("tar", ["-tzf", input], { encoding: "utf8" }).trim().split("\n"));
    };
    const members = archive();
    for (const name of required) expect(members.has(pkg(name) + "/index.js")).toBe(true);
    for (const path of unused) expect(members.has(path), path).toBe(false);
    expect(members.has(sqlite)).toBe(true);
    expect(readFileSync(join(work, "outputs"), "utf8")).toContain('architectures=["universal","arm64"]');

    rmSync(join(work, "scripts/release/mac-signing-paths.mjs"));
    const legacy = archive();
    for (const path of unused) expect(legacy.has(path), path).toBe(true);
    expect(readFileSync(join(work, "outputs"), "utf8")).toContain('architectures=["combined"]');
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});
