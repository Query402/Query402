import { describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Query402Receipt } from "@query402/shared";
import { formatReceiptTranscriptLine } from "./transcript.js";
import {
  MAX_TRANSCRIPT_LINE_BYTES,
  formatTranscriptSummary,
  summarizeTranscriptFile
} from "./transcript-summary.js";

const settledReceipt: Query402Receipt = {
  schema: "query402.receipt.v1",
  generatedAt: "2026-06-30T12:00:00.000Z",
  mode: "search",
  providerId: "search.basic",
  providerName: "Basic Search",
  quotedPriceUsd: 0.01,
  traceId: "trace_settled",
  resultTimestamp: "2026-06-30T12:00:00.000Z",
  payment: {
    mode: "wallet",
    status: "settled",
    evidenceKind: "settled",
    transactionHash: "settled_reference",
    network: "stellar:testnet"
  }
};

function tempFile(contents = ""): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "query402-summary-"));
  const filePath = path.join(directory, "receipts.jsonl");
  fs.writeFileSync(filePath, contents);
  return filePath;
}

describe("summarizeTranscriptFile", () => {
  it("aggregates payment evidence while counting duplicate references without returning them", async () => {
    const demoReceipt: Query402Receipt = {
      ...settledReceipt,
      providerId: "news.fast",
      providerName: "Fast News",
      mode: "news",
      quotedPriceUsd: 0.025,
      traceId: "trace_demo",
      payment: {
        mode: "demo",
        status: "demo-paid",
        evidenceKind: "demo",
        transactionHash: null,
        network: null
      }
    };
    const rawPaymentLine = JSON.parse(formatReceiptTranscriptLine(settledReceipt)) as Record<
      string,
      unknown
    >;
    rawPaymentLine["x-payment"] = "raw-payment-fixture";
    const filePath = tempFile(
      [
        JSON.stringify(rawPaymentLine),
        "not-json",
        formatReceiptTranscriptLine(settledReceipt),
        JSON.stringify({ schema: "query402.receipt.v1", providerId: "missing fields" }),
        formatReceiptTranscriptLine(demoReceipt)
      ].join("\n")
    );

    const summary = await summarizeTranscriptFile(filePath);

    expect(summary).toMatchObject({
      recordsAccepted: 3,
      recordsRejected: 2,
      duplicateReferenceCount: 1,
      duplicateReferenceOccurrences: 1,
      rejectedRows: [
        { line: 2, reason: "malformed_json" },
        { line: 4, reason: "invalid_receipt" }
      ],
      aggregates: [
        {
          network: "stellar:testnet",
          provider: "search.basic",
          evidenceStatus: "settled",
          count: 2,
          quotedTotalUsd: "0.02",
          settledTotalUsd: "0.01"
        },
        {
          network: "unknown",
          provider: "news.fast",
          evidenceStatus: "demo-paid",
          count: 1,
          quotedTotalUsd: "0.025",
          settledTotalUsd: "0"
        }
      ]
    });
    expect(JSON.stringify(summary)).not.toContain("settled_reference");
    expect(JSON.stringify(summary)).not.toContain("raw-payment-fixture");
    expect(JSON.stringify(summary).toLowerCase()).not.toContain("x-payment");
    expect(formatTranscriptSummary(summary)).toContain("Line 2: malformed_json");
  });

  it("rejects oversized lines and accepts an empty transcript", async () => {
    const oversizedPath = tempFile("x".repeat(MAX_TRANSCRIPT_LINE_BYTES + 1));
    const emptyPath = tempFile();

    await expect(summarizeTranscriptFile(oversizedPath)).resolves.toMatchObject({
      recordsAccepted: 0,
      recordsRejected: 1,
      rejectedRows: [{ line: 1, reason: "line_too_large" }]
    });
    await expect(summarizeTranscriptFile(emptyPath)).resolves.toMatchObject({
      recordsAccepted: 0,
      recordsRejected: 0,
      aggregates: []
    });
  });
});
