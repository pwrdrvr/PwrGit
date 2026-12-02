#!/usr/bin/env node
/**
 * PwrGit desktop release orchestrator, ported from PwrAgnt/PwrSnap.
 *
 * Why this script exists:
 *   - electron-builder's default node_modules walk does not understand pnpm's
 *     symlinked virtual store (`.pnpm/...`). Running it against the workspace
 *     root produces broken bundles. The fix is to first run `pnpm deploy` to
 *     materialize a flat node_modules tree under a stage dir, then point
 *     electron-builder at the stage. This script encapsulates that.
 *   - Modes:
 *       --dryrun      : build + package unsigned (ad-hoc), no publish
 *       --no-publish  : build + package signed/notarized, no publish
 *       --prepare-only: build + prepare release-stage, no package/sign/publish
 *       --sign-stage-only:
 *                       package/sign an already prepared release-stage without
 *                       reinstalling dependencies or rerunning tests. Defaults
 *                       to macOS; combine with --win for Windows NSIS.
 *       --linux       : native host architecture DEB/RPM/pacman/tar.gz,
 *                       verified metadata and aliases; never publishes
 *       --win         : build/package a Windows x64 NSIS installer (unsigned
 *                       unless Azure signing env is present; no publish). Run
 *                       on a Windows host/runner.
 *       --win --publish:
 *                       Azure-signed installer, published via electron-builder.
 *       --require-signing:
 *                       fail unless the complete Azure signing configuration is
 *                       present. Release CI always passes this flag.
 *       (default)     : rejected on macOS; publish through release.yml so
 *                       verified artifacts and metadata ship together
 *   - In CI, the App Store Connect API key may arrive as a base64-encoded
 *     env var (`APPLE_API_KEY_BASE64`) instead of a file path. This script
 *     decodes it to a temp file and re-exports `APPLE_API_KEY` for
 *     electron-builder before invoking it.
 *
 * Git: beforePack stages the checksum-pinned custom POSIX runtime. Both
 * macOS architecture passes receive the same final signed universal payload,
 * so universal merging skips its executables. The post-package verifier
 * checks its complete sealed inventory and signatures. Windows retains the
 * Dugite distribution installed with dependencies.
 *
 * better-sqlite3: v13 ships platform/arch Node-API prebuilds and does not let
 * electron-rebuild populate build/Release. The beforePack hook copies the
 * target slice to that common runtime path and excludes the multi-arch source
 * directory; @electron/universal then lipo-merges the two Darwin slices. The
 * same universal-binary verification below covers the result.
 */

import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { packageLinux } from "./package-linux.mjs";
import { MAC_ARCHITECTURES, writeMacReleaseArtifacts } from "./mac-release-artifacts.mjs";
// The checksum manifest is written here and parsed by the signing job when it
// cuts the stable aliases; one module owns both halves of that format.
import { writeWindowsChecksums } from "./windows-release-artifacts.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const desktopRoot = resolve(__dirname, "..");
const repoRoot = resolve(desktopRoot, "..", "..");
const stageDir = join(desktopRoot, "release-stage");

const args = process.argv.slice(2);
const dryrun = args.includes("--dryrun");
const noPublish = args.includes("--no-publish");
const prepareOnly = args.includes("--prepare-only");
const signStageOnly = args.includes("--sign-stage-only");
const win = args.includes("--win");
const linux = args.includes("--linux");
if (linux && (win || process.platform !== "linux")) throw new Error("--linux requires a native Linux host and cannot be combined with --win");
// Matrix signing runs on private copies of the same verified stage.
const macArch = args.find(arg => arg.startsWith("--mac-arch="))?.slice("--mac-arch=".length);
if (macArch !== undefined && (process.platform !== "darwin" || !MAC_ARCHITECTURES.includes(macArch) || !signStageOnly || win || linux)) {
  throw new Error("--mac-arch requires macOS --sign-stage-only and universal or arm64");
}
const explicitPublish = args.includes("--publish");
const winPublish = win && explicitPublish;
const requireSigning = args.includes("--require-signing") || winPublish;

if (prepareOnly && signStageOnly) {
  throw new Error("--prepare-only and --sign-stage-only cannot be combined");
}
if (explicitPublish && !win) {
  throw new Error("--publish is a Windows sub-mode; add --win");
}
if (args.includes("--unsigned-release")) {
  throw new Error("--unsigned-release was removed; signed releases must fail closed");
}
if (requireSigning && !win) {
  throw new Error("--require-signing is a Windows sub-mode; add --win");
}
if (winPublish && noPublish) {
  throw new Error("--publish and --no-publish cannot be combined");
}

const publish = !linux && !dryrun && !noPublish && !prepareOnly && (!win || winPublish);
if (publish && !win) {
  throw new Error("Publish macOS through release.yml so both architectures and their verified metadata ship together. Use --no-publish for local packaging.");
}
let codesignKeychainCleanup = null;

function step(label) {
  console.log(`\n→ ${label}`);
}

function runChecked(file, args, opts = {}) {
  console.log(`  $ ${file} ${args.join(" ")}`);
  const result = spawnSync(file, args, {
    stdio: "inherit",
    cwd: opts.cwd ?? desktopRoot,
    env: { ...process.env, ...opts.env },
    // Only pnpm is a .cmd shim on Windows. Keep node shell-free so Azure
    // signing arguments containing spaces (publisherName=PwrDrvr LLC) remain
    // one argument instead of being split by cmd.exe.
    shell: process.platform === "win32" && file === "pnpm",
  });
  if (result.error) {
    console.error(`  ! failed to spawn ${file}: ${result.error.message}`);
    process.exit(1);
  }
  if (result.status !== 0) {
    process.exit(result.status ?? 1);
  }
}

function runQuiet(file, args, opts = {}) {
  const displayArgs = args.map((arg, index) => {
    const preceding = args[index - 1];
    if (preceding === "-p" || preceding === "-P") return "***";
    if (args[0] === "set-key-partition-list" && preceding === "-k") return "***";
    return arg;
  });
  const command = `${file} ${displayArgs.join(" ")}`;
  const result = spawnSync(file, args, {
    cwd: desktopRoot,
    encoding: "utf8",
    env: process.env,
    shell: opts.shell ?? false,
  });
  if (result.error) {
    throw new Error(`${command} failed to spawn: ${result.error.message}`);
  }
  if (result.status !== 0) {
    const detail = [result.stdout, result.stderr].filter(Boolean).join("\n");
    throw new Error(
      `${command} failed with exit ${result.status}${
        detail ? `:\n${detail}` : ""
      }`,
    );
  }
  return result.stdout ?? "";
}

function parseSecurityKeychains(output) {
  return output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => line.replace(/^"|"$/g, ""));
}

function cscLinkFilePath() {
  const link = process.env.CSC_LINK;
  if (!link) return null;
  if (link.startsWith("file://")) {
    return fileURLToPath(link);
  }
  if (link.startsWith("~/")) {
    return join(process.env.HOME ?? "", link.slice(2));
  }
  if (existsSync(link)) {
    return link;
  }
  return null;
}

function findDeveloperIdIdentity(keychainPath) {
  const args = ["find-identity", "-v", "-p", "codesigning"];
  if (keychainPath) args.push(keychainPath);
  const out = runQuiet("security", args);
  const match = out.match(/"(Developer ID Application: [^"]+)"/);
  return match?.[1] ?? null;
}

function stripDeveloperIdApplicationPrefix(identity) {
  return identity.replace(/^Developer ID Application:\s*/, "");
}

function restoreCodesignKeychains(originalKeychains, keychainPath) {
  try {
    runQuiet("security", ["list-keychains", "-d", "user", "-s", ...originalKeychains]);
  } catch {
    // Process exit cleanup must not mask the original build result.
  }
  try {
    runQuiet("security", ["delete-keychain", keychainPath]);
  } catch {
    // Best effort only; GitHub-hosted runners are disposable.
  }
}

function electronBuilderCli() {
  // Windows signing receives a self-contained, hoisted release-stage archive
  // instead of the workspace's pnpm symlink graph. Its signing job must not
  // install dependencies, so use the staged electron-builder toolchain there.
  const cli = signStageOnly && win
    ? join(stageDir, "node_modules", "electron-builder", "cli.js")
    : join(desktopRoot, "node_modules", "electron-builder", "cli.js");
  if (!existsSync(cli)) {
    throw new Error(
      `electron-builder CLI is missing at ${cli}; run \`pnpm install\` from the repo root first`,
    );
  }
  return cli;
}

function configureStagePackageManager() {
  // pnpm 12 deploy copies the workspace's packageManager into this manifest.
  // app-builder-lib 26.16.1 selects its collector from that field before
  // lockfiles or the process environment. The deploy stage is already installed:
  // npm list reads both pnpm's isolated tree and Windows' hoisted tree without
  // installing anything or running lifecycle scripts. Selecting npm here avoids
  // requiring pnpm/Corepack in the hermetic signing jobs (and their ambient
  // version/shims). npm ships with the Node runtime those jobs already use.
  // Do this only during preparation, before the signing input is archived.
  const npmVersion = runQuiet(process.platform === "win32" ? "npm.cmd" : "npm", ["--version"], {
    shell: process.platform === "win32",
  }).trim();
  if (!/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(npmVersion)) {
    throw new Error(`Cannot select the staged npm collector: unexpected npm version ${JSON.stringify(npmVersion)}`);
  }
  const manifestPath = join(stageDir, "package.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  manifest.packageManager = `npm@${npmVersion}`;
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
}

function findWindowsUnpackedDir(distDir) {
  const candidates = readdirSync(distDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && /^win(?:-.+)?-unpacked$/.test(entry.name))
    .map((entry) => join(distDir, entry.name))
    .sort();
  if (candidates.length === 0) {
    throw new Error(`No windows unpacked app directory found under ${distDir}`);
  }
  return candidates[0];
}

function assertWindowsReleaseInputs() {
  if (process.platform !== "win32") {
    throw new Error("Windows release packaging must run on Windows so native packaging is exercised.");
  }

  if (winPublish && !process.env.GH_TOKEN && !process.env.GITHUB_TOKEN) {
    throw new Error("--publish requires GH_TOKEN or GITHUB_TOKEN so electron-builder can upload artifacts.");
  }
}

// Azure Artifact Signing was originally named Trusted Signing. All four
// WIN_AZURE_SIGN_* values and all three AZURE_* service-principal credentials
// are required together. None means an intentional unsigned local build; any
// partial configuration is always an error.
function resolveWindowsAzureSigning() {
  const config = {
    WIN_AZURE_SIGN_PUBLISHER_NAME:
      process.env.WIN_AZURE_SIGN_PUBLISHER_NAME?.trim(),
    WIN_AZURE_SIGN_ENDPOINT: process.env.WIN_AZURE_SIGN_ENDPOINT?.trim(),
    WIN_AZURE_SIGN_ACCOUNT: process.env.WIN_AZURE_SIGN_ACCOUNT?.trim(),
    WIN_AZURE_SIGN_PROFILE: process.env.WIN_AZURE_SIGN_PROFILE?.trim(),
  };
  const missingConfig = Object.entries(config)
    .filter(([, value]) => !value)
    .map(([name]) => name);

  if (missingConfig.length === Object.keys(config).length) {
    return undefined;
  }
  if (missingConfig.length > 0) {
    throw new Error(
      `Windows signing is partially configured — missing: ${missingConfig.join(", ")}. ` +
        "Set all WIN_AZURE_SIGN_* values or none to build unsigned.",
    );
  }

  const missingCredentials = Object.entries({
    AZURE_TENANT_ID: process.env.AZURE_TENANT_ID?.trim(),
    AZURE_CLIENT_ID: process.env.AZURE_CLIENT_ID?.trim(),
    AZURE_CLIENT_SECRET: process.env.AZURE_CLIENT_SECRET?.trim(),
  })
    .filter(([, value]) => !value)
    .map(([name]) => name);
  if (missingCredentials.length > 0) {
    throw new Error(
      `Windows signing is configured but service-principal credentials are missing: ${missingCredentials.join(", ")}. ` +
        "Unset WIN_AZURE_SIGN_* to build unsigned instead.",
    );
  }

  return {
    publisherName: config.WIN_AZURE_SIGN_PUBLISHER_NAME,
    endpoint: config.WIN_AZURE_SIGN_ENDPOINT,
    accountName: config.WIN_AZURE_SIGN_ACCOUNT,
    profileName: config.WIN_AZURE_SIGN_PROFILE,
  };
}

// Decode CI-provided Apple API key (if present) to a real .p8 file.
function maybeDecodeAppleApiKey() {
  if (process.env.APPLE_API_KEY && existsSync(process.env.APPLE_API_KEY)) {
    return; // already a path; nothing to do
  }
  const base64 = process.env.APPLE_API_KEY_BASE64;
  if (!base64) {
    return; // not set; signing/notarize will fail later if it was needed
  }
  const keyId = process.env.APPLE_API_KEY_ID;
  if (!keyId) {
    throw new Error("APPLE_API_KEY_BASE64 is set but APPLE_API_KEY_ID is missing");
  }
  const target = join(tmpdir(), `AuthKey_${keyId}.p8`);
  writeFileSync(target, Buffer.from(base64, "base64"));
  chmodSync(target, 0o600);
  process.env.APPLE_API_KEY = target;
  console.log("  decoded APPLE_API_KEY_BASE64 -> temporary App Store Connect key file");
}

// Decode CI-provided signing certificate (if present) to a real .p12 file.
// electron-builder accepts base64 in CSC_LINK, but security import requires a
// file and must run before electron-builder creates its own temporary keychain.
function maybeDecodeCscLink() {
  const link = process.env.CSC_LINK;
  if (!link) return;
  if (
    link.startsWith("http://") ||
    link.startsWith("https://") ||
    link.startsWith("file://") ||
    link.startsWith("/") ||
    link.startsWith("~/") ||
    existsSync(link)
  ) {
    return;
  }
  if (!/^[A-Za-z0-9+/=\r\n]+$/.test(link)) {
    return;
  }
  const target = join(tmpdir(), "PwrGit_Developer_ID_Application.p12");
  writeFileSync(target, Buffer.from(link, "base64"));
  chmodSync(target, 0o600);
  process.env.CSC_LINK = target;
  console.log("  decoded CSC_LINK -> temporary Developer ID certificate file");
}

// electron-builder 26.15.x creates a random-password temporary keychain, then
// incorrectly supplies CSC_KEY_PASSWORD (the .p12 password) to
// set-key-partition-list. On macOS 26 this fails before codesign or
// notarization. Preload the certificate into our own generated-password
// keychain, select its identity, and keep the keychain first in the user list.
function maybePrepareCodesignKeychain() {
  if (process.platform !== "darwin") return false;
  if (!process.env.CSC_LINK) return false;
  const certificatePath = cscLinkFilePath();
  if (certificatePath === null) {
    return false;
  }

  const keychainPath = join(
    tmpdir(),
    `pwrgit-codesign-${process.pid}-${Date.now()}.keychain-db`,
  );
  const keychainPassword = `pwrgit-${process.pid}-${Date.now()}`;
  const originalKeychains = parseSecurityKeychains(
    runQuiet("security", ["list-keychains", "-d", "user"]),
  );

  runQuiet("security", ["create-keychain", "-p", keychainPassword, keychainPath]);
  // Setup can throw after importing private keys or changing the search list.
  // Register exit cleanup as soon as the keychain exists, before either step.
  codesignKeychainCleanup = () => restoreCodesignKeychains(originalKeychains, keychainPath);
  process.once("exit", () => {
    if (codesignKeychainCleanup !== null) {
      codesignKeychainCleanup();
      codesignKeychainCleanup = null;
    }
  });
  runQuiet("security", ["set-keychain-settings", "-lut", "21600", keychainPath]);
  runQuiet("security", ["unlock-keychain", "-p", keychainPassword, keychainPath]);
  runQuiet("security", [
    "import",
    certificatePath,
    "-k",
    keychainPath,
    "-P",
    process.env.CSC_KEY_PASSWORD ?? "",
    "-T",
    "/usr/bin/codesign",
    "-T",
    "/usr/bin/security",
    "-T",
    "/usr/bin/productbuild",
  ]);
  runQuiet("security", [
    "set-key-partition-list",
    "-S",
    "apple-tool:,apple:,codesign:",
    "-s",
    "-k",
    keychainPassword,
    keychainPath,
  ]);
  runQuiet("security", [
    "list-keychains",
    "-d",
    "user",
    "-s",
    keychainPath,
    ...originalKeychains,
  ]);

  const identity = findDeveloperIdIdentity(keychainPath);
  if (identity === null) {
    throw new Error(
      `imported ${pathToFileURL(certificatePath).href} into ${keychainPath}, ` +
        "but no Developer ID Application identity was found",
    );
  }

  // Do not set CSC_KEYCHAIN: electron-builder treats that as its own keychain
  // and repeats its broken set-key-partition-list call using CSC_KEY_PASSWORD.
  // Keep ours first in the user search list, set CSC_NAME, and remove the
  // import credentials before electron-builder can create another keychain.
  process.env.CSC_NAME ??= stripDeveloperIdApplicationPrefix(identity);
  console.log(`  imported CSC_LINK into temporary keychain for ${identity}`);
  return true;
}

if (!signStageOnly) {
  // 1. Cheap policy checks before doing expensive release work.
  //
  // The maturity check re-applies `minimumReleaseAge` to the lockfile the same
  // way step 3's `pnpm deploy` will. It is redundant with `pnpm lint` on a
  // healthy branch and takes about a second — but a release cut from a lockfile
  // carrying a too-young dependency otherwise runs licenses, a full
  // electron-vite build, and only then fails in the deploy, naming a constraint
  // rather than what to do about it.
  step("dependency maturity check");
  runChecked("pnpm", ["deps:maturity"], { cwd: repoRoot });

  step("license notices check");
  runChecked("pnpm", ["licenses:check"], { cwd: repoRoot });

  // 2. Build (electron-vite -> apps/desktop/out/).
  step("electron-vite build");
  runChecked("pnpm", ["--filter", "@pwrgit/desktop", "build"], { cwd: repoRoot });
  step("native MCP relay (universal on macOS)");
  runChecked("pnpm", ["--filter", "@pwrgit/desktop", "build:native", "--universal"], { cwd: repoRoot });

  // 3. Materialize the release stage. Windows must include electron-builder in
  // the staged tree: its protected signing job receives only this tree, and
  // Windows tar follows pnpm's workspace junctions when workspace node_modules
  // are archived. A hoisted deploy avoids that junction graph while leaving
  // package-manager work outside the credential boundary.
  const deployArgs = [
    "deploy",
    "--filter",
    "@pwrgit/desktop",
    "--legacy",
    // This filtered graph omits the root-only dependency-cruiser patch.
    "--config.allowUnusedPatches=true",
  ];
  if (win) {
    deployArgs.push("--config.node-linker=hoisted");
  } else {
    deployArgs.push("--prod");
  }
  deployArgs.push(stageDir);
  step(`pnpm ${win ? "deploy (hoisted)" : "deploy --prod"} -> release-stage`);
  if (existsSync(stageDir)) {
    rmSync(stageDir, { recursive: true, force: true });
  }
  mkdirSync(stageDir, { recursive: true });
  runChecked("pnpm", deployArgs, { cwd: repoRoot });

  if (!linux) configureStagePackageManager();

  // 4. Copy the build output, notices, changelog, and electron-builder inputs into the
  //    stage so electron-builder finds them at well-known paths. pnpm deploy
  //    copies the package source tree (including out/ if it exists) into the
  //    stage; remove stale copies before our controlled cp to avoid nesting.
  step("seed stage with build output + builder inputs");
  for (const dir of ["out", "build", "resources"]) {
    const target = join(stageDir, dir);
    if (existsSync(target)) {
      rmSync(target, { recursive: true, force: true });
    }
    cpSync(join(desktopRoot, dir), target, { recursive: true });
  }
  copyFileSync(
    join(desktopRoot, "electron-builder.yml"),
    join(stageDir, "electron-builder.yml"),
  );
  copyFileSync(join(desktopRoot, "custom-git-runtime.json"), join(stageDir, "custom-git-runtime.json"));
  for (const file of ["LICENSE", "THIRD_PARTY_LICENSES", "CHANGELOG.md"]) {
    copyFileSync(join(repoRoot, file), join(stageDir, file));
  }

  if (prepareOnly) {
    step("prepared release-stage");
    console.log(`  stage: ${stageDir}`);
    process.exit(0);
  }
} else if (!existsSync(stageDir)) {
  throw new Error(`release-stage is missing at ${stageDir}`);
}

// Linux publication goes through the same all-platform publication gate.
if (linux) {
  packageLinux({ stageDir, desktopRoot, builderCli: electronBuilderCli(), runChecked });
  process.exit(0);
}

// 5. electron-builder.
const builderArgs = [];
if (win) {
  assertWindowsReleaseInputs();
  const azureSign = resolveWindowsAzureSigning();
  // The partial-config guard cannot catch a job that never joined the
  // windows-signing environment: every value is empty, indistinguishable from
  // an intentional unsigned local build. Release CI passes --require-signing
  // so that case fails instead of quietly publishing an unsigned installer.
  if (requireSigning && !azureSign) {
    throw new Error(
      "--require-signing was passed but no Windows signing configuration is present. " +
        "Check that the job declares `environment: windows-signing`.",
    );
  }
  step(
    `electron-builder --win nsis --x64 (${
      azureSign ? "Azure Artifact Signing" : "UNSIGNED"
    }, ${
      winPublish ? "publish" : "no publish"
    })`,
  );
  builderArgs.push("--win", "nsis", "--x64");
  builderArgs.push(winPublish ? "--publish" : "--publish=never", winPublish ? "always" : "");
  if (azureSign) {
    builderArgs.push(
      `--config.win.azureSignOptions.publisherName=${azureSign.publisherName}`,
      `--config.win.azureSignOptions.endpoint=${azureSign.endpoint}`,
      `--config.win.azureSignOptions.codeSigningAccountName=${azureSign.accountName}`,
      `--config.win.azureSignOptions.certificateProfileName=${azureSign.profileName}`,
    );
  }
} else {
  step(`electron-builder --mac (${macArch ?? "universal + arm64"}, ${dryrun ? "ad-hoc signed" : "signed"})`);
  maybeDecodeAppleApiKey();
  if (!dryrun) {
    maybeDecodeCscLink();
    if (maybePrepareCodesignKeychain()) {
      delete process.env.CSC_LINK;
      delete process.env.CSC_KEY_PASSWORD;
      console.log("  using preloaded Developer ID keychain for electron-builder signing");
    }
  }
  builderArgs.push("--mac");
  if (macArch) builderArgs.push("dmg", "zip", `--${macArch}`);
  if (dryrun) {
    // Use ad-hoc signing (identity=-) instead of no signing (identity=null).
    // electron-builder modifies the Electron binary to set fuses, which
    // invalidates its original code signature. Without re-signing, macOS
    // kills the app with SIGKILL (Code Signature Invalid) on launch.
    // Hardened-runtime library validation rejects an ad-hoc signed Electron
    // Framework because neither it nor the main executable has a Developer ID
    // Team ID. Disable hardened runtime only for this disposable dry-run app;
    // signed release builds retain the electron-builder.yml setting.
    builderArgs.push(
      "--config.mac.identity=-",
      "--config.mac.notarize=false",
      "--config.mac.hardenedRuntime=false",
    );
  }
  builderArgs.push(publish ? "--publish" : "--publish=never", publish ? "always" : "");
}
const cleanedArgs = builderArgs.filter((arg) => arg !== "");
// A signing-stage retry must not upload artifacts left by a previous build.
if (!win) rmSync(join(stageDir, "dist"), { recursive: true, force: true });
runChecked("node", [electronBuilderCli(), ...cleanedArgs], { cwd: stageDir });

// 6. Post-build checks — fail loudly if forbidden files leaked into the asar
//    or a native payload came out single-arch.
const dist = join(stageDir, "dist");

if (win) {
  const builtApp = findWindowsUnpackedDir(dist);

  step("verify packaged asar contents");
  runChecked(
    "node",
    [join(desktopRoot, "scripts", "verify-asar-contents.mjs"), builtApp],
    { env: { PWRGIT_ASAR_MODULE_ROOT: stageDir } },
  );

  step("verify embedded Git runtime notices");
  runChecked(
    "node",
    [join(desktopRoot, "scripts", "verify-embedded-git-notices.mjs"), builtApp],
    { env: { PWRGIT_NOTICE_SOURCE_ROOT: stageDir } },
  );

  const nativeRelay = join(builtApp, "resources", "pwrgit-mcp.exe");
  if (!existsSync(nativeRelay)) throw new Error("Packaged native MCP relay is missing");
  if (requireSigning) {
    // Stay in the pipeline's PowerShell 7 host. Through an intermediate Node
    // process, legacy powershell inherits PS7 module paths and can fail to
    // autoload Microsoft.PowerShell.Security before inspecting the signature.
    // Transport the path as data, never as interpolated PowerShell source.
    runChecked("pwsh", ["-NoProfile", "-NonInteractive", "-Command", [
      "$ErrorActionPreference = 'Stop'",
      "$s = Get-AuthenticodeSignature -LiteralPath $env:PWRGIT_NATIVE_RELAY_PATH -ErrorAction Stop",
      "if ($null -eq $s -or $s.Status -ne 'Valid') { throw \"MCP relay Authenticode verification failed: $($s.Status)\" }",
    ].join("; ")], { env: { PWRGIT_NATIVE_RELAY_PATH: nativeRelay } });
  }

  step("verify installer artifact + write checksums");
  const checksumPath = writeWindowsChecksums(dist);
  console.log(`  checksum: ${checksumPath}`);

  step("done");
  console.log(`  artifacts: ${dist}`);
  process.exit(0);
}

for (const arch of macArch ? [macArch] : MAC_ARCHITECTURES) {
  const builtApp = join(dist, `mac-${arch}`, "PwrGit.app");

  step(`verify ${arch} binary slices`);
  const requiredMachO = [
    join(builtApp, "Contents", "MacOS", "PwrGit"),
    join(builtApp, "Contents", "Frameworks", "Electron Framework.framework", "Versions", "A", "Electron Framework"),
    join(
      builtApp,
      "Contents",
      "Resources",
      "app.asar.unpacked",
      "node_modules",
      "better-sqlite3",
      "build",
      "Release",
      "better_sqlite3.node",
    ),
  ];
  for (const binary of requiredMachO) {
    const actual = runQuiet("lipo", [binary, "-archs"]).trim().split(/\s+/).sort();
    const expected = arch === "universal" ? ["arm64", "x86_64"] : ["arm64"];
    if (JSON.stringify(actual) !== JSON.stringify(expected)) {
      throw new Error(`Wrong slices in ${binary}: ${actual.join(", ")}; expected ${expected.join(", ")}`);
    }
  }

  const relay = join(builtApp, "Contents", "Resources", "pwrgit-mcp");
  const relayArchitectures = runQuiet("lipo", [relay, "-archs"]).trim().split(/\s+/).sort();
  if (JSON.stringify(relayArchitectures) !== JSON.stringify(["arm64", "x86_64"])) throw new Error("Native MCP relay must be universal");
  runChecked("codesign", ["--verify", "--strict", relay]);

  step("verify packaged asar contents");
  runChecked("node", [join(desktopRoot, "scripts", "verify-asar-contents.mjs"), builtApp]);

  step("verify embedded Git runtime notices");
  runChecked("node", [join(desktopRoot, "scripts", "verify-embedded-git-notices.mjs"), builtApp]);
}

if (!macArch) {
  step("write architecture-aware macOS update metadata and stable download aliases");
  writeMacReleaseArtifacts(dist, JSON.parse(readFileSync(join(stageDir, "package.json"), "utf8")).version);
}

step("done");
console.log(`  artifacts: ${dist}`);
