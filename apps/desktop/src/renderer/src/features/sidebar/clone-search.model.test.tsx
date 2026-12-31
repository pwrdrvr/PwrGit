// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import fc from "fast-check";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ok, type CloneRepository } from "@pwrgit/shared";
import { markRetryablePropertyBody } from "../../../../../../../scripts/ci/vitest-test-body.ts";

const dispatchMock = vi.hoisted(() => vi.fn());
const listeners = vi.hoisted(() => new Map<string, Set<(event: unknown) => void>>());
vi.mock("../../lib/pwrgit", () => ({
  dispatch: dispatchMock,
  subscribe: (channel: string, listener: (event: unknown) => void) => {
    const set = listeners.get(channel) ?? new Set();
    set.add(listener);
    listeners.set(channel, set);
    return () => set.delete(listener);
  }
}));
import { CloneRepoDialog } from "./CloneRepoDialog";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/**
 * The Clone dialog's source box, driven through everything it can see:
 * typing, debounced searches answered late, out of order or never, an
 * instance discovered or signed out while the dialog is open, scope changes,
 * arrows, hover, Enter and clicks. Main is faked at the dispatch boundary and
 * answers a search only from the instances that request asked.
 *
 * Promises, checked after every step:
 *  P1. Every unpicked row is from an instance the current search asks,
 *      except the confirmed row of a pasted URL, which names its own.
 *  P2. Replacing the rows keeps a highlight the user steered (arrow or
 *      hover since their last edit) on the same repository when it is
 *      still listed. An edit resets the highlight to the top row, and a
 *      fresh answer's top row taking it then is correct.
 *  P3. Enter picks the highlighted row or nothing, never another row; a
 *      click picks the clicked row.
 *  P5. Enter without steering never picks a row left from an earlier
 *      query: only the exact name or rows answering what is typed.
 *  P4. Once nothing is in flight, the list is the latest answer (plus the
 *      confirmed exact name, if any).
 *  P6. Once nothing is in flight, every instance the latest All answer says
 *      failed is named in the box, a lapsed sign-in with its CLI command,
 *      also beside other instances' rows.
 *  P7. Once nothing is in flight for what is typed and at least one row is
 *      listed, a row is picked automatically (the primary button is not left
 *      disabled beside a settled result), never a held row from an earlier
 *      query or scope and never hijacked by hover.
 *  P8. After the debounce window elapses with no matching request in flight,
 *      the results box never stays stuck in `searching`.
 *
 * Every host, account and repository is contrived. `MBT_RUNS` widens it.
 */

const GH = "github.com";
const LAB = "github.northwind-labs.net";
const SLUGS = ["paper/kite", "paper/kite-docs", "glide/kite", "o-dev/kite-sim"];
const TEXTS = ["kite", "kite ", "paper/kite", "glide", "", "kite-", "https://github.northwind-labs.net/glide/kite"];

type Req = { id: number; query: string; host: string; hostname?: string; asked: string[] };
type World = {
  labPresent: boolean;
  pending: (Req & { resolve: (value: unknown) => void })[];
  latest: { id: number; query: string; scope: string; asked: string[]; rows: string[]; skipped: { hostname: string; code: string }[] } | null;
  nextId: number;
};
let world: World;

const repo = (slug: string, hostname: string): CloneRepository => {
  const [owner = "", name = ""] = slug.split("/");
  return {
    name, owner, nameWithOwner: slug, visibility: "public", host: "github", hostname,
    sshUrl: `git@${hostname}:${slug}.git`, httpsUrl: `https://${hostname}/${slug}.git`, localPaths: []
  };
};
const catalog = () => ok({ owners: [], forges: [{
  kind: "github", cli: "gh", installed: true, loggedIn: true,
  hosts: [
    { host: GH, enabled: true, loggedIn: true },
    ...(world.labPresent ? [{ host: LAB, enabled: true, loggedIn: true }] : [])
  ]
}] });

function install(): void {
  dispatchMock.mockImplementation((channel: string, request: Record<string, unknown>) => {
    switch (channel) {
      case "repo:cloneCatalog": return Promise.resolve(catalog());
      case "forge:hosts": return Promise.resolve(ok({ overrides: { [LAB]: "github" } }));
      case "repo:cloneDestinations":
        return Promise.resolve(ok([{ path: "/src/code", root: "/src", relativePath: "code", repoCount: 1 }]));
      case "repo:checkCloneSource":
        return Promise.resolve(ok(repo(request["nameWithOwner"] as string, (request["hostname"] as string) ?? GH)));
      case "repo:forkTargets": return Promise.resolve(ok([{ login: "o-dev", kind: "user", host: "github" }]));
      case "repo:forkPreflight": return new Promise(() => undefined);
      case "repo:searchCloneSources": {
        const hostname = request["hostname"] as string | undefined;
        const asked = hostname !== undefined ? [hostname] : [GH, ...(world.labPresent ? [LAB] : [])];
        return new Promise((resolve) => {
          world.pending.push({
            id: world.nextId++, query: request["query"] as string, host: request["host"] as string,
            ...(hostname === undefined ? {} : { hostname }), asked, resolve
          });
        });
      }
      default: return Promise.resolve(ok([]));
    }
  });
}

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.useFakeTimers();
  (window as unknown as { pwrgit: { platform: string } }).pwrgit = { platform: "darwin" };
});
afterEach(async () => {
  await act(async () => root?.unmount());
  container?.remove();
  vi.useRealTimers();
  vi.resetAllMocks();
});

const flush = async (ms = 0) => {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
};
const input = () => container.querySelector<HTMLInputElement>("#clone-source")!;
const scopeSelect = () => container.querySelector<HTMLSelectElement>("[data-clone-scope]")!;
const rowEls = () => [...container.querySelectorAll<HTMLButtonElement>(".clone-source-row")];
const keyOf = (el: Element) =>
  `${el.querySelector(".clone-source-row__copy strong")?.textContent}@${el.querySelector(".clone-source-row__host")?.textContent}`;
const listed = () => rowEls().map(keyOf);
const highlighted = () => rowEls().find((el) => el.getAttribute("aria-selected") === "true");
const picked = () => rowEls().find((el) => el.classList.contains("is-picked"));
const searching = () => container.querySelector(".clone-source-results")?.getAttribute("aria-busy") === "true";
async function setValue(element: HTMLInputElement | HTMLSelectElement, value: string): Promise<void> {
  const proto = element instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  await act(async () => {
    Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(element, value);
    element.dispatchEvent(new Event(element instanceof HTMLSelectElement ? "change" : "input", { bubbles: true }));
  });
}
const key = (code: string) => act(async () => {
  input().dispatchEvent(new KeyboardEvent("keydown", { key: code, bubbles: true, cancelable: true }));
});

/** The instances the dialog's current search asks, read from its own select. */
function askedNow(): string[] {
  const value = scopeSelect().value;
  const enabled = [GH, ...(world.labPresent ? [LAB] : [])];
  if (value === "") return enabled;
  return enabled.includes(value) ? [value] : [];
}

type Cmd =
  | { kind: "type"; text: string }
  | { kind: "answer"; which: "latest" | "oldest"; mask: number; fail?: boolean; down?: number }
  | { kind: "arrow"; dir: 1 | -1 }
  | { kind: "hover"; index: number }
  | { kind: "enter" }
  | { kind: "click"; index: number }
  | { kind: "lab"; present: boolean }
  | { kind: "scope"; value: "" | typeof GH | typeof LAB }
  | { kind: "wait" };

const cmd: fc.Arbitrary<Cmd> = fc.oneof(
  { weight: 3, arbitrary: fc.record({ kind: fc.constant("type" as const), text: fc.constantFrom(...TEXTS) }) },
  { weight: 4, arbitrary: fc.record({
    kind: fc.constant("answer" as const), which: fc.constantFrom("latest" as const, "oldest" as const), mask: fc.nat(255),
    fail: fc.boolean(),
    // Instances of an All search that fail (bit i = the i-th asked), the
    // rest answering beside them.
    down: fc.nat(3)
  }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("arrow" as const), dir: fc.constantFrom(1 as const, -1 as const) }) },
  fc.record({ kind: fc.constant("hover" as const), index: fc.nat(5) }),
  fc.constant({ kind: "enter" as const }),
  fc.record({ kind: fc.constant("click" as const), index: fc.nat(5) }),
  fc.record({ kind: fc.constant("lab" as const), present: fc.boolean() }),
  fc.record({ kind: fc.constant("scope" as const), value: fc.constantFrom("" as const, GH, LAB) }),
  fc.constant({ kind: "wait" as const })
);

async function replay(labPresent: boolean, commands: Cmd[]): Promise<void> {
  world = { labPresent, pending: [], latest: null, nextId: 0 };
  vi.resetAllMocks();
  install();
  if (root !== undefined) await act(async () => root.unmount());
  container?.remove();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root.render(
    <CloneRepoDialog
      profile={{ id: "p", name: "Demo", email: "o-dev@northwind-labs.net", mono: "D", roots: ["/src"],
        onboardingCompleted: true, showInMenu: true }}
      onCloned={() => undefined} onReveal={() => undefined} onClose={() => undefined}
    />
  ));
  await flush();

  let arrowed = false;
  let hovered = false;
  let manualPick = false;
  for (const [step, c] of commands.entries()) {
    const label = `${step}: ${JSON.stringify(c)}`;
    const beforeRows = listed();
    const beforeHighlight = highlighted();
    const beforeHighlightKey = beforeHighlight === undefined ? null : keyOf(beforeHighlight);
    const beforePicked = picked();
    const beforePickedKey = beforePicked === undefined ? null : keyOf(beforePicked);
    let expectPick: string | null | undefined;
    const typed = input().value.trim();
    const steeredBefore = arrowed || hovered;
    switch (c.kind) {
      case "type":
        await setValue(input(), c.text);
        arrowed = false;
        hovered = false;
        manualPick = false;
        break;
      case "answer": {
        if (world.pending.length === 0) continue;
        const req = c.which === "latest" ? world.pending.at(-1)! : world.pending[0]!;
        world.pending.splice(world.pending.indexOf(req), 1);
        // Main answers only from the instances this request asked. An All
        // search names the instances that failed beside the others' rows: a
        // lapsed sign-in on github.com, a broken forge on the other.
        const failed = req.hostname === undefined
          ? req.asked.filter((_, i) => ((c.down ?? 0) >> i) & 1)
          : [];
        const skipped = failed.map((hostname) => hostname === GH
          ? { host: "github", hostname, code: "forge_login_required", message: "GitHub authentication is required." }
          : { host: "github", hostname, code: "search_failed", message: "HTTP 502: Bad Gateway" });
        const pool = SLUGS.flatMap((slug) => req.asked.filter((h) => !failed.includes(h)).map((host) => [slug, host] as const));
        const rows = c.fail === true ? [] : pool.filter((_, i) => (c.mask >> i) & 1).slice(0, 6);
        const isLatest = world.pending.every((p) => p.id < req.id);
        if (isLatest) {
          world.latest = {
            id: req.id, query: req.query, scope: req.hostname ?? "", asked: req.asked, rows: rows.map(([s, h]) => `${s}@${h}`),
            skipped: c.fail === true ? [] : skipped
          };
        }
        await act(async () => req.resolve(c.fail === true
          ? { ok: false, error: { kind: "remote", code: "lookup_failed", message: "HTTP 502: Bad Gateway" } }
          : ok({ repositories: rows.map(([s, h]) => repo(s, h)), skipped })));
        break;
      }
      case "arrow":
        await key(c.dir === 1 ? "ArrowDown" : "ArrowUp");
        arrowed = true;
        break;
      case "hover": {
        const el = rowEls()[c.index];
        if (el === undefined || el.disabled) continue;
        await act(async () => { el.dispatchEvent(new MouseEvent("mouseover", { bubbles: true })); });
        hovered = true;
        break;
      }
      case "enter":
        expectPick = beforeHighlightKey;
        await key("Enter");
        if (picked() !== undefined) manualPick = true;
        break;
      case "click": {
        const el = rowEls()[c.index];
        if (el === undefined || el.disabled) continue;
        expectPick = keyOf(el);
        await act(async () => el.click());
        manualPick = true;
        break;
      }
      case "lab":
        if (world.labPresent === c.present) continue;
        world.labPresent = c.present;
        await act(async () => {
          for (const listener of listeners.get("forge:statusChanged") ?? []) listener({});
        });
        break;
      case "scope": {
        const select = scopeSelect();
        if (select.disabled || ![...select.options].some((o) => o.value === c.value && !o.disabled)) continue;
        await setValue(select, c.value);
        arrowed = false;
        hovered = false;
        manualPick = false;
        break;
      }
      case "wait":
        await flush(400);
        break;
    }
    await flush();

    // P3: Enter and click pick exactly the row that was highlighted / clicked.
    if (expectPick !== undefined) {
      const now = picked();
      const got = now === undefined ? null : keyOf(now);
      const allowed = c.kind === "enter" ? [expectPick, null] : [expectPick];
      expect({ label, picked: allowed.includes(got) ? expectPick : got }, "the pick is the highlighted row")
        .toEqual({ label, picked: expectPick });
      if (c.kind === "enter" && got !== null && !steeredBefore) {
        const answersTyped = got.split("@")[0] === typed || world.latest?.query === typed ||
          /^https:/.test(typed);
        expect({ label, got, typed, answered: world.latest?.query }, "an unsteered Enter picks a row for what is typed")
          .toEqual({ label, got, typed, answered: answersTyped ? world.latest?.query : "a row for this query" });
      }
    }

    // P1: rows not manually picked come from instances the current search asks.
    const asked = askedNow();
    // A pasted URL names its own instance, so its confirmed row is not a
    // search result — exempt while the box still holds that URL.
    const url = /^https:\/\/([^/]+)\/(.+)$/.exec(input().value.trim());
    const urlRow = url === null ? null : `${url[2]}@${url[1]}`;
    for (const el of rowEls()) {
      if ((manualPick && el.classList.contains("is-picked")) || keyOf(el) === urlRow) continue;
      const host = el.querySelector(".clone-source-row__host")?.textContent ?? "";
      expect({ label, row: keyOf(el), asked }, "every row is from an instance this search asks")
        .toEqual({ label, row: keyOf(el), asked: asked.includes(host) ? asked : [...asked, `NOT ${host}`] });
    }

    // P2: replacing rows keeps the highlight on the same repository.
    const afterRows = listed();
    if (
      c.kind === "answer" && (arrowed || hovered) && !manualPick && beforeHighlightKey !== null &&
      afterRows.includes(beforeHighlightKey) && afterRows.join() !== beforeRows.join()
    ) {
      const h = highlighted();
      expect({ label, highlight: h === undefined ? null : keyOf(h) }, "the highlight follows its repository")
        .toEqual({ label, highlight: beforeHighlightKey });
    }

    // P4: settled and not manually picked, the list is the latest answer.
    const latest = world.latest;
    const scopeValue = scopeSelect().value;
    const typedAfter = input().value.trim();

    // P8 (liveness): after the debounce window has elapsed with no matching
    // request in flight, the results box cannot remain stuck in `searching`.
    const askedKey = asked.join(",");
    const pendingForCurrent = world.pending.some(
      (req) => req.query === typedAfter && req.asked.join(",") === askedKey
    );
    if (c.kind === "wait" && !pendingForCurrent) {
      expect(
        { label, searching: searching(), typed: typedAfter, scope: scopeValue, asked },
        "after the debounce window with no matching request in flight, searching must not stay stuck true"
      ).toEqual({ label, searching: false, typed: typedAfter, scope: scopeValue, asked });
    }
    const scopeMatches =
      latest !== null &&
      latest.asked.join(",") === askedKey &&
      (scopeValue === latest.scope || (scopeValue === "" && asked.length === 1 && latest.scope === asked[0]));
    const latestPending = latest !== null && world.pending.some((req) => req.id > latest.id);
    const searchSettled =
      !latestPending && !searching() && !manualPick && latest !== null &&
      typedAfter === latest.query && scopeMatches &&
      asked.length > 0;
    if (searchSettled && latest !== null) {
      const extra = afterRows.filter((r) => !latest.rows.includes(r));
      expect({ label, missing: latest.rows.filter((r) => !afterRows.includes(r)) }, "every answered row is listed")
        .toEqual({ label, missing: [] });
      // At most the confirmed exact name, which leads the list.
      expect({ label, extra: extra.filter((r) => r !== afterRows[0] || r.split("@")[0] !== latest.query) },
        "nothing beyond the answer is listed").toEqual({ label, extra: [] });

      // P6: every instance that failed is named, a lapsed sign-in with the
      // command that fixes it.
      const notice = container.querySelector(".clone-source-results .clone-skipped")?.textContent ?? "";
      const unnamed = latest.skipped.filter(({ hostname, code }) =>
        !notice.includes(hostname) ||
        (code === "forge_login_required" && !notice.includes(`gh auth login --hostname ${hostname}`)));
      expect({ label, unnamed }, "every instance that failed is named").toEqual({ label, unnamed: [] });
      // ...and an answer with no failures names none: a held line from an
      // earlier answer would say an instance was skipped that was searched.
      if (latest.skipped.length === 0) {
        expect({ label, notice }, "nothing is named when nothing failed").toEqual({ label, notice: "" });
      }
    }

    // P7: a settled search or pasted URL with a listed row picks one by itself;
    // an unsettled query or signed-out scope never holds a stale auto-pick;
    // hover never changes an automatic pick.
    const checkingNow = container.querySelector(".clone-input-status")?.textContent === "checking…";
    const urlSettled = urlRow !== null && !checkingNow && afterRows.includes(urlRow);
    const currentPicked = picked();
    const currentPickedKey = currentPicked === undefined ? null : keyOf(currentPicked);
    if ((searchSettled || urlSettled) && afterRows.length > 0 && !checkingNow) {
      expect(
        { label, rows: afterRows, picked: currentPickedKey },
        "a settled result is picked automatically"
      ).not.toEqual({ label, rows: afterRows, picked: null });
    }
    if (!manualPick && !searchSettled && !urlSettled) {
      expect(
        { label, rows: afterRows, picked: currentPickedKey },
        "an unsettled query or unavailable scope never leaves a stale auto-pick"
      ).toEqual({ label, rows: afterRows, picked: null });
    }
    if (c.kind === "hover" && !manualPick) {
      expect(
        { label, beforePickedKey, currentPickedKey },
        "hover never changes an automatic pick"
      ).toEqual({ label, beforePickedKey, currentPickedKey: beforePickedKey });
    }
  }
}

it("the source box keeps its promises through any sequence the dialog can see", async ({ task }) => {
  const seedOptions = markRetryablePropertyBody(task);
  await fc.assert(
    fc.asyncProperty(fc.boolean(), fc.array(cmd, { minLength: 1, maxLength: 18 }), (lab, commands) => replay(lab, commands)),
    { numRuns: Number(process.env["MBT_RUNS"] ?? 30), ...seedOptions }
  );
}, 120_000);


// Shrunk by the sweep above. Rows from an instance that signed out while the
// dialog was open stayed listed, held through the pick and then through the
// next search, and could be picked although nothing asks that instance.
it("rows from an instance that signs out mid-dialog are dropped", async () => {
  await replay(false, [
    { kind: "lab", present: true },
    { kind: "type", text: "kite" },
    { kind: "wait" },
    { kind: "answer", which: "latest", mask: 38 },
    { kind: "enter" },
    { kind: "lab", present: false },
    { kind: "type", text: "kite" }
  ]);
});

// Shrunk by hand from the sweep's widened oracle. A steered highlight sat on
// an index, so a re-search after discovery reordered the rows under it and it
// marked a different repository.
it("a steered highlight follows its repository through a re-search", async () => {
  await replay(false, [
    { kind: "type", text: "kite" }, { kind: "wait" },
    { kind: "answer", which: "latest", mask: 0b10001 },
    { kind: "arrow", dir: 1 },
    { kind: "lab", present: true }, { kind: "wait" },
    { kind: "answer", which: "latest", mask: 0b1110011 }
  ]);
});

// The highlighted index outran a shorter answer: nothing looked highlighted,
// and Enter still picked the top row.
it("Enter after a shorter answer picks only what is highlighted", async () => {
  await replay(true, [
    { kind: "type", text: "kite" }, { kind: "wait" },
    { kind: "answer", which: "latest", mask: 255 },
    { kind: "arrow", dir: 1 }, { kind: "arrow", dir: 1 }, { kind: "arrow", dir: 1 },
    { kind: "lab", present: false }, { kind: "wait" },
    { kind: "answer", which: "latest", mask: 1 },
    { kind: "enter" }
  ]);
});

// Rows are held while the next query is asked. Typing past an answer and
// pressing Enter picked the top row of the previous query's answer.
it("Enter while the next query is asked does not pick the last query's rows", async () => {
  await replay(false, [
    { kind: "type", text: "glide" }, { kind: "wait" },
    { kind: "answer", which: "latest", mask: 0b100 },
    { kind: "type", text: "kite-" },
    { kind: "enter" }
  ]);
});

// An expired sign-in on github.com beside the Enterprise instance's rows was
// dropped: the box listed northwind's rows and never said github.com was not
// searched, so a repository only there read as "does not exist".
it("an instance that fails beside another's rows is named in the box", async () => {
  await replay(true, [
    { kind: "type", text: "kite" }, { kind: "wait" },
    { kind: "answer", which: "latest", mask: 0b1111, down: 0b01 }
  ]);
  expect(listed().length).toBeGreaterThan(0);
  expect(listed().every((row) => row.endsWith(`@${LAB}`))).toBe(true);
  expect(container.querySelector(".clone-skipped")?.textContent).toBe(
    `Not searched: ${GH} (signed out: run gh auth login --hostname ${GH})`
  );
});

// Pasting a repository URL resolved the lone row and left it unpicked, so
// Clone repository stayed disabled until the user clicked the row.
it("pasting a repository URL auto-picks the confirmed row without rewriting the box", async () => {
  await replay(true, [
    { kind: "type", text: `https://${LAB}/glide/kite` },
    { kind: "wait" }
  ]);
  expect(picked()).toBeDefined();
  expect(keyOf(picked()!)).toBe(`glide/kite@${LAB}`);
  expect(input().value).toBe(`https://${LAB}/glide/kite`);
  expect(document.activeElement).toBe(input());
});

// A settled search picks the top row without needing a click, and a resting
// hover over another row while the next search is in flight never hijacks it.
it("a settled search auto-picks the top row and ignores hover", async () => {
  await replay(false, [
    { kind: "type", text: "kite" },
    { kind: "wait" },
    { kind: "answer", which: "latest", mask: 0b111 },
    { kind: "type", text: "glide" },
    { kind: "hover", index: 1 },
    { kind: "wait" },
    { kind: "answer", which: "latest", mask: 0b111 }
  ]);
  expect(picked()).toBeDefined();
  expect(keyOf(picked()!)).toBe(listed()[0]);
});

// Finding 1: stepping across results for a bare owner/name in a single-instance
// scope overwrote checkedAnswer.target with the stepped row, freezing
// inputCheckSettled to false and stalling subsequent ArrowDown/ArrowUp presses.
it("arrow stepping keeps moving on a bare owner/name in a single-instance scope", async () => {
  await replay(false, [
    { kind: "type", text: "paper/kite" },
    { kind: "wait" },
    { kind: "answer", which: "latest", mask: 0b1111 },
    { kind: "arrow", dir: 1 },
    { kind: "wait" },
    { kind: "arrow", dir: 1 },
    { kind: "arrow", dir: -1 },
    { kind: "arrow", dir: -1 }
  ]);
  expect(listed()[0]).toBe(`paper/kite@${GH}`);
  expect(keyOf(picked()!)).toBe(`paper/kite@${GH}`);
});

// Finding 2: if the selected scope instance signs out while an auto-pick is
// active, the stale auto-pick must clear so the unavailable message appears.
it("signing out the selected scope clears a stale auto-pick", async () => {
  await replay(true, [
    { kind: "scope", value: LAB },
    { kind: "type", text: "kite" },
    { kind: "wait" },
    { kind: "answer", which: "latest", mask: 0b111 },
    { kind: "lab", present: false }
  ]);
  expect(picked()).toBeUndefined();
  expect(rowEls()).toHaveLength(0);
  expect(container.querySelector(".clone-empty")?.textContent).toContain(`${LAB} is unavailable`);
});

// Deadlock repro: editing away from a settled query and back before the
// debounce fires used to hit the answeredScopedKey early return and leave
// `searching: true` forever with no timer or request in flight.
it("editing away and back to a settled query before debounce settles cleanly", async () => {
  await replay(false, [
    { kind: "type", text: "kite" },
    { kind: "wait" },
    { kind: "answer", which: "latest", mask: 0b11 },
    { kind: "type", text: "kite-" },
    { kind: "type", text: "kite" },
    { kind: "wait" },
    { kind: "answer", which: "latest", mask: 0b11 }
  ]);
  expect(searching()).toBe(false);
  expect(picked()).toBeDefined();
});

// Deadlock + lost-rows repro: an instance signing out drops its rows from
// state; if it signs back in before the re-search finishes, the hook must
// re-search instead of short-circuiting on the stale answered key.
it("an instance signing out and returning before re-search restores its rows", async () => {
  await replay(true, [
    { kind: "type", text: "kite" },
    { kind: "wait" },
    { kind: "answer", which: "latest", mask: 0b11 },
    { kind: "lab", present: false },
    { kind: "lab", present: true },
    { kind: "wait" },
    { kind: "answer", which: "latest", mask: 0b11 }
  ]);
  expect(searching()).toBe(false);
  expect(listed().some((r) => r.endsWith(`@${LAB}`))).toBe(true);
  expect(picked()).toBeDefined();
});
