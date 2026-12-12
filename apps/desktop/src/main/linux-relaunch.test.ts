import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";

// The kernel is the oracle. A restricted test runner must stay restricted too.
it.runIf(process.platform === "linux")("preserves NoNewPrivs and argv over two successive Linux restarts", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pwrgit-relaunch-"));
  try {
    const launcher = join(dir, "PwrGit launcher");
    const script = join(dir, "main.mjs");
    const log = join(dir, "events");
    const args = [script, log, "", "--profile=team one", "a'b", "$HOME", "$(echo expanded)", "a\nb"];
    const noNewPrivs = readFileSync("/proc/self/status", "utf8").match(/^NoNewPrivs:.*$/m)?.[0];
    expect(noNewPrivs).toBeDefined();
    symlinkSync(process.execPath, launcher);
    const helper = new URL("./linux-relaunch.ts", import.meta.url);
    writeFileSync(script, `
      import { appendFileSync, readFileSync } from "node:fs";
      import { relaunchLinux } from ${JSON.stringify(helper.href)};
      const generation = Number(process.env.GENERATION);
      const log = process.argv[2];
      const record = event => appendFileSync(log, JSON.stringify(event) + "\\n");
      const status = readFileSync("/proc/self/status", "utf8");
      record([generation, process.argv0, process.argv.slice(1), status.match(/^NoNewPrivs:.*$/m)[0]]);
      process.on("exit", () => record("exit " + generation));
      if (generation < 2) {
        process.env.GENERATION = String(generation + 1);
        relaunchLinux(error => { throw error; });
        // Keep this instance alive while the successor waits for EOF.
        setTimeout(() => {}, 150);
      }
    `);
    execFileSync(launcher, args, { env: { ...process.env, GENERATION: "0" }, timeout: 5000 });
    await vi.waitFor(() => {
      const events = readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line));
      expect(events).toEqual([0, 1, 2].flatMap(i => [[i, launcher, args, noNewPrivs], `exit ${i}`]));
    }, { timeout: 5000 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
