import express from "express";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { applyApiTestEnv, resetApiTestStorage } from "../test/api-test-helpers.js";

describe("catalog conditional refresh", () => {
  let analyticsDbPath: string;

  beforeEach(() => {
    ({ analyticsDbPath } = applyApiTestEnv());
  });

  afterEach(async () => {
    await resetApiTestStorage(analyticsDbPath);
  });

  async function createPublicApp() {
    const { publicRouter } = await import("../routes/public.js");
    const app = express();
    app.use(publicRouter);
    return app;
  }

  it("returns a stable revision and ETag with cache restrictions intact", async () => {
    const app = await createPublicApp();

    const first = await request(app).get("/api/catalog");
    const second = await request(app).get("/api/catalog");

    expect(first.status).toBe(200);
    expect(first.headers["cache-control"]).toBe("no-store");
    expect(first.headers.etag).toBe(`"${first.body.revision}"`);
    expect(typeof first.body.revision).toBe("string");
    expect(first.body.revision.length).toBeGreaterThan(0);
    expect(second.body.revision).toBe(first.body.revision);
    expect(second.body.providers).toEqual(first.body.providers);
  });

  it("answers If-None-Match with 304 and no body", async () => {
    const app = await createPublicApp();
    const first = await request(app).get("/api/catalog");

    const conditional = await request(app)
      .get("/api/catalog")
      .set("If-None-Match", first.headers.etag);

    expect(conditional.status).toBe(304);
    expect(conditional.headers.etag).toBe(first.headers.etag);
    expect(conditional.headers["cache-control"]).toBe("no-store");
    expect(conditional.text).toBe("");
  });

  it("accepts weak validators and wildcard If-None-Match", async () => {
    const app = await createPublicApp();
    const first = await request(app).get("/api/catalog");

    const weak = await request(app)
      .get("/api/catalog")
      .set("If-None-Match", `W/${first.headers.etag}`);
    const wildcard = await request(app).get("/api/catalog").set("If-None-Match", "*");

    expect(weak.status).toBe(304);
    expect(wildcard.status).toBe(304);
  });

  it("changes the revision when a provider price changes", async () => {
    const app = await createPublicApp();
    const { providers } = await import("../lib/pricing.js");
    const before = await request(app).get("/api/catalog");
    const provider = providers.find((entry) => entry.id === "search.basic");
    const originalPrice = provider!.priceUsd;

    try {
      provider!.priceUsd = originalPrice + 0.01;
      const after = await request(app)
        .get("/api/catalog")
        .set("If-None-Match", before.headers.etag);

      expect(after.status).toBe(200);
      expect(after.body.revision).not.toBe(before.body.revision);
      expect(
        after.body.providers.find((entry: { id: string }) => entry.id === "search.basic").priceUsd
      ).toBe(originalPrice + 0.01);
    } finally {
      provider!.priceUsd = originalPrice;
    }
  });

  it("changes the revision when a provider capability changes", async () => {
    const app = await createPublicApp();
    const { providers } = await import("../lib/pricing.js");
    const before = await request(app).get("/api/catalog");
    const provider = providers.find((entry) => entry.id === "news.fast");
    const originalSourceType = provider!.sourceType;

    try {
      provider!.sourceType = "unavailable";
      const after = await request(app)
        .get("/api/catalog")
        .set("If-None-Match", before.headers.etag);

      expect(after.status).toBe(200);
      expect(after.body.revision).not.toBe(before.body.revision);
      expect(
        after.body.capabilities.find((entry: { id: string }) => entry.id === "news.fast").sourceType
      ).toBe("unavailable");
    } finally {
      provider!.sourceType = originalSourceType;
    }
  });

  it("does not apply conditional GET to other public catalog endpoints", async () => {
    const app = await createPublicApp();
    const catalog = await request(app).get("/api/catalog");

    const providersResponse = await request(app)
      .get("/api/providers")
      .set("If-None-Match", catalog.headers.etag);
    const matrixResponse = await request(app)
      .get("/api/matrix")
      .set("If-None-Match", catalog.headers.etag);

    expect(providersResponse.status).toBe(200);
    expect(matrixResponse.status).toBe(200);
  });

  it("keeps paid requests independent of catalog conditional refresh", async () => {
    const app = await createPublicApp();
    const catalog = await request(app).get("/api/catalog");

    const paidProbe = await request(app)
      .get("/x402/search?provider=search.basic&q=stellar")
      .set("If-None-Match", catalog.headers.etag);

    // /x402/* is not served by the public router, so a catalog validator can
    // never turn a paid request into a 304.
    expect(paidProbe.status).not.toBe(304);
  });
});
