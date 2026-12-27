import type {
  PaidRouteErrorCode,
  PaymentAttempt,
  PaymentFailureBreakdown,
  PaymentFailureErrorKey,
  PaymentFailureGroup,
  PaymentFailureSection,
  PaymentFailureSource
} from "@query402/shared";
import { paidRouteErrorCodeSchema } from "@query402/shared";

/** Default look-back for the breakdown, in hours. */
export const DEFAULT_FAILURE_WINDOW_HOURS = 24;
/** Groups with fewer attempts than this are flagged `lowSample`: one decline is not a trend. */
export const LOW_SAMPLE_THRESHOLD = 10;
/** The longest look-back the endpoint accepts: the analytics retention period. */
export const MAX_FAILURE_WINDOW_HOURS = 90 * 24;
/** The most attempts read for one breakdown; `truncated` says when the window held more. */
export const FAILURE_SAMPLE_LIMIT = 500;

const HOUR_MS = 3_600_000;
const KNOWN_CODES: readonly PaidRouteErrorCode[] = paidRouteErrorCodeSchema.options;
const KNOWN_SOURCES: readonly string[] = ["sponsored", "wallet", "demo"];
const PROVIDER_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

function emptyErrorCounts(): Record<PaymentFailureErrorKey, number> {
  const counts = { unknown: 0 } as Record<PaymentFailureErrorKey, number>;
  for (const code of KNOWN_CODES) counts[code] = 0;
  return counts;
}

/** Rows written before `paymentSource` existed, or with a value this build does not know. */
function sourceOf(payment: PaymentAttempt): PaymentFailureSource {
  return typeof payment.paymentSource === "string" && KNOWN_SOURCES.includes(payment.paymentSource)
    ? payment.paymentSource
    : "legacy";
}

/** A code from the shared list, else `unknown`. The free-text `error` field is never read. */
function errorKeyOf(payment: PaymentAttempt): PaymentFailureErrorKey {
  const code = payment.errorCode as string | undefined;
  return code !== undefined && (KNOWN_CODES as readonly string[]).includes(code)
    ? (code as PaidRouteErrorCode)
    : "unknown";
}

function providerOf(payment: PaymentAttempt): string {
  return typeof payment.providerId === "string" && PROVIDER_ID.test(payment.providerId)
    ? payment.providerId
    : "unknown";
}

function isDemo(payment: PaymentAttempt): boolean {
  return (
    payment.status === "demo-paid" ||
    payment.paymentSource === "demo" ||
    payment.evidenceKind === "demo"
  );
}

function rate(failures: number, attempts: number): number | null {
  return attempts === 0 ? null : Number((failures / attempts).toFixed(4));
}

function buildSection(payments: PaymentAttempt[]): PaymentFailureSection {
  const groups = new Map<string, PaymentFailureGroup>();
  let attempts = 0;
  let failures = 0;

  for (const payment of payments) {
    const provider = providerOf(payment);
    const source = sourceOf(payment);
    const key = `${provider}\u0000${source}`;
    let group = groups.get(key);
    if (!group) {
      group = {
        provider,
        source,
        attempts: 0,
        failures: 0,
        failureRate: null,
        lowSample: true,
        errorCodes: emptyErrorCounts()
      };
      groups.set(key, group);
    }
    group.attempts += 1;
    attempts += 1;
    if (payment.status === "failed") {
      group.failures += 1;
      failures += 1;
      group.errorCodes[errorKeyOf(payment)] += 1;
    }
  }

  const list = [...groups.values()];
  for (const group of list) {
    group.failureRate = rate(group.failures, group.attempts);
    group.lowSample = group.attempts < LOW_SAMPLE_THRESHOLD;
  }
  list.sort(
    (a, b) =>
      b.failures - a.failures ||
      a.provider.localeCompare(b.provider) ||
      a.source.localeCompare(b.source)
  );

  return { attempts, failures, failureRate: rate(failures, attempts), groups: list };
}

export interface FailureWindow {
  since: string;
  until: string;
}

/** A look-back of `hours` ending at `now`. */
export function failureWindow(hours: number, now: Date): FailureWindow {
  return {
    since: new Date(now.getTime() - hours * HOUR_MS).toISOString(),
    until: now.toISOString()
  };
}

/**
 * Failure breakdown over payment attempts that a storage backend already limited to the window
 * (newest first, at most `FAILURE_SAMPLE_LIMIT`).
 *
 * Attempts are grouped by provider and payment source, with known error codes counted inside each
 * group and everything else in an explicit `unknown` bucket. Demo traffic is reported in its own
 * section and never mixed into the live rates. Only counts, ids from fixed lists and rates are
 * output: no raw error text, facilitator result, payer key or transaction hash.
 */
export function buildPaymentFailureBreakdown(
  attempts: PaymentAttempt[],
  window: FailureWindow
): PaymentFailureBreakdown {
  return {
    window,
    sampleLimit: FAILURE_SAMPLE_LIMIT,
    truncated: attempts.length >= FAILURE_SAMPLE_LIMIT,
    lowSampleThreshold: LOW_SAMPLE_THRESHOLD,
    live: buildSection(attempts.filter((payment) => !isDemo(payment))),
    demo: buildSection(attempts.filter(isDemo))
  };
}
