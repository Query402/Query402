import type {
  PaidRouteErrorCode,
  PaymentEvidence,
  ProviderCapability,
  QueryMode,
  QueryResult
} from "@query402/shared";
import { USDC_TESTNET_ADDRESS } from "@x402/stellar";

export const FIXTURE_NETWORK = "stellar:testnet";
export const FIXTURE_ASSET = USDC_TESTNET_ADDRESS;
export const FIXTURE_PAY_TO = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
export const FIXTURE_PAYER = "GBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBX7V";
export const FIXTURE_FACILITATOR_URL = "http://127.0.0.1/x402/fixture/facilitator";

export type FixtureLifecycleState =
  | "unpaid_challenged"
  | "approved"
  | "declined"
  | "retry_required"
  | "settled"
  | "settlement_failed"
  | "result_delivered";

export type FixtureStageName = "catalog" | "challenge" | "approve" | "settle" | "result";

export interface FixtureTransitionRecord {
  seq: number;
  sessionId: string;
  idempotencyKey: string | null;
  from: FixtureLifecycleState | "initial";
  to: FixtureLifecycleState;
  endpoint: string;
  status: number;
  errorCode?: PaidRouteErrorCode;
  timestamp: string;
}

export interface FixtureDeclineConfig {
  status?: 401 | 402 | 403 | 502;
  errorCode?: PaidRouteErrorCode;
  message?: string;
}

export interface FixtureScenarioRule {
  demoMode?: boolean;
  requireExplicitApproval?: boolean;
  declineApproval?: FixtureDeclineConfig;
  declineSettlement?: FixtureDeclineConfig;
  failPaidAttemptsBeforeSuccess?: number;
  transientStatus?: 429 | 502 | 503;
  transientErrorCode?: PaidRouteErrorCode;
  delaysMs?: Partial<Record<FixtureStageName, number>>;
  challengeOverrides?: {
    provider?: string;
    amount?: string;
    asset?: string;
    network?: string;
    expiresAt?: string;
  };
}

export interface FixtureSession {
  sessionId: string;
  mode: QueryMode;
  providerId: string;
  queryOrUrl: string;
  priceUsd: number;
  state: FixtureLifecycleState;
  idempotencyKey: string | null;
  approvalToken?: string;
  transactionRef?: string;
  result?: QueryResult;
  evidence?: PaymentEvidence;
  errorCode?: PaidRouteErrorCode;
}

export const DEFAULT_FIXTURE_PROVIDERS: ProviderCapability[] = [
  {
    id: "search.basic",
    name: "Fixture Basic Search",
    category: "search",
    priceUsd: 0.01,
    sourceType: "deterministic-fallback",
    latencyEstimateMs: 25,
    enabled: true,
    hasFallback: true,
    caveat: null
  },
  {
    id: "news.fast",
    name: "Fixture Fast News",
    category: "news",
    priceUsd: 0.02,
    sourceType: "deterministic-fallback",
    latencyEstimateMs: 30,
    enabled: true,
    hasFallback: true,
    caveat: null
  },
  {
    id: "scrape.page",
    name: "Fixture Page Scraper",
    category: "scrape",
    priceUsd: 0.03,
    sourceType: "deterministic-fallback",
    latencyEstimateMs: 40,
    enabled: true,
    hasFallback: true,
    caveat: null
  }
];

export function buildFixtureQueryResult(input: {
  mode: QueryMode;
  provider: ProviderCapability;
  queryOrUrl: string;
  traceId: string;
  timestamp: string;
}): QueryResult {
  return {
    mode: input.mode,
    providerId: input.provider.id,
    providerName: input.provider.name,
    priceUsd: input.provider.priceUsd,
    latencyMs: 5,
    timestamp: input.timestamp,
    traceId: input.traceId,
    items: [
      {
        title: `Fixture ${input.mode} result for ${input.provider.id}`,
        url: input.mode === "scrape" ? input.queryOrUrl : "https://developers.stellar.org",
        snippet: `Deterministic fixture output (${input.queryOrUrl})`,
        score: 0.99
      }
    ],
    source: "deterministic-fallback",
    execution: {
      providerId: input.provider.id,
      source: "deterministic-fallback",
      usedFallback: false,
      latencyEstimateMs: input.provider.latencyEstimateMs,
      observedDurationMs: 5,
      circuitBreakerState: "closed"
    }
  };
}

export class FixtureStateStore {
  private seq = 0;
  private sessionSeq = 0;
  private rule: FixtureScenarioRule;
  private readonly sessions = new Map<string, FixtureSession>();
  private readonly settledByIdempotencyKey = new Map<string, string>();
  private readonly paidAttemptsByKey = new Map<string, number>();
  private readonly transitions: FixtureTransitionRecord[] = [];
  private readonly nowIso: string;

  constructor(initialRule: FixtureScenarioRule = {}, nowIso = "2026-06-30T12:00:00.000Z") {
    this.rule = { ...initialRule };
    this.nowIso = nowIso;
  }

  getRule(): FixtureScenarioRule {
    return this.rule;
  }

  setRule(next: FixtureScenarioRule): void {
    this.rule = { ...next };
  }

  reset(nextRule: FixtureScenarioRule = {}): void {
    this.seq = 0;
    this.sessionSeq = 0;
    this.sessions.clear();
    this.settledByIdempotencyKey.clear();
    this.paidAttemptsByKey.clear();
    this.transitions.length = 0;
    this.rule = { ...nextRule };
  }

  createSession(input: {
    mode: QueryMode;
    providerId: string;
    queryOrUrl: string;
    priceUsd: number;
    idempotencyKey: string | null;
    endpoint: string;
  }): FixtureSession {
    this.sessionSeq += 1;
    const sessionId = `fix_sess_${String(this.sessionSeq).padStart(3, "0")}`;
    const session: FixtureSession = {
      sessionId,
      mode: input.mode,
      providerId: input.providerId,
      queryOrUrl: input.queryOrUrl,
      priceUsd: input.priceUsd,
      state: "unpaid_challenged",
      idempotencyKey: input.idempotencyKey
    };
    this.sessions.set(sessionId, session);
    this.recordTransition(
      session,
      "initial",
      "unpaid_challenged",
      input.endpoint,
      402,
      "payment_required"
    );
    return session;
  }

  getSession(sessionId: string): FixtureSession | undefined {
    return this.sessions.get(sessionId);
  }

  findOpenSession(
    mode: QueryMode,
    providerId: string,
    queryOrUrl: string
  ): FixtureSession | undefined {
    const all = [...this.sessions.values()].reverse();
    return all.find(
      (s) =>
        s.mode === mode &&
        s.providerId === providerId &&
        s.queryOrUrl === queryOrUrl &&
        (s.state === "unpaid_challenged" || s.state === "retry_required" || s.state === "approved")
    );
  }

  findSettledByIdempotencyKey(key: string | null): FixtureSession | undefined {
    if (!key) return undefined;
    const id = this.settledByIdempotencyKey.get(key);
    return id ? this.sessions.get(id) : undefined;
  }

  markSettledIdempotencyKey(key: string | null, sessionId: string): void {
    if (key) this.settledByIdempotencyKey.set(key, sessionId);
  }

  nextPaidAttemptCount(attemptKey: string): number {
    const next = (this.paidAttemptsByKey.get(attemptKey) ?? 0) + 1;
    this.paidAttemptsByKey.set(attemptKey, next);
    return next;
  }

  recordTransition(
    session: FixtureSession,
    from: FixtureLifecycleState | "initial",
    to: FixtureLifecycleState,
    endpoint: string,
    status: number,
    errorCode?: PaidRouteErrorCode
  ): void {
    session.state = to;
    session.errorCode = errorCode;
    this.seq += 1;
    this.transitions.push({
      seq: this.seq,
      sessionId: session.sessionId,
      idempotencyKey: session.idempotencyKey,
      from,
      to,
      endpoint,
      status,
      errorCode,
      timestamp: this.nowIso
    });
  }

  getTransitions(): FixtureTransitionRecord[] {
    return [...this.transitions];
  }

  snapshot(): { sessions: FixtureSession[]; transitions: FixtureTransitionRecord[] } {
    return {
      sessions: [...this.sessions.values()],
      transitions: this.getTransitions()
    };
  }
}
