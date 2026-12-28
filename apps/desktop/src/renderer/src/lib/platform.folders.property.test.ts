import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { countInFolders, isInFolder } from "./platform";

const name = fc.constantFrom("code", "code2", "oss", "Client", "a.b", "código");
const segments = fc.array(name, { minLength: 1, maxLength: 4 });
const spell = fc.constantFrom<(s: string[]) => string>(
  (s) => `/${s.join("/")}`,
  (s) => `C:\\${s.join("\\")}`,
  // Git on Windows answers with forward slashes; a picked root may end in one.
  (s) => `C:/${s.join("/")}/`
);
const drive = (path: string) => /^C:/.test(path);

describe("folders and what is in them", () => {
  it("goes by whole names, in either spelling of a path", () => {
    fc.assert(
      fc.property(segments, spell, segments, spell, (folder, a, path, b) => {
        const inside = path.length >= folder.length && folder.every((s, i) => s === path[i]);
        expect(isInFolder(b(path), a(folder))).toBe(inside && drive(a(folder)) === drive(b(path)));
      }),
      { numRuns: 300 }
    );
  });

  it("does not put ~/code2 in ~/code", () => {
    expect(isInFolder("/Users/rowan/code2/acme", "/Users/rowan/code")).toBe(false);
    expect(countInFolders(["/Users/rowan/code2/acme"], ["/Users/rowan/code"]).get("/Users/rowan/code")).toBe(0);
  });

  it("counts what each folder holds, folders inside folders included", () => {
    fc.assert(
      fc.property(fc.array(segments, { maxLength: 12 }), fc.array(segments, { maxLength: 5 }), spell, (paths, roots, write) => {
        const [all, folders] = [paths.map(write), roots.map(write)];
        const counts = countInFolders(all, folders);
        for (const folder of folders)
          expect(counts.get(folder)).toBe(all.filter((path) => isInFolder(path, folder)).length);
      }),
      { numRuns: 200 }
    );
  });

  it.each([1, 20, 400])("reads each path once for %i folders", (folders) => {
    let reads = 0;
    const paths = new Proxy(
      Array.from({ length: 100 }, (_, i) => `/work/${i}/repo`),
      {
        get(target, key, receiver) {
          if (typeof key === "string" && /^\d+$/.test(key)) reads += 1;
          return Reflect.get(target, key, receiver) as unknown;
        }
      }
    );
    countInFolders(paths, Array.from({ length: folders }, (_, i) => `/work/${i}`));
    expect(reads).toBe(100);
  });
});
