import {
  FORGE_KINDS,
  isForgeKind,
  type ForgeCapabilities,
  type ForgeHost,
  type ForgeKind
} from "./types";

/**
 * Everything PwrGit knows about a hosting product that is not code.
 *
 * One table per product rather than one table per question. The per-product
 * facts used to be seven tables and twenty-nine per-product ternaries spread
 * across main and the renderer, and the two shapes fail differently: a
 * `Record<ForgeKind, …>` missing a member is a type error that names itself,
 * while a ternary silently answers a third product as GitHub. Adding a product
 * is a `FORGE_KINDS` member plus one entry here; `tsc` then lists whatever else
 * is genuinely behavioural.
 *
 * It lives in `packages/shared` because both processes read it —
 * `renderer-does-not-import-main` blocks main's tables, and a renderer-local
 * copy is exactly how the CLI name ended up with two spellings.
 */
export type ForgeProduct = {
  /** Local catalog used for stack metadata on this forge. */
  readonly stackCatalog: "gh-stack" | "pwrgit-stack";
  /** The product's name, as the user sees it written. */
  readonly label: string;
  /**
   * The binary PwrGit speaks through.
   *
   * Reaches the user as a command they are told to run, so a second copy that
   * drifted would print a command naming a CLI the app never invokes.
   */
  readonly cli: string;
  /**
   * How to get `cli` onto this machine, per platform.
   *
   * Reaches the user as commands to paste into a terminal, so every step is the
   * vendor's own published instruction — never a guess at a distro package,
   * which is how a too-old `gh` (no `gh auth token`) would arrive looking
   * installed and then fail every read.
   */
  readonly install: ForgeInstall;
  readonly signInHost: { readonly flag: string; readonly apiPath?: string };
  /**
   * The hosted instance.
   *
   * The ONE host resolution recognises without enumeration — a hostname is
   * evidence of nothing else, so every self-managed instance must be
   * enumerated or added by hand. It is also the fallback the status probe uses
   * when no CLI reports an account, and the one host whose sign-in command
   * needs no `--hostname`.
   */
  readonly saasHost: string;
  /** What this product calls a change request, capitalized as a UI noun. */
  readonly changeRequestLabel: string;
  /** What the forge calls a required merge queue: "merge queue" (GitHub),
   *  "merge train" (GitLab). Lower case, as it sits mid-sentence. */
  readonly mergeQueueNoun: string;
  /** The product's own reference sigil — `owner/repo#4` vs `owner/repo!4`. */
  readonly changeRequestSigil: string;
  /**
   * The ref the base repository publishes each change request's head under,
   * with `{n}` standing for its number.
   *
   * It is how a fork's branch is reachable from `origin` at all: the fork is a
   * different repository, but the forge mirrors every change request's head
   * into the base one. Absent when the product publishes none PwrGit has
   * verified, and then a fork's change request has nothing to check out.
   */
  readonly changeRequestHeadRef?: string;
  /**
   * The local branch a fork's change request is checked out as: `pr/121`.
   *
   * Named by number rather than after the fork's branch, because two forks'
   * `main` or `fix-typo` would collide with each other and with ours — and the
   * number is what the reader searched for in the first place.
   */
  readonly changeRequestBranchPrefix: string;
  /** What this product calls a non-personal account. Calling a GitLab group
   *  an "organization" is wrong in the one screen where the user is choosing
   *  between them. */
  readonly organizationNoun: string;
  /**
   * How many `/`-separated segments a project path may have.
   *
   * GitHub is exactly `owner/repo`; anything deeper is a tree, a gist or a page
   * URL that merely looks like a repository. GitLab nests groups arbitrarily,
   * so `pwrdrvr/qa/forge/PwrGit-Test` is one project. Two is always the
   * minimum — a project has an owner and a name on every product.
   *
   * A finite ceiling, not `Infinity`: `JSON.stringify(Infinity)` is `null` and
   * `n <= null` is false, so one round trip through JSON — a diagnostics dump,
   * a cached snapshot — would silently reject every path on an unbounded
   * product rather than accept every path.
   */
  readonly maxPathSegments: number;
  /**
   * Env allowlist naming the hosts of this product PwrGit may talk to.
   *
   * Read only by main, and here anyway: it is a per-product string, and the
   * point of this table is that a new product is one entry rather than one
   * entry plus a handful of tables elsewhere that each fail loudly on their own.
   */
  readonly hostAllowlistEnv: string;
  /**
   * Wording for adding one of this product's hosts by hand.
   *
   * There is a field per product because the product is *chosen* there, never
   * derived: enumeration carries it for free, but a hostname is not evidence,
   * so a single "Add host" field would have to guess or ask afterwards.
   */
  readonly addHost: {
    /** The self-hosted hostname field's accessible name. */
    readonly field: string;
    /** An example hostname, shown in the field. */
    readonly placeholder: string;
  };
  /**
   * Signing in from inside PwrGit (`forge-sign-in.ts`). The CLI still holds
   * the credential; these are the words and facts the sign-in door needs.
   */
  readonly signIn: {
    /** The line under the hosted service's hostname: "GitHub’s hosted service". */
    readonly saasSub: string;
    /** What the self-hosted kind is called, as a row label. */
    readonly selfHostedLabel: string;
    /** The line under it. */
    readonly selfHostedSub: string;
    /**
     * The signed-in row's second door: "Sign in another account" where the
     * CLI keeps several per host (`accountChoice`), "Sign in as someone else"
     * where the new one replaces the one there.
     */
    readonly anotherAccount: string;
    /**
     * The CLI's device flow works against a self-hosted instance too. `gh`'s
     * does (GitHub Enterprise Server ships its OAuth app) and `cafe`'s does;
     * `glab`'s needs an OAuth app registered on each instance, and refuses
     * without one.
     */
    readonly browserSelfHosted: boolean;
    /**
     * Token sign-in, when the CLI takes a token on stdin. `scopes` are the
     * CLI's own documented minimum; `createPath` + `createQuery` open the
     * host's new-token form with them ticked (`{name}`, `{scopes}`).
     */
    readonly token?: {
      readonly scopes: readonly string[];
      readonly createPath: string;
      readonly createQuery: string;
      /** The token's visible prefix, as a placeholder. */
      readonly placeholder: string;
    };
  };
  /**
   * Creating a fork returns before the fork is usable.
   *
   * Only a message depends on this today — cancelling the checkout after the
   * remote exists says so — but it is a property of the product's API, not of
   * the screen that reports it.
   */
  readonly forkCompletesAsynchronously: boolean;
  /**
   * The CLI holds several accounts per host and hands over a token for a
   * named one, so a host can be pinned to an account.
   *
   * `gh` does (`gh auth token --hostname H --user A`); `glab` and `cafe` hold
   * one account per host, so a choice there would be a control that changes
   * nothing. Settings → Forges shows the account select only where this is
   * true AND the CLI reports two or more accounts.
   */
  readonly accountChoice: boolean;
  /**
   * The CLI's `repo clone` hands options after `--` to `git clone`, so a
   * limited-history clone (`--depth N --no-single-branch`) can go through it.
   *
   * `gh repo clone` and `glab repo clone` document `-- <gitflags>`; `cafe
   * repo clone` takes none. Where this is false the Clone dialog disables
   * "Recent history only" for the CLI card, and main refuses the pair rather
   * than cloning full history the user did not ask for.
   */
  readonly cliCloneTakesGitOptions: boolean;
  /**
   * What the integration can answer at all.
   *
   * Not a login: these say what is possible, which is why a false one means
   * "never ask" rather than "ask and handle the failure". Static per product,
   * so they need no network call, and they ride on `ForgeStatus` to the
   * settings pane and the dialogs.
   */
  readonly capabilities: ForgeCapabilities;
};

/** The platforms PwrGit ships on, spelled as `process.platform` spells them. */
export type ForgeInstallPlatform = "darwin" | "win32" | "linux";

/** One platform's way to install a product's CLI. */
export type ForgeInstallSteps = {
  /** Terminal commands, in order. Each is copied verbatim, so no prose here. */
  readonly steps: readonly string[];
  /** The package manager the steps assume, when they assume one. */
  readonly via?: string;
  /** The vendor's own install page for this platform. */
  readonly guideUrl: string;
  /** The link's text, when "Install guide" undersells what it leads to. */
  readonly guideLabel?: string;
  /**
   * The install only reaches PwrGit after a relaunch.
   *
   * True for winget: Windows hands a new install's PATH to processes started
   * after it, and `cliSearchPath()` on win32 is the PATH this process launched
   * with. Bun's `~/.bun/bin` is searched explicitly, so `cafe` needs no
   * relaunch anywhere.
   */
  readonly relaunchAfterInstall?: boolean;
};

export type ForgeInstall = {
  /** One sentence said before the steps on every platform, commands in
   *  backticks — see `codeSpans` in the renderer. */
  readonly note?: string;
  readonly platforms: Readonly<Record<ForgeInstallPlatform, ForgeInstallSteps>>;
};

/**
 * Frozen, not merely `Readonly<>`.
 *
 * `Readonly<Record<…>>` constrains the top level only: every field below it,
 * and every field of `capabilities`, stays writable at runtime. This object is
 * now process-global in both bundles and its `capabilities` ride on
 * `ForgeStatus` to the settings pane, so one stray write — a test poking a
 * capability, a helper "patching" a product — would leak into every later
 * caller in that process.
 */
export const FORGE_PRODUCTS: Readonly<Record<ForgeKind, ForgeProduct>> = freeze({
  gitcafe: {
    stackCatalog: "pwrgit-stack",
    label: "GitCafe",
    cli: "cafe",
    install: {
      // An older cafe probes as missing, so say the same command updates it.
      note: "`cafe` 0.5.0 or newer runs on Bun, so Bun comes first if you do not have it. The second command also updates an older `cafe`.",
      platforms: {
        darwin: {
          steps: ["curl -fsSL https://bun.com/install | bash", "bun i -g @gitcafe/cli"],
          guideUrl: "https://bun.com/docs/installation",
          guideLabel: "Bun install guide"
        },
        win32: {
          steps: ['powershell -c "irm bun.com/install.ps1|iex"', "bun i -g @gitcafe/cli"],
          guideUrl: "https://bun.com/docs/installation",
          guideLabel: "Bun install guide"
        },
        linux: {
          steps: ["curl -fsSL https://bun.com/install | bash", "bun i -g @gitcafe/cli"],
          guideUrl: "https://bun.com/docs/installation",
          guideLabel: "Bun install guide"
        }
      }
    },
    signInHost: { flag: "--host", apiPath: "/api" },
    saasHost: "git.cafe",
    changeRequestLabel: "Pull request",
    mergeQueueNoun: "merge queue",
    changeRequestSigil: "#",
    // cafe 0.5.0 documents no pull-request ref; do not guess GitHub's.
    changeRequestBranchPrefix: "pr",
    organizationNoun: "organization",
    maxPathSegments: 2,
    hostAllowlistEnv: "PWRGIT_GITCAFE_HOSTS",
    addHost: { field: "GitCafe hostname", placeholder: "git.example.com" },
    signIn: {
      saasSub: "GitCafe’s hosted service",
      selfHostedLabel: "Another GitCafe host",
      selfHostedSub: "A GitCafe server other than git.cafe",
      anotherAccount: "Sign in as someone else",
      browserSelfHosted: true
    },
    forkCompletesAsynchronously: true,
    accountChoice: false,
    cliCloneTakesGitOptions: false,
    capabilities: {
      batchedBranchLookup: false,
      batchedCommitAssociation: false,
      changeSizeAndTimeline: false,
      commitAuthorIdentity: false,
      commitSignatures: false,
      forkDefaultBranchOnly: false,
      addToMergeQueue: false
    }
  },
  github: {
    stackCatalog: "gh-stack",
    label: "GitHub",
    cli: "gh",
    install: {
      platforms: {
        darwin: { steps: ["brew install gh"], via: "Homebrew", guideUrl: "https://cli.github.com/" },
        win32: {
          steps: ["winget install --id GitHub.cli"],
          via: "winget",
          guideUrl: "https://cli.github.com/",
          relaunchAfterInstall: true
        },
        // GitHub's apt route is a repository setup, and distro `gh` packages
        // can predate `gh auth token`; the guide is the honest answer there.
        linux: {
          steps: ["brew install gh"],
          via: "Homebrew",
          guideUrl: "https://github.com/cli/cli/blob/trunk/docs/install_linux.md",
          guideLabel: "Linux packages"
        }
      }
    },
    signInHost: { flag: "--hostname" },
    saasHost: "github.com",
    changeRequestLabel: "Pull request",
    mergeQueueNoun: "merge queue",
    changeRequestSigil: "#",
    changeRequestHeadRef: "refs/pull/{n}/head",
    changeRequestBranchPrefix: "pr",
    organizationNoun: "organization",
    maxPathSegments: 2,
    hostAllowlistEnv: "PWRGIT_GITHUB_HOSTS",
    addHost: {
      field: "GitHub Enterprise hostname",
      placeholder: "github.acme-inc.com"
    },
    signIn: {
      saasSub: "GitHub’s hosted service",
      // Server and Cloud with data residency (a `name.ghe.com` tenant) both
      // sign in here: gh's device flow and token login work on either.
      selfHostedLabel: "GitHub Enterprise",
      selfHostedSub: "Enterprise Server, or a GHE.com tenant",
      anotherAccount: "Sign in another account",
      browserSelfHosted: true,
      // `gh auth login --help`: "The minimum required scopes for the token
      // are: repo, read:org, and gist." A classic token; gh warns that a
      // fine-grained one behaves confusingly through --with-token.
      token: {
        scopes: ["repo", "read:org", "gist"],
        createPath: "/settings/tokens/new",
        createQuery: "description={name}&scopes={scopes}",
        placeholder: "ghp_…"
      }
    },
    forkCompletesAsynchronously: false,
    accountChoice: true,
    cliCloneTakesGitOptions: true,
    capabilities: {
      batchedBranchLookup: true,
      // `associatedPullRequests` takes many commit OIDs in one aliased query.
      batchedCommitAssociation: true,
      changeSizeAndTimeline: true,
      commitAuthorIdentity: true,
      // GraphQL names the signer and whether GitHub signed it itself.
      commitSignatures: true,
      forkDefaultBranchOnly: true,
      // `enqueuePullRequest`.
      addToMergeQueue: true
    }
  },
  gitlab: {
    stackCatalog: "pwrgit-stack",
    label: "GitLab",
    cli: "glab",
    install: {
      platforms: {
        darwin: { steps: ["brew install glab"], via: "Homebrew", guideUrl: "https://gitlab.com/gitlab-org/cli#installation" },
        win32: {
          steps: ["winget install glab.glab"],
          via: "winget",
          guideUrl: "https://gitlab.com/gitlab-org/cli#installation",
          relaunchAfterInstall: true
        },
        // Homebrew is the method GitLab itself supports on Linux.
        linux: {
          steps: ["brew install glab"],
          via: "Homebrew",
          guideUrl: "https://gitlab.com/gitlab-org/cli#installation",
          guideLabel: "Linux packages"
        }
      }
    },
    signInHost: { flag: "--hostname" },
    saasHost: "gitlab.com",
    changeRequestLabel: "Merge request",
    mergeQueueNoun: "merge train",
    changeRequestSigil: "!",
    changeRequestHeadRef: "refs/merge-requests/{n}/head",
    changeRequestBranchPrefix: "mr",
    organizationNoun: "group",
    maxPathSegments: Number.MAX_SAFE_INTEGER,
    hostAllowlistEnv: "PWRGIT_GITLAB_HOSTS",
    addHost: {
      field: "GitLab hostname",
      placeholder: "gitlab.example.com"
    },
    signIn: {
      saasSub: "GitLab’s hosted service",
      selfHostedLabel: "Self-managed GitLab",
      selfHostedSub: "Your organization’s own GitLab",
      anotherAccount: "Sign in as someone else",
      browserSelfHosted: false,
      // glab's documented minimum. `/-/user_settings/personal_access_tokens`
      // takes `name` and `scopes` to pre-fill the form (GitLab 16+).
      token: {
        scopes: ["api", "write_repository"],
        createPath: "/-/user_settings/personal_access_tokens",
        createQuery: "name={name}&scopes={scopes}",
        placeholder: "glpat-…"
      }
    },
    // The fork API returns before the project is ready to clone.
    forkCompletesAsynchronously: true,
    accountChoice: false,
    cliCloneTakesGitOptions: true,
    capabilities: {
      // `mergeRequests(sourceBranches: [...])` batches natively.
      batchedBranchLookup: true,
      // GitLab has no batch commit-association endpoint: it is one REST call
      // per SHA, which is why callers must cap the visible set rather than fan
      // out.
      batchedCommitAssociation: false,
      changeSizeAndTimeline: true,
      commitAuthorIdentity: true,
      // `commit.signature` differs across self-managed versions, and one
      // unknown field fails the whole query; not asked until that is safe.
      commitSignatures: false,
      // GitLab's fork API takes no branch filter; offering the switch would be
      // offering a control that does nothing.
      forkDefaultBranchOnly: false,
      // `POST /projects/:id/merge_trains/merge_requests/:iid` (Premium).
      addToMergeQueue: true
    }
  }
});

function freeze(
  products: Record<ForgeKind, ForgeProduct>
): Readonly<Record<ForgeKind, ForgeProduct>> {
  for (const product of Object.values(products)) {
    Object.freeze(product.capabilities);
    Object.freeze(product.addHost);
    Object.freeze(product.signInHost);
    if (product.signIn.token !== undefined) {
      Object.freeze(product.signIn.token.scopes);
      Object.freeze(product.signIn.token);
    }
    Object.freeze(product.signIn);
    for (const steps of Object.values(product.install.platforms)) {
      Object.freeze(steps.steps);
      Object.freeze(steps);
    }
    Object.freeze(product.install.platforms);
    Object.freeze(product.install);
    Object.freeze(product);
  }
  return Object.freeze(products);
}

/**
 * The product PwrGit assumes when a host is `other`.
 *
 * A behaviour this registry preserved rather than chose. Eight per-product
 * ternaries answered `other` as GitHub — a clone hint, a default hostname, an
 * error sentence — and unpicking each is a separate question about what those
 * surfaces should say for a host no provider claims. One named constant so a
 * third product cannot change what `other` means by accident, and so the
 * assumption is greppable when somebody does take that question on.
 */
export const ASSUMED_FORGE_KIND: ForgeKind = "github";

/** The product for a kind. */
export function forgeProduct(kind: ForgeKind): ForgeProduct {
  return FORGE_PRODUCTS[kind];
}

/**
 * The product for a host, or null when no product claims it.
 *
 * Guarded with `isForgeKind` rather than indexed after an `=== "other"` test,
 * because a bare index answers three ways, not two: a registry entry, or
 * `undefined` for a string no product claims — which is NOT the declared
 * `null`, so a caller's `!== null` check passes and the next property access
 * throws — or, for a key like `constructor` or `__proto__` (both legal
 * lowercase intranet labels), a truthy member inherited from `Object.prototype`
 * that defeats `forgeProductOrAssumed`'s `??` entirely. `classifyForgeHost`
 * guards the same class of input for the same reason.
 *
 * Values reach here from SQLite rows, settings.json and IPC payloads, none of
 * which the type annotation actually constrains.
 */
export function forgeProductFor(host: ForgeHost | undefined): ForgeProduct | null {
  return isForgeKind(host) ? FORGE_PRODUCTS[host] : null;
}

/** The product for a host, resolving `other` — and anything unrecognized —
 *  through `ASSUMED_FORGE_KIND`. */
export function forgeProductOrAssumed(host: ForgeHost | undefined): ForgeProduct {
  return forgeProductFor(host) ?? FORGE_PRODUCTS[ASSUMED_FORGE_KIND];
}

/**
 * The product's name — "GitHub", "GitLab".
 *
 * Takes a `ForgeKind`, not a `ForgeHost`: the tables this replaced were keyed
 * by kind, so passing `other` was a compile error at every call site. A caller
 * that really does hold an unclassified host asks `forgeProductOrAssumed`
 * itself, which keeps the assumption at the site that makes it.
 */
export function forgeLabel(kind: ForgeKind): string {
  return FORGE_PRODUCTS[kind].label;
}

/** The one host per forge whose SSH server keys the forge publishes over
 *  HTTPS: GitHub's `api.github.com/meta`, GitLab's documentation page. Main's
 *  `forge/ssh-host-keys.ts` compares a scanned key against those lists only
 *  for this host, and the clone dialog's SSH card leads with a green "check"
 *  for it, because a first connection there is the normal path and PwrGit
 *  can answer it. Every other host still needs the user to check the
 *  fingerprint with whoever runs it. Port 22 is the caller's to require. */
const PUBLISHED_SSH_HOST_KEYS: Readonly<Partial<Record<ForgeKind, string>>> = Object.freeze({
  github: "github.com",
  gitlab: "gitlab.com"
});

export function publishesSshHostKeys(kind: ForgeKind, hostname: string): boolean {
  return PUBLISHED_SSH_HOST_KEYS[kind] === hostname.toLowerCase();
}

/** The hosted instance of a host's product. */
export function forgeSaasHost(host: ForgeHost): string {
  return forgeProductOrAssumed(host).saasHost;
}

/**
 * The product's own word for a change request, as a UI noun: "Pull request",
 * "Merge request". Each forge's own vocabulary, so a card matches the site the
 * row came from.
 */
export function changeRequestLabel(kind: ForgeKind): string {
  return FORGE_PRODUCTS[kind].changeRequestLabel;
}

/** The same word lowercased, for use inside a sentence. */
export function mergeQueueNoun(kind: ForgeKind): string {
  return FORGE_PRODUCTS[kind].mergeQueueNoun;
}

export function changeRequestNoun(kind: ForgeKind): string {
  return changeRequestLabel(kind).toLowerCase();
}

/** The product's reference sigil — `owner/repo#4` against `owner/repo!4`. */
export function changeRequestSigil(kind: ForgeKind): string {
  return FORGE_PRODUCTS[kind].changeRequestSigil;
}

/** The plural UI noun for a tab or heading: "Pull requests", "Merge requests". */
export function changeRequestPluralLabel(kind: ForgeKind): string {
  return `${changeRequestLabel(kind)}s`;
}

/**
 * The ref change request `number`'s head is published under in the base
 * repository, or null when the product publishes none PwrGit has verified.
 */
export function changeRequestHeadRef(
  kind: ForgeKind,
  number: number
): string | null {
  const template = FORGE_PRODUCTS[kind].changeRequestHeadRef;
  return template === undefined
    ? null
    : template.replace("{n}", String(number));
}

/**
 * The local branch a fork's change request is checked out as: `pr/121` when
 * it was listed on `origin`, and `pr/upstream/121` on any other remote — the
 * fork's #121 and the original's #121 are different change requests, and a
 * checkout listing both must not put them on one branch.
 */
export function changeRequestLocalBranch(
  kind: ForgeKind,
  number: number,
  remote = "origin"
): string {
  const prefix = FORGE_PRODUCTS[kind].changeRequestBranchPrefix;
  return remote === "origin"
    ? `${prefix}/${number}`
    : `${prefix}/${remote}/${number}`;
}

/**
 * The key a forge repository is cached under: `host/path`, lowercased, since
 * neither GitHub nor GitLab tells two repositories apart by case.
 */
export function forgeRepoKey(host: string, path: string): string {
  return `${host}/${path}`.toLowerCase();
}

/** What a product can answer at all. */
export function forgeCapabilities(kind: ForgeKind): ForgeCapabilities {
  return FORGE_PRODUCTS[kind].capabilities;
}

/**
 * Which product a CLI name belongs to, or null for a name no product claims.
 *
 * The clone box accepts a pasted `gh repo clone …` / `glab repo clone …`, where
 * the CLI is more specific than the dialog's current host toggle. Derived so
 * that a third product's CLI is recognised there without anybody remembering
 * to widen a regex.
 */
export function forgeKindForCli(cli: string): ForgeKind | null {
  const normalized = cli.trim().toLowerCase();
  // Both sides normalized: the regex that produced `cli` carries the `i` flag,
  // so matching a table value verbatim would answer null for a command the
  // box had already accepted, and the paste would resolve against whichever
  // product the host toggle happened to be on.
  return (
    FORGE_KINDS.find(
      (kind) => FORGE_PRODUCTS[kind].cli.trim().toLowerCase() === normalized
    ) ?? null
  );
}

/** Every product's CLI, in `FORGE_KINDS` order. */
export function forgeCliNames(): string[] {
  return FORGE_KINDS.map((kind) => FORGE_PRODUCTS[kind].cli);
}

/**
 * Whether a project path of this depth can exist on this product.
 *
 * Two is the floor everywhere — an owner and a name. The ceiling is the
 * product's, and getting it wrong in either direction is silent: too low drops
 * a real GitLab subgroup project, too high reads a GitHub tree URL as a
 * repository and clones a URL that cannot exist.
 */
export function forgeAllowsPathDepth(kind: ForgeKind, segments: number): boolean {
  // `forgeProductFor`, not a bare index: this is reached from remote parsing
  // with a kind that came off an override map, and a product nothing claims
  // must answer "no path fits" — the module's own null no-op — rather than
  // throwing out of a resolver whose callers treat it as total.
  const product = forgeProductFor(kind);
  return product !== null && segments >= 2 && segments <= product.maxPathSegments;
}

/**
 * How to install a product's CLI on `platform`.
 *
 * Takes the platform as a string because that is what the preload bridge
 * hands the renderer. Anything that is not macOS or Windows reads Linux's
 * entry: every other Unix PwrGit could run on is closer to it than to either.
 */
export function forgeInstall(
  kind: ForgeKind,
  platform: string
): ForgeInstallSteps & { readonly note?: string } {
  const { install } = forgeProduct(kind);
  const steps =
    platform === "darwin" || platform === "win32"
      ? install.platforms[platform]
      : install.platforms.linux;
  return install.note === undefined ? steps : { ...steps, note: install.note };
}

/** Copyable CLI sign-in syntax, shared by both settings sections. */
export function forgeSignInCommand(kind: ForgeKind, hostname?: string): string {
  const product = forgeProduct(kind);
  const base = `${product.cli} auth login`;
  if (hostname === undefined) return base;
  const value = product.signInHost.apiPath === undefined
    ? hostname
    : `https://${hostname}${product.signInHost.apiPath}`;
  return `${base} ${product.signInHost.flag} ${value}`;
}
