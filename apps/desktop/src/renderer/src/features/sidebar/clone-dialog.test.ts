import { describe, expect, it } from "vitest";
import fc from "fast-check";
import type { CloneDestination, CloneRepository } from "@pwrgit/shared";
import {
  cloneDestinationLabel,
  cloneDestinationSelectionIndex,
  cloneRepositoryAtSelection,
  exactRepository,
  filterCloneDestinations,
  localRepositoryPath,
  moveCloneSelection,
  rankCloneRepositories,
  sshHostCardStance,
  sshHostVerificationCommand,
  unverifiedCloneRepository
} from "./clone-dialog";

const repositories: CloneRepository[] = [
  {
    name: "billing-service",
    owner: "pwrdrvr",
    nameWithOwner: "pwrdrvr/billing-service",
    description: "Payments API",
    visibility: "private",
    host: "github",
    hostname: "github.com",
    sshUrl: "git@github.com:pwrdrvr/billing-service.git",
    httpsUrl: "https://github.com/pwrdrvr/billing-service",
    localPaths: []
  },
  {
    name: "x-code-clone",
    owner: "huntharo",
    nameWithOwner: "huntharo/x-code-clone",
    visibility: "public",
    host: "github",
    hostname: "github.com",
    sshUrl: "git@github.com:huntharo/x-code-clone.git",
    httpsUrl: "https://github.com/huntharo/x-code-clone",
    localPaths: []
  }
];

const destinations: CloneDestination[] = [
  {
    path: "/projects/pwrdrvr",
    root: "/projects/pwrdrvr",
    relativePath: "",
    repoCount: 10
  },
  {
    path: "/projects/pwrdrvr/services",
    root: "/projects/pwrdrvr",
    relativePath: "services",
    repoCount: 6,
    lastUsedAt: "2026-08-04 12:00:00"
  }
];

describe("clone dialog filtering", () => {
  it("ranks the typed name to the top without dropping the other rows", () => {
    // Ranking, not filtering: the forge did the matching and can hit a
    // description or a topic this scoring knows nothing about, so a row it
    // returned must never disappear here.
    const ranked = rankCloneRepositories(repositories, "billing-service");
    expect(ranked[0]?.name).toBe("billing-service");
    expect(ranked).toHaveLength(repositories.length);

    expect(rankCloneRepositories(repositories, "x-code")[0]?.name).toBe(
      "x-code-clone"
    );
    expect(
      rankCloneRepositories(repositories, "huntharo/x-code-clone")[0]?.name
    ).toBe("x-code-clone");
  });

  it("matches a nested destination from a short prefix", () => {
    expect(filterCloneDestinations(destinations, "serv")).toEqual([
      destinations[1]
    ]);
    expect(cloneDestinationLabel(destinations[1]!)).toBe("pwrdrvr/services/");
  });

  it("preserves the highlighted destination when progressive results reorder", () => {
    const selectedPath = destinations[1]!.path;
    const reordered = [destinations[1]!, destinations[0]!];

    const selection = cloneDestinationSelectionIndex(reordered, selectedPath);

    expect(selection).toBe(0);
    expect(reordered[selection]?.path).toBe(selectedPath);
  });

  it.each([
    ["huntharo/x-code-clone", "huntharo/x-code-clone"],
    ["git@github.com:huntharo/x-code-clone.git", "huntharo/x-code-clone"],
    [
      "ssh://git@github.com/huntharo/x-code-clone.git",
      "huntharo/x-code-clone"
    ],
    [
      "https://github.com/huntharo/x-code-clone.git",
      "huntharo/x-code-clone"
    ],
    ["gh repo clone huntharo/x-code-clone", "huntharo/x-code-clone"],
    [
      "gh repo clone git@github.com:huntharo/x-code-clone.git",
      "huntharo/x-code-clone"
    ],
    [
      "gh repo clone https://github.com/huntharo/x-code-clone.git",
      "huntharo/x-code-clone"
    ]
  ])("parses an exact GitHub repository from %s", (input, expected) => {
    expect(exactRepository(input)?.nameWithOwner).toBe(expected);
    expect(exactRepository(input)?.host).toBe("github");
  });

  it.each([
    "huntharo/",
    "x-code-clone",
    "https://github.com/huntharo/x-code-clone/issues",
    "git clone https://github.com/huntharo/x-code-clone.git",
    "gh repo clone huntharo/x-code-clone ./destination"
  ])("does not treat %s as an exact repository", (input) => {
    expect(exactRepository(input)).toBeNull();
  });

  it("reads the forge out of a URL rather than assuming GitHub", () => {
    expect(exactRepository("https://gitlab.com/huntharo/x-code-clone")).toEqual({
      host: "gitlab",
      hostname: "gitlab.com",
      nameWithOwner: "huntharo/x-code-clone"
    });
  });

  it("places a self-managed instance from the host list, not its name", () => {
    // `gitlab.*` was once read as GitLab here on the strength of the name.
    // Main never agreed — it enumerates hosts from `gh`/`glab` sign-ins and
    // from what the user added in Settings → Forges — so a host nobody was
    // signed in to got a GitLab clone URL from this dialog while the settings
    // pane showed no row for it. The list now arrives over `forge:hosts`
    // (`useForgeHostMap`), and it is the only thing that places the host.
    const url = "git@gitlab.acme.io:acme/platform/billing.git";
    expect(exactRepository(url)).toEqual({
      host: "other",
      hostname: "gitlab.acme.io",
      nameWithOwner: "acme/platform/billing"
    });
    expect(
      exactRepository(url, "github", { "gitlab.acme.io": "gitlab" })
    ).toEqual({
      host: "gitlab",
      hostname: "gitlab.acme.io",
      nameWithOwner: "acme/platform/billing"
    });
  });

  it("keeps a self-managed hostname on an unverified placeholder", () => {
    // The placeholder's clone URLs are what the user actually runs when the
    // CLI cannot confirm the repo. It takes the already-resolved repository
    // rather than the raw text precisely so this cannot be rebuilt from a bare
    // slug — which resolves to the forge's SaaS hostname and would hand the
    // user gitlab.com's repository of that name.
    expect(
      unverifiedCloneRepository(
        exactRepository("git@gitlab.acme.io:acme/platform/billing.git", "gitlab", {
          "gitlab.acme.io": "gitlab"
        })
      )
    ).toMatchObject({
      host: "gitlab",
      hostname: "gitlab.acme.io",
      sshUrl: "git@gitlab.acme.io:acme/platform/billing.git",
      httpsUrl: "https://gitlab.acme.io/acme/platform/billing.git"
    });
  });

  it("lets the CLI in a pasted command name the forge", () => {
    expect(exactRepository("glab repo clone acme/api")?.host).toBe("gitlab");
    expect(exactRepository("gh repo clone acme/api")?.host).toBe("github");
  });

  it("falls back to the dialog's host for a bare owner/name", () => {
    // The same slug exists on both forges, so a bare path cannot name one —
    // the host toggle decides, and it must not silently default to GitHub
    // when the user has switched it.
    expect(exactRepository("acme/api", "gitlab")).toEqual({
      host: "gitlab",
      hostname: "gitlab.com",
      nameWithOwner: "acme/api"
    });
    expect(exactRepository("acme/api")?.host).toBe("github");
  });

  it("accepts a GitLab subgroup path", () => {
    expect(exactRepository("acme/platform/team/api", "gitlab")).toMatchObject({
      nameWithOwner: "acme/platform/team/api"
    });
  });

  it.each([
    "~/pwrdrvr/test-repo",
    "/Users/huntharo/pwrdrvr/test-repo",
    "C:\\Users\\huntharo\\test-repo",
    "\\\\server\\repos\\test-repo"
  ])("recognizes %s as a local repository path", (input) => {
    expect(localRepositoryPath(input)).toBe(input);
    expect(exactRepository(input)).toBeNull();
  });

  it("recognizes every exact input form as one repository", () => {
    expect(
      [
        "huntharo/x-code-clone",
        "git@github.com:huntharo/x-code-clone.git",
        "ssh://git@github.com/huntharo/x-code-clone.git",
        "https://github.com/huntharo/x-code-clone",
        "gh repo clone huntharo/x-code-clone"
      ].map((input) => exactRepository(input))
    ).toEqual(
      Array.from({ length: 5 }, () => ({
        host: "github",
        hostname: "github.com",
        nameWithOwner: "huntharo/x-code-clone"
      }))
    );
  });

  it("builds direct clone metadata without a forge CLI lookup", () => {
    expect(
      unverifiedCloneRepository(exactRepository("huntharo/x-code-clone"))
    ).toEqual({
      name: "x-code-clone",
      owner: "huntharo",
      nameWithOwner: "huntharo/x-code-clone",
      description: "Not verified — clone with SSH or HTTPS",
      // Not `public`: nothing confirmed this repository, and guessing the
      // permissive answer is exactly what the third state exists to prevent.
      visibility: "unknown",
      host: "github",
      hostname: "github.com",
      sshUrl: "git@github.com:huntharo/x-code-clone.git",
      httpsUrl: "https://github.com/huntharo/x-code-clone.git",
      localPaths: []
    });
  });

  it("builds unverified metadata against the chosen forge", () => {
    expect(
      unverifiedCloneRepository(exactRepository("acme/api", "gitlab"))
    ).toMatchObject({
      host: "gitlab",
      hostname: "gitlab.com",
      sshUrl: "git@gitlab.com:acme/api.git",
      httpsUrl: "https://gitlab.com/acme/api.git"
    });
  });

  it("keeps keyboard selection valid when results are empty", () => {
    expect(moveCloneSelection(0, 1, 0)).toBe(0);
    expect(moveCloneSelection(0, 1, 2)).toBe(1);
    expect(moveCloneSelection(1, 1, 2)).toBe(1);
    expect(moveCloneSelection(0, -1, 2)).toBe(0);
  });

  it("falls back to the first result when a refined search makes the selection stale", () => {
    expect(cloneRepositoryAtSelection([repositories[0]!], 1)).toBe(
      repositories[0]
    );
  });
});

describe("unverifiedCloneRepository", () => {
  it("is null for input that names no repository", () => {
    // The dialog hands it whatever `exactRepository` produced, which is null
    // for a local path or junk — the placeholder must not invent a slug.
    expect(unverifiedCloneRepository(null)).toBeNull();
    expect(unverifiedCloneRepository(exactRepository("not a repo"))).toBeNull();
  });
});


describe("SSH host verification recovery", () => {
  it("offers an interactive handshake for the selected SSH host", () => {
    expect(sshHostVerificationCommand("Host key verification failed.", "git@git.cafe:sample/demo.git"))
      .toBe("ssh -T -o StrictHostKeyChecking=ask -- 'git@git.cafe'");
    expect(sshHostVerificationCommand("REMOTE HOST IDENTIFICATION HAS CHANGED", "ssh://deploy@cafe.example:2222/sample/demo.git"))
      .toBe("ssh -T -o StrictHostKeyChecking=ask -p 2222 -- 'deploy@cafe.example'");
  });
  it("does not confuse account-key failures with host trust", () => {
    expect(sshHostVerificationCommand("Permission denied (publickey).", "git@git.cafe:sample/demo.git")).toBeNull();
  });
  it.each(["ssh://git%27%3Becho@cafe.example/repo", "git@bad;echo:repo", "https://git.cafe/repo", "ssh://git:secret@git.cafe/repo"])("refuses unsafe or non-SSH targets: %s", (remote) => {
    expect(sshHostVerificationCommand("Host key verification failed.", remote)).toBeNull();
  });
});

// Oracle: the card is red only for a changed key; it leads with a green check
// only where a forge publishes the key (github.com, gitlab.com, port 22);
// everywhere else the user verifies the fingerprint themselves.
describe("SSH host card stance", () => {
  const PUBLISHED: Record<string, string> = { github: "github.com", gitlab: "gitlab.com" };
  it("is red only for a changed key and green only where the forge publishes it", () => {
    fc.assert(fc.property(
      fc.constantFrom(
        "Host key verification failed.",
        "No ED25519 host key is known for HOST and you have requested strict checking.\nHost key verification failed.",
        "@@@@@@@\n@ WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED! @\nHost key verification failed."
      ),
      fc.constantFrom("github" as const, "gitlab" as const, "gitcafe" as const, "other" as const),
      fc.constantFrom("github.com", "gitlab.com", "GitHub.com", "ghe.example", "git.cafe"),
      fc.constantFrom("scp", "ssh", "ssh22", "ssh2222"),
      (error, kind, hostname, form) => {
        const remote = {
          scp: `git@${hostname}:o/r.git`,
          ssh: `ssh://git@${hostname}/o/r.git`,
          ssh22: `ssh://git@${hostname}:22/o/r.git`,
          ssh2222: `ssh://git@${hostname}:2222/o/r.git`
        }[form];
        const changed = error.includes("REMOTE HOST IDENTIFICATION HAS CHANGED");
        const published = PUBLISHED[kind] === hostname.toLowerCase() && form !== "ssh2222";
        expect(sshHostCardStance(error, remote, kind, hostname)).toBe(
          changed ? "changed" : published ? "check-published" : "check-yourself"
        );
      }
    ), { numRuns: 300 });
  });
});
