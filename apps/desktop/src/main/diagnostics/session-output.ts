import fs from "node:fs/promises";
import path from "node:path";

const LOG_BYTES = 8 * 1024 * 1024;

function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException)?.code === "ENOENT";
}

/** Serialize each log independently of the manifest. A stalled event append
 * must not hold up a triggered profile export during shutdown. */
export function createSessionOutput(
  directoryPath: string,
  artifacts: string[],
  writeManifest: () => Promise<void>
) {
  let manifestWrites = Promise.resolve();
  const logWrites = new Map<string, Promise<void>>();
  let needsRepair = false;
  const sizes = new Map<string, number>();

  async function repair(): Promise<void> {
    needsRepair = true;
    await fs.mkdir(directoryPath, { recursive: true });
    const files = new Set(await fs.readdir(directoryPath));
    artifacts.splice(0, artifacts.length, ...artifacts.filter((name) => files.has(name)));
    for (const file of sizes.keys()) {
      if (!files.has(path.basename(file))) sizes.delete(file);
    }
    await writeManifest();
    needsRepair = false;
  }

  function updateManifest(operation: () => Promise<void>): Promise<void> {
    const result = manifestWrites.then(operation);
    manifestWrites = result.catch(() => {});
    return result;
  }

  async function write(operation: () => Promise<void>): Promise<void> {
    if (needsRepair) await updateManifest(repair);
    try {
      await operation();
    } catch (error) {
      if (!missing(error)) throw error;
      // Repair and registration share one queue. Never wait for this queue
      // from inside a manifest update, even when a registration fails.
      await updateManifest(repair);
      await operation();
    }
  }

  function append(file: string, record: unknown): Promise<void> {
    const line = `${JSON.stringify(record)}\n`;
    const bytes = Buffer.byteLength(line);
    const previous = logWrites.get(file) ?? Promise.resolve();
    const result = previous.then(() => write(async () => {
      let size = sizes.get(file) ?? 0;
      if (size > 0 && size + bytes > LOG_BYTES) {
        try {
          await fs.rename(file, file.replace(/\.ndjson$/, ".previous.ndjson"));
        } catch (error) {
          // The active log alone may have been removed.
          if (!missing(error)) throw error;
        }
        sizes.delete(file);
        size = 0;
      }
      await fs.appendFile(file, line, "utf8");
      sizes.set(file, size + bytes);
    }));
    logWrites.set(file, result.catch(() => {}));
    return result;
  }

  function registerArtifact(filename: string): Promise<void> {
    return write(() => updateManifest(async () => {
      // A deletion between export and registration must not publish a
      // successful capture for a file that disappeared with the directory.
      await fs.access(path.join(directoryPath, filename));
      if (!artifacts.includes(filename)) artifacts.push(filename);
      await writeManifest();
    }));
  }

  return { append, write, registerArtifact };
}
