import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { _electron as electron, expect, test, type ElectronApplication, type Page } from "@playwright/test";
import fc from "fast-check";
import { cleanEnv } from "./fixtures/electron-app";
import { expectHoldsStill } from "./fixtures/holds-still";
import { buildHarness } from "./harness/build";
import type { CheckOutcome } from "./harness/clone-dialog/main";

/**
 * The Clone dialog's frame, modelled against a Vite build of the real dialog
 * (`harness/clone-dialog`) whose forge answers are held until the model
 * settles them.
 *
 * Two promises, checked after every step:
 *
 * 1. **The dialog never scrolls sideways.** Its body scrolls vertically only;
 *    anything wider than the column is a layout bug, even when invisible (a
 *    held "Fork into" line once pushed 12 hidden account pills ~1,000px past
 *    the edge).
 * 2. **The results box keeps one height at a given window size** — before
 *    anything is typed, while a check or search is in flight, after a 404,
 *    with one row or many, and through a pick. It once collapsed to a 10px
 *    sliver while checking, grew to fit main's three-sentence 404, and
 *    collapsed and regrew on every keystroke as rows were cleared and
 *    answered, moving every section below it twice per request.
 * 3. **The scope select and the search field never move**, including when a
 *    second instance is discovered while the dialog is open (the select used
 *    to appear then, pushing the focused field down 12px) and when the pick
 *    makes the body scroll (its scrollbar narrowed every control by 9px).
 * 4. **An answer never moves what is below the results box.** Search rows,
 *    exact-name checks and discovery land inside the box; only the user's own
 *    pick, card choice, edit or scope change may add or remove a section.
 *
 * `MBT_RUNS` widens the search locally (`MBT_RUNS=200`).
 * `PWRGIT_HARNESS_SHOTS=<dir>` writes the pinned cases as PNGs.
 */

const HERE = dirname(fileURLToPath(import.meta.url));
const ENTERPRISE_HOST = "github.northwind-labs.net";
const ENTERPRISE_SLUG_URL = `https://${ENTERPRISE_HOST}/web/next-web`;

type Harness = {
  ready: Promise<void>;
  mount: (options: { extraOrgs?: number; lateDiscovery?: boolean; holdFork?: boolean; theme?: "light" | "dark"; ssh?: { gitError: string; proposal: unknown } }) => void;
  discover: () => void;
  pending: () => { name: string; request: unknown }[];
  settle: (name: string, answer: unknown) => number;
  repository: (nameWithOwner: string, hostname?: string, extra?: object) => unknown;
  notFound: (nameWithOwner: string) => CheckOutcome;
  measure: () => Frame | null;
};
type Frame = {
  bodyScrollWidth: number;
  bodyClientWidth: number;
  dialogRight: number;
  viewportWidth: number;
  resultsHeight: number;
  rows: number;
  resultsText: string;
  belowTop: number | null;
  scope: Rect | null;
  input: Rect | null;
  bodyScrollTop: number;
};
type Rect = { x: number; y: number; w: number; h: number };

type Command =
  | { kind: "type"; text: string }
  | { kind: "answerCheck"; outcome: "found" | "notFound" | "failed" }
  /** `skip`: the Enterprise instance fails beside github.com's rows, which
   *  the box names on a line of its own. */
  | { kind: "answerSearch"; rows: 0 | 1 | 3; skip?: boolean }
  | { kind: "pick" }
  | { kind: "cloneFrom"; card: "The original" | "Your fork"; required?: true }
  | { kind: "resize"; width: number; height: number }
  | { kind: "discover" }
  | { kind: "scope"; hostname: "" | "github.com" | typeof ENTERPRISE_HOST };

type Scenario = {
  extraOrgs: number;
  width: number;
  height?: number;
  /** The Enterprise instance arrives only on a `discover` command. */
  lateDiscovery?: boolean;
  commands: Command[];
};

const TEXTS = [
  "northwind/next-web",
  ENTERPRISE_SLUG_URL,
  "next",
  "web/no-such-repo",
  ""
];
// 940 is the main window's minimum width; 700 tall crosses the dialog's
// short-window rules (`max-height: 720px`).
const WIDTHS = [1360, 940];
const HEIGHTS = [860, 700];

const command: fc.Arbitrary<Command> = fc.oneof(
  fc.record({ kind: fc.constant("type" as const), text: fc.constantFrom(...TEXTS) }),
  fc.record({
    kind: fc.constant("answerCheck" as const),
    outcome: fc.constantFrom("found" as const, "notFound" as const, "failed" as const)
  }),
  fc.record({
    kind: fc.constant("answerSearch" as const),
    rows: fc.constantFrom(0 as const, 1 as const, 3 as const),
    skip: fc.boolean()
  }),
  fc.constant({ kind: "pick" as const }),
  fc.record({
    kind: fc.constant("cloneFrom" as const),
    card: fc.constantFrom("The original" as const, "Your fork" as const)
  }),
  fc.record({
    kind: fc.constant("resize" as const),
    width: fc.constantFrom(...WIDTHS),
    height: fc.constantFrom(...HEIGHTS)
  }),
  fc.constant({ kind: "discover" as const }),
  fc.record({
    kind: fc.constant("scope" as const),
    hostname: fc.constantFrom("" as const, "github.com" as const, ENTERPRISE_HOST)
  })
);
const scenario: fc.Arbitrary<Scenario> = fc.record({
  extraOrgs: fc.constantFrom(0, 2, 12),
  width: fc.constantFrom(...WIDTHS),
  height: fc.constantFrom(...HEIGHTS),
  lateDiscovery: fc.boolean(),
  commands: fc.array(command, { minLength: 1, maxLength: 12 })
});

const harness = <T,>(page: Page, run: (h: Harness, arg: unknown) => T, arg?: unknown): Promise<T> =>
  page.evaluate(
    ([source, value]) =>
      // eslint-disable-next-line no-new-func
      new Function("h", "arg", `return (${source})(h, arg);`)(
        (window as unknown as { __harness: Harness }).__harness,
        value
      ) as T,
    [run.toString(), arg] as const
  );

async function frames(page: Page): Promise<void> {
  await page.evaluate(
    () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
  );
}

async function resize(app: ElectronApplication, page: Page, width: number, height = 860): Promise<void> {
  await app.evaluate(({ BrowserWindow }, [w, h]) => {
    BrowserWindow.getAllWindows()[0]!.setContentSize(w!, h!);
  }, [width, height]);
  await page.waitForFunction(([w, h]) => window.innerWidth === w && window.innerHeight === h, [width, height], {
    polling: POLL_MS
  });
  await frames(page);
}

/** Waits out the dialog's 120ms open animation (`pg-fade` slides it 4px), so
 *  the first measurement is of the frame, not of the slide. */
async function settled(page: Page): Promise<void> {
  await page.waitForFunction(() =>
    document.querySelector(".clone-backdrop")?.getAnimations().every((a) => a.playState === "finished") ?? false,
  undefined, { polling: POLL_MS });
  await frames(page);
}

/** Where a control sits in the body's content, so a scroll the user caused
 *  (focus moving to the destination) is not read as the control moving. */
const inContent = (rect: Rect | null, scrollTop: number) =>
  rect === null ? null : { ...rect, y: rect.y + scrollTop };

/** Polls on a timer, never on frames. The harness window is never shown,
 *  and on Linux and Windows CI its animation frames arrive about once a
 *  second despite `backgroundThrottling: false` (a pinned case took 0.7s on
 *  macOS and 13–23s there). `waitForFunction` polls on frames by default, so
 *  a 900ms wait often got one look and timed out. */
const POLL_MS = 25;

/** Waits past the dialog's 300ms debounce for a request. A model step that
 *  only answers what is pending gives up sooner; a test that requires the
 *  request (`required`) waits long enough to fail only when it never comes. */
async function waitForPending(page: Page, name: string, required = false): Promise<boolean> {
  try {
    await page.waitForFunction(
      (n) => (window as unknown as { __harness: Harness }).__harness.pending().some((p) => p.name === n),
      name,
      { timeout: required ? 5_000 : 900, polling: POLL_MS }
    );
    return true;
  } catch {
    return false;
  }
}

function checkAnswer(outcome: "found" | "notFound" | "failed", nameWithOwner: string, notFound: CheckOutcome): CheckOutcome {
  if (outcome === "found") {
    return { kind: "found", repository: { visibility: "internal", description: "Storefront for the Northwind web team" } };
  }
  if (outcome === "notFound") return notFound;
  return {
    kind: "error",
    code: "lookup_failed",
    message: `Couldn't look up ${nameWithOwner}. HTTP 502: Bad Gateway`
  };
}

async function replay(
  app: ElectronApplication,
  page: Page,
  { extraOrgs, width, height = 860, lateDiscovery = false, commands }: Scenario
): Promise<void> {
  await resize(app, page, width, height);
  await harness(page, (h, arg) => h.mount(arg as object), { extraOrgs, lateDiscovery });
  await expect(page.locator("#clone-source")).toBeFocused();
  await settled(page);
  const scopeSelect = page.getByRole("combobox", { name: "Search in" });
  // This model drives the exact-name checker as well as search, which needs
  // one named instance. Until discovery there is only one, and it is the scope.
  if (!lateDiscovery) await scopeSelect.selectOption("github.com");
  // Results-box height per window size, learned from its first frame there.
  const slot = new Map<string, number>();
  let size = `${width}x${height}`;
  let anchors: { scope: Rect | null; input: Rect | null } | null = null;
  let belowTop: number | null = null;

  const check = async (label: string, cmd: Command | null): Promise<void> => {
    await frames(page);
    const frame = await harness(page, (h) => h.measure());
    expect(frame, label).not.toBeNull();
    const f = frame!;
    expect(
      { label, scrollWidth: f.bodyScrollWidth },
      "the dialog body must never scroll sideways"
    ).toEqual({ label, scrollWidth: f.bodyClientWidth });
    expect(f.dialogRight, `${label}: dialog inside the window`).toBeLessThanOrEqual(f.viewportWidth);

    const known = slot.get(size);
    if (known === undefined) slot.set(size, f.resultsHeight);
    else {
      expect(
        { label, rows: f.rows, text: f.resultsText.slice(0, 80), height: f.resultsHeight },
        "the results box keeps one height"
      ).toEqual({ label, rows: f.rows, text: f.resultsText.slice(0, 80), height: known });
    }

    const now = { scope: inContent(f.scope, f.bodyScrollTop), input: inContent(f.input, f.bodyScrollTop) };
    if (cmd?.kind === "resize" || anchors === null) anchors = now;
    else expect({ label, ...now }, "the scope select and search field stay put").toEqual({ label, ...anchors });

    const below = f.belowTop === null ? null : f.belowTop + f.bodyScrollTop;
    const answered = cmd !== null && ["answerCheck", "answerSearch", "discover"].includes(cmd.kind);
    if (answered && belowTop !== null) {
      expect({ label, belowTop: below }, "an answer never moves what is below the results box")
        .toEqual({ label, belowTop });
    }
    belowTop = below;
  };

  // The first frame holds the instance list, which is held to the same height.
  await check("open", null);
  for (const [step, cmd] of commands.entries()) {
    const label = `${step}: ${JSON.stringify(cmd)}`;
    switch (cmd.kind) {
      case "type":
        await page.locator("#clone-source").fill(cmd.text);
        break;
      case "answerCheck": {
        if (!(await waitForPending(page, "repo:checkCloneSource"))) continue;
        const request = (await harness(page, (h) => h.pending())).find(
          (p) => p.name === "repo:checkCloneSource"
        )!.request as { nameWithOwner: string };
        const notFound = await harness(page, (h, slug) => h.notFound(slug as string), request.nameWithOwner);
        const answer = checkAnswer(cmd.outcome, request.nameWithOwner, notFound);
        await harness(page, (h, a) => h.settle("repo:checkCloneSource", a), answer);
        break;
      }
      case "answerSearch": {
        if (!(await waitForPending(page, "repo:searchCloneSources"))) continue;
        const request = (await harness(page, (h) => h.pending())).find(
          (p) => p.name === "repo:searchCloneSources"
        )!.request as { host?: string };
        // Only an All search names instances it skipped.
        const skip = cmd.skip === true && request.host === "all";
        const answer = await harness(
          page,
          (h, arg) => {
            const [n, host, skipped] = arg as [number, string, boolean];
            const rows = [["northwind/next-web", "github.com"], ["northwind/next-web", host], ["o-dev/next-sandbox", "github.com"]]
              .filter(([, hostname]) => !skipped || hostname !== host)
              .slice(0, n)
              .map(([slug, hostname]) => h.repository(slug!, hostname));
            return {
              repositories: rows,
              skipped: skipped
                ? [{ host: "github", hostname: host, code: "forge_login_required", message: "GitHub authentication is required." }]
                : []
            };
          },
          [cmd.rows, ENTERPRISE_HOST, skip]
        );
        await harness(page, (h, r) => h.settle("repo:searchCloneSources", r), answer);
        break;
      }
      case "pick": {
        const row = page.locator(".clone-source-row").first();
        if ((await row.count()) === 0) continue;
        await row.click();
        break;
      }
      case "cloneFrom": {
        const card = page.locator(".clone-from__card").filter({ has: page.getByText(cmd.card, { exact: true }) });
        if (cmd.required) await expect(card).toBeEnabled();
        else if ((await card.count()) === 0 || (await card.isDisabled())) continue;
        await card.click();
        await expect(card).toHaveAttribute("aria-pressed", "true");
        break;
      }
      case "resize":
        size = `${cmd.width}x${cmd.height}`;
        await resize(app, page, cmd.width, cmd.height);
        break;
      case "discover":
        await harness(page, (h) => h.discover());
        break;
      case "scope": {
        if (await scopeSelect.isDisabled()) continue;
        const values = await scopeSelect.locator("option:not([disabled])").evaluateAll(
          (options) => options.map((o) => (o as HTMLOptionElement).value)
        );
        if (!values.includes(cmd.hostname)) continue;
        await scopeSelect.selectOption(cmd.hostname);
        break;
      }
    }
    await check(label, cmd);
  }
}

/** Shrunk counterexamples, each a named case. */
const PINNED: Record<string, Scenario> = {
  // The results box was a 10px sliver while the exact-name check ran.
  "checking holds one row": {
    extraOrgs: 0,
    width: 1360,
    commands: [
      { kind: "type", text: "northwind/next-web" },
      { kind: "answerSearch", rows: 0 },
      { kind: "answerCheck", outcome: "found" },
      { kind: "type", text: "web/no-such-repo" }
    ]
  },
  // Main's 404 was three sentences, and the box grew to hold them.
  "a 404 holds one row": {
    extraOrgs: 0,
    width: 900,
    commands: [
      { kind: "type", text: "northwind/next-web" },
      { kind: "answerCheck", outcome: "found" },
      { kind: "type", text: "web/no-such-repo" },
      { kind: "answerSearch", rows: 0 },
      { kind: "answerCheck", outcome: "notFound" }
    ]
  },
  // Discovery while the dialog was open drew the scope select, which pushed
  // the focused search field down 12px.
  "late discovery moves nothing": {
    extraOrgs: 0,
    width: 1360,
    lateDiscovery: true,
    commands: [
      { kind: "discover" },
      { kind: "type", text: "next" },
      { kind: "answerSearch", rows: 3 }
    ]
  },
  // Every keystroke cleared the rows: the box collapsed to one row, then grew
  // to three when the answer came, and Clone with moved 83px each way.
  "rows arriving and re-searching keep the box's height": {
    extraOrgs: 0,
    width: 940,
    height: 700,
    commands: [
      { kind: "scope", hostname: "" },
      { kind: "type", text: "next" },
      { kind: "answerSearch", rows: 3 },
      { kind: "type", text: "northwind/next-web" },
      { kind: "answerSearch", rows: 1 },
      { kind: "scope", hostname: ENTERPRISE_HOST },
      { kind: "answerSearch", rows: 0 }
    ]
  },
  // An All search that could not ask the Enterprise instance names it on a
  // line inside the box: beside three rows, beside none, and when the next
  // answer has no skip. None of it may resize the box.
  "a skipped instance is named inside the box": {
    extraOrgs: 0,
    width: 940,
    height: 700,
    commands: [
      { kind: "type", text: "next" },
      { kind: "answerSearch", rows: 3, skip: true },
      { kind: "type", text: "web/no-such-repo" },
      { kind: "answerSearch", rows: 0, skip: true },
      { kind: "answerCheck", outcome: "notFound" },
      { kind: "type", text: "next" },
      { kind: "answerSearch", rows: 3 }
    ]
  },
  // Twelve organizations' "Fork into" pills, hidden while the original is
  // chosen, still widened the body by ~1,000px.
  "many fork accounts stay inside the dialog": {
    extraOrgs: 12,
    width: 1360,
    commands: [
      { kind: "type", text: ENTERPRISE_SLUG_URL },
      { kind: "answerCheck", outcome: "found" },
      { kind: "pick" },
      // The fork card's description can also mention "The original".
      { kind: "cloneFrom", card: "The original", required: true },
      { kind: "cloneFrom", card: "Your fork", required: true }
    ]
  }
};

test.describe("Clone dialog layout", () => {
  let app: ElectronApplication;
  let page: Page;

  test.beforeAll(async () => {
    const out = mkdtempSync(join(tmpdir(), "pwrgit-clone-dialog-"));
    const html = await buildHarness("clone-dialog", join(out, "dist"));
    app = await electron.launch({
      args: [
        "--disable-accelerated-video-decode",
        "--disable-accelerated-video-encode",
        ...(process.env["PWRGIT_E2E_DISABLE_GPU"] === "1" ? ["--disable-gpu"] : []),
        join(HERE, "harness/electron-main.cjs")
      ],
      env: cleanEnv({ PWRGIT_HARNESS_HTML: html, PWRGIT_HARNESS_WIDTH: "1360", PWRGIT_HARNESS_HEIGHT: "860" })
    });
    page = await app.firstWindow();
    await page.waitForFunction(() => "__harness" in window, undefined, { polling: POLL_MS });
    await page.evaluate(() => (window as unknown as { __harness: Harness }).__harness.ready);
  });

  test.afterAll(async () => {
    await app?.close();
  });

  test("a bare slug searches all instances and keeps same-named results distinct", async () => {
    const hostname = ENTERPRISE_HOST;
    const slug = "paper/kite";
    await resize(app, page, 1360);
    await harness(page, (h) => h.mount({}));
    await settled(page);
    const scope = page.getByRole("combobox", { name: "Search in" });
    await expect(scope).toHaveValue("");
    // Before anything is typed, the box names every instance "All" asks.
    const preview = page.locator(".clone-scope-preview");
    await expect(preview.locator(".clone-instance.is-searched")).toHaveText([
      /github\.com$/,
      new RegExp(`${hostname.replaceAll(".", "\\.")}$`)
    ]);
    const shots = process.env["PWRGIT_HARNESS_SHOTS"];
    if (shots) {
      mkdirSync(shots, { recursive: true });
      await page.locator(".clone-dialog").screenshot({ path: join(shots, "clone-instances-before-typing.png") });
    }

    await page.locator("#clone-source").fill(slug);
    expect(await waitForPending(page, "repo:searchCloneSources", true)).toBe(true);
    const requests = await harness(page, (h) => h.pending());
    expect(requests).toEqual([{ name: "repo:searchCloneSources", request: {
      profileId: "demo", query: slug, host: "all", viewerForks: true
    } }]);
    await harness(page, (h, host) => h.settle("repo:searchCloneSources", [
      h.repository("paper/kite", "github.com", { description: "Public flight simulator" }),
      h.repository("paper/kite", host as string, { description: "Flight recorder for test gliders" })
    ]), hostname);
    const rows = page.locator(".clone-source-row");
    await expect(rows).toHaveCount(2);
    // The hostname leads each row's second line, louder where slugs collide.
    await expect(rows.locator(".clone-source-row__host.is-ambiguous")).toHaveText(["github.com", hostname]);
    if (shots) await page.locator(".clone-dialog").screenshot({ path: join(shots, "clone-search.png") });

    await rows.filter({ hasText: hostname }).click();
    await expect(page.locator(".clone-protocol").first()).toContainText(`git@${hostname}:${slug}.git`);
    // The pick stays where it was clicked, the other row stays beside it, and
    // the field names the instance the bare slug now means.
    await expect(rows).toHaveCount(2);
    await expect(rows.nth(1)).toHaveClass(/is-picked/);
    await expect(page.locator(".clone-input-host")).toHaveText(hostname);
    await page.waitForFunction(
      (host) =>
        (window as unknown as { __harness: Harness }).__harness
          .pending()
          .some((p) => p.name === "repo:checkCloneSource" && (p.request as { hostname?: string }).hostname === host),
      hostname,
      { timeout: 5_000, polling: POLL_MS }
    );
    expect((await harness(page, (h) => h.pending())).filter((p) => p.name === "repo:checkCloneSource"))
      .toContainEqual(expect.objectContaining({ request: expect.objectContaining({ hostname }) }));
    await harness(page, (h) => h.settle("repo:checkCloneSource", { kind: "found", repository: {} }));
    if (shots) {
      await page.mouse.move(0, 0);
      await page.locator(".clone-dialog").screenshot({ path: join(shots, "clone-picked.png") });
    }

    // Narrowing keeps that instance's rows while it asks again.
    await scope.selectOption("github.com");
    await expect(rows).toHaveCount(1);
    await expect(rows.first()).toContainText("github.com");
    expect(await waitForPending(page, "repo:searchCloneSources", true)).toBe(true);
    expect(await harness(page, (h) => h.pending())).toContainEqual({
      name: "repo:searchCloneSources",
      request: { profileId: "demo", query: slug, host: "github", hostname: "github.com", viewerForks: true }
    });
  });

  // design/SSH First Connection - UX Review.dc.html, 2c. The card checks the
  // key on open, and the footer button carries the answer. Real Chromium, so
  // the green button and the card are what a person sees.
  const SSH_CASES = [
    {
      name: "ssh-first-connection",
      gitError: "Host key verification failed.\nfatal: Could not read from remote repository.",
      proposal: { verification: "published-match", canTrust: true, previous: [] },
      footer: "Trust & clone", green: true
    },
    {
      name: "ssh-key-rotated",
      gitError: "@@@ WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED! @@@\nHost key verification failed.",
      proposal: { verification: "changed-published", canTrust: true, previous: [{ algorithm: "ssh-rsa", fingerprint: "SHA256:Zm9yIGEgcmV2aWV3IG9ubHksIG5vdCBhIHJlYWwga2V5" }] },
      footer: "Replace key & clone", green: true
    },
    {
      name: "ssh-key-not-published",
      gitError: "Host key verification failed.",
      proposal: { verification: "mismatch", canTrust: false, previous: [] },
      footer: "Clone over HTTPS", green: false
    }
  ] as const;
  /** Types a slug, answers the All search with one row, picks it, and
   *  answers the exact-name check the pick starts. */
  async function pickNextWeb(page: Page): Promise<void> {
    await page.locator("#clone-source").fill("northwind/next-web");
    expect(await waitForPending(page, "repo:searchCloneSources", true)).toBe(true);
    await harness(page, (h) => h.settle("repo:searchCloneSources", [
      h.repository("northwind/next-web", "github.com", { description: "Storefront for the Northwind web team" })
    ]));
    await page.locator(".clone-source-row").first().click();
    if (await waitForPending(page, "repo:checkCloneSource")) {
      await harness(page, (h) => h.settle("repo:checkCloneSource", { kind: "found", repository: {} }));
    }
  }

  // PR "before" shot only: run against origin/main's dialog files to capture
  // the shipped red card. Skipped unless asked for.
  test("the shipped SSH card, for the PR's before shot", async () => {
    const shots = process.env["PWRGIT_HARNESS_SHOTS"];
    test.skip(!shots || process.env["PWRGIT_SSH_BEFORE"] !== "1");
    for (const theme of ["light", "dark"] as const) {
      await resize(app, page, 1360, 860);
      await harness(page, (h, arg) => h.mount(arg as never), {
        theme,
        ssh: { gitError: "Host key verification failed.\nfatal: Could not read from remote repository.", proposal: null }
      });
      await settled(page);
      await pickNextWeb(page);
      await page.locator(".clone-dialog__submit").click();
      await expect(page.locator(".clone-submit-error")).toBeVisible();
      await page.mouse.move(0, 0);
      await page.waitForTimeout(400);
      mkdirSync(shots!, { recursive: true });
      await page.locator(".clone-dialog").screenshot({ path: join(shots!, `ssh-before-${theme}.png`) });
      await page.locator(".clone-dialog__body").evaluate((body) => { body.scrollTop = body.scrollHeight; });
      await page.waitForTimeout(200);
      await page.locator(".clone-dialog").screenshot({ path: join(shots!, `ssh-before-scrolled-${theme}.png`) });
    }
  });

  for (const sshCase of SSH_CASES) {
    for (const theme of ["light", "dark"] as const) {
      test(`the SSH card puts its answer on the footer button: ${sshCase.name}, ${theme}`, async () => {
        await resize(app, page, 1360, 860);
        await harness(page, (h, arg) => h.mount(arg as never), {
          theme,
          ssh: {
            gitError: sshCase.gitError,
            proposal: {
              id: "contrived", hostname: "github.com", port: 22, algorithm: "ssh-ed25519",
              fingerprint: "SHA256:+DiY3wvvV6TuJJhbpZisF/zLDA0zPMSvHdkr4UvCOqU",
              sourceUrl: "https://api.github.com/meta", message: "",
              keyExchange: { algorithm: "mlkem768x25519-sha256", postQuantum: true, clientSupportsPostQuantum: true },
              ...sshCase.proposal
            }
          }
        });
        await settled(page);
        await pickNextWeb(page);
        const submit = page.locator(".clone-dialog__submit");
        await expect(submit).toBeEnabled();
        await submit.click();
        const card = page.locator(".ssh-trust");
        await expect(card).toBeVisible();
        await expect(submit).toHaveText(sshCase.footer);
        // The colour a person sees, not the class: a class that lost the
        // cascade once shipped an orange "green" button.
        const greenOf = (el: Element) => getComputedStyle(el).backgroundColor ===
          getComputedStyle(document.documentElement).getPropertyValue("--status-ok").trim().replace(/^#(..)(..)(..)$/, (_m, r, g, b) => `rgb(${parseInt(r, 16)}, ${parseInt(g, 16)}, ${parseInt(b, 16)})`);
        // Off the button first: the click left the pointer on it, and hover
        // paints a deeper shade.
        await page.mouse.move(0, 0);
        await expect.poll(() => submit.evaluate(greenOf)).toBe(sshCase.green);
        // The card scrolled itself into view inside the dialog body.
        const geometry = () => page.evaluate(() => {
          const body = document.querySelector<HTMLElement>(".clone-dialog__body")!;
          const card = document.querySelector<HTMLElement>(".ssh-trust")!;
          const b = body.getBoundingClientRect();
          const c = card.getBoundingClientRect();
          return { cardTop: Math.round(c.top), cardBottom: Math.round(c.bottom), bodyTop: Math.round(b.top), bodyBottom: Math.round(b.bottom), scrollTop: body.scrollTop, scrollHeight: body.scrollHeight, clientHeight: body.clientHeight };
        });
        await expect.poll(async () => {
          const g = await geometry();
          // The whole card, verdict and other ways included, once the
          // answer has landed and the card has grown.
          return g.cardTop >= g.bodyTop - 1 && g.cardBottom <= g.bodyBottom + 1;
        }, { message: JSON.stringify(await geometry()), timeout: 3_000 }).toBe(true);
        const shots = process.env["PWRGIT_HARNESS_SHOTS"];
        if (shots) {
          mkdirSync(shots, { recursive: true });
          await page.mouse.move(0, 0);
          await page.waitForTimeout(400);
          await page.locator(".clone-dialog").screenshot({ path: join(shots, `${sshCase.name}-${theme}.png`) });
          if (sshCase.name === "ssh-key-rotated" && theme === "light") {
            await card.getByRole("button", { name: "Show key" }).click();
            await page.locator(".clone-dialog").screenshot({ path: join(shots, `${sshCase.name}-key-${theme}.png`) });
          }
        }
      });
    }
  }

  test("searching and picking a repository moves neither the frame nor the footer", async () => {
    await resize(app, page, 1360);
    await harness(page, (h) => h.mount({}));
    await settled(page);
    const frame = [".clone-dialog", ".clone-dialog .close-button", ".clone-dialog__foot", ".clone-dialog__foot button"];
    await expectHoldsStill(page, frame, async () => {
      await page.locator("#clone-source").fill("paper/kite");
      expect(await waitForPending(page, "repo:searchCloneSources", true)).toBe(true);
      await harness(page, (h) => h.settle("repo:searchCloneSources", [h.repository("paper/kite", "github.com")]));
      await frames(page);
    });
    await expectHoldsStill(page, frame, async () => {
      await page.keyboard.press("ArrowDown");
      await page.keyboard.press("Enter");
      await expect(page.locator(".clone-from")).toBeVisible();
      await frames(page);
    });
  });

  test("arrowing onto a row asks for its instance's accounts before the pick", async () => {
    await resize(app, page, 1360);
    await harness(page, (h) => h.mount({ holdFork: true }));
    await settled(page);
    await page.locator("#clone-source").fill("paper/kite");
    expect(await waitForPending(page, "repo:searchCloneSources", true)).toBe(true);
    await harness(page, (h, host) => h.settle("repo:searchCloneSources", [
      h.repository("paper/kite", "github.com"),
      h.repository("paper/kite", host as string)
    ]), ENTERPRISE_HOST);
    await page.keyboard.press("ArrowDown");
    expect(await waitForPending(page, "repo:forkTargets", true)).toBe(true);
    expect((await harness(page, (h) => h.pending())).filter((p) => p.name === "repo:forkTargets"))
      .toEqual([{ name: "repo:forkTargets", request: { host: "github", hostname: ENTERPRISE_HOST } }]);
    await harness(page, (h) => h.settle("repo:forkTargets", undefined));
    await frames(page);
    const before = await harness(page, (h) => h.measure());
    await page.keyboard.press("Enter");
    await expect(page.locator(".clone-from")).toBeVisible();
    await expect(page.locator("#clone-destination")).toBeFocused();
    // Everything after the pick lands inside sections already drawn.
    await frames(page);
    const atPick = (await harness(page, (h) => h.measure()))!;
    expect(atPick.resultsHeight).toBe(before!.resultsHeight);
    if (await waitForPending(page, "repo:forkPreflight")) {
      await harness(page, (h) => h.settle("repo:forkPreflight", undefined));
    }
    if (await waitForPending(page, "repo:checkCloneSource")) {
      await harness(page, (h) => h.settle("repo:checkCloneSource", { kind: "found", repository: {} }));
    }
    await frames(page);
    const after = (await harness(page, (h) => h.measure()))!;
    expect(after.belowTop! + after.bodyScrollTop).toBe(atPick.belowTop! + atPick.bodyScrollTop);
  });

  test("an instance that fails beside another's rows is named, with its sign-in command", async () => {
    await resize(app, page, 940, 700);
    await harness(page, (h) => h.mount({}));
    await settled(page);
    const results = page.locator(".clone-source-results");
    const before = (await results.boundingBox())!;
    await page.locator("#clone-source").fill("next");
    expect(await waitForPending(page, "repo:searchCloneSources", true)).toBe(true);
    await harness(page, (h, host) => h.settle("repo:searchCloneSources", {
      repositories: [
        h.repository("northwind/next-web", "github.com", { description: "Storefront for the spring catalogue" }),
        h.repository("northwind/next-api", "github.com", { description: "Orders and inventory API" }),
        h.repository("o-dev/next-sandbox", "github.com", { description: "Scratch space" }),
        h.repository("northwind/next-docs", "github.com", { description: "Handbook" })
      ],
      skipped: [{ host: "github", hostname: host, code: "forge_login_required", message: "GitHub authentication is required." }]
    }), ENTERPRISE_HOST);
    await expect(page.locator(".clone-source-row")).toHaveCount(4);
    const notice = results.locator(".clone-skipped");
    await expect(notice).toHaveText(
      `Not searched: ${ENTERPRISE_HOST} (signed out: run gh auth login --hostname ${ENTERPRISE_HOST})`
    );
    // Pinned in view at the box's foot over a list that scrolls.
    const box = (await results.boundingBox())!;
    const line = (await notice.boundingBox())!;
    expect(box.height).toBe(before.height);
    expect(box.y).toBe(before.y);
    expect(line.y + line.height).toBeLessThanOrEqual(box.y + box.height);
    expect(line.y + line.height).toBeGreaterThan(box.y + box.height - 4);
    const shots = process.env["PWRGIT_HARNESS_SHOTS"];
    if (shots) {
      mkdirSync(shots, { recursive: true });
      await page.mouse.move(0, 0);
      await page.locator(".clone-dialog").screenshot({ path: join(shots, "clone-skipped-instance.png") });
    }
  });

  for (const [name, pinned] of Object.entries(PINNED)) {
    test(name, async () => {
      await replay(app, page, pinned);
      const shots = process.env["PWRGIT_HARNESS_SHOTS"];
      if (shots) {
        mkdirSync(shots, { recursive: true });
        await page.mouse.move(0, 0);
        await page.locator(".clone-dialog").screenshot({ path: join(shots, `clone-${name.replaceAll(" ", "-")}.png`) });
      }
    });
  }

  test("never scrolls sideways, and only the user moves the frame", async () => {
    const runs = Number(process.env["MBT_RUNS"] ?? 4);
    // Hidden frames arrive roughly once per second on hosted Windows. A
    // generated resize waits for two frames before measuring two more.
    const scenarioBudgetMs = process.platform === "win32" ? 30_000 : 15_000;
    test.setTimeout(30_000 + runs * scenarioBudgetMs);
    await fc.assert(
      fc.asyncProperty(scenario, (s) => replay(app, page, s)),
      { numRuns: runs }
    );
  });
});
