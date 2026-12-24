import type { Query402Receipt, QueryMode, QueryResult } from "@query402/shared";
import {
  buildTransactionLink,
  query402ReceiptSchema,
  DEFAULT_TIMESTAMP_MAX_AGE_MS,
  isFreshTimestamp,
  isExpiredTimestamp
} from "@query402/shared";
import type { PaidQueryResponse, PublicPaymentEvidence } from "../types.js";

/**
 * User-selected payment mode. `"demo"` is inferred from the receipt itself
 * (the API stamped the response with `evidence.kind === "demo"`).
 */
export type ReceiptPaymentMode = "wallet" | "sponsored" | "demo";

const RECEIPT_SCHEMA = "query402.receipt.v1" as const;

export interface BuildReceiptInput {
  /** Successful API response from one paid demo/query run. */
  response: PaidQueryResponse;
  /** User-selected payment mode at the moment the query ran. */
  userPaymentMode: "wallet" | "sponsored";
  /** Optional override for the generation timestamp (used by tests). */
  generatedAt?: Date;
  /** Optional clock override for freshness checks (used by tests). */
  now?: Date | number;
}

function normalizeStatus(
  status: string | undefined
): "verified" | "settled" | "failed" | "demo-paid" | null {
  switch (status) {
    case "verified":
    case "settled":
    case "failed":
    case "demo-paid":
      return status;
    default:
      // Includes the `"settlement-pending"` interim status the API can produce
      // before any settlement confirmation; we surface it as `null` rather than
      // expose an internal-only state.
      return null;
  }
}

function normalizeKind(
  kind: PaymentEvidenceKind | undefined
): "demo" | "verified" | "settled" | "failed" | null {
  switch (kind) {
    case "demo":
    case "verified":
    case "settled":
    case "failed":
      return kind;
    default:
      return null;
  }
}

type PaymentEvidenceKind = PublicPaymentEvidence["kind"];

/**
 * Build a public, paste-into-a-public-SCF-issue JSON receipt from the latest
 * paid query response. NEVER include:
 *  - full base64 payment headers (would leak the signed payment payload),
 *  - facilitator responses (could leak signed auth entries),
 *  - facilitator API keys, raw wallet secrets, or grant signatures,
 *  - sponsorship grant or challenge responses,
 *  - the payer wallet address (public on-chain, but never paste-able by design).
 *
 * Missing payment fields render as `null` here so the JSON stays diff-friendly
 * in code review and SCF issue threads.
 */
export function buildReceipt(input: BuildReceiptInput): Query402Receipt {
  const { response, userPaymentMode } = input;
  const generatedAt = (input.generatedAt ?? new Date()).toISOString();
  const evidence: PublicPaymentEvidence | undefined = response.payment?.evidence;
  const kind = normalizeKind(evidence?.kind);
  const status = normalizeStatus(evidence?.status);
  const transactionHash = evidence?.transactionHash ?? null;
  const network = evidence?.network ?? response.payment?.network ?? null;
  const paymentMode: ReceiptPaymentMode = kind === "demo" ? "demo" : userPaymentMode;
  const now = input.now ?? new Date();
  const proofTimestamp = response.result.timestamp;
  const expired = isExpiredTimestamp(proofTimestamp, now);
  const paidStatus = expired ? null : status;

  return {
    schema: RECEIPT_SCHEMA,
    generatedAt,
    mode: response.result.mode satisfies QueryMode,
    providerId: response.result.providerId,
    providerName: response.result.providerName,
    quotedPriceUsd: response.result.priceUsd,
    traceId: response.result.traceId,
    resultTimestamp: response.result.timestamp,
    payment: {
      mode: paymentMode,
      status: paidStatus,
      evidenceKind: kind,
      transactionHash,
      network
    }
  };
}

/**
 * Serialize a receipt to a stable, human-readable JSON string. Stable key
 * ordering means repeated exports diff cleanly in code review.
 */
export function serializeReceipt(receipt: Query402Receipt): string {
  return `${JSON.stringify(receipt, null, 2)}\n`;
}

/**
 * Build a safe filename for the downloaded JSON receipt. Avoids leaking
 * provider ids into the path beyond a short slug.
 */
export function receiptFilename(receipt: Query402Receipt, generatedAt?: Date): string {
  const stamp = (generatedAt ?? new Date(receipt.generatedAt)).toISOString().replace(/[:.]/g, "-");
  const providerSlug = receipt.providerId.replace(/[^a-z0-9_.-]/gi, "_");
  return `query402-receipt-${receipt.mode}-${providerSlug}-${stamp}.json`;
}

export interface CopyReceiptResult {
  ok: boolean;
  method: "clipboard" | "fallback";
  bytes: number;
}

/**
 * Copy the receipt to the clipboard with a download fallback. The fallback
 * triggers automatically when the Clipboard API is unavailable (older
 * browsers, restrictive iframes, missing permissions).
 */
export async function copyReceiptToClipboard(receipt: Query402Receipt): Promise<CopyReceiptResult> {
  const json = serializeReceipt(receipt);
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(json);
      return { ok: true, method: "clipboard", bytes: json.length };
    } catch {
      // fall through to download fallback
    }
  }
  downloadReceipt(receipt, json);
  return { ok: true, method: "fallback", bytes: json.length };
}

/**
 * Trigger a JSON file download for the receipt. SSR/no-DOM callers can no-op
 * via `typeof document === "undefined" `.
 */
export function downloadReceipt(
  receipt: Query402Receipt,
  payload?: string,
  generatedAt?: Date
): void {
  if (
    typeof document === "undefined" ||
    typeof URL === "undefined" ||
    typeof Blob === "undefined"
  ) {
    return;
  }
  const json = payload ?? serializeReceipt(receipt);
  const blob = new Blob([json], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = receiptFilename(receipt, generatedAt);
  anchor.rel = "noopener";
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  URL.revokeObjectURL(url);
}

/**
 * Validate an unknown value as a Query402 receipt. Invalid shapes return null
 * rather than throwing so UI callers can hide the paid banner cleanly.
 */
export function validateReceipt(input: unknown): Query402Receipt | null {
  const parsed = query402ReceiptSchema.safeParse(input);
  return parsed.success ? parsed.data : null;
}

/**
 * A receipt is current when its `generatedAt` passes the shared freshness
 * helper. The proof timestamp is the receipt generation time — not the older
 * result timestamp — so an otherwise-valid export is not hidden solely because
 * the underlying query finished earlier in the freshness window.
 */
export function isReceiptProofFresh(
  receipt: Query402Receipt,
  now: Date | number = Date.now(),
  maxAgeMs = DEFAULT_TIMESTAMP_MAX_AGE_MS
): boolean {
  return isFreshTimestamp(receipt.generatedAt, now, maxAgeMs);
}

export type PaymentEvidenceGate = {
  show: boolean;
  reason: "ok" | "invalid_receipt" | "stale_receipt" | "missing_receipt";
  receipt: Query402Receipt | null;
};

export type PaymentEvidenceObservationStatus =
  "available" | "missing" | "conflict" | "stale" | "unknown";

export interface PaymentEvidenceObservation {
  id: string;
  key: string;
  label: string;
  title: string;
  name: string;
  timestamp: string | null;
  time: string | null;
  at: string | null;
  value: string | null;
  status: PaymentEvidenceObservationStatus;
  state: PaymentEvidenceObservationStatus;
  kind: PaymentEvidenceObservationStatus;
  detail: string;
  description: string;
  note: string;
  fresh: boolean;
  isFresh: boolean;
  stale: boolean;
}

export type PaymentEvidenceTimelineEntry = PaymentEvidenceObservation;
export type EvidenceObservation = PaymentEvidenceObservation;
export type TimelineObservation = PaymentEvidenceObservation;

/**
 * Derive ordered observations from a public receipt using shared freshness
 * helpers. Missing times and conflicting chronology are labeled explicitly.
 * Settlement is never inferred from a successful query result.
 */
export function buildPaymentEvidenceTimeline(
  receipt: Query402Receipt | null | undefined,
  now: Date | number = Date.now(),
  maxAgeMs = DEFAULT_TIMESTAMP_MAX_AGE_MS
): PaymentEvidenceObservation[] {
  const observations: PaymentEvidenceObservation[] = [];
  if (!receipt) {
    return observations;
  }

  const resultTs = receipt.resultTimestamp;
  const generatedTs = receipt.generatedAt;
  const resultFresh = isFreshTimestamp(resultTs, now, maxAgeMs);
  const generatedFresh = isFreshTimestamp(generatedTs, now, maxAgeMs);

  const resultMissing = parseTimestampShared(resultTs) === null;
  const generatedMissing = parseTimestampShared(generatedTs) === null;

  const makeObs = (
    id: string,
    label: string,
    timestamp: string | null,
    status: PaymentEvidenceObservationStatus,
    detail: string,
    fresh: boolean
  ): PaymentEvidenceObservation => ({
    id,
    key: id,
    label,
    title: label,
    name: label,
    timestamp,
    time: timestamp,
    at: timestamp,
    value: timestamp,
    status,
    state: status,
    kind: status,
    detail,
    description: detail,
    note: detail,
    fresh,
    isFresh: fresh,
    stale: !fresh
  });

  observations.push(
    makeObs(
      "result-produced",
      "Result produced",
      resultMissing ? null : resultTs,
      resultMissing ? "missing" : resultFresh ? "available" : "stale",
      resultMissing
        ? "Result time is missing; cannot establish when the result was produced."
        : resultFresh
          ? "Result timestamp is within the freshness window."
          : "Result timestamp is stale or outside the freshness window.",
      resultFresh
    )
  );

  observations.push(
    makeObs(
      "receipt-generated",
      "Receipt generated",
      generatedMissing ? null : generatedTs,
      generatedMissing ? "missing" : generatedFresh ? "available" : "stale",
      generatedMissing
        ? "Receipt generation time is missing."
        : generatedFresh
          ? "Receipt generation timestamp is within the freshness window."
          : "Receipt generation timestamp is stale or outside the freshness window.",
      generatedFresh
    )
  );

  // Conflicting chronology: receipt generated before result produced.
  const resultMs = parseTimestampShared(resultTs);
  const generatedMs = parseTimestampShared(generatedTs);
  if (resultMs !== null && generatedMs !== null && generatedMs < resultMs) {
    observations.push(
      makeObs(
        "chronology-conflict",
        "Conflicting chronology",
        generatedTs,
        "conflict",
        "Receipt was generated before the result timestamp; clock skew or conflicting chronology.",
        false
      )
    );
  }

  // Payment status is reported as known/unknown without inferring settlement.
  const paymentStatus = receipt.payment.status;
  observations.push(
    makeObs(
      "payment-status",
      "Payment status",
      generatedMissing ? null : generatedTs,
      paymentStatus ? "available" : "unknown",
      paymentStatus
        ? `Known payment status: ${paymentStatus}. A successful query does not imply settlement.`
        : "Payment status is unknown; not inferred from a successful query.",
      generatedFresh
    )
  );

  // Order observations by timestamp ascending, missing last.
  observations.sort((a, b) => {
    const aMs = parseTimestampShared(a.timestamp);
    const bMs = parseTimestampShared(b.timestamp);
    if (aMs === null && bMs === null) return 0;
    if (aMs === null) return 1;
    if (bMs === null) return -1;
    return aMs - bMs;
  });

  return observations;
}

function parseTimestampShared(value: unknown): number | null {
  if (typeof value !== "string" || value.trim().length === 0) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Gate for the payment evidence banner: the receipt must validate and the
 * shared freshness check must say the proof is still current.
 */
export function evaluatePaymentEvidenceGate(
  input: unknown,
  now: Date | number = Date.now(),
  maxAgeMs = DEFAULT_TIMESTAMP_MAX_AGE_MS
): PaymentEvidenceGate {
  if (input === null || input === undefined) {
    return { show: false, reason: "missing_receipt", receipt: null };
  }

  const receipt = validateReceipt(input);
  if (!receipt) {
    return { show: false, reason: "invalid_receipt", receipt: null };
  }

  if (!isReceiptProofFresh(receipt, now, maxAgeMs)) {
    return { show: false, reason: "stale_receipt", receipt };
  }

  return { show: true, reason: "ok", receipt };
}

// --- Local receipt inspection (#368) -----------------------------------------
//
// Imported receipts are read in memory only. Nothing in this section performs a
// network request, writes to storage, or renders the raw payload: callers get a
// small allowlisted summary instead.

/** Hard cap for an imported receipt file. Larger files are rejected unread. */
export const MAX_RECEIPT_FILE_BYTES = 64 * 1024;

export type ReceiptInspectionStatus =
  | "valid"
  | "outdated"
  | "malformed"
  | "unsupported"
  | "oversized";

export type ReceiptEvidenceStatus =
  | "settled"
  | "verified"
  | "demo-paid"
  | "failed"
  | "unconfirmed";

export type ReceiptSettlementState = "settled" | "verified" | "demo" | "failed" | "unconfirmed";

export interface PublicExplorerReference {
  label: string;
  url: string;
}

export interface ReceiptInspectionSummary {
  generatedAt: string;
  resultTimestamp: string;
  mode: QueryMode;
  providerId: string;
  providerName: string;
  priceUsd: number;
  traceId: string;
  paymentMode: ReceiptPaymentMode;
  evidenceStatus: ReceiptEvidenceStatus;
  settlementState: ReceiptSettlementState;
  settlementConfirmed: boolean;
  transactionHash: string | null;
  network: string | null;
  explorerReferences: PublicExplorerReference[];
}

export interface ReceiptInspection {
  status: ReceiptInspectionStatus;
  /** Schema validity, independent of whether a payment actually settled. */
  structuralValidity: "valid" | "invalid";
  /** True only when the receipt carries a settled payment with a transaction hash. */
  settlementConfirmed: boolean;
  message: string;
  byteLength: number;
  receipt: Query402Receipt | null;
  summary: ReceiptInspectionSummary | null;
  warnings: string[];
}

export interface ReceiptInspectionOptions {
  now?: Date | number;
  maxAgeMs?: number;
  maxBytes?: number;
}

export interface ReceiptFileLike {
  name?: string;
  size?: number;
  text: () => Promise<string>;
}

const TRANSACTION_HASH_PATTERN = /^[0-9a-f]{64}$/i;

function encodedByteLength(text: string): number {
  if (typeof TextEncoder === "undefined") {
    return text.length;
  }
  return new TextEncoder().encode(text).length;
}

function inspectionFailure(
  status: Exclude<ReceiptInspectionStatus, "valid" | "outdated">,
  message: string,
  byteLength: number,
  warnings: string[] = []
): ReceiptInspection {
  return {
    status,
    structuralValidity: "invalid",
    settlementConfirmed: false,
    message,
    byteLength,
    receipt: null,
    summary: null,
    warnings
  };
}

function formatIssues(issues: Array<{ path: Array<string | number>; message: string }>): string {
  return issues
    .slice(0, 5)
    .map((issue) => `${issue.path.join(".") || "receipt"}: ${issue.message}`)
    .join("; ");
}

function resolveSettlement(
  receipt: Query402Receipt
): { state: ReceiptSettlementState; confirmed: boolean } {
  const status = receipt.payment.status;
  const kind = receipt.payment.evidenceKind;
  const transactionHash = receipt.payment.transactionHash;

  if (kind === "demo" || status === "demo-paid" || receipt.payment.mode === "demo") {
    return { state: "demo", confirmed: false };
  }
  if (status === "failed" || kind === "failed") {
    return { state: "failed", confirmed: false };
  }
  if (status === "settled") {
    return transactionHash
      ? { state: "settled", confirmed: true }
      : { state: "unconfirmed", confirmed: false };
  }
  if (status === "verified") {
    return { state: "verified", confirmed: false };
  }
  return { state: "unconfirmed", confirmed: false };
}

function buildExplorerReferences(receipt: Query402Receipt): {
  references: PublicExplorerReference[];
  warnings: string[];
} {
  const transactionHash = receipt.payment.transactionHash;
  const network = receipt.payment.network;
  const warnings: string[] = [];

  if (!transactionHash) {
    return { references: [], warnings };
  }
  if (!TRANSACTION_HASH_PATTERN.test(transactionHash)) {
    return {
      references: [],
      warnings: ["Receipt transaction hash is not a supported Stellar hash; no explorer link."]
    };
  }
  if (!network) {
    return {
      references: [],
      warnings: ["Receipt has no network; no public explorer reference is available."]
    };
  }

  return {
    references: [{ label: "View transaction on Stellar Expert", url: buildTransactionLink(transactionHash, network) }],
    warnings
  };
}

function summarizeReceipt(receipt: Query402Receipt): {
  summary: ReceiptInspectionSummary;
  warnings: string[];
} {
  const settlement = resolveSettlement(receipt);
  const explorer = buildExplorerReferences(receipt);
  const warnings = [...explorer.warnings];
  if (settlement.state === "unconfirmed" && receipt.payment.status === "settled") {
    warnings.push("Payment is marked settled but has no transaction hash; settlement is unconfirmed.");
  }
  if (receipt.payment.status === null) {
    warnings.push("Receipt has no final payment status; settlement is unconfirmed.");
  }

  return {
    summary: {
      generatedAt: receipt.generatedAt,
      resultTimestamp: receipt.resultTimestamp,
      mode: receipt.mode,
      providerId: receipt.providerId,
      providerName: receipt.providerName,
      priceUsd: receipt.quotedPriceUsd,
      traceId: receipt.traceId,
      paymentMode: receipt.payment.mode,
      evidenceStatus: receipt.payment.status ?? "unconfirmed",
      settlementState: settlement.state,
      settlementConfirmed: settlement.confirmed,
      transactionHash: receipt.payment.transactionHash,
      network: receipt.payment.network,
      explorerReferences: explorer.references
    },
    warnings
  };
}

function inspectReceiptValue(
  value: unknown,
  byteLength: number,
  options: ReceiptInspectionOptions
): ReceiptInspection {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return inspectionFailure("malformed", "Receipt file must contain a JSON object.", byteLength);
  }

  const schema = (value as { schema?: unknown }).schema;
  if (typeof schema !== "string" || schema.length === 0) {
    return inspectionFailure(
      "malformed",
      "Receipt file is missing the Query402 receipt schema marker.",
      byteLength
    );
  }
  if (schema !== RECEIPT_SCHEMA) {
    if (/^query402\.receipt\.v\d+$/.test(schema)) {
      return inspectionFailure(
        "unsupported",
        `Unsupported receipt schema "${schema}". This build supports ${RECEIPT_SCHEMA}.`,
        byteLength
      );
    }
    return inspectionFailure(
      "malformed",
      `Unrecognized receipt schema "${schema}".`,
      byteLength
    );
  }

  const parsed = query402ReceiptSchema.safeParse(value);
  if (!parsed.success) {
    return inspectionFailure(
      "malformed",
      `Receipt schema validation failed (${formatIssues(parsed.error.issues)}).`,
      byteLength
    );
  }

  const receipt = parsed.data;
  const { summary, warnings } = summarizeReceipt(receipt);
  const now = options.now ?? Date.now();
  const maxAgeMs = options.maxAgeMs ?? DEFAULT_TIMESTAMP_MAX_AGE_MS;
  const fresh = isReceiptProofFresh(receipt, now, maxAgeMs);

  if (!fresh) {
    warnings.push(
      "Receipt is outside the freshness window; treat it as a historical record, not a current proof."
    );
  }

  return {
    status: fresh ? "valid" : "outdated",
    structuralValidity: "valid",
    settlementConfirmed: summary.settlementConfirmed,
    message: fresh
      ? "Receipt structure is valid. Settlement confirmation is shown separately below."
      : "Receipt structure is valid but the receipt is outdated.",
    byteLength,
    receipt,
    summary,
    warnings
  };
}

/**
 * Inspect a receipt JSON string without any network or storage access. The
 * caller receives only an allowlisted summary; the raw payload never reaches
 * the UI.
 */
export function inspectReceiptText(
  text: string,
  options: ReceiptInspectionOptions = {}
): ReceiptInspection {
  const maxBytes = options.maxBytes ?? MAX_RECEIPT_FILE_BYTES;
  const byteLength = encodedByteLength(text);

  if (byteLength > maxBytes) {
    return inspectionFailure(
      "oversized",
      `Receipt file is ${byteLength} bytes; the limit is ${maxBytes} bytes.`,
      byteLength
    );
  }
  if (text.trim().length === 0) {
    return inspectionFailure("malformed", "Receipt file is empty.", byteLength);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return inspectionFailure("malformed", "Receipt file is not valid JSON.", byteLength);
  }

  return inspectReceiptValue(parsed, byteLength, options);
}

/**
 * Read and inspect a local receipt file. `File`-like objects are supported so
 * the browser file input can be passed directly; tests can pass a small stub.
 * Oversized files are rejected from their reported size before `text()` runs.
 */
export async function inspectReceiptFile(
  file: ReceiptFileLike,
  options: ReceiptInspectionOptions = {}
): Promise<ReceiptInspection> {
  const maxBytes = options.maxBytes ?? MAX_RECEIPT_FILE_BYTES;
  if (typeof file.size === "number" && file.size > maxBytes) {
    return inspectionFailure(
      "oversized",
      `Receipt file is ${file.size} bytes; the limit is ${maxBytes} bytes.`,
      file.size
    );
  }

  let text: string;
  try {
    text = await file.text();
  } catch {
    return inspectionFailure("malformed", "Could not read the selected receipt file.", file.size ?? 0);
  }

  return inspectReceiptText(text, options);
}

// --- Printable summary (#372) -------------------------------------------------
//
// The print model is derived from the accepted receipt plus public result
// metadata. It is an explicit allowlist: query text, raw responses, wallet
// controls and private form data can never be added without changing this list.

export const PRINT_SUMMARY_FIELD_ALLOWLIST = [
  "generatedAt",
  "resultTimestamp",
  "mode",
  "providerId",
  "providerName",
  "priceUsd",
  "traceId",
  "paymentMode",
  "evidenceStatus",
  "settlementConfirmed",
  "isDemo",
  "isFallback",
  "source",
  "fallbackReason",
  "resultTitle",
  "citedDomains",
  "citationCount"
] as const;

export type PrintSummaryField = (typeof PRINT_SUMMARY_FIELD_ALLOWLIST)[number];

export interface QueryPrintSummary {
  generatedAt: string;
  resultTimestamp: string;
  mode: QueryMode;
  providerId: string;
  providerName: string;
  priceUsd: number;
  traceId: string;
  paymentMode: ReceiptPaymentMode;
  evidenceStatus: ReceiptEvidenceStatus;
  settlementConfirmed: boolean;
  isDemo: boolean;
  isFallback: boolean;
  source: string | null;
  fallbackReason: string | null;
  resultTitle: string | null;
  citedDomains: string[];
  citationCount: number;
}

export interface PrintResultMetadata {
  source?: string;
  execution?: {
    usedFallback?: boolean;
    fallbackReason?: string;
  };
  items?: ReadonlyArray<{ title?: string; url?: string }>;
}

const MAX_PRINT_TITLE_LENGTH = 200;
const MAX_PRINT_CITED_DOMAINS = 10;

function truncateText(value: string, maxLength: number): string {
  const trimmed = value.trim();
  return trimmed.length > maxLength ? `${trimmed.slice(0, maxLength - 1)}…` : trimmed;
}

function citeDomain(rawUrl: string | undefined): string | null {
  if (!rawUrl) {
    return null;
  }
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    return parsed.hostname.toLowerCase() || null;
  } catch {
    return null;
  }
}

/**
 * Build the privacy-safe print model. Only public receipt fields and a small
 * slice of result metadata are read; query text and raw responses are never
 * accepted as input.
 */
export function buildPrintSummary(input: {
  receipt: Query402Receipt;
  result?: PrintResultMetadata | QueryResult | null;
}): QueryPrintSummary {
  const { receipt } = input;
  const result = input.result ?? null;
  const items = result?.items ?? [];
  const domains = new Set<string>();

  for (const item of items) {
    const domain = citeDomain(item.url);
    if (domain) {
      domains.add(domain);
    }
  }

  const settlement = resolveSettlement(receipt);
  const evidenceStatus = receipt.payment.status ?? "unconfirmed";
  const isDemo =
    receipt.payment.mode === "demo" ||
    receipt.payment.evidenceKind === "demo" ||
    evidenceStatus === "demo-paid";
  const isFallback =
    result?.execution?.usedFallback === true ||
    (typeof result?.source === "string" && result.source !== "live");
  const firstTitle = items.find((item) => typeof item.title === "string" && item.title.trim());
  const source = typeof result?.source === "string" ? result.source : null;

  const summary: QueryPrintSummary = {
    generatedAt: receipt.generatedAt,
    resultTimestamp: receipt.resultTimestamp,
    mode: receipt.mode,
    providerId: receipt.providerId,
    providerName: receipt.providerName,
    priceUsd: receipt.quotedPriceUsd,
    traceId: receipt.traceId,
    paymentMode: receipt.payment.mode,
    evidenceStatus,
    settlementConfirmed: settlement.confirmed,
    isDemo,
    isFallback,
    source,
    fallbackReason:
      isFallback && typeof result?.execution?.fallbackReason === "string"
        ? truncateText(result.execution.fallbackReason, MAX_PRINT_TITLE_LENGTH)
        : null,
    resultTitle: firstTitle?.title ? truncateText(firstTitle.title, MAX_PRINT_TITLE_LENGTH) : null,
    citedDomains: [...domains].sort().slice(0, MAX_PRINT_CITED_DOMAINS),
    citationCount: items.length
  };

  return summary;
}
