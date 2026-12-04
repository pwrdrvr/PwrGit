---
name: loc-accounting
description: Count and compare PwrGit lines of code with loccount, using Git-tracked files and product, test, documentation, generated, and vendored breakdowns. Use for LOC reports, historical comparisons, and PwrSuite figures.
---

# PwrGit LOC accounting

Produce a reproducible, read-only snapshot of PwrGit. Use Eric S. Raymond's
[loccount](https://gitlab.com/esr/loccount) source-line count (SLOC) as the
default. This is the method of PwrAgent's `loc-accounting` skill, which
produces the PwrSuite figures published on pwrgit.com and pwrdrvr.com. Keep the
two skills counting the same way. Use another metric only when the user asks
for it. LOC and test-to-product ratios measure size, not feature completeness,
test coverage, quality, or engineering effort.

## Pin and select the input

- Record the full and short IDs of the counted commit (and the checkout's
  `HEAD` if it differs), repository path, tool versions, and whether a
  requested remote tip was actually verified. A local `origin/main`
  is only the last fetched tip. Do not fetch, switch branches, or modify a
  checkout without authorization.
- Enumerate paths and modes with `git ls-tree -r -z <commit>`. Count regular
  files from a clean checkout matching the commit, or extract the commit into
  a temporary directory with `git archive`. Check for paths that archive
  attributes omit or substitute. Record the method and any missing paths. Skip
  symlinks such as `CLAUDE.md` and `.claude/skills` so aliases are not
  followed. Account for gitlinks and say whether submodule contents were
  included or unavailable. Do not use another thread's worktree.
- Exclude `pnpm-lock.yaml`, `crates/pwrgit-mcp/Cargo.lock`, other lockfiles
  found in the selected revision, and the generated `THIRD_PARTY_LICENSES`.
  Report the exclusions.
- By default report the total tracked selection, and classify documentation
  and generated or vendored material separately. When the user asks to exclude
  them, state that scope and still identify substantial excluded material.

## Count with loccount

Use `loccount` from `PATH`; on the operator's Mac it may be at
`~/.local/bin/loccount`. Record `loccount -V`. If it is unavailable, report the
blocker rather than silently switching tools. Do not install or update it
without authorization.

From the snapshot root, count the whole selection in one invocation with
`loccount -k -i --no-duplicates -- <paths>`. The `--` stops paths beginning
with `-` from being read as options. `-k` and the explicit paths skip VCS
discovery. `--no-duplicates` counts identical files once, as the published
reports do. Check the operating system's argument limit first. Do not split
the list and sum the runs, because that loses global duplicate handling. If
the list is too long, use directory mode on an isolated snapshot with the same
exclusions and report the differences.

In loccount 2.29, `-i` emits per-file text records of path, language, SLOC and
LLOC separated by colons, even with `-j`. Parse from the right and validate
paths and numbers against the selection. Check for filenames containing a
colon or newline. Derive the total, languages and categories from this one
per-file run, so the duplicate handling cannot change the subtotals.

Capture stderr and summarize it, even when the exit status is 0. At
`9445f127` loccount reported unterminated-string errors on about a dozen
renderer files and two `scripts/` files and still counted them. Account for
every selected path as counted or skipped. Loccount skips hidden paths (`.github/`, `.agents/`), README files,
symlinks, duplicates, unrecognized formats, and files it judges generated. Its
generated check reads comments: it correctly skips `design/support.js`, but it
also skips the hand-written `apps/desktop/e2e/app-mcp.spec.ts`. Report material
skips; do not describe an incomplete count as exact. Loccount reports no
comment or blank totals. Its LLOC support is language-specific, so never
present a partial LLOC sum as the project's logical-line count.

## Classify

Assign each counted file to one bucket, in this order. Check the selected
revision for layout changes and inspect large or ambiguous files.

1. **Docs:** Markdown anywhere, and everything else under `docs/`.
2. **Generated and vendored:** `patches/` and other tracked third-party or
   generated material, ahead of the directory that contains it.
3. **Scripts and CI:** everything under `scripts/`, `apps/desktop/scripts/`
   and `.github/`, including the tests there.
4. **Design:** everything under `design/`.
5. **E2E and integration tests:** `apps/desktop/e2e/`, `*.integration.test.*`,
   and Rust integration tests in `crates/pwrgit-mcp/tests/`.
6. **Unit tests and support:** `*.test.*`, `*.spec.*`, `*.test-support.*`,
   `test_*.py`, `__tests__/`, `test-support/`, `fixtures/` directories, and
   test fixtures named `*fixture.*` or `*fixtures.*` beside product code (for
   example `forge/e2e-forge-fixture.ts`, which ships in main but runs only
   when the E2E forge fixture is configured). Rust test modules also count
   here: any `mod` gated by a `cfg` that requires `test` (`#[cfg(test)]`,
   `#[cfg(all(test, ...))]`, possibly with other attributes in between).
   Count an out-of-line module (`mod tests;`) as a whole file. For an inline
   block, copy it into a scratch file, count those files with loccount, and
   move that SLOC from the product file's bucket to unit tests. Report the
   per-file amounts.
7. **Product source:** desktop main (`apps/desktop/src/main/`), preload
   (`apps/desktop/src/preload/`) and renderer including CSS
   (`apps/desktop/src/renderer/`). Report `packages/shared/src/`,
   `packages/mcp-server/` runtime code including `bin/`, and
   `crates/pwrgit-mcp/src/` separately. `packages/pwrgit/` is the npm
   distribution wrapper. Report substantial data files in product, such as
   large JSON, separately when they materially affect the subtotal, and
   inspect large data files and imported assets anywhere.
8. **Other:** build, packaging and configuration files left over.

The test-to-product ratio is (unit tests and support + E2E and integration) /
product source. Also give unit tests / product. Count tracked SQL migrations
under `apps/desktop/src/main/persistence/migrations/` when relevant,
distinguishing `0001_init.sql` from later migrations.

## Optional cloc comparison

Use `cloc` only when the user asks for it, for example to compare with an
earlier cloc baseline. Label each tool's counts separately and do not merge
cloc's comment counts or per-file categories into loccount totals. Use the
same pinned selection in one `cloc --config=<empty-file> --list-file=<list>
--by-file --csv --csv-delimiter=<delimiter> --report-file=<report>
--ignored=<ignored>` run from the snapshot root. Prefix list entries with `./` so a leading `#` is not read
as a comment. Choose a delimiter absent from paths and language names that is
not a regex metacharacter. Split rows on the literal delimiter and reconcile to
`SUM`. Account for every selected path as counted or listed in `--ignored`,
matching paths against the input list. `cloc` can exit successfully while
omitting timed-out files, so capture its diagnostics and, if that happens,
rerun the whole list with a longer `--timeout` and record the setting. Keep
its default duplicate handling.

## Comparisons and reporting

Lead with a compact snapshot: repo and commit, total SLOC, product source,
unit and E2E test lines, the ratio, and the change from a comparable earlier
snapshot. Then give one category table (category, files, SLOC) starting with
a single **Product source** row, then unit tests and support, E2E and
integration, design, scripts and CI, docs, generated and vendored, other, and
a total. Put the main, renderer (TS/TSX and CSS), preload, shared, MCP server
and Rust crate breakdown in a short paragraph below the table. Follow with
language counts, exclusions, skipped files and scanner errors.

Reference point: the published figure (173k product lines, 0.98 test lines per
product line) is commit `4e1109ac` from 2026-12-02. With this method it gives
173,308 product SLOC, 143,197 unit, 26,458 E2E and 411,435 total. The
published run filed the 265-line `crates/pwrgit-mcp/tests/checkout_directory.rs`
under unit tests (143,462 unit, 26,193 E2E); the combined test lines and ratio
are the same. If product, combined test lines or the total differ in a rerun
there, the method has drifted from PwrAgent's.

Explain methodology changes before comparing with a past result, and date
historical results with their commits. Use verified commits and matching scope
when comparing PwrGit with PwrAgent or other projects. For questions about
completeness or coverage, compare actual capabilities or coverage evidence
separately.
