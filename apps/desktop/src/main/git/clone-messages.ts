import { forgeProductOrAssumed, type ForgeHost } from "@pwrgit/shared";

/**
 * What the Clone dialog shows when the forge answers 404 for an exact
 * `owner/name`.
 *
 * Its own module, free of Node imports, so the clone-dialog harness can render
 * main's real sentence rather than a stand-in that drifts from it.
 */
export function inaccessibleRepositoryMessage(
  host: ForgeHost,
  nameWithOwner: string
): string {
  const { label: forge, cli } = forgeProductOrAssumed(host);
  return `${forge} couldn't access ${nameWithOwner}. Check the repository spelling and confirm the active ${forge} CLI account has access by running ${cli} auth status. ${forge} also returns 404 for private repositories you cannot access.`;
}
