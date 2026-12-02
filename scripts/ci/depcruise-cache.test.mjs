// A restored graph must enforce the same Electron boundaries as a cold cruise.
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";

const root = path.resolve(import.meta.dirname, "../..");
const pkg = path.join(root, "node_modules/dependency-cruiser");
const cli = path.join(pkg, JSON.parse(readFileSync(path.join(pkg, "package.json"), "utf8")).bin.depcruise);

it("matches a cold cruise after an imported renderer module changes, disappears and returns", () => {
  const cwd = mkdtempSync(path.join(tmpdir(), "pwrgit-boundaries-"));
  const main = "apps/desktop/src/main/entry.ts";
  const view = "apps/desktop/src/renderer/view.ts";
  function cruise(warm) {
    const result = spawnSync(process.execPath, [cli, "--config", path.join(root, ".dependency-cruiser.cjs"),
      "--output-type", "json", "apps/desktop/src/"], {
      cwd, encoding: "utf8", env: { ...process.env, PWRGIT_DEPCRUISE_CACHE: warm ? ".cache" : "" },
    });
    expect(result.status, result.stderr).toBe(0);
    return JSON.parse(result.stdout).summary.violations;
  }
  try {
    for (const file of [main, view]) mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
    writeFileSync(path.join(cwd, "tsconfig.base.json"), "{}");
    writeFileSync(path.join(cwd, main), "export const value = 1;");
    writeFileSync(path.join(cwd, view), "export const view = 1;");
    expect(cruise(true)).toEqual([]);
    const cache = JSON.parse(readFileSync(path.join(cwd, ".cache/cache.json"), "utf8"));
    expect(cache.revisionData.resolutionDigest).toEqual(expect.any(String));
    writeFileSync(path.join(cwd, main), 'import "../renderer/view";');
    for (const rule of ["main-does-not-import-renderer", "no-unresolvable", "main-does-not-import-renderer"]) {
      if (rule === "no-unresolvable") rmSync(path.join(cwd, view));
      else writeFileSync(path.join(cwd, view), "export const view = 2;");
      const cold = cruise(false);
      expect(cold.map((violation) => violation.rule.name)).toContain(rule);
      expect(cruise(true)).toEqual(cold);
    }
    writeFileSync(path.join(cwd, main), "export const value = 2;");
    expect(cruise(true)).toEqual([]);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}, 30_000);
