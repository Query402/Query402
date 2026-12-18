import express from "express";
import request from "supertest";
import { describe, expect, it } from "vitest";
import {
  createChallengeRateLimit,
  FixedWindowRateLimiter,
  hashClientIdentifier
} from "./challenge-rate-limit.js";
import { parseTrustedProxies } from "./client-address.js";

describe("FixedWindowRateLimiter", () => {
  it("allows requests up to the limit and resets after the window", () => {
    const limiter = new FixedWindowRateLimiter(2, 1_000, 10);

    expect(limiter.consume("client-a", 0).allowed).toBe(true);
    expect(limiter.consume("client-a", 1).allowed).toBe(true);
    expect(limiter.consume("client-a", 2)).toEqual({
      allowed: false,
      retryAfterSeconds: 1
    });
    expect(limiter.consume("client-a", 1_000).allowed).toBe(true);
  });

  it("keeps client windows separate", () => {
    const limiter = new FixedWindowRateLimiter(1);

    expect(limiter.consume("client-a", 0).allowed).toBe(true);
    expect(limiter.consume("client-a", 1).allowed).toBe(false);
    expect(limiter.consume("client-b", 1).allowed).toBe(true);
  });

  it("hashes client identifiers before storage", () => {
    const raw = "203.0.113.10";
    expect(hashClientIdentifier(raw)).not.toContain(raw);
    expect(hashClientIdentifier(raw)).toBe(hashClientIdentifier(raw));
  });
});

describe("challenge rate-limit middleware", () => {
  it("returns a stable 429 response with Retry-After", async () => {
    const app = express();
    app.use(createChallengeRateLimit({ limit: 1, now: () => 0 }));
    app.get("/challenge", (_req, res) => res.sendStatus(204));

    await request(app).get("/challenge").expect(204);
    const response = await request(app).get("/challenge").expect(429);

    expect(response.headers["retry-after"]).toBe("60");
    expect(response.body).toEqual({
      error: "Too many challenge requests",
      errorCode: "rate_limited"
    });
  });

  it("ignores spoofed forwarding headers by default", async () => {
    const app = express();
    app.use(createChallengeRateLimit({ limit: 1, now: () => 0 }));
    app.get("/challenge", (_req, res) => res.sendStatus(204));

    await request(app).get("/challenge").set("X-Forwarded-For", "203.0.113.1").expect(204);
    await request(app).get("/challenge").set("X-Forwarded-For", "203.0.113.2").expect(429);
    await request(app).get("/challenge").set("Forwarded", "for=203.0.113.3").expect(429);
  });

  it("ignores forwarding headers even when Express trust proxy is enabled", async () => {
    const app = express();
    app.set("trust proxy", true);
    app.use(createChallengeRateLimit({ limit: 1, now: () => 0 }));
    app.get("/challenge", (_req, res) => res.sendStatus(204));

    await request(app).get("/challenge").set("X-Forwarded-For", "203.0.113.1").expect(204);
    await request(app).get("/challenge").set("X-Forwarded-For", "203.0.113.2").expect(429);
  });

  it("keys on the forwarded client when the peer is a trusted proxy", async () => {
    const app = express();
    // supertest connects over loopback, so the test client acts as the trusted proxy.
    app.use(
      createChallengeRateLimit({
        limit: 1,
        now: () => 0,
        trustedProxies: parseTrustedProxies("loopback")
      })
    );
    app.get("/challenge", (_req, res) => res.sendStatus(204));

    await request(app).get("/challenge").set("X-Forwarded-For", "203.0.113.1").expect(204);
    await request(app).get("/challenge").set("X-Forwarded-For", "203.0.113.1").expect(429);
    await request(app).get("/challenge").set("X-Forwarded-For", "203.0.113.2").expect(204);
    // Same client, different textual form: shares the normalized bucket.
    await request(app).get("/challenge").set("X-Forwarded-For", "::ffff:203.0.113.2").expect(429);
  });

  it("does not trust forwarding headers from a peer outside the trusted list", async () => {
    const app = express();
    app.use(
      createChallengeRateLimit({
        limit: 1,
        now: () => 0,
        trustedProxies: parseTrustedProxies("192.0.2.0/24")
      })
    );
    app.get("/challenge", (_req, res) => res.sendStatus(204));

    await request(app).get("/challenge").set("X-Forwarded-For", "203.0.113.1").expect(204);
    await request(app).get("/challenge").set("X-Forwarded-For", "203.0.113.2").expect(429);
  });

  it("does not affect requests excluded by the route predicate", async () => {
    const app = express();
    app.use(
      createChallengeRateLimit({
        limit: 1,
        now: () => 0,
        shouldLimit: (req) => req.path === "/challenge"
      })
    );
    app.get("/health", (_req, res) => res.sendStatus(204));

    await request(app).get("/health").expect(204);
    await request(app).get("/health").expect(204);
  });
});
