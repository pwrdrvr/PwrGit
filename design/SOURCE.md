# PwrGit design bundle — provenance

This directory is a checked-in copy of the PwrGit project in
[Claude Design](https://claude.ai/design). It exists so that anyone **without**
Claude Design access can read the design from the repo. Being out of date is the
failure mode that matters here — if you change the design, re-export.

**The project is the source of truth; prefer working in it.** The repo copy is
a mirror, not the original. When Claude Design is reachable — and from Claude
Code and Claude Desktop it is, see the next section — a design change belongs
in the project, with this directory updated to match. Hand-authoring a
`.dc.html` here and never pushing it up is how the mirror and the original
drift apart, and the mirror is the one that loses.

## Source

- Project: **PwrGit** — <https://claude.ai/design/p/88030015-bdd6-424d-8202-005feb3cee12>
- **Moved on 2026-11-05** to a claude.ai canvas:
  <https://claude.ai/code/artifact/483c1a30-a6ba-4382-ac7d-647c355d01b5>. The
  Claude Design MCP now refuses writes ("this project has moved to
  claude.ai"). Add a board by publishing it as a page under `project/` with the
  Artifact tool. The canvas has no chat threads, so a design round's brief
  and open questions go on the board as turn 0.
- Exported: **2026-09-21**.
- Reflects the project's "as built" reconciliation pass of **2026-09-02**, which
  checked the design against `apps/desktop/src/renderer/src/**` and
  `styles/tokens.css` at `main @ bc11343`. The coverage index's sections 2 and
  3 were swept again on **2026-09-20**, against every artboard in the project
  and every renderer component added since, at `main @ 9889543f`; its section 1
  and the baseline artboard were not re-verified.

Sibling projects, for reference — **do not export these here**: PwrSnap
`019deed3-8009-7107-bd1e-68bcd3fd192f`, PwrAgent `019df437-879b-7ea9-89a7-aa689d28f06f`,
and the shared PwrDrvr Design System `019debaf-c070-7afe-98db-4c9bbe10e72b`.

## Reaching the project from Claude Code or Claude Desktop

Use the **`DesignSync`** tool with the project id above. It reads and writes
this project — `get_project` reports `canEdit: true`, `list_files` and
`get_file` pull content down, and `finalize_plan` followed by `write_files`
pushes content up. Both directions work; neither needs a browser or a zip.

Two things mislead people into concluding otherwise, and both have cost real
sessions:

- **`list_projects` does not return PwrGit.** That call is filtered to
  `PROJECT_TYPE_DESIGN_SYSTEM`, and PwrGit is a plain `PROJECT_TYPE_PROJECT`.
  An empty or PwrGit-less listing is not evidence the project is missing or
  unreachable — address it by id and it answers.
- **A session without the `claude-design` MCP server can still reach the
  project.** Where that server is connected (the Claude desktop app's Code tab
  has it), `mcp__claude-design__*` reaches the project by id too: `list_files`,
  `read_file`, `render_preview`, `finalize_plan`, `write_files`. Where it is
  not, a step that names it reads as "Claude Design cannot be reached from this
  session". It can: `DesignSync` by id is the other route, and step 2 of "How
  to re-export" below covers both.

`finalize_plan` wants a `deletes` array even when it is empty, and its
`localDir` is the directory `write_files` may read `localPath` values from —
point it at whatever root actually contains the files you are pushing.

**One prerequisite, once per machine.** `DesignSync` refuses with HTTP 403
until `/design-login` has been run in an *interactive* Claude Code session; a
non-interactive session cannot run it. A 403 means "this machine has not
logged in yet", not "the project is unreachable" — and once it is done, it
stays done.

**A new design goes into the project, not only into this folder.** Adding an
artboard to the existing project is ordinary, supported work — several of the
files listed below arrived exactly that way. See "Authored here first".

The one thing an agent cannot do from here is manipulate the canvas directly:
no dragging, no click-to-select, no properties panel. It authors `.dc.html`
source and syncs it; a person does the visual editing in Claude Design
afterwards. That is a limit on *how* the design is made, not on *where* it can
live.

## Where to start

**[PwrGit As-Built Coverage.dc.html](PwrGit%20As-Built%20Coverage.dc.html)** is
the index. It lists every shipped renderer surface, says which artboard draws it,
records where the retired wireframe disagreed with the code, and names the
artboards, or turns of them, that draw something which has not shipped. Read it
first.

| File | What it is |
|---|---|
| `PwrGit App Baseline.dc.html` | **Current** main window — sidebar, lineage graph, right rail. Interactive. |
| `PwrGit As-Built Coverage.dc.html` | Surface-by-surface coverage map + the wireframe-vs-code drift table + what is drawn but not shipped. |
| `Hunk Lane Staging.dc.html` | Two-lane hunk/line staging gutter. |
| `Image Diff Lightbox.dc.html` | Binary image diff — inline layout rule, lightbox, pixel compare. |
| `Reset to Remote - UX Review.dc.html` | Reset-to-remote findings and redesign. |
| `Reset to Remote - Forks - UX Review.dc.html` | The same dialog on a fork: why it opened on `origin/main` when that was identical to `main`, why "Last fetched moments ago" was true only of `origin` while `upstream/main` was 19 minutes stale, and the fork-source card, per-remote fetch coverage and leased push back to the fork that fix it. Interactive. |
| `Fork Sync - UX Review.dc.html` | Why a fork's `main` read "up to date" while its source was 10 commits ahead &mdash; the header measured it against the fork itself, and Fetch never asked `upstream` &mdash; and where a one-click catch-up belongs: a separate chip, a split Pull whose default syncs, a Pull that only pulls, or a button that reads Sync. Then the recommended split Pull through its states: the arrow menu, syncing, the receipt, a refused push, a `main` with commits of its own, where no arrow appears, and the narrow header. Turn 3 reviews the build against the running app: a numbered defect list, a measured fit ladder that keeps the upstream chip down to a 298px pane, tooltips on Pull, its arrow and the chip, the collapsed panel's button moved into the row, a lineage toolbar that steps down instead of wrapping, the fork count in the sidebar, and what re-reads each count. Turn 3 is redrawn as shipped in #359, with measured widths. Interactive. |
| `Refresh Affordances - Normalization.dc.html` | The six refresh/fetch controls, why they diverged, and the one busy language that replaced them. |
| `Settings Updates.dc.html` | Settings › Updates — the four-slot release matrix, and the two-control layout it replaced. |
| `Settings Forges - UX Review.dc.html` | Settings › Forges — the pane's measured layout defects, and the per-product sections that replace the one interleaved host list. |
| `Focused Lens Stability - UX Review.dc.html` | The Focused lens re-sorting under the pointer &mdash; the ladder rule that fires on click, the options weighed, and a live prototype of the hold. |
| `Fetch Status Popover - UX Review.dc.html` | Why the fetch/pull status card was never seen &mdash; the four gates it stood behind &mdash; and the click-pinned lifecycle that replaces them, with the settled receipt, the countdown rail, and a live prototype of the dismissal rules. Turn&nbsp;4 is the review after use: why the running card is unreadable, and the accumulating phase list that makes the receipt out of it. |
| `Tag Chips and Locate - UX Review.dc.html` | The lineage tag chip and the tag locator — chip vocabulary, the light-theme contrast the accent tint could not hold, and the sidebar action column. |
| `Onboarding Wizard.dc.html` | The first-run wizard — step model, the four steps, the scan explained, and the Done payoff. Interactive. |
| `Branch Switching and Ref Relevance - UX Review.dc.html` | Where "switch my checkout to this branch" was missing, the relevance ladder the six-row branch slices are spent on, the one guarded switch path, and the three answers a dirty checkout can give. |
| `Palette Kind Glyphs - UX Review.dc.html` | The &#8984;K palette's leading kind glyph &mdash; why branch and worktree do not separate at 15&nbsp;px, the channels that survive that size, the labels that shipped, and the redraws offered for worktree and for the remote branch that never had a mark of its own. Interactive. |
| `Text Glyph Icons - UX Review.dc.html` | Every icon the renderer drew as a Unicode character instead of an SVG &mdash; the audit (which bundled face has it, the face it was set in, and the font `CSS.getPlatformFontsForNode` says drew it on macOS), the shipped marks rasterised at 1&times; and magnified, what was kept as typography and why, then the `lib/*Glyph.tsx` replacements as raster pairs and beside their neighbours. Interactive. |
| `Change Requests in Refs - UX Review.dc.html` | Why the refs browser cannot find a pull request by its number, the open-change-request cache that fixes it, and the three places PRs could live in the browser: matched on the Branches tab, a Pull requests / Merge requests sibling tab, or both with per-tab match counts. Interactive. |
| `Change Requests in Sidebar - UX Review.dc.html` | Pull requests and merge requests as a sidebar section per repo, between Worktrees and Branches. Why the open list (one list call per repo) lived only behind the refs browser and was only ever asked of `origin`; three layouts (Local / Remote only tabs, two groups, one flat list) with two groups recommended; the row, its hover verbs and a measured narrow ladder; a remote lens that appears only when a fork or mirror has open PRs on more than one remote, with per-row remote chips and PRs and MRs in one list; #381 into a worktree through the seeded New worktree dialog and through ⌘K; and the API budget: list calls only, keyed by forge repository. Written here and pushed up; light theme; titles from PwrGit's open list on 2026-10-04, everything else invented. Interactive. |
| `Change Request View - UX Review.dc.html` | Selecting a pull or merge request in the sidebar instead of being sent to its worktree. Why a click that leaves the list loses the reader's place, and why the diff needs no worktree (git already has it, or one fetch does); three models (a PR as a selectable place, a peek sheet, a split list) with the place recommended; the PR view's header, the provenance line for a local branch ahead of, behind or diverged from the forge's head, and the rail as files and commits; what a click fetches and when the arrow keys may; and the rows' verbs kept on Enter and double-click. Written here and pushed up; light theme; everything invented. Interactive. |
| `Branch Row Actions - UX Review.dc.html` | Why one branch row in the refs browser sits out of line with its neighbours (each row resolves its own `auto` actions column), how many verbs should stay on the row (one, two, or an icon toolbar, with a `⋮` menu for the rest), and how a branch is pinned from a branch row and from &#8984;K. Interactive. |
| `Git Runtime Settings - UX Review.dc.html` | Settings &rsaquo; General &rsaquo; Git runtime &mdash; the read-only card that names which Git and Git LFS PwrGit runs. The card reproduced at shipped size at both the 760&nbsp;px column and the Settings window's own 760&nbsp;px minimum, five findings against it, the redraw, and the state table it should answer. |
| `Agent History Editing - UX Review.dc.html` | A review of open PR #149's agent-assisted rebase &mdash; six findings against its review-only agent panel &mdash; and a counter-proposal: the agent proposes a history, PwrGit proves it (every commit once, a clean isolated replay, an identical tree), you apply it. Squash messages, &#10022;&nbsp;Tidy, the failure paths, and where the agent is chosen. A proposal; nothing in it is built. Interactive. |
| `Multi-Stash Rail - UX Review.dc.html` | The right rail's Stashes tab at its real widths &mdash; the third tab that pushed the collapse button off the rail, the pull-recovery chip that was always ellipsized away, the clipped stat column, the options for fitting the tab strip into 280&nbsp;px, and the behaviour fixes behind them. Interactive. |
| `Fork From Here - UX Review.dc.html` | Why the sidebar's Fork&hellip; opened on an empty search for a checkout you cannot push to, and why nothing else offered to fork it &mdash; a forge lookup never made for a repository added mid-session, and fork verbs that waited on its answer. Then the entry points that no longer wait: the repo row's kebab and right-click menu, the origin row's fork button, the worktree header's &#8942; item, and a seeded Fork&hellip; dialog with a Fork in place bridge. Interactive. |
| `Fork While Cloning - UX Review.dc.html` | Why Clone marked a repository read-only and cloned it anyway, never asking whether your fork already existed, and why Fork&hellip; on a checkout already on disk still defaulted to cloning a second copy. Then a &ldquo;Clone from&rdquo; pair (the original, or your fork) in every state the forge can answer, and Fork&hellip;'s in-place mode, whose primary button becomes Fork in place. Interactive. |
| `Upstream When Cloning a Fork - UX Review.dc.html` | Why cloning a repository that is already your fork left its original behind (SSH and HTTPS added no `upstream`; the GitHub CLI did, so the same pick gave two different checkouts). Three placements, with an on-by-default option row recommended; that row opted out, for a fork of a fork (parent or root), with the GitHub CLI's own `upstream` reused, and when only the remote fails; and the build list. Interactive. |
| `Clone Dialog Layout Shift - UX Review.dc.html` | Why Clone with, Check out to and the Clone button jumped 66&ndash;171&nbsp;px a second after a repository was picked: the "Clone from" pair waited on an account lookup the pick started, a search row could not say it was a fork, and preflight could switch the default to your fork and add "Fork into". Four fixes weighed (a fixed slot, rows below Check out to, holding the sections, knowing the shape at the pick) with the last recommended, drawn state by state, and a before/after table of nine measured scenarios. |
| `Fork Tracking Repair - UX Review.dc.html` | A review of #379's tracking repair, which explained a branch left pulling from and pushing to the original only in Git's words (&ldquo;Track origin/main&rdquo;). Three ways to draw where the branch pulls from and pushes to, now and after, with 2b's Now/After strips recommended; the same dialog opened from Pull and from Remotes; the receipt; and the chooser for a checkout holding more than one fork you can push to. Interactive. |
| `Fork Route Graphic - UX Review.dc.html` | Where else the Now/After route from Fork Tracking Repair earns its place: a survey of every surface that says where a branch pulls from and pushes to, with a verdict on each. Then the ones that ship: Fork&hellip;'s plan drawn as Now and After strips, Publish naming each remote by repository and offering Fork&hellip; before a refused push, the Remotes card's route in the healthy case too, and a one-line route under each Pull menu choice. Interactive. |
| `Bulk Sync Progress - UX Review.dc.html` | Why the Try pull all / Fetch all repos dialog, which knows its repository count before the first Git command, showed progress only as a fraction in a corner and three chips in scheduler words; three places a determinate bar could live; the recommended one through a whole run, from the first repository to the receipt; and the rules it was built by. Interactive. |
| `Fetch Toast and Scope - UX Review.dc.html` | Follows Bulk Sync Progress. Why a 16-second Fetch all held the whole window (the backdrop ignored clicks, and Escape cancelled the run); the run moved out of the dialog so it can minimise to a toast and expand back, with the motion between them and the remembered view (a first run shrinks itself once); then Fetch &#9662;, a split button whose face runs a sticky scope (all, or the Focused list as &ldquo;recent&rdquo;) and whose menu also sets an automatic interval, with timed runs kept quiet. Written here and pushed up on 2026-10-27, with its design thread "Fetch Toast and Scope" in the project; the project copy was verified at the same byte count. Static; everything invented. |
| `Sync Split Button - UX Review.dc.html` | Follows Fetch Toast and Scope. Why the sync button's chevron lit up as a separate three-sided orange box (two bordered buttons butted together, so hover, open, focus and busy were all drawn per half), measured against PwrAgnt's composer Send pill; the proposal makes the split one bordered control with two clipped zones, a rest-only seam, per-zone hover fill, an open state with a tinted chevron and an up caret, one focus ring, and a busy outline. Written here and pushed up on 2026-10-28, with its design thread "Sync Split Button" in the project. Static; everything invented. |
| `Bulk Sync Toast Header - UX Review.dc.html` | Follows Sync Split Button. Why the finished bulk-sync toast confused: a circled red cross (`StatusMark`) at the left read as a second close beside the real Dismiss, the actions floated to the middle of a three-line card, and expand and Dismiss sat as 24px boxes 8px apart. Set beside `.app-toast` and the remote-activity card (both pin actions to the top row, neither draws a mark), the proposal takes the remote-activity header: headline at the left edge, clock + Show details + Dismiss on its line, counts two to a row beneath, no mark in any state, 20px buttons 2px apart. Written here and pushed up on 2026-10-28, with its design thread "Bulk Sync Toast Header" in the project. Static; everything invented. |
| `Person Card - UX Review.dc.html` | Who wrote this commit? The lineage byline that had a hand cursor and no action, four answers to it (the card from what PwrGit already knows, one with a GitHub profile section, one that filters the graph to one author, and a live prototype of all three), and the recommended card in every state it can be in: proven, proven with no photo, no linked account, yours, and a forge that cannot link commits to accounts. Then the wiring it borrows from the PR and SHA chips, and main's people store, the only thing that asks a forge about an author. Turn 3 retires "proven": a forge match reads "Matched to this GitHub account, not verified", and green "Signed commit verified by GitHub" is kept for a commit GitHub verified whose committer is its author. Interactive. |
| `Finished Branches - UX Review.dc.html` | Why the sidebar's `↑2` and `225 gone` could not be clicked, why garbage collection and `fetch --prune` never remove a gone branch, and why Maintenance › Local branches declined every squash merge. Then the counts as filter chips, a status filter in the refs browser, the evidence rules (a merged PR whose final head *is* the local tip), the redrawn review with an age guard, and garbage collection's hand-off to it. Interactive. |
| `Worktree List Cap - UX Review.dc.html` | Why Other worktrees is the one sidebar list with no cap, and why its Recent order puts already-merged work on top; a slice of six in-flight rows with a Finished count and View all into a new Worktrees tab of the refs browser; the "finished" predicate (landed, clean, nothing unshipped); ghost rows for a selection outside the six, reusing Back Forward Navigation's rules; and the gone-versus-PR-chip precedence, with a gone transition forcing a PR refresh. Interactive. |
| `Sidebar Repo Index - UX Review.dc.html` | Why finding one repository in the sidebar took an unpredictable scroll: every repository you opened stays open, so the distance to any other is the sum of what you opened above it, and the sticky header only names the block you are in. Prior art (docs-site scroll-spy, VS Code sticky scroll and breadcrumbs, Discord's rail, A&ndash;Z indexes, minimaps, NN/g on accordions, and the multi-repo Git clients, none of which keeps many open repositories in one tree). Five navigators at 430, 320 and 240&nbsp;px, with a name-only index column beside the tree recommended. Then its measured fit ladder (natural width, then every pixel past the tree's 240&nbsp;px floor, then hidden below the probe's 7ch), a jump that selects, opens and scrolls, the blank tail that lets the last repository reach the top, the rules table, and keyboard and accessibility. Turn 6 is the review after first use: a jump that didn't select left two names tinted, which read as two selections, and the column needed a resize grip. Written here and pushed up; light theme; everything invented. Interactive. |
| `Repo Index Reorder - UX Review.dc.html` | Follows Sidebar Repo Index. Ports PwrAgnt #3260 (drag project-index names to reorder pins) to PwrGit's model, where only the Pinned lens is hand-ordered. Turn 1 compares the two apps; turn 2 draws three ports and recommends 2a: names drag only in the Pinned lens, inside their folder group, through the tree's own `useListReorder` instance, so held and aimed state shows in both views and a name can drop on a tree row. Turn 3 draws 2a's states (rest, held and aimed, refused across a folder label, other lenses, &#8984;&#8679;&#8595;). Written here and pushed up on 2026-11-02. Its screen-reader caption in 3e paraphrases `movedMessage`. Static; dark theme; everything invented. |
| `Pinned Repos Lead Every Lens - UX Review.dc.html` | Follows Repo Index Reorder and reverses its 2b. The operator asked for PwrAgnt's model: pinned repositories at the top of the index and the tree in every lens, not only in the Pinned lens. Turn 0 quotes the ask and lists assumptions and open questions (the canvas has no chat threads). Turn 1 compares All today, PwrAgnt's project index and the proposal (1c). Turn 2 is the per-lens order table. Turn 3 draws the drops across the seam (move, pin, unpin), the ghost Pin slot offered while nothing is pinned (3d, added the same day at the operator's request), and what is left out (tilted card, drop flash). Turn 4 recommends a Pinned group above the folder groups (4a). Written here and published to the claude.ai canvas on 2026-11-17. Static; dark theme; everything invented. |
| `Repo Index Context Menu - UX Review.dc.html` | Follows Pinned Repos Lead Every Lens. The operator asked for PwrAgnt's project-index right-click menu, "similar / same in implementation". Turn 0 quotes the ask and lists assumptions and the open question (sentence case and `.pop-menu` density kept). Turn 1 shows today (no menu on an index name) beside PwrAgnt's menu, redrawn from the operator's screenshot. Turn 2 recommends the repository row's own menu opened from the name, gaining Pin/Unpin and, for a pin, Move up/down with their keys (2a, 2b), and rejects an index-only list (2c). Turn 3 maps each PwrAgnt entry. Written here and published to the claude.ai canvas on 2026-11-17. Static; dark theme; everything invented. |
| `Sidebar Section Headings - UX Review.dc.html` | Why the sidebar's section headings collided, clipped and wrapped once the repository index narrowed the tree: the Branches total shrank under its counts, the "on main" variant clipped them, and "Pull requests" broke onto two centred lines, each drawn with the app's own heading CSS at the section widths a sidebar produces (270, 222, 194&nbsp;px). Four ways to fit a heading, with a measured ladder per repository block recommended (short nouns, then glyph labels, then the least urgent counts fold into a +N chip), the repository row's own two steps, the rules, and a live prototype that runs `useStepLadder`'s loop. Written here and pushed up; light theme; everything invented. Interactive. |
| `Maintenance Combined - UX Review.dc.html` | Repository maintenance's Combined tab: why a run could not say which step it was on, why the branch review listed all 82 repositories, and why it stopped showing the rules it had applied. Then one anatomy for all four tabs, the plan as numbered step cards that become a step rail during the run, a rules-in-force strip above every review, cards only for repositories that propose something, a per-step receipt, and the Worktrees tab brought in line with its siblings. Written here and pushed up; all data is invented. |
| `Removal Errors - UX Review.dc.html` | How Repository maintenance reports a worktree it could not remove. Why a removal froze the app for 34&nbsp;s and then said only &ldquo;Some worktrees were not removed&rdquo;: a synchronous `rmSync` fallback on the main process, a raw `EACCES` in a stacked dialog, and a `.modal__error` line whose inset rule never matched. Then live removal progress in the dialog; an inline outcome card that names each worktree, the reason in plain words, its path and what is left on disk, with Reveal, Retry, Details and View log (three placements, **3a** recommended); the all-failed, single-failure and kept-with-changes variants; and the shared card's anatomy, tokens, copy rules and reason table, applied to the Local branches and Garbage collection steps. Dark theme; everything invented. |
| `Git Discovery - UX Review.dc.html` | Git features PwrGit runs or could use but never mentions &mdash; hooks, `.git/info/exclude` and the global excludes file, and fifteen more &mdash; and one discovery system for all of them: a receipt only when Git has acted, one explain popover, a per-repo Repository setup sheet reached from a hooks chip beside LFS, and Settings &rsaquo; Git defaults that show the `git config` line they write. The rejected-commit panel, the hook map, the three-destination Ignore&hellip; dialog, and an ignore-rule path tester. Turn 6 is the as-built L1 popover that could not be reached, and the bridge-plus-pin rule that fixes it. Interactive. |
| `Back Forward Navigation - UX Review.dc.html` | Back/Forward for PwrGit. Why one double&#8209;click on a PR row lost your place: there is no history, and the reveal forces the 190&#8209;row Other worktrees disclosure open and saves it open. Then PwrAgnt's `.history-nav` pair in the title bar, with a right&#8209;click list of places; what an entry is (a worktree selection, with the open commit and a sidebar anchor riding on it); Back restoring the row you acted from; and ghost rows that show a capped&#8209;away worktree or ref without opening its list, anchored so nothing moves under the pointer. Written here and pushed up; light theme; PR numbers and branch names follow the PwrAgnt sidebar screenshot that prompted it, the rest is invented. Interactive. |
| `Worktree Chip Glyphs - UX Review.dc.html` | Why the worktree holder chip's `⌂` and `⑂` looked wrong: neither character is in a bundled face, so an OS fallback font drew them, and the sidebar's PR chip drew `⌂` for every worktree. Then the four ways to draw primary vs linked worktree (house plus the palette's 3a mark recommended), and where it lands: one branch, worktree, checkout and repository drawing on every surface. Written here and pushed up; every specimen is live SVG and contrived names, no captures. |
| `Remove and Hide Repository - UX Review.dc.html` | Two ways to get a repository out of the way. Hide: the row menu with and without hint lines, the state after a hide (no confirmation; an Undo toast), and where a hidden repository is still counted. Remove: the guided review dialog &mdash; what moves to the Trash and what the remote keeps, a verdict per checkout (safe, at risk, blocked), Push first / Keep / Discard, the partial removal that keeps the main checkout, the name gate, progress and the result states &mdash; then three places to find hidden repositories (a sidebar footer list, a Settings card, an exact-name &#8984;K row) and the map of every surface that excludes them. Written here and pushed up; everything invented. Interactive. |
| `Sidebar Header Toolbar - UX Review.dc.html` | Why the controls above the repo list took 252px in five rows and four button styles, with use frequency running backwards; three ways to tighten them (one sidebar row with search, search in the title strip with one labelled row, everything behind a menu); the recommended 2b drawn at narrow widths with its measured step-down ladders for the strip's field and the row; the Add menu with disabled-entry hints; and the day-one empty list that carries Add folders. Interactive. |
| `Commit Identity and Signing - UX Review.dc.html` | Who a commit is recorded as, and whether it is signed. Why the rail's `as …` line names the profile rather than what Git will write: `author.email` and inherited `GIT_AUTHOR_*` beat PwrGit's `-c user.email`. Why "no identity" fails on Linux but makes up `user@host.local` on macOS. Then the footer as a quiet button with an identity-details popover answering three questions, a sticky launch notice for a machine with no Git identity, Settings › Profiles cards that preview every `git config` write, a commit-signing nudge built on the forge verdict PwrGit already fetches, and a state contract with open decisions. Sections 1&ndash;4 are built (pwrdrvr/PwrGit#448); the signing nudges, card and badge in section 5 are not. Interactive. |
| `Git Identity by Folder - UX Review.dc.html` | Round 2 of commit identity: Git's identity per profile folder. What isolated-`HOME` probes showed about `includeIf "gitdir/i:…"` (an included file reports scope `global` and names itself; a `[user]` written after the include wins; a repo's own `user.email` beats it; worktrees follow their main repo). Why overlapping profile roots are refused. Then the profile popup's "Git outside PwrGit" row in six states, the Settings › Profiles › By folder card off and on, the previewed writes (turn on, remove a repo override, the profile editor's overlap refusal and sync disclosure), a live prototype, and the command contract. Built in the PR that adds it. Interactive. |
| `Tracking Another Remote - UX Review.dc.html` | Why typing `main` in the branch switcher could not reach another remote's `main` (a remote branch with a local namesake was hidden as redundant), and the fix: that copy becomes an option behind a split tracking chip on the local row, with a remote menu (same commit / fast-forward / ahead / diverged), a review step inside the overlay that says what leaves, what arrives and where uncommitted work goes (never a stash up front: `merge --ff-only` / `reset --keep` refuse atomically), and a copy branch when a leaving commit is on no remote. Then the Pull side: a fork that moved on from its original (`origin` ahead, nothing new upstream) asked once in the Pull card whether to pull from the fork only, with upstream work arriving PR by PR rather than through Pull. Written here and pushed up; contrived disktree / PwrDisk names from the report. Interactive. |
| `Published Tags - UX Review.dc.html` | A tag re-cut on origin stayed at its old object after Fetch and Pull, and forcing every fetch with `--tags --force` was the wrong fix (it overrides `tagOpt`, downloads tag-only histories and lets the last remote fetched rewrite a shared name). The replacement: a published remote per repository, PwrGit's per-remote snapshot beside Git's one tag namespace, a freshness contract for when the remote is listed, the Tags tab's source strip, filters and four row states, and the one-tag Take / Keep local / Download / Restore flows with the previous value pinned under `refs/pwrgit/replaced-tags/`. Written here, pushed up through the `claude-design` MCP, and byte-matched against the served copy. Contrived names. |
| `Moved Tags Where You Look - UX Review.dc.html` | PwrAgent's v1.4.1 was re-cut on origin and PwrGit's check recorded it, but the only signal was the "N tags differ" count line, while the tag's sidebar row and lineage chip both looked current. Findings from PwrGit's own database, the sidebar row marked with a struck hash and an `origin <sha>` chip that opens the Tags tab's Take, and the lineage's moved chip plus a dashed chip where the published tag points. Written here and added as a page of the PwrGit design project, now a claude.ai artifact. Contrived names in 2a–3a. |
| `Maintenance Continues Past Errors - UX Review.dc.html` | Review of PR #528, where one retained branch stopped Combined maintenance before garbage collection and the receipt listed only what was deleted. The PR keeps the run going past per-repository review and deletion failures. Its first draft reported them in a second, generic &ldquo;Needs attention&rdquo; box. The redraw reuses the shared outcome card from `Removal Errors` turn 5, one per step and in step order: count headlines, `repo · branch` rows with the reviewed tip, plain reasons with Git's own text behind Details, a row list that scrolls once there are 27 failures, and step lines that count branches. Turn 4 (2026-11-19): the Clones card listed one row per repository (its count sentence), dropping the worktree, its path and Git's text; each failed worktree is now its own row with its path, a plain reason, Git's words and exit code behind Details, row Copy and card Copy all / View log, and the same lines in main.log. Light theme, matching the PR's harness screenshots; written here and pushed up; all data is invented. |
| `New User Journey - UX Review.dc.html` | Getting a new user's repositories in. Three ways out of the first-run wizard that all landed on "Select a worktree from the sidebar" over an empty sidebar, with Clone and Fork disabled. Then Find my repositories: a names-only search three levels into home that never looks inside a repository, folds linked worktrees into their repository and proposes folders as a checklist (2a&ndash;2e, with the submodule and worktree cases); wizard step 3 rebuilt around three answers, "I do not have any" and a Done screen with next moves (3a&ndash;3d); the start screen for a profile with no repositories and the Add menu (4a&ndash;4d); Clone and Fork that create the folder they land in, and the seam a later New repository plugs into (5a&ndash;5b); a live prototype (6a). Written on the claude.ai canvas (<https://claude.ai/artifact/9vMQKXLMcp8phcnzjsJaUk>) and mirrored here; built in the PR that adds it, except New repository. Contrived names. Interactive. |
| `Changes Tree - UX Review.dc.html` | The Changes rail's folders were one group per immediate parent, so folding `foo/` left `foo/bar/` open as a sibling and the folder's count, Stage and Discard reached only its direct files (1a&ndash;1b). A VS Code-style tree instead: compact single-child chains, folders first, a folder's actions cover its whole subtree, indent guides, a section with no folders unchanged (2a&ndash;2c); only an all-new folder past 10 files starts folded (2d); opening a file from elsewhere unfolds the folders above it; a live prototype (2e). Written on the claude.ai canvas (<https://claude.ai/artifact/9vMQKXLMcp8phcnzjsJaUk>) and mirrored here; built in the PR that adds it. Contrived paths. Interactive. |
| `Maintenance Steady Height - UX Review.dc.html` | Repository maintenance changed height on every screen (measured 569 → 507 → 560 px at 1000×650): four `:has()` rules set the fixed frame back to `height: auto` on the plan, step rail, receipt and Worktrees panel. Turn 1: one frame on every screen, as in PwrAgnt's Thread maintenance (#3456), with only the body scrolling. Turn 2: each footer ends with its primary action, in the CTA colour; on an end screen that is Close (results, finished single-step tabs, Clones, a Worktrees list with nothing left). Turn 3: build notes and the harness test. Written here and published to the project's canvas (artifact `9vMQKXLMcp8phcnzjsJaUk`) on 2026-11-07. The project now lives on that canvas, so this round has no design chat thread. Static; everything invented. |
| `Refresh Clones - UX Review.dc.html` | Copy-on-write clones with PwrGit's own Git (the huntharo/git runtime). Turn 1: Settings › General › Git runtime gains a **Copy-on-write checkout** switch that is always shown; with a Git that cannot clone it is off and disabled, and names PwrGit's Git with a Use button. On, PwrGit passes `-c checkout.reflink=true` to every Git it runs. Turn 2: Maintenance › **Clones** runs `git worktree reflink` on every linked worktree in scope (no Focused or age filter), after fast-forwarding each main checkout on its default branch with Try pull's rule; setup, running, receipt (Git's `observed-private-reduction`, worded "now shared", never "freed") and the state for a Git that cannot re-share. Turn 3: build notes. Light theme; written here and pushed up; all data is invented. |
| `Clones in Maintenance - UX Review.dc.html` | Clones joins Repository maintenance › Combined as step 4 (Repair → Worktrees → Local branches → **Clones** → GC), checked by default, tagged "No pause", with its "Update main checkouts first" rule; unchecked and disabled on a Git that cannot re-share. Turn 0 is the round's brief: the operator's ask, the dry-run check (`git worktree reflink -n`'s `potential-private-reduction` matched a real run to the byte), assumptions and open questions. Turn 2: the one-time per-profile offer toast — measured, partly measured ("at least"), unmeasured (files, no number) — and what each scan outcome stores. Turn 3: accepting runs Combined with only Clones; rail and receipt. Turn 4: build notes. Light theme; written here and published to the canvas; all data is invented. |
| `Git Settings and Managed Updates - UX Review.dc.html` | Settings › Git and downloaded builds of PwrGit's own Git. Turn 1: the baseline (Git runtime as General's fourth card; a newer build meant pasting a path) and PwrAgent's Git page as a structural reference. Turn 2: Git becomes a nav group after General with three cards, In use, PwrGit’s Git and Installs; provenance chips PwrGit can prove ("Signed by PwrDrvr", "Checksum verified"). Turn 3: every PwrGit’s Git state (downloading, verified not in use, in use with rollback, failed, offline, a Git chosen by path, needs a newer PwrGit); Download and Use are separate actions. Turn 4: the 508&nbsp;px column at the 760&nbsp;px window minimum, keyboard and screen-reader notes. Written in the Claude Design project (published as artifact `9vMQKXLMcp8phcnzjsJaUk`); this copy swaps the operator's two screenshots for a contrived render of `main` (`assets/git-settings-before-general-contrived.png`). |
| `Rebase Selection Column - UX Review.dc.html` | Why every lineage row reserved 26&nbsp;px for a rebase checkbox that showed only on hover and clipped the lanes in a narrow pane, and why a free selection was the wrong model: the rebase assistant accepts only the run from HEAD down to one commit. Options for choosing that commit (the commit menu's "Edit history from here", a floating box, &#8679;-click, a rail mode) with the menu recommended and built, and the measured gutter widths before and after. A review round adds the warning when the run holds commits a remote already has (a force push to publish), said once under the heading, and why the entries stay offered. Written here and pushed up to the canvas; light theme; everything invented. |
| `Upstream Tags After Moving On - UX Review.dc.html` | A fork that moved on from its source (PwrDisk, tobi/disktree) kept receiving the source's release tags through `upstream`'s default `tagOpt`, and they sorted above the fork's own newest tag. Turn 0: the round brief (ask quoted, what was checked, open questions). Turn 1: which tags are the source's (published remote lacks the name, source lists the same object). Turn 2: a per-remote Tags setting (Show / Hide / Don't fetch) and the checked line in the moved-on decision. Turn 3: hidden tags leave the sidebar, lineage chips and Tags tab All, and stay under a From upstream filter and in commit details. Turn 4: what each setting writes and undoes. Published to the claude.ai canvas with the Artifact tool. Real PwrDisk tag names and object ids; three labelled example rows. |
| `Contributions Window - UX Review.dc.html` | Why Contributions was hard to keep using: it covered the app, it showed saved data only for the exact range and zone it was collected under, it ended at yesterday and froze a range that included today, and it re-collected everything on Refresh. Turn 0 is the brief and decisions D1–D6. The proposal: its own window per profile in PwrAgent's Usage layout, with Today / 7 / 30 / 90 days / 6 months / 1 year presets, a Today-so-far stat, and averages over complete days only. Behind it, one UTC ledger per account, topped up from a sync cursor, with explicit Backfill and Rebuild. Edge states and a narrow-width ladder. Written here and pushed up. Interactive. |
| `Contributions Line Stats - UX Review.dc.html` | Lines added and deleted in the Contributions window, from the `additions`, `deletions` and `changedFiles` GitHub keeps on each PR. Turn 0 is the brief (both rounds of asks), recommendations L1–L11 and the open questions. Turn 1: a PRs &#124; Lines unit beside Measure, with a quiet readout in PR mode. Turn 2: diverging daily, hourly and weekly bars on one scale, with a dotted cap on bars that hold uncounted PRs. Turn 3: stats strip and sortable breakdown table, narrow and Day modes. Turn 4: a diffstat on Today feed rows; Authored flow stays PR-only. Turn 5: share image, CSV and JSON follow the unit and state the counted share. Turn 6: saved PRs from before the change get counts from a `nodes(ids:)` fill pass; unknown is never 0. Turn 7 (round 2): a cut scale with a ≈ break when one to three days are ≥3× the rest, beside the same data on a linear scale, and its rules. Turn 8 (round 2): direct commits and local-only repos counted as landing units (a merged PR, or a default-branch commit no merged PR brought in) so every line counts once; a Via column, Landed via filter and Pushed-to-main feed rows; queries, options and model-test properties. Contrived data. Written here and pushed up. Static. |
| `Compact Menus - UX Review.dc.html` | Why PwrGit's right-click and kebab menus read as twice the size of PwrAgnt's: 28px rows of 12px medium type, a 10px-radius card, and paragraph hints on the repository menu. Turn 1: the repository menu at PwrAgnt's `.thread-context-menu` density (24px rows, 13px regular, 4px pad, 8px card, accent hover, PwrAgnt's checkbox box), Pause scheduled sync as a checkbox, the paragraphs dropped, Copy forge URL and Copy fork parent URL added; light and dark; a rule-by-rule spec. Turn 2: naming the copy entries (generic recommended). Turn 3: the worktree kebab, Sync menu with one-line details, and the profile and branch popovers at the same metrics. Contrived data. Written here and pushed up. Static. |
| `README Header.dc.html` | The repository landing page — download and link chips, the composition on both GitHub surfaces, and what was and was not taken from DockDoor. Reference header for the Pwr family. |
| `PwrGit Icon.dc.html` | App icon, size ladder, tray templates, DMG background. |
| `support.js` | Generated `dc-runtime` bundle every `.dc.html` loads. |
| `github.md` | Provenance note for the icon asset set (matched to PwrSnap's). |
| `Stacks You Can Read - UX Review.dc.html`, `assets/stacks-as-built/*.png` | Stacked PR review board and its as-built reference captures, copied from the Claude Design canvas on 2026-11-23. |
| `Project Card, Mirrors and Consolidation - UX Review.dc.html` | One project checked out twice (a GitHub repository and its GitLab copy) with no way to keep the copy level or merge the checkouts. Turn 0: the round brief (asks quoted, what exists, assumptions). Turn 1: PwrAgent's `ProjectHeaderCard` recipe ported to the index rail and the repo header, with a Remotes section and ⋮-menu parity. Turns 2–3: mirror remotes: nudge, remote menu, MIRROR chip, settings, state ladder, diverged handling, Pull-menu list. Turn 4: root-commit pairing and direction rules on each side's card. Turn 5: the Consolidate plan, diverged choice, blockers and receipt. Turn 6: open questions and build order. Published to the claude.ai canvas on 2026-12-18. Contrived paths and counts. |
| `assets/logo-pwrgit.svg` | The lineage mark. |
| `assets/tag-locate-{before,after}.png` | Shipped-app captures for the tag chip artboard, from the Playwright tag scenario on contrived fixture repos. |
| `assets/palette-glyph-raster-before.png` | The three shipped palette glyphs rasterised at their true 15&nbsp;px and magnified with nearest-neighbour sampling &mdash; the evidence for the review's first finding. Generated, not a capture. |
| `assets/text-glyphs/{raster,inplace}-{before,after}-*.png` | 80 captures for the text-glyph review: each glyph site's control box (`raster-`) and a strip around it (`inplace-`), at 1&times; device pixels, from the real components built from `main` and from the change. The artboard magnifies them with `image-rendering: pixelated`. Generated, not app captures. |
| `assets/forges-before.png` | Shipped-app capture of Settings › Forges, from a Playwright scenario against contrived `gh`/`glab` stubs. |
| `assets/branch-switch-{sidebar,browser}-{before,after}.png` | Shipped-app captures of the sidebar ref sections and the refs browser, from one Playwright scenario on a contrived repository, run against the renderer before and after the change. |
| `assets/dirty-switch-prompt.png` | Shipped-app capture of the uncommitted-changes prompt, from the same contrived scenario. |
| `assets/clone-layout-shift-other-fork-search.png` | Harness render, not an app capture: the real `CloneRepoDialog` built against a fake bridge with delayed forge answers, before and after, 0.3&nbsp;s and 2.6&nbsp;s after picking someone else's fork from search. Contrived names. |

### History and leftovers

`PwrGit.dc.html` is the **2026-08 wireframe**, superseded by
`PwrGit App Baseline.dc.html`. It is deliberately still here because
[docs/plans/2026-07-05-001-feat-pwrgit-desktop-git-client-plan.md](../docs/plans/2026-07-05-001-feat-pwrgit-desktop-git-client-plan.md)
and [packages/shared/src/types.ts](../packages/shared/src/types.ts) cite it by
path as the spec they were built against. Treat it as history: where it and the
shipped app disagree, the app is right, and the coverage artboard lists every
such disagreement. Do not use it as a target for new work.

`uploads/` is **gone** as of the 2026-09-03 re-export. It held a single pasted
screenshot of that same retired wireframe, referenced by no artboard — so its
only effect was to show the superseded UI sitting next to the artboard that
replaces it. The design project dropped its own `uploads/` in the 2026-09-02
pass on the same reasoning; the repo now matches. Nothing else referenced the
file, and it carried no private content (see below).

`fork-flow/` did not come from this project and is not reproduced by its export.
Its four artboards load `./support.js`, which does not exist in that
subdirectory, so they will not run as checked in — a pre-existing condition, not
something the 2026-09-03 export changed.

## Authored here first

Some artboards were drafted in this repo and pushed **up** into the project
rather than exported down from it. That direction is supported and expected —
`DesignSync` writes as readily as it reads — and it is the right move when the
design is being worked out alongside the code it describes. What it must not
become is an excuse to skip the push: an artboard that only ever exists here is
invisible to everyone working in Claude Design.

Two consequences for whoever re-exports: these files are **normal members of
the bundle**, not foreign matter to drop, and each one must already be in the
project before a re-export runs, or the export will delete it from the mirror.

`Tag Chips and Locate - UX Review.dc.html` and its two `assets/tag-locate-*.png`
captures were written this way during the review of
[#211](https://github.com/pwrdrvr/PwrGit/pull/211).

`Settings Forges - UX Review.dc.html` and `assets/forges-before.png` were
written here the same way, and pushed up the same way. It **supersedes artboard
2a of `Forge Hosts - UX Review.dc.html`**, which drew Settings › Forges as one
interleaved list of every host; the products now get a section each. The rest of
that file still stands — it owns the host row anatomy, the evidence line, and
the rule that a product is chosen and never guessed from a hostname.

`Focused Lens Stability - UX Review.dc.html` was written here and pushed up the
same way, during [#249](https://github.com/pwrdrvr/PwrGit/pull/249). It carries
no screenshots &mdash; the defect and the fix are both *motion*, so a still frame
of the sidebar looks identical either way. Card **2d** is a live `DCLogic`
prototype instead: toggle the hold off and the clicked row leaves from under the
cursor, toggle it on and it stays. Its repository names are invented, not a real
profile.

`Fetch Status Popover - UX Review.dc.html` was written here and pushed up the
same way. It carries no screenshots for the same reason as the Focused Lens
review: the defect is that a card *never appears*, and the fix is a lifecycle
&mdash; both are timing, and a still frame of the toolbar looks identical either
way. Card **1b** draws the timing as a strip instead, and card **2d** is a live
`DCLogic` prototype of the whole lifecycle: press Fetch at 0.9&thinsp;s (the
duration the old age gate could never admit), then try to keep the card. Its
repository names are invented.

**Turn 4 was added after the lifecycle shipped and was used.** It is the second
half of the same defect: the card is now reachable, and what it shows while an
operation runs is unreadable &mdash; five immediate redraws inside a 620&thinsp;ms
pull, a progress block that mounts and unmounts, and a Git-output tail that
rewrites its own last line. Card **4b** is the argument in one picture: the same
six-second pull at three moments, *replacing* on the left and *accumulating* on
the right, where every row readable in the first frame is still there in the
receipt. Card **4d** runs both at both speeds. Turn 4 is a proposal, not a
record of what is built &mdash; the shipped card is turns 1&ndash;3.

That turn shares one `DCLogic` component with turn 2, because an artboard has a
single `data-dc-script` block. `renderVals()` merges two value sets
(`t2Vals()` and `p4Vals()`) rather than one class growing two personalities;
the `p4` prefix is what keeps the bindings from colliding.

`Palette Kind Glyphs - UX Review.dc.html` and `assets/palette-glyph-raster-before.png`
were written here the same way, during the &#8984;K palette glyph review. Unlike the
files above, this one took the route **because Claude Design was unreachable** &mdash;
both the `claude-design` MCP server and the built-in `DesignSync` tool answer
HTTP&nbsp;403 `FIRST_PARTY_AUTH_REJECTED` until `/design-login` has been run in an
interactive session, and a non-interactive one cannot run it. It sat in the repo
only until 2026-09-19, when it and its image were pushed up during the review of
[#149](https://github.com/pwrdrvr/PwrGit/pull/149). The project holds the artboard
at 46,007 bytes and the image at 4,628, both matching this copy, so a re-export no
longer threatens either.

Its specimens are invented (`Demo`, `feature/requested`, `spike/no-checkout`,
`release/1.4`), and its one image is generated rather than captured: the glyphs are
drawn at 15&nbsp;px by headless Chromium and blown up with nearest-neighbour
sampling, which is the whole argument &mdash; vector magnification flatters an icon
and hides the defect. Card **4e** is a live `DCLogic` prototype that swaps the whole
glyph set and blurs it, because the read being argued about is a peripheral one.

`Agent History Editing - UX Review.dc.html` was written here and pushed up the
same way, during the review of [#149](https://github.com/pwrdrvr/PwrGit/pull/149).
It is in the project, byte-identical to this copy. For two days it was in the
project but not on `main`, because its first mirror,
[#293](https://github.com/pwrdrvr/PwrGit/pull/293), was still open, and that
made it look like a file authored in Claude Design. It was not: the project's
one chat is empty. It owns agent-assisted history editing: the six findings
against #149's review-only panel, the proof ledger every plan must pass before
Apply unlocks, Squash messages, Tidy, the three failure paths, and the agent
chip and the Settings › AI Providers and AI Features pages it is chosen from.
It is a proposal: none of that is built. It carries no `assets/`; every frame
is drawn from PwrGit's tokens and markup, and its commits, branches and file
names are invented. Card **4b** is a live `DCLogic` prototype of Tidy &mdash;
keep a fixup separate, run the check, apply.

`Multi-Stash Rail - UX Review.dc.html` was written here and pushed up through the
`claude-design` MCP during the UI review of
[#150](https://github.com/pwrdrvr/PwrGit/pull/150); the upload was checked
byte-for-byte against this copy. It carries no screenshots. Its specimens are
true-size HTML drawn from the shipped stash and rail-tab CSS, and its numbers
come from mounting the real `Rail` and `StashesTab` in headless Chromium against
contrived fixtures (`feat/parser-rewrite`, `parser experiment`, invented
hashes). Card **2d** is a live `DCLogic` prototype of the tab strip: pick a rail
width and watch where the collapse button lands, before and after.

The Tag Chips captures are 100% contrived: fixture repositories built by
`apps/desktop/e2e/fixtures/git-sandbox.ts`, a seeded default profile, and a
`PWRGIT_USER_DATA_DIR` temp dir. Nothing in them came from a real account or a
real repository, which is why they may live under `design/assets/` in a public
repo — the rule the "chats/ and uploads/" section below states.

`Onboarding Wizard.dc.html` was written here too, and pushed up the same way,
in the design pass that followed
[#248](https://github.com/pwrdrvr/PwrGit/pull/248). It owns the first-run
wizard: the step model, the four steps, and the Done screen that draws only
what a fresh scan actually knows. A re-export must not treat it as foreign and
drop it.

Pushing it up was what first turned up the `/design-login` prerequisite now
recorded under "Reaching the project" above.

It carries no `assets/` of its own. Every frame in it is drawn from PwrGit's own
tokens and markup rather than captured, so there is no screenshot to keep in
sync — and the fixture data in it (`northwind-labs`, `atlas-forge`,
`ledger-api`, `dana@example.com`) is invented, not sampled from a real machine.

`Branch Switching and Ref Relevance - UX Review.dc.html` was written here and
pushed up the same way, during
[#255](https://github.com/pwrdrvr/PwrGit/pull/255). It owns the branch-switching
verb: the matrix of every surface that names a branch and what it lets you do
with it, the four-tier relevance ladder the six-row branch and remote previews
are spent on, and the two implementations of "switch" that had drifted apart. A
re-export must not treat it as foreign and drop it.

Turn **5** and `assets/dirty-switch-prompt.png` were added to it during
[#260](https://github.com/pwrdrvr/PwrGit/pull/260), which is stacked on that PR.
It owns the uncommitted-changes decision: the three answers, why "leave them on
the old branch" is deliberately not a fourth, and the two outcomes the carrying
switch owes its callers.

Its five `assets/*.png` captures are **100% contrived**: one
Playwright scenario in `apps/desktop/e2e/design-shots.spec.ts` against a
fixture repository built by `e2e/fixtures/git-sandbox.ts`, the seeded default
profile, and a `PWRGIT_USER_DATA_DIR` temp dir. Every branch name in them is
invented. The before/after pairs come from running that one scenario twice —
the second time with `apps/desktop/src` and `packages` checked out at the base
commit — so the two frames differ only by the change. It uses no selector the
older build lacks, which is what makes that possible; keep it that way.

The project copy lagged this one until 2026-09-21. It predated #255's last
change, the neutral `.sgone` count, so it still drew the branch summary's
`2 gone` in the amber warning tier, without the note explaining why that is
wrong. Its `assets/branch-switch-sidebar-after.png` was the matching earlier
capture. The repo's artboard and image were pushed up to close the gap.

`README Header.dc.html` was written here and pushed up the same way, alongside
the README change that ships the chips it specifies. It is the reference header
for the Pwr family, so PwrAgent and PwrSnap will carry their own version of it;
this one stays PwrGit's. Its first push went up with the **repo** spelling of
the image paths and rendered every chip broken in the project — which is why
the `../` rewrite for it is written down in the next section rather than left
to memory.

`Change Requests in Refs - UX Review.dc.html` was written here and pushed up
through the `claude-design` MCP server's `write_files`, the same session it was
drafted in; the project copy was verified at the same 50,940 bytes. It is a
proposal, not a record of what is built: nothing in the app changed with it.
Turn **1** is the diagnosis (the refs browser filters on name, upstream and
subject, while the only PR data that knows #106 sits in `commit_pr`), turn
**2** draws the three options with **2c** recommended and **2d** a live
`DCLogic` prototype of it, and turn **3** sizes the cache as one open-list call
per repo. Its specimens (`orbit-deploy`, `octo-contrib`, `~/src/orbit-deploy`)
are invented; the one real name in it is the head branch of
[pwrdrvr/microapps-app-release#106](https://github.com/pwrdrvr/microapps-app-release/pull/106),
a public repository, quoted in finding 1a as the report that started it. It
carries no `assets/`.

`Branch Row Actions - UX Review.dc.html` was written here and pushed up through
the `claude-design` MCP server's `write_files` (after `finalize_plan`, which the
server refuses to skip); the project copy was re-pushed after the pins were built and is
102,307 bytes, text-identical to this one (checked by reading it back and
comparing; the reader adds a trailing newline). It includes three turn 6 text
edits (storage is a `pinned_branches` table, not a column on `local_branches`;
the Space-to-pin keyboard model; the rename and delete answers marked as
built). It is a proposal, not a record of what is built. Turn **1** reproduces the drift with
the shipped CSS and measures it (a four-button local row resolves its actions
column to 283 px against 210 px for the rest, so its Upstream starts 43 px
early at 940 px), and audits all four tabs. Turn **2** draws three row-action
patterns, **2b** (two verbs and a `⋮`) recommended. Turn **3** puts the pin in a
leading gutter (**3a**) and says what pinning a branch with no worktree means.
Turn **4** is &#8984;K, with **4b** the ranking change made in the same branch
(the focused repo's exact-name branch leads, ahead of files). Turn **5** is a
live `DCLogic` prototype of 2b + 3a across Branches, Tags and Pull requests.
Its specimens (`orbit-deploy`, `~/src/orbit-deploy`, `octo-contrib`) are
invented. The icons are one inline `<symbol>` sprite, not per-row SVGs. It
carries no `assets/`.

`Git Runtime Settings - UX Review.dc.html` was written here and pushed up the
same way, during [#296](https://github.com/pwrdrvr/PwrGit/pull/296). It carries no
screenshots: every specimen is the shipped Settings card rebuilt from the real
`app.css` rules, so the before and the after sit at the same size in one frame and
the proposals can be drawn in states the app cannot be put into on demand (a
missing bundled Git, a probe that timed out). The sizes and wrap points the review
asserts &mdash; the 16&nbsp;px value, the 478&nbsp;px and 182&nbsp;px control
columns &mdash; were measured in headless Chromium against the real
`GitRuntimeSettings` component mounted on the app's own stylesheets, not eyeballed
from the artboard. Its version strings are invented; the Git LFS build tail is the
real shape of `git lfs version` output. Turn **1** is the card as #296 builds it;
turns **2&ndash;3**, the redraw and the state table, are a proposal.

`Git Discovery - UX Review.dc.html` went the other way from most files here: it
was drafted from Claude Code straight into the project through the
`claude-design` MCP server's `write_files`, then mirrored down unchanged. The
project copy and this one are both 113,848 bytes. #354 built its ignore footer,
hook receipts and L1 popover; turn **6** (written here and pushed up in the fix
for it) records why that popover's buttons could not be reached and the rule
that fixes it, with a live **6c** prototype of both behaviours. The rest is a
proposal. Turn **1** is the diagnosis, read against `main @ 3301600`. Its finding
1, a commit refused by a hook showing nothing in the rail, is a real bug and is
fixed separately from the proposal. Turns **2&ndash;5** are the discovery system,
hooks, ignore rules, and the catalog of other Git features. Cards **3b**, **4a**
and **4d** are live `DCLogic` prototypes. Its fixture (`orbit-deploy`, its
worktrees, `dana@northwind.example`, the lint output) is invented. It carries no
`assets/`; the PNG exports made for handing it off live in an untracked
`.local/` and are not part of the mirror.

`Reset to Remote - Forks - UX Review.dc.html` was written here and pushed up
through the `claude-design` MCP, in the same change that builds what it draws;
the project copy was verified at the same 51,219 bytes. It answers a report
from a fork checkout, where `origin` is the fork, `upstream` the source, and
`main` tracks `origin/main`. Turn **1** is the diagnosis, including the
reflog timeline that showed the reset landing on a tip 19 minutes old. Turns
**2&ndash;4** are the target step, the review step and the outcome, and **2d**
is a live `DCLogic` prototype. It is drawn in the light theme the report came
from. The repository names are the reported ones (`huntharo/diskhound`, a fork
of `tzarebczan/diskhound`), and so are the SHAs and counts in turns 1 and 2b.
The diverged fork in **2c** and **3b** is invented: `3c1a9e0` and its two
commits exist only in the artboard.

`Upstream When Cloning a Fork - UX Review.dc.html` was written here and pushed
up through the `claude-design` MCP, in the same change that builds what it
draws. The project copy was verified at the same 43,238 bytes. Its styles are
`Fork While Cloning`'s, plus the option row and remote list. Turn **1** is as
built, turn **2** places the choice, turn **3** draws 2a in each state, **4a**
is a live `DCLogic` prototype, and turn **5** is the build list. Its names are
contrived (`octo-labs/sparkline`, `riverbend`, `lumen-co`).

`Clone Dialog Layout Shift - UX Review.dc.html` and its one asset were written
here and pushed up with `DesignSync` (`localPath`, so the PNG never passed
through a tool call), in the same change that builds what it draws; the project
copy was verified at the same 50,644 bytes. Its styles are `Upstream When
Cloning a Fork`'s, plus frame pairs and the measurement table. Turn **1** is as
built, turn **2** weighs four fixes, turn **3** draws 2d by state, and turn
**4** is measured. It is static: the defect is motion, so each state is drawn as
the pick's frame beside the answered one. Names are contrived, as in its two
sibling artboards.

`Fork While Cloning - UX Review.dc.html` was written here and pushed up through
the `claude-design` MCP, in the same change that builds what it draws. The
project copy was verified at the same 47,623 bytes. It answers two asks. Clone
should offer to fork, after checking whether a fork already exists on the
forge. And Fork&hellip; on a checkout already on disk should fork it in place,
not clone it again. Turn **1** is the as-built pair, turn **2** places the
choice, turn **3** draws 2a in each state preflight can answer, turn **4** is
Fork&hellip;'s in-place mode, **5a** is a live `DCLogic` prototype, and turn
**6** is the build list that shipped with it. Its names are contrived
(`octo-labs/sparkline`, `riverbend`, `lumen-co`).

`Fork Tracking Repair - UX Review.dc.html` was written here and pushed up
through the `claude-design` MCP, in the same change that builds what it draws;
the project copy was verified at the same 72,369 bytes. It reviews #379, whose
repair changed a branch's upstream after a remote rename and said so only as
&ldquo;Track origin/main&rdquo;. Turn **1** is the as-built pull menu, dialog
and Remotes card with six findings. Turn **2** draws the route three ways, with
**2b** recommended. Turn **3** covers the dark theme, the dialog opened from
Pull, and the receipt. **4a** is the chooser among forks you can push to.
Turn **5** covers the Pull menu and Remotes card, **6a** is a live `DCLogic`
prototype, and turn **7** is the build list, all of which shipped with it. Its
names are contrived (`octo-labs/sparkline`, `riverbend`, `lumen-co`).

`Fork Route Graphic - UX Review.dc.html` was written here and pushed up
through the `claude-design` MCP, in the same change that builds what it draws;
the project copy was verified at the same 81,342 bytes. It asks where else
Fork Tracking Repair's route helps. Turn **1** surveys the surfaces with a
verdict on each, and only the ones that help are drawn: **2** is Fork&hellip;'s
plan, **3** is Publish (your fork, the original, and a repository you can't
push to), **4** is the Remotes card and its remote tags, **5** is the Pull
menu, and turn **6** is the build list, all of which shipped with it. Its names
are contrived (`octo-labs/sparkline`, `riverbend`).

`Fork From Here - UX Review.dc.html` was written here and pushed up through the
`claude-design` MCP, in the same change that builds what it draws; the project
copy was verified at the same 47,661 bytes. It answers a report that the
sidebar's Fork&hellip; opened on an empty search while the selected checkout
was one its owner could not push to, and that no other place offered to fork
it. Turn **1** is the diagnosis. The repository was cloned through PwrGit after
the window mounted, and a clone only reloads the list, so its forge identity
was never read; every fork affordance waited on that identity. Turn **2**
draws the entry points that no longer wait, turn **3** seeds the top button
from `origin`'s URL, and **4a** is a live
`DCLogic` prototype of both. Turn **5** is the build list, and unlike most
reviews here it shipped with the artboard. Its names are contrived
(`sparkline`, `octo-labs`, `demo-dev`); `sparkline` stands in for the reported
checkout.

It carries one asset, `assets/github-invertocat-black.svg`: a copy of the app's
own `apps/desktop/src/renderer/src/assets/github/invertocat-black.svg`, drawn as
the forge mark on the origin row. The project lists it at 1,570 bytes against
1,559 here, because Claude Design re-serializes an SVG on write and expands its
one `<path/>` and one `<rect/>` into open/close pairs (6 + 5 bytes). The
drawing is identical; keep the repo's copy.

`Bulk Sync Progress - UX Review.dc.html` was written here and pushed up
through the `claude-design` MCP, in the same change that builds what it draws,
[#318](https://github.com/pwrdrvr/PwrGit/pull/318); the project copy was
verified at the same byte count as this one. It carries no `assets/`: every
specimen is the shipped dialog rebuilt from the real `app.css` rules, in both
theme blocks, and its repository names and paths (`atlas-api`, `ledger-web`,
`/Users/dana/src/…`) are invented. Turn **1** is the dialog as built, at the
moment of the report that started it: 44 of 80, three in flight. Turn **2**
draws three placements with **2b** recommended, turn **3** is 2b through one
run, **4a** is a live `DCLogic` prototype of it, and turn **5** is the build
list, which shipped with the artboard.

`Fork Sync - UX Review.dc.html` was written here and pushed up through the
`claude-design` MCP; the project copy was verified at the same 53,797 bytes (turn 1–2 version).
It follows on from `Reset to Remote - Forks`. After that reset the fork's
source moved on 10 commits and nothing in the app noticed, because the header
measured `main` against `origin/main`, the fork, and Fetch never asked
`upstream`. Turn **1** weighs four homes for a one-click catch-up: **1a** is
the standalone chip this change first built, and **1b**, a split Pull whose
default fast-forwards from the source and then pushes to the fork, is the
recommendation. Turn **2** takes 1b through its states, and **2i** is a live
`DCLogic` prototype. The toolbar glyphs are the app's own `RefreshGlyph`,
`PullGlyph` and Push icon, drawn as CSS masks from fully percent-encoded SVG,
because a partly encoded data URI rendered only part of each glyph. Its
names are contrived (`sparkline`, `octo-labs`, `demo-dev`), and so are the
counts and the SHA `8f3c2a9`. The design thread that produced it is in the
project's chat panel as "Fork behind its source — detect and sync". It carries
no `assets/`.

Turn **3** was added on 2026-09-29 after the build shipped and was reviewed
against a real fork. It supersedes **2h**: 2h's 680px cut is what hid the
chip at the stock window width. **3-list** is the defect table, **3a**–**3e**
are the fixes, **3f** records which counts go stale and why (drawn from
`worktree-state.ts`, `worktree-handlers.ts` and PwrAgnt's working-state
refresh policy), and **3g** is a second `DCLogic` prototype, bound through
`p3*` values merged into the same `renderVals()`.

Once pwrdrvr/PwrGit#359 built 3a–3f, turn 3 was redrawn to match what
shipped. Each card now draws the build, and its note says where the build
departs from the proposal. The widths in the captions and in 3g's ladder were
measured by building the real header, toolbar and sidebar row against the
app's stylesheets with the bundled Geist Sans, so a specimen on the artboard,
which loads Google's Geist, can differ by a few pixels. The 3g toggle now
reads "Before" and "Shipped". The artboard is 100,243 bytes, and the project
copy was verified byte-identical to this file, apart from the three lines the
server injects into `<head>`.

`Person Card - UX Review.dc.html` was written here and pushed up through the
`claude-design` MCP, in the same change that builds its **1b**; the project
copy was verified at the same 55,652 bytes. Turn **1** starts from the byline
as #321 left it: an avatar, a hand cursor, and no action. **1b**, the card
built from what PwrGit already knows, is the recommendation. **1c** adds a
GitHub profile section and is costed out of scope, and **1d**, "Only their
commits", is left for its own change. **1e** is a live `DCLogic` prototype of
all three. Turn **2** draws 1b in each state, the wiring it borrows, and the
questions the build answered. After the build, the artboard was corrected to
match it: the status copy, GitCafe as the forge that cannot prove authors
(GitLab can), and a click that opens the card without pinning it. Every
person, email, login and avatar in it is contrived, and the avatars are drawn
SVG. It carries no `assets/`.

`Finished Branches - UX Review.dc.html` was written here and pushed up through
`DesignSync`; the project copy was verified at the same 76,120 bytes. The design
round is in the project's chat panel as "Finished branches — make the counts
act, clean up gone branches". It is a
proposal: nothing in the app changed with it. Turn **1** is the diagnosis from
one report (a sidebar's `↑2` that only folded the section, and `225 gone` that
survived a garbage collection). Turn **2** makes the counts filter chips, turn
**3** is the evidence table, turn **4** redraws Maintenance › Local branches and
the garbage-collection receipt that offers it, **5a** is a live `DCLogic`
prototype of the review with the age dropdown and PR-proof toggle, and turn
**6** is the build list. Its repository, branches, PR numbers and SHAs
(`orbit-deploy`, `fix/tooltip-flicker`, `#412`) are invented; the counts in the
report were rounded into invented ones. It carries no `assets/`.

`Worktree List Cap - UX Review.dc.html` was written here and pushed up through
the `claude-design` MCP's `write_files`; the served copy, with lines 4–6
stripped, is byte-identical to this file (70,229 bytes). It is a proposal:
nothing in the app changed with it. Turn **1** is the diagnosis, with tallies
measured on a local PwrAgnt checkout on 2026-10-05 (202 checkouts: 145 gone, 35
detached, 15 live, 7 never pushed, 31 finished-but-dirty). Turn **2** is the
cap, turn **3** the ghost rows, turn **4** the gone / PR precedence, **5a** a
live `DCLogic` prototype over 198 contrived worktrees, and turn **6** the build
order. Its branch names, folders and PR numbers are invented. It carries no
`assets/`.

`Sidebar Repo Index - UX Review.dc.html` was written here and pushed up through
`DesignSync` `write_files` from `localPath`, alongside the change that builds
its option 3a ([#494](https://github.com/pwrdrvr/PwrGit/pull/494)). Turn **1** is the diagnosis, turn **2** the prior art, turn
**3** five options drawn at the sidebar's real widths, turn **4** the
recommended index in detail (the measured fit ladder, the jump, the rules,
keyboard and accessibility), and **5a** a live `DCLogic` prototype: scroll the
tree, click a name, change the width. Turn **6** was added after the first
build was used: index clicks now select like a row click, only the selection
is tinted, and a `PaneResizer` grip sits between the columns. The ladder's numbers (a 76&nbsp;px
minimum, so the index appears at 316&nbsp;px) were measured in a Vite build of
the real `Sidebar` against a fake bridge; the prototype measures its own probe
and reads a few pixels different because it loads Geist from Google Fonts.
Its repository names and folders are invented. It carries no `assets/`.

`Sidebar Section Headings - UX Review.dc.html` was written here and pushed up
through the `claude-design` MCP's `write_files`; the served copy, with lines 4–6
stripped, is byte-identical to this file (77,873 bytes). Turn **1** is the
diagnosis, turn **2** four options, turn **3** the recommended 2c in detail,
**4a** a live `DCLogic` prototype, and turn **5** the build list. Its specimens
are drawn from data by one template, and the ladder specimens step by measuring
when the page loads, so they can land a step away from the bundled-font widths
quoted in 3e. Its repository names and counts are invented. It carries no
`assets/`; its glyphs are an inline SVG sprite.

`Sidebar Header Toolbar - UX Review.dc.html` was written here and pushed up
through the `claude-design` MCP's `write_files`; the served copy, with lines 4–6
stripped, is byte-identical to this file (75,585 bytes). Turn **1** is the
diagnosis, turn **2** the three options, turn **3** the recommended 2b in
detail, **4a** a live `DCLogic` prototype, and turn **5** the build list. Its
profile and repository names are invented. It carries no `assets/`; its glyphs
are an inline SVG sprite.

`Text Glyph Icons - UX Review.dc.html` and its 80 `assets/text-glyphs/*.png`
crops were written here during the text-glyph icon pass (`CloseGlyph`,
`DotGlyph`, `SettingsGlyph` and the rest), and pushed up on 2026-10-05 with
`DesignSync` `write_files` from `localPath` (asked first, per the binaries
rule); the project lists the artboard at 59,033 bytes and every crop at its
repo size. The crops came from a Vite build of
the real components &mdash; `RepoRefsModal`, `ToastHost`, `RemoteActivityCard`,
`ProofLedger`, `SelectionBar`, `RouteStrip`, `ContextMenu`, `ProfileChip`,
`WorktreeRow` and two onboarding steps &mdash; against a fake `window.pwrgit`,
once from `main` and once from the change, in headless Chromium on macOS. The
fonts named in card **1a** are `CSS.getPlatformFontsForNode` on the `main`
build; another OS draws the fallback rows in other fonts, which is the
finding. The images are 1&times; on purpose: the artboard magnifies them, so a
small file is the raster and nothing is smoothed. Its repository (`orbit`),
branches and paths are invented. Card **2d** is a live `DCLogic` prototype
that swaps the whole set and blurs it.

`Commit Identity and Signing - UX Review.dc.html` was written here and pushed up
on 2026-10-06 through the MCP's `write_files`. The served copy, with lines 4&ndash;6
stripped, matched the repo's 90,982 bytes and sha256. It follows a handoff from
a PwrAgent PR whose commits carried a GitHub noreply address that no tool had
reported. Every probe it quotes ran against isolated `HOME` / `XDG_CONFIG_HOME`
fixtures with `GIT_CONFIG_NOSYSTEM=1`, on Git 2.56 under macOS. Its identities
(`rowan@vale.example`, `4242+rowanv@…`, `kit@moreau.example`) are invented.
It carries no `assets/`. Card **2c** is a live `DCLogic` prototype of all ten
identity states. Its turn 6 records decisions that are still open: enforce or
explain, and writing global config versus KTD4.

`Git Identity by Folder - UX Review.dc.html` was written here and pushed up
on 2026-10-10 through the MCP's `write_files`, then replaced locally by the
served copy with lines 4&ndash;6 stripped, so the repo holds the project's
59,904 bytes (sha256 `301785192f13…`). Its CSS starts from the round-1 artboard's,
pruned to the rules it uses. Every probe it quotes ran against an isolated
`HOME` with `GIT_CONFIG_NOSYSTEM=1`, on Git 2.56 under macOS. Its identities
(`rowan@vale.example`, `rowan@northwind.example`) and repositories are
invented. It carries no `assets/`. Card **5a** is a live `DCLogic` prototype.

`Removal Errors - UX Review.dc.html` was written in the `claude-design` MCP's
`write_files` on 2026-10-16, then mirrored down from the served copy with lines
4&ndash;6 stripped; the project lists it at the repo's 83,718 bytes. Its design
round is in the project's chat panel as "Removal errors — say which worktree,
why, and what's left". It answers a report from a removal that hit a
read-only Go module cache: the app stopped responding while a synchronous
fallback delete retried, then showed one generic red line flush against the
dialog edge, and logged nothing. The report's screenshot held real paths, so it
is described in the thread rather than uploaded, and turn **1** redraws it with
invented names (`acme-tap`, `fix/cache-installer`,
`/Users/dev/.worktrees/k3x9/acme-tap`). Turn **2** is live removal progress,
turn **3** the inline outcome card in three placements with **3a**
recommended, turn **4** its variants, and turn **5** the shared component and
build list. Its icons are exact Lucide SVGs drawn as fully percent-encoded CSS
masks, as in `Fork Sync`. It is drawn in the dark theme the report came from.
It carries no `assets/`.

## Deliberately NOT copied in

**`apps/desktop/**`.** The Claude Design project carries a working copy of
`apps/desktop/build/**` (icons, an `icon.iconset/`, tray PNGs, `dmg-background.png`,
`fonts/Geist-Bold.ttf`) and `apps/desktop/scripts/*` — roughly 1 MB — because the
icon set was authored there. Those files already live in this repo at their real
paths, and the design project's copies have since drifted (it still carries an
`icon.icns` and `icon.iconset/`; the repo ships `icon.icon/` and lets
electron-builder derive the legacy sizes — see `apps/desktop/AGENTS.md`).
Copying them into `design/` would shadow the canonical files with stale
duplicates.

Instead, **`PwrGit Icon.dc.html` is edited on import**: each of its ten image
`src`s is rewritten from `apps/desktop/build/…` to `../apps/desktop/build/…` so
the artboard renders the files the app actually ships, and the five size-ladder
images point at `icon-macos.png` (scaled by their `width`) because the repo no
longer carries an `icon.iconset/`.

**`github.md` is edited on import too**, for the same reason: its screen-map row
reads `icon.png, icon-macos.png, icon.icon/` where the project still says
`icon.icns, icon.iconset/*`. Copying the project's row back would re-assert an
`.icns` the repo has not shipped since
[#196](https://github.com/pwrdrvr/PwrGit/pull/196).

**`README Header.dc.html` takes the same `../` rewrite**, in both directions.
Its seven image `src`s are `docs/assets/buttons/*.png` and
`apps/desktop/build/icon.png` in the project, and `../docs/…` / `../apps/…`
here. Push the repo spelling up by accident — which is exactly what happened
the first time it was written — and every chip in the project renders as a
broken image, silently.

Those three files are the only content differences between the checked-in
copies and the project, and all three are load-bearing — **re-apply them on
every re-export** or the images break and the provenance note goes stale.

Also skipped: `.thumbnail` (already covered by `design/**/.thumbnail` in
`.gitignore`).

**`chats/` and `uploads/`** — design-session transcripts and pasted reference
screenshots. No artboard references either, and both can carry private context:
internal product decisions, local paths, account names, identifying details in a
screenshot. This repo is public, so they are locked out in the top-level
`.gitignore` rather than reviewed case by case on each re-export:

```
design/chats/
design/uploads/
```

The project currently has neither, so nothing is being suppressed today — the
rule is there so a future export cannot quietly reintroduce one. This matches
PwrAgnt (`docs/design/pwragent-v2/SOURCE.md`). If you ever genuinely need a
screenshot committed, put it under `design/assets/` where it is a deliberate,
reviewable choice.

## How to re-export

1. Read `PwrGit As-Built Coverage.dc.html` first so you know what the project
   is supposed to contain.
2. Pull the project's files with `DesignSync` (`list_files`, then `get_file`
   per path) against the project id in "Source". A person without tool access
   can take the zip from the Projects tab at <https://claude.ai/design>
   instead, but that is the fallback, not the first move.

   With the `claude-design` MCP server, the cheapest byte-exact pull of a large
   `.dc.html` is `render_preview`, then a download of its `serve_url`. The
   served page has three lines injected after `<head>` (lines 4&ndash;6: a
   `<style data-omelette-injected>` element, a `<script data-omelette-injected>`
   element that ends on the next line, and a blank line). Delete exactly those
   and the size equals the `list_files` size. A `serve_url` carries a project
   token: never paste one into a file, a commit, or a PR.
3. **Diff before replacing.** Do not `rm -rf` this directory: `PwrGit.dc.html`
   and `fork-flow/` are not produced by the export and would be lost.
4. Skip `apps/desktop/**`. `.thumbnail`, `chats/` and `uploads/` are already
   gitignored, but delete them from your working copy anyway so `git status`
   stays readable.
5. Re-apply all three on-import edits (see above): the `../` rewrite and
   size-ladder repoint in `PwrGit Icon.dc.html`, the `../` rewrite in
   `README Header.dc.html`, and the screen-map row in `github.md`. Then confirm
   every `src` resolves to a real file under `apps/desktop/build/` or
   `docs/assets/buttons/`.
6. Verify each file's byte size against the project listing — a truncated or
   mistranscribed artboard is easy to miss and renders blank. Exactly three
   files are *expected* to differ, all from step 5: `PwrGit Icon.dc.html`
   (5,945 here against 5,990 there), `github.md` (1,211 against 1,210), and
   `README Header.dc.html` (17,833 against 17,773). Do not "correct" those
   three toward the project.

   One more differs for a different reason:
   `assets/github-invertocat-black.svg` (1,559 here against 1,570 there),
   because the project re-serializes an SVG on write. The paragraph on
   `Fork From Here` above has the byte count. Keep the repo's copy.

   **A downloaded PNG never matches by size, and that is not drift.** Claude
   Design stores a PNG as pushed: `list_files` reports the pushed size, and on
   2026-09-21 every image in the project listed at exactly its repo size. What
   it *serves* is stamped: a `caBX` chunk (a signed C2PA content credential,
   "Claude provided this file…") is inserted after `IHDR`, and every other
   chunk is untouched. An earlier version of this note gave 127,302 bytes
   (measured 2026-09-19) for `assets/tag-locate-before.png`, a 121,532-byte
   file. That was a served copy: the gap is the same 5,770-byte chunk measured on
   `branch-switch-sidebar-after.png` (129,953 served against 124,183 listed).
   So compare an image's size against `list_files`, never against a download.
   Compare a downloaded image chunk by chunk with `caBX` excluded, and keep the
   repo's unstamped originals rather than pulling stamped copies down.
7. Update the "Exported" date above.

`support.js` is generated (`dc-runtime`) and is shared byte-for-byte across Pwr
design projects **of the same generation**, but generations differ in their
component contract — this one is `renderVals()`, an older one was `render()`. A
mismatch fails silently: the template paints and every `{{binding}}` renders
empty. Take `support.js` from this project, not from a sibling, unless you have
verified the bytes match.
