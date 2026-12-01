[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)]
  [string]$ArchivePath
)

$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"

# Git for Windows' tar follows pnpm workspace junctions. The Windows release
# stage is deliberately hoisted so this virtual-root directory must not exist;
# otherwise archiving can recurse back into the workspace indefinitely.
$workspaceLinkRoot = "apps/desktop/release-stage/node_modules/.pnpm/node_modules"
if (Test-Path -LiteralPath $workspaceLinkRoot) {
  throw "Windows release-stage must not contain $workspaceLinkRoot; archive only the hoisted signing input."
}

$archiveInputs = @(
  "apps/desktop/release-stage",
  "apps/desktop/scripts/release.mjs",
  "apps/desktop/scripts/package-linux.mjs",
  "apps/desktop/scripts/linux-release-artifacts.mjs",
  "apps/desktop/scripts/afterpack-macos-uuid.mjs",
  "apps/desktop/scripts/macos-executable-uuid.mjs",
  "apps/desktop/scripts/mac-release-artifacts.mjs",
  "apps/desktop/scripts/windows-release-artifacts.mjs",
  "apps/desktop/scripts/verify-asar-contents.mjs",
  "apps/desktop/scripts/packaged-html-rules.mjs",
  "apps/desktop/scripts/verify-embedded-git-notices.mjs",
  "apps/desktop/scripts/stage-runtime.mjs",
  "apps/desktop/custom-git-runtime.json",
  # Imported by windows-release-artifacts.mjs for its CLI guard.
  "scripts/lib/cli-entrypoint.mjs",
  "scripts/release/install-trusted-signing.ps1"
)
foreach ($archiveInput in $archiveInputs) {
  if (-not (Test-Path -LiteralPath $archiveInput)) {
    throw "Required Windows signing input is missing: $archiveInput"
  }
}

# beforePack selects win32-x64. Keep the installed Windows Dugite runtime.
$excludeInputs = @(
  "--exclude", "apps/desktop/release-stage/src",
  "--exclude", "apps/desktop/release-stage/e2e",
  "--exclude", "apps/desktop/release-stage/test-support",
  "--exclude", "*/better-sqlite3/prebuilds/darwin*",
  "--exclude", "*/better-sqlite3/prebuilds/linux*",
  "--exclude", "*/better-sqlite3/prebuilds/win32-arm64.node"
)
& tar.exe -czf $ArchivePath @excludeInputs @archiveInputs
if ($LASTEXITCODE -ne 0) {
  throw "Failed to archive Windows signing input (exit code $LASTEXITCODE)."
}
