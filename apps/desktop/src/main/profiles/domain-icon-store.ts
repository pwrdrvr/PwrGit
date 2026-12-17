import type { ImageFetch } from "../image-fetch";
import { emailIconDomain, type DomainIcon, type DomainIconSet } from "@pwrgit/shared";
import type { DB } from "../persistence/db";
import {
  discoverDomainIcons,
  safeIconUrl,
  type FoundIcon,
  type IconFetchResult,
  type IconTransport
} from "./domain-icons";

/** First automatic retry after a domain could not be reached. */
export const DOMAIN_ICON_INITIAL_BACKOFF_MS = 60 * 60 * 1000;
/** Retries back off to at most once a week. */
export const DOMAIN_ICON_MAX_BACKOFF_MS = 7 * 24 * 60 * 60 * 1000;
const FETCH_TIMEOUT_MS = 8 * 1000;
const MAX_REDIRECTS = 4;

type LookupRow = {
  domain: string;
  state: "ready" | "none" | "unreachable";
  checked_at: number;
  failure_count: number;
  next_retry_at: number | null;
};

type IconRow = {
  icon_id: string;
  label: string;
  mime_type: string;
  width: number | null;
  bytes: Buffer;
};

export type DomainIconStoreOptions = {
  transport?: IconTransport;
  now?: () => number;
  /** A lookup finished; every window hears the new answer. */
  onChanged?: (set: DomainIconSet) => void;
};

/**
 * Icons for profile avatars, keyed by email domain (not by profile: two
 * profiles on one domain share one lookup). A domain is asked once. A `ready`
 * or `none` answer is kept until the user asks again; an unreachable domain
 * is retried on its own with backoff. Reads never wait on the network.
 */
export class DomainIconStore {
  private readonly transport: IconTransport;
  private readonly now: () => number;
  private readonly inFlight = new Map<string, Promise<DomainIconSet>>();

  constructor(
    private readonly db: DB,
    private readonly options: DomainIconStoreOptions = {}
  ) {
    this.transport = options.transport ?? new FetchIconTransport();
    this.now = options.now ?? Date.now;
  }

  /**
   * The cached answer for a domain, starting a lookup when there is none, the
   * retry time of an unreachable one has come, or `refresh` asks again.
   */
  read(rawDomain: string, { refresh = false }: { refresh?: boolean } = {}): DomainIconSet {
    const domain = emailIconDomain(`icon@${rawDomain}`);
    if (domain === null) return { domain: rawDomain, state: "none", icons: [] };
    const cached = this.cached(domain);
    if (this.inFlight.has(domain)) return { ...(cached ?? emptySet(domain)), state: "checking" };
    const row = this.lookupRow(domain);
    const due =
      refresh ||
      row === undefined ||
      (row.state === "unreachable" && (row.next_retry_at ?? 0) <= this.now());
    if (!due) return cached!;
    this.lookup(domain).catch((error: unknown) => {
      // The answer could not be stored; the next read asks again.
      console.warn(`[domain-icons] lookup for ${domain} failed`, error);
    });
    return { ...(cached ?? emptySet(domain)), state: "checking" };
  }

  /** Start (or join) a lookup and resolve with its answer. */
  lookup(domain: string): Promise<DomainIconSet> {
    const existing = this.inFlight.get(domain);
    if (existing !== undefined) return existing;
    const run = discoverDomainIcons(domain, this.transport)
      .catch(() => ({ answered: false as const }))
      .then((discovery) => {
        if (discovery.answered) this.storeAnswer(domain, discovery.icons);
        else this.storeFailure(domain);
        return this.cached(domain) ?? emptySet(domain);
      })
      .finally(() => {
        this.inFlight.delete(domain);
      })
      .then((set) => {
        this.options.onChanged?.(set);
        return set;
      });
    this.inFlight.set(domain, run);
    return run;
  }

  private cached(domain: string): DomainIconSet | null {
    const row = this.lookupRow(domain);
    if (row === undefined) return null;
    const icons = (
      this.db
        .prepare(
          `SELECT icon_id, label, mime_type, width, bytes FROM domain_icons
           WHERE domain = ? ORDER BY rank`
        )
        .all(domain) as IconRow[]
    ).map(toDomainIcon);
    return {
      domain,
      state: row.state,
      icons,
      checkedAt: row.checked_at,
      ...(row.state === "unreachable" && row.next_retry_at !== null ? { nextRetryAt: row.next_retry_at } : {})
    };
  }

  private lookupRow(domain: string): LookupRow | undefined {
    return this.db
      .prepare("SELECT * FROM domain_icon_lookups WHERE domain = ?")
      .get(domain) as LookupRow | undefined;
  }

  private storeAnswer(domain: string, icons: FoundIcon[]): void {
    const now = this.now();
    this.db.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO domain_icon_lookups (domain, state, checked_at, failure_count, next_retry_at)
           VALUES (?, ?, ?, 0, NULL)
           ON CONFLICT(domain) DO UPDATE SET state = excluded.state,
             checked_at = excluded.checked_at, failure_count = 0, next_retry_at = NULL`
        )
        .run(domain, icons.length > 0 ? "ready" : "none", now);
      this.db.prepare("DELETE FROM domain_icons WHERE domain = ?").run(domain);
      const insert = this.db.prepare(
        `INSERT INTO domain_icons (domain, icon_id, rank, label, mime_type, width, bytes)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      );
      icons.forEach((icon, rank) =>
        insert.run(domain, icon.id, rank, icon.label, icon.mimeType, icon.width ?? null, Buffer.from(icon.bytes))
      );
    })();
  }

  /** Nothing answered. A domain that already has an answer keeps it; one
   *  with none waits out a growing backoff before the next automatic try. */
  private storeFailure(domain: string): void {
    const row = this.lookupRow(domain);
    if (row !== undefined && row.state !== "unreachable") return;
    const failures = (row?.failure_count ?? 0) + 1;
    const now = this.now();
    const wait = Math.min(
      DOMAIN_ICON_MAX_BACKOFF_MS,
      DOMAIN_ICON_INITIAL_BACKOFF_MS * 2 ** (failures - 1)
    );
    this.db
      .prepare(
        `INSERT INTO domain_icon_lookups (domain, state, checked_at, failure_count, next_retry_at)
         VALUES (?, 'unreachable', ?, ?, ?)
         ON CONFLICT(domain) DO UPDATE SET state = 'unreachable', checked_at = excluded.checked_at,
           failure_count = excluded.failure_count, next_retry_at = excluded.next_retry_at`
      )
      .run(domain, now, failures, now + wait);
  }
}

function emptySet(domain: string): DomainIconSet {
  return { domain, state: "none", icons: [] };
}

function toDomainIcon(row: IconRow): DomainIcon {
  return {
    id: row.icon_id,
    src: `data:${row.mime_type};base64,${Buffer.from(row.bytes).toString("base64")}`,
    label: row.label,
    ...(row.width === null ? {} : { width: row.width })
  };
}

/**
 * Plain GETs with no cookies or credentials. Every redirect hop is checked
 * against `safeIconUrl`, so a page cannot bounce the lookup to a private
 * address or plain http.
 */
export class FetchIconTransport implements IconTransport {
  constructor(private readonly fetchImage: ImageFetch = fetch) {}

  async get(url: string, kind: "page" | "icon", maxBytes: number): Promise<IconFetchResult> {
    const first = safeIconUrl(url);
    if (first === null) throw new Error("Unsupported icon URL");
    let current: string = first;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      const response: Response = await this.fetchImage(current, {
        redirect: "manual",
        credentials: "omit",
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        headers: {
          Accept:
            kind === "page"
              ? "text/html,application/xhtml+xml;q=0.9,*/*;q=0.1"
              : "image/svg+xml,image/png,image/x-icon,image/*;q=0.9,*/*;q=0.1"
        }
      });
      if (response.status >= 300 && response.status < 400) {
        const location: string | null = response.headers.get("location");
        const next: string | null = location === null ? null : safeIconUrl(location, current);
        if (next === null) throw new Error("Unsafe icon redirect");
        await response.body?.cancel();
        current = next;
        continue;
      }
      return { url: current, status: response.status, bytes: await readCapped(response, maxBytes, kind) };
    }
    throw new Error("Too many icon redirects");
  }
}

/** Read at most `maxBytes`. A page is cut there (its icon links are in the
 *  head); an icon past the cap is refused. */
async function readCapped(response: Response, maxBytes: number, kind: "page" | "icon"): Promise<Uint8Array> {
  const reader = response.body?.getReader();
  if (reader === undefined) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (size <= maxBytes) {
      const next = await reader.read();
      if (next.done) break;
      chunks.push(next.value);
      size += next.value.byteLength;
    }
    if (size > maxBytes) {
      await reader.cancel();
      if (kind === "icon") throw new Error("Icon exceeds the size limit");
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(Math.min(size, maxBytes));
  let offset = 0;
  for (const chunk of chunks) {
    const take = Math.min(chunk.byteLength, bytes.length - offset);
    bytes.set(chunk.subarray(0, take), offset);
    offset += take;
    if (offset >= bytes.length) break;
  }
  return bytes;
}
