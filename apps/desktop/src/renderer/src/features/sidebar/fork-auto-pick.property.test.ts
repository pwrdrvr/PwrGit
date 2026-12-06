import fc from "fast-check";
import { expect, it } from "vitest";
import type { CloneRepository } from "@pwrgit/shared";
import { rankCloneRepositories } from "./clone-dialog";
import { autoPickSource } from "./fork-auto-pick";

/*
 * The Fork… source box, modelled. The user types or pastes queries, a search
 * answers some query later (possibly an older one, out of order), the user
 * may click a row, and after every step the dialog runs `autoPickSource` the
 * way its effect does: a non-null answer becomes the pick. Typing clears the
 * pick and the highlight, as the input's onChange does; arrows move the
 * highlight.
 *
 * Whatever the interleaving:
 * - once the search has answered what is typed and found something, a source
 *   is picked — the primary button is never left disabled beside a result;
 * - an automatic pick is a row drawn for the query in the box, never a row
 *   held from an earlier query;
 * - it is the row Enter would take — so a pasted `owner/name` the search did
 *   not return is picked as typed, never swapped for another repository;
 * - a row the user chose is never replaced.
 */

const NAMES = ["acme/rocket", "acme/rocket-docs", "zed/rocket", "acme/rock"];
const QUERIES = ["", "rock", "rocket", "acme/rock", "acme/rocket", "acme/rocket  "];

function repo(nameWithOwner: string, placeholder = false): CloneRepository {
  const slash = nameWithOwner.indexOf("/");
  return {
    name: nameWithOwner.slice(slash + 1),
    owner: nameWithOwner.slice(0, slash),
    nameWithOwner,
    visibility: placeholder ? "unknown" : "public",
    host: "github",
    hostname: "github.com",
    sshUrl: placeholder ? "" : `git@github.com:${nameWithOwner}.git`,
    httpsUrl: "",
    localPaths: []
  };
}

type Op =
  | { kind: "type"; query: string }
  | { kind: "answer"; query: string; names: string[] }
  | { kind: "click"; index: number }
  | { kind: "arrow"; by: 1 | -1 };

const opArb: fc.Arbitrary<Op> = fc.oneof(
  fc.record({ kind: fc.constant("type" as const), query: fc.constantFrom(...QUERIES) }),
  fc.record({
    kind: fc.constant("answer" as const),
    query: fc.constantFrom(...QUERIES),
    names: fc.subarray(NAMES)
  }),
  fc.record({ kind: fc.constant("click" as const), index: fc.nat(4) }),
  fc.record({ kind: fc.constant("arrow" as const), by: fc.constantFrom<1 | -1>(1, -1) })
);

/** The dialog's rows: the search's, ranked against the query they answered,
 *  plus an unverified exact-name row on top when the box holds an
 *  `owner/name` the search did not return. */
function drawn(query: string, answered: string[], answeredQuery: string): {
  rows: CloneRepository[];
  placeholder: string | null;
} {
  const rows = rankCloneRepositories(answered.map((name) => repo(name)), answeredQuery);
  const slug = query.trim();
  const exact = /^[^/\s]+\/[^/\s]+$/.test(slug) ? slug : null;
  if (exact !== null && !rows.some((row) => row.nameWithOwner === exact)) {
    return { rows: [repo(exact, true), ...rows], placeholder: exact };
  }
  return { rows, placeholder: null };
}

it("picks a found source by itself, only from the current answer, and never over the user's pick", () => {
  fc.assert(
    fc.property(fc.array(opArb, { maxLength: 24 }), (ops) => {
      let query = "";
      let answeredQuery = "";
      let answeredNames: string[] = [];
      let picked: CloneRepository | null = null;
      let pickedBy: "user" | "auto" | null = null;
      let highlighted = 0;

      for (const op of ops) {
        if (op.kind === "type") {
          query = op.query;
          picked = null;
          pickedBy = null;
          highlighted = 0;
        } else if (op.kind === "answer") {
          answeredQuery = op.query;
          answeredNames = op.names;
        } else if (op.kind === "arrow") {
          const { rows } = drawn(query, answeredNames, answeredQuery);
          if (rows.length > 0) highlighted = (highlighted + op.by + rows.length) % rows.length;
        } else {
          const { rows } = drawn(query, answeredNames, answeredQuery);
          const row = rows[op.index];
          if (row !== undefined) {
            picked = row;
            pickedBy = "user";
          }
        }
        // `searching` holds from the keystroke until the answer for it lands.
        const searching = answeredQuery.trim() !== query.trim() && query.trim() !== "";
        const { rows } = drawn(query, answeredNames, answeredQuery);
        const before = picked;
        const auto = autoPickSource({
          query,
          rows,
          highlighted,
          answered: answeredQuery,
          searching,
          picked
        });

        if (before !== null) {
          // Never replaces a pick, the user's or its own.
          expect(auto).toBeNull();
          continue;
        }
        if (auto !== null) {
          expect(answeredQuery.trim()).toBe(query.trim());
          // The row Enter would take: the highlighted one.
          expect(auto).toBe(rows[highlighted] ?? rows[0]);
          // A slug typed in full is picked as typed.
          const slug = query.trim();
          if (rows.some((row) => row.nameWithOwner === slug) && highlighted === 0) {
            expect(auto.nameWithOwner).toBe(slug);
          }
          picked = auto;
          pickedBy = "auto";
        }
        // The bug: a settled search with a result and nothing picked.
        const settled = !searching && query.trim() !== "" && answeredQuery.trim() === query.trim();
        if (settled && rows.length > 0) expect(picked).not.toBeNull();
        if (pickedBy === "user") expect(picked).not.toBeNull();
      }
    }),
    { numRuns: Number(process.env.MBT_RUNS ?? 200) }
  );
});
