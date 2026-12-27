import type { QueryMode } from "@query402/shared";
import { config } from "../config.js";
import { getProviderById, priceUsdToUnits, unitsToUsdString } from "../pricing.js";

/**
 * Offline sponsorship budget planner (issue #364).
 *
 * Estimates which proposed queries fit a sponsorship budget without touching
 * real counters, grants, nonces, or payment state: this module never opens
 * the sponsorship database. It replays synthetic requests, in order, against
 * an isolated starting budget using the current provider pricing and the
 * same policy rules (and rule order) as `authorizeSponsoredRun` for the
 * checks that do not need a real grant: sponsorship enabled, provider known
 * and matching the mode, price within the grant maximum, then the per-wallet
 * daily budget, then the global daily budget.
 *
 * All amounts are exact integer micro-USD units (1 USD = 1,000,000 units,
 * see `USD_UNITS_PER_DOLLAR` in pricing.ts), matching the 6-decimal-place
 * comparisons in budget.ts. USD numbers/strings are derived from the units.
 */

/** Hard bound on plan length so a plan is always cheap to evaluate. */
export const MAX_SPONSORSHIP_PLAN_STEPS = 100;

export interface SponsorshipPlanRequest {
  mode: QueryMode;
  provider: string;
}

export interface SponsorshipPlanStartingBudget {
  /** Isolated starting spend for the wallet scope. Defaults to 0. */
  walletSpentUsd?: number;
  /** Isolated starting spend for the global scope. Defaults to 0. */
  globalSpentUsd?: number;
  /** Defaults to the configured per-wallet daily budget. */
  walletLimitUsd?: number;
  /** Defaults to the configured global daily budget. */
  globalLimitUsd?: number;
  /**
   * Maximum price a single grant covers. Defaults to the per-wallet daily
   * budget, matching the grant `issueGrant` mints today.
   */
  grantMaxAmountUsd?: number;
}

export interface SponsorshipPlanInput {
  /** Label carried through to the result; never looked up anywhere. */
  wallet?: string;
  requests: SponsorshipPlanRequest[];
  startingBudget?: SponsorshipPlanStartingBudget;
  /** Defaults to the configured sponsorship flag. */
  sponsorshipEnabled?: boolean;
}

export type SponsorshipPlanLimitingRule =
  | "sponsorship_disabled"
  | "unknown_provider"
  | "price_exceeds_grant"
  | "wallet_budget_exceeded"
  | "global_budget_exceeded";

export interface SponsorshipPlanBalances {
  walletSpentUnits: number;
  walletRemainingUnits: number;
  globalSpentUnits: number;
  globalRemainingUnits: number;
}

export interface SponsorshipPlanStep {
  index: number;
  mode: QueryMode;
  provider: string;
  providerName: string | null;
  /** Exact price in micro-USD units; null when the provider is unknown. */
  priceUnits: number | null;
  priceUsd: number | null;
  allowed: boolean;
  decision:
    | "allowed"
    | "denied_sponsorship_disabled"
    | "denied_wrong_provider"
    | "denied_price_exceeded"
    | "denied_budget_exceeded";
  /** First policy rule that stopped this step; null when allowed. */
  limitingRule: SponsorshipPlanLimitingRule | null;
  before: SponsorshipPlanBalances;
  /** Equal to `before` for a rejected step: nothing is spent. */
  after: SponsorshipPlanBalances;
}

export interface SponsorshipPlanResult {
  wallet: string | null;
  sponsorshipEnabled: boolean;
  walletLimitUnits: number;
  globalLimitUnits: number;
  grantMaxAmountUnits: number;
  starting: SponsorshipPlanBalances;
  ending: SponsorshipPlanBalances;
  steps: SponsorshipPlanStep[];
  allowedCount: number;
  rejectedCount: number;
  totalProjectedSpendUnits: number;
  totalProjectedSpendUsd: number;
  firstRejectedIndex: number | null;
}

function toUnits(label: string, valueUsd: number): number {
  if (!Number.isFinite(valueUsd) || valueUsd < 0) {
    throw new RangeError(`${label} must be a non-negative finite USD amount, got ${valueUsd}`);
  }
  return priceUsdToUnits(valueUsd);
}

function balances(
  walletSpentUnits: number,
  globalSpentUnits: number,
  walletLimitUnits: number,
  globalLimitUnits: number
): SponsorshipPlanBalances {
  return {
    walletSpentUnits,
    walletRemainingUnits: Math.max(walletLimitUnits - walletSpentUnits, 0),
    globalSpentUnits,
    globalRemainingUnits: Math.max(globalLimitUnits - globalSpentUnits, 0)
  };
}

export function planSponsoredQueries(input: SponsorshipPlanInput): SponsorshipPlanResult {
  if (input.requests.length > MAX_SPONSORSHIP_PLAN_STEPS) {
    throw new RangeError(
      `sponsorship plan is bounded to ${MAX_SPONSORSHIP_PLAN_STEPS} requests, got ${input.requests.length}`
    );
  }

  const starting = input.startingBudget ?? {};
  const walletLimitUnits = toUnits(
    "walletLimitUsd",
    starting.walletLimitUsd ?? config.SPONSORSHIP_PER_WALLET_DAILY_BUDGET_USD
  );
  const globalLimitUnits = toUnits(
    "globalLimitUsd",
    starting.globalLimitUsd ?? config.SPONSORSHIP_GLOBAL_DAILY_BUDGET_USD
  );
  const grantMaxAmountUnits = toUnits(
    "grantMaxAmountUsd",
    starting.grantMaxAmountUsd ??
      starting.walletLimitUsd ??
      config.SPONSORSHIP_PER_WALLET_DAILY_BUDGET_USD
  );
  const sponsorshipEnabled = input.sponsorshipEnabled ?? config.sponsorshipEnabled;

  let walletSpentUnits = toUnits("walletSpentUsd", starting.walletSpentUsd ?? 0);
  let globalSpentUnits = toUnits("globalSpentUsd", starting.globalSpentUsd ?? 0);
  const startingBalances = balances(
    walletSpentUnits,
    globalSpentUnits,
    walletLimitUnits,
    globalLimitUnits
  );

  const steps: SponsorshipPlanStep[] = input.requests.map((request, index) => {
    const before = balances(walletSpentUnits, globalSpentUnits, walletLimitUnits, globalLimitUnits);
    const provider = getProviderById(request.provider);
    const known = provider !== undefined && provider.category === request.mode;
    const priceUnits = known ? priceUsdToUnits(provider.priceUsd) : null;

    let limitingRule: SponsorshipPlanLimitingRule | null = null;
    let decision: SponsorshipPlanStep["decision"] = "allowed";

    // Same order as authorizeSponsoredRun's grant-independent checks.
    if (!sponsorshipEnabled) {
      limitingRule = "sponsorship_disabled";
      decision = "denied_sponsorship_disabled";
    } else if (!known || priceUnits === null) {
      limitingRule = "unknown_provider";
      decision = "denied_wrong_provider";
    } else if (priceUnits > grantMaxAmountUnits) {
      limitingRule = "price_exceeds_grant";
      decision = "denied_price_exceeded";
    } else if (walletSpentUnits + priceUnits > walletLimitUnits) {
      limitingRule = "wallet_budget_exceeded";
      decision = "denied_budget_exceeded";
    } else if (globalSpentUnits + priceUnits > globalLimitUnits) {
      limitingRule = "global_budget_exceeded";
      decision = "denied_budget_exceeded";
    }

    const allowed = limitingRule === null;
    if (allowed && priceUnits !== null) {
      walletSpentUnits += priceUnits;
      globalSpentUnits += priceUnits;
    }

    return {
      index,
      mode: request.mode,
      provider: request.provider,
      providerName: known ? provider.name : null,
      priceUnits,
      priceUsd: priceUnits === null ? null : priceUnits / 1_000_000,
      allowed,
      decision,
      limitingRule,
      before,
      after: balances(walletSpentUnits, globalSpentUnits, walletLimitUnits, globalLimitUnits)
    };
  });

  const totalProjectedSpendUnits = steps.reduce(
    (sum, step) => sum + (step.allowed && step.priceUnits !== null ? step.priceUnits : 0),
    0
  );
  const firstRejected = steps.find((step) => !step.allowed);

  return {
    wallet: input.wallet ?? null,
    sponsorshipEnabled,
    walletLimitUnits,
    globalLimitUnits,
    grantMaxAmountUnits,
    starting: startingBalances,
    ending: balances(walletSpentUnits, globalSpentUnits, walletLimitUnits, globalLimitUnits),
    steps,
    allowedCount: steps.filter((step) => step.allowed).length,
    rejectedCount: steps.filter((step) => !step.allowed).length,
    totalProjectedSpendUnits,
    totalProjectedSpendUsd: totalProjectedSpendUnits / 1_000_000,
    firstRejectedIndex: firstRejected ? firstRejected.index : null
  };
}

/**
 * Reproducible fixture example: a $0.05 wallet budget against current
 * pricing. Two basic searches ($0.01 each) and one pro search ($0.02) fit
 * with $0.01 to spare; a deep-news query ($0.03) is then stopped by the
 * per-wallet budget, and a final basic search exactly exhausts the budget.
 * Purely synthetic — running it touches no real counters or grants.
 */
export const sponsorshipPlanFixture: SponsorshipPlanInput = {
  wallet: "GEXAMPLEWALLET",
  sponsorshipEnabled: true,
  startingBudget: { walletLimitUsd: 0.05, globalLimitUsd: 10 },
  requests: [
    { mode: "search", provider: "search.basic" },
    { mode: "search", provider: "search.basic" },
    { mode: "search", provider: "search.pro" },
    { mode: "news", provider: "news.deep" },
    { mode: "search", provider: "search.basic" }
  ]
};

/** One-line-per-step explanation of a plan, in exact units and USD. */
export function explainSponsorshipPlan(plan: SponsorshipPlanResult): string[] {
  return plan.steps.map((step) => {
    const price =
      step.priceUnits === null
        ? "unknown price"
        : `${step.priceUnits} units (${unitsToUsdString(step.priceUnits)})`;
    const outcome = step.allowed
      ? `allowed; wallet remaining ${step.before.walletRemainingUnits} -> ${step.after.walletRemainingUnits} units, global remaining ${step.before.globalRemainingUnits} -> ${step.after.globalRemainingUnits} units`
      : `rejected by ${step.limitingRule}; balances unchanged at wallet remaining ${step.after.walletRemainingUnits} units, global remaining ${step.after.globalRemainingUnits} units`;
    return `#${step.index} ${step.mode}/${step.provider} ${price}: ${outcome}`;
  });
}
