import * as fs from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";

const desktop = createRequire(new URL("../apps/desktop/package.json", import.meta.url));
const builder = createRequire(desktop.resolve("electron-builder"));
const appBuilder = createRequire(builder.resolve("app-builder-lib"));
const squirrel = createRequire(appBuilder.resolve("electron-builder-squirrel-windows"));
const winstaller = createRequire(squirrel.resolve("electron-winstaller"));
const tempPkg = createRequire(winstaller.resolve("temp"));

const asar3Req = createRequire(appBuilder.resolve("@electron/asar"));
const asar3 = appBuilder("@electron/asar");
const asar4 = desktop("@electron/asar");
const rimraf = tempPkg("rimraf");
const rimrafAsync = promisify(rimraf);
const temp = winstaller("temp");
const { glob } = asar3Req("glob");
const { minimatch } = appBuilder("minimatch");

const directories = [];

async function makeTempDir(prefix) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  directories.push(dir);
  return dir;
}

afterEach(async () => {
  while (directories.length > 0) {
    await rm(directories.pop(), { recursive: true, force: true });
  }
});

describe("glob 14 and minimatch 11 compatibility", () => {
  it("packs identical entries in patched @electron/asar@3 and @electron/asar@4 across generated trees", async () => {
    const dirArb = fc.option(fc.stringMatching(/^dir-[a-z0-9._-]{1,6}$/), { nil: null });
    const fileNameArb = fc.oneof(
      fc.stringMatching(/^file-[a-z0-9._-]{1,6}$/),
      fc.stringMatching(/^\.dot-[a-z0-9._-]{1,6}$/),
    );
    const fileEntryArb = fc.record({
      dir: dirArb,
      name: fileNameArb,
      content: fc.string({ maxLength: 32 }),
    });

    await fc.assert(
      fc.asyncProperty(
        fc.uniqueArray(fileEntryArb, {
          minLength: 1,
          maxLength: 8,
          selector: (entry) => (entry.dir ? `${entry.dir}/${entry.name}` : entry.name),
        }),
        async (entries) => {
          const root = await makeTempDir("pwrgit-asar-oracle-");
          const srcDir = join(root, "src");
          await mkdir(srcDir, { recursive: true });
          for (const entry of entries) {
            const targetDir = entry.dir ? join(srcDir, entry.dir) : srcDir;
            await mkdir(targetDir, { recursive: true });
            await writeFile(join(targetDir, entry.name), entry.content);
          }

          const out3 = join(root, "v3.asar");
          const out4 = join(root, "v4.asar");
          await asar3.createPackageWithOptions(srcDir, out3, {});
          await asar4.createPackageWithOptions(srcDir, out4, {});

          const list3 = asar3.listPackage(out3).sort();
          const list4 = asar4.listPackage(out4).sort();
          expect(list3).toEqual(list4);

          for (const entry of entries) {
            const rel = entry.dir ? `${entry.dir}/${entry.name}` : entry.name;
            expect(asar3.extractFile(out3, rel).toString("utf8")).toBe(entry.content);
          }
        },
      ),
      { numRuns: 10 },
    );
  });

  it("excludes files inside symlinked directories in patched @electron/asar@3", async () => {
    const root = fs.realpathSync(await makeTempDir("pwrgit-asar-symlink-"));
    const srcDir = join(root, "src");
    await mkdir(join(srcDir, "real"), { recursive: true });
    await writeFile(join(srcDir, "real", "inside.txt"), "data");
    if (process.platform === "win32") {
      await symlink(join(srcDir, "real"), join(srcDir, "alias"), "junction");
    } else {
      await symlink("real", join(srcDir, "alias"));
    }

    const out3 = join(root, "v3.asar");
    const out4 = join(root, "v4.asar");
    await asar3.createPackage(srcDir, out3);
    await asar4.createPackage(srcDir, out4);

    const list3 = asar3.listPackage(out3).sort();
    expect(list3).toEqual(asar4.listPackage(out4).sort());
    expect(list3.some((entry) => entry.includes("alias") && entry.includes("inside.txt"))).toBe(false);
  });

  it("removes literal paths and glob patterns with patched rimraf@2 (async and sync)", async () => {
    const root = await makeTempDir("pwrgit-rimraf-");
    const asyncDir = join(root, "async");
    const syncDir = join(root, "sync");
    await mkdir(join(asyncDir, "nested"), { recursive: true });
    await mkdir(join(syncDir, "nested"), { recursive: true });
    await writeFile(join(asyncDir, "drop-1.tmp"), "1");
    await writeFile(join(asyncDir, "drop-2.tmp"), "2");
    await writeFile(join(asyncDir, "brace-a.log"), "a");
    await writeFile(join(asyncDir, "brace-b.log"), "b");
    await writeFile(join(asyncDir, "keep.txt"), "keep");
    await writeFile(join(asyncDir, "nested", "inner.txt"), "inner");
    await writeFile(join(syncDir, "drop-1.tmp"), "1");
    await writeFile(join(syncDir, "brace-a.log"), "a");
    await writeFile(join(syncDir, "brace-b.log"), "b");
    await writeFile(join(syncDir, "keep.txt"), "keep");
    await writeFile(join(syncDir, "nested", "inner.txt"), "inner");

    await rimrafAsync(join(asyncDir, "*.tmp"));
    expect(fs.existsSync(join(asyncDir, "drop-1.tmp"))).toBe(false);
    expect(fs.existsSync(join(asyncDir, "drop-2.tmp"))).toBe(false);
    expect(await readFile(join(asyncDir, "keep.txt"), "utf8")).toBe("keep");

    await rimrafAsync(join(asyncDir, "brace-{a,b}.log"));
    expect(fs.existsSync(join(asyncDir, "brace-a.log"))).toBe(false);
    expect(fs.existsSync(join(asyncDir, "brace-b.log"))).toBe(false);
    expect(await readFile(join(asyncDir, "keep.txt"), "utf8")).toBe("keep");

    await rimrafAsync(join(asyncDir, "nested"));
    expect(fs.existsSync(join(asyncDir, "nested"))).toBe(false);

    rimraf.sync(join(syncDir, "*.tmp"));
    expect(fs.existsSync(join(syncDir, "drop-1.tmp"))).toBe(false);
    expect(await readFile(join(syncDir, "keep.txt"), "utf8")).toBe("keep");

    rimraf.sync(join(syncDir, "brace-{a,b}.log"));
    expect(fs.existsSync(join(syncDir, "brace-a.log"))).toBe(false);
    expect(fs.existsSync(join(syncDir, "brace-b.log"))).toBe(false);
    expect(await readFile(join(syncDir, "keep.txt"), "utf8")).toBe("keep");

    rimraf.sync(join(syncDir, "nested"));
    expect(fs.existsSync(join(syncDir, "nested"))).toBe(false);
  });

  it("cleans tracked temp directories via temp@0.9.4", async () => {
    const root = await makeTempDir("pwrgit-temp-");
    const trackedDir = temp.track().mkdirSync({ dir: root, prefix: "winstaller-" });
    await writeFile(join(trackedDir, "payload.txt"), "payload");
    expect(fs.existsSync(trackedDir)).toBe(true);

    await temp.cleanup();
    expect(fs.existsSync(trackedDir)).toBe(false);
  });

  it("enforces absolute ignore patterns when root/cwd contains braces (GHSA-c6wh-w8c3-cv3g)", async () => {
    const root = await makeTempDir("pwrgit-glob-brace-");
    const braceDir = join(root, "root{7,8}");
    await mkdir(braceDir, { recursive: true });
    await writeFile(join(braceDir, "keep.txt"), "keep");
    await writeFile(join(braceDir, "skip.log"), "skip");

    const matched = await glob("*", {
      cwd: braceDir,
      root: braceDir,
      ignore: ["/skip.log"],
    });
    expect(matched).toEqual(["keep.txt"]);
  });

  it("prevents __proto__ options from poisoning minimatch() shared cache (GHSA-3924-r96c-gp9w)", () => {
    const poisonedOptions = JSON.parse('{"__proto__":{"nocase":true}}');
    expect(minimatch("A", "a", poisonedOptions)).toBe(false);
    expect(minimatch("A", "a")).toBe(false);
    expect(minimatch("__proto__", "__proto__")).toBe(true);
    expect(minimatch("other", "__proto__")).toBe(false);
    expect(["__proto__", "other"].filter(minimatch.filter("__proto__"))).toEqual(["__proto__"]);
  });
});
