import { globSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const SRC = join(__dirname, "..");
const files = globSync("**/*.tsx", { cwd: SRC }).filter((file) => !file.includes(".test."));
const count = (source: string, pattern: RegExp): number => source.match(pattern)?.length ?? 0;

/**
 * A modal the registry has not heard of is one ⌘K opens the palette under, and
 * one the next dialog can be drawn behind. The branch switcher was: a scrim over
 * the whole window that said nothing about being modal.
 */
describe("every modal surface is registered", () => {
  it("draws a scrim or claims aria-modal only where the file registers one", () => {
    const unregistered = files.filter((file) => {
      const source = readFileSync(join(SRC, file), "utf8");
      const surfaces =
        count(source, /aria-modal="true"/g) + count(source, /className="overlay-backdrop/g);
      return surfaces > 0 && count(source, /\buse(Modal|ModalLayer)(<\w+>)?\(/g) === 0;
    });
    expect(unregistered).toEqual([]);
  });

  it("gives every scrim a dialog that says it is modal", () => {
    const silent = files.filter((file) => {
      const source = readFileSync(join(SRC, file), "utf8");
      return (
        count(source, /className="overlay-backdrop/g) > count(source, /aria-modal="true"/g)
      );
    });
    expect(silent).toEqual([]);
  });
});
