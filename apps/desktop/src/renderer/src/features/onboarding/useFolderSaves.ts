import { useCallback, useRef, useState } from "react";
import { err, type PwrGitError, type Result } from "@pwrgit/shared";

export type FolderSaves = {
  /** The profile's folders, with the reader's edits still on their way in. */
  roots: string[];
  /** A save, and the scan main runs after it, has not come back. */
  scanning: boolean;
  /** Why the last edit was refused: another profile has the folder. */
  error: string | null;
  /** Change the list. The edit gets the latest one, not the one on screen
   *  when a picker opened. */
  save: (edit: (roots: string[]) => string[]) => Promise<void>;
  /** Run a request with which main makes a folder and adds it itself. */
  create: <T extends { path: string }>(
    request: () => Promise<Result<T, PwrGitError>>
  ) => Promise<Result<T, PwrGitError>>;
};

const textOf = (cause: unknown): string => (cause instanceof Error ? cause.message : String(cause));
export const withFolders = (roots: string[], added: readonly string[]): string[] => [
  ...new Set([...roots, ...added])
];

/**
 * A profile's folders while setup edits them. Every save sends the whole list,
 * main stores or refuses it on arrival, and the scan after it can take a while,
 * so edits overlap and come back in any order. Once none are out, the list
 * shown is the last one main accepted.
 */
export function useFolderSaves(
  initial: string[],
  send: (roots: string[]) => Promise<string | null>
): FolderSaves {
  const [roots, setRoots] = useState(initial);
  const [error, setError] = useState<string | null>(null);
  const [scanning, setScanning] = useState(false);
  const wanted = useRef(initial);
  const accepted = useRef({ at: 0, roots: initial });
  const sent = useRef(0);
  const out = useRef(0);

  const show = useCallback((next: string[]) => {
    wanted.current = next;
    setRoots(next);
  }, []);
  const begin = useCallback((): number => {
    out.current += 1;
    setScanning(true);
    setError(null);
    return ++sent.current;
  }, []);
  const end = useCallback(() => {
    out.current -= 1;
    if (out.current > 0) return;
    setScanning(false);
    show(accepted.current.roots);
  }, [show]);

  const save = useCallback(
    async (edit: (roots: string[]) => string[]): Promise<void> => {
      const base = wanted.current;
      const next = edit(base);
      if (next.length === base.length && next.every((root, i) => root === base[i])) return;
      const at = begin();
      show(next);
      const refusal = await send(next).catch(textOf);
      if (refusal === null) {
        if (at > accepted.current.at) accepted.current = { at, roots: next };
      } else {
        setError(refusal);
        show(wanted.current.filter((root) => base.includes(root) || !next.includes(root)));
      }
      end();
    },
    [begin, end, send, show]
  );

  const create = useCallback(
    async <T extends { path: string }>(
      request: () => Promise<Result<T, PwrGitError>>
    ): Promise<Result<T, PwrGitError>> => {
      const at = begin();
      const made: Result<T, PwrGitError> = await request().catch((cause: unknown) =>
        err({ kind: "repo", code: "create_failed", message: textOf(cause) })
      );
      if (made.ok) {
        const add = (current: string[]) => withFolders(current, [made.value.path]);
        if (sent.current === at) {
          accepted.current = { at, roots: add(wanted.current) };
          show(accepted.current.roots);
        } else {
          // A list sent since then left the new folder out.
          void save(add);
        }
      }
      end();
      return made;
    },
    [begin, end, save, show]
  );

  return { roots, scanning, error, save, create };
}
