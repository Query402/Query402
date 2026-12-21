/**
 * Local session spending ledger for completed agent runs.
 *
 * Opt-in: callers reduce public completion events into a ledger and render a
 * sanitized report. The default CLI payment flow is untouched.
 */

export type PaymentModeLike = string;

export interface SessionCompletionEvent {
  /** Network the run targeted (e.g. stellar:testnet). */
  network?: string;
  /** Payment mode used for the run. */
  paymentMode?: string;
  payment_mode?: string;
  mode?: string;
  /** Payment status outcome. */
  status?: string;
  paymentStatus?: string;
  payment_status?: string;
  /** Amount in USD for the run (a quote is not settled spend). */
  amountUsd?: number;
  amount_usd?: number;
  priceUsd?: number;
  price_usd?: number;
  price?: number;
  /** Payment reference used for deduplication. */
  paymentReference?: string;
  payment_reference?: string;
  reference?: string;
  transactionHash?: string;
  transaction_hash?: string;
  traceId?: string;
  trace_id?: string;
  idempotencyKey?: string;
  idempotency_key?: string;
  /** True when this event represents a quote rather than a completed run. */
  isQuote?: boolean;
  is_quote?: boolean;
  quote?: boolean;
  /** Network/payment mode/status grouping key override. */
  key?: string;
}

export interface LedgerTotalsGroup {
  [status: string]: number;
}

export interface LedgerModeGroup {
  [mode: string]: LedgerTotalsGroup;
}

export interface LedgerNetworkGroup {
  [network: string]: LedgerModeGroup;
}

export interface SessionSpendingLedgerState {
  /** 3D totals: network -> paymentMode -> status -> amount (USD). */
  groups: LedgerNetworkGroup;
  /** Flat totals by network. */
  byNetwork: Record<string, number>;
  by_network: Record<string, number>;
  /** Flat totals by payment mode. */
  byPaymentMode: Record<string, number>;
  by_payment_mode: Record<string, number>;
  byMode: Record<string, number>;
  /** Flat totals by status. */
  byStatus: Record<string, number>;
  by_status: Record<string, number>;
  /** Total amount counted as spend (quotes excluded). */
  total: number;
  totalUsd: number;
  total_usd: number;
  /** Number of completed runs counted. */
  count: number;
  runCount: number;
  /** Number of duplicate events skipped. */
  duplicateCount: number;
  duplicate_count: number;
  /** Conflicting outcomes flagged (same reference, different outcome). */
  conflicts: string[];
  conflictCount: number;
  conflict_count: number;
  /** Seen payment references. */
  seenReferences: string[];
  seen_references: string[];
  /** Sanitized totals (no references/secrets). */
  sanitizedTotals: Record<string, unknown>;
  sanitized_totals: Record<string, unknown>;
}

export interface RecordResult {
  added: boolean;
  duplicate: boolean;
  conflict: boolean;
  counted: boolean;
  reason?: string;
}

function normalizeNetwork(event: SessionCompletionEvent): string {
  return (event.network ?? "unknown").trim() || "unknown";
}

function normalizeMode(event: SessionCompletionEvent): string {
  return (
    event.paymentMode ??
    event.payment_mode ??
    event.mode ??
    "unknown"
  )
    .toString()
    .trim() || "unknown";
}

function normalizeStatus(event: SessionCompletionEvent): string {
  return (
    event.status ??
    event.paymentStatus ??
    event.payment_status ??
    "unknown"
  )
    .toString()
    .trim() || "unknown";
}

function normalizeAmount(event: SessionCompletionEvent): number {
  const value =
    event.amountUsd ??
    event.amount_usd ??
    event.priceUsd ??
    event.price_usd ??
    event.price;
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function normalizeReference(event: SessionCompletionEvent): string | null {
  const ref =
    event.paymentReference ??
    event.payment_reference ??
    event.reference ??
    event.transactionHash ??
    event.transaction_hash ??
    event.traceId ??
    event.trace_id ??
    event.idempotencyKey ??
    event.idempotency_key;
  if (typeof ref !== "string" || ref.trim() === "") {
    return null;
  }
  return ref.trim();
}

function isQuote(event: SessionCompletionEvent): boolean {
  if (event.isQuote === true || event.is_quote === true || event.quote === true) {
    return true;
  }
  const status = normalizeStatus(event).toLowerCase();
  return status === "quote" || status === "quoted" || status.includes("quote");
}

function outcomeSignature(event: SessionCompletionEvent): string {
  return JSON.stringify({
    network: normalizeNetwork(event),
    mode: normalizeMode(event),
    status: normalizeStatus(event),
    amount: normalizeAmount(event)
  });
}

export function createEmptyLedger(): SessionSpendingLedgerState {
  return {
    groups: {},
    byNetwork: {},
    by_network: {},
    byPaymentMode: {},
    by_payment_mode: {},
    byMode: {},
    byStatus: {},
    by_status: {},
    total: 0,
    totalUsd: 0,
    total_usd: 0,
    count: 0,
    runCount: 0,
    duplicateCount: 0,
    duplicate_count: 0,
    conflicts: [],
    conflictCount: 0,
    conflict_count: 0,
    seenReferences: [],
    seen_references: [],
    sanitizedTotals: {},
    sanitized_totals: {}
  };
}

export function recordCompletionEvent(
  state: SessionSpendingLedgerState,
  event: SessionCompletionEvent
): { state: SessionSpendingLedgerState; result: RecordResult } {
  const next: SessionSpendingLedgerState = {
    ...state,
    groups: { ...state.groups },
    byNetwork: { ...state.byNetwork },
    by_network: { ...state.byNetwork },
    byPaymentMode: { ...state.byPaymentMode },
    by_payment_mode: { ...state.byPaymentMode },
    byMode: { ...state.byMode },
    byStatus: { ...state.byStatus },
    by_status: { ...state.byStatus },
    conflicts: [...state.conflicts],
    seenReferences: [...state.seenReferences],
    seen_references: [...state.seenReferences],
    sanitizedTotals: { ...state.sanitizedTotals },
    sanitized_totals: { ...state.sanitizedTotals }
  };

  const ref = normalizeReference(event);
  const quote = isQuote(event);
  const network = normalizeNetwork(event);
  const mode = normalizeMode(event);
  const status = normalizeStatus(event);
  const amount = normalizeAmount(event);

  // Dedup repeated payment references.
  if (ref && state.seenReferences.includes(ref)) {
    const previousOutcome = state.sanitizedTotals[`ref:${ref}`];
    const currentOutcome = outcomeSignature(event);
    let conflict = false;
    if (previousOutcome && previousOutcome !== currentOutcome) {
      conflict = true;
      const message = `Conflicting outcome for payment reference ${ref}`;
      if (!next.conflicts.includes(message)) {
        next.conflicts.push(message);
      }
    }
    next.duplicateCount += 1;
    next.duplicate_count = next.duplicateCount;
    next.conflictCount = next.conflicts.length;
    next.conflict_count = next.conflictCount;
    next.sanitizedTotals = buildSanitizedTotals(next);
    next.sanitized_totals = next.sanitizedTotals;
    return {
      state: next,
      result: {
        added: false,
        duplicate: true,
        conflict,
        counted: false,
        reason: conflict ? "conflicting_duplicate" : "duplicate"
      }
    };
  }

  // Record reference for future dedup.
  if (ref) {
    next.seenReferences.push(ref);
    next.seen_references = next.seenReferences;
    next.sanitizedTotals[`ref:${ref}`] = outcomeSignature(event);
  }

  // Do not count a quote as settled spend.
  const counted = !quote;
  if (counted) {
    next.groups[network] = next.groups[network] ? { ...next.groups[network] } : {};
    const modeGroup = next.groups[network][mode]
      ? { ...next.groups[network][mode] }
      : {};
    modeGroup[status] = (modeGroup[status] ?? 0) + amount;
    next.groups[network][mode] = modeGroup;

    next.byNetwork[network] = (next.byNetwork[network] ?? 0) + amount;
    next.by_network = next.byNetwork;
    next.byPaymentMode[mode] = (next.byPaymentMode[mode] ?? 0) + amount;
    next.by_payment_mode = next.byPaymentMode;
    next.byMode[mode] = (next.byMode[mode] ?? 0) + amount;
    next.byStatus[status] = (next.byStatus[status] ?? 0) + amount;
    next.by_status = next.byStatus;

    next.total += amount;
    next.totalUsd = next.total;
    next.total_usd = next.total;
  }

  next.count += 1;
  next.runCount = next.count;

  next.conflictCount = next.conflicts.length;
  next.conflict_count = next.conflictCount;
  next.sanitizedTotals = buildSanitizedTotals(next);
  next.sanitized_totals = next.sanitizedTotals;

  return {
    state: next,
    result: {
      added: true,
      duplicate: false,
      conflict: false,
      counted
    }
  };
}

function buildSanitizedTotals(state: SessionSpendingLedgerState): Record<string, unknown> {
  // Sanitized: only aggregate amounts, no references, payment headers, or secrets.
  return {
    total: state.total,
    totalUsd: state.total,
    count: state.count,
    duplicateCount: state.duplicateCount,
    conflictCount: state.conflicts.length,
    conflicts: state.conflicts,
    byNetwork: state.byNetwork,
    byPaymentMode: state.byPaymentMode,
    byStatus: state.byStatus,
    groups: state.groups
  };
}

export function reduceSessionCompletion(
  state: SessionSpendingLedgerState,
  event: SessionCompletionEvent
): SessionSpendingLedgerState {
  return recordCompletionEvent(state, event).state;
}

export const sessionSpendingReducer = reduceSessionCompletion;

export function reduceCompletionEvent(
  state: SessionSpendingLedgerState,
  event: SessionCompletionEvent
): SessionSpendingLedgerState {
  return reduceSessionCompletion(state, event);
}

export class SessionSpendingLedger {
  private state: SessionSpendingLedgerState;

  constructor() {
    this.state = createEmptyLedger();
  }

  record(event: SessionCompletionEvent): RecordResult {
    const outcome = recordCompletionEvent(this.state, event);
    this.state = outcome.state;
    return outcome.result;
  }

  add(event: SessionCompletionEvent): RecordResult {
    return this.record(event);
  }

  reduce(event: SessionCompletionEvent): SessionSpendingLedgerState {
    this.state = reduceSessionCompletion(this.state, event);
    return this.state;
  }

  getState(): SessionSpendingLedgerState {
    return this.state;
  }

  get totals(): SessionSpendingLedgerState {
    return this.state;
  }

  get conflicts(): string[] {
    return this.state.conflicts;
  }

  report(): string {
    return formatSessionSpendingReport(this.state);
  }

  toJSON(): Record<string, unknown> {
    return this.state.sanitizedTotals;
  }
}

export function createSessionSpendingLedger(): SessionSpendingLedger {
  return new SessionSpendingLedger();
}

export function createSessionLedger(): SessionSpendingLedger {
  return createSessionSpendingLedger();
}

export function reduceSessionEvents(
  events: SessionCompletionEvent[],
  initial: SessionSpendingLedgerState = createEmptyLedger()
): SessionSpendingLedgerState {
  return events.reduce((acc, event) => reduceSessionCompletion(acc, event), initial);
}

export function formatSessionSpendingReport(
  state: SessionSpendingLedgerState | SessionSpendingLedger
): string {
  const ledger = state instanceof SessionSpendingLedger ? state.getState() : state;
  const lines: string[] = [];
  lines.push("=== Query402 Session Spending Ledger ===");
  lines.push(`Total counted spend (USD): ${ledger.total}`);
  lines.push(`Completed runs: ${ledger.count}`);
  lines.push(`Duplicates skipped: ${ledger.duplicateCount}`);
  lines.push(`Conflicts: ${ledger.conflicts.length}`);
  lines.push("");
  lines.push("By network:");
  for (const [network, amount] of Object.entries(ledger.byNetwork)) {
    lines.push(`  ${network}: ${amount}`);
  }
  lines.push("By payment mode:");
  for (const [mode, amount] of Object.entries(ledger.byPaymentMode)) {
    lines.push(`  ${mode}: ${amount}`);
  }
  lines.push("By status:");
  for (const [status, amount] of Object.entries(ledger.byStatus)) {
    lines.push(`  ${status}: ${amount}`);
  }
  if (ledger.conflicts.length > 0) {
    lines.push("");
    lines.push("Conflicts:");
    for (const conflict of ledger.conflicts) {
      lines.push(`  - ${conflict}`);
    }
  }
  return lines.join("\n");
}

export function getSessionTotals(
  state: SessionSpendingLedgerState | SessionSpendingLedger
): Record<string, unknown> {
  const ledger = state instanceof SessionSpendingLedger ? state.getState() : state;
  return ledger.sanitizedTotals;
}

export function getSanitizedSessionTotals(
  state: SessionSpendingLedgerState | SessionSpendingLedger
): Record<string, unknown> {
  return getSessionTotals(state);
}

// Aliases for discoverability.
export const SessionLedger = SessionSpendingLedger;
export const SpendingLedger = SessionSpendingLedger;
export const createLedger = createSessionSpendingLedger;
export const createSessionLedgerState = createEmptyLedger;
export const sessionLedgerReducer = sessionSpendingReducer;
export const ledgerReducer = sessionSpendingReducer;
export const spendingReducer = sessionSpendingReducer;
