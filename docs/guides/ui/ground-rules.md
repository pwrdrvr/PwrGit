# UI ground rules

This guide covers what PwrGit's screens say and how they hold still. Read it before adding or changing any visible UI.

The bar: a person who uses Git every day should never feel lectured, and nothing should move unless they moved it. When you are unsure whether a line earns its place, delete it and look at the screen again.

Settings › General (`features/settings/GeneralSettings.tsx`) is the model for a settings pane.

`pnpm lint:ui-copy` checks the rules marked **[lint]**. To keep a line it rejects, put `ui-copy-ok: <reason>` in a comment on the line above.

## Words

1. **Don't teach the keyboard or mouse. [lint]** No "Click to…", "Drag to reorder", "Press Enter to…", "Use the arrow keys", and no `↑↓ navigate` footer. A shortcut goes in its control's tooltip, in parentheses: `Close (Esc)`.
2. **Say a thing once.** No eyebrow over a title, no description that repeats the title, no tooltip that repeats the visible label. A tooltip adds a name to an icon, the full text of something cut short, a shortcut, or the reason a control is off.
3. **Say what happens, not how it works.** "Deletes 26 local branches." Not how Git repacks, prunes or resolves refs. Mechanism belongs in `docs/`.
4. **Don't reassure. [lint, partly]** No "Nothing is added until you say so", "at any time", "whenever you're ready". Say what is *kept* or *can't be undone* only beside an action that destroys something, in one sentence.
5. **Don't defend the design.** No "on purpose", "off by default because…", "we would not".
6. **One idea per line, 140 characters at most. [lint]** Row help is one short sentence, or nothing.
7. **No em dashes in copy. [lint]** Use a period, or cut the aside. An unavailable control's name is `Delete, unavailable: main checkout`.
8. **Name the thing, not the app.** "Couldn't reach github.com", not "PwrGit couldn't reach github.com". PwrGit is the subject only where someone else could be.
9. **Buttons are a verb and an object**: "Remove worktree", "Review push". Sentence case. `…` only when the button asks for more first.
10. **Errors say what failed and the next step.** "See Logs" is a button, not a sentence.
11. **Count correctly.** "1 branch", "2 branches".

Keep: anything that changes a decision. Data loss, a force push, a guessed identity, a security warning, a reason a control is off. Shorten these; don't drop them.

## Closing

1. **A dialog, sheet, popover or pane with a header closes with `CloseButton`** (`lib/CloseButton.tsx`), at the trailing end of the header. Never a text `×`, a bare icon, or a key cap.
2. **A short confirm has Cancel and no close button.**
3. **Don't offer two ways to say the same thing.** A dialog with a `CloseButton` has no idle "Close" in its footer. Cancel stays where it abandons a form or stops work.

## Holding still

1. **A button never changes size.** `BusyLabel` for "Fetch" → "Fetching…", `SteadyLabel` for more than two labels (`lib/BusyLabel.tsx`).
2. **A dialog never changes size while it is open**, including between tabs and steps. Give it a fixed height within the viewport and scroll its body. The header, tabs and footer stay put. `modal--framed` does this (`--dialog-height` sets the height), and `DialogHead` is its header. Assert it with `expectHoldsStill` (`e2e/fixtures/holds-still.ts`).
3. **Late content lands in space already held for it.** Counts, chips, avatars, statuses and list rows reserve their box. A result never pushes a control down.
4. **Errors and progress have a reserved line**, or cover something. They don't push the button that raised them.
5. **Expanding is the exception.** Something a person opened may push what is *below* it, never the control they clicked.

Measure it. `PWRGIT_HARNESS_SHIFTS=<file>` makes any hidden harness spec write one JSON line per painted shift, with the element, its old box and its new one:

```bash
PWRGIT_HARNESS_SHIFTS=/tmp/shifts.jsonl npx playwright test e2e/maintenance-steady.spec.ts
```

Shifts just after input count. A window resize and a person's own scroll don't.

## Layers

1. **At most three levels of text in one block**: title, value, one line of help.
2. **Uppercase labels are for groups in a list**, not for titles.
3. **A status chip shows state you can't already see.** Not the value of the control under it, not "0 found", not a count of one.
4. **Monospace is for things Git or a terminal would print**: hashes, refs, paths, commands.
