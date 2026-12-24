/**
 * Offline receipt collection validation (Issue #381).
 *
 * Enumerates a bounded, stably sorted set of local JSON files, runs the
 * existing receipt validator with one reference time, and reports per-file
 * outcomes plus duplicate payment references. Never writes to transcripts and
 * never loads wallet or client configuration.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import {
  TranscriptValidationError,
  paymentReferenceOf,
  validateReceiptForTranscript
} from "./receipt-validation.js";

export const RECEIPT_COLLECTION_SCHEMA = "query402.receipt-collection.v1";
export const DEFAULT_MAX_RECEIPT_FILES = 100;
export const DEFAULT_MAX_RECEIPT_FILE_BYTES = 256 * 1024;

export type ReceiptFileStatus =
  | "valid"
  | "invalid_json"
  | "invalid_receipt"
  | "duplicate_payment_reference"
  | "too_large"
  | "unreadable";

export interface ReceiptFileOutcome {
  file: string;
  ok: boolean;
  status: ReceiptFileStatus;
  reason: string | null;
  providerId: string | null;
  paymentReference: string | null;
}

export interface DuplicatePaymentReference {
  paymentReference: string;
  files: string[];
}

export interface ReceiptCollectionReport {
  schema: typeof RECEIPT_COLLECTION_SCHEMA;
  directory: string;
  referenceTime: string;
  limits: { maxFiles: number; maxFileBytes: number };
  ok: boolean;
  truncated: boolean;
  totals: {
    discovered: number;
    validated: number;
    valid: number;
    invalid: number;
    duplicateReferences: number;
  };
  outcomes: ReceiptFileOutcome[];
  duplicatePaymentReferences: DuplicatePaymentReference[];
}

export interface ValidateReceiptCollectionOptions {
  directory: string;
  maxFiles?: number;
  maxFileBytes?: number;
  /** Single reference time applied to every receipt in the collection. */
  referenceTime?: Date | number | string;
}

function positiveInt(value: number | undefined, fallback: number): number {
  if (value === undefined) {
    return fallback;
  }
  if (!Number.isFinite(value) || value < 1) {
    return fallback;
  }
  return Math.floor(value);
}

function emptyOutcome(file: string, status: ReceiptFileStatus, reason: string): ReceiptFileOutcome {
  return {
    file,
    ok: false,
    status,
    reason,
    providerId: null,
    paymentReference: null
  };
}

/** Enumerate local JSON files in a stable, bounded order. */
export function listReceiptFiles(
  directory: string,
  maxFiles: number
): {
  files: string[];
  discovered: number;
  truncated: boolean;
} {
  const entries = fs
    .readdirSync(directory, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith(".json"))
    .map((entry) => entry.name)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const bounded = positiveInt(maxFiles, DEFAULT_MAX_RECEIPT_FILES);
  return {
    files: entries.slice(0, bounded),
    discovered: entries.length,
    truncated: entries.length > bounded
  };
}

export function validateReceiptCollection(
  options: ValidateReceiptCollectionOptions
): ReceiptCollectionReport {
  const rawReference = options.referenceTime ?? Date.now();
  const reference = rawReference instanceof Date ? rawReference : new Date(rawReference);
  const maxFiles = positiveInt(options.maxFiles, DEFAULT_MAX_RECEIPT_FILES);
  const maxFileBytes = positiveInt(options.maxFileBytes, DEFAULT_MAX_RECEIPT_FILE_BYTES);
  const { files, discovered, truncated } = listReceiptFiles(options.directory, maxFiles);

  const outcomes: ReceiptFileOutcome[] = [];
  const filesByReference = new Map<string, string[]>();

  for (const file of files) {
    const filePath = path.join(options.directory, file);
    let outcome: ReceiptFileOutcome;

    try {
      const stat = fs.statSync(filePath);
      if (stat.size > maxFileBytes) {
        outcome = emptyOutcome(file, "too_large", "file_too_large");
        outcomes.push(outcome);
        continue;
      }
    } catch {
      outcomes.push(emptyOutcome(file, "unreadable", "file_unreadable"));
      continue;
    }

    let raw: unknown;
    try {
      const text = fs.readFileSync(filePath, "utf8");
      raw = JSON.parse(text);
    } catch {
      // Deliberately omit parser detail and raw text so private content
      // never reaches the report.
      outcomes.push(emptyOutcome(file, "invalid_json", "invalid_json"));
      continue;
    }

    try {
      const receipt = validateReceiptForTranscript(raw, undefined, {
        referenceTime: reference
      });
      const paymentReference = paymentReferenceOf(receipt);
      const seenIn = paymentReference ? filesByReference.get(paymentReference) : undefined;
      if (paymentReference && seenIn) {
        seenIn.push(file);
        outcome = {
          file,
          ok: false,
          status: "duplicate_payment_reference",
          reason: "duplicate_payment_reference",
          providerId: receipt.providerId,
          paymentReference
        };
      } else {
        if (paymentReference) {
          filesByReference.set(paymentReference, [file]);
        }
        outcome = {
          file,
          ok: true,
          status: "valid",
          reason: null,
          providerId: receipt.providerId,
          paymentReference
        };
      }
    } catch (err) {
      const reason = err instanceof TranscriptValidationError ? err.reason : "invalid_schema";
      outcome = emptyOutcome(file, "invalid_receipt", reason);
    }

    outcomes.push(outcome);
  }

  const duplicatePaymentReferences: DuplicatePaymentReference[] = [...filesByReference.entries()]
    .filter(([, names]) => names.length > 1)
    .map(([paymentReference, names]) => ({ paymentReference, files: names }))
    .sort((a, b) =>
      a.paymentReference < b.paymentReference ? -1 : a.paymentReference > b.paymentReference ? 1 : 0
    );

  const valid = outcomes.filter((outcome) => outcome.ok).length;
  const invalid = outcomes.length - valid;

  return {
    schema: RECEIPT_COLLECTION_SCHEMA,
    directory: options.directory,
    referenceTime: reference.toISOString(),
    limits: { maxFiles, maxFileBytes },
    ok: invalid === 0 && !truncated,
    truncated,
    totals: {
      discovered,
      validated: outcomes.length,
      valid,
      invalid,
      duplicateReferences: duplicatePaymentReferences.length
    },
    outcomes,
    duplicatePaymentReferences
  };
}
