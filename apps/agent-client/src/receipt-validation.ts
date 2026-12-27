/**
 * Shared receipt validation helpers (no wallet/config imports).
 *
 * Used by the transcript append path and the offline receipt-collection
 * preflight so both apply the exact same schema and reference rules.
 */
import { query402ReceiptSchema, type Query402Receipt } from "@query402/shared";

export const RECEIPT_SCHEMA_VERSION = "query402.receipt.v1";

/** Keys that must never appear in a written transcript line. */
const RAW_PAYMENT_HEADER_KEYS = new Set([
  "x-payment",
  "x402-payment",
  "payment-response",
  "paymentresponse",
  "payment_response",
  "paymentheader",
  "payment_header",
  "rawpaymentheader",
  "raw_payment_header"
]);

export type TranscriptRejectReason =
  | "unknown_version"
  | "missing_payment_reference"
  | "mismatched_provider"
  | "invalid_schema"
  | "future_timestamp";

export class TranscriptValidationError extends Error {
  readonly reason: TranscriptRejectReason;

  constructor(reason: TranscriptRejectReason, message: string) {
    super(message);
    this.name = "TranscriptValidationError";
    this.reason = reason;
  }
}

/**
 * Payment reference used in the agent transcript: a settled transaction hash
 * when present, otherwise the query trace id. Never the raw payment header.
 */
export function paymentReferenceOf(receipt: Query402Receipt): string | null {
  const tx = receipt.payment.transactionHash;
  if (typeof tx === "string" && tx.trim().length > 0) {
    return tx.trim();
  }
  if (typeof receipt.traceId === "string" && receipt.traceId.trim().length > 0) {
    return receipt.traceId.trim();
  }
  return null;
}

function schemaVersionOf(value: unknown): unknown {
  if (value !== null && typeof value === "object" && "schema" in value) {
    return (value as { schema: unknown }).schema;
  }
  return undefined;
}

export interface ValidateReceiptOptions {
  /**
   * Optional reference time. When supplied, receipt timestamps after this
   * instant are rejected so a collection check uses one consistent clock.
   */
  referenceTime?: Date | number;
}

/**
 * Validate a receipt against the shared schema plus agent-transcript rules:
 * known schema version, a payment reference, and an expected provider id.
 */
export function validateReceiptForTranscript(
  receipt: unknown,
  expectedProvider?: string,
  options: ValidateReceiptOptions = {}
): Query402Receipt {
  const version = schemaVersionOf(receipt);
  if (version !== undefined && version !== RECEIPT_SCHEMA_VERSION) {
    throw new TranscriptValidationError(
      "unknown_version",
      `Unknown receipt schema version: ${String(version)}`
    );
  }

  const parsed = query402ReceiptSchema.safeParse(receipt);
  if (!parsed.success) {
    if (version === undefined || version !== RECEIPT_SCHEMA_VERSION) {
      throw new TranscriptValidationError(
        "unknown_version",
        `Receipt schema must be ${RECEIPT_SCHEMA_VERSION}`
      );
    }
    throw new TranscriptValidationError(
      "invalid_schema",
      `Receipt failed shared schema validation: ${parsed.error.message}`
    );
  }

  const paymentReference = paymentReferenceOf(parsed.data);
  if (!paymentReference) {
    throw new TranscriptValidationError(
      "missing_payment_reference",
      "Receipt is missing a payment reference (transaction hash or trace id)"
    );
  }

  if (options.referenceTime !== undefined) {
    const referenceMs =
      options.referenceTime instanceof Date
        ? options.referenceTime.getTime()
        : options.referenceTime;
    if (Number.isFinite(referenceMs)) {
      for (const field of ["generatedAt", "resultTimestamp"] as const) {
        const timestampMs = Date.parse(parsed.data[field]);
        if (Number.isFinite(timestampMs) && timestampMs > referenceMs) {
          throw new TranscriptValidationError(
            "future_timestamp",
            `Receipt ${field} is after the reference time`
          );
        }
      }
    }
  }

  if (expectedProvider !== undefined && parsed.data.providerId !== expectedProvider) {
    throw new TranscriptValidationError(
      "mismatched_provider",
      `Receipt provider "${parsed.data.providerId}" does not match expected "${expectedProvider}"`
    );
  }

  return parsed.data;
}

/** Public-safe one-line JSON payload — shared receipt fields only. */
export function formatReceiptTranscriptLine(receipt: Query402Receipt): string {
  const line = {
    schema: receipt.schema,
    generatedAt: receipt.generatedAt,
    mode: receipt.mode,
    providerId: receipt.providerId,
    providerName: receipt.providerName,
    quotedPriceUsd: receipt.quotedPriceUsd,
    traceId: receipt.traceId,
    resultTimestamp: receipt.resultTimestamp,
    paymentReference: paymentReferenceOf(receipt),
    payment: {
      mode: receipt.payment.mode,
      status: receipt.payment.status,
      evidenceKind: receipt.payment.evidenceKind,
      transactionHash: receipt.payment.transactionHash,
      network: receipt.payment.network
    }
  };
  const serialized = JSON.stringify(line);
  assertNoRawPaymentHeader(serialized);
  return serialized;
}

function assertNoRawPaymentHeader(serialized: string): void {
  const parsed = JSON.parse(serialized) as unknown;
  walkForRawPaymentHeaders(parsed);
}

function walkForRawPaymentHeaders(value: unknown): void {
  if (Array.isArray(value)) {
    for (const item of value) walkForRawPaymentHeaders(item);
    return;
  }
  if (value === null || typeof value !== "object") {
    return;
  }
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    const normalized = key.toLowerCase().replace(/[-\s]/g, "");
    if (RAW_PAYMENT_HEADER_KEYS.has(key.toLowerCase()) || RAW_PAYMENT_HEADER_KEYS.has(normalized)) {
      throw new TranscriptValidationError(
        "invalid_schema",
        `Refusing to write raw payment header field "${key}" into the transcript`
      );
    }
    walkForRawPaymentHeaders(child);
  }
}
