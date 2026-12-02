import { createHash, randomUUID } from "node:crypto";
import { open, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

const filename = "pwrgit-last-reviewed-fetch";
const fingerprint = (url: string) => createHash("sha256").update(url).digest("hex");

export async function recordReviewedFetch(gitDir: string, remote: string, url: string): Promise<void> {
  const temporary = join(gitDir, `.${filename}-${randomUUID()}`);
  try {
    await writeFile(temporary, JSON.stringify({ remote, fingerprint: fingerprint(url) }), { flag: "wx", mode: 0o600 });
    await rename(temporary, join(gitDir, filename));
  } finally {
    await rm(temporary, { force: true });
  }
}

export async function readReviewedFetch(
  gitDir: string, endpoints: readonly { name: string; fetchUrl: string }[]
): Promise<{ mtime: Date; remote: string } | null> {
  try {
    const file = await open(join(gitDir, filename), "r");
    try {
      const { remote, fingerprint: stored } = JSON.parse(await file.readFile("utf8"));
      if (!endpoints.some((endpoint) => endpoint.name === remote && fingerprint(endpoint.fetchUrl) === stored)) return null;
      return { mtime: (await file.stat()).mtime, remote };
    } finally {
      await file.close();
    }
  } catch {
    return null;
  }
}
