import type { ProviderResultItem } from "@query402/shared";
import type {
  SourceDirectory,
  SourceDirectoryEntry,
  SourceDirectoryGroup,
  SourceDirectoryMalformedLink
} from "../types.js";

/**
 * Searchable source directory for query results (issue #370).
 *
 * Purely local: grouping and filtering read the result items already on the
 * page and never mutate them, so the original receipt and result payload are
 * unchanged and no extra request is sent.
 */

export function normalizeHostname(hostname: string): string {
  return hostname.trim().toLowerCase().replace(/\.+$/, "");
}

export function buildSourceDirectory(items: readonly ProviderResultItem[]): SourceDirectory {
  const groupsByHostname = new Map<string, SourceDirectoryGroup>();
  const malformed: SourceDirectoryMalformedLink[] = [];
  const firstRankByUrl = new Map<string, number>();
  let supportedCount = 0;

  items.forEach((item, index) => {
    const rank = index + 1;
    let url: URL;
    try {
      url = new URL(item.url);
    } catch {
      malformed.push({ rank, item, reason: "invalid-url" });
      return;
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      malformed.push({ rank, item, reason: "unsupported-protocol" });
      return;
    }
    const hostname = normalizeHostname(url.hostname);
    if (!hostname) {
      malformed.push({ rank, item, reason: "missing-hostname" });
      return;
    }

    supportedCount += 1;
    const duplicateOfRank = firstRankByUrl.get(item.url) ?? null;
    if (duplicateOfRank === null) {
      firstRankByUrl.set(item.url, rank);
    }
    const entry: SourceDirectoryEntry = { rank, item, hostname, duplicateOfRank };

    const group = groupsByHostname.get(hostname);
    if (group) {
      group.entries.push(entry);
      group.count = group.entries.length;
    } else {
      groupsByHostname.set(hostname, {
        hostname,
        entries: [entry],
        count: 1,
        bestRank: rank
      });
    }
  });

  // Groups keep source ranking: ordered by their best-ranked entry, and
  // entries inside a group stay in original order.
  const groups = [...groupsByHostname.values()].sort((a, b) => a.bestRank - b.bestRank);

  return { groups, malformed, totalLinks: items.length, supportedCount };
}

export interface SourceDirectoryFilter {
  /** Free text matched against title, snippet, hostname, and URL. */
  query: string;
  /** Exact normalized hostname to keep, or null for every domain. */
  hostname: string | null;
}

export const emptySourceDirectoryFilter: SourceDirectoryFilter = { query: "", hostname: null };

export interface FilteredSourceDirectory {
  groups: SourceDirectoryGroup[];
  malformed: SourceDirectoryMalformedLink[];
  matchingLinks: number;
  matchingDomains: number;
  totalLinks: number;
  supportedCount: number;
}

function matchesQuery(text: string, query: string): boolean {
  return text.toLowerCase().includes(query);
}

export function filterSourceDirectory(
  directory: SourceDirectory,
  filter: SourceDirectoryFilter
): FilteredSourceDirectory {
  const query = filter.query.trim().toLowerCase();
  const hostname = filter.hostname === null ? null : normalizeHostname(filter.hostname);

  const groups: SourceDirectoryGroup[] = [];
  let matchingLinks = 0;
  for (const group of directory.groups) {
    if (hostname !== null && group.hostname !== hostname) {
      continue;
    }
    const entries = query
      ? group.entries.filter(
          (entry) =>
            matchesQuery(entry.item.title, query) ||
            matchesQuery(entry.item.snippet, query) ||
            matchesQuery(entry.hostname, query) ||
            matchesQuery(entry.item.url, query)
        )
      : group.entries;
    if (entries.length === 0) {
      continue;
    }
    matchingLinks += entries.length;
    groups.push({ ...group, entries, count: entries.length, bestRank: entries[0].rank });
  }

  const malformed = query
    ? directory.malformed.filter(
        (link) =>
          matchesQuery(link.item.title, query) ||
          matchesQuery(link.item.snippet, query) ||
          matchesQuery(link.item.url, query)
      )
    : directory.malformed;

  return {
    groups,
    malformed,
    matchingLinks,
    matchingDomains: groups.length,
    totalLinks: directory.totalLinks,
    supportedCount: directory.supportedCount
  };
}
