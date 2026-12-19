# Clone, fork and route dialogs

This guide covers the Clone and Fork dialogs, fork tracking repair, and the route graphic.

Code paths in backticks are relative to [apps/desktop/src/renderer/src/features/sidebar](../../../apps/desktop/src/renderer/src/features/sidebar/).

## Clone and Fork… ask the forge the same question

Clone's "Clone from" pair (the original, or your fork) runs
`repo:forkPreflight` once per pick, after `repo:forkTargets`, as
`ForkRepoDialog` does. `repo:forkTargets` runs once per instance, 300ms after
the source box first asks a forge anything, never on open. The default, pill
and submit label come from `clone-from.ts` and `forkAction` (unit-tested), not
JSX.

- **Creating a repository is never a default.** Your fork is preselected only
  when you cannot push to the original *and* the fork exists.
- **`originRepository` is the one source of "what origin will be"** for the
  protocol cards, "Will create" and the SSH recovery card.

A repository that is **itself a fork** gets an "Add `upstream`" row, on by
default: parent first, then root for a fork of a fork. `repo:clone` carries
the slug. Lineage sources:

- **A search row has no `parent`**, so absence means "not asked".
  `cloneLineageSource` takes preflight's source, then a one-off
  `repo:checkCloneSource`, then the pick, and accepts only one that names a
  parent.
- **Your own fork gets no preflight** without another account to fork into;
  that is when the lookup runs. Never per keystroke; a successful exact-name
  check is already the answer.
- **Clone waits for the answer** (`lineageKnown`). An early Enter would clone a
  fork without its default-on upstream row.
- **GitHub search rows carry `isFork`** (no parent). `true` draws the row at
  the pick with target `checking…`; `false` skips the lookup.

Design: `design/Upstream When Cloning a Fork - UX Review.dc.html`.

"Recent history only" sits under Clone with, off by default, drawn at open
and never forge-dependent (`CloneHistoryRow`). On, it offers one row of
choices: 90 days, 180 days, 1 year (the default), 100, 1,000 and 5,000
commits, and Custom, which becomes a small amount and unit only when picked.
`clone-history.ts` decides it: while on, it either sends a valid `history` or
blocks Clone with the reason in the row (a bad custom amount, your fork, the
GitCafe CLI). It never quietly becomes a full clone. Design:
`design/Shallow Clones - UX Review.dc.html`.

**Nothing below the source may move after the pick.** The forge answers
0.6–2s later, with focus already in Check out to; late rows moved focus, Clone
with and the footer ~100px. Draw every forge-dependent row in the pick's frame
and change only its words:

- the pair (accounts asked early, or `viewerCanPush: false`, which no
  account's own repository has);
- the pending upstream row;
- "Fork into" on the Clone from label's line, hidden while the original is
  chosen;
- the cards' top lines, at chip height.

**The source results box keeps one height whatever it holds** (three rows,
two in a short window): the instance list before typing, a prompt, the check
in flight, a 404, one row or many. A message clamps to two lines. Rows are
held, dimmed, while the next search runs, ranked against the query they
answered, and kept through a pick so a same-named row on another instance is
one click away. A pick never reorders them. Held rows from an instance that
leaves the search (signed out or switched off mid-dialog) are dropped. **A
settled search or exact-name / local-path check picks the top (or arrowed)
row automatically** (`autoPickCloneSource`, keeping the typed query and focus
in the box, ignoring hover, and letting ArrowUp/ArrowDown step an automatic
pick; `clone-auto-pick.property.test.ts`).
`clone-search.model.test.tsx` models the box's rows, highlight and picks
through late, out-of-order and failed answers (`MBT_RUNS=300` locally).
**An All search names every instance it could not ask.** Main returns
`skipped` beside the rows, and the box pins one muted line to its foot
(`.clone-skipped`), with the sign-in command for a lapsed sign-in. Dropping a
failed instance whenever another answered made a repository on it read as
missing (`clone-service.search-skips.property.test.ts`).

**Each result row says where you already forked it, and opens on its
forge.** Main answers `viewerForks` with the rows: GraphQL
`repository.forks(affiliations: [OWNER, ORGANIZATION_MEMBER])`, aliased ten
rows per query, at most four `gh` processes at once across every lookup and
instance (GitHub resolves aliases one after another, so one 40-alias query
took ~2.2s; four of ten take ~1.1s; a per-lookup ceiling let overlapping
searches multiply it). `viewer-forks-fanout.property.test.ts` holds the
ceiling. Answers
are cached five minutes per repository in `ViewerForkReads`
(`main/git/viewer-forks.ts`), cleared by a fork or a sign-in change, and the
search waits at most 2s; it never fails a search. Every lookup is opt-in
(`viewerForks: true`): Clone's search and its drawn exact-name check ask;
Fork…'s search, the lineage lookup and a clone's upstream check draw no forks
and never wait on them. Absent is "not asked",
never "no fork". Because the answer comes with the rows, the "your fork" chip and the
ranking bonus (`VIEWER_FORK_BONUS`, below an exact name or slug) are final
when the rows are drawn. The row's open button is a sibling laid over a slot
every forge row reserves (a button cannot hold a button), out of the Tab
order; the row's menu (`cloneSourceMenuItems`, right-click, menu key or
Shift+F10) opens the original or each fork and copies. A pick whose forks are
known starts "Fork into" on an account holding one (`cloneForkTarget`); a
"Fork into" choice holds only for the source it was made on. It also asks
preflight about the fork's real name, so a renamed fork is found.
`clone-source-row.property.test.ts` and `viewer-forks.property.test.ts` hold
these. Design: `design/Clone Results You Can Tell Apart - UX Review.dc.html`.

**"Search in" is drawn from the first frame at a fixed width**, so CLI
discovery that lands while the dialog is open changes its options, not the
field under it. Before typing, the box lists every instance a CLI knows
(`cloneSearchInstances`, held to `searchableForgeInstances` by its property
test), skipped ones muted with the reason. In All, the highlighted row's
instance stands in for the scope when asking for fork accounts, so the pair is
drawn at the pick. The body reserves its scrollbar gutter.

**"Search in" is never disabled for having one instance or none.** It ends
with a Settings → Forges group, one entry per product
(`cloneScopeSettingsValue`), that opens Settings on that product's card
and leaves the scope as it was. A `repository_not_found` check adds a
**Check sign-in** button under main's sentence; main's text stays, since MCP
clients read it too. A keyboard step on the closed select (typeahead
everywhere, including a Space typed within a second of a letter; arrows off
macOS) fires `change` with nothing picked, so a Settings entry reached that
way opens nothing (`stepsClosedSelect`). The flag lives only for the key's own
task, so a VoiceOver pick, which sends no key, still opens Settings.
`clone-scope-settings.property.test.tsx` and `.model.test.tsx` hold this, and
`e2e/clone-scope-settings.spec.ts` checks that nothing below moves. Design:
`design/Search In Goes Somewhere - UX Review.dc.html`.

**The body never scrolls sideways**; "Fork into" is a bounded select because a
pill per account overflowed for an account in a dozen organizations.
`e2e/clone-dialog-layout.spec.ts` models all of this against the real dialog,
including late discovery and scope switches (`MBT_RUNS=200` locally).

To measure, do as pwrdrvr/PwrGit#477: a Vite build of the dialog against a
fake bridge with delayed answers, a `layout-shift` observer, and a rAF sampler
on the controls below. Known remaining shift: a fork of a fork's radio list
appears when the lineage arrives. Design:
`design/Clone Dialog Layout Shift - UX Review.dc.html`.

**Fork… opens once, already drawn.** The App asks `repo:forkDialogPrepare`
(catalog, accounts and preflight, in place the checkout's, all in parallel)
and opens the dialog with the answer (`prepared`); the Add menu asks as it
opens, and main shares one answer, so a click usually finds it ready. Past
250ms a status pill says what it is waiting for; past
`FORK_PREPARE_TIMEOUT_MS` the dialog opens without it and asks for each part
itself. With `prepared`, the dialog's first owners and preflight effects are
keyed to what it answered and ask nothing until an input changes. Main
answers for the dialog's own `defaultForkTarget` and `defaultUpstream`;
answering for another account or upstream would re-ask and redraw. Main keeps
the forge reads behind it (`fork-dialog-reads.ts`): owners 5 min,
repositories 45 s, not-found and prepare 3 s, all coalesced, and retired when
a fork finishes or forge sign-in changes. `ForkRepoDialog.prepared.test.tsx`
holds the first frame equal to the settled one; `e2e/fork-dialog-open.spec.ts`
measures it in a harness (the Fork button must not move).

**Opened on a repository, the source box is focused with its text
selected**, so one paste replaces it. **A settled search picks the row Enter
would take**: the top one, or the one arrowed to, never one the pointer
merely rests over (`autoPickSource`, held by its property test). The box
keeps what was typed; a lone result used to leave the button disabled until
clicked. A pasted `owner/name` the search did not return is picked as typed,
never swapped for another repository.

**A submitted fork is about inputs a preflight answered.** The button, and
Enter in Check out to, wait while an answer is in flight and while a typed
name is still inside its 300ms debounce (`answering`): until then the label,
the "name is free" chip and any existing-fork or collision answer describe
another name or account. `ForkRepoDialog.submit.property.test.tsx` models
names, accounts, pastes, time and out-of-order answers, in place and not.

Fork… from a checkout (`inPlace`) forks it **in place** while the source is
that checkout. It asks `repo:forkCheckoutPreflight`, submits
`repo:forkCheckout`, and draws `ForkRemotePlan` (shared with
`ForkCheckoutDialog`) in place of Clone with / Check out to. Reveal wins when
your fork is already checked out elsewhere. Design:
`design/Fork While Cloning - UX Review.dc.html`.

## Fork tracking repair draws the route, from one dialog

A remote rename can leave a branch pulling from and pushing to the fork's
parent. Push (refused), Pull's menu and the Remotes card all open
`ForkTrackingRecoveryDialog`. **Only that dialog changes the branch's
upstream.** `ForkRoute` draws Now and After as three boxes (original, this
checkout, fork); the git command sits under "In Git terms".

- **Only a refused push says the original is closed to you.**
  `viewerCanPush` is known only for `origin` (here the fork), and a maintainer
  with a fork can still push upstream. Pull and Remotes draw no "can't push".
  Publish and Fork&hellip; may, from `viewerCanPush: false`: there `origin`
  *is* the original.
- **Offer a fork other than `origin` only after the forge confirms** it forks
  the same parent and accepts your pushes. `remote:inspectForkTracking` asks
  after it releases the repository lock. Never guess from a remote's URL. Two
  or more draw the scrolling Push to list.

Design: `design/Fork Tracking Repair - UX Review.dc.html`, 2b and 4a.

## The route is drawn wherever a fork changes where a branch goes

`RouteStrip` (`ForkRoute.tsx`) generalizes the repair's strip (three boxes,
verb-directed arrows, a phase pill). It also draws
Fork&hellip;'s plan (`forkPlanRoutes`), Publish's destination
(`publishRoute`), and the Remotes card, healthy case included
(`remotesRoute`). `RouteLine` is the one-line form under each Pull menu
choice. **Roles come from `routedRemotes` in `@pwrgit/shared`, never from a
remote's name:**

- **The forge's identity names fork and original only while origin's URL
  still matches it.** A remote called `upstream` that is not the parent is
  "other", with no role.
- **Draw "You can push" only from `viewerCanPush`, and only for a remote whose
  push URL is origin's repository.** No pill means "not asked" (Publish to the
  original says so).
- **Sync's dotted arrow needs the original to be known to carry the branch**:
  its default branch, a fetched branch of that name, or the branch it tracks
  now (the repair). Absence from the preview sample proves nothing, so draw no
  arrow.
- **One-line routes use the strip's order**: original first, this checkout
  dashed (`RouteLine` in Pull's choices, `ForkRouteLine` in its repair note).
- **Fork&hellip; draws strips only for a branch that tracks a remote**
  (`routeBranch`). An unpublished branch keeps the "Afterwards" list.

Design: `design/Fork Route Graphic - UX Review.dc.html`.
