/**
 * Remotes whose "Stop fetching its tags" offer (Tags tab) was answered, per
 * repository. A convenience only: lost storage means the offer shows again,
 * and the remote's Tags setting on the Remotes tab is the real control.
 */
const key = (repoId: string): string => `pwrgit.hiddenTagOffer.${repoId}`;

export function readHiddenTagOffers(repoId: string): ReadonlySet<string> {
  try {
    const raw = window.localStorage.getItem(key(repoId));
    const parsed: unknown = raw === null ? [] : JSON.parse(raw);
    return new Set(Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : []);
  } catch {
    return new Set();
  }
}

export function writeHiddenTagOffer(repoId: string, remote: string): ReadonlySet<string> {
  const next = new Set(readHiddenTagOffers(repoId));
  next.add(remote);
  try {
    window.localStorage.setItem(key(repoId), JSON.stringify([...next]));
  } catch {
    // As above: the offer comes back, nothing else is lost.
  }
  return next;
}
