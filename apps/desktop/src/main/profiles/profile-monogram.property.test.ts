import fc from "fast-check";
import { expect, it, vi } from "vitest";
import { ok, type Profile, type ProfileList, type Result } from "@pwrgit/shared";
import { CommandBus } from "../command-bus";
import { registerCommitIdentityHandlers } from "../git/commit-identity-handlers";
import type { GitExec } from "../git/dugite";
import { emitEvent } from "../ipc";
import { openDatabase } from "../persistence/db";
import { registerProfileHandlers } from "./profile-handlers";
import { ProfileService } from "./profile-service";

vi.mock("../ipc", () => ({ emitEvent: vi.fn() }));

type Label = { name: string; mono: string };
const alder = { name: "alder", mono: "A" };
const maple = { name: "e\u0301rable", mono: "É" };
const labels: [Label, ...Label[]] = [
  alder,
  { name: "!Birch", mono: "B" },
  { name: "3 Cedar", mono: "3" },
  maple,
  { name: "東京", mono: "東" },
  { name: "—", mono: "?" }
];

type Operation =
  | { kind: "rename"; label: Label }
  | { kind: "toggleMenu" };

function value<T>(result: Result<T>): T {
  if (!result.ok) throw new Error(result.error.message);
  return result.value;
}

function fixture(git: GitExec = async () => ok({ stdout: "", stderr: "", exitCode: 1 })) {
  const db = openDatabase(":memory:");
  const bus = new CommandBus();
  const profiles = new ProfileService(db);
  const onChanged = vi.fn<(profile: Profile) => void>();
  registerProfileHandlers(bus, profiles, {
    openWindow: () => true,
    consumeReveal: () => null,
    onChanged
  });
  registerCommitIdentityHandlers(bus, db, {
    git,
    reminderEnabled: () => false,
    windowAlive: () => true,
    emitChanged: () => undefined,
    folderSyncEnabled: () => false,
    setFolderSyncEnabled: () => undefined
  });
  return { bus, profiles, onChanged, db };
}

async function replay(start: "seed" | "create" | "legacy", operations: Operation[]): Promise<void> {
  const { bus, profiles, onChanged, db } = fixture();
  try {
    let label: Label = { name: "Personal", mono: "P" };
    let showInMenu = true;
    const seed = { name: label.name, email: "dev@example.com" };
    let profile: Profile;
    if (start === "create") {
      profile = value(await bus.dispatch("profile:create", seed));
    } else {
      profiles.ensureSeed(seed);
      profile = profiles.list()[0]!;
    }
    if (start === "legacy") {
      label = alder;
      // An earlier version saved the new name and left the old initial behind.
      db.prepare("UPDATE profiles SET name = ?, mono = 'P' WHERE id = ?").run(label.name, profile.id);
    }
    const other = value(await bus.dispatch("profile:create", { name: "Side", email: "side@example.com" }));

    const check = async (): Promise<void> => {
      const expected = { ...label, id: profile.id, email: profile.email, showInMenu };
      const checkList = (list: ProfileList, surface: string) => {
        expect(list.activeProfileId, surface).toBe(profile.id);
        expect(list.profiles.find((entry) => entry.id === profile.id), surface).toMatchObject(expected);
        expect(list.profiles.find((entry) => entry.id === other.id), surface).toEqual(other);
      };
      checkList(value(await bus.dispatch("profile:list", undefined)), "profile list");
      const folderLabel = { ...label, profileId: profile.id };
      const report = value(await bus.dispatch("identity:folders", {}));
      expect(report.profiles, "Settings › By folder").toMatchObject([
        folderLabel,
        { profileId: other.id, name: "Side", mono: "S" }
      ]);
      const scoped = value(await bus.dispatch("identity:folders", { profileId: profile.id }));
      expect(scoped.profiles, "profile-scoped folder report").toMatchObject([folderLabel]);
    };

    await check();
    for (const operation of operations) {
      if (operation.kind === "rename") label = operation.label;
      else showInMenu = !showInMenu;
      const result = value(await bus.dispatch("profile:update", {
        profileId: profile.id,
        ...(operation.kind === "rename" ? { name: label.name } : { showInMenu })
      }));
      expect(result, "update reply").toMatchObject({ ...label, id: profile.id, showInMenu });
      expect(onChanged, "open window update").toHaveBeenLastCalledWith(result);
      expect(emitEvent, "profile change broadcast").toHaveBeenLastCalledWith(
        "profile:changed", { activeProfileId: profile.id, profiles: [result, other] }
      );
      await check();
    }
  } finally {
    vi.mocked(emitEvent).mockClear();
    db.close();
  }
}

it("updates the initial when the default profile is renamed", async () => {
  await replay("seed", [{ kind: "rename", label: alder }]);
});

it("reads the current initial from a profile renamed by an earlier version", async () => {
  await replay("legacy", []);
});

it("keeps a non-ASCII initial when a profile is renamed", async () => {
  await replay("create", [{ kind: "rename", label: maple }]);
});

it("keeps profile lists, updates and folder reports in agreement after profile edits", async () => {
  const operation = fc.oneof(
    fc.record({ kind: fc.constant("rename" as const), label: fc.constantFrom(...labels) }),
    fc.constant({ kind: "toggleMenu" as const })
  );
  await fc.assert(fc.asyncProperty(
    fc.constantFrom("seed" as const, "create" as const),
    fc.array(operation, { minLength: 1, maxLength: 8 }),
    replay
  ), { numRuns: Number(process.env["MBT_RUNS"] ?? 30) });
});

async function readAcrossRenames(
  repoCount: number, readers: number, renames: Label[], scoped = false
): Promise<void> {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const worktreePath = "/sample/repo-0-linked";
  let activeRepoProbes = 0;
  let peakRepoProbes = 0;
  const probe = vi.fn<GitExec>(async (args, cwd) => {
    const folderProbe = cwd !== worktreePath && args.includes("--get-regexp");
    if (folderProbe) {
      activeRepoProbes++;
      peakRepoProbes = Math.max(peakRepoProbes, activeRepoProbes);
    }
    await gate;
    if (folderProbe) activeRepoProbes--;
    return args.includes("var")
      ? ok({ stdout: "Example Dev <dev@example.com> 1 +0000\n", stderr: "", exitCode: 0 })
      : ok({ stdout: "", stderr: "", exitCode: 1 });
  });
  const { bus, profiles, db } = fixture(probe);
  try {
    const primary = profiles.create({ name: "Personal", email: "dev@example.com", roots: ["/sample"] });
    const other = profiles.create({ name: "Side", email: "side@example.com", roots: ["/sample/side"] });
    const addRepo = db.prepare("INSERT INTO repos (id, profile_id, name, path) VALUES (?, ?, ?, ?)");
    for (let i = 0; i < repoCount; i++) addRepo.run(`repo-${i}`, primary.id, `repo-${i}`, `/sample/repo-${i}`);
    addRepo.run("side-repo", other.id, "side-repo", "/sample/side/repo");
    db.prepare("INSERT INTO worktrees (id, repo_id, branch, path) VALUES (?, ?, ?, ?)")
      .run("worktree", "repo-0", "main", worktreePath);

    const read = () => bus.dispatch("identity:folders", scoped ? { profileId: other.id } : {});
    const inspect = () => bus.dispatch("identity:inspect", { worktreeId: "worktree" });
    const oldFolders = read();
    const oldInspection = inspect();
    expect(probe).toHaveBeenCalled();

    const reads = [{ label: { name: "Personal", mono: "P" }, folders: [oldFolders], inspection: oldInspection }];
    for (const label of renames) {
      value(await bus.dispatch("profile:update", { profileId: primary.id, name: label.name }));
      reads.push({ label, folders: Array.from({ length: readers }, read), inspection: inspect() });
    }
    release();

    for (const { label, folders, inspection } of reads) {
      for (const report of (await Promise.all(folders)).map(value)) {
        const sibling = {
          profileId: other.id, name: "Side", mono: "S",
          overlaps: [{ profileId: primary.id, profileName: label.name }]
        };
        expect(report.profiles, "profile and overlap labels at the time of the read").toMatchObject(
          scoped ? [sibling] : [{ profileId: primary.id, ...label }, sibling]
        );
      }
      expect(value(await inspection).profile.name, "commit identity popover").toBe(label.name);
    }

    const repoReads = probe.mock.calls.filter(([args]) => args.includes("--show-origin") && args.includes("--get-regexp"));
    // One read per repository in the folder scan, plus one for the commit popover.
    expect(repoReads, "config probes across all labels").toHaveLength(scoped ? 2 : repoCount + 2);
    expect(peakRepoProbes, "concurrent folder repo probes").toBeLessThanOrEqual(6);
  } finally {
    release();
    vi.mocked(emitEvent).mockClear();
    db.close();
  }
}

it("refreshes folder and commit identity labels during an in-flight read", async () => {
  await readAcrossRenames(1, 2, [alder]);
});

it("shares one folder scan across four renames with 24 repositories", async () => {
  await readAcrossRenames(23, 2, labels.slice(0, 4));
});

it("coalesces concurrent identity reads across profile renames", async () => {
  await fc.assert(fc.asyncProperty(
    fc.constantFrom(5, 11, 23, 47),
    fc.integer({ min: 2, max: 8 }),
    fc.uniqueArray(fc.constantFrom(...labels), { minLength: 1, maxLength: 4 }),
    fc.boolean(),
    readAcrossRenames
  ), { numRuns: Number(process.env["MBT_RUNS"] ?? 20) });
});
