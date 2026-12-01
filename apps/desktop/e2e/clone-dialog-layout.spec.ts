import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { _electron as electron, expect, test, type ElectronApplication, type Page } from "@playwright/test";
import fc from "fast-check";
import { cleanEnv } from "./fixtures/electron-app";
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
 * 2. **The results box is one row tall whenever it holds at most one row** —
 *    while a check or search is in flight, after a 404, after a failed lookup,
 *    and with the one row it confirms. It once collapsed to a 10px sliver
 *    while checking, then grew to fit main's three-sentence 404, moving every
 *    section below it twice.
 *
 * `MBT_RUNS` widens the search locally (`MBT_RUNS=200`).
 * `PWRGIT_HARNESS_SHOTS=<dir>` writes the pinned cases as PNGs.
 */

const HERE = dirname(fileURLToPath(import.meta.url));
const ENTERPRISE_SLUG_URL = "https://github.northwind-labs.net/web/next-web";

type Harness = {
  ready: Promise<void>;
  mount: (options: { extraOrgs?: number }) => void;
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
};

type Command =
  | { kind: "type"; text: string }
  | { kind: "answerCheck"; outcome: "found" | "notFound" | "failed" }
  | { kind: "answerSearch"; rows: 0 | 1 | 3 }
  | { kind: "pick" }
  | { kind: "cloneFrom"; card: "The original" | "Your fork" }
  | { kind: "resize"; width: number };

type Scenario = { extraOrgs: number; width: number; commands: Command[] };

const TEXTS = [
  "northwind/next-web",
  ENTERPRISE_SLUG_URL,
  "next",
  "web/no-such-repo",
  ""
];
const WIDTHS = [1360, 900];

const command: fc.Arbitrary<Command> = fc.oneof(
  fc.record({ kind: fc.constant("type" as const), text: fc.constantFrom(...TEXTS) }),
  fc.record({
    kind: fc.constant("answerCheck" as const),
    outcome: fc.constantFrom("found" as const, "notFound" as const, "failed" as const)
  }),
  fc.record({ kind: fc.constant("answerSearch" as const), rows: fc.constantFrom(0 as const, 1 as const, 3 as const) }),
  fc.constant({ kind: "pick" as const }),
  fc.record({
    kind: fc.constant("cloneFrom" as const),
    card: fc.constantFrom("The original" as const, "Your fork" as const)
  }),
  fc.record({ kind: fc.constant("resize" as const), width: fc.constantFrom(...WIDTHS) })
);
const scenario: fc.Arbitrary<Scenario> = fc.record({
  extraOrgs: fc.constantFrom(0, 2, 12),
  width: fc.constantFrom(...WIDTHS),
  commands: fc.array(command, { minLength: 1, maxLength: 10 })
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

async function resize(app: ElectronApplication, page: Page, width: number): Promise<void> {
  await app.evaluate(({ BrowserWindow }, w) => {
    BrowserWindow.getAllWindows()[0]!.setContentSize(w, 860);
  }, width);
  await page.waitForFunction((w) => window.innerWidth === w, width);
  await frames(page);
}

/** Waits up to the dialog's 300ms debounce (plus slack) for a request. */
async function waitForPending(page: Page, name: string): Promise<boolean> {
  try {
    await page.waitForFunction(
      (n) => (window as unknown as { __harness: Harness }).__harness.pending().some((p) => p.name === n),
      name,
      { timeout: 900 }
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

async function replay(app: ElectronApplication, page: Page, { extraOrgs, width, commands }: Scenario): Promise<void> {
  await resize(app, page, width);
  await harness(page, (h, arg) => h.mount({ extraOrgs: arg as number }), extraOrgs);
  await expect(page.locator("#clone-source")).toBeFocused();
  // This model drives the exact-name checker as well as search.
  await page.getByRole("combobox", { name: "Search in" }).selectOption("github.com");
  // One-row height per window width, learned from the first frame that holds
  // at most one row. Every later such frame must match it.
  const slot = new Map<number, number>();
  let currentWidth = width;

  const check = async (label: string): Promise<void> => {
    await frames(page);
    const frame = await harness(page, (h) => h.measure());
    expect(frame, label).not.toBeNull();
    const f = frame!;
    expect(
      { label, scrollWidth: f.bodyScrollWidth },
      "the dialog body must never scroll sideways"
    ).toEqual({ label, scrollWidth: f.bodyClientWidth });
    expect(f.dialogRight, `${label}: dialog inside the window`).toBeLessThanOrEqual(f.viewportWidth);
    if (f.rows <= 1) {
      const known = slot.get(currentWidth);
      if (known === undefined) slot.set(currentWidth, f.resultsHeight);
      else {
        expect(
          { label, rows: f.rows, text: f.resultsText.slice(0, 80), height: f.resultsHeight },
          "a results box holding at most one row is one row tall"
        ).toEqual({ label, rows: f.rows, text: f.resultsText.slice(0, 80), height: known });
      }
    }
  };

  // The first frame holds a prompt, which is held to the same height.
  await check("open");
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
        const rows = await harness(
          page,
          (h, n) =>
            ["northwind/next-web", "northwind/next-docs", "o-dev/next-sandbox"]
              .slice(0, n as number)
              .map((slug) => h.repository(slug)),
          cmd.rows
        );
        await harness(page, (h, r) => h.settle("repo:searchCloneSources", r), rows);
        break;
      }
      case "pick": {
        const row = page.locator(".clone-source-row").first();
        if ((await row.count()) === 0) continue;
        await row.click();
        break;
      }
      case "cloneFrom": {
        const card = page.locator(".clone-from__card", { hasText: cmd.card });
        if ((await card.count()) === 0 || (await card.isDisabled())) continue;
        await card.click();
        break;
      }
      case "resize":
        currentWidth = cmd.width;
        await resize(app, page, cmd.width);
        break;
    }
    await check(label);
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
  // Twelve organizations' "Fork into" pills, hidden while the original is
  // chosen, still widened the body by ~1,000px.
  "many fork accounts stay inside the dialog": {
    extraOrgs: 12,
    width: 1360,
    commands: [
      { kind: "type", text: ENTERPRISE_SLUG_URL },
      { kind: "answerCheck", outcome: "found" },
      { kind: "pick" },
      { kind: "cloneFrom", card: "Your fork" }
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
    await page.waitForFunction(() => "__harness" in window);
    await page.evaluate(() => (window as unknown as { __harness: Harness }).__harness.ready);
  });

  test.afterAll(async () => {
    await app?.close();
  });

  test("a bare slug searches all instances and keeps same-named results distinct", async () => {
    const hostname = "github.northwind-labs.net";
    const slug = "paper/kite";
    await harness(page, (h) => h.mount({}));
    const scope = page.getByRole("combobox", { name: "Search in" });
    await expect(scope).toHaveValue("");
    await page.locator("#clone-source").fill(slug);
    expect(await waitForPending(page, "repo:searchCloneSources")).toBe(true);
    const requests = await harness(page, (h) => h.pending());
    expect(requests).toEqual([{ name: "repo:searchCloneSources", request: {
      profileId: "demo", query: slug, host: "all"
    } }]);
    await harness(page, (h, host) => h.settle("repo:searchCloneSources", [
      h.repository("paper/kite", "github.com", { description: "Public flight simulator" }),
      h.repository("paper/kite", host as string, { description: "Flight recorder for test gliders" })
    ]), hostname);
    const rows = page.locator(".clone-source-row");
    await expect(rows).toHaveCount(2);
    const shots = process.env["PWRGIT_HARNESS_SHOTS"];
    if (shots) {
      mkdirSync(shots, { recursive: true });
      await page.locator(".clone-dialog").screenshot({ path: join(shots, "clone-search.png") });
    }

    await rows.filter({ hasText: hostname }).click();
    await expect(page.locator(".clone-protocol").first()).toContainText(`git@${hostname}:${slug}.git`);
    expect(await waitForPending(page, "repo:checkCloneSource")).toBe(true);
    expect((await harness(page, (h) => h.pending()))[0]?.request).toMatchObject({ hostname });
    await harness(page, (h) => h.settle("repo:checkCloneSource", { kind: "found", repository: {} }));

    await scope.selectOption("github.com");
    await expect(rows).toHaveCount(0);
    expect(await waitForPending(page, "repo:searchCloneSources")).toBe(true);
    expect(await harness(page, (h) => h.pending())).toContainEqual({
      name: "repo:searchCloneSources",
      request: { profileId: "demo", query: slug, host: "github", hostname: "github.com" }
    });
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

  test("never scrolls sideways, and one row is always one row tall", async () => {
    const runs = Number(process.env["MBT_RUNS"] ?? 4);
    test.setTimeout(30_000 + runs * 12_000);
    await fc.assert(
      fc.asyncProperty(scenario, (s) => replay(app, page, s)),
      { numRuns: runs }
    );
  });
});
