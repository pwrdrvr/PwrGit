import { expect, it, vi } from "vitest";
import { ok } from "@pwrgit/shared";
import { openDatabase } from "../persistence/db";
import { duplicateProjects, indexDuplicateRelations } from "./duplicate-index";
import { RepoRootIndex } from "./repo-roots";
import type { GitExec } from "./dugite";

it.each([4, 8, 16])("a burst for one duplicate pair only rechecks that pair among %i projects", async size => {
  const db = openDatabase(":memory:");
  try {
    db.prepare("INSERT INTO profiles(id,name,email) VALUES ('p','test','')").run();
    const add = db.prepare("INSERT INTO repos(id,profile_id,name,path,root_commit) VALUES (?,'p',?,?,?)");
    for (let i = 0; i < size; i++) {
      for (const id of ["a" + i, "b" + i]) add.run(id, id, "/" + id, "root" + i);
    }
    // Each simulated checkout knows only its own tip. A different tip is
    // therefore incomparable, exactly as on two unfetched clones.
    const tips = new Map<string, string>();
    const git = vi.fn<GitExec>(async (args, cwd) => {
      if (args[0] === "symbolic-ref") return ok({ exitCode: 0, stdout: "origin/main", stderr: "" });
      if (args[0] === "rev-parse") return ok({ exitCode: 0, stdout: tips.get(cwd) ?? "a".repeat(40), stderr: "" });
      return ok({ exitCode: 1, stdout: "", stderr: "" });
    });
    const read = () => duplicateProjects(db, "p", async () => true);
    const index = new RepoRootIndex(db, git, vi.fn(), (profile, changed) =>
      indexDuplicateRelations(db, git, profile, changed));
    index.enqueue("p");
    await index.drain();
    expect((await read()).every(row => row.preferredKeeper !== null)).toBe(true);
    git.mockClear();
    tips.set("/b0", "b".repeat(40));
    for (const id of ["b0", "a0", "b0"]) index.enqueue("p", [id]);
    await index.drain();
    const changed = await read();
    expect(changed.filter(row => row.preferredKeeper === null).map(row => row.rootCommit)).toEqual(["root0"]);
    expect(git.mock.calls.length).toBeLessThanOrEqual(8);
    expect(new Set(git.mock.calls.map(([, path]) => path))).toEqual(new Set(["/a0", "/b0"]));
  } finally { db.close(); }
});
