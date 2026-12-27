import { describe, expect, it } from "vitest";
import {
  MAX_SPONSORSHIP_PLAN_STEPS,
  explainSponsorshipPlan,
  planSponsoredQueries,
  sponsorshipPlanFixture
} from "./planner.js";

describe("planSponsoredQueries", () => {
  it("exactly exhausts the wallet budget and reports before/after balances in exact units", () => {
    const plan = planSponsoredQueries(sponsorshipPlanFixture);

    expect(plan.steps.map((step) => step.allowed)).toEqual([true, true, true, false, true]);
    expect(plan.steps[3].limitingRule).toBe("wallet_budget_exceeded");
    expect(plan.steps[3].decision).toBe("denied_budget_exceeded");
    // Rejected step spends nothing.
    expect(plan.steps[3].after).toEqual(plan.steps[3].before);
    // Final basic search lands exactly on the $0.05 limit.
    expect(plan.ending.walletSpentUnits).toBe(50_000);
    expect(plan.ending.walletRemainingUnits).toBe(0);
    expect(plan.ending.globalSpentUnits).toBe(50_000);
    expect(plan.totalProjectedSpendUnits).toBe(50_000);
    expect(plan.totalProjectedSpendUsd).toBe(0.05);
    expect(plan.allowedCount).toBe(4);
    expect(plan.rejectedCount).toBe(1);
    expect(plan.firstRejectedIndex).toBe(3);
    expect(plan.steps[0].before.walletRemainingUnits).toBe(50_000);
    expect(plan.steps[0].after.walletRemainingUnits).toBe(40_000);
    expect(plan.steps[0].priceUnits).toBe(10_000);
  });

  it("reports the global budget as the limiting rule when it binds first", () => {
    const plan = planSponsoredQueries({
      sponsorshipEnabled: true,
      startingBudget: { walletLimitUsd: 1, globalLimitUsd: 0.03, globalSpentUsd: 0.02 },
      requests: [
        { mode: "search", provider: "search.basic" },
        { mode: "search", provider: "search.basic" }
      ]
    });

    expect(plan.steps[0].allowed).toBe(true);
    expect(plan.steps[1].allowed).toBe(false);
    expect(plan.steps[1].limitingRule).toBe("global_budget_exceeded");
    expect(plan.ending.globalRemainingUnits).toBe(0);
    expect(plan.ending.walletRemainingUnits).toBe(990_000);
  });

  it("rejects unsupported providers and mode mismatches without inventing a price", () => {
    const plan = planSponsoredQueries({
      sponsorshipEnabled: true,
      requests: [
        { mode: "search", provider: "nonexistent.provider" },
        { mode: "news", provider: "search.basic" },
        { mode: "search", provider: "search.basic" }
      ]
    });

    expect(plan.steps[0].allowed).toBe(false);
    expect(plan.steps[0].limitingRule).toBe("unknown_provider");
    expect(plan.steps[0].priceUnits).toBeNull();
    expect(plan.steps[0].priceUsd).toBeNull();
    expect(plan.steps[1].limitingRule).toBe("unknown_provider");
    // A rejected step does not block later steps.
    expect(plan.steps[2].allowed).toBe(true);
  });

  it("rejects a price above the grant maximum before checking budgets", () => {
    const plan = planSponsoredQueries({
      sponsorshipEnabled: true,
      startingBudget: { walletLimitUsd: 1, globalLimitUsd: 10, grantMaxAmountUsd: 0.04 },
      requests: [{ mode: "search", provider: "search.live" }]
    });

    expect(plan.steps[0].allowed).toBe(false);
    expect(plan.steps[0].limitingRule).toBe("price_exceeds_grant");
    expect(plan.steps[0].decision).toBe("denied_price_exceeded");
    expect(plan.steps[0].priceUnits).toBe(50_000);
  });

  it("rejects every step when sponsorship is disabled, spending nothing", () => {
    const plan = planSponsoredQueries({
      sponsorshipEnabled: false,
      requests: [{ mode: "search", provider: "search.basic" }]
    });

    expect(plan.steps[0].limitingRule).toBe("sponsorship_disabled");
    expect(plan.ending).toEqual(plan.starting);
    expect(plan.totalProjectedSpendUnits).toBe(0);
  });

  it("is repeatable: a second run over the same fixture is identical and isolated", () => {
    const first = planSponsoredQueries(sponsorshipPlanFixture);
    const second = planSponsoredQueries(sponsorshipPlanFixture);

    expect(second).toEqual(first);
    expect(explainSponsorshipPlan(first)).toEqual(explainSponsorshipPlan(second));
    expect(explainSponsorshipPlan(first)[3]).toContain("wallet_budget_exceeded");
  });

  it("bounds the plan length and validates the starting budget", () => {
    const tooMany = Array.from({ length: MAX_SPONSORSHIP_PLAN_STEPS + 1 }, () => ({
      mode: "search" as const,
      provider: "search.basic"
    }));
    expect(() => planSponsoredQueries({ requests: tooMany })).toThrow(RangeError);
    expect(() =>
      planSponsoredQueries({
        requests: [],
        startingBudget: { walletSpentUsd: -1 }
      })
    ).toThrow(RangeError);
  });

  it("starts from an isolated spent balance without needing any stored state", () => {
    const plan = planSponsoredQueries({
      sponsorshipEnabled: true,
      startingBudget: { walletLimitUsd: 0.05, walletSpentUsd: 0.04 },
      requests: [
        { mode: "search", provider: "search.basic" },
        { mode: "search", provider: "search.basic" }
      ]
    });

    expect(plan.starting.walletRemainingUnits).toBe(10_000);
    expect(plan.steps.map((step) => step.allowed)).toEqual([true, false]);
  });
});
