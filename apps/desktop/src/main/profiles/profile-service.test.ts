import { afterEach, describe, expect, it } from "vitest";
import { openDatabase, type DB } from "../persistence/db";
import { ProfileService } from "./profile-service";

const databases: DB[] = [];

function service(): ProfileService {
  const db = openDatabase(":memory:");
  databases.push(db);
  return new ProfileService(db);
}

afterEach(() => {
  for (const db of databases.splice(0)) db.close();
});

describe("ProfileService", () => {
  it("a seeded first-run profile has not been through setup", () => {
    const s = service();
    s.ensureSeed({
      name: "Personal",
      email: "",
      kind: "Personal",
      roots: []
    });
    // The whole point of the flag: a fresh install fires the wizard. Existing
    // installs are marked done by the migration, not by this path.
    expect(s.list()[0]?.onboardingCompleted).toBe(false);
  });

  it("completeOnboarding is one-way and survives other writes", () => {
    const s = service();
    s.ensureSeed({
      name: "Personal",
      email: "",
      kind: "Personal",
      roots: []
    });
    const id = s.list()[0]!.id;

    expect(s.completeOnboarding(id)?.onboardingCompleted).toBe(true);
    // Idempotent — Skip after Finish, or a second window finishing, is a no-op.
    expect(s.completeOnboarding(id)?.onboardingCompleted).toBe(true);
    // Nothing else the wizard writes may quietly re-arm it.
    s.setRoots(id, ["/code"]);
    expect(s.get(id)?.onboardingCompleted).toBe(true);
  });

  it("completeOnboarding on an unknown profile reports not-found", () => {
    const s = service();
    expect(s.completeOnboarding("nope")).toBeNull();
  });

  it("ensureSeed creates exactly one default profile and is idempotent", () => {
    const s = service();
    const seed = {
      name: "Default",
      email: "me@example.com",
      kind: "Personal",
      roots: []
    };
    s.ensureSeed(seed);
    s.ensureSeed(seed);
    expect(s.list()).toHaveLength(1);
    expect(s.getActiveId()).not.toBeNull();
  });

  it("seeds a first-run profile that has NOT been onboarded", () => {
    const s = service();
    s.ensureSeed({ name: "Default", email: "me@example.com", roots: [] });
    expect(s.list()[0]?.onboardingCompleted).toBe(false);
  });

  it("seeds an onboarded profile when asked (the E2E seam)", () => {
    const s = service();
    s.ensureSeed(
      { name: "Default", email: "me@example.com", roots: [] },
      { onboardingCompleted: true }
    );
    expect(s.list()[0]?.onboardingCompleted).toBe(true);
  });

  it("a profile created through the UI is not a first run", () => {
    const s = service();
    // The New-profile dialog collects identity and roots, so there is nothing
    // left for the wizard to ask — and its overlay would cover the new window.
    const p = s.create({ name: "Acme", email: "me@acme.dev", roots: ["/x"] });
    expect(p.onboardingCompleted).toBe(true);
  });

  it("does not re-onboard an existing profile that is mid-setup", () => {
    const s = service();
    const seed = { name: "Default", email: "me@example.com", roots: [] };
    s.ensureSeed(seed);
    s.ensureSeed(seed, { onboardingCompleted: true });
    expect(s.list()[0]?.onboardingCompleted).toBe(false);
  });

  it("derives a slug id and monogram and persists email and roots", () => {
    const s = service();
    const p = s.create({ name: "Acme Cloud", email: "n@acme.io", roots: ["/x"] });
    expect(p.id).toBe("acme-cloud");
    expect(p.mono).toBe("A");
    expect(p.email).toBe("n@acme.io");
    expect(p.roots).toEqual(["/x"]);
  });

  it("uniquifies slug ids across duplicate names", () => {
    const s = service();
    const a = s.create({ name: "Work", email: "a@x.com" });
    const b = s.create({ name: "Work", email: "b@x.com" });
    expect(a.id).toBe("work");
    expect(b.id).toBe("work-2");
  });

  it("makes the first profile active; switch changes active and records last-used", () => {
    const s = service();
    const a = s.create({ name: "A", email: "a@x.com" });
    const b = s.create({ name: "B", email: "b@x.com" });
    expect(s.getActiveId()).toBe(a.id);

    const snap = s.switch(b.id);
    expect(snap.activeProfileId).toBe(b.id);
    expect(s.get(b.id)?.lastUsedAt).toBeTruthy();
  });

  it("keeps per-profile commit email distinct and does not bleed across profiles", () => {
    const s = service();
    const a = s.create({ name: "A", email: "a@x.com" });
    const b = s.create({ name: "B", email: "b@x.com" });
    expect(s.get(a.id)?.email).toBe("a@x.com");
    expect(s.get(b.id)?.email).toBe("b@x.com");
  });

  it("persists a fixed theme and clears it back to app inheritance", () => {
    const s = service();
    const profile = s.create({
      name: "Light workspace",
      email: "light@example.com",
      theme: "light"
    });
    expect(profile.theme).toBe("light");

    expect(s.update({ profileId: profile.id, theme: "dark" })?.theme).toBe(
      "dark"
    );
    expect(s.update({ profileId: profile.id, theme: null })?.theme).toBeUndefined();
  });

  it("keeps existing profiles on app theme inheritance", () => {
    const s = service();
    const profile = s.create({ name: "Inherited", email: "i@example.com" });
    expect(profile.theme).toBeUndefined();
  });

  it("requires an exact current name and protects the final profile", () => {
    const s = service();
    const only = s.create({ name: "Personal", email: "me@example.com" });

    const mismatched = s.delete({
      profileId: only.id,
      expectedName: "personal"
    });
    expect(mismatched.ok).toBe(false);
    if (!mismatched.ok) expect(mismatched.error.code).toBe("confirmation_mismatch");

    const final = s.delete({ profileId: only.id, expectedName: only.name });
    expect(final.ok).toBe(false);
    if (!final.ok) expect(final.error.code).toBe("last_profile");
    expect(s.snapshot()).toEqual({
      activeProfileId: only.id,
      profiles: [only]
    });
  });

  it("chooses the next ordered profile, or the previous one at the end", () => {
    const s = service();
    const a = s.create({ name: "A", email: "a@example.com" });
    const b = s.create({ name: "B", email: "b@example.com" });
    const c = s.create({ name: "C", email: "c@example.com" });

    s.switch(b.id);
    const middle = s.delete({ profileId: b.id, expectedName: b.name });
    expect(middle.ok).toBe(true);
    if (!middle.ok) return;
    expect(middle.value.activeProfileId).toBe(c.id);

    s.switch(c.id);
    const end = s.delete({ profileId: c.id, expectedName: c.name });
    expect(end.ok).toBe(true);
    if (!end.ok) return;
    expect(end.value.activeProfileId).toBe(a.id);
  });

  it("repairs a missing active-profile selection without reseeding", () => {
    const db = openDatabase(":memory:");
    databases.push(db);
    const s = new ProfileService(db);
    const profile = s.create({ name: "Existing", email: "x@example.com" });
    db.prepare("DELETE FROM app_meta WHERE key = 'active_profile_id'").run();

    s.ensureSeed({ name: "Default", email: "default@example.com" });

    expect(s.list()).toHaveLength(1);
    expect(s.getActiveId()).toBe(profile.id);
  });

  it("lists new profiles at the bottom and keeps the order it is given", () => {
    const s = service();
    const a = s.create({ name: "Alpha", email: "a@example.com" });
    const b = s.create({ name: "Bravo", email: "b@example.com" });
    const c = s.create({ name: "Charlie", email: "c@example.com" });
    expect(s.list().map((p) => p.id)).toEqual([a.id, b.id, c.id]);

    const reordered = s.reorder([c.id, a.id, b.id]);
    expect(reordered.ok).toBe(true);
    expect(s.list().map((p) => p.id)).toEqual([c.id, a.id, b.id]);

    // A profile created after a reorder still lands at the bottom.
    const d = s.create({ name: "Delta", email: "d@example.com" });
    expect(s.list().map((p) => p.id)).toEqual([c.id, a.id, b.id, d.id]);
  });

  it("refuses an order that does not name every profile exactly once", () => {
    const s = service();
    const a = s.create({ name: "Alpha", email: "a@example.com" });
    const b = s.create({ name: "Bravo", email: "b@example.com" });
    for (const stale of [[a.id], [a.id, a.id], [a.id, b.id, "gone"], [b.id, "gone"]]) {
      const result = s.reorder(stale);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error.code).toBe("profile_order_stale");
    }
    expect(s.list().map((p) => p.id)).toEqual([a.id, b.id]);
  });

  it("shows profiles in the menu by default and persists hiding one", () => {
    const s = service();
    const a = s.create({ name: "Alpha", email: "a@example.com" });
    expect(a.showInMenu).toBe(true);

    expect(s.update({ profileId: a.id, showInMenu: false })?.showInMenu).toBe(false);
    // Other edits leave the menu flag alone.
    expect(s.update({ profileId: a.id, name: "Alpha 2" })?.showInMenu).toBe(false);
    expect(s.update({ profileId: a.id, showInMenu: true })?.showInMenu).toBe(true);
  });

  it("judges only the folders a save adds against other profiles' folders", () => {
    const s = service();
    const work = s.create({ name: "Work", email: "w@example.com", roots: ["/home/rowan/Work"] });
    const personal = s.create({ name: "Personal", email: "p@example.com", roots: ["/home/rowan/Work/oss"] });
    // Already saved before the rule: re-saving it is not a new overlap.
    expect(s.addedRootOverlaps(personal.id, ["/home/rowan/Work/oss", "/home/rowan/Code"])).toEqual([]);
    expect(s.addedRootOverlaps(personal.id, ["/home/rowan/Work/site"])).toEqual([
      expect.objectContaining({ root: "/home/rowan/Work/site", profileId: work.id, relation: "inside" })
    ]);
    expect(s.addedRootOverlaps(work.id, ["/home/rowan/Work", "/home/rowan"])[0]?.relation).toBe("contains");
  });
});

describe("ProfileService › avatar", () => {
  it("keeps a chosen avatar, returns to automatic on null, and ignores a malformed one", () => {
    const db = openDatabase(":memory:");
    databases.push(db);
    const s = new ProfileService(db);
    const work = s.create({ name: "Work", email: "me@acme.dev", roots: [], avatar: { kind: "monogram" } });
    const home = s.create({ name: "Home", email: "me@gmail.com", roots: [] });
    expect(work.avatar).toEqual({ kind: "monogram" });
    expect(home.avatar).toBeUndefined();

    const chosen = { kind: "domain-icon", iconId: "0123456789abcdef01234567" } as const;
    expect(s.update({ profileId: home.id, avatar: chosen })?.avatar).toEqual(chosen);
    // One profile's choice is not another's.
    expect(s.get(work.id)?.avatar).toEqual({ kind: "monogram" });
    expect(s.update({ profileId: home.id, name: "Home 2" })?.avatar).toEqual(chosen);
    expect(s.update({ profileId: home.id, avatar: null })?.avatar).toBeUndefined();

    db.prepare("UPDATE profiles SET avatar = ? WHERE id = ?").run('{"kind":"url","src":"https://x"}', work.id);
    expect(s.get(work.id)?.avatar).toBeUndefined();
  });
});
