---
name: model-based-bug-hunt
description: Reproduce and investigate PwrGit bugs with property, model, and oracle tests. Use for regressions in rule-heavy behavior, state transitions, event ordering, Git-derived state, or renderer layout.
---

# Model-based bug hunting

Read the repository's guidance on test selection, Git oracles, and CI budgets.
[Property, model and oracle tests](../../../docs/property-model-oracle-testing.md)

## From a report to a wider search

1. **Reproduce the reported bug first.** State the broken promise in one
   sentence. Write the smallest property that reaches the symptom and watch
   its assertion fail on the pre-fix code before writing the fix. For #512,
   the promise was that PwrGit can drop or pop any stash Git lists. The model
   shrank the failure to pushing a stash, running `git gc`, and dropping it
   through PwrGit. [Stash service model](../../../apps/desktop/src/main/git/stash-service.property.test.ts)
2. **Widen through the layer that shows the symptom.** Drive the entry points
   the feature uses and keep the ownership, event propagation, and read paths
   that could explain the symptom in play. Stub at the external boundary.
   The forge differential drives real `ForgeHosts`, `ForgeStatusService`, and
   the Settings, change-request, clone, and fork consumers using controlled
   CLI behavior. Compare the affected outputs at the same settled point and
   label each by surface. [Forge surfaces property](../../../apps/desktop/src/renderer/src/features/settings/forge-surfaces.property.test.ts)
3. **Generate operations the system can produce.** Replay Git commands,
   PwrGit actions, or delivery orders the app can actually see. The stash
   model creates packed refs with `git gc` in a temporary repository and
   uses a command precondition to skip removal on an empty stack. Include
   stale replies, duplicate events, and competing operations where the
   boundary permits them. Put external behavior and ordering in the generated
   input so fast-check can shrink the whole scenario. Use `fc.commands` for
   stateful replay or `fc.scheduler` for ordering, with explicit readiness
   signals and bounded settling where needed. [Real-Git test guidance](../../../docs/guides/main-git/testing.md)
4. **Take the oracle from the promise.** Express the rule independently of
   the implementation and check it after the relevant transitions. Use Git
   plumbing for Git-derived state, a small reference model for rules, or a
   differential when two paths must agree. The Git Settings property computes
   whether a newer build exists using a known version order and checks that
   the card and navigation child agree on what to show. Document permitted
   transient states or outcomes. If a counterexample is outside the promise,
   narrow the generator with a documented precondition and keep the assertion
   intact. [Git Settings property](../../../apps/desktop/src/renderer/src/features/settings/git-settings-view.property.test.ts)
5. **Search widely locally and pin the shrunk cases.** Increase `numRuns`
   locally and keep the committed count within the repository's budget. If
   longer sequences matter, use an appropriate `size` or `minLength` since
   `maxLength` only sets a ceiling. Use the reported `seed` and `path` to
   replay a failure while investigating. Turn each shrunk counterexample into
   a named test that calls the same replay helper with the explicit operations
   and boundary conditions. Reset the fixture for every replay, including
   shrinking. Name each test after the promise it broke and keep it runnable
   on its own, even if the generated sweep stays local.
6. **Verify each pinned case against pre-fix code.** In a scratch worktree
   with the fix and tests committed, save the fixed source outside the
   checkout. Extract the affected source with `git show <pre-fix-commit>:<path>`
   into a temporary file before replacing it. Keep the new tests in place.
   Check `git diff --stat` for the intended source change and run each named
   case in isolation. Confirm that it fails at the expected assertion.
   Restore the saved source, verify it with `cmp`, and rerun each case to
   confirm it passes.
7. **Report the evidence.** Record the operation sequence, the assertion
   that failed before the fix, and the passing result afterward. Identify
   simulated behavior in CLI or event fixtures and describe what was observed
   in the app or at the external boundary.

## Layout shift and overflow

jsdom has no layout engine. Run models for cumulative layout shift (CLS) or
overflow in real Chromium using PwrGit's hidden Electron harness. Mount the
production renderer components, styles, and fonts over a fake preload bridge
with contrived data. The section-headings spec checks for overlaps, wrapping,
and clipped text at several widths and exercises changes such as a scrollbar
appearing. Use PwrSuiteLab for tests that need a visible app window.
[PR screenshots](../../../docs/pr-screenshots.md) ·
[Harness pages](../../../apps/desktop/e2e/AGENTS.md#harness-pages) ·
[Section headings spec](../../../apps/desktop/e2e/section-headings.spec.ts)

Generate widths, content changes, and update sequences that can trigger the
bug, such as worktree badges appearing and creating a scrollbar. Wait for the
harness and fonts before taking the baseline. Observe Chromium's layout-shift
entries from before the triggering update through the settled render, or
compare element positions when the promise is that a specific control stays
put. For overflow, measure bounds and clipping in Chromium and also assert
that the required content is visible. A hidden label can satisfy a bounds
check. Pin the shrunk widths, content, and actions as named harness cases
and apply the same pre-fix verification.

## Verification commands

From the repository root, compare `node --version` with `.nvmrc`. If they
differ, run `source ~/.nvm/nvm.sh && nvm use` before installing dependencies
or running checks. Use a separate `pnpm i` in a new worktree.
[Checkout setup](../../../AGENTS.md#set-up-a-checkout-or-worktree)

Use `pnpm test <file>` for a Vitest property file and
`pnpm test <file> -t '<case name>'` for one named case. For Chromium cases,
use the Playwright harness or E2E route above and filter by case name.
Run `pnpm test` for the workspace unit suite and `pnpm lint` before pushing
code changes.
