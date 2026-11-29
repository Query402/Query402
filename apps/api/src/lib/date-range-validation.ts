/**
 * Shared date-range validation for analytics endpoints.
 *
 * Enforces a documented maximum date-range window and rejects reversed or
 * oversized ranges with a stable 400 error payload before the request reaches
 * the query layer.
 *
 * The helper always resolves an effective interval:
 *   - both bounds supplied: the requested interval (rejected if reversed or
 *     wider than MAX_DATE_RANGE_DAYS)
 *   - only start_date supplied: [start_date, start_date + MAX_DATE_RANGE_DAYS]
 *   - only end_date supplied: [end_date - MAX_DATE_RANGE_DAYS, end_date]
 *   - neither supplied: [now - MAX_DATE_RANGE_DAYS, now]
 *
 * Routes must pass the returned dates to the storage layer so an omitted or
 * one-sided bound cannot turn into an unbounded scan.
 *
 * ## Configuration
 *
 * MAX_DATE_RANGE_DAYS defines the maximum allowed window between start and end
 * dates (inclusive). Requests spanning a larger window are rejected.
 *
 * Documented maximum: 90 days
 *   - Matches the analytics retention window so queries stay bounded to the
 *     period for which sensitive fields are still available.
 *
 * Stable error payload shape:
 *   { error: "invalid_date_range", message: string, [detail?: string] }
 */

/** Milliseconds in one day, used for window calculations. */
const MS_PER_DAY = 24 * 60 * 60 * 1000;

/** Documented maximum analytics query window (days). */
export const MAX_DATE_RANGE_DAYS = 90;

/** Documented maximum analytics query window (milliseconds). */
export const MAX_DATE_RANGE_MS = MAX_DATE_RANGE_DAYS * MS_PER_DAY;

/** Stable error payload for reversed ranges (end before start). */
export const REVERSED_DATE_RANGE_ERROR = {
  error: "invalid_date_range",
  message: "End date must be on or after the start date"
} as const;

/** Stable error payload for ranges exceeding the maximum window. */
export const OVERSIZED_DATE_RANGE_ERROR = {
  error: "invalid_date_range",
  message: `Date range exceeds the maximum allowed window of ${MAX_DATE_RANGE_DAYS} days`
} as const;

/** Stable error payload for an unparsable start_date. */
export const INVALID_START_DATE_ERROR = {
  error: "invalid_date_range",
  message: "start_date must be a valid ISO 8601 date or datetime"
} as const;

/** Stable error payload for an unparsable end_date. */
export const INVALID_END_DATE_ERROR = {
  error: "invalid_date_range",
  message: "end_date must be a valid ISO 8601 date or datetime"
} as const;

/** Every stable error payload returned by validateDateRange. */
export type DateRangeError =
  | typeof REVERSED_DATE_RANGE_ERROR
  | typeof OVERSIZED_DATE_RANGE_ERROR
  | typeof INVALID_START_DATE_ERROR
  | typeof INVALID_END_DATE_ERROR;

/**
 * Result of validating a date range.
 *
 * When `ok` is false the endpoint should respond with 400 using the attached
 * error payload. When `ok` is true the parsed, bounded dates are safe to pass
 * to the query layer.
 */
export type DateRangeValidationResult =
  { ok: true; startDate: Date; endDate: Date } | { ok: false; error: DateRangeError };

/**
 * Validate a date range used by analytics endpoints.
 *
 * Accepts ISO 8601 date or datetime strings (for example "2024-01-15" or
 * "2024-01-15T10:00:00Z"). Date-only bounds cover the whole UTC day: a
 * date-only start begins at 00:00:00.000 and a date-only end finishes at
 * 23:59:59.999.
 *
 * Returns a stable 400-style error when:
 * - `endDate` is before `startDate` (reversed range)
 * - the effective span exceeds MAX_DATE_RANGE_DAYS
 *
 * Missing bounds are capped rather than left unbounded: the omitted side is
 * derived from the supplied bound so the returned interval is never wider than
 * MAX_DATE_RANGE_DAYS. When neither bound is supplied the interval is the last
 * MAX_DATE_RANGE_DAYS days ending now.
 */
export function validateDateRange(
  startDate?: string | null,
  endDate?: string | null
): DateRangeValidationResult {
  let start: Date | undefined;
  let end: Date | undefined;

  if (startDate) {
    start = parseDateIso(startDate, "start");
    if (!start) {
      return { ok: false, error: INVALID_START_DATE_ERROR };
    }
  }

  if (endDate) {
    end = parseDateIso(endDate, "end");
    if (!end) {
      return { ok: false, error: INVALID_END_DATE_ERROR };
    }
  }

  if (start && end) {
    if (end.getTime() < start.getTime()) {
      return { ok: false, error: REVERSED_DATE_RANGE_ERROR };
    }

    if (end.getTime() - start.getTime() > MAX_DATE_RANGE_MS) {
      return { ok: false, error: OVERSIZED_DATE_RANGE_ERROR };
    }

    return { ok: true, startDate: start, endDate: end };
  }

  // One-sided bounds: derive the missing side so the query stays capped.
  if (start) {
    return {
      ok: true,
      startDate: start,
      endDate: new Date(start.getTime() + MAX_DATE_RANGE_MS)
    };
  }

  if (end) {
    return {
      ok: true,
      startDate: new Date(end.getTime() - MAX_DATE_RANGE_MS),
      endDate: end
    };
  }

  // No bounds: default to the documented trailing window ending now.
  const now = new Date();
  return {
    ok: true,
    startDate: new Date(now.getTime() - MAX_DATE_RANGE_MS),
    endDate: now
  };
}

/** True for a bare `YYYY-MM-DD` value (no time component). */
const DATE_ONLY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Parse an ISO 8601 date or datetime string into a Date.
 *
 * Accepts both date-only strings ("2024-01-15") and datetime strings
 * ("2024-01-15T10:00:00Z"). Date-only values are expanded to cover the whole
 * UTC day: midnight for a start bound, the final millisecond for an end bound.
 * Returns undefined for unparsable input.
 */
function parseDateIso(value: string, boundary: "start" | "end"): Date | undefined {
  const trimmed = value.trim();
  const parsed = new Date(trimmed);
  if (Number.isNaN(parsed.getTime())) {
    return undefined;
  }

  if (!DATE_ONLY_PATTERN.test(trimmed)) {
    return parsed;
  }

  const year = parsed.getUTCFullYear();
  const month = parsed.getUTCMonth();
  const day = parsed.getUTCDate();

  return boundary === "start"
    ? new Date(Date.UTC(year, month, day, 0, 0, 0, 0))
    : new Date(Date.UTC(year, month, day, 23, 59, 59, 999));
}
