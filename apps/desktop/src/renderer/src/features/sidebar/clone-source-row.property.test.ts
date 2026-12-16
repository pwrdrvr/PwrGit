import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import type { CloneRepository, ForgeOwner, ForgeRepoRef } from "@pwrgit/shared";
import { rankCloneRepositories, VIEWER_FORK_BONUS } from "./clone-dialog";
import { cloneForkTarget, viewerForkIn } from "./clone-from";
import { cloneSourceMenuItems, viewerForkChip } from "./clone-source-row";
import { defaultForkTarget } from "./fork-dialog";
import type { MenuItem } from "../shell/ContextMenu";

// design/Clone Results You Can Tell Apart - UX Review.dc.html, turns 1–4.

const RUNS = Number(process.env.MBT_RUNS ?? 100);

const segment = fc.stringMatching(/^[a-z][a-z0-9-]{0,7}$/);
const pool = fc.constantFrom("react", "react-foo", "reactive", "re", "app", "react-app", "Telegram-iOS", "telegram-ios");

function repo(owner: string, name: string, extra: Partial<CloneRepository> = {}): CloneRepository {
  const nameWithOwner = `${owner}/${name}`;
  return {
    name,
    owner,
    nameWithOwner,
    visibility: "public",
    host: "github",
    hostname: "github.com",
    sshUrl: `git@github.com:${nameWithOwner}.git`,
    httpsUrl: `https://github.com/${nameWithOwner}`,
    localPaths: [],
    ...extra
  };
}

const ref = (nameWithOwner: string): ForgeRepoRef => ({
  nameWithOwner,
  url: `https://github.com/${nameWithOwner}`
});

/** The tier the ranking promises, independent of its point values: an
 *  exact slug, then an exact name, then everything else. */
function tier(row: CloneRepository, query: string): number {
  const q = query.toLowerCase();
  if (row.nameWithOwner.toLowerCase() === q) return 2;
  if (row.name.toLowerCase() === q) return 1;
  return 0;
}

describe("ranking with your forks", () => {
  it("a fork never lifts a row over one in a better tier, and leads among identical matches", () => {
    fc.assert(
      fc.property(
        // Small pools, so rows collide on names and owners that start with
        // the query: the cases where a fork's bonus could cross a tier.
        fc.array(fc.tuple(pool, pool, fc.boolean(), fc.integer({ min: 0, max: 9 })), {
          minLength: 1,
          maxLength: 12
        }),
        fc.oneof(pool, fc.tuple(pool, pool).map(([o, n]) => `${o}/${n}`)),
        (specs, query) => {
          const seen = new Set<string>();
          const rows = specs.flatMap(([owner, name, forked, day]) => {
            const key = `${owner}/${name}`;
            if (seen.has(key)) return [];
            seen.add(key);
            return [repo(owner, name, {
              updatedAt: `2026-01-0${day}T00:00:00Z`,
              ...(forked ? { viewerForks: [ref(`me/${name}`)] } : {})
            })];
          });
          const ranked = rankCloneRepositories(rows, query);
          // Tiers never interleave, forked or not.
          for (let i = 1; i < ranked.length; i += 1) {
            expect(tier(ranked[i - 1]!, query)).toBeGreaterThanOrEqual(tier(ranked[i]!, query));
          }
          // Two rows the query matches identically (same name, owners that
          // don't start with the query): the forked one leads.
          for (const a of ranked) {
            for (const b of ranked) {
              const aForked = (a.viewerForks?.length ?? 0) > 0;
              const bForked = (b.viewerForks?.length ?? 0) > 0;
              const q = query.toLowerCase();
              const sameMatch =
                a.name.toLowerCase() === b.name.toLowerCase() &&
                a.nameWithOwner.toLowerCase().startsWith(q) === b.nameWithOwner.toLowerCase().startsWith(q) &&
                (a.nameWithOwner.toLowerCase() === q) === (b.nameWithOwner.toLowerCase() === q);
              if (sameMatch && aForked && !bForked) {
                expect(ranked.indexOf(a)).toBeLessThan(ranked.indexOf(b));
              }
            }
          }
        }
      ),
      { numRuns: RUNS }
    );
  });

  it("puts the repository you forked first among same-named results", () => {
    const rows = [
      repo("dracula", "telegram-ios", { updatedAt: "2026-03-01T00:00:00Z" }),
      repo("telegram-messenger", "Telegram-iOS", { updatedAt: "2026-02-01T00:00:00Z" }),
      repo("TelegramMessenger", "Telegram-iOS", {
        updatedAt: "2026-01-01T00:00:00Z",
        viewerForks: [ref("me/Telegram-iOS")]
      })
    ];
    expect(rankCloneRepositories(rows, "telegram-ios").map((row) => row.owner)).toEqual([
      "TelegramMessenger",
      "dracula",
      "telegram-messenger"
    ]);
    expect(VIEWER_FORK_BONUS).toBeLessThan(40);
  });

  it("treats an unasked row (no viewerForks) and an asked one with none alike", () => {
    const rows = [repo("a", "x", { viewerForks: [] }), repo("b", "x")];
    expect(rankCloneRepositories(rows, "x").map((row) => row.owner)).toEqual(["a", "b"]);
  });
});

describe("Fork into default", () => {
  const owner = (login: string, kind: ForgeOwner["kind"]): ForgeOwner => ({ login, kind, host: "github" });

  it("chooses only a listed account; one holding a fork when there is one, yours first", () => {
    fc.assert(
      fc.property(
        fc.uniqueArray(segment, { minLength: 0, maxLength: 5 }),
        fc.boolean(),
        fc.uniqueArray(segment, { maxLength: 4 }),
        (logins, userFirst, forkOwners) => {
          const targets = logins.map((login, i) =>
            owner(login, i === 0 && userFirst ? "user" : "organization")
          );
          const forks = forkOwners.map((login) => ref(`${login}/renamed`));
          const picked = cloneForkTarget(targets, forks, defaultForkTarget);
          if (targets.length === 0) {
            expect(picked).toBeNull();
            return;
          }
          expect(targets).toContainEqual(picked);
          const holding = targets.filter((t) => viewerForkIn(forks, t.login) !== null);
          if (holding.length === 0) {
            expect(picked).toEqual(defaultForkTarget(targets));
          } else {
            expect(holding).toContainEqual(picked);
            const mine = holding.find((t) => t.kind === "user");
            if (mine !== undefined) expect(picked).toEqual(mine);
          }
        }
      ),
      { numRuns: RUNS }
    );
  });

  it("answers the fork's real name, case-insensitively by account", () => {
    expect(viewerForkIn([ref("Lumen-Co/sparkline-renamed")], "lumen-co")).toEqual({
      owner: "Lumen-Co",
      name: "sparkline-renamed"
    });
    expect(viewerForkIn([ref("group/sub/proj")], "group/sub")).toEqual({ owner: "group/sub", name: "proj" });
    expect(viewerForkIn(undefined, "me")).toBeNull();
  });
});

describe("the row's chip and menu", () => {
  const labels = (items: MenuItem[]) =>
    items.map((item) => (item.type === "sep" ? "—" : item.label));

  it("draws no chip unless a fork is known", () => {
    expect(viewerForkChip(undefined)).toBeNull();
    expect(viewerForkChip([])).toBeNull();
    expect(viewerForkChip([ref("me/x")])).toEqual({ label: "your fork · me", tooltip: "Your fork:\nme/x" });
    expect(viewerForkChip([ref("me/x"), ref("acme/x")])).toEqual({
      label: "your fork · me +1",
      tooltip: "Your forks:\nme/x\nacme/x"
    });
  });

  it("offers every fork, opens the forge page, and copies", () => {
    const open = vi.fn();
    const copy = vi.fn();
    const items = cloneSourceMenuItems(
      repo("xai-org", "grok-build", { viewerForks: [ref("me/grok-build"), ref("acme/grok")] }),
      { open, copy }
    );
    expect(labels(items)).toEqual([
      "Open on GitHub", "—", "Your forks", "Open me/grok-build", "Open acme/grok", "—", "Copy link", "Copy owner/name"
    ]);
    for (const item of items) if (item.type === "item") item.onSelect();
    expect(open.mock.calls).toEqual([
      ["https://github.com/xai-org/grok-build"],
      ["https://github.com/me/grok-build"],
      ["https://github.com/acme/grok"]
    ]);
    expect(copy.mock.calls).toEqual([["https://github.com/xai-org/grok-build"], ["xai-org/grok-build"]]);
  });

  it("opens a self-managed instance's page on that instance", () => {
    const open = vi.fn();
    const items = cloneSourceMenuItems(
      repo("platform", "api", { host: "gitlab", hostname: "git.acme.example" }),
      { open, copy: vi.fn() }
    );
    expect(labels(items)[0]).toBe("Open on GitLab");
    const first = items[0]!;
    if (first.type === "item") first.onSelect();
    expect(open).toHaveBeenCalledWith("https://git.acme.example/platform/api");
  });

  it("gives a local source only its path", () => {
    const copy = vi.fn();
    const items = cloneSourceMenuItems(repo("local", "dive", { localPath: "/src/dive" }), { open: vi.fn(), copy });
    expect(labels(items)).toEqual(["Copy path"]);
    const first = items[0]!;
    if (first.type === "item") first.onSelect();
    expect(copy).toHaveBeenCalledWith("/src/dive");
  });
});
