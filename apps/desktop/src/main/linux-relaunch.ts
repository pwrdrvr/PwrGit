import childProcess from "node:child_process";
import { Socket } from "node:net";

// Electron's Linux relaunch helper sets NoNewPrivs (electron/electron#41463).
// Start the waiter from the main process instead, inheriting its restrictions.
// EOF releases the successor when this process exits, after the quit drain.
const WAIT_AND_EXEC = 'IFS= read -r ignored; exec "$@" </dev/null';

export function relaunchLinux(onError: (error: Error) => void): void {
  // Keep the original launcher (possibly a symlink) and pass arguments as
  // separate words. No launcher or user input is interpreted as shell code.
  const successor = childProcess.spawn("/bin/sh", [
    "-c", WAIT_AND_EXEC, "pwrgit-relaunch", process.argv0 || process.execPath, ...process.argv.slice(1)
  ], { detached: true, stdio: ["pipe", "ignore", "ignore"] });
  successor.on("error", onError);
  if (successor.stdin instanceof Socket) successor.stdin.unref();
  successor.unref();
}
