// Freighter ships a UMD bundle: under Node's ESM interop the functions live
// on `default`, while Vite exposes them as named exports. Resolve lazily at
// call time so both environments (and node:test) work.
import * as freighterApi from "@stellar/freighter-api";
import type {
  QueryMode,
  SignedGrant,
  SponsorshipChallenge,
  SponsorshipPreview
} from "@query402/shared";
import type { PaidQueryResponse } from "../types.js";
import { fetchJson, money, paidQueryHeaders } from "./api.js";

type FreighterSignMessage = (
  message: string,
  opts?: { address?: string }
) => Promise<{ signedMessage?: string | Uint8Array | null; error?: unknown }>;

function resolveFreighterSignMessage(): FreighterSignMessage {
  const ns = freighterApi as unknown as {
    signMessage?: FreighterSignMessage;
    default?: { signMessage?: FreighterSignMessage };
  };
  const fn = ns.signMessage ?? ns.default?.signMessage;
  if (!fn) {
    throw new Error("Freighter signMessage is unavailable");
  }
  return fn;
}

function extractFreighterError(error: unknown) {
  if (!error) {
    return "Freighter message signing failed";
  }

  if (typeof error === "string") {
    return error;
  }

  if (typeof error === "object" && "message" in error && typeof error.message === "string") {
    return error.message;
  }

  return JSON.stringify(error);
}

function normalizeSignature(signedMessage: string | Uint8Array | null): string {
  if (!signedMessage) {
    throw new Error("Freighter did not return a message signature");
  }

  if (typeof signedMessage === "string") {
    return signedMessage;
  }

  let binary = "";
  signedMessage.forEach((byte) => {
    binary += String.fromCharCode(byte);
  });
  return btoa(binary);
}

export async function fetchSponsorshipEnabled(apiBaseUrl: string): Promise<boolean> {
  const health = await fetchJson<{ sponsorshipEnabled?: boolean }>(`${apiBaseUrl}/health`);
  return health.sponsorshipEnabled === true;
}

/**
 * Whether the sponsored payment mode can be selected. Selecting it only starts
 * the read-only preview that feeds the budget gate, so this must not depend on
 * the gate itself. Running a query in sponsored mode still requires the gate.
 */
export function canSelectSponsoredPayment(input: {
  walletConnected: boolean;
  sponsorshipEnabled: boolean;
}): boolean {
  return input.walletConnected && input.sponsorshipEnabled;
}

export interface BudgetGateDecision {
  allowed: boolean;
  reason: string | null;
  decision: string | null;
}

/**
 * Evaluate whether a sponsorship preview allows the next paid action.
 * A preview that is not available (budget exhausted or policy deny) blocks the action.
 */
export function evaluateBudgetGate(preview: SponsorshipPreview): BudgetGateDecision {
  if (!preview.available) {
    return {
      allowed: false,
      reason: preview.reason ?? preview.decision,
      decision: preview.decision
    };
  }
  return { allowed: true, reason: null, decision: preview.decision };
}

/**
 * Tracks the budget gate state across async preview requests.
 * A late response for an older budget must not re-enable the actions,
 * so only the latest request's response is applied.
 */
export class BudgetGate {
  private latestRequestId = 0;
  private current: BudgetGateDecision = { allowed: false, reason: null, decision: null };
  private currentPreview: SponsorshipPreview | null = null;
  private currentError: string | null = null;

  beginRequest(): number {
    // Editing the selection starts a new preview: drop outdated preview data
    // and block actions until the new response arrives.
    this.latestRequestId++;
    this.current = { allowed: false, reason: null, decision: null };
    this.currentPreview = null;
    this.currentError = null;
    return this.latestRequestId;
  }

  applyResponse(requestId: number, preview: SponsorshipPreview): void {
    if (requestId !== this.latestRequestId) {
      return;
    }
    this.current = evaluateBudgetGate(preview);
    this.currentPreview = preview;
    this.currentError = null;
  }

  applyError(requestId: number, reason: string): void {
    if (requestId !== this.latestRequestId) {
      return;
    }
    this.current = { allowed: false, reason, decision: null };
    this.currentPreview = null;
    this.currentError = reason;
  }

  get decision(): BudgetGateDecision {
    return { ...this.current };
  }

  get preview(): SponsorshipPreview | null {
    return this.currentPreview;
  }

  get previewError(): string | null {
    return this.currentError;
  }

  get eligibility(): SponsorshipEligibility {
    return evaluateSponsorshipEligibility(this.currentPreview, this.currentError);
  }

  reset(): void {
    this.latestRequestId = 0;
    this.current = { allowed: false, reason: null, decision: null };
    this.currentPreview = null;
    this.currentError = null;
  }
}

export type SponsorshipEligibilityState =
  "unavailable" | "restricted" | "insufficient_budget" | "eligible";

export interface SponsorshipEligibility {
  state: SponsorshipEligibilityState;
  label: string;
  summary: string;
  nextAction: string;
  mode: QueryMode | null;
  provider: string | null;
  providerName: string | null;
  remainingAllowanceUsd: number | null;
  requestedPriceUsd: number | null;
  decision: string | null;
  reason: string | null;
}

function roundUsd(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

function remainingAllowanceOf(preview: SponsorshipPreview): number {
  const perWallet = Number.isFinite(preview.perWalletBudget?.remainingUsd)
    ? preview.perWalletBudget.remainingUsd
    : 0;
  const global = Number.isFinite(preview.globalBudget?.remainingUsd)
    ? preview.globalBudget.remainingUsd
    : 0;
  return Math.max(roundUsd(Math.min(perWallet, global)), 0);
}

/**
 * Project a sponsorship preview into one of four distinct states with a clear
 * next action. Pure and side-effect free: it cannot issue a grant or submit a
 * paid query. Uses the same available/decision fields as the budget gate.
 */
export function evaluateSponsorshipEligibility(
  preview: SponsorshipPreview | null,
  error?: string | null
): SponsorshipEligibility {
  if (error) {
    return {
      state: "unavailable",
      label: "Unavailable",
      summary: `Could not check sponsored eligibility: ${error}`,
      nextAction: "Retry the preview after reconnecting the wallet, or switch to wallet payment.",
      mode: null,
      provider: null,
      providerName: null,
      remainingAllowanceUsd: null,
      requestedPriceUsd: null,
      decision: null,
      reason: error
    };
  }

  if (!preview) {
    return {
      state: "unavailable",
      label: "Unavailable",
      summary: "Sponsorship preview is not loaded yet.",
      nextAction: "Connect the wallet and select sponsored payment to check eligibility.",
      mode: null,
      provider: null,
      providerName: null,
      remainingAllowanceUsd: null,
      requestedPriceUsd: null,
      decision: null,
      reason: null
    };
  }

  const remaining = remainingAllowanceOf(preview);
  const price = roundUsd(preview.quotedPriceUsd);
  const providerName = preview.providerName || preview.provider;
  const base = {
    mode: preview.mode,
    provider: preview.provider,
    providerName,
    remainingAllowanceUsd: remaining,
    requestedPriceUsd: price,
    decision: preview.decision,
    reason: preview.reason ?? null
  };

  if (
    !preview.sponsorshipEnabled ||
    !preview.storageAvailable ||
    preview.decision === "denied_sponsorship_disabled" ||
    preview.decision === "denied_storage_unavailable"
  ) {
    if (!preview.sponsorshipEnabled || preview.decision === "denied_sponsorship_disabled") {
      return {
        ...base,
        state: "unavailable",
        label: "Unavailable",
        summary: "Sponsorship is disabled on the API.",
        nextAction: "Switch to wallet payment or enable sponsorship on the API."
      };
    }
    return {
      ...base,
      state: "unavailable",
      label: "Unavailable",
      summary: "Sponsorship storage is not reachable right now.",
      nextAction: "Retry shortly or switch to wallet payment."
    };
  }

  const restrictions = preview.grant?.restrictions;
  const restrictionMismatch =
    (restrictions?.mode != null && restrictions.mode !== preview.mode) ||
    (restrictions?.providerId != null && restrictions.providerId !== preview.provider);

  if (restrictionMismatch || preview.decision === "denied_wrong_provider") {
    const restrictionCopy = restrictions?.providerId
      ? `restricted to provider ${restrictions.providerId}`
      : restrictions?.mode
        ? `restricted to ${restrictions.mode} mode`
        : "not eligible for sponsored runs";
    return {
      ...base,
      state: "restricted",
      label: "Restricted",
      summary: `The selected ${preview.mode} / ${preview.provider} request is ${restrictionCopy}.`,
      nextAction:
        "Pick a mode and provider that match the grant restriction, or switch to wallet payment."
    };
  }

  const priceExceedsGrant =
    preview.decision === "denied_price_exceeded" || preview.priceFitsGrant === false;
  const insufficient =
    preview.decision === "denied_budget_exceeded" || remaining <= 0 || price > remaining;

  if (priceExceedsGrant || insufficient) {
    const summary = priceExceedsGrant
      ? `The quoted price ${money(preview.quotedPriceUsd)} exceeds the grant cap ${money(
          preview.grant?.maxAmountUsd ?? 0
        )}.`
      : remaining <= 0
        ? "The sponsored allowance for this budget window is exhausted."
        : `The quoted price ${money(preview.quotedPriceUsd)} exceeds the remaining allowance of ${money(
            remaining
          )}.`;
    return {
      ...base,
      state: "insufficient_budget",
      label: "Insufficient budget",
      summary,
      nextAction:
        "Pick a cheaper provider, wait for the daily budget window to reset, or switch to wallet payment."
    };
  }

  if (!preview.available || preview.decision === "denied_expired") {
    return {
      ...base,
      state: "unavailable",
      label: "Unavailable",
      summary: `Sponsorship policy denies this request (${preview.decision}).`,
      nextAction: "Retry the preview or switch to wallet payment."
    };
  }

  return {
    ...base,
    state: "eligible",
    label: "Eligible",
    summary: `Sponsored grant can cover ${money(preview.quotedPriceUsd)} for ${providerName} in ${preview.mode} mode. ${money(
      remaining
    )} remaining in today's allowance.`,
    nextAction:
      "Run the paid query to request a grant on execute. A preview cannot issue a grant or submit a query."
  };
}

export async function fetchSponsorshipPreview(input: {
  apiBaseUrl: string;
  wallet: string;
  mode: QueryMode;
  provider: string;
  signal?: AbortSignal;
}): Promise<SponsorshipPreview> {
  return fetchJson<SponsorshipPreview>(`${input.apiBaseUrl}/api/sponsorship/preview`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      wallet: input.wallet,
      mode: input.mode,
      provider: input.provider
    }),
    ...(input.signal ? { signal: input.signal } : {})
  });
}

export async function runSponsoredPaidQuery(input: {
  apiBaseUrl: string;
  mode: QueryMode;
  provider: string;
  query?: string;
  url?: string;
  walletAddress: string;
  /** Test seam: inject a message signer; defaults to the Freighter extension. */
  signMessageFn?: FreighterSignMessage;
}): Promise<PaidQueryResponse> {
  const challenge = await fetchJson<SponsorshipChallenge>(
    `${input.apiBaseUrl}/api/sponsorship/challenge`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ wallet: input.walletAddress })
    }
  );

  const signMessage = input.signMessageFn ?? resolveFreighterSignMessage();
  const signResult = await signMessage(challenge.message, { address: input.walletAddress });
  if (signResult.error || !signResult.signedMessage) {
    throw new Error(extractFreighterError(signResult.error));
  }

  const signedGrant = await fetchJson<SignedGrant>(`${input.apiBaseUrl}/api/sponsorship/grants`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      wallet: input.walletAddress,
      challengeId: challenge.challengeId,
      signature: normalizeSignature(signResult.signedMessage)
    })
  });

  const grantHeader = btoa(JSON.stringify(signedGrant));
  const headers = {
    "Content-Type": "application/json",
    "X-Sponsorship-Grant": grantHeader,
    // Key is derived from route + provider + query + grant nonce, and is
    // attached only because /api/paid/run is a protected paid route.
    ...paidQueryHeaders({
      requestUrl: `${input.apiBaseUrl}/api/paid/run`,
      mode: input.mode,
      provider: input.provider,
      query: input.query,
      url: input.url,
      // The single-use grant nonce is the payment reference for the
      // sponsored flow; a different grant never reuses a previous key.
      paymentReference: signedGrant.grant.nonce
    })
  };

  return fetchJson<PaidQueryResponse>(`${input.apiBaseUrl}/api/paid/run`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      mode: input.mode,
      provider: input.provider,
      wallet: input.walletAddress,
      query: input.query,
      url: input.url
    })
  });
}
