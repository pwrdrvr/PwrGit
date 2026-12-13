# Desktop Release Runbook

PwrGit publishes desktop releases through
[`.github/workflows/release.yml`](../.github/workflows/release.yml). The guarded
CI path is the canonical release path.

## Published targets

| Platform | Release output | Update behavior |
|---|---|---|
| macOS | Signed and notarized universal DMG and updater ZIP | In-app updates from GitHub Releases |
| Windows | Azure-signed x64 NSIS installer | In-app updates from GitHub Releases |
| Linux | DEB, RPM, pacman, tar.gz for x64 and arm64 | Native packages check/download automatically; explicit authorized Restart installs. Archives require manual replacement. |

Linux publication begins with the first tag built by the native packaging workflow.
Existing releases through v0.29.0 contain no Linux download. Do not link to a Linux
asset until it appears in a successfully validated GitHub Release.

## Protected environments

The repository has two reviewed GitHub Environments, each restricted to `v*`
tags:

- `apple-signing` secrets: `CSC_LINK`, `CSC_KEY_PASSWORD`,
  `APPLE_API_KEY_BASE64`, `APPLE_API_KEY_ID`, and `APPLE_API_ISSUER`.
- `windows-signing` variables: `WIN_AZURE_SIGN_PUBLISHER_NAME`,
  `WIN_AZURE_SIGN_ENDPOINT`, `WIN_AZURE_SIGN_ACCOUNT`, and
  `WIN_AZURE_SIGN_PROFILE`; secrets: `AZURE_TENANT_ID`, `AZURE_CLIENT_ID`, and
  `AZURE_CLIENT_SECRET`.

Optional repository secret `RELEASES_PAT` replaces the workflow token when
publishing assets. Never place signing material in the repository or a
workflow artifact.

The macOS and Windows prepare jobs run without signing credentials. Each
protected job verifies a SHA-256 archive prepared by the unprivileged job and
does not check out source or install dependencies after credentials become
available.

Preparation stamps the macOS and Windows deploy stage's `packageManager` as
`npm@<preparation npm version>` so electron-builder uses its npm collector.
`npm list` inspects the already installed production tree without installing
dependencies or running lifecycle scripts; npm comes with the signing runner's
Node runtime. Signing does not require pnpm or Corepack. The workspace stays
on pnpm, and native Linux packaging keeps its existing pnpm collector.

## Branch lifecycle

`main` owns the active `N.N` train through alpha, beta, first stable, and
follow-up `N.N.P` releases. Promoting a beta to stable is a metadata commit and
tag on `main`, not a reason to create `releases/N.N`.

Cut `releases/N.N` only after the product owner explicitly decides to begin the
next major or minor train on `main`. Choose the current appropriate `main`
commit as the maintenance branch point; it may intentionally contain
post-release fixes or enhancements rather than match the first stable tag. Then
bump `main` to the next alpha train. After the cut, prepare `N.N` maintenance
candidates and patches from `releases/N.N`, while `main` carries the next train.

Use `N.N.P-prerelease.M` for Stable maintenance candidates after the cut. A
Stable `-prerelease.M` candidate is also valid on `main` while its `N.N` train
is still active there. Once that train moves to `releases/N.N`, only that branch
may publish its `N.N.P-prerelease.M` candidates; the next `main` train uses
`-alpha` and `-beta`. Those suffixes share one Beta feed, where a higher-SemVer
next-train candidate would otherwise hide the maintenance candidate.

Both branches may later publish suffix-free stable releases: for example,
`v1.0.1` from `releases/1.0` and `v2.0.0` from `main`. That does not make
GitHub's `Latest` flag branch-specific: its `/releases/latest` URL names one
repository-wide release. The current updater also selects one highest stable
release globally and cannot yet keep a user on a major/minor train; a user
needing a maintenance-line update installs it manually until train pinning is
implemented.

## Prepare and tag

Choose `<release-branch>` from the lifecycle above: `main` while its `N.N`
train is active, or `releases/N.N` for that train after an owner-directed cut.
Release from that branch with a clean tracked worktree. The desktop version in
`apps/desktop/package.json`, the `vX.Y.Z` tag, and a matching `CHANGELOG.md`
heading must agree.

```bash
git fetch origin <release-branch> --tags
pnpm distribution:audit --output <ignored-directory>/distribution-audit.json
RELEASE_TAG=vX.Y.Z pnpm release:check
```

Before the metadata-only commit, require the latest release-branch `CI` run
(push, or manual branch dispatch on a maintenance branch) for the exact
fetched release-branch source SHA to be completed successfully. Retain that SHA,
run URL and conclusion, plus successful native transport CI for the same SHA.
An older green main run or a PR run does not validate a newer source commit.
Wait for pending CI; stop on failed, cancelled, missing or unexpectedly skipped
CI. Do not duplicate install, lint/typecheck, Rust checks, native builds, tests
or production builds locally as release prerequisites.

Commit the version and changelog together in an SSH-signed checkpoint and push
it directly, without force, to `<release-branch>` (`main` for the active train).
This is the maintainer-authorized default: do not create a routine release
metadata PR and spend another PR CI run before the guarded release workflow.
A scoped success permits landing the metadata. Tagging requires a completed
full product run. A version/changelog-only checkpoint may reuse that evidence
from its direct parent. On main, these edits do not trigger a product build.
If the parent has no full CI evidence, dispatch full CI explicitly before tagging.

Fetch immediately before pushing. If the remote advanced beyond the validated
base, integrate and review the concurrent changes and require successful CI for
the new exact source SHA;
never overwrite them. Use a template-based metadata PR only if branch protection
rejects direct push, then wait for required checks and squash merge. A
non-fast-forward rejection is a sync/validation issue, not a reason to force-push.

After landing, fetch again, identify the actual remote commit, and verify its
tree matches the intended metadata-only checkpoint on the CI-validated source.
Review newly landed changes and require their exact-source CI before selecting
the release commit. Check out the landed SHA and rerun the metadata check.
Before creating the signed annotated tag, verify the full run and retain its
URL and SHA alongside the native transport evidence.

```bash
node scripts/release/check-full-ci.mjs <release-branch> <run-id>
```

The verifier checks the exact branch and commit, successful full-selection
step and product gates. If no eligible run has full evidence, use
`gh workflow run ci.yml --ref <release-branch>`, wait for completion, and
verify the run before tagging. Pushing the tag starts the release workflow.
Manual release dispatch requires a tag that already exists in the repository.

Every workflow-created release starts as a GitHub Pre-release. Promotion to
Latest is a separate maintainer action after verification; only suffix-free
stable tags may be promoted.

## CI flow

`release.yml` reuses the existing package-distribution workflow in read-only mode
before preparation and after GitHub publication. Retain both stage audit artifacts.
A preflight blocker stops preparation; a post-publication blocker needs an owned
follow-up, not republishing. Signing and publication keep their existing credentials.

1. The macOS prepare job checks metadata and license notices, builds the app
   and universal MCP helper once, and creates the deploy stage. It opens a
   visible profile window with Agent Access enabled and a retained v0.61.3
   policy, and checks that an unreadable policy leaves the desktop usable and
   reports a policy error. Two macOS unit shards restore the prepared helper.
   They run the full suite with actool 26 required, and one runs the typecheck.
2. After both shards pass, the `apple-signing` jobs verify the same archive
   digest and sign, notarize, and verify universal and arm64 on separate runners.
   The archive includes the production stage and the installed dependency trees
   of electron-builder and the ASAR verifier. The packaging hook supplies the
   pinned POSIX Git runtime. Older manual dispatch tags retain their combined
   signing job and original toolchain. The signed targets are retained for
   30 days so the publisher can also use them on a failed-job rerun.
3. Linux builds on native Ubuntu x64 and arm64 runners. Each format gets a
   separate electron-builder pass so its `resources/package-type` marker is
   correct and archives have none. Package validation checks package metadata,
   unpacked payloads, ELF architecture, notices and updater configuration. The
   installed DEB launches under Xvfb with the sandbox enabled, exercises
   SQLite-backed profile reads and bundled Git/LFS, then quits normally. It
   runs with both fresh data and retained Agent Access settings from v0.61.3.
4. Windows prepares a self-contained x64 stage without credentials.
5. `windows-signing` uses Azure Artifact Signing during NSIS packaging and
   verifies Authenticode on both the app executable and installer, then copies
   the verified installer to the stable `PwrGit.Setup.exe` alias.
6. Once the platform jobs finish, the publisher downloads the verified macOS
   targets, writes the updater manifest and stable DMG aliases, and retains
   the complete macOS directory for 90 days for recovery and Homebrew. The
   manifest uses the source commit date so a retry produces identical bytes.
   On a retry, the publisher downloads any existing recovery bundle from the
   same run and compares every file with the assembled assets. A mismatch
   stops publication and preserves the original bundle for inspection.
   If Windows or Linux failed, the job stops after retaining the macOS assets.
   With all gates passed, it creates a draft with changelog-derived notes and
   publishes from the same local directory. It uploads the signed
   assets, checks their digests and the complete inventory, and publishes one
   GitHub Pre-release. A retry resumes a matching draft without replacing
   already verified assets.

Manual dispatches of tags before v0.62.0 skip the retained Agent Access smoke
tests because those source trees predate the fixture. The fresh installed DEB
smoke test still runs.

## Recover a failed publication

For a run whose platform jobs succeeded but publication failed, inspect the
run logs and artifact retention dates. Confirm the tag still points to the
run's head commit, all guarded platform jobs succeeded, and no release exists
or any existing release is a matching draft. Do not delete or move the tag.
After the publication fix lands on `main`, use the already signed artifacts
from that run while all required artifacts are available. The Linux package
artifacts expire after seven days:

```bash
gh run view <run-id> --repo pwrdrvr/PwrGit --json headSha,jobs
git ls-remote --tags origin 'vX.Y.Z*'
gh release view vX.Y.Z --repo pwrdrvr/PwrGit
recovery_dir="$(mktemp -d)"
git worktree add --detach "$recovery_dir/tag" vX.Y.Z
gh run download <run-id> --repo pwrdrvr/PwrGit \
  --name desktop-release-macos-artifacts --dir "$recovery_dir/mac"
gh run download <run-id> --repo pwrdrvr/PwrGit \
  --name windows-installer --dir "$recovery_dir/windows"
gh run download <run-id> --repo pwrdrvr/PwrGit \
  --name desktop-release-linux-x64 --dir "$recovery_dir/linux"
gh run download <run-id> --repo pwrdrvr/PwrGit \
  --name desktop-release-linux-arm64 --dir "$recovery_dir/linux"
mv "$recovery_dir/windows/SHA256SUMS" \
  "$recovery_dir/windows/PwrGit-windows-SHA256SUMS"
node "$recovery_dir/tag/scripts/check-desktop-release-metadata.mjs" \
  --tag vX.Y.Z --notes-file "$recovery_dir/notes.md"
node scripts/publish-desktop-release.mjs vX.Y.Z \
  "$recovery_dir/mac" "$recovery_dir/windows" "$recovery_dir/linux" "$recovery_dir/notes.md"
```

The `release view` command reports not found when there is no release; inspect
any release it does find before proceeding. Run the final command only after
checking the tag and run results. The publisher checks every local and remote
asset digest, notes, and Pre-release flag before it exposes the release. Verify
the completed release using the checks below. Remove the temporary worktree
with `git worktree remove "$recovery_dir/tag"` after recovery; the downloaded
artifacts can then be removed. Re-running the old failed job repeats its old
publication code. A manual dispatch from `main` cannot pass the signing
environments' `v*` tag restrictions.

For an opt-in Windows signing smoke test on a same-repository PR, apply the
`ci:windows-signing` label. That path uploads a short-lived workflow artifact
and never creates a GitHub Release.

## Verify before promotion

The release workflow must finish successfully, including the publication job.
Then confirm that the release body is non-empty and that the assets include:

- `PwrGit-<version>-universal.dmg` and the stable `PwrGit.dmg` alias;
- `PwrGit-<version>-arm64.dmg` and the stable `PwrGit-arm64.dmg` alias;
- `PwrGit-<version>-universal-mac.zip` and `PwrGit-<version>-arm64-mac.zip`,
  their blockmaps, and `latest-mac.yml` listing both ZIPs with universal in the
  legacy top-level `path`/`sha512`;
- `PwrGit-<version>-windows-x64-setup.exe`, its blockmap, `latest.yml`, and
  `PwrGit-windows-SHA256SUMS`;
- the stable `PwrGit.Setup.exe` alias, a byte-for-byte copy of that installer.
  It is deliberately absent from `PwrGit-windows-SHA256SUMS` — the same bytes
  under a second name state no new fact, and one build listed twice reads like
  two builds. Check it against the versioned installer's recorded digest:

  ```bash
  shasum -a 256 PwrGit.Setup.exe
  grep -- -setup.exe PwrGit-windows-SHA256SUMS
  ```

- Linux packages and aliases for each x64/arm64 format, `latest-linux.yml`
  (x64), `latest-linux-arm64.yml`, and `PwrGit-linux-<arch>-SHA256SUMS`.
  DEB versioned names use amd64/arm64, RPM uses x86_64/aarch64, pacman uses
  x64/aarch64, and tar.gz uses x64/arm64. Stable aliases always use x64/arm64.
  Each manifest contains only its architecture's DEB, RPM and pacman packages;
  its size and SHA-512 values are computed from the final package bytes.
  SHA-256 manifests include versioned packages and their byte-identical aliases.

```bash
gh run list --workflow release.yml --limit 10
gh release view vX.Y.Z --repo pwrdrvr/PwrGit
```

Smoke-test installation and launch on macOS, Windows and Linux before promotion. Then:

```bash
gh release edit vX.Y.Z --repo pwrdrvr/PwrGit --latest --prerelease=false
```

Before preparing every release, run `pnpm distribution:audit` and record remote
Winget/Homebrew versions and pending submissions. After stable promotion, dispatch
`package-distribution.yml`. Its Homebrew job dispatches the tap publisher, waits
for tap `main` to reach the target, and reports a direct run link if it fails;
routine Homebrew bumps require no PR approval or merge. Submit Winget updates
and validate install, upgrade and client publication using [the distribution runbook](package-manager-distribution.md).
Rerun and retain the remote audit after every publication; prereleases leave
both channels on Stable Latest. `package-distribution.yml -f audit_only=true`
verifies organization-token public reads without downloading/installing or
dispatching the tap publisher. Require complete searches and keep throttling
or incomplete results as owned blockers. Pending review or index/cache
propagation must retain its URL, owner and next action and must not be called live.

`releases/latest/download/` resolves only for the release marked Latest, so the
stable aliases start working at this step and not before. After promoting the
first release that carries `PwrGit.Setup.exe`, point README.md's Windows
download chip at
`https://github.com/pwrdrvr/PwrGit/releases/latest/download/PwrGit.Setup.exe`
and drop the sentence sending readers to pick the asset out of the releases
page. Confirm the URL downloads the installer first: a chip that 404s is worse
than one that opens the releases page.

Do not create a partial release by hand while a signing approval or platform
job is still pending.

## Local packaging

Use local packaging only for a smoke test or when CI is unavailable:

```bash
pnpm --filter @pwrgit/desktop package:dryrun
```

Packaging the mac app needs an Xcode 26 or newer selected (`xcode-select -p`,
or export `DEVELOPER_DIR`): electron-builder compiles `build/icon.icon` with
`actool` and refuses older versions — see `apps/desktop/AGENTS.md` "macOS app
icon".

That command makes a locally ad-hoc-signed macOS package, not a Developer
ID-signed release, and does not publish it. Release publication remains a
guarded CI operation.

For non-dry-run macOS signing, `release.mjs` decodes a base64 `CSC_LINK` when
needed and imports the supplied Developer ID certificate into a temporary keychain
even when other signing identities are already installed. An empty or unset
`CSC_KEY_PASSWORD` is supported for passwordless certificates. The temporary
keychain uses its own generated password. It makes that keychain first in the user search
list, sets `CSC_NAME`, and removes `CSC_LINK` and `CSC_KEY_PASSWORD` before
starting electron-builder. This avoids electron-builder 26.15.x applying the
`.p12` password to its generated keychain on macOS 26. The script restores the
previous keychain list and deletes the temporary keychain when packaging exits,
including when certificate import or subsequent keychain setup fails.
`package:dryrun` does not import a certificate or alter keychains.

## Architecture upgrade verification

Both apps retain the same bundle identity, signing identity and user-data
location. An existing universal app updates to arm64 on Apple Silicon,
including when running under Rosetta; Intel continues to receive universal.
A same-version installation needs a manual DMG replacement to change its
architecture. Choosing the universal DMG on Apple Silicon does not pin future
updates to universal. A later universal-only release remains a valid fallback.

Before promotion, smoke-test a signed older-to-newer update on Intel, native
Apple Silicon and Rosetta. Verify launch, SQLite, embedded Git and retained
settings. Test both full downloads and fallback when a previous arm64 blockmap
is absent. Local dry-run builds validate packaging and architecture selection,
but do not prove Developer ID signing, notarization or Squirrel replacement.

Publish macOS only through `release.yml`; the direct macOS release command
fails before building. The workflow waits until both apps and the combined
metadata have been verified before its existing all-platform publication gate.

## Linux updates and manual installation

Native packages use the pinned electron-updater backend selected by
`resources/package-type`. Ordinary quit never installs a Linux update. Restart
asks for administrator authorization while services are still running. Failed
or canceled authorization preserves the downloaded offer and permits retry.
After success the updater arms relaunch, PwrGit completes its bounded shutdown
drain, and quit resumes. RPM/pacman payload extraction is validated on Ubuntu;
their native desktop authorization and upgrade paths still require distro smoke
checks before promotion. CI installs, launches and removes the DEB on both CPUs.

Help → Check for Updates errors and Settings → Updates expose persistent,
copyable terminal instructions. When a selected tag is known, the command uses
its immutable package URL. A failed release-list read falls back to the latest
stable alias and labels that choice explicitly. For an archive, download the
matching tar.gz from the release page, close PwrGit and replace the extracted
directory. Native packages are recommended for subsequent in-app updates.

Local packaging on a matching native Linux host:

```bash
source ~/.nvm/nvm.sh
nvm use
pnpm install --frozen-lockfile
pnpm --filter @pwrgit/desktop package:linux
version=$(node -p "require('./apps/desktop/package.json').version")
node apps/desktop/scripts/verify-linux-packages.mjs apps/desktop/release-stage/dist "$version"
```

AppImage is not a target. PwrGit has no approval for the additional AppImage
runtime licensing/source obligations; approvals in another product do not apply.
Linux prunes the unused Git Credential Manager/.NET UI runtime, as macOS does.
Git and Git LFS retain PwrGit's existing runtime notices and source pointers.
No new shipped npm dependency or license-policy exception is needed here.
