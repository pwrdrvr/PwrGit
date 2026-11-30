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
  // Short enough for the dialog's one-row results box at its narrowest. A
  // private repository the account cannot see also answers 404, which is why
  // this says "can see" rather than "does not exist".
  return `${forge} has no ${nameWithOwner} that your ${cli} account can see. Check the spelling, or run ${cli} auth status.`;
}
