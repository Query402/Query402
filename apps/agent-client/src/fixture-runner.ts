import { USDC_TESTNET_ADDRESS } from "@x402/stellar";
import { runPaidQuery } from "./client.js";
import { FIXTURE_NETWORK, type FixtureLifecycleState } from "./fixture-state.js";
import { startPaidQueryFixtureServer } from "./fixture-server.js";

export type FixtureCheckScenarioName = "all" | "happy" | "decline" | "retry" | "delayed";

export interface FixtureCheckScenarioReport {
  scenario: Exclude<FixtureCheckScenarioName, "all">;
  passed: boolean;
  attempts: number;
  finalStatus: number | null;
  observedStates: FixtureLifecycleState[];
  detail: string;
}

export interface FixtureCheckSummary {
  ok: boolean;
  network: string;
  scenarios: FixtureCheckScenarioReport[];
}

const VALID_SCENARIOS = new Set<FixtureCheckScenarioName>([
  "all",
  "happy",
  "decline",
  "retry",
  "delayed"
]);

export function isFixtureCheckScenario(value: string): value is FixtureCheckScenarioName {
  return VALID_SCENARIOS.has(value as FixtureCheckScenarioName);
}

const createFixtureHeaders = async () => ({
  "PAYMENT-SIGNATURE": "fixture-quote-bound-payment"
});

export async function runFixtureCheckSuite(
  requested: FixtureCheckScenarioName = "all"
): Promise<FixtureCheckSummary> {
  const server = await startPaidQueryFixtureServer();
  const targets: Array<Exclude<FixtureCheckScenarioName, "all">> =
    requested === "all" ? ["happy", "decline", "retry", "delayed"] : [requested];
  const reports: FixtureCheckScenarioReport[] = [];

  const baseDeps = {
    apiBaseUrl: server.baseUrl,
    demoMode: false,
    expectedNetwork: FIXTURE_NETWORK,
    expectedAsset: USDC_TESTNET_ADDRESS,
    maxPriceUsd: 0.05,
    createWallet: () => ({
      address: "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF",
      signAuthEntry: async () => ({})
    }),
    createPaymentHeaders: createFixtureHeaders
  };

  try {
    for (const scenario of targets) {
      if (scenario === "happy") {
        server.reset();
        const res = await runPaidQuery(
          { mode: "search", provider: "search.basic", query: "stellar x402" },
          baseDeps
        );
        const states = server.state.getTransitions().map((t) => t.to);
        reports.push({
          scenario,
          passed: res.ok && res.status === 200 && states.includes("result_delivered"),
          attempts: 1,
          finalStatus: res.status,
          observedStates: states,
          detail: "Challenge, approval, settlement, and result transitions succeeded."
        });
      } else if (scenario === "decline") {
        server.reset({
          declineSettlement: {
            status: 402,
            errorCode: "payment_failed",
            message: "Facilitator rejected signature"
          }
        });
        const res = await runPaidQuery(
          { mode: "search", provider: "search.basic", query: "declined query" },
          baseDeps
        );
        const states = server.state.getTransitions().map((t) => t.to);
        reports.push({
          scenario,
          passed:
            !res.ok &&
            res.status === 402 &&
            res.body?.errorCode === "payment_failed" &&
            states.includes("settlement_failed"),
          attempts: 1,
          finalStatus: res.status,
          observedStates: states,
          detail: "Declined settlement surfaced structured payment_failed status without hanging."
        });
      } else if (scenario === "retry") {
        server.reset({
          failPaidAttemptsBeforeSuccess: 1,
          transientStatus: 503,
          transientErrorCode: "provider_error"
        });
        const first = await runPaidQuery(
          { mode: "news", provider: "news.fast", query: "soroban retry" },
          baseDeps
        );
        const second = await runPaidQuery(
          { mode: "news", provider: "news.fast", query: "soroban retry" },
          baseDeps
        );
        const states = server.state.getTransitions().map((t) => t.to);
        reports.push({
          scenario,
          passed:
            !first.ok &&
            first.status === 503 &&
            second.ok &&
            second.status === 200 &&
            states.includes("retry_required"),
          attempts: 2,
          finalStatus: second.status,
          observedStates: states,
          detail: "Transient 503 recovered cleanly on retry and reached settled result."
        });
      } else if (scenario === "delayed") {
        server.reset({ delaysMs: { result: 35 } });
        const res = await runPaidQuery(
          { mode: "scrape", provider: "scrape.page", url: "https://developers.stellar.org" },
          baseDeps
        );
        const states = server.state.getTransitions().map((t) => t.to);
        reports.push({
          scenario,
          passed: res.ok && res.status === 200 && states.includes("result_delivered"),
          attempts: 1,
          finalStatus: res.status,
          observedStates: states,
          detail: "Delayed response completed cleanly within caller deadline."
        });
      }
    }
  } finally {
    await server.close();
  }

  return {
    ok: reports.every((r) => r.passed),
    network: FIXTURE_NETWORK,
    scenarios: reports
  };
}

export function formatFixtureCheckSummary(summary: FixtureCheckSummary): string {
  const lines = [
    "=== Query402 Local Fixture Integration Check ===",
    `Network: ${summary.network}`,
    `Overall: ${summary.ok ? "PASS" : "FAIL"}`
  ];
  for (const row of summary.scenarios) {
    lines.push(
      `  [${row.passed ? "PASS" : "FAIL"}] ${row.scenario.padEnd(8)} status=${row.finalStatus ?? "n/a"} attempts=${row.attempts} states=${row.observedStates.join("->")}`
    );
  }
  return lines.join("\n");
}
