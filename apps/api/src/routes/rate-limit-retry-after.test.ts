import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { applyApiTestEnv, resetApiTestStorage } from "../test/api-test-helpers.js";
import { TEST_WALLET } from "../test/sponsorship-test-helpers.js";

// The stable JSON error contract shared by every fixed-window rate limiter.
const RATE_LIMITED_BODY = {
  error: "Too many challenge requests",
  errorCode: "rate_limited"
};

const WINDOW_MS = 60_000;

// Issue #326: every rate-limited route group must answer a 429 with a
// standards-compliant Retry-After derived from the actual remaining window of
// its limiter. These tests drive the real mounted routes over HTTP, control the
// clock the limiter reads, and assert both the header value and the existing
// JSON body contract (including the window-reset boundary).
describe("Retry-After on rate-limited route groups (#326)", () => {
  let analyticsDbPath: string;
  let sponsorshipDbPath: string;

  beforeEach(() => {
    ({ analyticsDbPath, sponsorshipDbPath } = applyApiTestEnv({
      CHALLENGE_RATE_LIMIT_PER_MINUTE: "1",
      CHALLENGE_RATE_LIMIT_MAX_CLIENTS: "1000"
    }));
  });

  afterEach(async () => {
    await resetApiTestStorage(analyticsDbPath, sponsorshipDbPath);
    vi.restoreAllMocks();
  });

  it("derives Retry-After from the remaining window on /api/sponsorship/challenge", async () => {
    const { app } = await import("../app.js");
    const start = 1_000_000;
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(start);
    // The window opens on the first request; later requests read the same clock.
    const first = await request(app)
      .post("/api/sponsorship/challenge")
      .send({ wallet: TEST_WALLET });
    expect(first.status).toBe(200);

    nowSpy.mockReturnValue(start + 15_000);
    const limited = await request(app)
      .post("/api/sponsorship/challenge")
      .send({ wallet: TEST_WALLET });
    expect(limited.status).toBe(429);
    // 60s window, 15s elapsed -> 45s remain (not a hardcoded constant).
    expect(limited.headers["retry-after"]).toBe("45");
    expect(limited.body).toEqual(RATE_LIMITED_BODY);

    // Boundary: once the window has fully elapsed the route is allowed again.
    nowSpy.mockReturnValue(start + WINDOW_MS);
    const afterReset = await request(app)
      .post("/api/sponsorship/challenge")
      .send({ wallet: TEST_WALLET });
    expect(afterReset.status).toBe(200);
  });

  it("derives Retry-After from the remaining window on unpaid /x402 routes", async () => {
    const { app } = await import("../app.js");
    const start = 2_000_000;
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(start);

    // An unpaid challenge request is allowed through the limiter and answered
    // with the normal 402 payment challenge.
    const first = await request(app).get("/x402/search");
    expect(first.status).toBe(402);

    nowSpy.mockReturnValue(start + 20_000);
    const limited = await request(app).get("/x402/search");
    expect(limited.status).toBe(429);
    // 60s window, 20s elapsed -> 40s remain.
    expect(limited.headers["retry-after"]).toBe("40");
    expect(limited.body).toEqual(RATE_LIMITED_BODY);

    // Boundary: the limiter admits requests again after the window resets.
    nowSpy.mockReturnValue(start + WINDOW_MS);
    const afterReset = await request(app).get("/x402/search");
    expect(afterReset.status).toBe(402);
  });
});
