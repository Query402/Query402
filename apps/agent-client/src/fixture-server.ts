import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { encodePaymentRequiredHeader } from "@x402/core/http";
import { convertToTokenAmount } from "@x402/stellar";
import type {
  DemoPaymentEvidence,
  FailedPaymentEvidence,
  PaidRouteErrorCode,
  ProviderCapability,
  QueryMode,
  SettledPaymentEvidence
} from "@query402/shared";
import {
  buildFixtureQueryResult,
  DEFAULT_FIXTURE_PROVIDERS,
  FIXTURE_ASSET,
  FIXTURE_FACILITATOR_URL,
  FIXTURE_NETWORK,
  FIXTURE_PAYER,
  FIXTURE_PAY_TO,
  FixtureStateStore,
  type FixtureLifecycleState,
  type FixtureScenarioRule,
  type FixtureSession,
  type FixtureStageName,
  type FixtureTransitionRecord
} from "./fixture-state.js";

export type {
  FixtureLifecycleState,
  FixtureScenarioRule,
  FixtureSession,
  FixtureStageName,
  FixtureTransitionRecord
};

export interface PaidQueryFixtureServerOptions {
  port?: number;
  host?: string;
  nowIso?: string;
  providers?: ProviderCapability[];
  scenario?: FixtureScenarioRule;
}

export interface PaidQueryFixtureServer {
  readonly baseUrl: string;
  readonly port: number;
  readonly state: FixtureStateStore;
  setScenario(rule: FixtureScenarioRule): void;
  reset(rule?: FixtureScenarioRule): void;
  close(): Promise<void>;
}

function sleep(ms: number | undefined): Promise<void> {
  if (!ms || ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (!text) return {};
  return JSON.parse(text) as Record<string, unknown>;
}

function sendJson(
  res: ServerResponse,
  status: number,
  payload: unknown,
  headers: Record<string, string> = {}
): void {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify(payload));
}

function buildChallengeHeader(
  baseUrl: string,
  mode: QueryMode,
  provider: ProviderCapability,
  rule: FixtureScenarioRule
): string {
  const ov = rule.challengeOverrides ?? {};
  const challengeProvider = ov.provider ?? provider.id;
  const payload = {
    x402Version: 2,
    resource: {
      url: `${baseUrl}/x402/${mode}?provider=${encodeURIComponent(challengeProvider)}`,
      description: `${mode} query via ${challengeProvider}`,
      mimeType: "application/json"
    },
    accepts: [
      {
        scheme: "exact",
        network: ov.network ?? FIXTURE_NETWORK,
        asset: ov.asset ?? FIXTURE_ASSET,
        amount: ov.amount ?? convertToTokenAmount(provider.priceUsd.toFixed(7)),
        payTo: FIXTURE_PAY_TO,
        maxTimeoutSeconds: 60,
        extra: {
          provider: challengeProvider,
          expiresAt: ov.expiresAt ?? "2099-01-01T00:00:00.000Z"
        }
      }
    ]
  };
  return encodePaymentRequiredHeader(payload as never);
}

function buildSuccessEnvelope(
  session: FixtureSession,
  provider: ProviderCapability,
  nowIso: string,
  isDemo: boolean
) {
  const traceId = `trace_${session.sessionId}`;
  const txRef = session.transactionRef ?? `demo_tx_${session.sessionId}`;
  const result = buildFixtureQueryResult({
    mode: session.mode,
    provider,
    queryOrUrl: session.queryOrUrl,
    traceId,
    timestamp: nowIso
  });
  const evidence: DemoPaymentEvidence | SettledPaymentEvidence = isDemo
    ? {
        status: "demo-paid",
        demoId: txRef,
        network: FIXTURE_NETWORK,
        amountUsd: provider.priceUsd,
        payToAddress: FIXTURE_PAY_TO,
        facilitatorUrl: FIXTURE_FACILITATOR_URL,
        payerPublicKey: FIXTURE_PAYER
      }
    : {
        status: "settled",
        transactionHash: txRef,
        paymentPayload: "[REDACTED]",
        network: FIXTURE_NETWORK,
        amountUsd: provider.priceUsd,
        payToAddress: FIXTURE_PAY_TO,
        facilitatorUrl: FIXTURE_FACILITATOR_URL,
        payerPublicKey: FIXTURE_PAYER
      };

  session.result = result;
  session.evidence = evidence;
  return {
    traceId,
    result,
    payment: {
      evidence: {
        ...evidence,
        id: `ev_${session.sessionId}`,
        kind: isDemo ? "demo" : "settled",
        transactionHash: txRef,
        payer: FIXTURE_PAYER,
        payTo: FIXTURE_PAY_TO,
        asset: "USDC"
      }
    }
  };
}

function getHeaderCI(req: IncomingMessage, name: string): string | undefined {
  const value = req.headers[name.toLowerCase()];
  return Array.isArray(value) ? value[0] : value;
}

function hasPaymentMaterial(req: IncomingMessage): boolean {
  return Boolean(
    getHeaderCI(req, "payment-signature") ||
    getHeaderCI(req, "x-payment") ||
    getHeaderCI(req, "x-query402-demo-paid")
  );
}

function parseModePath(pathname: string): QueryMode | null {
  if (pathname === "/x402/search") return "search";
  if (pathname === "/x402/news") return "news";
  if (pathname === "/x402/scrape") return "scrape";
  return null;
}

async function handleExplicitEndpoint(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  baseUrl: string,
  providers: Map<string, ProviderCapability>,
  state: FixtureStateStore,
  nowIso: string
): Promise<boolean> {
  const rule = state.getRule();
  if (req.method === "GET" && url.pathname === "/x402/fixture/state") {
    sendJson(res, 200, state.snapshot());
    return true;
  }
  if (req.method === "POST" && url.pathname === "/x402/fixture/reset") {
    const body = (await readJsonBody(req)) as FixtureScenarioRule;
    state.reset(body);
    sendJson(res, 200, { ok: true, state: state.snapshot() });
    return true;
  }
  if (req.method === "POST" && url.pathname === "/x402/fixture/challenge") {
    await sleep(rule.delaysMs?.challenge);
    const body = await readJsonBody(req);
    const mode = (body.mode as QueryMode) ?? "search";
    const providerId = String(body.provider ?? "search.basic");
    const provider = providers.get(providerId);
    if (!provider) {
      sendJson(res, 404, { error: "Unknown provider", errorCode: "validation_error" });
      return true;
    }
    const session = state.createSession({
      mode,
      providerId,
      queryOrUrl: String(body.queryOrUrl ?? "stellar"),
      priceUsd: provider.priceUsd,
      idempotencyKey: body.idempotencyKey ? String(body.idempotencyKey) : null,
      endpoint: url.pathname
    });
    const header = buildChallengeHeader(baseUrl, mode, provider, rule);
    sendJson(
      res,
      402,
      { error: "Payment Required", sessionId: session.sessionId, errorCode: "payment_required" },
      { "payment-required": header, "x-fixture-session-id": session.sessionId }
    );
    return true;
  }
  return false;
}

async function handleLifecycleSteps(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  providers: Map<string, ProviderCapability>,
  state: FixtureStateStore,
  nowIso: string
): Promise<boolean> {
  const rule = state.getRule();
  if (req.method === "POST" && url.pathname === "/x402/fixture/approve") {
    await sleep(rule.delaysMs?.approve);
    const body = await readJsonBody(req);
    const session = state.getSession(String(body.sessionId ?? ""));
    if (!session) {
      sendJson(res, 404, { error: "Session not found", errorCode: "validation_error" });
      return true;
    }
    if (session.state !== "unpaid_challenged" && session.state !== "retry_required") {
      sendJson(res, 409, {
        error: `Invalid transition from ${session.state}`,
        errorCode: "payment_invalid"
      });
      return true;
    }
    if (rule.declineApproval) {
      const status = rule.declineApproval.status ?? 403;
      const errorCode = rule.declineApproval.errorCode ?? "payment_invalid";
      state.recordTransition(session, session.state, "declined", url.pathname, status, errorCode);
      sendJson(res, status, {
        error: rule.declineApproval.message ?? "Approval declined",
        errorCode
      });
      return true;
    }
    session.approvalToken = `appr_${session.sessionId}`;
    state.recordTransition(session, session.state, "approved", url.pathname, 200);
    sendJson(res, 200, {
      sessionId: session.sessionId,
      state: session.state,
      approvalToken: session.approvalToken
    });
    return true;
  }

  if (req.method === "POST" && url.pathname === "/x402/fixture/settle") {
    await sleep(rule.delaysMs?.settle);
    const body = await readJsonBody(req);
    const session = state.getSession(String(body.sessionId ?? ""));
    if (!session) {
      sendJson(res, 404, { error: "Session not found", errorCode: "validation_error" });
      return true;
    }
    if (session.state !== "approved") {
      sendJson(res, 409, {
        error: `Cannot settle from ${session.state}`,
        errorCode: "payment_invalid"
      });
      return true;
    }
    if (rule.declineSettlement) {
      const status = rule.declineSettlement.status ?? 402;
      const errorCode = rule.declineSettlement.errorCode ?? "payment_failed";
      const failed: FailedPaymentEvidence = {
        status: "failed",
        error: rule.declineSettlement.message ?? "Settlement failed",
        network: FIXTURE_NETWORK,
        amountUsd: session.priceUsd,
        payToAddress: FIXTURE_PAY_TO,
        facilitatorUrl: FIXTURE_FACILITATOR_URL
      };
      session.evidence = failed;
      state.recordTransition(
        session,
        "approved",
        "settlement_failed",
        url.pathname,
        status,
        errorCode
      );
      sendJson(res, status, { error: failed.error, errorCode, payment: { evidence: failed } });
      return true;
    }
    session.transactionRef = `demo_tx_${session.sessionId}`;
    state.recordTransition(session, "approved", "settled", url.pathname, 200);
    state.markSettledIdempotencyKey(session.idempotencyKey, session.sessionId);
    sendJson(res, 200, {
      sessionId: session.sessionId,
      state: session.state,
      transactionRef: session.transactionRef
    });
    return true;
  }

  if (req.method === "GET" && url.pathname.startsWith("/x402/fixture/result/")) {
    await sleep(rule.delaysMs?.result);
    const sessionId = url.pathname.slice("/x402/fixture/result/".length);
    const session = state.getSession(sessionId);
    const provider = session ? providers.get(session.providerId) : undefined;
    if (!session || !provider) {
      sendJson(res, 404, { error: "Session not found", errorCode: "validation_error" });
      return true;
    }
    if (session.state !== "settled" && session.state !== "result_delivered") {
      sendJson(res, 409, {
        error: `Result unavailable in state ${session.state}`,
        errorCode: "payment_required"
      });
      return true;
    }
    const envelope = buildSuccessEnvelope(session, provider, nowIso, Boolean(rule.demoMode));
    if (session.state !== "result_delivered") {
      state.recordTransition(session, "settled", "result_delivered", url.pathname, 200);
    }
    sendJson(res, 200, envelope, {
      "payment-response": session.transactionRef ?? "demo_tx_settled"
    });
    return true;
  }
  return false;
}

async function handlePaidRoute(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  mode: QueryMode,
  baseUrl: string,
  providers: Map<string, ProviderCapability>,
  state: FixtureStateStore,
  nowIso: string
): Promise<void> {
  const rule = state.getRule();
  const providerId = url.searchParams.get("provider") ?? "";
  const queryOrUrl =
    (mode === "scrape" ? url.searchParams.get("url") : url.searchParams.get("q")) ?? "";
  const provider = providers.get(providerId);
  if (!provider || !queryOrUrl) {
    sendJson(res, 400, { error: "Invalid provider or query input", errorCode: "validation_error" });
    return;
  }
  const idempotencyKey = getHeaderCI(req, "idempotency-key") ?? null;
  if (!hasPaymentMaterial(req)) {
    await sleep(rule.delaysMs?.challenge);
    const session = state.createSession({
      mode,
      providerId,
      queryOrUrl,
      priceUsd: provider.priceUsd,
      idempotencyKey,
      endpoint: url.pathname
    });
    const header = buildChallengeHeader(baseUrl, mode, provider, rule);
    sendJson(
      res,
      402,
      { error: "Payment Required", sessionId: session.sessionId, errorCode: "payment_required" },
      { "payment-required": header, "x-fixture-session-id": session.sessionId }
    );
    return;
  }

  const replayed = state.findSettledByIdempotencyKey(idempotencyKey);
  if (replayed) {
    await sleep(rule.delaysMs?.result);
    const envelope = buildSuccessEnvelope(replayed, provider, nowIso, Boolean(rule.demoMode));
    sendJson(res, 200, envelope, {
      "payment-response": replayed.transactionRef ?? "demo_tx_replayed",
      "x-idempotent-replay": "true"
    });
    return;
  }

  const explicitId = getHeaderCI(req, "x-fixture-session-id");
  const session =
    (explicitId ? state.getSession(explicitId) : undefined) ??
    state.findOpenSession(mode, providerId, queryOrUrl) ??
    state.createSession({
      mode,
      providerId,
      queryOrUrl,
      priceUsd: provider.priceUsd,
      idempotencyKey,
      endpoint: url.pathname
    });
  if (idempotencyKey && !session.idempotencyKey) {
    session.idempotencyKey = idempotencyKey;
  }

  await sleep(rule.delaysMs?.approve);
  if (rule.requireExplicitApproval && session.state !== "approved") {
    sendJson(res, 403, {
      error: "Explicit approval required before settlement",
      errorCode: "unauthorized"
    });
    return;
  }
  if (rule.declineApproval) {
    const status = rule.declineApproval.status ?? 403;
    const errorCode = rule.declineApproval.errorCode ?? "payment_invalid";
    state.recordTransition(session, session.state, "declined", url.pathname, status, errorCode);
    sendJson(res, status, { error: rule.declineApproval.message ?? "Payment declined", errorCode });
    return;
  }
  if (session.state !== "approved") {
    state.recordTransition(session, session.state, "approved", url.pathname, 200);
  }

  const attemptKey = idempotencyKey ?? `${mode}:${providerId}:${queryOrUrl}`;
  const attempt = state.nextPaidAttemptCount(attemptKey);
  if (rule.failPaidAttemptsBeforeSuccess && attempt <= rule.failPaidAttemptsBeforeSuccess) {
    const status = rule.transientStatus ?? 503;
    const errorCode = rule.transientErrorCode ?? "provider_error";
    state.recordTransition(session, "approved", "retry_required", url.pathname, status, errorCode);
    sendJson(
      res,
      status,
      { error: `Transient failure on attempt ${attempt}`, errorCode, attempt },
      { "retry-after": "1" }
    );
    return;
  }

  await sleep(rule.delaysMs?.settle);
  if (rule.declineSettlement) {
    const status = rule.declineSettlement.status ?? 402;
    const errorCode = rule.declineSettlement.errorCode ?? "payment_failed";
    state.recordTransition(
      session,
      "approved",
      "settlement_failed",
      url.pathname,
      status,
      errorCode
    );
    sendJson(res, status, {
      error: rule.declineSettlement.message ?? "Settlement declined",
      errorCode
    });
    return;
  }
  session.transactionRef = getHeaderCI(req, "payment-response") ?? `demo_tx_${session.sessionId}`;
  state.recordTransition(session, "approved", "settled", url.pathname, 200);
  state.markSettledIdempotencyKey(idempotencyKey, session.sessionId);

  await sleep(rule.delaysMs?.result);
  const envelope = buildSuccessEnvelope(session, provider, nowIso, Boolean(rule.demoMode));
  state.recordTransition(session, "settled", "result_delivered", url.pathname, 200);
  sendJson(res, 200, envelope, { "payment-response": session.transactionRef });
}

export async function startPaidQueryFixtureServer(
  options: PaidQueryFixtureServerOptions = {}
): Promise<PaidQueryFixtureServer> {
  const host = options.host ?? "127.0.0.1";
  const nowIso = options.nowIso ?? "2026-06-30T12:00:00.000Z";
  const providerList = options.providers ?? DEFAULT_FIXTURE_PROVIDERS;
  const providers = new Map(providerList.map((p) => [p.id, p]));
  const state = new FixtureStateStore(options.scenario ?? {}, nowIso);
  let baseUrl = "";

  const server: Server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", baseUrl || `http://${host}`);
      const rule = state.getRule();
      if (req.method === "GET" && url.pathname === "/health") {
        sendJson(res, 200, {
          status: "ok",
          demoMode: Boolean(rule.demoMode),
          network: FIXTURE_NETWORK
        });
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/providers") {
        await sleep(rule.delaysMs?.catalog);
        sendJson(res, 200, { providers: providerList });
        return;
      }
      if (await handleExplicitEndpoint(req, res, url, baseUrl, providers, state, nowIso)) {
        return;
      }
      if (await handleLifecycleSteps(req, res, url, providers, state, nowIso)) {
        return;
      }
      const mode = req.method === "GET" ? parseModePath(url.pathname) : null;
      if (mode) {
        await handlePaidRoute(req, res, url, mode, baseUrl, providers, state, nowIso);
        return;
      }
      sendJson(res, 404, { error: "Not found", errorCode: "validation_error" });
    } catch (error) {
      sendJson(res, 500, {
        error: error instanceof Error ? error.message : "Fixture server error",
        errorCode: "internal_error"
      });
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? 0, host, () => resolve());
  });

  const addr = server.address() as AddressInfo;
  baseUrl = `http://${host}:${addr.port}`;

  return {
    baseUrl,
    port: addr.port,
    state,
    setScenario: (rule) => state.setRule(rule),
    reset: (rule) => state.reset(rule),
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      })
  };
}
