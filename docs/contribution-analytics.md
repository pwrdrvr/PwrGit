# Contribution analytics

The title-bar chart button and **View → Contributions** open or focus a
profile’s Contributions window. The repository stays visible in its own
window. Account chips select one or more connected hosts. GitHub is the first provider, including
configured Enterprise hosts. No new token, signup, hosted analytics, telemetry
contents or forge mutations are introduced. GitLab and GitCafe are explicitly
unavailable until they implement equivalent verified reads.

## Measures and dates

**PRs merged by me** compares the actual GraphQL `mergedBy` immutable node ID
with verified `viewer.id`. **My PRs that were merged** compares `author.id`,
regardless of merger; their intersection is counted once. **My PRs created**
uses author identity and `createdAt`. Actor login is verified alongside ID on
every request. Bots, null/deleted actors, auto-merge and merge queues are never
inferred human actions. REST bot login suffixes differ from GraphQL; stable actor
IDs avoid that ambiguity.

The default is 30 complete civil days plus today. Today, 7, 30, 90,
6 months, 1 year and Custom are local views of saved UTC instants. Custom can
span up to 366 dates. The zone defaults to the system zone. Changing it
re-buckets locally. Today always runs to the current instant in that zone.
Civil midnights handle 23- and 25-hour DST days. The Today chart assigns each
real hour its own bucket, so repeated clock hours remain distinct.

Today's events count in totals. Average, active days, busiest day and streak
use collected complete days. In the Today view those statistics use the prior
30 complete days. Typical by now compares the event count at the same local
time across those days. A gap in the ledger breaks a streak and leaves those
days out of the average.

Hourly, daily or weekly stacks follow the selected range. Weekly buckets start
Monday, with only selected dates contributing to edge buckets. The table
shows organization, repository or day totals. Today's feed lists merges and
their local times. The Share menu exports the displayed buckets as CSV or
JSON, with range, zone, measure and coverage. The JSON includes the matching
PR records. Complete author histories also support a separate flow CSV.
Exports are explicit and local, and CSV cells guard against spreadsheet
formula injection.

## Share image

**Share image…** in the Share menu opens a sheet that previews a picture meant for
pasting into chat or a post, and copies it as a 1800×760 PNG (or saves it).
The picture stacks by organization, by repository (top 8 + Other), or shows
the total only, with no names at all. Each namespace is shown or masked on its
own: masked orgs become Org A, Org B… by volume, their repositories Org
A/repo 1…, and other people's personal namespaces User A…. **Everything starts
masked except the viewer's own personal namespace**, so a reflexive Copy never
names an employer. Choices persist per profile, host and account in
`localStorage`; nothing about them is sent anywhere.

Names are resolved in `packages/shared/src/contribution-share.ts` before the
picture is drawn, and the picture is a standalone SVG built from those labels
alone (no live DOM, no `<title>` tooltips, no metadata), rasterized through a
canvas and handed to the existing `clipboard:writeImage` IPC. The preview is
that same SVG, so what the user checks is what they paste. The earlier
"Export chart" SVG download is gone: it cloned the on-screen chart, carried
every org and repository name in per-bar tooltips, and had no legend.

Creation/backlog compares **authored creations** with **authored PRs merged by
anyone**, never with the different merger population. Lifetime visible author
metadata and closed/reopened/merged history reconstruct OPEN stock at the
selected baseline, daily endings and cutoff. Closed-unmerged transitions,
reopenings and terminal CLOSED stock are separate. Total created-not-yet-merged
includes terminal closed PRs; the selected creation cohort separately reports
its merge percentage by cutoff. A cumulative created-minus-merged flow gap is
explicitly not backlog. Recent cohorts have had less time to merge, so age
matters when interpreting their merge percentages. Incomplete histories do not publish complete stock.

## Direct provider and completeness

The provider supplies identity, repository/organization inventories, native
merged PR pages, lifetime authored PR pages and filtered lifecycle pages. It
uses existing hardened `runGh` authentication/transport and forge host gates.
Every request verifies the same viewer ID and login; no credentials are read
out of the auth store.

Repository enumeration explicitly sets **both** `affiliations` and
`ownerAffiliations` to `[OWNER,ORGANIZATION_MEMBER,COLLABORATOR]`; the latter’s
OWNER default silently loses collaborator/org projects. Forks, archived repos,
visibility, owner type and immutable IDs are retained. Received and distinct
counts must match stable `totalCount`; changing counts, duplicate IDs, missing
cursors, unclassified partial GraphQL errors and lost access stop with incomplete coverage.
Organizations provide membership context, not a sweep of all public org repos.

Merger reads use repository node IDs and
`pullRequests(states:MERGED,first:100,orderBy:UPDATED_AT DESC)`. Process the whole
page, filter actual `mergedAt` against the frozen window, then stop when its
oldest `updatedAt` predates start. Old merges recently edited do not enter the
result. Deduplicate immutable repository + PR IDs. Search is not used: GitHub
has no `merged-by:` qualifier, caps issue search at 1,000, and has demonstrably
omitted a valid merged PR despite count agreement and `incomplete_results=false`.

The initial author read uses lifetime `viewer.pullRequests`, all three states,
ordered by `CREATED_AT`. Top-ups read an `UPDATED_AT` prefix through the cursor.
Each node’s author ID must match the viewer ID. The full walk checks stable
`totalCount`, received and distinct counts. A prefix checks duplicate IDs and
count bounds before applying the stop. Old merged-before-start rows can be
discarded, and older OPEN/CLOSED rows provide stock baselines. A terminal
CLOSED PR last updated before start has a frozen state for the interval.
Other authored candidates need verified lifecycle history.

Lifecycle reads request only CLOSED/REOPENED/MERGED timeline items, IDs and state
event timestamps, in batches of up to 25 PRs. **First-page `filteredCount`** pins
the expected count. Subsequent cursor-scoped `filteredCount` may shrink and is
not asserted identical. Exhaust pagination, reject repeated IDs, and compare
received distinct events with that initial expectation. `totalCount` counts
neither filtered events nor all UI timeline nodes and cannot validate either.
Completed history must reconcile with recorded state and contain exactly one
terminal merge event for a merged PR. Scalar `mergedAt` supplies merge cutoffs
and buckets; the merge event can lag by a second. A close paired at the merge
event or scalar timestamp is suppressed rather than counted as closed-unmerged.
No comments, titles, bodies or review text are fetched.

“Finished for visible inventory” describes accessible metadata, not inaccessible
history. Merger coverage traverses current affiliated repositories, plus known
viewer-authored external merges. Other-author merges in external/former-access
projects remain unverified. Direct author coverage includes visible personal
and external projects; deleted/inaccessible PRs remain unknown. SSO and permission
failures are missing coverage, never zero. For SAML SSO refusals with an explicit
path to an authored-connection node, collection keeps the other validated nodes
and advances the returned cursor, counting each refused node separately. A
wholly blocked page can advance too. Other GraphQL errors still stop collection.
SSO-blocked repositories are skipped for the rest of the pass; a refused
lifecycle batch is isolated before attributing it to an organization. Accessible
work finishes with partial status, named blocked organizations, and skipped
counts. Complete backlog/cohort statistics remain unavailable.

GitHub's SSO error may omit the organization name. A bounded read of the
`X-GitHub-SSO` header on `user/repos` supplies blocked organization IDs. Public
organization-directory lookups resolve exact matching IDs to logins; unavailable
names remain identified by ID, or explicitly unknown. Raw errors and expiring
SSO authorization URLs are not retained. These reads use the same configured
CLI host and never request new scopes.

After an accessible pass finishes, Resume retries the first skipped authored
page and repository cursor, and incomplete lifecycle histories. Original UTC
bounds and previously collected records are retained. Interrupted passes first
finish their accessible walk so a persistent early SSO gap cannot starve later
repositories across the page budget. Personal namespaces remain distinct from orgs;
owner labels reflect current ownership, not historical transfers. GitHub pages
are not a transactional snapshot: frozen cutoff, ID checks and state/count
checks detect some concurrent changes; refresh recollects when inconsistent.

GitLab’s documented `merge_user` and `merged_at` can support a later adapter
(`merged_by` is deprecated), with its own identity/access/history validation.
Unsupported forges never borrow GitHub semantics.

## Schema, privacy and limits

Migration `0056_contribution_ledger.sql` creates an account ledger keyed by
**profile + canonical host + viewer ID**. Repositories and immutable PR IDs
store metadata in separate rows. The metadata row holds UTC coverage spans,
`coveredFrom`, `syncedThrough`, the last successful settle instant, and the
state of a resumable collection. Profile deletion cascades. On first access,
the older range snapshots are folded into the ledger and retired together.
Overlapping PRs are deduplicated. Gaps between older ranges remain explicit.

The initial pass walks the last 90 complete days and today. Opening the window,
focusing it with data older than 60 seconds, or leaving it visible for five
minutes requests a top-up. Refresh does the same on demand. Top-ups overlap the
UTC cursor by 10 minutes. The first pass of a civil day also settles from
midnight yesterday or the older cursor. The Refresh menu can re-check seven
days. Backfill covers only missing historical spans and asks first. Rebuild
keeps the saved ledger visible until its replacement is complete.

Between daily settles, an automatic top-up or Refresh lists affiliated
repositories by `PUSHED_AT` and stops at the first one last pushed before the
pass's start. A merge always pushes its base branch, so only those repositories
can hold a new merge. The cost of a top-up follows the repositories that
changed, not the size of the inventory: 3 requests when nothing changed,
whether the account has 50 or 800 repositories (it was 7 and 51).
GitHub documents `pushedAt` as the last repository push and gives no ordering
guarantee linking it to a pull request becoming visible as merged. So the
daily settle, Re-check, Rebuild and Backfill still sweep the whole inventory in
name order. They are the safety net for anything a push-ordered read could
miss. Every pass batches up to 20 first PR pages per request, then follows the
connections that need another page. It stops each merged PR walk at the
`UPDATED_AT` cursor and reads the updated authored prefix. SSO-blocked batches
fall back to individual repo requests so the refusal can be attributed.

A pass that resumes a cancelled checkpoint keeps that checkpoint's frozen end,
then carries straight on to a top-up, so a sync never stops short of now.

A bounded checkpoint keeps audit counts and unfinished work across retries.
Only a completed pass advances its coverage. Missing organization data leaves
a coverage chip. Retry these orgs scans merged PR connections for known affected
repositories and re-verifies the authored inventory. When GitHub cannot name
the blocked organization or repo, the retry re-checks the missing interval.
Saved rows stay visible during offline and quota-limited periods. A reported
rate reset schedules a retry while the window is visible. The provider limits
and actor checks still apply. CLI work is serialized and each activation
pauses at 1,000 requests.

The ledger trims merged PRs on sync to 400 rolling days. Older unmerged
authored stock may be retained for lifecycle baselines. Limits are 10,000
repos, 20,000 retained PRs, 2,000 lifecycle events per PR, and 50,000 lifecycle
events per account. Clear saved data is available under About these numbers.
Credentials, titles and bodies are never stored.

## Validation

Invented fixtures cover >1,000 direct records and a count-consistent search
omission, author/merger/overlap, bot IDs/null actors, UTC/local midnight and DST,
civil-day presets, zero filling, partial today, shifted historical
baselines/reopens/closed stock, external lifetime author inventory, both repo
filters, missing/repeated cursors, changing counts, filtered timeline counts,
SSO failures, checkpoint resume and profile/account/host isolation. Ledger
cases replay fall DST, late merge visibility, cursor overlap and gapped legacy
snapshots. UI cases change zones without IPC, check complete-day averages,
exercise Backfill and quota reset, and inspect the shared image and exports.
The Chromium harness in `apps/desktop/e2e/harness/contributions` uses only
contrived account and repository data.

References: [GitHub User](https://docs.github.com/en/graphql/reference/users#user),
[GitHub Repository](https://docs.github.com/en/graphql/reference/repos#repository),
[GitHub PullRequest](https://docs.github.com/en/graphql/reference/pulls#pullrequest),
[GitHub PullRequestTimelineItemsConnection](https://docs.github.com/en/graphql/reference/pulls#pullrequesttimelineitemsconnection),
[GitLab merge requests](https://docs.gitlab.com/api/merge_requests/).
