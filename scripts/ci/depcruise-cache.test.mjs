// A restored graph must enforce the same Electron boundaries as a cold cruise.
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";

const root = path.resolve(import.meta.dirname, "../..");
const pkg = path.join(root, "node_modules/dependency-cruiser");
const cli = path.join(pkg, JSON.parse(readFileSync(path.join(pkg, "package.json"), "utf8")).bin.depcruise);
const main = "apps/desktop/src/main";
const renderer = "apps/desktop/src/renderer";
let cwd;

function write(file, content) {
  mkdirSync(path.join(cwd, path.dirname(file)), { recursive: true });
  writeFileSync(path.join(cwd, file), content);
}

beforeEach(() => {
  cwd = mkdtempSync(path.join(tmpdir(), "pwrgit-boundaries-"));
  write("tsconfig.base.json", "{}");
});
afterEach(() => rmSync(cwd, { recursive: true, force: true }));

function cruise(warm) {
  const result = spawnSync(process.execPath, [cli, "--config", path.join(root, ".dependency-cruiser.cjs"),
    "--output-type", "json", "apps/desktop/src/"], {
    cwd, encoding: "utf8", env: { ...process.env, PWRGIT_DEPCRUISE_CACHE: warm ? ".cache" : "" },
  });
  expect(result.status, result.stderr).toBe(0);
  return JSON.parse(result.stdout).summary.violations;
}

function expectColdResult(rule) {
  const cold = cruise(false);
  if (rule) expect(cold.map((violation) => violation.rule.name)).toContain(rule);
  else expect(cold).toEqual([]);
  expect(cruise(true)).toEqual(cold);
}

it("matches a cold cruise after an imported renderer module changes, disappears and returns", () => {
  write(main + "/entry.ts", "export const value = 1;");
  write(renderer + "/view.ts", "export const view = 1;");
  expect(cruise(true)).toEqual([]);
  const cache = JSON.parse(readFileSync(path.join(cwd, ".cache/cache.json"), "utf8"));
  expect(cache.revisionData.resolutionDigest).toEqual(expect.any(String));
  write(main + "/entry.ts", 'import "../renderer/view";');
  expectColdResult("main-does-not-import-renderer");
  unlinkSync(path.join(cwd, renderer, "view.ts"));
  expectColdResult("no-unresolvable");
  write(renderer + "/view.ts", "export const view = 2;");
  expectColdResult("main-does-not-import-renderer");
  write(main + "/entry.ts", "export const value = 2;");
  expectColdResult();
}, 30_000);

it("rechecks non-scannable targets when only the stylesheet disappears or returns", () => {
  write(renderer + "/view.ts", 'import "./view.css";');
  write(renderer + "/view.css", "");
  expect(cruise(true)).toEqual([]);
  unlinkSync(path.join(cwd, renderer, "view.css"));
  expectColdResult("no-unresolvable");
  write(renderer + "/view.css", "");
  expectColdResult();
}, 30_000);

it.each([false, true])("rechecks a retargeted directory link (unrelated source edit %s)", (editSource) => {
  write(main + "/entry.ts", 'import "./linked/view";');
  write(main + "/original/view.ts", "export {};");
  write(renderer + "/view.ts", "export {};");
  write(main + "/other.ts", "export {};");
  const link = path.join(cwd, main, "linked");
  symlinkSync(path.join(cwd, main, "original"), link, "junction");
  expect(cruise(true)).toEqual([]);
  unlinkSync(link);
  symlinkSync(path.join(cwd, renderer), link, "junction");
  if (editSource) write(main + "/other.ts", "export const other = 1;");
  expectColdResult("main-does-not-import-renderer");
}, 30_000);

it("re-resolves a package directory import when a sibling file shadows its entry", () => {
  write(main + "/start.ts", 'import "./lib";');
  write(main + "/lib/package.json", '{"main":"service.ts"}');
  write(main + "/lib/service.ts", "export {};");
  expect(cruise(true)).toEqual([]);
  write(main + "/lib.ts", 'import "./start";');
  expectColdResult("no-circular");
}, 30_000);
