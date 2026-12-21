import test, { describe } from "node:test";
import assert from "node:assert/strict";
import type { ProviderResultItem } from "@query402/shared";
import {
  buildSourceDirectory,
  emptySourceDirectoryFilter,
  filterSourceDirectory,
  normalizeHostname
} from "./source-directory.js";

function item(title: string, url: string, snippet = ""): ProviderResultItem {
  return { title, url, snippet, score: 1 };
}

const fixture: ProviderResultItem[] = [
  item("Stellar docs", "https://Developers.Stellar.org/docs", "guides"),
  item("Example story", "https://example.com/story", "news"),
  item("Stellar blog", "https://developers.stellar.org/blog", "updates"),
  item("Duplicate story", "https://example.com/story", "same link again"),
  item("Broken", "not a url", "malformed"),
  item("Script link", "javascript:alert(1)", "unsupported"),
  item("Trailing dot", "https://EXAMPLE.com./other", "dot host")
];

describe("buildSourceDirectory", () => {
  test("groups by normalized hostname, preserving source ranking", () => {
    const directory = buildSourceDirectory(fixture);

    assert.equal(directory.totalLinks, 7);
    assert.equal(directory.supportedCount, 5);
    assert.deepEqual(
      directory.groups.map((group) => group.hostname),
      ["developers.stellar.org", "example.com"]
    );
    assert.deepEqual(
      directory.groups[0].entries.map((entry) => entry.rank),
      [1, 3]
    );
    // Mixed-case and trailing-dot hosts land in the same group.
    assert.deepEqual(
      directory.groups[1].entries.map((entry) => entry.rank),
      [2, 4, 7]
    );
    assert.equal(directory.groups[1].count, 3);
    assert.equal(normalizeHostname("Example.COM."), "example.com");
  });

  test("reports malformed and unsupported links instead of grouping them", () => {
    const directory = buildSourceDirectory(fixture);

    assert.deepEqual(
      directory.malformed.map((link) => [link.rank, link.reason]),
      [
        [5, "invalid-url"],
        [6, "unsupported-protocol"]
      ]
    );
  });

  test("flags duplicate links with the rank they duplicate", () => {
    const directory = buildSourceDirectory(fixture);
    const entries = directory.groups.flatMap((group) => group.entries);

    assert.equal(entries.find((entry) => entry.rank === 2)?.duplicateOfRank, null);
    assert.equal(entries.find((entry) => entry.rank === 4)?.duplicateOfRank, 2);
  });

  test("does not mutate the original result items", () => {
    const items = fixture.map((entry) => ({ ...entry }));
    const snapshot = JSON.stringify(items);
    buildSourceDirectory(items);
    assert.equal(JSON.stringify(items), snapshot);
  });
});

describe("filterSourceDirectory", () => {
  test("filters by text across title, snippet, hostname, and URL with counts", () => {
    const directory = buildSourceDirectory(fixture);
    const filtered = filterSourceDirectory(directory, { query: "STELLAR", hostname: null });

    assert.equal(filtered.matchingLinks, 2);
    assert.equal(filtered.matchingDomains, 1);
    assert.deepEqual(
      filtered.groups[0].entries.map((entry) => entry.rank),
      [1, 3]
    );
  });

  test("filters by selected domain", () => {
    const directory = buildSourceDirectory(fixture);
    const filtered = filterSourceDirectory(directory, {
      query: "",
      hostname: "Example.com"
    });

    assert.equal(filtered.matchingLinks, 3);
    assert.equal(filtered.matchingDomains, 1);
    assert.equal(filtered.groups[0].hostname, "example.com");
  });

  test("empty matches report zero counts and no groups", () => {
    const directory = buildSourceDirectory(fixture);
    const filtered = filterSourceDirectory(directory, {
      query: "no-such-text",
      hostname: null
    });

    assert.equal(filtered.matchingLinks, 0);
    assert.equal(filtered.matchingDomains, 0);
    assert.deepEqual(filtered.groups, []);
    assert.deepEqual(filtered.malformed, []);
  });

  test("result replacement rebuilds from the new items with an empty filter", () => {
    const first = buildSourceDirectory(fixture);
    const filteredFirst = filterSourceDirectory(first, {
      query: "stellar",
      hostname: "developers.stellar.org"
    });
    assert.equal(filteredFirst.matchingLinks, 2);

    // A new result replaces the directory; the reset (empty) filter shows
    // only the new result's sources, nothing carried over.
    const replacement = buildSourceDirectory([
      item("Fresh", "https://fresh.example/a"),
      item("Fresh two", "https://fresh.example/b")
    ]);
    const filteredReplacement = filterSourceDirectory(replacement, emptySourceDirectoryFilter);
    assert.equal(filteredReplacement.matchingLinks, 2);
    assert.deepEqual(
      filteredReplacement.groups.map((group) => group.hostname),
      ["fresh.example"]
    );
  });
});
