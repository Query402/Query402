/**
 * Reproducible provider fallback behavior check (Issue #378).
 *
 * Runs the real DefaultProviderRegistry against injected fixture adapters and
 * compares provenance, fallback reason and item counts against per-case
 * expectations using a controlled clock. No external provider is called.
 *
 * Usage:
 *   npm run check:fallback --workspace @query402/api
 *   npx tsx apps/api/src/providers/fallback-check.ts
 */
import { fileURLToPath } from "node:url";
import type {
  CircuitBreakerState,
  ExecutionFallbackReason,
  ProviderResultItem,
  SourceType
} from "@query402/shared";
import type { ProviderAdapter } from "./core.js";
import { DefaultProviderRegistry, type CircuitBreakerConfig } from "./registry.js";

export const FALLBACK_CHECK_SCHEMA = "query402.provider-fallback-check.v1";
export const FALLBACK_CHECK_CLOCK_START_MS = Date.UTC(2026, 0, 1, 0, 0, 0);

export type FixtureExecutionAction = "success" | "error" | "timeout";

export interface FallbackCheckExpectation {
  source: SourceType;
  fallbackReason: ExecutionFallbackReason | null;
  usedFallback: boolean;
  itemCount: number;
  timedOut?: boolean;
  adapterCalled?: boolean;
}

export interface FallbackCheckStep {
  health?: boolean;
  execution?: FixtureExecutionAction;
  /** Advance the controlled clock by this many milliseconds before the step. */
  advanceMs?: number;
  expect: FallbackCheckExpectation;
}

export interface FallbackCheckCase {
  name: string;
  providerId: string;
  mode: "search" | "news" | "scrape";
  query: string;
  hasFallback: boolean;
  circuit?: Partial<CircuitBreakerConfig>;
  steps: FallbackCheckStep[];
}

export interface FallbackCheckObserved {
  source: SourceType;
  fallbackReason: ExecutionFallbackReason | null;
  usedFallback: boolean;
  itemCount: number;
  timedOut: boolean;
  circuitBreakerState: CircuitBreakerState | undefined;
  adapterCalled: boolean;
  observedDurationMs: number;
}

export interface FallbackCheckMismatch {
  field: string;
  expected: unknown;
  observed: unknown;
}

export interface FallbackCheckStepResult {
  step: number;
  passed: boolean;
  mismatches: FallbackCheckMismatch[];
  expectation: FallbackCheckExpectation;
  observed: FallbackCheckObserved;
}

export interface FallbackCheckCaseResult {
  name: string;
  providerId: string;
  passed: boolean;
  steps: FallbackCheckStepResult[];
}

export interface FallbackCheckReport {
  schema: typeof FALLBACK_CHECK_SCHEMA;
  clock: { startMs: number };
  ok: boolean;
  totals: {
    cases: number;
    passedCases: number;
    failedCases: number;
    steps: number;
    passedSteps: number;
    failedSteps: number;
  };
  cases: FallbackCheckCaseResult[];
}

const LIVE_ITEM_COUNT = 2;
const FALLBACK_ITEM_COUNT = 1;

class FixtureAdapter implements ProviderAdapter {
  public callCount = 0;
  private stepIndex = 0;

  constructor(
    public readonly id: string,
    private readonly steps: readonly FallbackCheckStep[]
  ) {}

  setStepIndex(index: number): void {
    this.stepIndex = index;
  }

  private currentStep(): FallbackCheckStep {
    return this.steps[this.stepIndex] ?? { expect: this.steps[this.steps.length - 1].expect };
  }

  async isHealthy(): Promise<boolean> {
    return this.currentStep().health ?? true;
  }

  async execute(queryOrUrl: string): Promise<ProviderResultItem[]> {
    this.callCount++;
    const action = this.currentStep().execution ?? "success";
    if (action === "error") {
      throw new Error("Fixture adapter failure");
    }
    if (action === "timeout") {
      return new Promise<ProviderResultItem[]>(() => {
        // Never settles: the registry timeout must win.
      });
    }
    return buildLiveItems(queryOrUrl, LIVE_ITEM_COUNT);
  }
}

/** Same fixture adapter plus a deterministic fallback (fallback enabled). */
class FallbackFixtureAdapter extends FixtureAdapter {
  getFallback(queryOrUrl: string): ProviderResultItem[] {
    return buildFallbackItems(queryOrUrl, FALLBACK_ITEM_COUNT);
  }
}

function buildLiveItems(queryOrUrl: string, count: number): ProviderResultItem[] {
  return Array.from({ length: count }, (_, index) => ({
    title: `Live result ${index + 1} for ${queryOrUrl}`,
    url: `https://live.example/${index + 1}`,
    snippet: "fixture live item",
    score: 1
  }));
}

function buildFallbackItems(queryOrUrl: string, count: number): ProviderResultItem[] {
  return Array.from({ length: count }, (_, index) => ({
    title: `Fallback result ${index + 1} for ${queryOrUrl}`,
    url: `https://fallback.example/${index + 1}`,
    snippet: "fixture fallback item",
    score: 1
  }));
}

function makeAdapter(testCase: FallbackCheckCase): FixtureAdapter {
  return testCase.hasFallback
    ? new FallbackFixtureAdapter(testCase.providerId, testCase.steps)
    : new FixtureAdapter(testCase.providerId, testCase.steps);
}

export const FALLBACK_CHECK_CASES: readonly FallbackCheckCase[] = [
  {
    name: "live-success",
    providerId: "search.live",
    mode: "search",
    query: "fallback-check live",
    hasFallback: true,
    circuit: { maxFailures: 3, cooldownMs: 30000, timeoutMs: 100 },
    steps: [
      {
        health: true,
        execution: "success",
        expect: {
          source: "live",
          fallbackReason: null,
          usedFallback: false,
          itemCount: LIVE_ITEM_COUNT,
          timedOut: false,
          adapterCalled: true
        }
      }
    ]
  },
  {
    name: "timeout",
    providerId: "search.live",
    mode: "search",
    query: "fallback-check timeout",
    hasFallback: true,
    circuit: { maxFailures: 3, cooldownMs: 30000, timeoutMs: 10 },
    steps: [
      {
        health: true,
        execution: "timeout",
        expect: {
          source: "deterministic-fallback",
          fallbackReason: "timeout",
          usedFallback: true,
          itemCount: FALLBACK_ITEM_COUNT,
          timedOut: true,
          adapterCalled: true
        }
      }
    ]
  },
  {
    name: "unavailable",
    providerId: "search.live",
    mode: "search",
    query: "fallback-check unavailable",
    hasFallback: false,
    circuit: { maxFailures: 3, cooldownMs: 30000, timeoutMs: 100 },
    steps: [
      {
        health: false,
        expect: {
          source: "unavailable",
          fallbackReason: "missing-fallback",
          usedFallback: true,
          itemCount: 0,
          timedOut: false,
          adapterCalled: false
        }
      }
    ]
  },
  {
    name: "disabled-fallback",
    providerId: "search.live",
    mode: "search",
    query: "fallback-check disabled",
    hasFallback: false,
    circuit: { maxFailures: 3, cooldownMs: 30000, timeoutMs: 100 },
    steps: [
      {
        health: true,
        execution: "error",
        expect: {
          source: "unavailable",
          fallbackReason: "missing-fallback",
          usedFallback: true,
          itemCount: 0,
          timedOut: false,
          adapterCalled: true
        }
      }
    ]
  },
  {
    name: "consecutive-failures",
    providerId: "search.live",
    mode: "search",
    query: "fallback-check consecutive",
    hasFallback: true,
    circuit: { maxFailures: 3, cooldownMs: 30000, timeoutMs: 100 },
    steps: [
      {
        health: true,
        execution: "error",
        expect: {
          source: "deterministic-fallback",
          fallbackReason: "adapter-error",
          usedFallback: true,
          itemCount: FALLBACK_ITEM_COUNT,
          timedOut: false,
          adapterCalled: true
        }
      },
      {
        health: true,
        execution: "error",
        expect: {
          source: "deterministic-fallback",
          fallbackReason: "adapter-error",
          usedFallback: true,
          itemCount: FALLBACK_ITEM_COUNT,
          timedOut: false,
          adapterCalled: true
        }
      },
      {
        health: true,
        execution: "error",
        expect: {
          source: "deterministic-fallback",
          fallbackReason: "adapter-error",
          usedFallback: true,
          itemCount: FALLBACK_ITEM_COUNT,
          timedOut: false,
          adapterCalled: true
        }
      },
      {
        health: true,
        execution: "success",
        expect: {
          source: "deterministic-fallback",
          fallbackReason: "circuit-open",
          usedFallback: true,
          itemCount: FALLBACK_ITEM_COUNT,
          timedOut: false,
          adapterCalled: false
        }
      }
    ]
  },
  {
    name: "recovery",
    providerId: "search.live",
    mode: "search",
    query: "fallback-check recovery",
    hasFallback: true,
    circuit: { maxFailures: 2, cooldownMs: 1000, timeoutMs: 100 },
    steps: [
      {
        health: true,
        execution: "error",
        expect: {
          source: "deterministic-fallback",
          fallbackReason: "adapter-error",
          usedFallback: true,
          itemCount: FALLBACK_ITEM_COUNT,
          timedOut: false,
          adapterCalled: true
        }
      },
      {
        health: true,
        execution: "error",
        expect: {
          source: "deterministic-fallback",
          fallbackReason: "adapter-error",
          usedFallback: true,
          itemCount: FALLBACK_ITEM_COUNT,
          timedOut: false,
          adapterCalled: true
        }
      },
      {
        health: true,
        execution: "success",
        advanceMs: 1001,
        expect: {
          source: "live",
          fallbackReason: null,
          usedFallback: false,
          itemCount: LIVE_ITEM_COUNT,
          timedOut: false,
          adapterCalled: true
        }
      }
    ]
  },
  {
    name: "deterministic-provider",
    providerId: "search.basic",
    mode: "search",
    query: "fallback-check deterministic",
    hasFallback: true,
    circuit: { maxFailures: 3, cooldownMs: 30000, timeoutMs: 100 },
    steps: [
      {
        health: true,
        execution: "success",
        expect: {
          source: "deterministic-fallback",
          fallbackReason: "deterministic-provider",
          usedFallback: true,
          itemCount: FALLBACK_ITEM_COUNT,
          timedOut: false,
          adapterCalled: false
        }
      }
    ]
  }
];

function compareStep(
  expectation: FallbackCheckExpectation,
  observed: FallbackCheckObserved
): FallbackCheckMismatch[] {
  const mismatches: FallbackCheckMismatch[] = [];
  const check = (field: string, expected: unknown, actual: unknown) => {
    if (expected !== actual) {
      mismatches.push({ field, expected, observed: actual });
    }
  };

  check("source", expectation.source, observed.source);
  check("fallbackReason", expectation.fallbackReason, observed.fallbackReason);
  check("usedFallback", expectation.usedFallback, observed.usedFallback);
  check("itemCount", expectation.itemCount, observed.itemCount);
  if (expectation.timedOut !== undefined) {
    check("timedOut", expectation.timedOut, observed.timedOut);
  }
  if (expectation.adapterCalled !== undefined) {
    check("adapterCalled", expectation.adapterCalled, observed.adapterCalled);
  }
  return mismatches;
}

export interface RunFallbackCheckOptions {
  cases?: readonly FallbackCheckCase[];
  clockStartMs?: number;
}

export async function runFallbackCheck(
  options: RunFallbackCheckOptions = {}
): Promise<FallbackCheckReport> {
  const cases = options.cases ?? FALLBACK_CHECK_CASES;
  const clockStartMs = options.clockStartMs ?? FALLBACK_CHECK_CLOCK_START_MS;
  const caseResults: FallbackCheckCaseResult[] = [];

  for (const testCase of cases) {
    let nowMs = clockStartMs;
    const clock = () => nowMs;
    const registry = new DefaultProviderRegistry({
      maxFailures: testCase.circuit?.maxFailures ?? 3,
      cooldownMs: testCase.circuit?.cooldownMs ?? 30000,
      timeoutMs: testCase.circuit?.timeoutMs ?? 100,
      now: clock
    });
    const fixtureAdapter = makeAdapter(testCase);
    registry.register(fixtureAdapter);

    const stepResults: FallbackCheckStepResult[] = [];
    for (let index = 0; index < testCase.steps.length; index++) {
      const step = testCase.steps[index];
      if (step.advanceMs) {
        nowMs += step.advanceMs;
      }
      fixtureAdapter.setStepIndex(index);
      const callsBefore = fixtureAdapter.callCount;

      const result = await registry.execute(testCase.mode, testCase.providerId, testCase.query);

      const observed: FallbackCheckObserved = {
        source: result.source,
        fallbackReason: result.execution.fallbackReason ?? null,
        usedFallback: result.execution.usedFallback,
        itemCount: result.items.length,
        timedOut: result.execution.timedOut === true,
        circuitBreakerState: result.execution.circuitBreakerState,
        adapterCalled: fixtureAdapter.callCount > callsBefore,
        observedDurationMs: result.execution.observedDurationMs
      };
      const mismatches = compareStep(step.expect, observed);
      stepResults.push({
        step: index + 1,
        passed: mismatches.length === 0,
        mismatches,
        expectation: step.expect,
        observed
      });
    }

    caseResults.push({
      name: testCase.name,
      providerId: testCase.providerId,
      passed: stepResults.every((result) => result.passed),
      steps: stepResults
    });
  }

  const allSteps = caseResults.flatMap((result) => result.steps);
  const passedSteps = allSteps.filter((step) => step.passed).length;
  const passedCases = caseResults.filter((result) => result.passed).length;

  return {
    schema: FALLBACK_CHECK_SCHEMA,
    clock: { startMs: clockStartMs },
    ok: passedCases === caseResults.length,
    totals: {
      cases: caseResults.length,
      passedCases,
      failedCases: caseResults.length - passedCases,
      steps: allSteps.length,
      passedSteps,
      failedSteps: allSteps.length - passedSteps
    },
    cases: caseResults
  };
}

export interface FallbackCheckCliOptions extends RunFallbackCheckOptions {
  stdout?: (line: string) => void;
}

/** Print the stable JSON report and return an exit code (0 on match, 1 on mismatch). */
export async function runFallbackCheckCli(
  argv: string[] = [],
  options: FallbackCheckCliOptions = {}
): Promise<number> {
  const stdout = options.stdout ?? ((line: string) => console.log(line));
  if (argv.includes("--help") || argv.includes("-h")) {
    stdout("Usage: npm run check:fallback --workspace @query402/api");
    stdout("Runs the provider registry against local fixture adapters and prints a JSON report.");
    stdout("Exit code is 0 when every case matches its expectation, 1 otherwise.");
    return 0;
  }

  const report = await runFallbackCheck(options);
  stdout(JSON.stringify(report, null, 2));
  return report.ok ? 0 : 1;
}

const isMainModule = process.argv[1] === fileURLToPath(import.meta.url);
if (isMainModule) {
  runFallbackCheckCli(process.argv.slice(2))
    .then((code) => process.exit(code))
    .catch((err) => {
      console.error("Fallback check failed:", err instanceof Error ? err.message : err);
      process.exit(1);
    });
}
