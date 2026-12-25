import { Router } from "express";
import { z } from "zod";
import type { DemoScenarioManifest } from "@query402/shared";
import { buildCapabilityMatrix, getSortedProviders, providers } from "../lib/pricing.js";
import { getAnalyticsSummary, getUsageEvents, getSettlementDigest } from "../lib/persistence.js";
import { config, getConfigSnapshot, getFacilitatorConfigured } from "../lib/config.js";
import { apiVersion, buildMetadata } from "../lib/build-metadata.js";
import { getCatalog } from "../services/query-service.js";
import {
  MAX_EXPORT_SIZE,
  MAX_PAYMENT_ATTEMPTS,
  MAX_USAGE_EVENTS
} from "../lib/storage/constants.js";
import { isStorageAvailable } from "../lib/storage/index.js";
import { checkFacilitatorSupported } from "../lib/facilitator-check.js";
import { isSchemaCurrent } from "../lib/storage/sqlite/store.js";
import { buildUsageEventsCsv } from "../lib/analytics-csv.js";
import { registry } from "../providers/index.js";
import type { UsageEventCursor } from "../lib/storage/types.js";
import {
  PRIVATE_RESULT_CACHE_CONTROL,
  PRIVATE_RESULT_VARY,
  RESULT_VERSION_HEADER,
  extractResultCallerKey,
  getVersionedQueryResult,
  ifNoneMatchMatchesEtag,
  isAuthorizedForResult,
  isValidTraceId,
  toVersionedResultEnvelope
} from "../lib/conditional-results.js";

export const publicRouter = Router();

// Conditional GET is supported only on the catalog and versioned result routes.
// Dropping the validator on other public routes prevents Express's automatic
// ETag handling from turning an unrelated request (for example If-None-Match: *)
// into a 304.
publicRouter.use((req, _res, next) => {
  if (req.path !== "/api/catalog" && !req.path.startsWith("/api/results/")) {
    delete req.headers["if-none-match"];
  }
  next();
});

function checkOverLimit(val: unknown): boolean {
  if (val === undefined || val === null || val === "") return false;
  const num = Number(val);
  return !Number.isNaN(num) && num > MAX_EXPORT_SIZE;
}

const overLimitErrorPayload = {
  error: "over_limit_export_size",
  message: `Export row limit exceeds maximum allowed size of ${MAX_EXPORT_SIZE}`,
  max: MAX_EXPORT_SIZE
};

const usageQuerySchema = z
  .object({
    limit: z.coerce.number().int().min(1).max(MAX_USAGE_EVENTS).optional(),
    offset: z.coerce.number().int().min(0).optional(),
    cursor: z.string().optional()
  })
  .superRefine((query, context) => {
    if (query.cursor !== undefined && query.offset !== undefined) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["cursor"],
        message: "cursor cannot be combined with offset"
      });
    }
    if (query.cursor !== undefined && !decodeUsageCursor(query.cursor)) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["cursor"],
        message: "cursor is malformed"
      });
    }
  });

function decodeUsageCursor(value: string): UsageEventCursor | null {
  if (!value || value.length > 1024 || !/^[A-Za-z0-9_-]+$/.test(value)) {
    return null;
  }

  try {
    const decoded = Buffer.from(value, "base64url").toString("utf8");
    if (Buffer.from(decoded).toString("base64url") !== value) {
      return null;
    }

    const parsed: unknown = JSON.parse(decoded);
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      Array.isArray(parsed) ||
      !("createdAt" in parsed) ||
      !("id" in parsed) ||
      typeof parsed.createdAt !== "string" ||
      typeof parsed.id !== "string" ||
      parsed.id.length === 0 ||
      parsed.id.length > 256 ||
      !Number.isFinite(Date.parse(parsed.createdAt)) ||
      new Date(parsed.createdAt).toISOString() !== parsed.createdAt
    ) {
      return null;
    }

    return { createdAt: parsed.createdAt, id: parsed.id };
  } catch {
    return null;
  }
}

function encodeUsageCursor(cursor: UsageEventCursor): string {
  return Buffer.from(JSON.stringify(cursor)).toString("base64url");
}

const analyticsQuerySchema = z.object({
  recentUsageLimit: z.coerce.number().int().min(1).max(MAX_USAGE_EVENTS).optional(),
  recentPaymentLimit: z.coerce.number().int().min(1).max(MAX_PAYMENT_ATTEMPTS).optional()
});

const analyticsCsvExportQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(MAX_EXPORT_SIZE).optional()
});

function stripWeakEtag(value: string): string {
  return value
    .trim()
    .replace(/^W\//, "")
    .replace(/^"(.*)"$/, "$1");
}

/**
 * Evaluate If-None-Match for the catalog only. Weak and strong tags compare
 * by revision value because the revision is a content hash.
 */
export function ifNoneMatchMatches(
  header: string | string[] | undefined,
  revision: string
): boolean {
  if (!header) {
    return false;
  }

  const values = Array.isArray(header) ? header : [header];
  for (const value of values) {
    for (const candidate of value.split(",")) {
      const trimmed = candidate.trim();
      if (trimmed === "*" || stripWeakEtag(trimmed) === revision) {
        return true;
      }
    }
  }

  return false;
}

publicRouter.get("/health", (_req, res) => {
  res.json({
    ok: true,
    service: "query402-api",
    version: apiVersion,
    nodeEnv: config.NODE_ENV,
    network: config.STELLAR_NETWORK,
    sponsorshipEnabled: config.sponsorshipEnabled,
    demoMode: config.demoMode,
    timestamp: new Date().toISOString(),
    uptimeSeconds: process.uptime(),
    diagnostics: getConfigSnapshot()
  });
});

publicRouter.get("/api/readiness", async (_req, res) => {
  const facilitatorSupported = await checkFacilitatorSupported();
  let schemaReady = config.analyticsStorage !== "sqlite";
  if (config.analyticsStorage === "sqlite") {
    try {
      schemaReady = isSchemaCurrent(config.analyticsDbPath);
    } catch {
      schemaReady = false;
    }
  }

  const providersByMode = {
    live: providers.filter((p) => p.sourceType === "live").length,
    fallback: providers.filter((p) => p.sourceType !== "live").length
  };

  res.status(schemaReady ? 200 : 503).json({
    ok: schemaReady,
    schemaReady,
    version: buildMetadata.version,
    gitCommit: buildMetadata.gitCommit,
    buildTime: buildMetadata.buildTime,
    timestamp: new Date().toISOString(),
    uptimeSeconds: process.uptime(),
    demoMode: config.demoMode,
    network: config.STELLAR_NETWORK,
    facilitatorConfigured: getFacilitatorConfigured(),
    facilitatorSupported: facilitatorSupported.ok,
    providersByMode,
    storageAvailable: isStorageAvailable()
  });
});

publicRouter.get("/api/providers", (_req, res) => {
  res.set("Cache-Control", "no-store");
  res.json({ providers: getSortedProviders() });
});

publicRouter.get("/api/providers/circuit-breakers", (_req, res) => {
  res.set("Cache-Control", "no-store");
  const providerIds = getSortedProviders()
    .filter((provider) => provider.enabled)
    .map((provider) => provider.id);
  res.json(registry.getCircuitBreakerSnapshot(providerIds));
});

publicRouter.get("/api/catalog", (req, res) => {
  const catalog = getCatalog();
  const etag = `"${catalog.revision}"`;

  res.set("Cache-Control", "no-store");
  res.set("ETag", etag);

  if (ifNoneMatchMatches(req.headers["if-none-match"], catalog.revision)) {
    return res.status(304).end();
  }

  res.json(catalog);
});

publicRouter.get("/api/matrix", (_req, res) => {
  res.set("Cache-Control", "no-store");
  res.json({
    updatedAt: new Date().toISOString(),
    providers: buildCapabilityMatrix()
  });
});

publicRouter.get("/api/usage", async (req, res, next) => {
  try {
    if (checkOverLimit(req.query.limit)) {
      return res.status(400).json(overLimitErrorPayload);
    }

    const parsed = usageQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error.flatten() });
    }

    const requestedLimit = parsed.data.limit ?? MAX_USAGE_EVENTS;
    const usage = await getUsageEvents({
      limit: requestedLimit + 1,
      offset: parsed.data.offset,
      cursor: parsed.data.cursor ? decodeUsageCursor(parsed.data.cursor)! : undefined
    });
    const hasMore = usage.length > requestedLimit;
    const page = hasMore ? usage.slice(0, requestedLimit) : usage;
    const lastEvent = page.at(-1);

    res.json({
      usage: page,
      pagination: {
        limit: parsed.data.limit ?? (parsed.data.cursor ? requestedLimit : page.length),
        offset: parsed.data.offset ?? 0,
        count: page.length,
        ...(parsed.data.offset === undefined
          ? {
              nextCursor:
                hasMore && lastEvent
                  ? encodeUsageCursor({ createdAt: lastEvent.createdAt, id: lastEvent.id })
                  : null
            }
          : {})
      }
    });
  } catch (error) {
    next(error);
  }
});

publicRouter.get("/api/analytics", async (req, res, next) => {
  try {
    if (
      checkOverLimit(req.query.recentUsageLimit) ||
      checkOverLimit(req.query.recentPaymentLimit)
    ) {
      return res.status(400).json(overLimitErrorPayload);
    }

    const parsed = analyticsQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error.flatten() });
    }

    const analytics = await getAnalyticsSummary({
      recentUsageLimit: parsed.data.recentUsageLimit,
      recentPaymentLimit: parsed.data.recentPaymentLimit
    });
    res.json(analytics);
  } catch (error) {
    next(error);
  }
});

publicRouter.get("/api/analytics/export.csv", async (req, res, next) => {
  try {
    if (checkOverLimit(req.query.limit)) {
      return res.status(400).json(overLimitErrorPayload);
    }

    const parsed = analyticsCsvExportQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error.flatten() });
    }

    const usage = await getUsageEvents({ limit: parsed.data.limit ?? MAX_EXPORT_SIZE });
    const csv = buildUsageEventsCsv(usage);

    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", 'attachment; filename="query402-analytics.csv"');
    res.setHeader("Cache-Control", "no-store");
    res.send(csv);
  } catch (error) {
    next(error);
  }
});

publicRouter.get("/api/audit/digest", async (_req, res, next) => {
  try {
    const digest = await getSettlementDigest();
    res.json(digest);
  } catch (error) {
    next(error);
  }
});

const DEMO_SCENARIO_MANIFEST: DemoScenarioManifest = {
  scenarios: [
    {
      id: "search-provider-comparison",
      mode: "search",
      recommendedProvider: "search.basic",
      sampleQuery: "latest stellar x402 updates",
      expectedEvidenceFields: [
        "providerId",
        "providerName",
        "priceUsd",
        "latencyMs",
        "timestamp",
        "traceId",
        "items",
        "source",
        "execution"
      ],
      worksInDemoMode: true,
      worksInRealMode: true
    },
    {
      id: "news-payment-flow",
      mode: "news",
      recommendedProvider: "news.fast",
      sampleQuery: "stablecoin micropayments",
      expectedEvidenceFields: [
        "providerId",
        "providerName",
        "priceUsd",
        "latencyMs",
        "timestamp",
        "traceId",
        "items",
        "source",
        "execution"
      ],
      worksInDemoMode: true,
      worksInRealMode: true
    },
    {
      id: "scrape-result-display",
      mode: "scrape",
      recommendedProvider: "scrape.page",
      sampleQuery: "https://developers.stellar.org",
      expectedEvidenceFields: [
        "providerId",
        "providerName",
        "priceUsd",
        "latencyMs",
        "timestamp",
        "traceId",
        "items",
        "source",
        "execution"
      ],
      worksInDemoMode: true,
      worksInRealMode: true
    }
  ]
};

publicRouter.get("/api/scenarios", (_req, res) => {
  res.json(DEMO_SCENARIO_MANIFEST);
});

/**
 * Conditional, versioned query result retrieval.
 *
 * Enforces payer authorization before evaluating If-None-Match so an
 * unauthorized caller cannot probe whether an ETag matches via 304.
 * Authorized responses use private revalidation headers so shared proxies
 * never cache paid results while private clients can revalidate with ETags.
 */
publicRouter.get("/api/results/:traceId", (req, res) => {
  const traceId = typeof req.params.traceId === "string" ? req.params.traceId.trim() : "";
  if (!isValidTraceId(traceId)) {
    res.set("Cache-Control", "no-store");
    return res.status(400).json({
      error: "Invalid traceId parameter",
      errorCode: "invalid_trace_id"
    });
  }

  const callerKey = extractResultCallerKey(req);
  if (!callerKey) {
    res.set("Cache-Control", "no-store");
    return res.status(401).json({
      error: "Authorization required to read query results",
      errorCode: "unauthorized"
    });
  }

  const record = getVersionedQueryResult(traceId);
  if (!record) {
    res.set("Cache-Control", "no-store");
    return res.status(404).json({
      error: "Query result not found",
      errorCode: "result_not_found"
    });
  }

  if (!isAuthorizedForResult(record, callerKey)) {
    res.set("Cache-Control", "no-store");
    return res.status(403).json({
      error: "Caller is not authorized to read this query result",
      errorCode: "forbidden"
    });
  }

  res.set("Cache-Control", PRIVATE_RESULT_CACHE_CONTROL);
  res.set("Vary", PRIVATE_RESULT_VARY);
  res.set("ETag", record.etag);
  res.set(RESULT_VERSION_HEADER, String(record.version));

  if (ifNoneMatchMatchesEtag(req.headers["if-none-match"], record.etag)) {
    return res.status(304).end();
  }

  return res.status(200).json(toVersionedResultEnvelope(record));
});
