import type {
  CloneRepository,
  ForkDialogPrepared,
  ProfileId,
  Repo,
  Req
} from "@pwrgit/shared";
import { dispatch } from "../../lib/pwrgit";

/**
 * How long the Fork… dialog waits for its first frame before opening without
 * it. Past this the dialog asks for each part itself, as it did before
 * `repo:forkDialogPrepare` existed: a slow forge costs layout shift, never a
 * dialog that does not open.
 */
export const FORK_PREPARE_TIMEOUT_MS = 5000;

/** The one spelling of the request, so the Add menu's prewarm and the click
 *  ask main the same question and share its answer. */
export function forkPrepareRequest(
  profileId: ProfileId,
  seed: CloneRepository | null,
  checkout: Repo | null
): Req<"repo:forkDialogPrepare"> {
  return {
    profileId,
    ...(seed === null
      ? {}
      : {
          source: {
            nameWithOwner: seed.nameWithOwner,
            host: seed.host,
            hostname: seed.hostname
          }
        }),
    ...(seed === null || checkout === null ? {} : { repoId: checkout.id })
  };
}

/** The prepared frame, or undefined when main failed or took longer than
 *  `timeoutMs`. */
export async function prepareForkDialog(
  request: Req<"repo:forkDialogPrepare">,
  timeoutMs = FORK_PREPARE_TIMEOUT_MS
): Promise<ForkDialogPrepared | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), timeoutMs);
  });
  try {
    return await Promise.race([
      dispatch("repo:forkDialogPrepare", request).then((result) =>
        result.ok ? result.value : undefined,
        () => undefined
      ),
      timeout
    ]);
  } finally {
    clearTimeout(timer);
  }
}
