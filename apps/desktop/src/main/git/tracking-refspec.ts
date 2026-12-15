/** Match exact and pattern fetch mappings, including negative exclusions.
 * Tracked Pull and automatic checks only write remote-tracking refs. */
export function mappedTrackingRefs(remoteRef: string, refspecs: readonly string[]): string[] {
  const match = (pattern: string): string | null => {
    const star = pattern.indexOf("*");
    if (star === -1) return pattern === remoteRef ? "" : null;
    if (pattern.indexOf("*", star + 1) !== -1) return null;
    const prefix = pattern.slice(0, star);
    const suffix = pattern.slice(star + 1);
    return remoteRef.startsWith(prefix) && remoteRef.endsWith(suffix) && remoteRef.length >= prefix.length + suffix.length
      ? remoteRef.slice(prefix.length, remoteRef.length - suffix.length) : null;
  };
  if (refspecs.some((refspec) => refspec.startsWith("^") && match(refspec.slice(1)) !== null)) return [];
  const destinations = new Set<string>();
  for (const refspec of refspecs) {
    const positive = refspec.startsWith("+") ? refspec.slice(1) : refspec;
    const colon = positive.indexOf(":");
    if (colon === -1 || positive.startsWith("^")) continue;
    const from = positive.slice(0, colon);
    const to = positive.slice(colon + 1);
    const captured = match(from);
    if (captured === null || from.includes("*") !== to.includes("*")) continue;
    const destination = to.replace("*", () => captured);
    if (destination.startsWith("refs/remotes/") && destination !== "refs/remotes/" && !destination.includes("*")) {
      destinations.add(destination);
    }
  }
  return [...destinations];
}
