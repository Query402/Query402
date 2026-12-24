import { createReadStream } from "node:fs";
import { query402ReceiptSchema } from "@query402/shared";

export const MAX_TRANSCRIPT_LINE_BYTES = 1024 * 1024;

type RejectReason = "line_too_large" | "malformed_json" | "invalid_receipt";

export interface TranscriptSummary {
  recordsAccepted: number;
  recordsRejected: number;
  duplicateReferenceCount: number;
  duplicateReferenceOccurrences: number;
  aggregates: Array<{
    network: string;
    provider: string;
    evidenceStatus: string;
    count: number;
    quotedTotalUsd: string;
    settledTotalUsd: string;
  }>;
  rejectedRows: Array<{ line: number; reason: RejectReason }>;
}

interface TranscriptLine {
  line: string | null;
  tooLarge: boolean;
}

interface Aggregate {
  network: string;
  provider: string;
  evidenceStatus: string;
  count: number;
  quotedTotal: bigint;
  settledTotal: bigint;
}

function usdUnits(value: number): bigint {
  const source = String(value);
  const match = /^([+-]?)(\d+)(?:\.(\d*))?(?:e([+-]?\d+))?$/i.exec(source);
  if (!match || match[1] === "-") {
    throw new Error("Invalid non-negative decimal");
  }

  const exponent = Number(match[4] ?? "0");
  const fractionalDigits = match[3] ?? "";
  if (!Number.isInteger(exponent) || Math.abs(exponent) > 100 || source.length > 128) {
    throw new Error("Decimal is outside the supported range");
  }

  const digits = BigInt(`${match[2]}${fractionalDigits}`);
  const scale = 7 + exponent - fractionalDigits.length;
  if (scale >= 0) {
    return digits * 10n ** BigInt(scale);
  }

  const divisor = 10n ** BigInt(-scale);
  return (digits + divisor / 2n) / divisor;
}

function formatUsd(units: bigint): string {
  const whole = units / 10_000_000n;
  const fractional = (units % 10_000_000n).toString().padStart(7, "0").replace(/0+$/, "");
  return fractional ? `${whole}.${fractional}` : whole.toString();
}

async function* transcriptLines(filePath: string): AsyncGenerator<TranscriptLine> {
  const stream = createReadStream(filePath);
  let chunks: Buffer[] = [];
  let lineBytes = 0;
  let tooLarge = false;

  for await (const chunkValue of stream) {
    const chunk = Buffer.isBuffer(chunkValue) ? chunkValue : Buffer.from(chunkValue);
    let start = 0;

    while (start < chunk.length) {
      const newline = chunk.indexOf(0x0a, start);
      const end = newline === -1 ? chunk.length : newline;
      const piece = chunk.subarray(start, end);

      if (!tooLarge) {
        if (lineBytes + piece.length > MAX_TRANSCRIPT_LINE_BYTES) {
          tooLarge = true;
          chunks = [];
        } else if (piece.length > 0) {
          chunks.push(piece);
          lineBytes += piece.length;
        }
      }

      if (newline === -1) {
        start = chunk.length;
        break;
      }
      const lineBuffer = tooLarge ? null : Buffer.concat(chunks, lineBytes);
      if (lineBuffer?.at(-1) === 0x0d) {
        yield { line: lineBuffer.subarray(0, -1).toString("utf8"), tooLarge: false };
      } else {
        yield { line: lineBuffer?.toString("utf8") ?? null, tooLarge };
      }
      chunks = [];
      lineBytes = 0;
      tooLarge = false;
      start = newline + 1;
    }
  }

  if (tooLarge || lineBytes > 0) {
    const lineBuffer = tooLarge ? null : Buffer.concat(chunks, lineBytes);
    const withoutCr = lineBuffer?.at(-1) === 0x0d ? lineBuffer.subarray(0, -1) : lineBuffer;
    yield { line: withoutCr?.toString("utf8") ?? null, tooLarge };
  }
}

function paymentReference(
  row: Record<string, unknown>,
  receipt: {
    traceId: string;
    payment: { transactionHash: string | null };
  }
): string {
  const explicit = row.paymentReference;
  if (typeof explicit === "string" && explicit.trim()) return explicit.trim();
  const transactionHash = receipt.payment.transactionHash;
  return transactionHash?.trim() || receipt.traceId.trim();
}

export async function summarizeTranscriptFile(filePath: string): Promise<TranscriptSummary> {
  const aggregates = new Map<string, Aggregate>();
  const referenceCounts = new Map<string, number>();
  const settledReferences = new Set<string>();
  const rejectedRows: TranscriptSummary["rejectedRows"] = [];
  let recordsAccepted = 0;
  let lineNumber = 0;

  for await (const entry of transcriptLines(filePath)) {
    lineNumber += 1;
    if (entry.tooLarge) {
      rejectedRows.push({ line: lineNumber, reason: "line_too_large" });
      continue;
    }

    let raw: unknown;
    try {
      raw = JSON.parse(entry.line ?? "");
    } catch {
      rejectedRows.push({ line: lineNumber, reason: "malformed_json" });
      continue;
    }

    const parsed = query402ReceiptSchema.safeParse(raw);
    if (!parsed.success) {
      rejectedRows.push({ line: lineNumber, reason: "invalid_receipt" });
      continue;
    }

    const receipt = parsed.data;
    let quote: bigint;
    try {
      quote = usdUnits(receipt.quotedPriceUsd);
    } catch {
      rejectedRows.push({ line: lineNumber, reason: "invalid_receipt" });
      continue;
    }

    const row = raw as Record<string, unknown>;
    const reference = paymentReference(row, receipt);
    referenceCounts.set(reference, (referenceCounts.get(reference) ?? 0) + 1);
    const evidenceStatus = receipt.payment.status ?? receipt.payment.evidenceKind ?? "unknown";
    const network = receipt.payment.network ?? "unknown";
    const key = JSON.stringify([network, receipt.providerId, evidenceStatus]);
    let aggregate = aggregates.get(key);
    if (!aggregate) {
      aggregate = {
        network,
        provider: receipt.providerId,
        evidenceStatus,
        count: 0,
        quotedTotal: 0n,
        settledTotal: 0n
      };
      aggregates.set(key, aggregate);
    }

    aggregate.count += 1;
    aggregate.quotedTotal += quote;
    if (receipt.payment.status === "settled" && !settledReferences.has(reference)) {
      aggregate.settledTotal += quote;
      settledReferences.add(reference);
    }
    recordsAccepted += 1;
  }

  const duplicateReferences = [...referenceCounts.values()].filter((count) => count > 1);
  const sortedAggregates = [...aggregates.values()]
    .sort((a, b) =>
      `${a.network}\0${a.provider}\0${a.evidenceStatus}`.localeCompare(
        `${b.network}\0${b.provider}\0${b.evidenceStatus}`
      )
    )
    .map(({ quotedTotal, settledTotal, ...aggregate }) => ({
      ...aggregate,
      quotedTotalUsd: formatUsd(quotedTotal),
      settledTotalUsd: formatUsd(settledTotal)
    }));

  return {
    recordsAccepted,
    recordsRejected: rejectedRows.length,
    duplicateReferenceCount: duplicateReferences.length,
    duplicateReferenceOccurrences: duplicateReferences.reduce(
      (total, count) => total + count - 1,
      0
    ),
    aggregates: sortedAggregates,
    rejectedRows
  };
}

export function formatTranscriptSummary(summary: TranscriptSummary): string {
  const lines = [
    "Query402 Transcript Summary",
    `Accepted rows: ${summary.recordsAccepted}`,
    `Rejected rows: ${summary.recordsRejected}`,
    `Duplicate references: ${summary.duplicateReferenceCount} (${summary.duplicateReferenceOccurrences} repeated occurrences)`,
    "",
    "Network | Provider | Evidence status | Rows | Quoted USD | Settled USD"
  ];

  for (const aggregate of summary.aggregates) {
    lines.push(
      `${aggregate.network} | ${aggregate.provider} | ${aggregate.evidenceStatus} | ${aggregate.count} | ${aggregate.quotedTotalUsd} | ${aggregate.settledTotalUsd}`
    );
  }

  if (summary.rejectedRows.length > 0) {
    lines.push("", "Rejected rows:");
    for (const row of summary.rejectedRows) {
      lines.push(`  Line ${row.line}: ${row.reason}`);
    }
  }

  return lines.join("\n");
}
