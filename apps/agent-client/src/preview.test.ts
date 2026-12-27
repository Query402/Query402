import { describe, expect, it } from "vitest";
import { formatBatchPreview, previewBatch } from "./preview.js";

const catalog = {
  providers: [
    { id: "search.basic", category: "search", priceUsd: 0.1, enabled: true },
    { id: "news.fast", category: "news", priceUsd: 1.23456785, enabled: true },
    { id: "scrape.disabled", category: "scrape", priceUsd: 0.5, enabled: false }
  ]
};

describe("previewBatch", () => {
  it("calculates exact line and cumulative quotes and marks the first boundary overrun", () => {
    const result = previewBatch(
      catalog,
      [
        { provider: "search.basic", mode: "search", count: 2 },
        { provider: "news.fast", mode: "news", count: 1 }
      ],
      "0.2"
    );

    expect(result).toMatchObject({
      limitUsd: "0.2",
      totalQuotedUsd: "1.4345678",
      firstOverLimitRow: 2,
      validRows: 2,
      invalidRows: 0,
      rows: [
        {
          unitPriceUsd: "0.1",
          lineTotalUsd: "0.2",
          cumulativeUsd: "0.2",
          exceedsLimit: false
        },
        {
          unitPriceUsd: "1.2345678",
          lineTotalUsd: "1.2345678",
          cumulativeUsd: "1.4345678",
          exceedsLimit: true
        }
      ]
    });
    expect(formatBatchPreview(result)).toContain("First row over limit: 2");
  });

  it("reports invalid counts, modes, and unavailable providers per row", () => {
    const result = previewBatch(catalog, [
      { provider: "search.basic", mode: "search", count: 0 },
      { provider: "search.basic", mode: "news", count: 1 },
      { provider: "scrape.disabled", mode: "scrape", count: 1 },
      { provider: "not-in-catalog", mode: "search", count: 1 },
      { provider: "search.basic", mode: "search", count: 1 }
    ]);

    expect(result.invalidRows).toBe(4);
    expect(result.validRows).toBe(1);
    expect(result.totalQuotedUsd).toBe("0.1");
    expect(result.rows.map((row) => row.error)).toEqual([
      "count must be an integer from 1 to 10000",
      'provider "search.basic" does not support news mode',
      'provider "scrape.disabled" is unavailable',
      'provider "not-in-catalog" is not in the saved catalog',
      null
    ]);
  });

  it("rejects malformed or oversized batch input and duplicate catalog IDs", () => {
    expect(() => previewBatch(catalog, {})).toThrow("Batch input must be a JSON array");
    expect(() => previewBatch(catalog, Array(501).fill({}))).toThrow("500-row limit");
    expect(() =>
      previewBatch({ providers: [catalog.providers[0], catalog.providers[0]] }, [])
    ).toThrow('duplicate ID "search.basic"');
  });
});
