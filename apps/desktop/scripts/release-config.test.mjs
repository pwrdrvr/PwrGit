import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { runInNewContext } from "node:vm";
import { describe, expect, test } from "vitest";

const repoRoot = resolve(import.meta.dirname, "..", "..", "..");

test("UUID personalization runs after packing and travels in both signing archives", () => {
  expect(read("apps/desktop/electron-builder.yml")).toContain('afterPack: "scripts/afterpack-macos-uuid.mjs"');
  const workflow = read(".github/workflows/release.yml");
  const macArchive = workflow.slice(workflow.indexOf("tar -czf"), workflow.indexOf('sha256="$(shasum'));
  const windowsArchive = read("scripts/release/archive-windows-signing-input.ps1");
  for (const file of ["afterpack-macos-uuid.mjs", "macos-executable-uuid.mjs"]) {
    expect(macArchive).toContain(`apps/desktop/scripts/${file}`);
    expect(windowsArchive).toContain(`apps/desktop/scripts/${file}`);
  }
});

function read(path) {
  return readFileSync(resolve(repoRoot, path), "utf8");
}

// Execute the signing helpers without the top-level packaging pipeline. Every
// security call and exit event stays in this sandbox; no real keys are touched.
function signingHarness({ password, failAt, missingIdentity = false } = {}) {
  const script = read("apps/desktop/scripts/release.mjs");
  const calls = [];
  const exits = [];
  const env = { CSC_LINK: "/fixtures/requested.p12" };
  if (password !== undefined) env.CSC_KEY_PASSWORD = password;
  const context = {
    process: { platform: "darwin", pid: 123, env, once: (_, fn) => exits.push(fn) },
    join, fileURLToPath, pathToFileURL,
    tmpdir: () => "/fixture-tmp",
    existsSync: () => true,
    console: { log() {} },
    runQuiet: (_, args) => {
      calls.push(args);
      if (args[0] === failAt) throw new Error(`simulated ${failAt} failure`);
      if (args[0] === "list-keychains" && !args.includes("-s")) {
        return '"/fixtures/login.keychain-db"\n';
      }
      if (args[0] === "find-identity") {
        if (args.length === 4) return '"Developer ID Application: Unrelated Team (OTHER)"';
        return missingIdentity ? "0 valid identities found" : '"Developer ID Application: Requested Team (REQUESTED)"';
      }
      return "";
    },
  };
  const helpers = script.slice(script.indexOf("function parseSecurityKeychains("), script.indexOf("function electronBuilderCli("));
  const setup = script.slice(script.indexOf("function maybePrepareCodesignKeychain("), script.indexOf("\nif (!signStageOnly)"));
  const prepare = runInNewContext(`let codesignKeychainCleanup = null;\n${helpers}\n${setup}\nmaybePrepareCodesignKeychain`, context);
  return { prepare, calls, env, exit: () => exits.forEach((fn) => fn()) };
}

describe("macOS signing keychain behavior", () => {
  test("imports the requested certificate even when another team is already available", () => {
    const harness = signingHarness({ password: "export-password" });
    expect(harness.prepare()).toBe(true);
    const imported = harness.calls.find(([command]) => command === "import");
    expect(imported[1]).toBe("/fixtures/requested.p12");
    expect(imported[imported.indexOf("-P") + 1]).toBe("export-password");
    expect(harness.env.CSC_NAME).toBe("Requested Team (REQUESTED)");
    const created = harness.calls.find(([command]) => command === "create-keychain");
    const partition = harness.calls.find(([command]) => command === "set-key-partition-list");
    expect(partition[partition.indexOf("-k") + 1]).toBe(created[2]);
    expect(partition[partition.indexOf("-k") + 1]).not.toBe("export-password");
    harness.exit();
    expect(harness.calls.slice(-2)).toEqual([
      ["list-keychains", "-d", "user", "-s", "/fixtures/login.keychain-db"],
      ["delete-keychain", created[3]],
    ]);
  });

  test.each([undefined, ""])("accepts an empty certificate password (%s)", (password) => {
    const harness = signingHarness({ password });
    expect(harness.prepare()).toBe(true);
    const imported = harness.calls.find(([command]) => command === "import");
    expect(imported[imported.indexOf("-P") + 1]).toBe("");
    harness.exit();
  });

  test.each(["set-keychain-settings", "unlock-keychain", "import", "set-key-partition-list", "find-identity"])(
    "restores the search list and deletes the keychain on exit after %s fails",
    (failAt) => {
      const harness = signingHarness({ failAt });
      expect(harness.prepare).toThrow(`simulated ${failAt} failure`);
      harness.exit();
      const created = harness.calls.find(([command]) => command === "create-keychain");
      expect(harness.calls.slice(-2)).toEqual([
        ["list-keychains", "-d", "user", "-s", "/fixtures/login.keychain-db"],
        ["delete-keychain", created[3]],
      ]);
    },
  );

  test("cleans up when the imported certificate has no usable identity", () => {
    const harness = signingHarness({ missingIdentity: true });
    expect(harness.prepare).toThrow("no Developer ID Application identity was found");
    harness.exit();
    expect(harness.calls.at(-1)[0]).toBe("delete-keychain");
  });
});

describe("desktop release configuration", () => {
  test("only manual dispatches of older release sources skip the retained Agent Access tests", () => {
    const workflow = read(".github/workflows/release.yml");
    const decision = workflow.match(/id: retained-agent-access-smoke\n\s+run: \|\n\s+node <<'NODE'\n([\s\S]*?)\n\s+NODE/);
    expect(decision).not.toBeNull();
    const condition = "if: steps.retained-agent-access-smoke.outputs.skip != 'true'";
    for (const step of ["Verify macOS startup with retained Agent Access settings", "Smoke test installed DEB with retained Agent Access settings"]) {
      expect(workflow).toContain(`- name: ${step}\n        ${condition}`);
    }

    for (const [event, version, skip] of [
      ["workflow_dispatch", "0.61.3", true],
      ["workflow_dispatch", "0.61.4-prerelease.1", true],
      ["workflow_dispatch", "0.62.0", false],
      ["workflow_dispatch", "0.62.1-prerelease.1", false],
      ["workflow_dispatch", "0.100.0", false],
      ["workflow_dispatch", "1.0.0", false],
      ["push", "0.62.0", false],
      ["pull_request", "0.61.3", false],
    ]) {
      const outputs = [];
      runInNewContext(decision[1], {
        process: { env: { GITHUB_EVENT_NAME: event, GITHUB_OUTPUT: "step-outputs" } },
        require: name => {
          if (name === "node:fs") return { appendFileSync: (...args) => outputs.push(args) };
          expect(name).toBe("./apps/desktop/package.json");
          return { version };
        },
        console: { log() {} },
      });
      expect(outputs, `${event} for ${version}`).toEqual([["step-outputs", `skip=${skip}\n`]]);
    }
  });

  test("keeps dual-architecture local packaging and verifies each matrix target before assembly", () => {
    const config = read("apps/desktop/electron-builder.yml");
    const script = read("apps/desktop/scripts/release.mjs");
    expect(config.match(/arch: \[universal, arm64\]/g)).toHaveLength(2);
    expect(config).toContain("concurrency:\n  jobs: 1");
    expect(script).toContain('builderArgs.push("--mac")');
    expect(script).not.toContain('builderArgs.push("--mac", "--universal")');
    expect(script).toContain('if (macArch) builderArgs.push("dmg", "zip", `--${macArch}`)');
    expect(script).toContain("for (const arch of macArch ? [macArch] : MAC_ARCHITECTURES)");
    expect(script).toContain("writeMacReleaseArtifacts(dist,");
    for (const file of [".github/workflows/release.yml", "scripts/release/archive-windows-signing-input.ps1"]) {
      expect(read(file)).toContain("apps/desktop/scripts/mac-release-artifacts.mjs");
    }
  });

  test("the Windows alias is cut from the verified installer, by a script the signing job has", () => {
    const workflow = read(".github/workflows/release.yml");
    const archive = read("scripts/release/archive-windows-signing-input.ps1");

    // windows-sign never checks out the repository, so anything it runs has to
    // travel inside the verified signing-input archive — the script and the
    // module it imports for its CLI guard alike. release.mjs imports the same
    // script for its checksum writer, so the macOS archive needs it too; that
    // job has no checkout either.
    // Scope the macOS half to that job's tar list: the windows-sign step runs
    // the same path, so a whole-file match would pass with the archive empty.
    const macArchive = workflow.slice(
      workflow.indexOf("tar -czf"),
      workflow.indexOf("sha256=\"$(shasum"),
    );
    expect(macArchive).not.toBe("");
    for (const input of [
      "apps/desktop/scripts/windows-release-artifacts.mjs",
      "scripts/lib/cli-entrypoint.mjs",
    ]) {
      expect(archive).toContain(input);
      expect(macArchive).toContain(input);
    }

    // A zero exit is not evidence the alias shipped: the script no-ops when its
    // CLI guard misses, and upload-artifact only warns when one of several
    // globs matches nothing. The step has to look for the file itself.
    expect(workflow).toContain("No PwrGit.Setup*.exe was produced");

    // The alias is a byte-for-byte copy, so it inherits whatever it copies.
    // Cutting it before Authenticode is verified would publish a stable URL
    // that has never been checked.
    const verify = workflow.indexOf("Verify Authenticode signatures");
    const alias = workflow.indexOf("windows-release-artifacts.mjs apps/desktop/release-stage");
    const upload = workflow.indexOf("Upload Windows installer artifact");
    expect(verify).toBeGreaterThan(-1);
    expect(alias).toBeGreaterThan(verify);
    expect(upload).toBeGreaterThan(alias);

    // An alias the release never uploads is the same as no alias at all.
    expect(workflow).toContain("apps/desktop/release-stage/dist/PwrGit.Setup*.exe");
    // And the versioned installer latest.yml names must keep shipping beside it.
    expect(workflow).toContain("apps/desktop/release-stage/dist/*-setup.exe\n");
  });

  test("macOS signing preloads a generated-password keychain", () => {
    const script = read("apps/desktop/scripts/release.mjs");

    // electron-builder 26.15.x passes CSC_KEY_PASSWORD (the .p12 password) to
    // set-key-partition-list for its own random-password keychain. Keep the
    // imported identity first in the user search list instead, then remove the
    // import variables before electron-builder can recreate that keychain.
    expect(script).toContain("maybePrepareCodesignKeychain");
    expect(script).toContain('"set-key-partition-list"');
    expect(script).toContain("keychainPassword,");
    expect(script).toMatch(
      /"list-keychains",\s+"-d",\s+"user",\s+"-s",\s+keychainPath,/,
    );
    expect(script).toContain('"delete-keychain", keychainPath');
    expect(script).toContain("using preloaded Developer ID keychain");
    expect(script).toContain("delete process.env.CSC_LINK");
    expect(script).toContain("delete process.env.CSC_KEY_PASSWORD");
    expect(script).not.toContain("process.env.CSC_KEYCHAIN");
    expect(script).toContain('if (preceding === "-p" || preceding === "-P") return "***";');

    const setup = script.indexOf("maybePrepareCodesignKeychain()");
    const clearLink = script.indexOf("delete process.env.CSC_LINK", setup);
    expect(setup).toBeGreaterThan(-1);
    expect(clearLink).toBeGreaterThan(setup);
  });

  test("local dry-runs do not preload signing credentials", () => {
    const script = read("apps/desktop/scripts/release.mjs");

    expect(script).toContain(
      "if (!dryrun) {\n    maybeDecodeCscLink();\n    if (maybePrepareCodesignKeychain()) {",
    );
  });

  test("sign-stage-only reaches the shared macOS signing setup", () => {
    const script = read("apps/desktop/scripts/release.mjs");

    const stagedInputCheck = script.indexOf("} else if (!existsSync(stageDir))");
    const keychainSetup = script.lastIndexOf("if (maybePrepareCodesignKeychain())");
    expect(stagedInputCheck).toBeGreaterThan(-1);
    expect(keychainSetup).toBeGreaterThan(stagedInputCheck);
  });
});
