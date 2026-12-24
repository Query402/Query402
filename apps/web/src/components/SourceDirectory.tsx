import { useMemo, useState } from "react";
import type { ProviderResultItem } from "@query402/shared";
import {
  buildSourceDirectory,
  emptySourceDirectoryFilter,
  filterSourceDirectory,
  type SourceDirectoryFilter
} from "../lib/source-directory.js";

/**
 * Searchable source directory for one query result (issue #370).
 *
 * Local only: filtering reads the items already on the page, sends no
 * request, and never mutates the result or receipt. The parent keys this
 * component by the result identity, so a new result remounts it with the
 * empty filter.
 */
export default function SourceDirectory({ items }: { items: ProviderResultItem[] }) {
  const [filter, setFilter] = useState<SourceDirectoryFilter>(emptySourceDirectoryFilter);
  const directory = useMemo(() => buildSourceDirectory(items), [items]);
  const filtered = useMemo(() => filterSourceDirectory(directory, filter), [directory, filter]);

  if (directory.totalLinks === 0) {
    return null;
  }

  return (
    <section className="source-directory" aria-label="Source directory">
      <div className="source-directory-head">
        <h3>Sources by publisher</h3>
        <p className="source-directory-count" aria-live="polite">
          {filtered.matchingLinks} of {filtered.supportedCount} links · {filtered.matchingDomains}{" "}
          of {directory.groups.length} domains
          {directory.malformed.length > 0
            ? ` · ${directory.malformed.length} malformed link${directory.malformed.length === 1 ? "" : "s"} reported below`
            : ""}
        </p>
      </div>

      <div className="source-directory-controls">
        <div className="source-directory-field">
          <label htmlFor="source-directory-search">Filter sources</label>
          <input
            id="source-directory-search"
            type="search"
            value={filter.query}
            placeholder="Title, snippet, domain, or URL"
            onChange={(event) =>
              setFilter((current) => ({ ...current, query: event.target.value }))
            }
          />
        </div>
        <div className="source-directory-field">
          <label htmlFor="source-directory-domain">Domain</label>
          <select
            id="source-directory-domain"
            value={filter.hostname ?? ""}
            onChange={(event) =>
              setFilter((current) => ({
                ...current,
                hostname: event.target.value === "" ? null : event.target.value
              }))
            }
          >
            <option value="">All domains</option>
            {directory.groups.map((group) => (
              <option key={group.hostname} value={group.hostname}>
                {group.hostname} ({group.count})
              </option>
            ))}
          </select>
        </div>
      </div>

      {filtered.groups.length === 0 ? (
        <p className="empty-note">No sources match the current filter.</p>
      ) : (
        filtered.groups.map((group) => (
          <div className="source-directory-group" key={group.hostname}>
            <h4>
              {group.hostname} <span>({group.count})</span>
            </h4>
            <ul>
              {group.entries.map((entry) => (
                <li key={`${entry.rank}-${entry.item.url}`}>
                  <span className="source-directory-rank">#{entry.rank}</span>{" "}
                  <a href={entry.item.url} target="_blank" rel="noreferrer">
                    {entry.item.title}
                  </a>
                  {entry.duplicateOfRank !== null ? (
                    <span className="source-directory-duplicate">
                      {" "}
                      (duplicate of #{entry.duplicateOfRank})
                    </span>
                  ) : null}
                </li>
              ))}
            </ul>
          </div>
        ))
      )}

      {filtered.malformed.length > 0 ? (
        <div className="source-directory-malformed">
          <h4>Malformed links</h4>
          <ul>
            {filtered.malformed.map((link) => (
              <li key={`${link.rank}-${link.item.url}`}>
                <span className="source-directory-rank">#{link.rank}</span> {link.item.title} —{" "}
                {link.reason}: <code>{link.item.url}</code>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </section>
  );
}
