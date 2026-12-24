import { DEFAULT_TIMESTAMP_MAX_AGE_MS, isFreshTimestamp, parseTimestamp } from "@query402/shared";

export {
  DEFAULT_TIMESTAMP_MAX_AGE_MS,
  isExpiredTimestamp,
  isFreshTimestamp,
  isStaleTimestamp,
  parseTimestamp
} from "@query402/shared";

/** Web-client view of the shared proof window. Boundary timestamps are not fresh. */
export function isReceiptFresh(input: {
  proofTimestamp: unknown;
  now?: Date | number;
  maxAgeMs?: number;
}): boolean {
  return isFreshTimestamp(input.proofTimestamp, input.now, input.maxAgeMs);
}

/** Render a timestamp only when it is valid and within the dashboard window. */
export function formatFreshTimestamp(
  value: unknown,
  now: Date | number = Date.now(),
  maxAgeMs = DEFAULT_TIMESTAMP_MAX_AGE_MS
): string {
  if (!isFreshTimestamp(value, now, maxAgeMs)) {
    return "stale";
  }
  const timestamp = parseTimestamp(value);
  return timestamp === null ? "stale" : new Date(timestamp).toLocaleString();
}

export type DashboardFreshnessStatus = "idle" | "loading" | "ready" | "stale" | "unavailable";

export interface DashboardFreshnessSnapshot<T> {
  status: DashboardFreshnessStatus;
  data: T | null;
  error: string | null;
  /** Clock time of the last successful observation. */
  lastObservedAt: number | null;
  /** Identifier of the newest request started for this source. */
  requestId: number | null;
  isLoading: boolean;
  isStale: boolean;
  isUnavailable: boolean;
}

export interface DashboardFreshnessOptions {
  /** Injectable clock so tests can advance time without sleeping. */
  now?: () => number;
  staleAfterMs?: number;
  setTimeout?: (handler: () => void, ms: number) => unknown;
  clearTimeout?: (handle: unknown) => void;
}

interface SourceState {
  data: unknown;
  error: string | null;
  lastObservedAt: number | null;
  requestId: number;
  pendingRequestId: number | null;
  timer: unknown | null;
}

function initialState(): SourceState {
  return {
    data: null,
    error: null,
    lastObservedAt: null,
    requestId: 0,
    pendingRequestId: null,
    timer: null
  };
}

/**
 * Tracks request state and the last valid observation independently per data
 * source. Each `begin` issues a monotonically increasing request id; responses
 * carrying an older id are ignored, so an overlapping refresh can never
 * overwrite newer data. Stale timers are owned by the tracker and released by
 * `reset`/`dispose`.
 */
export class DashboardFreshness {
  private readonly sources = new Map<string, SourceState>();
  private readonly listeners = new Set<() => void>();
  private readonly now: () => number;
  private readonly staleAfterMs: number;
  private readonly setTimer: (handler: () => void, ms: number) => unknown;
  private readonly clearTimer: (handle: unknown) => void;
  private disposed = false;

  constructor(options: DashboardFreshnessOptions = {}) {
    this.now = options.now ?? Date.now;
    const configuredMaxAge = options.staleAfterMs ?? DEFAULT_TIMESTAMP_MAX_AGE_MS;
    this.staleAfterMs =
      Number.isFinite(configuredMaxAge) && configuredMaxAge >= 0
        ? configuredMaxAge
        : DEFAULT_TIMESTAMP_MAX_AGE_MS;
    this.setTimer = options.setTimeout ?? ((handler, ms) => globalThis.setTimeout(handler, ms));
    this.clearTimer =
      options.clearTimeout ??
      ((handle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>));
  }

  private source(name: string): SourceState {
    let state = this.sources.get(name);
    if (!state) {
      state = initialState();
      this.sources.set(name, state);
    }
    return state;
  }

  private notify(): void {
    if (this.disposed) {
      return;
    }
    for (const listener of [...this.listeners]) {
      listener();
    }
  }

  private clearStaleTimer(state: SourceState): void {
    if (state.timer !== null) {
      this.clearTimer(state.timer);
      state.timer = null;
    }
  }

  private scheduleStaleTimer(name: string, state: SourceState): void {
    this.clearStaleTimer(state);
    if (this.disposed || state.lastObservedAt === null || this.staleAfterMs <= 0) {
      return;
    }

    const remaining = state.lastObservedAt + this.staleAfterMs - this.now();
    state.timer = this.setTimer(
      () => {
        state.timer = null;
        this.notify();
      },
      Math.max(0, remaining)
    );
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Start a request for a source and return its request id. */
  begin(name: string): number {
    const state = this.source(name);
    state.requestId += 1;
    state.pendingRequestId = state.requestId;
    state.error = null;
    this.notify();
    return state.requestId;
  }

  /**
   * Record a successful response. Returns false when the response belongs to
   * an older request and was intentionally ignored.
   */
  succeed<T>(name: string, requestId: number, data: T, observedAt: number = this.now()): boolean {
    const state = this.source(name);
    if (requestId !== state.requestId || state.pendingRequestId !== requestId) {
      return false;
    }

    state.data = data;
    state.error = null;
    state.pendingRequestId = null;
    state.lastObservedAt = Number.isFinite(observedAt) ? observedAt : this.now();
    this.scheduleStaleTimer(name, state);
    this.notify();
    return true;
  }

  /**
   * Record a failed response. Older failures are ignored. The last valid data
   * is preserved so a partial failure does not erase a good observation.
   */
  fail(name: string, requestId: number, error: unknown): boolean {
    const state = this.source(name);
    if (requestId !== state.requestId || state.pendingRequestId !== requestId) {
      return false;
    }

    state.pendingRequestId = null;
    state.error = error instanceof Error ? error.message : String(error);
    this.notify();
    return true;
  }

  get<T>(name: string): DashboardFreshnessSnapshot<T> {
    const state = this.sources.get(name) ?? initialState();
    const now = this.now();
    const isLoading = state.pendingRequestId !== null;
    const isStale =
      state.lastObservedAt !== null &&
      Number.isFinite(now) &&
      now - state.lastObservedAt >= this.staleAfterMs;
    const isUnavailable = state.data === null && state.error !== null;

    let status: DashboardFreshnessStatus = "idle";
    if (isLoading) {
      status = "loading";
    } else if (isUnavailable) {
      status = "unavailable";
    } else if (state.data !== null) {
      status = isStale ? "stale" : "ready";
    }

    return {
      status,
      data: state.data as T | null,
      error: state.error,
      lastObservedAt: state.lastObservedAt,
      requestId: state.pendingRequestId ?? (state.requestId > 0 ? state.requestId : null),
      isLoading,
      isStale,
      isUnavailable
    };
  }

  /**
   * Clear one source or every source. In-flight responses started before the
   * reset are ignored because the request id advances.
   */
  reset(name?: string): void {
    const names = name === undefined ? [...this.sources.keys()] : [name];
    for (const sourceName of names) {
      const state = this.source(sourceName);
      this.clearStaleTimer(state);
      state.requestId += 1;
      state.pendingRequestId = null;
      state.data = null;
      state.error = null;
      state.lastObservedAt = null;
    }
    this.notify();
  }

  dispose(): void {
    for (const state of this.sources.values()) {
      this.clearStaleTimer(state);
    }
    this.sources.clear();
    this.listeners.clear();
    this.disposed = true;
  }
}

/** Short label for dashboard status pills. */
export function freshnessStatusLabel(snapshot: DashboardFreshnessSnapshot<unknown>): string {
  switch (snapshot.status) {
    case "loading":
      return snapshot.data === null ? "loading" : "refreshing";
    case "ready":
      return "fresh";
    case "stale":
      return "stale";
    case "unavailable":
      return "unavailable";
    default:
      return "waiting";
  }
}
