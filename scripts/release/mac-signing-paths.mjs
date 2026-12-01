import { existsSync, realpathSync, readdirSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { isCliEntrypoint } from "../lib/cli-entrypoint.mjs";

// pnpm's versioned store directories contain a node_modules with the package
// and its dependency links. Scoped packages sit one level below their scope.
function installedPackages(root, modules) {
  return readdirSync(join(root, modules)).filter(name => !name.startsWith(".")).flatMap(name => {
    const entry = join(modules, name);
    return name.startsWith("@")
      ? readdirSync(join(root, entry)).map(scoped => join(entry, scoped))
      : [entry];
  });
}

// Select by link reachability so tar preserves pnpm's layout and hardlinks.
// This omits unrelated workspace tools and unreferenced deploy-store copies.
function storeEntries(root, store, packages) {
  const storeRoot = realpathSync(join(root, store));
  const entries = new Set();
  function visit(link) {
    const path = relative(storeRoot, realpathSync(join(root, link)));
    if (!path || path.startsWith(".." + sep) || path === ".." || isAbsolute(path)) {
      throw new Error(`Signing dependency outside the pnpm store: ${link}`);
    }
    const entry = join(store, path.split(sep)[0]);
    if (entries.has(entry)) return;
    entries.add(entry);
    installedPackages(root, join(entry, "node_modules")).forEach(visit);
  }

  packages.forEach(visit);
  return [...entries].sort();
}

export function macSigningPaths(root) {
  const tools = ["electron-builder", "@electron/asar"].map(name => join("apps/desktop/node_modules", name));
  const stage = "apps/desktop/release-stage";
  const modules = join(stage, "node_modules");
  const store = join(modules, ".pnpm");
  const hoists = join(store, "node_modules");
  const direct = installedPackages(root, modules);
  const hoisted = existsSync(join(root, hoists)) ? installedPackages(root, hoists) : [];
  const stageFiles = readdirSync(join(root, stage))
    .filter(name => !["src", "e2e", "test-support", "node_modules", "CLAUDE.md"].includes(name))
    .map(name => join(stage, name));
  return [
    ...tools, ...storeEntries(root, "node_modules/.pnpm", tools),
    ...stageFiles, ...direct, ...storeEntries(root, store, [...direct, ...hoisted]),
    ...(hoisted.length ? [hoists] : []),
  ];
}

if (isCliEntrypoint(import.meta.url)) console.log(macSigningPaths(process.cwd()).join("\n"));
