import { createHash, timingSafeEqual } from "node:crypto";
import type { Request } from "express";
import type { VersionedQueryResultEnvelope } from "@query402/shared";
import { getSponsorshipDb } from "./sponsorship/store.js";

export const PRIVATE_RESULT_CACHE_CONTROL = "private, no-cache, must-revalidate";
export const PRIVATE_RESULT_VARY = "x-query402-payer, authorization";
export const RESULT_VERSION_HEADER = "x-query402-result-version";
export const RESULT_PAYER_HEADER = "x-query402-payer";

const SAFE_TRACE_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;

export interface VersionedQueryResultRecord {
  traceId: string;
  ownerKeyHash: string;
  version: number;
  etag: string;
  payload: unknown;
  updatedAt: string;
}

function ensureConditionalResultsTable(): void {
  const database = getSponsorshipDb();
  database.exec(`
    CREATE TABLE IF NOT EXISTS query_result_versions (
      trace_id TEXT PRIMARY KEY,
      owner_key_hash TEXT NOT NULL,
      version INTEGER NOT NULL,
      etag TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `);
}

export function isValidTraceId(traceId: string): boolean {
  return SAFE_TRACE_ID_PATTERN.test(traceId);
}

export function normalizeOwnerKey(ownerKey: string | undefined | null): string | null {
  if (!ownerKey) {
    return null;
  }
  const trimmed = ownerKey.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function hashOwnerKey(ownerKey: string): string {
  return createHash("sha256").update(ownerKey.trim()).digest("hex");
}

export function computeResultEtag(input: {
  traceId: string;
  version: number;
  payloadJson: string;
}): string {
  const digest = createHash("sha256")
    .update(`${input.traceId}\n${input.version}\n${input.payloadJson}`)
    .digest("hex")
    .slice(0, 32);
  return `"v${input.version}-${digest}"`;
}

/**
 * Extract the caller's payer identity from `x-query402-payer` or
 * `Authorization: Bearer <payer>`. Returns null when absent or empty.
 */
export function extractResultCallerKey(req: Request): string | null {
  const payerHeader = normalizeOwnerKey(req.header(RESULT_PAYER_HEADER));
  if (payerHeader) {
    return payerHeader;
  }

  const authHeader = req.header("authorization")?.trim();
  if (authHeader && /^bearer\s+/i.test(authHeader)) {
    return normalizeOwnerKey(authHeader.replace(/^bearer\s+/i, ""));
  }

  return null;
}

export function isAuthorizedForResult(
  record: VersionedQueryResultRecord,
  callerKey: string | null
): boolean {
  const normalized = normalizeOwnerKey(callerKey);
  if (!normalized) {
    return false;
  }

  const callerHash = hashOwnerKey(normalized);
  const expectedBuf = Buffer.from(record.ownerKeyHash, "hex");
  const actualBuf = Buffer.from(callerHash, "hex");
  if (expectedBuf.length !== actualBuf.length) {
    return false;
  }

  return timingSafeEqual(expectedBuf, actualBuf);
}

function stripEtagDecorators(value: string): string {
  return value
    .trim()
    .replace(/^W\//, "")
    .replace(/^"(.*)"$/, "$1");
}

/**
 * Evaluate If-None-Match against a versioned result ETag.
 * Supports `*`, strong/weak quoted tags, and comma-separated tag lists.
 */
export function ifNoneMatchMatchesEtag(
  header: string | string[] | undefined,
  etag: string
): boolean {
  if (!header) {
    return false;
  }

  const target = stripEtagDecorators(etag);
  const values = Array.isArray(header) ? header : [header];
  for (const value of values) {
    for (const candidate of value.split(",")) {
      const trimmed = candidate.trim();
      if (trimmed === "*" || stripEtagDecorators(trimmed) === target) {
        return true;
      }
    }
  }

  return false;
}

/**
 * Persist or advance a versioned query result bound to its payer identity.
 * If the same traceId is saved again with identical payload JSON, the version
 * and ETag remain stable; when the payload changes, the version increments and
 * a new ETag is issued.
 */
export function saveVersionedQueryResult(input: {
  traceId: string;
  ownerKey: string;
  payload: unknown;
}): VersionedQueryResultRecord {
  const normalizedOwner = normalizeOwnerKey(input.ownerKey);
  if (!normalizedOwner) {
    throw new Error("ownerKey is required to store a versioned query result");
  }

  ensureConditionalResultsTable();
  const database = getSponsorshipDb();
  const ownerKeyHash = hashOwnerKey(normalizedOwner);
  const payloadJson = JSON.stringify(input.payload);
  const now = new Date().toISOString();

  const existing = database
    .prepare(
      `SELECT trace_id, owner_key_hash, version, etag, payload_json, updated_at
       FROM query_result_versions
       WHERE trace_id = ?`
    )
    .get(input.traceId) as
    | {
        trace_id: string;
        owner_key_hash: string;
        version: number;
        etag: string;
        payload_json: string;
        updated_at: string;
      }
    | undefined;

  if (existing) {
    if (existing.owner_key_hash !== ownerKeyHash) {
      throw new Error("Cannot overwrite versioned query result owned by a different caller");
    }

    if (existing.payload_json === payloadJson) {
      return {
        traceId: existing.trace_id,
        ownerKeyHash: existing.owner_key_hash,
        version: existing.version,
        etag: existing.etag,
        payload: JSON.parse(existing.payload_json) as unknown,
        updatedAt: existing.updated_at
      };
    }

    const nextVersion = existing.version + 1;
    const nextEtag = computeResultEtag({
      traceId: input.traceId,
      version: nextVersion,
      payloadJson
    });

    database
      .prepare(
        `UPDATE query_result_versions
         SET version = ?, etag = ?, payload_json = ?, updated_at = ?
         WHERE trace_id = ?`
      )
      .run(nextVersion, nextEtag, payloadJson, now, input.traceId);

    return {
      traceId: input.traceId,
      ownerKeyHash,
      version: nextVersion,
      etag: nextEtag,
      payload: input.payload,
      updatedAt: now
    };
  }

  const version = 1;
  const etag = computeResultEtag({
    traceId: input.traceId,
    version,
    payloadJson
  });

  database
    .prepare(
      `INSERT INTO query_result_versions
         (trace_id, owner_key_hash, version, etag, payload_json, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`
    )
    .run(input.traceId, ownerKeyHash, version, etag, payloadJson, now);

  return {
    traceId: input.traceId,
    ownerKeyHash,
    version,
    etag,
    payload: input.payload,
    updatedAt: now
  };
}

export function getVersionedQueryResult(traceId: string): VersionedQueryResultRecord | null {
  ensureConditionalResultsTable();
  const database = getSponsorshipDb();
  const row = database
    .prepare(
      `SELECT trace_id, owner_key_hash, version, etag, payload_json, updated_at
       FROM query_result_versions
       WHERE trace_id = ?`
    )
    .get(traceId) as
    | {
        trace_id: string;
        owner_key_hash: string;
        version: number;
        etag: string;
        payload_json: string;
        updated_at: string;
      }
    | undefined;

  if (!row) {
    return null;
  }

  return {
    traceId: row.trace_id,
    ownerKeyHash: row.owner_key_hash,
    version: row.version,
    etag: row.etag,
    payload: JSON.parse(row.payload_json) as unknown,
    updatedAt: row.updated_at
  };
}

export function toVersionedResultEnvelope(
  record: VersionedQueryResultRecord
): VersionedQueryResultEnvelope {
  return {
    traceId: record.traceId,
    version: record.version,
    etag: record.etag,
    updatedAt: record.updatedAt,
    data: record.payload
  };
}
