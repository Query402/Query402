import { describe, expect, it } from "vitest";
import {
  SessionSpendingLedger,
  formatSessionSpendingReport,
  reduceSessionEvents,
  type SessionCompletionEvent
} from "./session-ledger.js";

function run(overrides: SessionCompletionEvent = {}): SessionCompletionEvent {
  return {
    network: "stellar:testnet",
    paymentMode: "wallet",
    status: "settled",
    amountUsd: 0.01,
    paymentReference: "ref-secret-1",
    ...overrides
  };
}

describe("session spending ledger", () => {
  it("counts a repeated payment reference once", () => {
    const ledger = new SessionSpendingLedger();
    expect(ledger.record(run())).toMatchObject({ added: true, counted: true });
    expect(ledger.record(run())).toMatchObject({ duplicate: true, conflict: false });
    expect(ledger.getState()).toMatchObject({ total: 0.01, count: 1, duplicateCount: 1 });
  });

  it("flags a conflicting outcome without exposing the payment reference", () => {
    const ledger = new SessionSpendingLedger();
    ledger.record(run());
    expect(ledger.record(run({ status: "failed" }))).toMatchObject({
      duplicate: true,
      conflict: true,
      reason: "conflicting_duplicate"
    });
    expect(ledger.conflicts).toEqual(["Conflicting outcome for payment #1"]);
    expect(ledger.report()).not.toContain("ref-secret-1");
    expect(JSON.stringify(ledger)).not.toContain("ref-secret-1");
  });

  it("keeps demo, failed and pending runs out of settled spend", () => {
    const state = reduceSessionEvents([
      run({ paymentReference: "a" }),
      run({ paymentReference: "b", paymentMode: "demo", status: "demo-paid" }),
      run({ paymentReference: "c", status: "failed", amountUsd: 0.05 }),
      run({ paymentReference: "d", status: "verified", amountUsd: 0.02 })
    ]);
    expect(state.total).toBe(0.01);
    expect(state.byPaymentMode).toEqual({ wallet: 0.01 });
    expect(state.byStatus).toEqual({
      settled: 0.01,
      "demo-paid": 0.01,
      failed: 0.05,
      verified: 0.02
    });
    expect(state.count).toBe(4);
  });

  it("does not let a quote count as a run or claim its reference", () => {
    const state = reduceSessionEvents([run({ isQuote: true }), run()]);
    expect(state).toMatchObject({ total: 0.01, count: 1, duplicateCount: 0, conflictCount: 0 });
  });

  it("separates networks and adds amounts without float drift", () => {
    const state = reduceSessionEvents([
      run({ paymentReference: "a", amountUsd: 0.1 }),
      run({ paymentReference: "b", amountUsd: 0.2 }),
      run({ paymentReference: "c", amountUsd: 0.5, network: "stellar:pubnet" })
    ]);
    expect(state.byNetwork).toEqual({ "stellar:testnet": 0.3, "stellar:pubnet": 0.5 });
    expect(state.groups["stellar:pubnet"]).toEqual({ wallet: { settled: 0.5 } });
    expect(formatSessionSpendingReport(state)).toContain("Settled spend (USD): 0.8");
  });
});
