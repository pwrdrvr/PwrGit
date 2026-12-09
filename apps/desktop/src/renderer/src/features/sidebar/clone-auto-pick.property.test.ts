import fc from "fast-check";
import { expect, it } from "vitest";
import type { CloneRepository } from "@pwrgit/shared";
import { rankCloneRepositories } from "./clone-dialog";
import { autoPickCloneSource } from "./clone-auto-pick";

/*
 * The Clone dialog's source box, modelled across both search results and exact
 * URL / slug / local-path checks. The user types or pastes queries, switches
 * scope, arrows or hovers over rows, clicks a row, and search/check answers
 * arrive in any order (including stale answers from earlier queries or scopes).
 *
 * Whatever the interleaving:
 * - once every expected lookup for the current input and scope has settled and
 *   at least one row is drawn, a source is picked (the primary button is never
 *   left disabled beside a settled result);
 * - an automatic pick only comes from rows answering the current input and
 *   scope, never from held rows of an earlier query or scope;
 * - a resting hover never hijacks the automatic pick; keyboard arrows do;
 * - an explicit pick by the user is never replaced.
 */

const GH = "github.com";
const LAB = "github.northwind-labs.net";
const SLUGS = ["paper/kite", "paper/kite-docs", "glide/kite"];
const SCOPES = ["all", GH, LAB] as const;
const QUERIES = [
  "",
  "kite",
  "paper/kite",
  "glide",
  `https://${LAB}/glide/kite`,
  "/Users/o-dev/Code/local-repo"
] as const;

type Scope = (typeof SCOPES)[number];
type Query = (typeof QUERIES)[number];

function repo(nameWithOwner: string, hostname: string): CloneRepository {
  const [owner = "", name = ""] = nameWithOwner.split("/");
  return {
    name,
    owner,
    nameWithOwner,
    visibility: "public",
    host: "github",
    hostname,
    sshUrl: `git@${hostname}:${nameWithOwner}.git`,
    httpsUrl: `https://${hostname}/${nameWithOwner}.git`,
    localPaths: []
  };
}

function localRepo(path: string): CloneRepository {
  return {
    name: path.split("/").at(-1) ?? "repo",
    owner: "local",
    nameWithOwner: path,
    visibility: "unknown",
    host: "other",
    hostname: "local",
    sshUrl: path,
    httpsUrl: path,
    localPath: path,
    localPaths: []
  };
}

const keyOf = (r: CloneRepository): string =>
  r.localPath ?? `${r.host}|${r.hostname}|${r.nameWithOwner}`.toLowerCase();

function queryKinds(query: Query, scope: Scope): {
  searchEnabled: boolean;
  checkEnabled: boolean;
  checkTarget: string | null;
} {
  const trimmed = query.trim();
  if (trimmed === "") return { searchEnabled: false, checkEnabled: false, checkTarget: null };
  if (trimmed.startsWith("/")) {
    return { searchEnabled: false, checkEnabled: true, checkTarget: `local|${trimmed}` };
  }
  const url = /^https:\/\/([^/]+)\/(.+)$/.exec(trimmed);
  if (url !== null) {
    return { searchEnabled: false, checkEnabled: true, checkTarget: `forge|${url[1]}|${url[2]}` };
  }
  if (/^[^/\s]+\/[^/\s]+$/.test(trimmed) && scope !== "all") {
    return { searchEnabled: true, checkEnabled: true, checkTarget: `forge|${scope}|${trimmed}` };
  }
  return { searchEnabled: true, checkEnabled: false, checkTarget: null };
}

type Op =
  | { kind: "type"; query: Query }
  | { kind: "scope"; scope: Scope }
  | { kind: "answerSearch"; query: Query; scope: Scope; mask: number }
  | { kind: "answerCheck"; target: string; found: boolean }
  | { kind: "arrow"; index: number }
  | { kind: "hover"; index: number }
  | { kind: "click"; index: number };

const ALL_TARGETS = [
  `local|/Users/o-dev/Code/local-repo`,
  `forge|${LAB}|glide/kite`,
  `forge|${GH}|paper/kite`,
  `forge|${LAB}|paper/kite`
] as const;

const opArb: fc.Arbitrary<Op> = fc.oneof(
  fc.record({ kind: fc.constant("type" as const), query: fc.constantFrom(...QUERIES) }),
  fc.record({ kind: fc.constant("scope" as const), scope: fc.constantFrom(...SCOPES) }),
  fc.record({
    kind: fc.constant("answerSearch" as const),
    query: fc.constantFrom(...QUERIES),
    scope: fc.constantFrom(...SCOPES),
    mask: fc.nat(63)
  }),
  fc.record({
    kind: fc.constant("answerCheck" as const),
    target: fc.constantFrom(...ALL_TARGETS),
    found: fc.boolean()
  }),
  fc.record({ kind: fc.constant("arrow" as const), index: fc.nat(5) }),
  fc.record({ kind: fc.constant("hover" as const), index: fc.nat(5) }),
  fc.record({ kind: fc.constant("click" as const), index: fc.nat(5) })
);

function buildChecked(target: string): CloneRepository {
  if (target.startsWith("local|")) return localRepo(target.slice("local|".length));
  const [, hostname = GH, slug = "paper/kite"] = target.split("|");
  return repo(slug, hostname);
}

it("auto-picks a settled Clone result only for the current input/scope, ignoring hover and preserving user picks", () => {
  fc.assert(
    fc.property(fc.array(opArb, { maxLength: 28 }), (ops) => {
      let query: Query = "";
      let scope: Scope = "all";
      let searchRows: CloneRepository[] = [];
      let searchAnsweredKey = "";
      let searchAnsweredQuery = "";
      let checkedTarget: string | null = null;
      let checkedRepo: CloneRepository | null = null;
      let arrowedKey: string | null = null;
      let hoveredKey: string | null = null;
      let picked: CloneRepository | null = null;
      let pickedBy: "auto" | "user" | null = null;

      const drawn = (): CloneRepository[] => {
        const { checkTarget } = queryKinds(query, scope);
        const activeChecked = checkedTarget === checkTarget ? checkedRepo : null;
        const ranked = rankCloneRepositories(searchRows, searchAnsweredQuery || query);
        const first = picked ?? activeChecked;
        const rows =
          first !== null && !ranked.some((r) => keyOf(r) === keyOf(first))
            ? [first, ...ranked]
            : ranked;
        const seen = new Set<string>();
        return rows.filter((r) => {
          const k = keyOf(r);
          if (seen.has(k)) return false;
          seen.add(k);
          return true;
        });
      };

      for (const op of ops) {
        if (op.kind === "type") {
          query = op.query;
          picked = null;
          pickedBy = null;
          arrowedKey = null;
          hoveredKey = null;
          if (!queryKinds(query, scope).searchEnabled) {
            searchRows = [];
            searchAnsweredKey = "";
            searchAnsweredQuery = "";
          }
        } else if (op.kind === "scope") {
          scope = op.scope;
          picked = null;
          pickedBy = null;
          arrowedKey = null;
          hoveredKey = null;
          if (scope !== "all") searchRows = searchRows.filter((r) => r.hostname === scope);
        } else if (op.kind === "answerSearch") {
          const hosts = op.scope === "all" ? [GH, LAB] : [op.scope];
          const pool = SLUGS.flatMap((slug) => hosts.map((h) => repo(slug, h)));
          searchRows = pool.filter((_, i) => (op.mask >> i) & 1);
          searchAnsweredKey = `${op.scope}|${op.query.trim()}`;
          searchAnsweredQuery = op.query.trim();
        } else if (op.kind === "answerCheck") {
          checkedTarget = op.target;
          checkedRepo = op.found ? buildChecked(op.target) : null;
        } else if (op.kind === "arrow") {
          const row = drawn()[op.index];
          if (row !== undefined) arrowedKey = keyOf(row);
        } else if (op.kind === "hover") {
          const row = drawn()[op.index];
          if (row !== undefined) hoveredKey = keyOf(row);
        } else if (op.kind === "click") {
          const row = drawn()[op.index];
          if (row !== undefined) {
            picked = row;
            pickedBy = "user";
            arrowedKey = keyOf(row);
          }
        }

        const { searchEnabled, checkEnabled, checkTarget } = queryKinds(query, scope);
        const currentSearchKey = `${scope}|${query.trim()}`;
        const searchSettled = searchEnabled && searchAnsweredKey === currentSearchKey;
        const checkSettled = checkEnabled && checkedTarget === checkTarget;
        const rows = drawn();
        const before = picked;

        const auto = autoPickCloneSource({
          query,
          rows,
          arrowedKey,
          keyOf,
          searchEnabled,
          searchSettled,
          checkEnabled,
          checkSettled,
          picked: pickedBy === "user" ? picked : null
        });

        if (pickedBy === "user") {
          expect(auto).toBeNull();
          expect(picked).toBe(before);
          continue;
        }

        const settled =
          query.trim() !== "" &&
          (searchEnabled || checkEnabled) &&
          (!searchEnabled || searchSettled) &&
          (!checkEnabled || checkSettled);

        if (auto !== null) {
          expect(settled).toBe(true);
          const expected =
            (arrowedKey === null ? undefined : rows.find((r) => keyOf(r) === arrowedKey)) ??
            rows[0];
          expect(auto).toBe(expected);
          // Hover alone must never steer an automatic pick away from rows[0].
          if (arrowedKey === null && hoveredKey !== null && hoveredKey !== keyOf(rows[0]!)) {
            expect(keyOf(auto)).toBe(keyOf(rows[0]!));
          }
          picked = auto;
          pickedBy = "auto";
        }

        if (settled && rows.length > 0) {
          expect(picked).not.toBeNull();
        }
      }
    }),
    { numRuns: Number(process.env["MBT_RUNS"] ?? 250) }
  );
});
