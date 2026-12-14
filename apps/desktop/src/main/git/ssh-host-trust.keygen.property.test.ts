import { execFile, execFileSync } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { SshHostTrustService } from "./ssh-host-trust";
import { parseSshPublicKey } from "../forge/ssh-host-keys";

/*
 * The promise: replacing a changed key for git.cafe changes what SSH trusts
 * for git.cafe and for nothing else. The oracle is OpenSSH itself: real
 * `ssh-keygen -F <host>` before and after, for the target and for every other
 * host the file can name (a second name on the same line, a wildcard's other
 * matches, unrelated hosts). Only `ssh-keygen` runs for real; the scan, the
 * config and the published list are fixed inputs.
 */

const hasKeygen = (() => {
  try { execFileSync("ssh-keygen", ["-?"], { stdio: "ignore" }); return true; } catch (error) {
    return (error as { status?: number }).status !== undefined && (error as { code?: string }).code !== "ENOENT";
  }
})();

const ed = (fill: number): string => `ssh-ed25519 ${Buffer.concat([
  Buffer.from([0, 0, 0, 11]), Buffer.from("ssh-ed25519"), Buffer.from([0, 0, 0, 32]), Buffer.alloc(32, fill)
]).toString("base64")}`;
const STALE = ed(1);
const NEW = ed(3);
const HOSTS = ["git.cafe", "10.0.0.5", "other.example", "x.cafe"];

/** OpenSSH's hashed host form, `|1|salt|HMAC-SHA1(salt, host)`. */
const hashed = (host: string): string => {
  const salt = randomBytes(20);
  return `|1|${salt.toString("base64")}|${createHmac("sha1", salt).update(host).digest("base64")}`;
};

type Line =
  | { kind: "stale" } | { kind: "stale-hashed" } | { kind: "stale-multi" } | { kind: "stale-wildcard" }
  | { kind: "other" } | { kind: "comment" };
const render = (line: Line): string => {
  switch (line.kind) {
    case "stale": return `git.cafe ${STALE}`;
    case "stale-hashed": return `${hashed("git.cafe")} ${STALE}`;
    case "stale-multi": return `git.cafe,10.0.0.5 ${STALE}`;
    case "stale-wildcard": return `*.cafe ${STALE}`;
    case "other": return `other.example ${ed(7)}`;
    case "comment": return "# kept as written";
  }
};

const run = (args: string[]): Promise<{ stdout: string; code: number }> => new Promise((resolve) => {
  execFile("ssh-keygen", args, (error, stdout) => resolve({ stdout, code: error ? Number(error.code ?? 1) : 0 }));
});
async function trusted(file: string, host: string): Promise<string[]> {
  const found = await run(["-F", host, "-f", file]);
  return found.stdout.split("\n").filter((l) => l.trim() !== "" && !l.startsWith("#"))
    .map((l) => l.trim().split(/\s+/).slice(-2).join(" ")).sort();
}

async function replay(lines: Line[]): Promise<void> {
  const home = await mkdtemp(join(tmpdir(), "pwrgit-ssh-keygen-"));
  try {
    const knownHosts = join(home, ".ssh", "known_hosts");
    await mkdir(join(home, ".ssh"));
    const before = lines.map(render).join("\n") + "\n";
    await writeFile(knownHosts, before);
    const config = `hostname git.cafe\nport 22\nstricthostkeychecking ask\nuserknownhostsfile "${knownHosts}"\n`;
    const service = new SshHostTrustService({
      home, env: {}, now: () => 1000, allowed: () => true,
      providers: Object.fromEntries(["github", "gitlab", "gitcafe"].map((k) => [k, {
        lookup: async () => ({ sourceUrl: "https://example.com/keys", keys: [parseSshPublicKey(NEW)!] })
      }])) as never,
      run: async (binary, args) => {
        if (binary === "git") return { stdout: "", code: 1 };
        if (binary === "ssh") return { stdout: args[0] === "-G" ? config : "", code: 0 };
        if (binary === "ssh-keyscan") return { stdout: `git.cafe ${NEW}\n`, code: 0 };
        return run(args);
      }
    });
    const others = await Promise.all(HOSTS.slice(1).map((host) => trusted(knownHosts, host)));
    const proposal = await service.inspect("gitcafe", "git.cafe", 1);
    if (!proposal.canTrust) {
      // Refusing is always allowed; it must leave the file alone.
      await expect(service.trust(proposal.id, 1)).rejects.toThrow();
      expect(await readFile(knownHosts, "utf8")).toBe(before);
      return;
    }
    expect(proposal.verification).toBe("changed-published");
    await service.trust(proposal.id, 1);
    expect(await trusted(knownHosts, "git.cafe")).toEqual([NEW]);
    for (const [i, host] of HOSTS.slice(1).entries()) {
      expect({ host, keys: await trusted(knownHosts, host) }).toEqual({ host, keys: others[i] });
    }
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

describe.skipIf(!hasKeygen)("replacing a changed key, judged by ssh-keygen", () => {
  const line = fc.constantFrom<Line>(
    { kind: "stale" }, { kind: "stale-hashed" }, { kind: "stale-multi" }, { kind: "stale-wildcard" },
    { kind: "other" }, { kind: "comment" }
  );
  it("changes what SSH trusts for the endpoint and for no other host", async () => {
    await fc.assert(fc.asyncProperty(
      fc.array(line, { minLength: 1, maxLength: 6 }).filter((ls) => ls.some((l) => l.kind.startsWith("stale"))),
      replay
    ), { numRuns: Number(process.env.MBT_RUNS ?? 40) });
  });

  // Shrunk counterexamples, pinned.
  it("never drops trust for a second host named on the same line", async () => {
    await replay([{ kind: "stale-multi" }]);
  });
  it("never drops trust for the other hosts a wildcard line covers", async () => {
    await replay([{ kind: "stale-wildcard" }]);
  });
  it("replaces a hashed entry", async () => {
    await replay([{ kind: "comment" }, { kind: "stale-hashed" }, { kind: "other" }]);
  });
});
