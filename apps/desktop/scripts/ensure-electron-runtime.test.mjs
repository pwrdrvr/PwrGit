import { execFile, execFileSync, spawn, spawnSync } from "node:child_process";
import { randomBytes, createHash } from "node:crypto";
import { chmodSync, copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { setTimeout } from "node:timers/promises";
import fc from "fast-check";
import { afterEach, expect, it, vi } from "vitest";
import { markRetryableTestBody } from "../../../scripts/ci/vitest-test-body.ts";
import { ensureRuntime, inventory, platformPath } from "./electron-runtime-cache.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const roots = [];
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const execAsync = promisify(execFile);
// An earlier tar.exe on PATH can be GNU tar, which cannot create ZIPs.
const windowsTar = process.platform === "win32"
  ? join(process.env.SystemRoot, "System32", "tar.exe")
  : undefined;

// Most cases exercise cache behavior using the real tar.exe fallback on Windows.
// The PowerShell module oracle below exercises Expand-Archive directly.
const cacheBlockedTools = vi.hoisted(() => process.platform === "win32" ? ["powershell.exe"] : []);
vi.mock(import("node:child_process"), async (importOriginal) => {
  const original = await importOriginal();
  return {
    ...original,
    execFileSync: (command, ...args) => {
      if (cacheBlockedTools.includes(command)) {
        throw Object.assign(new Error("Host ZIP tool is unavailable"), { code: "ENOENT" });
      }
      const executable = command === "tar.exe" ? windowsTar ?? command : command;
      return original.execFileSync(executable, ...args);
    },
  };
});

function configureZipToolsInChild(commands) {
  if (!commands.length) return "";
  return `
    import childProcess from "node:child_process";
    import { syncBuiltinESMExports as syncChildProcessExports } from "node:module";
    const execute = childProcess.execFileSync;
    childProcess.execFileSync = (command, ...args) => {
      if (${JSON.stringify(commands)}.includes(command)) {
        throw Object.assign(new Error("Host ZIP tool is unavailable"), { code: "ENOENT" });
      }
      const systemTar = ${JSON.stringify(windowsTar ?? null)};
      const executable = command === "tar.exe" ? systemTar ?? command : command;
      return execute(executable, ...args);
    };
    syncChildProcessExports();
  `;
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture(version = "44.10.1", bytes = randomBytes(1024 * 1024)) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "pwrgit-electron-cache-")));
  roots.push(root);
  const payload = join(root, "payload");
  mkdirSync(join(payload, "Electron.app/Contents/MacOS"), { recursive: true });
  for (const executable of ["Electron.app/Contents/MacOS/Electron", "electron", "electron.exe"]) {
    writeFileSync(join(payload, executable), bytes, { mode: 0o755 });
  }
  writeFileSync(join(payload, "version"), version);
  writeFileSync(join(payload, "electron.d.ts"), "// fixture types\n");
  const zip = join(root, "electron.zip");
  if (windowsTar) {
    execFileSync(windowsTar, ["--format", "zip", "-cf", zip, "-C", payload, ...readdirSync(payload)]);
  } else {
    execFileSync("zip", ["-q", "-r", zip, "."], { cwd: payload });
  }
  return { root, zip, version, bytes };
}

function copyInstaller(target) {
  // Copy the actual entry point so its createRequire resolves our disposable
  // package. No production dependency or user's cache is changed by the test.
  const scripts = join(target, "scripts");
  mkdirSync(scripts);
  cpSync(join(here, "install-electron-binary.mjs"), join(scripts, "install.mjs"));
  const adapter = join(here, "ensure-electron-runtime.mjs");
  if (existsSync(adapter)) cpSync(adapter, join(scripts, "ensure-electron-runtime.mjs"));
  const helper = join(here, "electron-runtime-cache.mjs");
  try { cpSync(helper, join(scripts, "electron-runtime-cache.mjs")); } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  return scripts;
}

// Skip branches must work with neither an archive nor downloader/extractor
// dependencies.
function prepareSkippedInstall({ electronPresent }) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "pwrgit-electron-skip-")));
  roots.push(root);
  const scripts = copyInstaller(root);
  const electron = join(root, "node_modules/electron");
  if (electronPresent) {
    mkdirSync(electron, { recursive: true });
    writeFileSync(join(electron, "package.json"), JSON.stringify({ name: "electron", version: "44.9.3" }));
  }
  return {
    root, electron,
    // pnpm's Vitest shim can expose the real Electron through NODE_PATH.
    runSync: (env = {}) => execFileSync(process.execPath, ["--no-global-search-paths", join(scripts, "install.mjs")], {
      env: { ...process.env, PWRAGENT_HOME: join(root, "home"), ELECTRON_SKIP_BINARY_DOWNLOAD: "", ...env },
      encoding: "utf8", stdio: "pipe",
    }),
  };
}

function prepareInstall({ root, zip, version }, name, { platform = "darwin", arch = "arm64", env = {}, denyCacheCode, blockedZipTools = cacheBlockedTools } = {}) {
  const target = join(root, name);
  const electron = join(target, "node_modules/electron");
  mkdirSync(join(electron, "node_modules/@electron/get"), { recursive: true });
  const scripts = copyInstaller(target);
  writeFileSync(join(electron, "package.json"), JSON.stringify({ name: "electron", version }));
  writeFileSync(join(electron, "checksums.json"), JSON.stringify({
    [`electron-v${version}-${platform}-${arch}.zip`]: hash(readFileSync(zip)),
  }));
  writeFileSync(join(electron, "node_modules/@electron/get/index.js"),
    `exports.downloadArtifact = async (options) => {
      require("fs").appendFileSync(${JSON.stringify(join(root, "requests.jsonl"))}, JSON.stringify(options) + "\\n");
      if (${JSON.stringify(denyCacheCode)} && options.cacheRoot === process.env.electron_config_cache) {
        throw Object.assign(new Error("External ZIP cache is unwritable"), { code: ${JSON.stringify(denyCacheCode)} });
      }
      return ${JSON.stringify(zip)};
    };\n`);
  const installedRequire = createRequire(createRequire(import.meta.url).resolve("electron/package.json"));
  cpSync(installedRequire.resolve("./install.js"), join(electron, "install.js"));
  const bundled = join(electron, "node_modules/@electron-internal/extract-zip");
  mkdirSync(bundled, { recursive: true });
  writeFileSync(join(bundled, "index.js"), `
    if (process.env.PWRGIT_FIXTURE_BLOCK_EXTRACTOR) throw new Error("Extractor must remain lazy");
    exports.extract = async (zip, options) => {
      require("fs").appendFileSync(${JSON.stringify(join(root, "extractions.jsonl"))}, JSON.stringify({ zip, options }) + "\\n");
      return require(${JSON.stringify(installedRequire.resolve("@electron-internal/extract-zip"))}).extract(zip, options);
    };
  `);
  let entryPoint = join(scripts, "install.mjs");
  if (blockedZipTools.length) {
    entryPoint = join(scripts, "bootstrap.mjs");
    writeFileSync(entryPoint, `${configureZipToolsInChild(blockedZipTools)}\nawait import("./install.mjs");\n`);
  }
  const options = {
    env: { ...process.env, PWRAGENT_HOME: join(root, "home"), npm_config_platform: platform, npm_config_arch: arch, ELECTRON_SKIP_BINARY_DOWNLOAD: "", ELECTRON_INSTALL_PLATFORM: "", ELECTRON_INSTALL_ARCH: "", ...env },
    stdio: "pipe",
  };
  return {
    electron,
    binary: join(electron, "dist", platformPath(platform)),
    run: () => execAsync(process.execPath, [entryPoint], options),
    runSync: () => execFileSync(process.execPath, [entryPoint], options),
    runUpstream: () => execFileSync(process.execPath, [join(electron, "install.js")], options),
  };
}

function installAt(setup, name) {
  const install = prepareInstall(setup, name);
  install.runSync();
  return install.binary;
}

it("regression: explicit linux/x64 overrides conflicting darwin/arm64 npm settings", ({ task }) => {
  markRetryableTestBody(task);
  const setup = fixture("44.9.3", randomBytes(8192));
  const env = { ELECTRON_INSTALL_PLATFORM: "linux", ELECTRON_INSTALL_ARCH: "x64",
    npm_config_platform: "darwin", npm_config_arch: "arm64" };
  const upstream = prepareInstall(setup, "upstream", { platform: "linux", arch: "x64", env });
  const install = prepareInstall(setup, "pwrgit", { platform: "linux", arch: "x64", env });
  upstream.runUpstream();
  install.runSync();
  const requests = readFileSync(join(setup.root, "requests.jsonl"), "utf8").trim().split("\n").map(JSON.parse);
  expect(requests.map(({ platform, arch }) => [platform, arch])).toEqual([["linux", "x64"], ["linux", "x64"]]);
  expect(readFileSync(join(install.electron, "path.txt"), "utf8")).toBe("electron");
});

it("property: explicit and npm target precedence agrees with Electron's installer", async () => {
  const setup = fixture("44.9.3", randomBytes(8192));
  let sequence = 0;
  const platform = fc.constantFrom("darwin", "linux", "win32", "mas");
  const arch = fc.constantFrom("x64", "arm64");
  await fc.assert(fc.asyncProperty(fc.record({
    explicitPlatform: fc.option(platform, { nil: "" }), explicitArch: fc.option(arch, { nil: "" }),
    npmPlatform: fc.option(platform, { nil: "" }), npmArch: fc.option(arch, { nil: "" }),
  }), (target) => {
    const expected = { platform: target.explicitPlatform || target.npmPlatform || process.platform,
      arch: target.explicitArch || target.npmArch || process.arch };
    const env = { ELECTRON_INSTALL_PLATFORM: target.explicitPlatform, ELECTRON_INSTALL_ARCH: target.explicitArch,
      npm_config_platform: target.npmPlatform, npm_config_arch: target.npmArch };
    const upstream = prepareInstall(setup, `oracle-${sequence}`, { ...expected, env });
    const install = prepareInstall(setup, `pwrgit-${sequence++}`, { ...expected, env });
    upstream.runUpstream();
    install.runSync();
    const requests = readFileSync(join(setup.root, "requests.jsonl"), "utf8").trim().split("\n").map(JSON.parse).slice(-2);
    expect(requests[1]).toMatchObject({ platform: requests[0].platform, arch: requests[0].arch });
    expect(readFileSync(join(install.electron, "path.txt"), "utf8"))
      .toBe(readFileSync(join(upstream.electron, "path.txt"), "utf8"));
    const manifest = JSON.parse(readFileSync(join(install.electron, ".pwragent-runtime.json"), "utf8"));
    expect(manifest.target).toMatchObject(expected);
    expect(manifest.checksum).toBe(hash(readFileSync(setup.zip)));
  }), { numRuns: 8 });
}, 60_000);

it("regression: real bundled extractor installs without host ZIP tools and stays lazy on cache hits", async () => {
  const setup = fixture("44.9.3", randomBytes(8192));
  const host = { platform: process.platform, arch: process.arch, blockedZipTools: ["unzip", "bsdtar", "powershell.exe", "tar.exe"] };
  const first = prepareInstall(setup, "minimal-host", host);
  first.runSync();
  expect(readFileSync(first.binary)).toEqual(setup.bytes);
  expect(await inventory(join(first.electron, "dist"))).toEqual(await inventory(join(setup.root, "payload")));
  const second = prepareInstall(setup, "cache-hit", { ...host, env: { PWRGIT_FIXTURE_BLOCK_EXTRACTOR: "1" } });
  second.runSync();
  second.runSync();
  expect(readFileSync(second.binary)).toEqual(setup.bytes);
  const extractions = readFileSync(join(setup.root, "extractions.jsonl"), "utf8").trim().split("\n").map(JSON.parse);
  expect(extractions).toHaveLength(1);
  expect(extractions[0].zip).toBe(setup.zip);
});

it.skipIf(process.platform !== "win32")("oracle: a shadowed tar.exe does not change the fixture ZIP or its extraction", async () => {
  const bin = mkdtempSync(join(tmpdir(), "pwrgit-electron-bin-"));
  roots.push(bin);
  copyFileSync(join(process.env.SystemRoot, "System32", "where.exe"), join(bin, "tar.exe"));
  const pathKey = Object.keys(process.env).find((key) => key.toUpperCase() === "PATH") ?? "Path";
  vi.stubEnv(pathKey, `${bin}${delimiter}${process.env[pathKey]}`);
  try {
    const setup = fixture("44.9.3", randomBytes(8192));
    expect(readFileSync(setup.zip).subarray(0, 4).toString("hex")).toBe("504b0304");

    const opts = optionsFor(setup);
    await ensureRuntime(opts);
    const expected = await inventory(join(setup.root, "payload"));
    expect(await inventory(join(opts.electronDir, "dist"))).toEqual(expected);

    const install = prepareInstall(setup, "with-shadowed-tar", {
      env: { PWRGIT_FIXTURE_BLOCK_EXTRACTOR: "1" },
    });
    install.runSync();
    expect(await inventory(join(install.electron, "dist"))).toEqual(expected);
  } finally {
    vi.unstubAllEnvs();
  }
});

it.skipIf(process.platform !== "win32")("oracle: inherited PowerShell modules do not change the installed runtime", async () => {
  const setup = fixture("44.9.3", randomBytes(8192));
  const moduleRoot = join(setup.root, "modules");
  const archiveModule = "Microsoft.PowerShell.Archive";
  mkdirSync(join(moduleRoot, archiveModule), { recursive: true });
  // Simulate the PowerShell 7 module's non-terminating error under Windows PowerShell.
  writeFileSync(join(moduleRoot, archiveModule, `${archiveModule}.psm1`), `
    function Expand-Archive {
      [CmdletBinding()]
      param([string]$LiteralPath, [string]$DestinationPath, [switch]$Force)
      Write-Error 'Fixture archive module cannot extract under Windows PowerShell'
    }
    Export-ModuleMember -Function Expand-Archive
  `);
  const modulePathKey = Object.keys(process.env).find((key) => key.toUpperCase() === "PSMODULEPATH") ?? "PSModulePath";
  const systemModules = join(process.env.SystemRoot, "System32/WindowsPowerShell/v1.0/Modules");
  const host = { platform: process.platform, arch: process.arch };
  const install = prepareInstall(setup, "shadowed-module", {
    ...host, blockedZipTools: ["tar.exe"],
    env: { [modulePathKey]: `${moduleRoot};${systemModules}`, PWRGIT_FIXTURE_BLOCK_EXTRACTOR: "1" },
  });
  install.runSync();
  expect(await inventory(join(install.electron, "dist"))).toEqual(await inventory(join(setup.root, "payload")));
});

it("runs the production entry point for the native host and reuses the same cache across project layouts", async () => {
  const setup = fixture("44.10.1", randomBytes(8192));
  const host = { platform: process.platform, arch: process.arch };
  const installs = ["pwragent/apps/desktop", "pwrgit/app", "pwrsnap/desktop"].map((name) => prepareInstall(setup, name, host));
  const results = await Promise.allSettled(installs.map((install) => install.run()));
  for (const result of results) expect(result.status, result.reason?.stderr).toBe("fulfilled");
  for (const install of installs) expect(readFileSync(install.binary)).toEqual(setup.bytes);
  const cache = join(setup.root, "home/cache/electron-runtime/v1");
  const keys = readdirSync(cache).filter((name) => /^[a-f0-9]{64}$/.test(name));
  expect(keys).toHaveLength(1);
  // In-place writes must stay private to each install, including on Windows
  // volumes where numeric inode values do not distinguish these files.
  for (const [index, { binary }] of installs.entries()) {
    const stat = lstatSync(binary);
    expect(stat.isFile()).toBe(true);
    expect(stat.nlink).toBe(1);
    writeFileSync(binary, `project ${index}`);
  }
  for (const [index, { binary }] of installs.entries()) {
    expect(readFileSync(binary, "utf8")).toBe(`project ${index}`);
  }
  expect(readFileSync(join(cache, keys[0], "dist", platformPath(host.platform)))).toEqual(setup.bytes);
  const { identity } = JSON.parse(readFileSync(join(cache, keys[0], "runtime.json"), "utf8"));
  expect(identity).toMatchObject({ version: setup.version, ...host });
  const requests = readFileSync(join(setup.root, "requests.jsonl"), "utf8").trim().split("\n").map(JSON.parse);
  expect(requests).toHaveLength(3);
  for (const request of requests) expect(request).toMatchObject({ version: setup.version, ...host });
}, 60_000);

it.each(["EACCES", "EPERM", "EROFS"])("native entry point forwards owned download paths after %s", (code) => {
  const setup = fixture("44.9.3", randomBytes(8192));
  const host = { platform: process.platform, arch: process.arch };
  const deniedCache = join(setup.root, "external-zip-cache");
  const install = prepareInstall(setup, "worktree/apps/desktop", {
    ...host, denyCacheCode: code,
    env: { electron_config_cache: deniedCache, force_no_cache: "true" },
  });
  install.runSync();
  const requests = readFileSync(join(setup.root, "requests.jsonl"), "utf8").trim().split("\n").map(JSON.parse);
  expect(requests).toHaveLength(2);
  expect(requests[0].cacheRoot).toBe(deniedCache);
  expect(dirname(requests[0].tempDirectory)).toBe(install.electron);
  expect(requests[1].tempDirectory).toBe(requests[0].tempDirectory);
  expect(requests[1].cacheRoot).toBe(join(requests[0].tempDirectory, "cache"));
  for (const request of requests) {
    expect(request).toMatchObject({ ...host, version: setup.version, force: true });
    expect(request.checksums[`electron-v${setup.version}-${host.platform}-${host.arch}.zip`]).toBe(hash(readFileSync(setup.zip)));
  }
  expect(existsSync(requests[0].tempDirectory)).toBe(false);
  expect(readFileSync(install.binary)).toEqual(setup.bytes);
});

it("preserves the missing-Electron skip without downloading", ({ task }) => {
  markRetryableTestBody(task);
  const install = prepareSkippedInstall({ electronPresent: false });
  const globalModules = mkdtempSync(join(tmpdir(), "pwrgit-electron-node-path-"));
  roots.push(globalModules);
  const globalElectron = join(globalModules, "electron");
  mkdirSync(globalElectron);
  writeFileSync(join(globalElectron, "package.json"), JSON.stringify({ name: "electron", version: "44.9.3" }));
  expect(install.runSync({ NODE_PATH: globalModules })).toContain("electron is not installed here");
  expect(readdirSync(install.root)).toEqual(["scripts"]);
});

it("preserves the explicit binary-download skip without touching the shared cache", () => {
  const install = prepareSkippedInstall({ electronPresent: true });
  install.runSync({ ELECTRON_SKIP_BINARY_DOWNLOAD: "1" });
  expect(readdirSync(install.root).sort()).toEqual(["node_modules", "scripts"]);
  expect(existsSync(join(install.electron, "dist"))).toBe(false);
  expect(existsSync(join(install.electron, "checksums.json"))).toBe(false);
  expect(existsSync(join(install.root, "home"))).toBe(false);
});

it.skipIf(process.platform !== "darwin")("APFS oracle: repeated extraction shares blocks with independent writable files", () => {
  const setup = fixture();
  const probe = join(setup.root, "private-size");
  execFileSync("clang", [join(here, "fixtures/apfs-private-size.c"), "-o", probe]);
  const first = installAt(setup, "first");
  const second = installAt(setup, "second");
  const metadata = () => execFileSync(probe, [first, second], { encoding: "utf8" }).trim().split("\n").map(JSON.parse);
  expect(hash(readFileSync(first))).toBe(hash(readFileSync(second)));
  const [a, b] = metadata();
  expect(a.inode).not.toBe(b.inode);
  expect(a.cloneId).not.toBe("0");
  expect(a.cloneId).toBe(b.cloneId);
  expect(a.privateBytes + b.privateBytes).toBe(0);
  const original = hash(readFileSync(first));
  writeFileSync(second, randomBytes(1024 * 1024));
  expect(hash(readFileSync(first))).toBe(original);
  expect(metadata()[1].privateBytes).toBeGreaterThan(0);
}, 30_000);

function optionsFor(setup, electronDir = join(setup.root, "package"), overrides = {}) {
  mkdirSync(electronDir, { recursive: true });
  return {
    electronDir, version: setup.version, platform: "darwin", arch: "arm64",
    cacheRoot: join(setup.root, "cache"), expectedChecksum: hash(readFileSync(setup.zip)),
    download: async () => setup.zip, log: () => {}, ...overrides,
  };
}

it("partitions the cache across every platform and architecture combination", async () => {
  const setup = fixture("44.10.1", randomBytes(8192));
  const targets = ["darwin", "mas", "linux", "win32"].flatMap((platform) =>
    ["arm64", "x64"].map((arch) => [platform, arch])
  );
  const cacheRoot = join(setup.root, "cache");
  for (const [platform, arch] of targets) {
    const opts = optionsFor(setup, join(setup.root, `package-${platform}-${arch}`), { cacheRoot, platform, arch });
    await ensureRuntime(opts);
    expect(readFileSync(join(opts.electronDir, "dist", platformPath(platform)))).toEqual(setup.bytes);
  }
  const manifests = readdirSync(cacheRoot).filter((name) => /^[a-f0-9]{64}$/.test(name))
    .map((name) => {
      const manifest = JSON.parse(readFileSync(join(cacheRoot, name, "runtime.json"), "utf8"));
      expect(Object.keys(manifest.identity)).toEqual(["format", "version", "platform", "arch", "checksum"]);
      expect(manifest.identity.format).toBe(1);
      expect(name).toBe(hash(JSON.stringify(manifest.identity)));
      return manifest;
    });
  expect(manifests.map(({ identity }) => [identity.platform, identity.arch]).sort()).toEqual([...targets].sort());
}, 60_000);

it("recovers an OS-confirmed dead installer while concurrent successors preserve the new owner", async () => {
  const setup = fixture("44.10.1", randomBytes(8192));
  const install = prepareInstall(setup, "interrupted");
  const ready = join(setup.root, "owner-ready");
  const script = `
    import { ensureRuntime } from ${JSON.stringify(pathToFileURL(join(here, "electron-runtime-cache.mjs")).href)};
    import { writeFileSync } from "node:fs";
    await ensureRuntime({
      electronDir: ${JSON.stringify(install.electron)}, version: "44.10.1", platform: "darwin", arch: "arm64",
      cacheRoot: ${JSON.stringify(join(setup.root, "home/cache/electron-runtime/v1"))},
      download: async () => {
        writeFileSync(${JSON.stringify(ready)}, "ready");
        await new Promise(() => { setInterval(() => {}, 1000); });
      },
    });
  `;
  const child = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: "ignore" });
  const exited = new Promise((resolveExit, reject) => {
    child.once("error", reject);
    child.once("exit", resolveExit);
  });
  try {
    const deadline = Date.now() + 15_000;
    while (!existsSync(ready) && Date.now() < deadline && child.exitCode === null) await setTimeout(20);
    expect(existsSync(ready)).toBe(true); // Witness that the owner actually holds the lock.
    child.kill("SIGKILL");
    await exited; // Process identity, rather than elapsed time, allows recovery.
    const results = await Promise.allSettled([install.run(), install.run(), install.run()]);
    for (const result of results) expect(result.status, result.reason?.stderr).toBe("fulfilled");
    expect(readFileSync(install.binary)).toEqual(setup.bytes);
    expect(existsSync(join(install.electron, ".pwragent-runtime-lock"))).toBe(false);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await exited;
  }
}, 60_000);

it("property: any changed cached payload is rejected and rebuilt from the verified archive", async () => {
  const setup = fixture("44.10.1", randomBytes(8192));
  const mutations = process.platform === "win32" ? ["bytes", "add", "remove"] : ["bytes", "mode", "add", "remove", "link"];
  const original = optionsFor(setup);
  await ensureRuntime(original);
  const keys = readdirSync(original.cacheRoot).filter((name) => /^[a-f0-9]{64}$/.test(name));
  expect(keys).toHaveLength(1);
  const [key] = keys;
  const originalEntry = join(original.cacheRoot, key);
  const expected = await inventory(join(original.electronDir, "dist"));
  await fc.assert(fc.asyncProperty(fc.constantFrom(...mutations), fc.uint8Array({ minLength: 1, maxLength: 1024 }), async (kind, data) => {
    const cacheRoot = mkdtempSync(join(setup.root, "tamper-"));
    cpSync(originalEntry, join(cacheRoot, key), { recursive: true });
    const dist = join(cacheRoot, key, "dist");
    const file = join(dist, "Electron.app/Contents/MacOS/Electron");
    if (kind === "bytes") writeFileSync(file, data);
    if (kind === "mode") chmodSync(file, 0o600);
    if (kind === "add") writeFileSync(join(dist, "unexpected"), data);
    if (kind === "remove") rmSync(file);
    if (kind === "link") { rmSync(file); symlinkSync("../../../electron", file); }
    const corrupted = await inventory(dist);
    const repaired = optionsFor(setup, join(cacheRoot, "package"), { cacheRoot });
    await ensureRuntime(repaired);
    expect(await inventory(join(repaired.electronDir, "dist"))).toEqual(expected);
    expect(await inventory(dist)).toEqual(corrupted); // Preserve corrupt cache for diagnosis.
    expect(lstatSync(join(repaired.electronDir, "dist/Electron.app/Contents/MacOS/Electron")).isFile()).toBe(true);
  }), { numRuns: 12 });
}, 60_000);

it("revalidates target changes, keeps installed runtimes usable offline, and repairs incomplete installs", async () => {
  const setup = fixture("44.10.1", randomBytes(8192));
  const opts = optionsFor(setup);
  await ensureRuntime(opts);
  const before = lstatSync(join(opts.electronDir, "dist/electron"));
  await ensureRuntime({ ...opts, download: () => { throw new Error("offline"); } });
  expect(lstatSync(join(opts.electronDir, "dist/electron")).ino).toBe(before.ino);
  let downloads = 0;
  await ensureRuntime({ ...opts, arch: "x64", download: async () => { downloads++; return setup.zip; } });
  expect(downloads).toBe(1);
  writeFileSync(join(opts.electronDir, "dist/electron"), "incomplete");
  await ensureRuntime({ ...opts, arch: "x64" });
  expect(readFileSync(join(opts.electronDir, "dist/electron"))).toEqual(setup.bytes);
  expect(readFileSync(join(opts.electronDir, "electron.d.ts"), "utf8")).toBe("// fixture types\n");
  rmSync(join(opts.electronDir, "electron.d.ts"));
  await ensureRuntime({ ...opts, arch: "x64" });
  expect(readFileSync(join(opts.electronDir, "electron.d.ts"), "utf8")).toBe("// fixture types\n");
});

it("separates versions and archive digests, rejecting unverified artifacts without damaging an install", async () => {
  const first = fixture("44.9.3", randomBytes(8192));
  const second = fixture("44.10.1", randomBytes(8192));
  const third = fixture("44.10.1", randomBytes(8192));
  const opts = optionsFor(first);
  await ensureRuntime(opts);
  const before = await inventory(join(opts.electronDir, "dist"));
  await expect(ensureRuntime({ ...opts, version: second.version, download: async () => second.zip })).rejects.toThrow("checksum mismatch");
  expect(await inventory(join(opts.electronDir, "dist"))).toEqual(before);
  await ensureRuntime(optionsFor(second, opts.electronDir, { cacheRoot: opts.cacheRoot }));
  await ensureRuntime(optionsFor(third, opts.electronDir, { cacheRoot: opts.cacheRoot }));
  expect(readFileSync(join(opts.electronDir, "dist/version"), "utf8")).toBe(second.version);
  expect(readFileSync(join(opts.electronDir, "dist/electron"))).toEqual(third.bytes);
  expect(readdirSync(opts.cacheRoot).filter((name) => /^[a-f0-9]{64}$/.test(name))).toHaveLength(3);
});

it("uses isolated extraction when the cache is unavailable and releases the lock after errors", async () => {
  const setup = fixture("44.10.1", randomBytes(8192));
  const cacheRoot = join(setup.root, "not-a-directory");
  writeFileSync(cacheRoot, "user data");
  const opts = optionsFor(setup, undefined, { cacheRoot });
  await expect(ensureRuntime({ ...opts, download: () => { throw new Error("interrupted"); } })).rejects.toThrow("interrupted");
  expect(existsSync(join(opts.electronDir, ".pwragent-runtime-lock"))).toBe(false);
  await ensureRuntime(opts);
  expect(readFileSync(join(opts.electronDir, "dist/electron"))).toEqual(setup.bytes);
  expect(readFileSync(cacheRoot, "utf8")).toBe("user data");
});

it("property: denied external ZIP-cache writes fall back to owned worktree paths", async () => {
  const setup = fixture("44.10.1", randomBytes(8192));
  await fc.assert(fc.asyncProperty(fc.constantFrom("EACCES", "EPERM", "EROFS"), async (code) => {
    const electronDir = mkdtempSync(join(setup.root, "restricted-package-"));
    const calls = [];
    const opts = optionsFor(setup, electronDir, {
      download: async (options) => {
        calls.push(options);
        if (calls.length === 1) throw Object.assign(new Error("External ZIP cache is unwritable"), { code });
        return setup.zip;
      },
    });
    await ensureRuntime(opts);
    expect(calls).toHaveLength(2);
    expect(dirname(calls[0].tempDirectory)).toBe(electronDir);
    expect(calls[1].tempDirectory).toBe(calls[0].tempDirectory);
    expect(calls[1].cacheRoot).toBe(join(calls[0].tempDirectory, "cache"));
    expect(existsSync(calls[0].tempDirectory)).toBe(false);
    expect(readFileSync(join(electronDir, "dist/electron"))).toEqual(setup.bytes);
  }), { numRuns: 6 });
}, 60_000);

it("does not retry network failures as cache permission failures", async () => {
  const setup = fixture("44.10.1", randomBytes(8192));
  const calls = [];
  const opts = optionsFor(setup, undefined, {
    download: async (options) => {
      calls.push(options);
      throw Object.assign(new Error("Network failed"), { code: "ECONNRESET" });
    },
  });
  await expect(ensureRuntime(opts)).rejects.toThrow("Network failed");
  expect(calls).toHaveLength(1);
  expect(existsSync(calls[0].tempDirectory)).toBe(false);
});

it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("real @electron/get installs with both external caches write-denied", async () => {
  const setup = fixture("44.10.1", randomBytes(8192));
  const require = createRequire(import.meta.url);
  const { downloadArtifact } = createRequire(require.resolve("electron/package.json"))("@electron/get");
  const zipCache = join(setup.root, "external-zip-cache");
  const extractionCache = join(setup.root, "external-extraction-cache");
  for (const path of [zipCache, extractionCache]) { mkdirSync(path); chmodSync(path, 0o555); }
  const denied = [];
  const calls = [];
  const opts = optionsFor(setup, join(setup.root, "worktree/node_modules/electron"), {
    cacheRoot: extractionCache,
    download: async (options) => {
      calls.push(options);
      try {
        return await downloadArtifact({
          version: setup.version, artifactName: "electron", platform: "darwin", arch: "arm64",
          checksums: { [`electron-v${setup.version}-darwin-arm64.zip`]: hash(readFileSync(setup.zip)) },
          cacheRoot: zipCache,
          // Real checksum/cache handling; replace only HTTP with a local ZIP.
          downloader: { download: async (_url, destination) => { copyFileSync(setup.zip, destination); } },
          ...options,
        });
      } catch (error) { denied.push(error.code); throw error; }
    },
  });
  try {
    await ensureRuntime(opts);
    expect(denied).toEqual(["EACCES"]);
    expect(calls).toHaveLength(2);
    expect(dirname(calls[0].tempDirectory)).toBe(opts.electronDir);
    expect(calls[1].cacheRoot).toBe(join(calls[0].tempDirectory, "cache"));
    expect(existsSync(calls[0].tempDirectory)).toBe(false);
    expect(readFileSync(join(opts.electronDir, "dist/electron"))).toEqual(setup.bytes);
    expect(readdirSync(zipCache)).toEqual([]);
    expect(readdirSync(extractionCache)).toEqual([]);
  } finally {
    for (const path of [zipCache, extractionCache]) chmodSync(path, 0o755);
  }
}, 30_000);

it("releases the package lock even when staging cleanup is denied", () => {
  const setup = fixture("44.9.3", randomBytes(8192));
  const opts = optionsFor(setup);
  const script = `
    ${configureZipToolsInChild(cacheBlockedTools)}
    import assert from "node:assert/strict";
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    const remove = fs.rmSync;
    fs.rmSync = (path, options) => {
      if (String(path).includes(".runtime-install-")) {
        throw Object.assign(new Error("Staging cleanup denied"), { code: "EACCES" });
      }
      return remove(path, options);
    };
    syncBuiltinESMExports();
    const { ensureRuntime } = await import(${JSON.stringify(pathToFileURL(join(here, "electron-runtime-cache.mjs")).href)});
    await assert.rejects(ensureRuntime({
      ...${JSON.stringify(opts)}, download: async () => ${JSON.stringify(setup.zip)}, log: () => {},
    }), /Staging cleanup denied/);
    assert.equal(fs.existsSync(${JSON.stringify(join(opts.electronDir, ".pwragent-runtime-lock"))}), false);
  `;
  execFileSync(process.execPath, ["--input-type=module", "-e", script], { stdio: "pipe" });
});

// Windows refuses rmdir while a waiter's readdir holds the lock directory
// open (main run 43439808747), and readdir fails while a removed lock is
// delete-pending. A busy, already-empty lock is never ownership: release and
// stale-lock recovery must both survive any run of busy codes.
function busyLockHarness(scenarios) {
  return `
    ${configureZipToolsInChild(cacheBlockedTools)}
    import assert from "node:assert/strict";
    import fs from "node:fs";
    import { join } from "node:path";
    import { syncBuiltinESMExports } from "node:module";
    const faults = { rmdirSync: [], readdirSync: [] };
    for (const name of Object.keys(faults)) {
      const original = fs[name];
      fs[name] = (path, ...rest) => {
        if (String(path).endsWith(".pwragent-runtime-lock") && faults[name].length) {
          throw Object.assign(new Error("Directory busy"), { code: faults[name].shift() });
        }
        return original(path, ...rest);
      };
    }
    syncBuiltinESMExports();
    const { ensureRuntime } = await import(${JSON.stringify(pathToFileURL(join(here, "electron-runtime-cache.mjs")).href)});
    for (const scenario of ${JSON.stringify(scenarios)}) {
      const lock = join(scenario.opts.electronDir, ".pwragent-runtime-lock");
      if (scenario.staleOwner) {
        fs.mkdirSync(lock);
        fs.writeFileSync(join(lock, scenario.staleOwner + "-00000000-0000-0000-0000-000000000000"), "");
      }
      faults.rmdirSync = [...scenario.rmdirFaults];
      faults.readdirSync = [...(scenario.readdirFaults ?? [])];
      await ensureRuntime({ ...scenario.opts, download: async () => scenario.zip });
      assert.deepEqual(faults, { rmdirSync: [], readdirSync: [] }, "every injected busy code reached the lock");
      assert.equal(fs.existsSync(lock), scenario.expectLeftover ?? false, JSON.stringify(scenario));
      if (scenario.expectLeftover) assert.deepEqual(fs.readdirSync(lock), [], "a leftover lock is empty, never owned");
    }
  `;
}

// A pid whose process has exited and not (yet) been reused.
function deadPid() {
  for (;;) {
    const { pid } = spawnSync(process.execPath, ["-e", ""]);
    try { process.kill(pid, 0); } catch (error) {
      if (error.code === "ESRCH") return pid;
    }
  }
}

it("property: busy lock-directory removal never fails an install or strands the lock", async () => {
  const setup = fixture("44.9.3", randomBytes(8192));
  const busy = fc.constantFrom("EPERM", "EACCES", "EBUSY");
  const scenarios = fc.sample(fc.record({
    stale: fc.boolean(),
    rmdirFaults: fc.array(busy, { minLength: 1, maxLength: 6 }),
    readdirFaults: fc.array(busy, { maxLength: 3 }),
  }), { numRuns: 12, seed: 43439808747 % 2 ** 31 }).map(({ stale, rmdirFaults, readdirFaults }, index) => ({
    rmdirFaults, zip: setup.zip,
    // readdir runs only during recovery, so only a stale lock can consume it.
    ...(stale ? { staleOwner: deadPid(), readdirFaults } : {}),
    opts: optionsFor(setup, join(setup.root, `busy-${index}`)),
  }));
  await execAsync(process.execPath, ["--input-type=module", "-e", busyLockHarness(scenarios)]);
  for (const { opts } of scenarios) expect(readFileSync(join(opts.electronDir, "dist", platformPath("darwin")))).toEqual(setup.bytes);
}, 60_000);

it("a release that stays busy leaves an empty lock the next installer reclaims", async () => {
  const setup = fixture("44.9.3", randomBytes(8192));
  const opts = optionsFor(setup, join(setup.root, "exhausted"));
  // 40 busy codes exhaust the release's retry budget; the next run starts with
  // the leftover empty lock and must take it over without waiting for a timeout.
  const scenarios = [
    { opts, zip: setup.zip, rmdirFaults: Array(40).fill("EPERM"), expectLeftover: true },
    { opts, zip: setup.zip, rmdirFaults: [] },
  ];
  const started = Date.now();
  await execAsync(process.execPath, ["--input-type=module", "-e", busyLockHarness(scenarios)]);
  expect(Date.now() - started).toBeLessThan(30_000);
}, 60_000);

it("concurrent processes publish one shared cache and serialize writes to the same package", async () => {
  const setup = fixture();
  const installs = ["one", "two", "three"].map((name) => prepareInstall(setup, name));
  const results = await Promise.allSettled([...installs.map((install) => install.run()), installs[0].run(), installs[0].run()]);
  for (const result of results) expect(result.status, result.reason?.stderr).toBe("fulfilled");
  for (const install of installs) {
    expect(readFileSync(install.binary)).toEqual(setup.bytes);
    expect(existsSync(join(install.electron, ".pwragent-runtime-lock"))).toBe(false);
  }
  const requests = readFileSync(join(setup.root, "requests.jsonl"), "utf8").trim().split("\n").map(JSON.parse);
  expect(requests).toHaveLength(3);
  expect(requests.every((request) => request.version === setup.version && request.platform === "darwin" && request.arch === "arm64")).toBe(true);
  if (process.platform === "darwin") {
    const probe = join(setup.root, "private-size");
    execFileSync("clang", [join(here, "fixtures/apfs-private-size.c"), "-o", probe]);
    const metadata = execFileSync(probe, installs.map((install) => install.binary), { encoding: "utf8" }).trim().split("\n").map(JSON.parse);
    expect(new Set(metadata.map(({ inode }) => inode)).size).toBe(3);
    expect(new Set(metadata.map(({ cloneId }) => cloneId)).size).toBe(1);
    expect(metadata.reduce((sum, { privateBytes }) => sum + privateBytes, 0)).toBe(0);
  }
}, 60_000);
