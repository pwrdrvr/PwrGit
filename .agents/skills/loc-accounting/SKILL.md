---
name: loc-accounting
description: Count and compare PwrGit lines of code using Git-tracked files, with product, test, documentation, generated, and vendored breakdowns. Use for LOC reports, historical comparisons, or evaluating cloc against loccount.
---

# PwrGit LOC accounting

Produce a reproducible, read-only snapshot of PwrGit. The Pwr suite uses
`cloc` code lines as its common baseline, with blank and comment lines tallied
separately. Use the user's requested metric and exclusions when they differ.
Interpret LOC and test-to-product ratios as size measurements.

## Pin and select the input

- Record the full and short commit IDs, repository path, tool versions, and
  whether a requested remote tip was actually verified. A local `origin/main`
  is only the last fetched tip. Do not fetch, switch branches, or modify a
  checkout without authorization.
- Enumerate paths and modes with `git ls-tree -r -z <commit>`. Use regular
  tracked files from a clean checkout matching the commit or extract the
  commit into a temporary directory with `git archive`. Check for paths
  omitted or substituted by archive attributes. Record the method and any
  missing paths. Skip symlinks such as `CLAUDE.md` and `.claude/skills` to
  avoid following aliases. Account for gitlinks and state whether submodule
  contents were included or unavailable. Do not use another thread's worktree.
- Exclude `pnpm-lock.yaml`, `crates/pwrgit-mcp/Cargo.lock`, other lockfiles
  found in the selected revision, and the generated `THIRD_PARTY_LICENSES`.
  Report the exclusions.
- By default include documentation and tracked third-party or generated
  material in the scan. Apply any requested exclusions before running `cloc`
  so excluded files cannot affect deduplication. Identify substantial excluded
  material in the report.

## Count and classify

Use `cloc` from `PATH`. Make one file list from the pinned tracked selection.
Prefix each relative path with `./` so a leading `#` in a root-level filename
does not turn the list entry into a comment. A list file is line-delimited, so
detect filenames containing newlines and use a safe alternative or report the
limitation.

Choose a single delimiter such as `@` that is absent from the input paths and
`cloc` language names. Avoid regex metacharacters such as `|` and `+` because
`cloc` 2.10 interprets the delimiter as a regex when writing `--ignored`.
Run `cloc --config=<empty-file> --list-file=<list> --by-file --csv
--csv-delimiter=<delimiter> --report-file=<report> --ignored=<ignored>` once
from the snapshot root. The empty config bypasses local options.

Split by-file rows on the chosen literal delimiter and verify each row's
fields. `cloc` may emit unquoted filenames containing commas or quotes.
Count files from the data rows and reconcile blank, comment, and code totals
to `SUM`. Validate `--ignored` independently. With a regex-safe delimiter,
`cloc` 2.10 writes `path, reason` entries there. Match paths against the input
list so embedded commas do not truncate filenames. Normalize the `./` prefix
when comparing paths. Account for every selected path as counted or omitted,
and report unexplained omissions or delimiter ambiguity even if `SUM` matches.

Capture diagnostics as well as the exit status because `cloc` can exit
successfully while omitting timed-out files. If that happens, rerun the whole
list with a longer per-stage `--timeout` and record the setting used. Keep
per-file output in the report files.

Keep `cloc`'s default duplicate handling for comparisons with the previous Pwr
suite reports. Derive both language totals and exclusive category totals from
the **same by-file run**, and reconcile them to its SUM. Separate invocations
can select different copies of identical files, affecting category totals and
sometimes the total itself. Record timeouts, unknown formats, duplicates and
other omissions; do not present an incomplete result as exact. If `cloc` is
unavailable, report the blocker or use a clearly labeled alternative rather
than silently changing methods.

Classify each counted file once. Use this order for PwrGit, checking the
selected revision for changes in layout and inspecting ambiguous files.

1. Documentation and agent guidance include Markdown throughout the tree,
   including `docs/`, `.agents/skills/`, and Markdown under test or design
   paths. Classify non-documentation helpers in those directories by role.
2. Tracked generated and vendored material takes precedence over its enclosing
   source directory. Inspect large data files, imported assets, and upstream
   notices. Git binaries staged for distribution are normally outside the
   tracked selection.
3. E2E and integration tests include `apps/desktop/e2e/`, its harnesses and
   fixtures, `*.integration.test.*`, and the Rust integration tests in
   `crates/pwrgit-mcp/tests/`. Unit tests and support include `*.test.*`,
   `*.spec.*`, `test_*.py`, `__tests__/`, `test-support/`, and
   `*.test-support.*` elsewhere.
   Inspect colocated fixtures and inline Rust tests. State which fixture
   files are included and how mixed production/test files were counted.
4. Product source includes the desktop main (`apps/desktop/src/main/`),
   preload (`apps/desktop/src/preload/`), and renderer including CSS
   (`apps/desktop/src/renderer/`). Report `packages/shared/src/`,
   `packages/mcp-server/` runtime code including `bin/`, and
   `crates/pwrgit-mcp/src/` separately. `packages/pwrgit/` is the npm
   distribution wrapper. Identify substantial non-code data separately.
5. Report `design/` artboards, tooling and CI under `scripts/`,
   `apps/desktop/scripts/`, and `.github/`, and remaining build, packaging,
   or configuration files as non-product buckets.

Report files and code lines per language, comment total, category counts and
paths, and test/product ratio using the stated test and product buckets.
Identify large generated or vendored files counted by `cloc`. Count tracked
SQL migrations under `apps/desktop/src/main/persistence/migrations/` when
relevant, distinguishing `0001_init.sql` from later migrations. Explain
changes in methodology before comparing with a past result. Date historical
results and tie them to their commits.

## loccount cross-check

For a standard snapshot, also report SLOC from Eric S. Raymond's
[loccount](https://gitlab.com/esr/loccount) when installed. Pass the same
pinned file selection to both tools. Use the requested tool if the user
specifies one. Check `loccount -V` and look in `~/.local/bin/` if it is absent
from `PATH`. Do not install or update tools without authorization.

Use `--no-duplicates` to count identical files once, as `cloc` does by
default. The tools may retain different copies. Use `-j` for aggregate JSON
lines. Run `-i` separately when per-file counts are needed and reconcile
them to the aggregates. Use `-k` whenever passing the explicit pinned path
list, including from an extracted archive, to bypass VCS discovery. Check the
operating system's argument limit before passing a large list. Preserve global
deduplication by passing the whole list in one invocation, or use directory
mode with documented exclusions and limitations.

Even with the same paths, loccount may skip hidden paths, README files,
symlinks and generated files, and its language identification differs. Capture
and summarize scanner errors and warnings, including successful exits. It does
not report comment or blank totals. Its LLOC support is language-specific;
never present a partial LLOC sum as the whole project's logical-line count.
Investigate large tool discrepancies rather than attributing them to one
cause without evidence.

## Comparisons and reporting

Lead with the repo and pinned commit, `cloc` code lines and `loccount` SLOC
when available, product source, combined test lines, and test-to-product
ratio. Use `cloc` for the category table and ratio by default. Label the
table with the tool's metric. Give the change from a comparable earlier
snapshot when available.

Use one compact category table with columns for category, files, and lines.
Start with a single **Product source** row. Follow it with unit tests and
support, E2E and integration tests, design, scripts and CI, docs, and a total
row. Group small remaining categories under Other when useful and identify
material generated and vendored items below. Put the main, renderer
(including CSS), preload, shared package, and MCP breakdown in a short
paragraph below the table. Follow with language counts, exclusions, and
material scanner limitations.

Use verified commits and matching scope when comparing PwrGit with PwrAgnt or
other projects. For questions about completeness or coverage, compare actual
capabilities or coverage evidence separately. Recheck historical figures and
paths before using them to describe a current revision.
