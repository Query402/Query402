import { Router } from "express";
import { searchQuerySchema, newsQuerySchema, scrapeQuerySchema } from "@query402/shared";
import { executeQuery } from "../services/query-service.js";
import { handlePaidX402Route } from "../lib/idempotency/x402.js";
import { config } from "../lib/config.js";
import {
  savePaymentAttempt,
  saveUsageEvent,
  getDetailedAnalyticsData,
  getPaymentFailureBreakdownData,
  getDailySettledSpend,
  getSponsorshipUtilization
} from "../lib/persistence.js";
import {
  buildSponsorshipUtilizationCsv,
  SponsorshipUtilizationWindowError
} from "../lib/analytics-sponsorship-utilization.js";
import {
  DEFAULT_FAILURE_WINDOW_HOURS,
  MAX_FAILURE_WINDOW_HOURS
} from "../lib/payment-failure-breakdown.js";
import { getPaymentEvidence } from "../lib/payment-evidence.js";

export const protectedRouter = Router();

// Prevent browsers and proxies from caching sensitive payment evidence.
protectedRouter.use((_req, res, next) => {
  res.set("Cache-Control", "no-store");
  next();
});

protectedRouter.get("/x402/search", async (req, res, next) => {
  const parsed = searchQuerySchema.safeParse(req.query);
  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.flatten(), errorCode: "invalid_query" });
  }

  const evidence = getPaymentEvidence(req);
  const paymentReference =
    evidence?.kind === "settled" && evidence.transactionHash
      ? evidence.transactionHash
      : evidence?.kind === "demo"
        ? `demo:${req.path}:${parsed.data.provider}:${evidence.payer ?? "demo-agent"}`
        : undefined;

  return handlePaidX402Route(req, res, next, {
    mode: "search",
    route: "/x402/search",
    provider: parsed.data.provider,
    queryOrUrl: parsed.data.q,
    query: parsed.data.q,
    execute: () =>
      executeQuery({
        mode: "search",
        provider: parsed.data.provider,
        q: parsed.data.q,
        paymentReference
      })
  });
});

protectedRouter.get("/x402/news", async (req, res, next) => {
  const parsed = newsQuerySchema.safeParse(req.query);
  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.flatten(), errorCode: "invalid_query" });
  }

  const evidence = getPaymentEvidence(req);
  const paymentReference =
    evidence?.kind === "settled" && evidence.transactionHash
      ? evidence.transactionHash
      : evidence?.kind === "demo"
        ? `demo:${req.path}:${parsed.data.provider}:${evidence.payer ?? "demo-agent"}`
        : undefined;

  return handlePaidX402Route(req, res, next, {
    mode: "news",
    route: "/x402/news",
    provider: parsed.data.provider,
    queryOrUrl: parsed.data.q,
    query: parsed.data.q,
    execute: () =>
      executeQuery({
        mode: "news",
        provider: parsed.data.provider,
        q: parsed.data.q,
        paymentReference
      })
  });
});

protectedRouter.get("/x402/scrape", async (req, res, next) => {
  const parsed = scrapeQuerySchema.safeParse(req.query);
  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.flatten(), errorCode: "invalid_query" });
  }

  return handlePaidX402Route(req, res, next, {
    mode: "scrape",
    route: "/x402/scrape",
    provider: parsed.data.provider,
    queryOrUrl: parsed.data.url,
    url: parsed.data.url,
    execute: () =>
      executeQuery({
        mode: "scrape",
        provider: parsed.data.provider,
        url: parsed.data.url
      })
  });
});

/**
 * Detailed analytics endpoint - for authorized access only
 * Includes transaction hashes and payer key hashes (but never full addresses)
 * GET /x402/analytics/detailed?cursor=<cursor>&limit=<limit>&failureWindowHours=<hours>
 *
 * `paymentFailures` breaks payment failures down by provider, payment source and error code over
 * the last `failureWindowHours` (default 24, at most the analytics retention). It holds counts and
 * rates only, so it adds no field the response did not already allow.
 */
protectedRouter.get("/x402/analytics/detailed", async (_req, res, next) => {
  try {
    const cursor = typeof _req.query.cursor === "string" ? _req.query.cursor : undefined;
    const limit = typeof _req.query.limit === "string" ? parseInt(_req.query.limit, 10) : undefined;
    const rawWindow = _req.query.failureWindowHours;
    const failureWindowHours =
      rawWindow === undefined
        ? DEFAULT_FAILURE_WINDOW_HOURS
        : typeof rawWindow === "string" && /^\d{1,4}$/.test(rawWindow)
          ? Number(rawWindow)
          : NaN;

    if (
      !Number.isInteger(failureWindowHours) ||
      failureWindowHours < 1 ||
      failureWindowHours > MAX_FAILURE_WINDOW_HOURS
    ) {
      return res.status(400).json({
        error: "Invalid failureWindowHours parameter",
        message: `failureWindowHours must be a whole number between 1 and ${MAX_FAILURE_WINDOW_HOURS}`
      });
    }

    // Validate limit
    if (limit !== undefined && (isNaN(limit) || limit < 1 || limit > 100)) {
      return res.status(400).json({
        error: "Invalid limit parameter",
        message: "limit must be a number between 1 and 100"
      });
    }

    const fromParam = typeof _req.query.from === "string" ? _req.query.from : undefined;
    const toParam = typeof _req.query.to === "string" ? _req.query.to : undefined;

    const analytics = getDetailedAnalyticsData(cursor, limit);
    const paymentFailures = await getPaymentFailureBreakdownData(failureWindowHours);
    const dailySettledSpendByNetwork = await getDailySettledSpend();
    const sponsorshipUtilization = await getSponsorshipUtilization({
      from: fromParam,
      to: toParam
    });
    res.json({
      ...analytics,
      paymentFailures,
      dailySettledSpendByNetwork,
      sponsorshipUtilization
    });
  } catch (error) {
    if (error instanceof SponsorshipUtilizationWindowError) {
      return res.status(400).json({
        error: "Invalid sponsorship utilization window",
        message: error.message
      });
    }
    res.status(400).json({
      error: "Invalid analytics request"
    });
  }
});

protectedRouter.get("/x402/analytics/sponsorship-utilization.csv", async (req, res) => {
  try {
    const fromParam = typeof req.query.from === "string" ? req.query.from : undefined;
    const toParam = typeof req.query.to === "string" ? req.query.to : undefined;
    const report = await getSponsorshipUtilization({ from: fromParam, to: toParam });
    const csv = buildSponsorshipUtilizationCsv(report);

    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader(
      "Content-Disposition",
      'attachment; filename="query402-sponsorship-utilization.csv"'
    );
    res.setHeader("Cache-Control", "no-store");
    res.send(csv);
  } catch (error) {
    if (error instanceof SponsorshipUtilizationWindowError) {
      return res.status(400).json({
        error: "Invalid sponsorship utilization window",
        message: error.message
      });
    }
    res.status(400).json({
      error: "Invalid analytics request"
    });
  }
});
