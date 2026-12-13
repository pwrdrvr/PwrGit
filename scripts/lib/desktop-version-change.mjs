import { isDeepStrictEqual } from "node:util";

export const desktopManifest = "apps/desktop/package.json";

export function isDesktopVersionOnlyChange(beforeText, afterText) {
  const before = JSON.parse(beforeText);
  const after = JSON.parse(afterText);
  return typeof before?.version === "string" &&
    typeof after?.version === "string" &&
    before.version !== after.version &&
    isDeepStrictEqual({ ...before, version: after.version }, after);
}
