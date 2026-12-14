import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  clearGitHubTokenCache,
  githubGraphqlBaseUrl
} from "./pr-client";

vi.mock("./gh-cli", async () => {
  // The real credential store over a fake `gh`, so these specs still see the
  // exact argv `getGitHubToken` spawns.
  const { GitHubCredentials } = await import("./gh-account");
  const runGh = vi.fn(async (args: string[]) => `token-for-${args.at(-1)}`);
  return { runGh, githubCredentials: new GitHubCredentials({ run: runGh }) };
});

afterEach(() => {
  clearGitHubTokenCache();
  delete process.env["GITHUB_TOKEN"];
  vi.clearAllMocks();
});

describe("githubGraphqlBaseUrl", () => {
  it("leaves github.com to Octokit's own default", () => {
    expect(githubGraphqlBaseUrl({ host: "github.com" })).toBeUndefined();
  });

  it("points Enterprise Server at its own /api", () => {
    expect(githubGraphqlBaseUrl({ host: "github.acme-inc.com" })).toBe(
      "https://github.acme-inc.com/api"
    );
  });

  it("keeps a non-default web port", () => {
    // Dropping it would send the Enterprise token at whatever answers on 443.
    expect(githubGraphqlBaseUrl({ host: "ghe.acme.com", port: 8443 })).toBe(
      "https://ghe.acme.com:8443/api"
    );
  });

  it("normalizes case", () => {
    expect(githubGraphqlBaseUrl({ host: "GHE.Acme.COM" })).toBe(
      "https://ghe.acme.com/api"
    );
  });
});

describe("getGitHubToken", () => {
  it("uses GITHUB_TOKEN for github.com", async () => {
    process.env["GITHUB_TOKEN"] = "env-token";
    const { getGitHubToken } = await import("./pr-client");
    expect(await getGitHubToken("github.com")).toBe("env-token");
  });

  it("does NOT send GITHUB_TOKEN to an Enterprise host", async () => {
    // A github.com PAT must never reach a self-managed server; that host falls
    // through to `gh auth token --hostname` instead.
    process.env["GITHUB_TOKEN"] = "env-token";
    const { getGitHubToken } = await import("./pr-client");
    const token = await getGitHubToken("github.acme-inc.com");
    expect(token).not.toBe("env-token");
    expect(token).toBe("token-for-github.acme-inc.com");
  });

  it("leaves gh's default host alone when no host is named", async () => {
    // What the status probe's `assumed` target asks — the backfilled SaaS entry
    // that exists because nothing named a host. Passing `--hostname github.com`
    // there would override GH_HOST and flip an Enterprise operator's
    // Settings → Forges row to "Signed out".
    const { runGh } = await import("./gh-cli");
    const { getGitHubToken } = await import("./pr-client");
    await getGitHubToken();
    expect(vi.mocked(runGh).mock.calls[0]?.[0]).toEqual(["auth", "token"]);
  });

  it("names the host when the caller knows it", async () => {
    const { runGh } = await import("./gh-cli");
    const { getGitHubToken } = await import("./pr-client");
    await getGitHubToken("ghe.acme.com");
    expect(vi.mocked(runGh).mock.calls[0]?.[0]).toEqual([
      "auth",
      "token",
      "--hostname",
      "ghe.acme.com"
    ]);
  });

  it("caches per host rather than in one slot", async () => {
    const { getGitHubToken } = await import("./pr-client");
    expect(await getGitHubToken("github.com")).toBe("token-for-github.com");
    expect(await getGitHubToken("ghe.acme.com")).toBe("token-for-ghe.acme.com");
  });
});

describe("githubGraphqlBaseUrl on a GHE.com tenancy", () => {
  // GitHub Enterprise Cloud with data residency serves REST and GraphQL from
  // the tenant's API subdomain, not from `/api` on the web host: "users should
  // send requests to https://api.octocorp.ghe.com" (docs.github.com, "About
  // GitHub Enterprise Cloud with data residency"). Octokit appends `/graphql`.
  it("sends a tenant's GraphQL to api.<tenant>.ghe.com", () => {
    fc.assert(
      fc.property(fc.stringMatching(/^[a-z0-9](?:[a-z0-9-]{0,20}[a-z0-9])?$/), fc.boolean(), (tenant, upper) => {
        const host = `${tenant}.ghe.com`;
        expect(githubGraphqlBaseUrl({ host: upper ? host.toUpperCase() : host })).toBe(`https://api.${host}`);
      })
    );
  });

  it("leaves an Enterprise Server host whose name merely contains ghe.com alone", () => {
    expect(githubGraphqlBaseUrl({ host: "ghe.com.acme.example" })).toBe("https://ghe.com.acme.example/api");
    expect(githubGraphqlBaseUrl({ host: "notghe.com" })).toBe("https://notghe.com/api");
  });
});
