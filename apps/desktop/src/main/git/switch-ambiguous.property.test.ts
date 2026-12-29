import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fc from "fast-check";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ambiguousBranchTrackingRef, switchBranch } from "./git-service";
import type { GitExec } from "./dugite";
import { createSystemGit } from "./test-support/system-git";

const env: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", LC_ALL: "C",
  GIT_AUTHOR_NAME: "Switch Test", GIT_AUTHOR_EMAIL: "switch@example.test",
  GIT_COMMITTER_NAME: "Switch Test", GIT_COMMITTER_EMAIL: "switch@example.test"
};
const systemGit = createSystemGit({ env });
let repo: string;
const git = (args: string[], input?: string): string =>
  execFileSync("git", ["-C", repo, ...args], { env, encoding: "utf8", input: input ?? "", stdio: "pipe" }).trim();

const REMOTES = ["upstream", "origin", "team/fork"] as const;
/** `narrow` is what `clone --single-branch` leaves: a ref can outlive its mapping. */
type Remote = { main: boolean; mapping: "standard" | "narrow" | "custom" };
type Shape = { remotes: (Remote | null)[]; preferred: string | null; local: boolean };
const remote = fc.record<Remote>({
  main: fc.boolean(), mapping: fc.constantFrom("standard", "standard", "narrow", "custom")
});
const shape = fc.record<Shape>({
  remotes: fc.tuple(fc.option(remote), fc.option(remote), fc.option(remote)),
  preferred: fc.option(fc.constantFrom<string>(...REMOTES)),
  local: fc.constantFrom(false, false, false, true)
});

describe("switching to a branch that several remotes may have", () => {
  let config: string;
  const tips: string[] = [];
  beforeAll(() => {
    repo = mkdtempSync(join(tmpdir(), "pwrgit-ambiguous-"));
    git(["init", "-b", "topic"]);
    git(["commit", "--allow-empty", "-m", "base"]);
    // One tree everywhere, so moving HEAD alone resets the checkout.
    const base = git(["rev-parse", "HEAD"]);
    for (const name of REMOTES) tips.push(git(["commit-tree", `${base}^{tree}`, "-p", base, "-m", name]));
    config = git(["config", "--local", "--list", "--null"]).split("\0").filter(Boolean).map((record) => {
      const [key = "", value = ""] = record.split("\n");
      return `[${key.split(".")[0]}]\n\t${key.split(".")[1]} = ${value}\n`;
    }).join("");
  });
  afterAll(() => rmSync(repo, { recursive: true, force: true }));

  const arrange = ({ remotes, preferred, local }: Shape): void => {
    git(["symbolic-ref", "HEAD", "refs/heads/topic"]);
    const refs = git(["for-each-ref", "--format=%(refname)"]).split("\n")
      .filter((ref) => ref !== "refs/heads/topic").map((ref) => `delete ${ref}`);
    let text = config + (preferred === null ? "" : `[checkout]\n\tdefaultRemote = ${preferred}\n`);
    const creates: string[] = local ? [`create refs/heads/main ${tips[0]}`] : [];
    remotes.forEach((row, i) => {
      if (row === null) return;
      const name = REMOTES[i]!;
      const space = row.mapping === "custom" ? `custom-${i}` : name;
      const [from, to] = row.mapping === "narrow" ? ["topic", "topic"] : ["*", "*"];
      text += `[remote "${name}"]\n\turl = /nowhere\n\tfetch = +refs/heads/${from}:refs/remotes/${space}/${to}\n`;
      if (row.main) creates.push(`create refs/remotes/${space}/main ${tips[i]}`);
    });
    if (refs.length > 0) git(["update-ref", "--no-deref", "--stdin"], `${refs.join("\n")}\n`);
    if (creates.length > 0) git(["update-ref", "--no-deref", "--stdin"], `${creates.join("\n")}\n`);
    writeFileSync(join(repo, ".git", "config"), text);
  };
  const heads = (): string =>
    git(["for-each-ref", "--format=%(HEAD) %(refname) %(objectname) %(upstream)", "refs/heads/main"]);

  /** Git is the oracle: where plain `git switch` works, the result is the same;
   *  where it cannot choose, the switch works; elsewhere it still fails. */
  const check = async (input: Shape): Promise<void> => {
    arrange(input);
    let plain: string | undefined;
    let ambiguous = false;
    try {
      git(["switch", "main"]);
      plain = heads();
    } catch (error) {
      ambiguous = /matched multiple/.test(String((error as { stderr?: unknown }).stderr));
    }
    arrange(input);
    let starts = 0;
    const counted: GitExec = (...args) => { starts += 1; return systemGit(...args); };
    const ref = await ambiguousBranchTrackingRef(counted, repo, "main");
    // However many remotes and refs there are, and never a listing of them.
    expect(starts).toBeLessThanOrEqual(3);
    const switched = await switchBranch(systemGit, repo, "main", ref);
    expect(ref !== undefined, "a remote is named only where Git cannot choose").toBe(ambiguous);
    expect(switched.ok).toBe(plain !== undefined || ambiguous);
    if (plain !== undefined) expect(heads()).toBe(plain);
    if (ambiguous) expect(heads()).toMatch(/^\* refs\/heads\/main \w+ refs\/remotes\//);
  };

  it("agrees with Git wherever Git can choose, and works where it cannot", async () => {
    await fc.assert(fc.asyncProperty(shape, check), { numRuns: 15 });
  });

  const has = (mapping: Remote["mapping"]): Remote => ({ main: true, mapping });
  it.each<[string, Shape, string | undefined]>([
    ["takes origin when two remotes have it", { remotes: [has("standard"), has("standard"), null], preferred: null, local: false }, "refs/remotes/origin/main"],
    ["leaves checkout.defaultRemote to Git", { remotes: [has("standard"), has("standard"), null], preferred: "upstream", local: false }, undefined],
    ["ignores a ref no refspec maps", { remotes: [has("standard"), has("narrow"), null], preferred: null, local: false }, undefined],
    ["sees a custom mapping", { remotes: [has("custom"), null, has("custom")], preferred: null, local: false }, "refs/remotes/custom-0/main"]
  ])("%s", async (_name, input, expected) => {
    await check(input);
    arrange(input);
    expect(await ambiguousBranchTrackingRef(systemGit, repo, "main")).toBe(expected);
  });
});
