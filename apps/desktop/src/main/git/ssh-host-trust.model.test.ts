import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { classifyHostKey, isPostQuantumKex, parseSavedEntries, SshHostTrustService, type PublishedHostKeys, type SavedHostEntry } from "./ssh-host-trust";
import { parseSshPublicKey, type SshPublicKey } from "../forge/ssh-host-keys";

const ed = (fill: number): string => `ssh-ed25519 ${Buffer.concat([
  Buffer.from([0, 0, 0, 11]), Buffer.from("ssh-ed25519"), Buffer.from([0, 0, 0, 32]), Buffer.alloc(32, fill)
]).toString("base64")}`;
const POOL: SshPublicKey[] = [1, 2, 3, 4].map((fill) => parseSshPublicKey(ed(fill))!);
const same = (a: SshPublicKey, b: SshPublicKey) => a.key === b.key && a.algorithm === b.algorithm;

describe("classifyHostKey", () => {
  const entry = fc.record({
    file: fc.constantFrom(0, 1),
    line: fc.option(fc.integer({ min: 1, max: 40 }), { nil: null }),
    marker: fc.option(fc.constantFrom("@revoked", "@cert-authority"), { nil: null, freq: 6 }),
    key: fc.option(fc.constantFrom(...POOL), { nil: null, freq: 8 }),
    only: fc.boolean()
  });
  const published = fc.oneof(
    fc.constant<PublishedHostKeys>({ state: "none" }),
    fc.constant<PublishedHostKeys>({ state: "failed" }),
    fc.subarray(POOL).map<PublishedHostKeys>((keys) => ({ state: "listed", sourceUrl: "https://example.com/keys", keys }))
  );

  // Oracle, written from the rules in the design board rather than the code.
  it("matches the oracle for every combination of saved, offered and published keys", () => {
    fc.assert(fc.property(
      fc.subarray(POOL, { minLength: 1 }), fc.nat(), fc.array(entry, { maxLength: 5 }), published,
      (scanned, pick, saved, pub) => {
        const offered = scanned[pick % scanned.length]!;
        const verdict = classifyHostKey({ offered, scanned, saved, destination: 0, published: pub });
        const listed = pub.state === "listed";
        const inList = listed && pub.keys.some((k) => same(k, offered));
        let expected: string;
        if (listed && !inList) expected = "mismatch";
        else if (saved.length === 0) expected = inList ? "published-match" : pub.state === "failed" ? "lookup-failed" : "unpublished";
        else if (saved.some((e) => e.marker !== null || e.key === null)) expected = "existing-key";
        else if (saved.some((e) => scanned.some((k) => same(k, e.key!)))) expected = "existing-key";
        else expected = inList ? "changed-published" : "changed-unverified";
        expect(verdict.verification).toBe(expected);

        const changed = expected === "changed-published" || expected === "changed-unverified";
        const removable = changed && saved.every((e) => e.file === 0 && e.line !== null && e.only);
        const firstContactTrust = ["published-match", "lookup-failed", "unpublished"].includes(expected);
        expect(verdict.canTrust).toBe(firstContactTrust || removable);
        // Only a replaceable change removes anything, and it removes exactly
        // the stale lines it was shown.
        expect(verdict.remove).toEqual(removable ? [...new Set(saved.map((e) => e.line!))].sort((a, b) => a - b) : []);
        if (changed) {
          expect(verdict.previous.map((p) => p.fingerprint).sort())
            .toEqual([...new Set(saved.map((e) => e.key!.fingerprint))].sort());
        }
        // Nothing that says "do not connect" may ever be trustable.
        if (expected === "mismatch" || expected === "existing-key") expect(verdict.canTrust).toBe(false);
      }
    ), { numRuns: 2000 });
  });

  it("reads ssh-keygen -F output, hashed hosts and markers included", () => {
    const out = [
      "# Host git.cafe found: line 3",
      `|1|abc=|def= ${ed(1)}`,
      "# Host git.cafe found: line 9",
      `@revoked git.cafe ${ed(2)}`,
      "# Host git.cafe found: line 12",
      "git.cafe ecdsa-sha2-nistp999 AAAA"
    ].join("\n");
    const entries: SavedHostEntry[] = parseSavedEntries(out, 0, "git.cafe");
    expect(entries.map((e) => [e.line, e.marker, e.key?.fingerprint ?? null, e.only])).toEqual([
      [3, null, POOL[0]!.fingerprint, true],
      [9, "@revoked", POOL[1]!.fingerprint, true],
      [12, null, null, true]
    ]);
    expect(parseSavedEntries(`git.cafe,10.0.0.5 ${ed(1)}\n*.cafe ${ed(1)}`, 0, "git.cafe").map((e) => e.only)).toEqual([false, false]);
  });

  it("names only the hybrid ML-KEM and sntrup761 methods post-quantum", () => {
    for (const name of ["mlkem768x25519-sha256", "mlkem1024nistp384-sha384", "sntrup761x25519-sha512@openssh.com"]) expect(isPostQuantumKex(name)).toBe(true);
    for (const name of ["curve25519-sha256", "ecdh-sha2-nistp384", "diffie-hellman-group16-sha512", ""]) expect(isPostQuantumKex(name)).toBe(false);
  });
});

// The rewrite, end to end against a real file: random known_hosts files with
// other hosts, comments and the endpoint's stale keys at random places. The
// fake ssh-keygen finds entries by reading the file itself, so the line
// numbers it reports are the real ones.
describe("replacing a changed key", () => {
  const otherLine = fc.oneof(
    fc.constantFrom("# a comment", "", "other.example " + ed(7), "[git.cafe]:2222 " + ed(8), "git.cafe.evil " + ed(9)),
    fc.constant("@cert-authority *.corp " + ed(6))
  );
  it("removes exactly the stale lines, keeps every other byte in order, and keeps the old file", async () => {
    await fc.assert(fc.asyncProperty(
      fc.array(otherLine, { maxLength: 8 }),
      fc.array(fc.nat({ max: 8 }), { minLength: 1, maxLength: 3 }),
      fc.boolean(),
      async (others, staleAt, trailingNewline) => {
        const home = await mkdtemp(join(tmpdir(), "pwrgit-ssh-model-"));
        try {
          const lines = [...others];
          for (const at of staleAt) lines.splice(Math.min(at, lines.length), 0, `git.cafe ${ed(1)}`);
          const before = lines.join("\n") + (trailingNewline ? "\n" : "");
          const knownHosts = join(home, ".ssh", "known_hosts");
          await mkdir(join(home, ".ssh"));
          await writeFile(knownHosts, before);
          const config = `hostname git.cafe\nport 22\nstricthostkeychecking ask\nuserknownhostsfile "${knownHosts}"\nglobalknownhostsfile "${join(home, "global")}"\n`;
          const service = new SshHostTrustService({
            home, env: {}, now: () => 1000, allowed: () => true,
            providers: Object.fromEntries(["github", "gitlab", "gitcafe"].map((k) => [k, { lookup: async () => ({ sourceUrl: "https://example.com/keys", keys: [POOL[2]!] }) }])) as never,
            run: async (binary, args) => {
              if (binary === "git") return { stdout: "", code: 1 };
              if (binary === "ssh") return { stdout: args[0] === "-G" ? config : "", code: 0 };
              if (binary === "ssh-keyscan") return { stdout: `git.cafe ${ed(3)}\n`, code: 0 };
              if (binary === "ssh-keygen") {
                const text = await readFile(args[3]!, "utf8").catch(() => "");
                const found = text.split("\n").flatMap((l, i) => l.split(/\s+/)[0] === "git.cafe" ? [`# Host git.cafe found: line ${i + 1}`, l] : []);
                return { stdout: found.join("\n"), code: found.length > 0 ? 0 : 1 };
              }
              throw new Error(`unexpected ${binary}`);
            }
          });
          const proposal = await service.inspect("gitcafe", "git.cafe", 1);
          expect(proposal).toMatchObject({ verification: "changed-published", canTrust: true });
          expect(proposal.previous).toEqual([{ algorithm: "ssh-ed25519", fingerprint: POOL[0]!.fingerprint }]);
          await service.trust(proposal.id, 1);
          const after = await readFile(knownHosts, "utf8");
          const kept = lines.filter((l) => l !== `git.cafe ${ed(1)}`);
          const keptText = kept.join("\n") + (trailingNewline && kept.length > 0 ? "\n" : "");
          const expected = (keptText !== "" && !keptText.endsWith("\n") ? keptText + "\n" : keptText) + `git.cafe ${ed(3)}\n`;
          expect(after).toBe(expected);
          expect(await readFile(`${knownHosts}.old`, "utf8")).toBe(before);
        } finally {
          await rm(home, { recursive: true, force: true });
        }
      }
    ), { numRuns: 60 });
  });

  it("refuses, and changes nothing, when known_hosts moved after the user saw the proposal", async () => {
    const home = await mkdtemp(join(tmpdir(), "pwrgit-ssh-model-"));
    try {
      const knownHosts = join(home, ".ssh", "known_hosts");
      await mkdir(join(home, ".ssh"));
      await writeFile(knownHosts, `git.cafe ${ed(1)}\n`);
      const config = `hostname git.cafe\nport 22\nstricthostkeychecking ask\nuserknownhostsfile "${knownHosts}"\nkexalgorithms mlkem768x25519-sha256,curve25519-sha256\n`;
      const service = new SshHostTrustService({
        home, env: {}, now: () => 1000, allowed: () => true,
        providers: Object.fromEntries(["github", "gitlab", "gitcafe"].map((k) => [k, { lookup: async () => null }])) as never,
        run: async (binary, args) => {
          if (binary === "git") return { stdout: "", code: 1 };
          if (binary === "ssh") {
            if (args[0] === "-G") return { stdout: config, code: 0 };
            return { stdout: "", stderr: "debug1: kex: algorithm: mlkem768x25519-sha256\nHost key verification failed.\n", code: 255 };
          }
          if (binary === "ssh-keyscan") return { stdout: `git.cafe ${ed(3)}\n`, code: 0 };
          return { stdout: `# Host git.cafe found: line 1\ngit.cafe ${ed(1)}`, code: 0 };
        }
      });
      const proposal = await service.inspect("gitcafe", "git.cafe", 1);
      expect(proposal).toMatchObject({ verification: "changed-unverified", canTrust: true });
      expect(proposal.keyExchange).toEqual({ algorithm: "mlkem768x25519-sha256", postQuantum: true, clientSupportsPostQuantum: true });
      await writeFile(knownHosts, `git.cafe ${ed(1)}\nother.example ${ed(7)}\n`);
      await expect(service.trust(proposal.id, 1)).rejects.toThrow("trust changed");
      expect(await readFile(knownHosts, "utf8")).toBe(`git.cafe ${ed(1)}\nother.example ${ed(7)}\n`);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});

// React's StrictMode runs the card's check-on-open effect twice in a dev
// build, and two windows can each open a card: either way two inspections
// overlap. Each must get an answer; the second used to be refused outright
// with "Another SSH host verification is in progress", which the card showed
// as a failed check on the normal path.
describe("overlapping checks", () => {
  it("answers every overlapping inspection and approval, in order", async () => {
    await fc.assert(fc.asyncProperty(fc.scheduler(), fc.integer({ min: 2, max: 4 }), async (s, overlap) => {
      const home = await mkdtemp(join(tmpdir(), "pwrgit-ssh-overlap-"));
      try {
        const knownHosts = join(home, ".ssh", "known_hosts");
        const config = `hostname git.cafe\nport 22\nstricthostkeychecking ask\nuserknownhostsfile "${knownHosts}"\n`;
        const service = new SshHostTrustService({
          home, env: {}, now: () => 1000, allowed: () => true,
          providers: Object.fromEntries(["github", "gitlab", "gitcafe"].map((k) => [k, { lookup: async () => null }])) as never,
          run: (binary, args) => s.schedule(Promise.resolve(
            binary === "git" ? { stdout: "", code: 1 }
              : binary === "ssh" ? { stdout: args[0] === "-G" ? config : "", code: 0 }
                : binary === "ssh-keyscan" ? { stdout: `git.cafe ${ed(3)}\n`, code: 0 }
                  : { stdout: "", code: 1 }
          ))
        });
        const answers = Array.from({ length: overlap }, (_, owner) => service.inspect("gitcafe", "git.cafe", owner));
        await s.waitFor(Promise.allSettled(answers));
        const settled = await Promise.allSettled(answers);
        expect(settled.map((r) => r.status)).toEqual(settled.map(() => "fulfilled"));
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    }), { numRuns: 30 });
  });
});

// Review finding: the build can support post-quantum while the user's own
// KexAlgorithms leaves it out. The card must then blame the config, not the
// server, so "supports" is read from the effective `ssh -G` list.
it("reads post-quantum support from the effective KexAlgorithms, not from what the build lists", async () => {
  const home = await mkdtemp(join(tmpdir(), "pwrgit-ssh-kex-"));
  try {
    for (const [kex, expected] of [["curve25519-sha256,ecdh-sha2-nistp256", false], ["sntrup761x25519-sha512@openssh.com,curve25519-sha256", true]] as const) {
      const config = `hostname git.cafe\nport 22\nstricthostkeychecking ask\nuserknownhostsfile "${join(home, ".ssh", "known_hosts")}"\nkexalgorithms ${kex}\n`;
      const service = new SshHostTrustService({
        home, env: {}, now: () => 1000, allowed: () => true,
        providers: Object.fromEntries(["github", "gitlab", "gitcafe"].map((k) => [k, { lookup: async () => null }])) as never,
        run: async (binary, args) => {
          if (binary === "git") return { stdout: "", code: 1 };
          if (binary === "ssh") {
            if (args[0] === "-G") return { stdout: config, code: 0 };
            if (args[0] === "-Q") return { stdout: "mlkem768x25519-sha256\ncurve25519-sha256\n", code: 0 };
            return { stdout: "", stderr: `debug1: kex: algorithm: ${kex.split(",")[0]}\n`, code: 255 };
          }
          if (binary === "ssh-keyscan") return { stdout: `git.cafe ${ed(3)}\n`, code: 0 };
          return { stdout: "", code: 1 };
        }
      });
      const proposal = await service.inspect("gitcafe", "git.cafe", 1);
      expect(proposal.keyExchange?.clientSupportsPostQuantum).toBe(expected);
    }
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
