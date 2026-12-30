# Changelog

## v0.86.1 - 2026-12-30

- Pull and Sync Fork - Stop before auto-stashing unresolved conflicts and explain what to resolve before retrying.
- Changes - Preview and confirm recovery when changes from a Pull stash are already committed. Restore only verified files from HEAD while keeping the recovery stash and any later edits.

## v0.86.0 - 2026-12-29

- Pull - See which branch and remote lost the upstream. Switch back to the default branch from the checkout header or the failed Pull notice.
- Dialogs - Keep keyboard shortcuts and Escape with the active dialog. Keep focus in the dialog as its contents change and prevent late results from replacing a newer selection.
- Workspace - Shorter labels and steadier layouts across the sidebar, graph, diff, and Settings. Buttons keep their width while they work.
- Setup and Contributions - Show when repository scanning is still running, keep charts steady during refresh, and keep automatic updates stopped after you choose Stop or Clear.
- Desktop - Updated Electron to 44.13.3.

## v0.85.0 - 2026-12-26

- CPU diagnostics - Limit memory use when a recording stalls and resume sampling when writes recover. Changing trigger rules keeps the next sample on schedule.
- Diagnostics - Recreate deleted output folders on the next write and rotate long-running monitor logs while preserving saved profiles, heap snapshots, and traces.

## v0.84.0 - 2026-12-22

- Remote branches - Use Check remotes to find branches that were just pushed. Fetch the branch you need from the branch switcher, the Branches and Remotes tabs, or the command palette for the focused repository.
- Sync - Fetch branches for your open pull requests during targeted sync, even when you have no local checkout of those branches.
- Sidebar - Skip the repository name tooltip when the Project card has room to open.
- Desktop - Updated Electron to 44.12.2 and Dugite to 3.3.4.

## v0.83.0 - 2026-12-20

- Repositories - Keep the Project card beside the sidebar so it leaves repository rows visible. Move the pointer into the card without losing it or opening another.
- Desktop - Keep tooltips closed when you return to the window, and keep them clear of the title bar controls.

## v0.82.0 - 2026-12-19

- Repositories - See a project's branch, remotes, and duplicate checkouts in the Project card. Review a consolidation plan and combine duplicate checkouts into one while keeping linked worktree folders in place.
- Remotes - Set up mirrors to keep a project's default branch in sync across remotes.
- Agent Access - With permission, agents can find duplicate checkouts, review and apply consolidation plans, and manage repository remotes.
- Clone - Open forge settings from the search scope menu and check your sign-in when a repository can't be found.
- Sync - See whether Pull moved the branch and what triggered a sync. The Logs window keeps live entries visible while history loads, and bulk Fetch reuses more of its Git work.

## v0.81.0 - 2026-12-17

- Clone - Open search results directly on the forge and find your existing GitHub forks, including renamed forks and forks owned by organizations, from the result menu.
- Profiles - Use the website icon for your commit email domain as the default profile avatar. You can change it in the profile editor.
- Avatars - Load profile icons and GitHub avatars through the system proxy and bypass the HTTP cache when refreshing them.

## v0.80.0 - 2026-12-16

- Sync - Watch remote branches from the Watched tab to keep their latest fetched commits available offline, even without a checkout. Eligible clean worktrees can fast-forward automatically.
- Pull - Reduce Git launches and refresh only affected repositories and worktrees when pulling recent work or fast-forwarding locally.
- Agent Access - Restore the desktop MCP clone and fork tools and keep forge token links on the requested host.

## v0.79.0 - 2026-12-15

- Forks - New GitHub forks copy only the default branch by default. You can still choose to copy all branches.
- Pull - Fetch only the current branch’s configured upstream and reduce planning work when pulling across many repositories.
- Sync - Reduce background remote checks in large profiles and avoid starting SSH checks when hovering.
- Bulk sync - Show SSH failure details in Fetch and Pull results. Pull results omit worktrees with a detached HEAD from the skipped count.

## v0.78.0 - 2026-12-14

- Sync - Avoid redundant background fetches when profiles share a repository or a tracked branch no longer exists on the remote.
- Git remotes - Use Git’s configured SSH command and client when testing an SSH remote during recovery.

## v0.77.1 - 2026-12-14

- Forges - Add another GitHub account or switch the signed-in account on GitLab and GitCafe without signing out first.
- Clone - Review an unfamiliar SSH host key before cloning and trust it from the Clone dialog. If a trusted key changes, the dialog warns you and offers HTTPS where available.

## v0.77.0 - 2026-12-13

- Forges - Sign in to GitHub, GitLab, and GitCafe from Settings using your browser or a token. Credentials stay with the forge CLI.
- Git operations - Keep sanitized Git output available for failed pulls and activities that finish quickly.
- Linux windows - Use PwrGit’s title bar in auxiliary windows, including the Agent Access consent window.

## v0.76.1 - 2026-12-12

- Linux updates - Keep administrator authorization working after an in-app restart and report canceled or failed DEB installs accurately.
- Git remotes - Offer to test an SSH URL when GitHub HTTPS authentication fails in more remote operations.
- Git settings - Show which Git version is in use and let you switch back to the bundled version.
- Contributions - Keep chart labels from intercepting hover over nearby bars and make the view more responsive as activity grows.

## v0.76.0 - 2026-12-12

- Menus - Use more compact menus and copy a repository’s forge URL or its fork parent URL from the repository menu.
- Clone and Fork - Keep the form open when you click outside it.
- Notifications - Restore toast shadows and keep the update card steady as its contents change.
- Contributions - Count closes and reopens that occur in the same second as a pull request merge.

## v0.75.1 - 2026-12-12

- Repositories - Preserve pins when a rescan cannot read a checkout or is superseded by a newer scan.
- Contributions - Make it safe to restart a sync after canceling it or clearing saved coverage.
- Pull request status - Avoid overlapping polls for the same repository and skip writes when branch and commit status are unchanged.
- Desktop - Updated Electron to 44.12.1.

## v0.75.0 - 2026-12-11

- Contributions - Switch between pull request counts and lines added or deleted. The Lines view includes a chart, breakdowns, and CSV exports, and counts direct commits to default branches without double-counting PR merges.
- Contributions - Sync recovers when GitHub data changes during a pass or a saved checkpoint is stale.

## v0.74.1 - 2026-12-10

- Worktree refresh - Run background Git status checks less often in slow checkouts to reduce CPU use, while keeping refresh responsive when you return to PwrGit.

## v0.74.0 - 2026-12-09

- Contributions - Open activity in a dedicated profile window, with saved account history, a live Today view, and controls to backfill, retry, or stop a sync.
- CPU diagnostics - Stop polling for CPU samples once the configured profile limit is reached.

## v0.73.0 - 2026-12-08

- Clone - Automatically select the top result or the result highlighted with the arrow keys once search finishes, while preserving manual selections and keeping focus in the search box.
- Clone - Fixed a search hang and aligned the Recent history only checkbox with its label.

## v0.72.1 - 2026-12-07

- Authored work - Reduced repeated Git and filesystem reads by reusing verified commit and author information when it hasn’t changed.
- Security - Updated tar, glob, and minimatch to address dependency security alerts.

## v0.72.0 - 2026-12-06

- Tags - Choose whether to show, hide, or skip fetching each remote’s tags. After choosing Pull from origin only, tags unique to the old upstream are hidden by default and remain accessible in the Tags tab.
- Repository removal - Keep or discard items in bulk, see when they last changed, and review the details in a scrollable dialog. Directory sizes load in the background, and removal skips redundant scans.
- Fork - Open the dialog with the source and account details ready, and confirm only after the selected source, account, and name have been checked.
- Git performance - Batch Git reads and limit runaway bursts of subprocess launches during repository refresh and sync.

## v0.71.1 - 2026-12-05

- Clone - Search across private GitHub Enterprise and self-managed GitLab hosts to find repositories in organizations you haven't cloned from yet.
- Profiles - Choose which forge hosts appear in Clone and Fork for each profile. Forking targets the host of the selected repository.
- Dependencies - Updated tar, glob, and minimatch.

## v0.71.0 - 2026-12-02

- Git sync - Try Pull and scheduled bulk sync fetch only active branches on remotes with standard fetch mappings. Manual bulk Fetch still refreshes all configured refs.
- Scheduled sync - Paused repositories show an indicator in the repository rail. Use the repository context menu to pause or resume scheduled sync.
- Notifications - Fixed the close button drifting out of the top-right corner of stacked notifications.

## v0.70.0 - 2026-12-01

- Clone - Search across enabled, signed-in forge instances. Results show hostnames to distinguish repositories with the same name, and the dialog keeps its layout steady while searches update.
- Agent Access - Added repository clone and fork operations for authorized MCP clients.
- Release process - Assemble macOS updater metadata and aliases during publication and retain the signed assets for recovery.
- Sparse checkout - Added worktree-specific sparse checkout controls and MCP tools.
- Git sync - Reduced scheduled fetch and pull work, waited a full interval after long syncs, and paused scheduled sync for repositories with high Git CPU use. Bulk fetch and safe pull handle remote refs whose names differ only by case.
- Clone - Listed the forge instances an All search could not reach.

## v0.69.0 - 2026-12-01

- Release process - Reused platform builds across CI jobs and reduced the amount of data sent to signing runners. macOS universal and Apple Silicon builds are now signed and notarized separately before their installers and update metadata are assembled.

## v0.68.0 - 2026-12-01

- Clone and history - Added an opt-in Recent history only option. Lineage marks where shallow history ends, and you can fetch more commits or retrieve the full history later.
- Diff and submodules - Preserved blank context lines in Git patches and fixed submodule inspection when the checkout is nested inside another repository.
- Forges - Refreshed credentials when returning to Settings and fixed stale pull request data when repositories are removed and re-added.
- Desktop - Kept command palette controls steady while status loads, refreshed profile initials after renames, and wrapped long Maintenance receipt paths.
- Setup - Refined Clone and Fork dialogs, forge host controls, and profile form layout.

## v0.67.1 - 2026-11-29

- Changes - Fixed the view staying on an empty diff after the last change was discarded. PwrGit now returns to the branch view in Lineage.
- Recent sync - Excluded inactive repositories shown only because they are pinned. The toolbar still lets you reopen a sync that is already running.

## v0.67.0 - 2026-11-27

- Bulk pull - Pull Recent and Pull All can now sync upstream changes to enabled writable forks, using the fork selections configured for each repository.
- Refresh performance - Combined overlapping Lineage graph and branch pull request refreshes, and reduced repeated work during bulk sync and independent repository updates.
- Branch search - Kept branch search in sync with worktree refreshes and updated only the branch index entries that changed.

## v0.66.0 - 2026-11-26

- AI and Agent Access - Removed the built-in AI features and provider settings. External agents can still connect through the MCP server when local-agent access is enabled.

## v0.65.0 - 2026-11-26

- Bulk sync - Reduced repaints in the expanded progress view and grouped bursts of repository tree updates during sync.
- Lineage - Limited repaints when Pull moves the checked-out commit and skipped redraws when refreshed data is unchanged.
- Sidebar - Reduced layout work when moving the pointer across rows and opening tooltips. Pull request status cards show the PR number as a chip and handle narrow layouts more reliably.

## v0.64.0 - 2026-11-25

- Fork sync - Added upstream sync to multiple verified writable forks. Choose which forks to keep updated in the Pull menu or the Remotes tab, and see the result for each planned fork in the sync receipt.
- Submodules - Collapsed passive submodules below Changes and simplified the rows, keeping submodules that need attention easier to find.
- Stacks - Collapsed the sidebar Stacks section by default and saved your expand or collapse preference.
- Lineage and sidebar - Laid out the Lineage gutter with its rows, preserved panning across hidden panes, and reused sidebar heading measurements when the layout stayed the same.

## v0.63.2 - 2026-11-25

- Tags - Fixed background tag checks reloading the repository tree or resetting the page in an open tag list.
- Sidebar - Reused worktree source badge sizing when the layout is unchanged and let the badges settle before restoring scroll position.

## v0.63.1 - 2026-11-24

- CPU diagnostics - Moved Chromium trace redaction out of the main app process so filtering trace data does not skew the main-process CPU profile.
- Bulk sync - Reduced unnecessary repaints in the collapsed and hover progress bars for Pull Recent, and batched progress updates to reduce rendering during bulk sync.
- Lineage - Reduced graph rerenders when incoming pull request data leaves the displayed commits unchanged.

## v0.63.0 - 2026-11-24

- Forges - Added an account picker in Settings → Forges for GitHub hosts with multiple CLI sign-ins. Pin the account PwrGit uses for forge reads. If that account signs out, PwrGit shows how to reconnect or return to the active account.
- Stacks - Added stack position badges and a stack overview to pull request chips. Merged pull requests keep their stack context even after their source branch is deleted. Stack rows summarize pull request states so you can see what needs attention.
- Stack refresh - Improved GitHub stack history loading so it runs independently of open pull request refreshes and keeps the last complete history visible during refresh.
- Runtime - Updated Electron and the agent protocol and transport dependencies.

## v0.62.1 - 2026-11-23

- Stacks - Improved stacked pull request views with a clearer status rail in Stack order and clickable position badges in Recent. The badges open a stack overview that highlights the current pull request. This release also improves pull request navigation and fixes stack sync safety checks.
- CPU diagnostics - Fixed captures losing the Chromium trace when the browser takes longer to stop recording. Captures allow up to ten seconds for the browser to finish, and canceled traces clean up when the browser finishes stopping.
- Lineage - Reduced layout work for branch and tag previews while keeping their actions accessible in narrow rows.
- Git performance - Reused the sanitized PATH for installed Git launches and reduced routine Git lifecycle logging during bulk sync while retaining interruption diagnostics.

## v0.62.0 - 2026-11-23

- Stacks - Added local branch-stack views with tracked and inferred stacks, branch health, and read-only MCP tools for inspecting them. Adopt an inferred stack, preview and run a restack, add a branch on top, or detach or forget a branch. Local operations include conflict resolution in a worktree, interrupted-operation recovery and guarded undo.
- CPU diagnostics - Added configurable hot-CPU capture rules in Troubleshooting, with editable thresholds and durations for spike, sustained and slow-burn captures. Settings show the effective sampling cadence and any environment override.
- Bulk pull - Improved soft-pull refreshes by reducing redundant Git subprocesses and sharing verified ancestry checks across larger worktree families, while retaining live checkout safety checks and fallbacks for uncertain state.
- Refresh performance - Improved lineage refreshes by skipping equivalent graph renders, and reduced repeated Git checks when sweeping old authored-worktree tips. Lineage trace marks identify refresh sources without recording repository names, paths or refs.
- Toolbar performance - Reduced repeated toolbar layout measurements during sync progress updates that leave control widths unchanged.
- Startup - Fixed PwrGit failing to open when upgrading with saved Agent Access policies. Existing grants are preserved, and an unreadable policy reports an error while the desktop stays usable.

## v0.61.3 - 2026-11-22

- Window placement - Fixed Settings, Logs and document viewers opening on the primary display instead of the display of the window that opened them. Auxiliary windows fit within that display's work area, while existing windows on the same display retain their placement.
- Sidebar performance - Improved sync progress rendering by keeping the sidebar's striped progress bar still instead of repainting its stripes every animation frame. The busy indicator and live count remain available.
- CPU diagnostics - Fixed renderer hot-CPU traces losing context while waiting for the CPU profile to finish. Chromium tracing now stops at trigger detection to retain the available lead-in and activity at detection, while the CPU profile continues its follow-up. Trace filtering supports up to 288 MiB of decoded JSON, with bounded pending exports and cancellation when tracing is disabled or shutdown reaches its deadline.

## v0.61.2 - 2026-11-21

- Pull - Improved profile-wide pulls to start repositories whose saved state shows a clean checkout behind its upstream first, bringing known pending updates forward in the queue. Each checkout is still rechecked before pulling.
- CPU diagnostics - Improved large Chromium trace exports by streaming and filtering them in a worker instead of the main process thread. Exports support up to 256 MiB of decoded JSON while continuing to omit event arguments and free-form labels, including oversized fields.
- Repository indexing - Improved refreshes by skipping redundant SQLite branch writes and repository-name updates when indexed values are unchanged. Overlapping branch reconciliations for the same repository now run in sequence so an older reconciliation cannot delete newer indexed rows.

## v0.61.1 - 2026-11-21

- Startup profiling - Improved Settings' Startup CPU Profiling to capture only the next launch and turn itself off as that launch starts. A copyable completion notice lists the session folder and files actually saved, including partial or failed captures. The environment override continues to profile every launch where it is set.
- Resource recording - Fixed Resource Usage Recording to stop automatically after 24 hours, keeping the same stop time across restarts and showing it in Settings. Older settings without a stop time, or settings with an invalid future stop time, receive a fresh, bounded recording window; turning recording back on while an expired session finishes is preserved. Saved samples remain available under the existing retention policy.

## v0.61.0 - 2026-11-21

- CPU diagnostics - Added an opt-in Chromium performance trace under Troubleshooting > Hot CPU Profiling. Renderer CPU captures can now save a matching local trace of layout, paint and compositing from a rolling 32 MiB buffer. Exported traces omit event arguments and free-form labels. Tracing is off by default, adds overhead while armed, and retains a variable amount of history depending on event volume.
- Bundled Git - Updated macOS and Linux to PwrDrvr Git 2.56.1-dev-pwrgit.2, based on Git 2.56.1. Git LFS remains 3.7.1, Windows retains its existing Git runtime, and explicitly selected Git paths remain unchanged. The bundled runtime continues to honor PwrGit's copy-on-write setting; this release does not add a filter-verification control to Clones maintenance.
- Sidebar performance - Avoided resetting and remeasuring repository names for keyboard tab-stop changes and equivalent repository refreshes. Names still refit when content, width, text appearance or fonts change, retaining the existing truncation steps and tooltips. Controlled renderer fixtures showed fewer fit checks and less layout work; installed-app CPU-spike frequency, GPU use and battery savings remain unmeasured.
- Git downloads - Fixed valid managed Git downloads being rejected under restrictive file-creation permissions. Extraction now preserves the sealed archive's file modes while excluding ownership and unrelated filesystem metadata; archive path and inventory verification remain required.

## v0.60.4 - 2026-11-20

- Toolbar fitting - Avoided redundant fitting on equivalent toolbar updates while retaining refits when controls, text, available width, fonts or inherited appearance change. Fixed a delayed Git LFS chip leaving the Worktree Header's last control clipped at narrow widths. Repository rows, section headings, badges and title-bar fitting retain their existing scheduling.
- Windows build setup - Fixed Electron ZIP extraction during dependency installation when PowerShell 7's module search path is inherited by Windows PowerShell. The extractor now loads the host's own archive module and treats PowerShell errors as failures so the existing extraction fallback can run.
- macOS packaging - Added an ad-hoc signature after merging the native MCP helper's architectures so unsigned preview builds pass strict relay verification. Release packaging still replaces it with Developer ID signing.

## v0.60.3 - 2026-11-19

- Clones maintenance - Fixed Combined maintenance reporting only a repository-level count when re-sharing fails in linked worktrees. Each failed worktree now has its own row with its repository, branch and path, a plain-language explanation, and Git's sanitized error and exit code under Details. Added Copy, Copy all and View log actions, and retained per-worktree failure details in the app log so completed runs can be diagnosed. Failed main-checkout updates are reported separately.
- Graph performance - Improved refresh and commit-focus updates by reusing unchanged Git lane and PR landing SVG segments, including equivalent graph responses with newly allocated lane arrays. Changed coordinates, dash patterns, ordering and PR numbers still update the drawing. Controlled renderer fixtures showed less CPU work and JavaScript allocation; whole-app CPU-spike frequency, GPU use and battery savings remain unmeasured.

## v0.60.2 - 2026-11-19

- Security dependencies - Updated the bundled Hono HTTP framework and Node server adapter to include upstream security fixes.
- Prune scans - Improved checkout sizing and filesystem-activity checks by reusing temporary workers across each concurrent sizing loop, moving the walk off the main thread and reducing per-file asynchronous overhead. Scans retain hard-link accounting, symlink metadata, entry limits and cancellation checks, with the asynchronous scanner available if a worker cannot start or load. The worker ships inside the protected app archive.
- Graph performance - Avoided ref-chip fitting when a refresh has unchanged geometry-relevant content. Changed labels or badges still refit the affected row, and resizing and completed font loads still trigger fitting. Restoring a row's last ref after resizing now discards the stale fit so the chip uses the current width rather than an obsolete overflow pill.
- Performance validation - Verified scan and layout improvements in controlled fixtures. Worker startup can cost more for very small checkouts, and lower total scan CPU does not guarantee a lower peak. Whole-app CPU-spike frequency, GPU usage and battery savings remain unmeasured.

## v0.60.1 - 2026-11-18

- Sidebar performance - Improved fitting of labels and badges by batching measurements across rows during updates, resizing and font changes, rather than forcing layout independently for each row. Worktree badges now settle before section headings are measured, fixing headings remaining unnecessarily shortened after a temporary scrollbar disappears. Scroll anchors and repository-index jumps use the settled layout.
- Graph performance - Improved the locate-commit flash by fading a separate accent layer instead of repeatedly repainting the row background. The flash settles into the row's current HEAD, focus or hover styling and respects reduced motion. The HEAD ring still pulses only three times before resting.
- Performance validation - Verified reduced layout and paint work in controlled renderer harnesses. Whole-app CPU-spike frequency, GPU use and battery savings remain unmeasured.

## v0.60.0 - 2026-11-17

- Pinned repositories - Improved every sidebar lens to put its pinned repositories first, in the same hand-arranged order in both the index and tree. The remaining repositories keep the lens's usual order; an unpinned current repository in Focused now follows the pins. Folder grouping places pins together in a separate Pinned group.
- Repository arrangement - Added pinning and unpinning by dragging across the divider, plus a Pin drop slot when nothing is pinned yet. Pins can be reordered from the index or tree in every lens, by dragging or with Command+Shift+Up/Down on macOS and Ctrl+Shift+Up/Down elsewhere. Moves preserve the profile's full pin order even when a lens shows only some pins.
- Repository menus - Added right-click, Menu-key and Shift+F10 access to a repository's own menu from its index name. Index and tree menus share Pin/Unpin and Move up/down actions, alongside Reveal, Copy path and existing repository actions; Escape returns focus to the index name.
- Source builds - Made native Rust MCP helper compilation explicit with pnpm build:native. Install, Dev and ordinary JavaScript builds and tests no longer compile Rust automatically. Build the helper before native MCP tests or after Rust changes; the app can run without it, with native MCP unavailable. Release staging still builds the required platform helper, including universal macOS slices.

## v0.59.7 - 2026-11-17

- CPU diagnostics - Improved opt-in Hot CPU Profiling to capture both the main process and each profile window, retaining recent JavaScript activity before a spike as well as 15 seconds afterward. Rolling history helps capture short bursts that finish before the CPU trigger is observed, and triggered profiles flush when settings change or the app closes.
- Capture notices - Added standing, grouped CPU-profile notices with previous/next navigation, individual or group dismissal, and a copyable diagnostic handoff containing app identity, trigger details and artifact paths. Renderer captures stay with their producing profile; main-process captures are app-wide. Notices last until dismissed in that window, not across window closure or restart; saved files remain available.
- Profiling limits - Recording remains opt-in with sampling overhead, a five-profile limit per recorder session and a 60-second trigger cooldown. Main-process hot-CPU captures use heap counters rather than blocking heap snapshots. Git subprocesses and native or GPU stacks still require separate measurement.

## v0.59.6 - 2026-11-17

- Bulk Pull - Reduced repeated Git work by batching repository configuration and refs, and skipping branch indexing and full worktree-family refreshes when branch and tag refs have not changed. Each checkout still receives a lightweight status check under its lock; changed or uncertain state retains full safety checks, including conflicts from a stash pop.
- Fetch behavior - Preserved ordinary atomic pruning fetches and automatic tag following, including new tags on existing history. Only standard wildcard remotes explicitly configured with --no-tags can skip an unchanged fetch after checking remote branch tips. Custom mappings, explicit tag-pruning configuration, and bulk Fetch retain ordinary fetch behavior. Published-tag checks keep their existing setting and hourly cadence.
- Runtime - Updated Electron to 44.10.2 and electron-updater to 6.8.11, with the packaged Electron pin aligned to the dependency update. Git subprocess reductions are verified; battery and long-running energy savings still require representative installed-app measurements.

## v0.59.5 - 2026-11-16

- Resource usage - Added optional minute-level CPU and Git workload recording under Settings > Troubleshooting to help investigate long-running resource use. Recording is off by default, starts and stops live, and keeps a rolling day of local samples without repository paths, command arguments or output. Nothing is uploaded automatically.
- Worktrees - Removed a repeated Git ancestry query from refreshes of non-default worktrees with related history. Default-branch counts and merged status now use the commit from the status snapshot, avoiding mixed-HEAD results if an external checkout changes HEAD during a refresh. Sync frequency is unchanged; battery savings have not been measured.
- Source builds - Reduced React development owner-stack overhead in the Maintenance dialog without changing its layout or behavior, and added renderer-bytecode headroom checks to catch oversized functions before release.

## v0.59.4 - 2026-11-15

- Bulk sync - Added independent 15-minute silence and 60-minute absolute deadlines for network transfers and read-only Git probes, starting after each command acquires its queue lock. A timed-out remote is reported as failed while remaining work continues. Missed deadlines are checked after system resume and before new output can reset the silence clock.
- Cancellation - Fixed Git commands remaining unsettled when a helper kept their output pipes open after Git exited. On macOS and Linux, cancellation also stops helpers in the command's process group while preserving external shared SSH owners; Windows retains direct-child termination and bounded pipe cleanup. Cancel stops queued work, transfers, and probes, but waits for an active fast-forward checkout or filter and final HEAD verification to finish under the worktree lock.
- Sync progress - Added live counts and an outcome bar to the sync button, including hidden automatic runs and narrow icon-only layouts. Its hover card shows the current repository, elapsed time, and an estimated time remaining; Sync options also shows a live-run summary. Clicking the button during a run now opens the progress dialog instead of reopening a remembered toast.

## v0.59.3 - 2026-11-15

- File lists - Added the Changes folder tree to commit Files and PR Changes, with compact folder paths, subtree counts and folding, and automatic reveal of the open file. Large folders containing only added files now start folded in these lists and in staged Changes; folders with modified files stay open by default. File names are shorter visually while accessible labels retain the full path.
- History editing - Replaced graph-row rebase checkboxes with Edit history from here in a commit's context menu. Squash, Reorder, or Tidy with an agent when enabled selects the contiguous range from HEAD through that commit. Ranges containing merges or the repository's first commit are blocked, and already-pushed commits trigger a warning that publishing the rewrite requires a force push. Removing the checkbox column also gives narrow graphs more room.
- Rebase validation - Fixed long history-editing ranges being silently trimmed to 200 commits. The assistant now reads the full selected range and preserves a stale selection for rejection rather than rewriting only the portion still at HEAD.

## v0.59.2 - 2026-11-14

- Changes - Improved the rail with a nested folder tree. Folder counts, folding, Stage/Unstage, and Discard now include files in subfolders instead of treating each directory as an unrelated group. Single-child folder chains share a compact row, with folders before files and guides showing the hierarchy.
- Changes navigation - Added automatic expansion of parent folders when opening a file from elsewhere. Folding a folder again keeps it closed; only large folders containing entirely new files start collapsed, so a broad refactor does not hide modified files by default.

## v0.59.1 - 2026-11-13

- Diffs - Fixed file headers sticking below the top of PR diffs, the diff pane, and file history, allowing scrolled rows to reappear above them. Headers now sit flush with the pane's edge without moving at rest. Keyboard hunk navigation also leaves clearance beneath a single-line file header so the first rows and hunk action remain visible.

## v0.59.0 - 2026-11-13

- Getting started - Added Find my repositories, an empty-profile start screen, and a guided repository-selection step. The bounded, cancellable search looks near your home folder without descending into existing checkouts or cloud folders; protected macOS folders are searched only when requested. Clone and Fork can now offer a destination even before a profile has a repository folder.
- Repository discovery - Added Rescan folders and automatic checks for repositories added inside a profile's configured folders while PwrGit is running. Fetch and Pull check for additions, with a periodic fallback when automatic sync is off; unreadable folders do not replace the saved discovery snapshot.
- Merge queues - Added GitHub merge-queue and GitLab merge-train status, including queue progress and removal reasons when available. Eligible pull requests offer Add to merge queue after rechecking the current head, without falling back to a direct merge. GitHub's internal queue remote branches no longer clutter branch navigation; local branches are unchanged.
- Published tags - Marked moved tags directly in sidebar rows and on both local and published graph positions. Either marker opens the same explicit review before taking the published value; Fetch and Pull do not rewrite the tag automatically.
- People - Replaced account-match claims of proof with a clear matched, not verified state. GitHub's verified state now requires a valid signature by the linked account, not GitHub's merge signer or another person. Batched checks cover up to three displayed commits per author; GitLab remains matched rather than signature-verified.
- Source installs - Fixed a busy Windows Electron runtime-cache lock preventing concurrent dependency installation from completing.

## v0.58.0 - 2026-11-13

- Commit graph - Reduced idle CPU use when HEAD is visible by stopping its highlight ring after three pulses instead of animating forever. The current commit stays highlighted without the animation continuously repainting the window.

## v0.57.0 - 2026-11-11

- Published tags - Added comparisons between local tags and a chosen publishing remote, using origin when available. The Tags tab and sidebar flag tags that differ without rewriting them during Fetch or Pull. Take the remote's value or keep the local one explicitly; replaced tag objects are retained for restoration, and stale reviews are refused. Remote-only tag history is downloaded only after confirmation.
- Tag checks - Added Check tags after sync to the Fetch/Pull menus, enabled by default for individual, bulk, and timed sync. Background remote listings are shared per repository, limited to two at once, and normally refreshed at most hourly. Turning the option off stops these automatic checks; explicit Tags-tab checks remain available, and automatic listings respect --no-tags.
- Local agents - Native MCP relay connections now receive their requested role without an approval prompt. With no --role, the relay receives PwrGit Workspace Control, the most capable built-in role; choose a narrower role when that access is not appropriate. Unknown roles are rejected rather than replaced with a fallback. Sessions remain visible and revocable in Settings, while direct IPC HTTP connections still require consent.
- Quick navigation - Fixed overlapping file searches sharing a canceled Git read and incorrectly showing no results. Live searches now wait for that read to finish and share a replacement without restarting canceled requests.
- Source installs - Improved reuse of verified Electron runtime data across PwrDrvr checkouts while keeping independent installed files. macOS can use APFS clones; unavailable shared storage falls back to a checkout-local cache rather than blocking installation.

## v0.56.0 - 2026-11-10

- Local agents - Moved desktop MCP from loopback TCP/OAuth and an independent server to protected Unix sockets or Windows named pipes. A bundled native stdio relay, or HTTP over the same local endpoint, connects clients to the running desktop, which owns discovery, consent, and repository operations. Live status uses MCP subscriptions and HTTP SSE rather than separate WebSocket listeners; approved permission and repository limits cannot be widened by later role changes.
- MCP migration - Existing standalone npm or TCP/OAuth clients must copy the new native command or IPC HTTP configuration from Settings > Local Agents and approve a fresh session. Open PwrGit and enable local-agent access first. Legacy credentials are not transferred, and a missing or disconnected desktop requires manual reconnection; clients do not launch a fallback server or automatically restart an active turn.
- Maintenance - Added Clones to Combined maintenance, enabled by default when the selected Git supports re-sharing. It runs after worktree and branch cleanup and before garbage collection, with Update main checkouts first enabled by default. Unsupported Git keeps the step visible but disabled, with a link to Git settings. Results report data now shared, not guaranteed disk space freed.
- Clones offer - Added a one-time offer per profile after a read-only scan of eligible linked worktrees. It shows projected byte savings when measurable, or a shareable-file count otherwise. Share files starts a Combined run with only Clones selected; accepting, dismissing, or leaving an offer open does not cause repeated offers.
- Maintenance interface - Kept the dialog and footer at a steady height across setup, progress, and results, with scrolling content and Close as the final primary action when finished. The toolbar tooltip now dismisses when maintenance opens and no longer reappears on the closing focus change.

## v0.55.0 - 2026-11-07

- Maintenance - Added an opt-in Repair broken worktree links step before Combined cleanup and a standalone Repair links tab. It reconnects known linked checkouts after the primary repository moves, preserving working files, the index, branches, locks, and missing-folder registrations. Linked checkouts that also moved still need their new paths supplied explicitly. Unrelated branch cleanup can proceed without repair when registered Git state can be safely inspected.
- Quick navigation - Fixed repository names falling behind their own branches or disappearing from busy repositories' search results. Exact repository names now lead even inside that repository; name prefixes rank ahead of their own same-tier checkouts and branches, files, and commits. Exact Unicode case variants such as STRASSE and straße now match too.
- Sidebar - Fixed selection highlights and counts disagreeing, background refreshes clearing multi-selection, and Shift ranges including non-worktree rows. Viewing a pull request clears the worktree batch and highlights the repository holding that request; duplicate worktree rows are reconciled consistently.
- Forge connections - Fixed custom host spellings, host overrides, and CLI sign-ins producing conflicting answers across Settings, connection status, clone/fork dialogs, and MCP. GitHub and GitLab retries now reject waits beyond their ceiling instead of retrying before the server permits, and malformed fractional retry delays no longer cause rapid retry bursts.
- Async controls - Fixed Cancel leaving commit-message drafting active or allowing a late draft to overwrite the message. Tag and remote-branch searches now discard older responses as soon as the query changes.
- App menus - Fixed Settings and other custom menu actions re-entering an active SQLite query and failing with a busy-connection error. Deferred actions retain the window that opened them even if focus changes.
- Shutdown - Improved macOS and Linux system shutdown cleanup by shortening the diagnostics flush allowance so normal quit cleanup can run before the shutdown deadline.

## v0.54.0 - 2026-11-05

- Git settings - Added a dedicated Settings > Git page to inspect the Git in use and, on macOS and Linux, check for, download, verify, and choose newer PwrGit Git builds between app releases. Downloading does not switch Git; an explicitly chosen custom path stays selected, and downloaded builds can be switched back to the bundled runtime.
- Git build tracks - Added Latest and Prerelease choices for Git runtime updates. Latest is the default and offers promoted builds only; Prerelease includes testing builds. Changing tracks only changes what is offered, not which Git runs, and older promoted builds are not offered as updates over a newer build in use.
- Bundled Git - Updated macOS and Linux to PwrDrvr Git development build 2.56.0-dev-pwrgit.4, improving APFS copy-on-write mode and timestamp repair and handling of the kernel-managed provenance attribute. Windows retains its existing Git runtime; explicit runtime choices remain unchanged.
- GitHub CLI - Added a warning when gh's repository choice is ambiguous or disagrees with a fork-only Pull preference. Repository setup shows the target and candidates and offers an explicit default-setting action; the fork-only prompt can set that default too. Repository-info MCP responses now expose gh's target and guidance so agents can check before opening a pull request.

## v0.53.0 - 2026-11-04

- Copy-on-write checkout - Added a Git runtime setting that lets supported checkout, switch, reset, and worktree-add operations share unchanged file data on compatible filesystems. macOS and Linux now bundle the pinned PwrDrvr Git development build 2.56.0-dev-pwrgit.3; Windows retains its existing Git runtime. The setting is disabled when the selected Git lacks support.
- Maintenance - Added a Clones tab to re-share eligible files in existing linked worktrees. It first fast-forwards eligible clean main checkouts on their default branch, then processes linked worktrees while leaving modified, untracked, ignored, missing, and locked work untouched. Results report file data now shared, not guaranteed disk space freed; Cancel stops queued work and lets an active re-sharing operation finish.
- Reload recovery - Running Maintenance steps and unseen results can reattach after a window reload, with progress and owner-window cancellation preserved. Results are kept in memory, not across app restarts. A Combined plan does not resume its later steps after reload, and the separate Worktrees pruner does not reattach.
- Quick navigation - Fixed exact repository names with accented or non-ASCII case variants falling behind same-named checkouts. The palette now keeps the chosen highlight when a branch resolves to its holding worktree, so Enter opens the intended row.
- Commit graph - Fixed other branches' merges of older trunk history pushing the trunk or checked-out branch into side lanes. Their main lines keep the intended layout as the graph is drawn.
- Worktree safety - Fixed multi-worktree removal running outside a checkout's operation queue, where Pull, switching, or another removal could race deletion.

## v0.52.0 - 2026-11-03

- Performance - Improved status refreshes, commit graph loads, and bulk Pull by overlapping independent Git work. Bulk Pull can process up to four checkouts per repository at once while retaining repository and checkout locks, final safety checks, cancellation, and live progress. Shared process limits keep overlapping requests bounded.
- Repository workflows - Improved repository discovery, branch safety checks, AI input collection, and pull-request views by running independent reads concurrently. Results retain their input order, and worker failures are reported after accepted work finishes rather than being silently ignored.
- Security - Updated networking, request parsing, URI handling, and packaging dependencies to patched releases, including Undici, body-parser, Hono, qs, fast-uri, and newer glob/minimatch versions. One alert affecting legacy minimatch dependencies remains open; these updates are not a claim that every dependency alert is resolved.

## v0.51.0 - 2026-11-03

- Pull safety - Fixed Pull restoring another linked worktree's stash when entries are added concurrently. Pull now restores only its own verified saved changes and keeps a recovery copy in Stashes after restoration or rollback. Missing or ambiguous recovery entries stop the operation with guidance instead of applying another entry; inspect and remove retained copies from Stashes when no longer needed.
- Git operations - Fixed overlapping Pull, fork-tracking, branch-switch, and primary-checkout removal requests getting stuck waiting on each other. Multi-step switches also keep sibling app operations from interleaving their stash work.
- Rebase - Fixed cancelling Tidy leaving it stuck on Codex is reading with no retry. Cancel now offers an explicit retry, and late Apply responses or delayed clearing cannot overwrite a newer selection, worktree, or HEAD context.
- Repository index - Added drag-to-reorder for names in the Pinned lens, within each folder group. The index and repository tree share the same order and drop targets; Command-Shift-Up/Down on macOS or Ctrl-Shift-Up/Down on Windows and Linux moves a focused name one place while keeping focus on it.
- Minor - Updated the MCP SDK and development tooling.

## v0.50.0 - 2026-11-02

- Maintenance - Fixed Combined maintenance stopping before garbage collection when a repository's branch review or deletion has errors. Independent steps now continue, retained branches stay untouched, and outcome cards show each problem and its reason. Cancellation and command-level failures still stop the run.
- Menus - Made the current repository's menu visible without hovering and aligned worktree actions across the sidebar, right-click menus, graph header, and branch browser. Fork and Reset to remote branch are available where applicable, and unavailable actions explain why they are disabled.
- Hover cards - Fixed the Changes pane's Why? card and pull-request status cards closing before the pointer could reach their controls. Why? and commit-hook receipts can now stay open with a click or Enter, and moving between request chips no longer leaves multiple status cards behind.
- Branch actions - Made Copy branch name on remote branch chips copy the unqualified name, with a separate action for the remote-qualified name. Request menus now use pull-request or merge-request wording for the repository's forge.

## v0.49.0 - 2026-10-30

- Fork pulls - Fixed conflicting default labels in the Pull menu while a moved-on fork's pull preference is still unanswered. The menu now explains that Pull temporarily reads the fork's tracked branch and asks you to choose, without presenting upstream sync as a saved default.

## v0.48.0 - 2026-10-30

- Branch tracking - Added a tracking control in the branch switcher for choosing another remote's same-named branch, even when a local branch already exists. Compare ahead/behind counts, search by remote-qualified name, and review the commits leaving and arriving, push destination, and effect on uncommitted files before confirming.
- Tracking safety - Added choices to change tracking without moving the branch, fast-forward it, or align it with the selected remote. Moves that would discard commits held by no remote require a copy branch first. Uncommitted files are not stashed up front, overwrite refusals leave them in place, stale reviews are rejected, and branches checked out in another worktree can change tracking without moving their tip.
- Fork pulls - Added a remembered choice when a fork has moved ahead of its original: pull from the fork's own branch only, or keep syncing from the original. Choosing the fork-only path removes upstream rebase/reset suggestions from the Pull menu. A sync that brings in no commits and cannot push back now reports up to date instead of lingering as a red failure card.

## v0.47.0 - 2026-10-29

- Branch switching - Added a choice to bring uncommitted changes along or leave them in a named stash on the current branch. Returning to that branch offers Restore, which brings the changes back unstaged. If switching would overwrite files, PwrGit names them and offers to merge the changes or leave them behind instead of requiring a commit first.
- Agent worktrees - Fixed linked worktrees nested inside their own repository appearing as uncommitted changes and unnecessarily triggering switch or pull safeguards. Real files beside them and independent nested repositories remain visible; removal checks still account for nested checkouts.
- Pull requests - Improved matching when a branch's local name differs from its published name, and when a merged branch has no upstream. An exact-tip match to a merged request now shows that the work landed rather than presenting it as unpushed local commits.
- Recent repositories - Made the Focused list and Fetch/Pull recent follow your activity: the current repository, pinned repositories, and those opened or committed to under your Git identity in the last seven days. Pulling someone else's commit or merely having dirty/ahead worktrees no longer makes a repository recent.
- Worktree cleanup - Added a saved rule for when branches merged into the default branch count as finished, from right away to 30 days without commits. The recent-worktree protection is now remembered too, and the Stale lens follows the same rule. Existing defaults remain unchanged.
- Sync results - Added Show last run in Sync options to reopen completed results without starting another operation, or to watch a running automatic sync. Completed failure and cancellation toasts now dismiss after 15 seconds, pausing on hover; runs stopped by an error remain visible.
- Windows updates - Fixed in-app updates opening the full setup wizard by requesting silent installation and relaunch of the updated app. macOS and Linux update behavior is unchanged.

## v0.46.0 - 2026-10-28

- Sync options - Fixed the Fetch/Pull menu closing and starting a run when changing its settings. Picks now stay open and only configure the button; click the main button to run. The split button shares one outline, focus ring, and busy state.
- Automatic sync - Fixed the timer always fetching even when the button was set to Pull. Each tick now follows the selected action and repository scope. If you already have Pull and an interval selected, timed runs will now pull: only safe fast-forwards proceed, while dirty branches needing updates, diverged branches, and in-progress operations stay untouched. Timed runs remain silent unless opened, with their result available on hover.
- Bulk pull - Improved result counts so already-current dirty checkouts and worktrees with nothing to pull no longer inflate skipped or partial totals. Fixed stale merge/rebase markers blocking safe pulls. Progress headlines now report how many repositories completed, and the toast keeps all result counts visible.
- Stashes - Fixed Drop and Pop failing after Git garbage collection packed the stash ref, including when a newer loose ref shadows an older packed entry. Removing the last stash no longer lets the stale packed entry reappear.
- Commit graph - Fixed the trunk remaining dashed after a completed Pull. Cached graphs now check for changed refs, older in-flight builds cannot replace newer cached results, and successful no-op pulls also refresh the graph.
- Diagnostics - Expanded Help → Copy Diagnostics Info into a plain-text and formatted report with build/runtime identity, profile and repository context, process IDs, local paths, and Git/LFS details. Review the copied profile names and paths before sharing it.

## v0.45.0 - 2026-10-28

- Bulk sync - Added a minimizable progress toast for Fetch and Pull, so a run can continue while you work elsewhere. Minimise, Escape, or clicking outside the dialog now moves progress to the toast rather than cancelling the run; click it to reopen details. PwrGit remembers your preferred view, and failures remain visible until dismissed.
- Fetch and Pull - Combined the sidebar actions into one split button that remembers your last action. Choose all repositories or Recent, which follows the Focused list. Optional automatic fetch runs silently at your chosen interval, never pulls, and leaves its last result on the button's hover card.
- Contributions - Fixed collection stopping at organizations requiring SAML SSO. PwrGit now continues through accessible activity, identifies blocked organizations and skipped counts where available, and clearly marks coverage as incomplete. Resume can retry the missed activity after SSO authorization without discarding collected records.
- Troubleshooting - Renamed Settings → Memory / CPU to Troubleshooting and moved Developer Mode there from General. Added live process IDs with a Copy process IDs action that refreshes the list and includes the build identity; heap monitoring and CPU profiling remain in the same pane.
- Minor - Updated React, electron-updater, and supporting development dependencies.

## v0.44.0 - 2026-10-26

- Sidebar headings - Improved narrow layouts with headings that adapt to each repository's actual content. Labels shorten to PRs or MRs, then icons, only when needed; quieter repositories keep their words. Totals, failing-request counts, refresh controls, and the worktree sort control stay available, with accessible names and hover descriptions preserved.
- Branch counts - Added a +N button that groups ahead, behind, and gone counts when the sidebar runs out of room, instead of silently dropping them. Hover to read the grouped counts or click to open the branch browser.
- Repository names - Gave names more room before truncating by hiding secondary forge and visibility marks and compacting the worktree count first. Stars and upstream pull-request badges remain visible.

## v0.43.0 - 2026-10-26

- Repository navigation - Added a name-only repository index beside the sidebar tree. Click or use the keyboard to select and jump to a repository without collapsing the others; position markers show which repositories are in view. Resize the index with its grip, or turn it off in Display options. It is enabled by default when there are multiple repositories and enough sidebar width.
- Sidebar - Consolidated Add folders, Clone, Fork, Fetch all, Pull all, and Repository maintenance into one compact toolbar, leaving more vertical room for repositories. Jump to repo now lives in the title bar, with the existing keyboard shortcuts unchanged. Narrow layouts automatically shorten labels while retaining accessible names and tooltips.
- Narrow layouts - Fixed overlapping branch counts and wrapping pull-request headings in the sidebar. Request headings use short labels when needed, and count chips that do not fit disappear whole instead of being clipped mid-text.

## v0.42.0 - 2026-10-24

- Worktrees - Fixed deleted linked worktrees lingering in the sidebar as "directory missing" and preventing their branches from being checked out elsewhere. PwrGit now removes the stale Git registration and sidebar entry when it detects that a worktree folder has disappeared, including after coding-agent cleanup.
- Worktree safety - Kept missing entries when a worktree is locked, its drive is disconnected, its folder still exists, or its detached HEAD contains commits not reachable from a branch, remote-tracking ref, or tag. Entries Git refuses to remove stay visible for recovery.

## v0.41.0 - 2026-10-23

- Security - Updated Electron to 44.9.3 to block compromised eMudhra intermediate certificate keys in Chromium and Node.js network connections, mitigating TLS server impersonation when network traffic is intercepted ([GHSA-jr5w-w6x2-84p9](https://github.com/electron/electron/security/advisories/GHSA-jr5w-w6x2-84p9)). Local and CI tooling now use the Node.js 24.22.1 security release.
- Pull requests - Fixed automatic branch matching attaching an unrelated fork's pull request just because its branch has the same name. Matches now verify the source repository against your configured remotes, preserve same-repository matches after a rename or transfer, and avoid treating incomplete searches as proof that no request exists.

## v0.40.0 - 2026-10-22

- Repository removal - Fixed removal getting stuck at Running before reaching the Trash when a background status check arrives at the same time. Linked worktrees and the main checkout now drain status checks before entering the removal queue.
- Maintenance - Added recovery when garbage collection fails because a stale commit-graph cache references objects that are already gone. PwrGit verifies and rebuilds the invalid cache, reports progress, and retries collection once with the original retention settings. Missing live objects still report an error rather than being silently discarded.
- Diagnostics - Added warnings to the app log when the main process stalls for two seconds or longer, including how long it was blocked. Repeated stalls are summarized to avoid flooding the log, and system sleep is excluded.
- Minor - Updated Electron to 44.7.0, Express, Zod, and supporting development dependencies.

## v0.39.0 - 2026-10-19

- Forks - Added an option, enabled by default, to keep a fork’s original repository as an `upstream` remote when cloning. For forks of forks, choose the parent or network root. Existing remotes are reused, fixing failures when the GitHub CLI already created `upstream`.
- Clone dialog - Reduced layout shifts while account and fork details load, keeping the destination field and Clone button steadier after selecting a repository.
- Worktree removal - Fixed app freezes when deleting large worktrees or read-only caches, including Go module caches. Removal now runs asynchronously with live progress.
- Removal recovery - Added clearer per-worktree outcomes with the failure reason, path, Details, Reveal, Retry, and log access. Partially completed deletions remain recoverable instead of silently disappearing from the worktree list.
- Minor - Updated the MCP SDK and supporting dependencies.

## v0.38.0 - 2026-10-13

- Contributions - Added local PR activity analytics for your existing GitHub account, including enabled Enterprise hosts. Explore daily, weekly, or monthly charts by organization and repository, distinguish PRs you merged from your own PRs, and drill into exact records. GitLab and GitCafe are not yet supported for Contributions.
- Contribution history - Added authored creation, merge, and historical backlog views with adjustable dates and timezone, exact tables, and local CSV/JSON exports. Collection can be canceled and resumed; profile-scoped checkpoints and visible coverage warnings keep incomplete or inaccessible history from appearing complete.
- Share images - Added a previewable Contributions image you can copy or save, with per-organization name masking and a totals-only option. Organization names start masked; choose what to reveal before sharing. Analytics and exports stay local, using your existing forge authentication without a new account or hosted analytics service.
- Updates - Fixed Windows and Linux offering a downloaded update whose installer was removed by a download on another track. Switching tracks no longer restores a stale Restart offer or attempts to install the missing file on quit.

## v0.37.0 - 2026-10-11

- Updates - Fixed downloaded updates getting stuck on an older release. PwrGit now checks for newer releases on the selected track and replaces the pending update, so you don't need two successive restarts to catch up. On macOS, the newer Restart offer waits until the replacement is staged and ready to install.

## v0.36.0 - 2026-10-11

- Commit identity - Added opt-in Match Git to each profile in Settings → Profiles → By folder, so Terminal and coding-agent commits use the profile identity for repositories under its folders. Preview the exact Git configuration changes before enabling or disabling synchronization; PwrGit preserves hand-written includes.
- Identity diagnostics - Added profile-menu and per-repository reports showing whether Git's actual identity matches the profile. Find repositories with local email overrides and review their removal before applying it; profile edits keep folder-based identity rules in sync when enabled.
- Profiles - Prevented adding folders that overlap another profile's roots, avoiding conflicting identity rules and repositories moving between profiles. Existing overlaps are reported so you can resolve them.

## v0.35.0 - 2026-10-08

- Repositories - Added Hide repository per profile, with Undo and ways to unhide from the sidebar, Settings, or search. Hidden repositories leave that profile's navigation, bulk sync, maintenance, and agent catalog without changing files on disk.
- Repository removal - Added a guided Remove repository review of linked worktrees, stashes, and unpublished commits. Choose what to keep, push, or discard before moving folders to Trash or the Recycle Bin; remote repositories are not touched, and changed checkout state is reviewed again before removal.
- Commit identity - Added a footer showing the author, committer, and signing settings Git will actually use. PwrGit operations honor the profile identity despite conflicting Git configuration or inherited identity variables. Settings → Profiles now explains Git's own identity and previews global name/email changes before you apply them, with guidance when external Git lacks a configured identity.
- History editing - Improved the rebase assistant to honor Git's commit-signing preference when applying a plan. Review the committer and signing key before applying; a signing failure restores the worktree and offers an explicit unsigned retry instead of silently dropping signing.
- Forge setup - Added platform-specific, copyable CLI installation and sign-in commands with vendor guides. A compact forge selector and fresh Re-check results make setup easier to follow; Windows guidance explains when a relaunch is needed after installing a CLI.

## v0.34.0 - 2026-10-07

- Minor - Maintenance release; no user-facing application changes since v0.33.0.

## v0.33.0 - 2026-10-06

- Profiles - Added drag-and-drop and keyboard reordering in Settings, plus a switch to hide a profile from the Profiles menu without deleting it. Menu order and the first nine profile shortcuts follow your visible profiles.
- Menus and diagnostics - Improved consistent PwrSuite menu organization across platforms, added in-app About and Changelog views and Copy Diagnostics Info, and made Reload Window available without Developer Mode. Windows and Linux list open profile windows without duplicating Close Window.
- Local settings - Fixed platform-specific wording for settings scoped to this Mac, PC, or computer, and corrected agent-access guidance to point to Settings → Local Agents.
- Reliability - Fixed clean shutdown on macOS and Linux so PwrGit finishes its normal quit path before system power-off, with a bounded fallback if quitting stalls.
- Worktrees - Fixed stale status when a checkout is deleted during a refresh, marking it missing instead of keeping old file and commit counts.
- Minor - Updated Electron, MCP, WebSocket, and packaging dependencies.

## v0.32.0 - 2026-10-06

- Updates - Fixed Beta · Prerelease to include newer staged Stable releases and Stable prerelease candidates, so you can follow those updates without changing your saved channel selection. A newer alpha or beta still takes precedence.
- Linux - Fixed missing application-launcher icons by installing the PwrGit icon at standard desktop-theme sizes. Native packages now validate the installed icons as well as the app payload.

## v0.31.0 - 2026-10-05

- Navigation - Added Back and Forward controls, keyboard shortcuts, and a history menu. Navigation remembers your worktree and open commit per profile across relaunches, while sidebar jumps keep your place instead of forcing collapsed worktree lists open.
- Pull and merge requests - Added an in-app request view with file changes, commits, and a clear indication of which local or fetched revision you are reading. Inspect a request without checking out its branch or creating a worktree, and compare local work with the forge's head when they differ.
- Worktrees - Added a Worktrees tab with In flight, Finished, and All filters. Other worktrees now shows up to six in-flight entries, with access to the full list and a visiting row for a selected checkout outside the visible slice. Merged-request status refreshes sooner when its upstream disappears.
- Branches and remotes - Improved refs-browser keyboard navigation, double-click actions, and worktree-holder details to match the sidebar. Remote branch actions remain aligned and accessible in narrow windows, and creating a worktree from a request preserves its request context.
- Image diffs - Reduced image-preview transfer and memory overhead by carrying raw image bytes instead of base64 strings. Improved preview and lightbox image ownership so closing or changing views does not invalidate images still on screen.
- Error recovery - Added recoverable error surfaces for file details and diffs, with Retry and Logs actions instead of a blank window. Renderer errors now include stack traces in the app log; a failed image lightbox closes with an explanatory toast while leaving the diff usable.
- Interface - Improved consistent branch, worktree, status, and button icons across platforms, corrected symbol-font fallback, and kept selection-bar actions visible in narrow panes.
- Reliability - Improved event delivery with one shared IPC listener per window, avoiding listener-limit warnings as more repositories and views are opened.

## v0.30.0 - 2026-10-05

- Linux - Added native DEB, RPM, pacman, and portable tar.gz downloads for x64 and arm64. Native packages can check and download updates in-app; Restart requests administrator authorization to install, while ordinary quit leaves updates uninstalled. Failed updates offer copyable terminal instructions, and portable builds explain manual replacement.
- Pull and merge requests - Added sidebar lists across your repository's forge remotes, including requests sent upstream from your fork. Filter by remote or failing checks, find local checkouts, or fetch a request into a new worktree.
- Forks - Added visual routes showing where a branch pulls from and pushes to in Fork, Publish, Remotes, Pull, and tracking repair. Choose among confirmed writable forks and review the destination before changing tracking.
- Fork recovery - Fixed existing forks still tracking the original repository after remote renames. Use your fork without moving commits or changing files; after a denied push, retry explicitly from the repair confirmation.
- Remote status - Improved incoming and outgoing counts for visible repositories without selecting each checkout. Automatic checks are batched across linked worktrees to reduce duplicate remote requests.
- Worktrees - Fixed local commit counts for branches without an upstream, comparing against all fetched remote branches so already-published commits are not shown as local-only.
- Navigation - Improved You are here to reveal the current worktree in the sidebar as well as its HEAD commit in the graph.
- Desktop - Updated the packaged Electron runtime to 44.4.5. PwrGit now requires macOS 13 Ventura or newer.
- Distribution - Improved automatic Homebrew publication and verification after a release is promoted to Stable Latest.

## v0.29.0 - 2026-10-02

- Clone - Added a choice between the original repository and your fork when cloning from a forge. Reuse an existing fork, create one explicitly, or reveal its existing checkout; fork clones keep the original as upstream.
- Forks - Improved Fork… on a local checkout with a direct Fork in place or Switch origin to my fork action and a preview of the resulting remotes, while keeping a separate clone available.
- AI Features - Improved Codex configuration-failure messages for commit drafts, squash messages, and history plans, with the original diagnostic available in logs and error tooltips.

## v0.28.0 - 2026-10-02

- AI Features - Improved Codex model discovery after upgrades and migrated supported saved defaults to GPT-6.1 Sol and GPT-6 Luna when available, preserving compatible reasoning choices.
- Codex setup - Added guidance for older Codex installations, with update commands matched to the selected installer and a startup notice for profiles using Codex features.
- Fork sync - Fixed inconsistent fork counts and source indicators between the header and sidebar, stabilized the initial Pull controls, and made the Pull menu checkmark follow the operation that will run.
- Branches - Improved pinned branch details, marked deleted tracked branches as gone, and clarified pinning and branch-name copy actions.
- Layout and accessibility - Kept refs browser actions accessible at higher zoom levels and gave commit subjects more room in narrow panes, with scrolling for clipped graph lanes.

## v0.27.0 - 2026-10-01

- Remote branches - Added automatic status checks for selected branches, including forks and custom remote refs, so their state stays current without a manual refresh and unchecked results are clearer.
- Accessibility - Repository, branch, and title-bar names now show a full-name tooltip only when the visible text is actually truncated, on hover or keyboard focus.
- Desktop reliability - Fixed a common macOS quit path that skipped cleanup and delayed exit after diagnostics finished.
- Security - Updated vulnerable bundled dependencies and fixed a sync-status timer that could outlive its window.

## v0.26.0 - 2026-09-30

- Git Discovery - Added Repository setup for inspecting active and shadowed Git hooks, recent hook results, and team, clone, and machine ignore rules. Test why a path is ignored and safely edit clone-level exclusions.
- Commits and ignores - Improved rejected-commit guidance with inline hook output and Retry, plus a guarded one-commit bypass. The Ignore dialog now previews rules and offers repository, clone, or global destinations.
- Branches - Added pinning for any local branch from the refs browser or Command Palette. Branch, pull-request, and tag rows now have consistent actions and keyboard navigation, while exact branch searches favor the focused repository.
- Forks - Improved upstream status in the header and sidebar, including narrow windows, and refreshed visible branch counts when Git changes outside PwrGit.
- Performance - Fixed interface stalls while refreshing or pruning large repositories by indexing search-row lookups.
- Updates - Reduced GitHub release checks across restarts and channels with a persistent request budget that respects rate limits and retry delays.
- Desktop - Refreshed the title bar to match the Pwr family and fixed commit hover cards lingering after their row disappears.

## v0.25.0 - 2026-09-28

- Maintenance - Added a guided flow to review and prune eligible worktrees, safely remove gone branches, and run Git cleanup in sequence. Recent worktrees are protected by default, and deleted branches can be restored from the results.
- Maintenance review - Improved the combined flow with a step-by-step progress rail, visible rules and exclusions, clear skipped or failed results, and a consistent worktree review.
- Commits - Fixed Git-hook rejections failing silently. PwrGit now shows the error and keeps your commit message so you can retry.

## v0.24.0 - 2026-09-28

- Branches - Added a reviewed cleanup for local branches whose upstream is gone. PwrGit offers a branch only when its commits are reachable from the current branch or a merged pull request, keeps recent or unproven work, and provides a Restore action after deletion. Sidebar branch counts now open matching filtered views.
- Forges - Improved repository and remote forge logos so known identities remain visible even with one integration enabled, and clicking a logo opens the matching repository page.
- Repositories - Fixed deleted repository folders lingering in the sidebar until the next scheduled scan. PwrGit now rescans promptly when a primary checkout disappears while retaining the existing safeguards against pruning unavailable roots or manually added repositories.

## v0.23.0 - 2026-09-27

- Forks - Added a forge-verified parent-remote suggestion for repositories cloned from a fork. Add and fetch the parent in one step, or choose a safe name when `upstream` is already in use, so parent changes appear in fork status and sync controls.
- Updates - Improved Settings so discovering a newer release or changing the update track starts its download automatically, while preserving canceled downloads and avoiding checks for unrelated settings changes.
- Search - Fixed Cmd+K ranking so an exact repository name remains visible above similarly named worktrees, and choosing a repository reveals it in the sidebar.
- Diagnostics - Fixed quitting during a capture or installing a downloaded update to flush diagnostics while renderer windows are still available, with a bounded wait if capture stops responding.

## v0.22.0 - 2026-09-27

- Repository maintenance - Added garbage collection for one profile or all profiles, with per-repository progress and storage results. Review and safely remove local branches whose upstream is gone, with eligibility rechecked before deletion.
- Bulk sync - Improved Try pull all and Fetch all with live per-worktree activity, wait states, and completed results; paths now display correctly on Windows.
- Commit graph - Added author avatars and person cards with identity details, commits and branch tips in view, and verified forge links. Branch and tag labels remain readable as the graph narrows, and scrolling history no longer overlaps its horizontal scrollbar.
- Pull requests - Fixed commit-to-PR associations on forks so a PR from the upstream repository retains the correct identity even when the fork has a PR with the same number.
- macOS - Fixed a main-executable identity collision with other Electron apps by assigning PwrGit a unique, versioned UUID before signing, improving how macOS distinguishes its network permissions.

## v0.21.0 - 2026-09-25

- Forks - Pull now compares a fork with its source, can fetch and fast-forward from upstream, and safely updates the fork with a leased push. The header shows upstream drift and offers separate source-only and fork-only pull choices.
- Reset to remote - Improved fork-aware target selection and fetch freshness: the source branch is easier to find, stale remote tips are called out, and updating a fork after reset requires an explicit review before any force-push.
- Bulk sync - Added an outcome-colored progress bar, elapsed and estimated time, and a persistent result summary to Try pull all and Fetch all repos.
- Notifications - Repository operation toasts now identify the repository and remote, with shortcuts that reveal them in the sidebar and include that context when copying an error.
- Agent access - Missing worktrees are reported as missing instead of failing repository info, and Git reads finish before an MCP request returns an error.

## v0.20.0 - 2026-09-25

- Forks - Added Fork actions to repository rows, worktree menus, and forge remotes. Fork opens with the current checkout selected even when forge details are still loading, and Fork in place keeps the original repository as upstream.
- Forge discovery - Newly cloned or added repositories now refresh their forge details during the session, so Fork options become available without restarting PwrGit.
- Releases - Fixed a timing gap that could leave a fully signed build as an unpublished draft. Publishing now waits for GitHub to recognize the draft before attaching and verifying the macOS and Windows downloads.

## v0.19.0 - 2026-09-23

- Stashes - Added a Stashes tab that shows the repository's Git stash stack across worktrees. Inspect patches and untracked files, create a stash, or safely apply, pop, and drop an entry; stashes left by an interrupted pull are marked for recovery.
- AI Features - Added opt-in, per-profile agent settings with provider status, model and effort choices, and guidance. AI features stay off until enabled for a profile.
- History editing - Codex can draft commit and squash messages and propose a Tidy plan for selected commits. PwrGit checks history changes in an isolated copy and blocks a plan that changes the final file tree; applying a verified plan remains your choice.
- Git runtime - Bundled Git now configures Git LFS and, on macOS, uses the installed credential helper for HTTPS sign-in. Settings can also select an installed Git with LFS and shows which runtime is active.
- Remote authentication - Failed Fetch and Push operations can now offer the same reviewed HTTPS-to-SSH remote recovery already available for Pull.
- Accessibility - Added consistent keyboard focus rings and contained keyboard navigation across Settings, dialogs, the Refs browser, and overlays; truncated paths also retain their original punctuation.
- Git runtime - All PwrGit repository commands, SSH trust checks, and the standalone MCP server now use PwrGit's bundled Git and Git LFS consistently. Settings shows the bundled runtime and installed versions, with clear recovery guidance when the bundled runtime cannot run.
- Pull requests - Find open pull requests and merge requests by number or title in the Refs browser and Command Palette, see where each head lives, and open, switch to, or create a worktree for it directly.
- Search - Command Palette searches now start within the current profile, preventing unrelated profile results from taking over. Switch to all profiles from the palette or General settings whenever you want the broader view.
- Push - Toolbar Push can now publish a new branch by choosing its remote, then sets its upstream so later pushes work normally. Operation receipts also keep their layout stable and lead with actionable failure reasons.
- Appearance and accessibility - PwrGit now renders sans-serif text with its bundled Geist Sans font, with consistent SVG action icons and clearer names for Command Palette result types.

## v0.18.0 - 2026-09-21

- Git runtime - All PwrGit repository commands, SSH trust checks, and the standalone MCP server now use PwrGit's bundled Git and Git LFS consistently. Settings shows the bundled runtime and installed versions, with clear recovery guidance when the bundled runtime cannot run.
- Pull requests - Find open pull requests and merge requests by number or title in the Refs browser and Command Palette, see where each head lives, and open, switch to, or create a worktree for it directly.
- Search - Command Palette searches now start within the current profile, preventing unrelated profile results from taking over. Switch to all profiles from the palette or General settings whenever you want the broader view.
- Push - Toolbar Push can now publish a new branch by choosing its remote, then sets its upstream so later pushes work normally. Operation receipts also keep their layout stable and lead with actionable failure reasons.
- Appearance and accessibility - PwrGit now renders sans-serif text with its bundled Geist Sans font, with consistent SVG action icons and clearer names for Command Palette result types.

## v0.17.0 - 2026-09-17

- Remote operations - Fetch, pull, and push now open their status card as soon as you click, then keep a readable receipt of the work completed. Successful operations close after a short pause; failures stay open until dismissed.
- Updates - Every installed or offered version now links directly to its GitHub release notes, and Beta installations correctly advance to the matching stable release without losing their selected update track.
- Command Palette - Added per-result copy menus for branch names, worktree and repository paths, commit hashes, file paths, and pull-request URLs, with keyboard support and feedback that keeps search open.
- Command Palette - Branch results now recognize worktrees created or switched outside PwrGit, and crowded rows preserve their kind icons and metadata without hiding controls.
- Security - Hardened external-link and navigation handling across every desktop window so unsafe protocols and credential-bearing URLs are refused.

## v0.16.0 - 2026-09-15

- Worktrees - Added a profile-wide safe worktree sweep that explains why candidates are removable, supports bulk cleanup, and can reclaim ignored build/cache space while protecting common local secrets and databases by default.
- Branches - Added **Switch here** across branch lists, ranks the branches most relevant to your checkout, and makes uncommitted changes explicit: bring them to the destination with reversible rollback, commit first, or cancel.
- Forks - PwrGit now marks read-only checkouts before a failed push and lets you fork the existing checkout in place, preserving its files and branches while redirecting `origin` to your fork.
- Accessibility - Replaced native pointer-only tooltips with PwrGit hover cards that open on keyboard focus, dismiss with Escape, and provide meaningful names for icons and disabled controls.
- Logs - Desktop logging now reaches the development console as well as the Logs window and rotating file, keeping those views consistent.

## v0.15.0 - 2026-09-13

- Getting Started - Added a guided first-run setup that helps you confirm your Git identity, review forge connections, choose safe folders to scan, and understand the repository lenses before you begin.
- Updates - **Help → Check for Updates** now stays visible while it works, showing download progress and transferred bytes with a safe Cancel action before offering Restart when an update is ready.
- Windows - Added `PwrGit.Setup.exe`, a stable direct-download alias for the verified, signed Windows installer while retaining the versioned installer used by automatic updates.
- Focused Lens - New profiles open on **All** until the focused data exists, unavailable lenses explain what will populate them, and selecting a repository no longer re-sorts rows beneath the pointer.

## v0.14.0 - 2026-09-13

- GitCafe - Added GitCafe forge support through the `cafe` CLI (version 0.5.0 or newer), including sign-in guidance, repository discovery, clone and fork suggestions, and pull-request status.
- SSH Security - When GitHub or GitLab SSH host-key verification is needed, PwrGit explains the interruption and compares the offered key with that forge's published keys before offering an explicit Trust and retry. Other hosts, including GitCafe, remain available for independent fingerprint verification.
- Forges - Added per-host support for GitHub Enterprise and self-managed GitLab, with clearer product sections, host controls, labels, and add/remove actions in Settings.
- Remote Git - Added live fetch, pull, and push activity details: see the active Git command and recent output, understand when it is waiting silently, and cancel a stuck operation safely.
- macOS - Added native Apple Silicon DMGs and automatic-update ZIPs alongside universal downloads, reducing download size for Apple Silicon Macs while retaining Intel compatibility.
- Linux - Added Linux-native window controls and app icon handling, plus clear sandbox setup warnings and a `pnpm fix:linux-sandbox` repair command for development installs.
- Branches - Show each local branch's tracked upstream in the branch picker and hide remote `HEAD` aliases that cannot be switched to.
- Agents - Made the standalone `pwrgit-mcp` command build and link correctly during installation.

## v0.13.0 - 2026-09-10

- Agents - Added opt-in local-agent access with OAuth and a native approval window, so approved coding agents can discover your PwrGit profiles, repositories, worktrees, recent activity, and safely request navigation or refreshes without receiving generic Git-write access.
- Lineage - Added direct tag-to-commit navigation, prominent tag chips, and clearer focused-branch upstream lanes; fixed repository reveals so they keep window chrome in place.
- Worktrees - Made missing or externally pruned worktrees recoverable: PwrGit flags unavailable directories, avoids actions that would fail, and lets you remove stale sidebar entries safely.
- Repositories - Refresh repository visibility after fetches, pulls, and profile-wide syncs, with a direct retry control when a forge lookup fails.
- Submodules - Explain when a submodule needs its `.gitmodules` configuration repaired before it can be initialized.
- Security - Updated dependencies to resolve known security advisories.

## v0.12.0 - 2026-09-06

- Updates - Installed alpha and beta builds now stay on the Beta release feed until you explicitly choose another one, and Settings shows each Stable/Beta, Latest/Pre-release slot directly with the installed build marked.
- macOS - Replaced the legacy-only app icon with an Icon Composer package, fixing the light-plate rendering introduced by macOS 26.6.2 while retaining the appropriate padded icon for macOS 15 and earlier.
- Packaging - Release and preview builds now select Xcode 26 for Icon Composer compilation and verify the generated catalog and legacy icon before packaging.

## v0.11.0 - 2026-09-03

- Changes - Refined partial staging with separate hunk and line controls, drag-to-select runs, and clearer indicators of how much of each hunk is staged.
- Image Diff - Added full-size before/after/diff viewing, pixel-level comparisons, shared zoom and pan, and copy actions for image revisions.
- Reset to Remote - Made destructive resets safer by prioritizing the branch's upstream, showing exactly which commits would be left behind, and offering an explicit fresh-fetch action.
- Sync - Added a persistent activity panel and clearer queued, in-progress, and completed states for bulk repository synchronization.
- macOS - Normalized Dock icon padding so PwrGit has a consistent native size across supported macOS releases.
- Desktop - Updated the packaged Electron runtime to 41.10.7 and aligned the release builder with that runtime.
- Packaging - Enforced the seven-day dependency maturity policy in CI and at the start of release packaging, catching immature dependencies before an expensive release build begins.

## v0.10.0 - 2026-08-31

- File History and Blame - Added rename-aware file history, per-revision file viewing, and line-level blame from the Command Palette, changed-file menus, and diffs.
- Changes - Added Git-native hunk and line staging and unstaging, with snapshot checks that safely refresh stale selections instead of applying them to changed content.
- Updates - **Help → Check for Updates** now answers in a toast with a direct **Restart** action when an update is ready; development builds can preview the full flow safely.
- Git LFS - Replaced the recurring banner with an at-a-glance repository header status and targeted repair guidance that does not shift the workspace.
- Repositories - Protected scanned repositories, pins, and custom ordering when a configured scan location is temporarily unavailable or empty.
- Packaging - Added a shipped-dependency license policy gate and embedded-Git source disclosure so an unexpected license change cannot silently pass packaging checks.

## v0.9.0 - 2026-08-30

- Sync - Added profile-wide **Fetch all** and **Try pull all**, with per-repository progress, cancellation, and conservative fast-forwards that only update clean, tracked worktrees.
- Tags - Added fast tag browsing and search, reviewed local and remote tag management, and a direct **Tag this commit…** action in the commit graph.
- Tags - Improved tag creation so you can select `HEAD`, a branch, an existing tag, or another revision and review the resolved commit before creating the tag.
- Git Operations - Added a live rail banner for in-progress merges, rebases, cherry-picks, reverts, and patches, with safe Continue and Abort actions and clearer conflict context.
- Worktrees - Fixed Windows worktree removal so background Git launcher processes do not leave an otherwise removable directory locked.
- Repositories - Fixed dangling remote default-branch references so pruning a deleted upstream branch no longer breaks the commit graph.
- Clone - Made the default clone destination and the exact folder PwrGit will create more obvious before you start.
- Desktop - Improved fresh-install reliability and speed by staging the packaged SQLite binary instead of compiling it locally.

## v0.8.0 - 2026-08-27

- Repositories - Added a Focused lens that brings your current, pinned, recently viewed, and active repositories and worktrees to the front.
- Branches - Added safe local branch rename and deletion actions, with protections for checked-out worktrees, unmerged changes, and remote branches.
- Submodules - Added detailed, read-only submodule status in Changes, including pins, checked-out state, divergence, dirtiness, and configuration drift.
- Profiles - Added safe profile deletion that removes PwrGit's profile data while leaving your Git repositories on disk untouched.
- Appearance - Added System, Dark, and Light themes globally and per profile, including synchronized window chrome.
- Help and Support - Added an About experience with copyable runtime details and direct links to documentation, support, issue reporting, and private security reporting.
- Clone and Fork - Improved cancellation, cleanup, and retry behavior across clone and fork flows.
- Reliability - Added recovery controls for failed profile, repository, and forge reads; concurrent fetches now retry once when another Git process advances a remote-tracking ref.
- Forges - Made private-repository lookup errors clearer, explaining that a 404 can also mean the signed-in account lacks access.
- Windows - Updated keyboard shortcuts, file-manager wording, and path labels to use Windows-native conventions.
- Integrations - Added a read-only MCP server for repository and checkout discovery, plus normalized pull-request, CI, conflict, and review status resources.
- Desktop - Updated the packaged Electron runtime to 41.10.6 and aligned the release build with that runtime.

## v0.7.0 - 2026-08-23

- Updates - Added **Help → Check for Updates**, so you can manually recheck for a new PwrGit release at any time.
- Clone - Added support for cloning local repositories and filesystem paths, including home-relative and Windows/UNC paths; empty repositories now open without history errors.
- Windows - Fixed the Add or Remove Programs entry to show the clean product name rather than repeating the installed version.
- Security - Updated transitive dependencies to resolve known vulnerability alerts.
- Packaging - Pinned the desktop build toolchain for more reproducible signed releases.
- Open Source - Added the project README, contribution and security guidance, community policies, and issue/PR templates.

## v0.6.0 - 2026-08-20

- Repositories - Added forking from inside PwrGit, plus identity marks showing whether each repository is public, private, or internal, and whether it is a fork.
- GitLab - Added merge-request status alongside GitHub pull requests, so change-request state appears whichever host a remote points at.
- Settings - Added a Forges pane that reports each forge's connection state, names the exact command to install it or sign in, and lists what that forge supports.
- Pull Requests - Improved the pull-request card with diff size, commit count, branch names, and timestamps, so hovering a PR chip shows real detail instead of a bare title.
- Clone - Opening the clone dialog is now immediate, searching the forge as you type instead of enumerating every owner up front.
- Commit Graph - Fixed branches that are behind their upstream so the commits they are missing are drawn, not just the trunk's.
- Diff - Improved the diff pane header with a close (✕) control in place of the back button, and Escape now closes the pane.
- Updates - Fixed repeated update checks failing with a GitHub error; release information is now cached and shared across the app, and revalidated without spending the request budget.
- macOS - Fixed the app icon's smallest sizes so PwrGit renders correctly in Finder list view and the sidebar.

## v0.5.0 - 2026-08-18

- Changes - Added image previews, live refresh after staging or external edits, folder grouping, and safe discard for an entire folder.
- Changes - Added **Add to .gitignore** in the right-click menu for untracked files and folders; large change sets now stay responsive, retain accurate totals, and identify the folder most worth ignoring.
- Commit Graph - Added actions for branches directly from Lineage, including creating a branch from any commit.
- Branches and Worktrees - Added Command Palette search for local branches without a worktree, paired the branch list with the selected worktree, and immediately select newly created worktrees.
- Worktrees - Show a worktree's folder name when it differs from its branch name, making linked checkouts easier to distinguish.
- Repositories - Page remote branches instead of loading every ref at once, keeping large repositories responsive.
- Desktop - Remember the selected sidebar lens across restarts and refined pane, sidebar, and title-bar details.
- Updates - Updated the packaged Electron runtime to 41.10.5 and refreshed bundled Git and desktop dependencies.

## v0.4.0 - 2026-08-17

- Remotes - Fixed empty repositories so **Manage remotes and remote branches…** remains available, letting you add the first remote without a workaround.
- Windows - Fixed the title-bar divider so it continues beneath the native window controls, including in auxiliary windows.

## v0.3.0 - 2026-08-16

- Clone and Sync - Added guided repository cloning with progressive destination and progress feedback, plus recovery from HTTPS pull authentication failures by switching to SSH.
- Branch Recovery - Added safe branch reset to a fetched remote, an isolated rebase dry run, clearer pull phases, and a single action to discard all local changes.
- Worktrees - Improved worktree navigation, ordering, refresh behavior, pinned-repository organization, remote-branch visibility, and a calmer collapsed sidebar by default.
- Commit Graph - Improved remote-only and detached-HEAD history, pull-request landing lanes, branch-stack compaction, and command-palette search for commits and exact SHAs.
- Desktop - Refined the PwrGit sidebar, repository header, palette, Windows window chrome, and WCAG 2.1 AA accessibility behavior.
- Updates - Added Stable and Beta update trains and completed the signed Windows release path alongside the packaged Electron runtime update.

## v0.2.0 - 2026-08-03

- Commit Context - Added proof-backed GitHub identities and cached avatar thumbnails, so commit details can show a trusted GitHub login immediately while retaining local Git authorship as a safe fallback.
- Commit Graph - Improved live commit context, copy and change actions, branch-tip accuracy, and pull-request status updates without requiring a full repository reload.
- Worktrees - Added sidebar refresh for external worktree changes, safer removal alongside active Git state checks, and clearer feedback when a linked-worktree entry is cleaned up.
- Sync - Added an actionable recovery flow for diverged pulls, including a safe choice to rebase local commits or reset to the inspected remote tip after confirmation.
- Search - Added pin controls to the ⌘F overlay and puts pinned repositories first when browsing without a search query.
- Packaging - Added the final PwrGit app, Dock, tray, and DMG artwork, plus bundled MIT and third-party license notices.

## v0.1.0 - 2026-07-29

- Commit Graph - Added focused commit navigation, integrated pull-request and worktree context, and fast full-text search across repository history.
- Repository browsing - Improved branch, checkout, and worktree reconciliation so PwrGit stays accurate when repositories change outside the app.
- Sync - Added progress states, actionable error toasts, and a Logs window for fetch, pull, and push failures.
- Settings - Added General, Profiles, Experimental, and Memory/CPU preference panes.
- Minor - Updated bundled dependencies and refined repository navigation throughout the app.

## v0.0.1-alpha.0 - 2026-07-27

First packaged pre-release of PwrGit — a cross-platform Electron git client in
the Pwr family.

- Repository browsing - Commit lineage graph, branch switching, worktree
  management, and working-tree views backed by an embedded git (dugite) and a
  local SQLite state store.
- Diff viewer - File diffs with search and reveal-in-view support.
- Sync - Fetch/pull/push with busy spinners, error toasts, and a Logs window
  for diagnosing silent failures.
- Packaging - Signed + notarized macOS universal DMG/ZIP and a Windows x64
  NSIS installer, published to GitHub Releases as pre-releases.
