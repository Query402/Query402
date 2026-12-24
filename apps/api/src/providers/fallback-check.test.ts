import { describe, expect, it } from "vitest";
import {
  FALLBACK_CHECK_CASES,
  FALLBACK_CHECK_SCHEMA,
  runFallbackCheck,
  runFallbackCheckCli,
  type FallbackCheckCase
} from "./fallback-check.js";

function caseByName(name: string): FallbackCheckCase {
  const found = FALLBACK_CHECK_CASES.find((item) => item.name === name);
  if (!found) {
    throw new Error(`Missing fallback check case: ${name}`);
  }
  return found;
}

describe("provider fallback behavior check", () => {
  it("passes every fixture case with stable provenance, reasons and item counts", async () => {
    const report = await runFallbackCheck();

    expect(report.schema).toBe(FALLBACK_CHECK_SCHEMA);
    expect(report.ok).toBe(true);
    expect(report.totals.failedCases).toBe(0);
    expect(report.cases.map((item) => item.name)).toEqual(
      FALLBACK_CHECK_CASES.map((item) => item.name)
    );
    for (const result of report.cases) {
      for (const step of result.steps) {
        expect(step.mismatches).toEqual([]);
        expect(step.observed.observedDurationMs).toBe(0);
      }
    }
  });

  it("covers consecutive failures and opens the circuit without extra adapter calls", async () => {
    const report = await runFallbackCheck({ cases: [caseByName("consecutive-failures")] });
    const result = report.cases[0];

    expect(report.ok).toBe(true);
    expect(result.steps).toHaveLength(4);
    expect(result.steps.slice(0, 3).map((step) => step.observed.fallbackReason)).toEqual([
      "adapter-error",
      "adapter-error",
      "adapter-error"
    ]);
    expect(result.steps[3].observed).toMatchObject({
      source: "deterministic-fallback",
      fallbackReason: "circuit-open",
      itemCount: 1,
      adapterCalled: false,
      circuitBreakerState: "open"
    });
  });

  it("reports unavailable when the adapter has no fallback (disabled fallback)", async () => {
    for (const name of ["unavailable", "disabled-fallback"]) {
      const report = await runFallbackCheck({ cases: [caseByName(name)] });
      expect(report.ok).toBe(true);
      expect(report.cases[0].steps[0].observed).toMatchObject({
        source: "unavailable",
        fallbackReason: "missing-fallback",
        usedFallback: true,
        itemCount: 0
      });
    }
  });

  it("recovers after the cooldown with the controlled clock", async () => {
    const report = await runFallbackCheck({ cases: [caseByName("recovery")] });
    const finalStep = report.cases[0].steps[2];

    expect(report.ok).toBe(true);
    expect(finalStep.observed).toMatchObject({
      source: "live",
      fallbackReason: null,
      usedFallback: false,
      itemCount: 2,
      adapterCalled: true
    });
  });

  it("isolates fixtures between cases and between runs", async () => {
    const failing = await runFallbackCheck({
      cases: [caseByName("consecutive-failures")]
    });
    const liveAfterFailure = await runFallbackCheck({ cases: [caseByName("live-success")] });

    expect(failing.ok).toBe(true);
    expect(liveAfterFailure.ok).toBe(true);
    expect(liveAfterFailure.cases[0].steps[0].observed).toMatchObject({
      source: "live",
      usedFallback: false,
      itemCount: 2
    });

    const firstRun = await runFallbackCheck();
    const secondRun = await runFallbackCheck();
    expect(JSON.stringify(secondRun)).toBe(JSON.stringify(firstRun));
  });

  it("returns exit code 1 and a report on mismatch", async () => {
    const brokenCase: FallbackCheckCase = {
      ...caseByName("live-success"),
      name: "broken-expectation",
      steps: [
        {
          ...caseByName("live-success").steps[0],
          expect: {
            source: "deterministic-fallback",
            fallbackReason: "timeout",
            usedFallback: true,
            itemCount: 99,
            timedOut: false,
            adapterCalled: true
          }
        }
      ]
    };
    let output = "";
    const code = await runFallbackCheckCli([], {
      cases: [brokenCase],
      stdout: (line) => {
        output += line;
      }
    });

    expect(code).toBe(1);
    const parsed = JSON.parse(output);
    expect(parsed.ok).toBe(false);
    expect(
      parsed.cases[0].steps[0].mismatches.map((item: { field: string }) => item.field)
    ).toEqual(["source", "fallbackReason", "usedFallback", "itemCount"]);
  });

  it("returns exit code 0 with matching expectations", async () => {
    let output = "";
    const code = await runFallbackCheckCli([], {
      stdout: (line) => {
        output += line;
      }
    });

    expect(code).toBe(0);
    expect(JSON.parse(output).ok).toBe(true);
  });
});
