import { describe, expect, it, vi } from "vitest";
import { ConditionalResultError, fetchConditionalQueryResult } from "./client.js";

describe("fetchConditionalQueryResult (#414)", () => {
  it("returns notModified: true on 304 unchanged response with If-None-Match", async () => {
    const mockFetch = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(null, {
        status: 304,
        headers: {
          ETag: '"v1-abcdef0123456789abcdef0123456789"',
          "X-Query402-Result-Version": "1",
          "Cache-Control": "private, no-cache, must-revalidate"
        }
      })
    );

    const res = await fetchConditionalQueryResult(
      {
        traceId: "trace-123",
        payer: "GAGENT_PAYER_1",
        etag: '"v1-abcdef0123456789abcdef0123456789"',
        apiBaseUrl: "http://localhost:3001"
      },
      { fetch: mockFetch }
    );

    expect(mockFetch).toHaveBeenCalledWith(
      "http://localhost:3001/api/results/trace-123",
      expect.objectContaining({
        method: "GET",
        headers: {
          "x-query402-payer": "GAGENT_PAYER_1",
          "If-None-Match": '"v1-abcdef0123456789abcdef0123456789"'
        }
      })
    );
    expect(res).toEqual({
      ok: true,
      status: 304,
      notModified: true,
      etag: '"v1-abcdef0123456789abcdef0123456789"',
      version: 1,
      cacheControl: "private, no-cache, must-revalidate"
    });
  });

  it("returns updated versioned payload on 200 changed response", async () => {
    const envelope = {
      traceId: "trace-123",
      version: 2,
      etag: '"v2-99999999999999999999999999999999"',
      updatedAt: "2026-12-25T10:00:00.000Z",
      data: { traceId: "trace-123", result: { items: [{ title: "Fresh" }] } }
    };
    const mockFetch = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify(envelope), {
        status: 200,
        headers: {
          "Content-Type": "application/json",
          ETag: envelope.etag,
          "X-Query402-Result-Version": "2",
          "Cache-Control": "private, no-cache, must-revalidate"
        }
      })
    );

    const res = await fetchConditionalQueryResult(
      {
        traceId: "trace-123",
        payer: "GAGENT_PAYER_1",
        etag: '"v1-old"',
        apiBaseUrl: "http://localhost:3001"
      },
      { fetch: mockFetch }
    );

    expect(res.notModified).toBe(false);
    if (!res.notModified) {
      expect(res.status).toBe(200);
      expect(res.version).toBe(2);
      expect(res.etag).toBe(envelope.etag);
      expect(res.body).toEqual(envelope);
    }
  });

  it("throws ConditionalResultError on 401 unauthorized and 403 forbidden responses", async () => {
    const unauthFetch = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          error: "Authorization required to read query results",
          errorCode: "unauthorized"
        }),
        { status: 401, headers: { "Content-Type": "application/json" } }
      )
    );

    await expect(
      fetchConditionalQueryResult(
        { traceId: "trace-123", payer: "GAGENT_PAYER_1", apiBaseUrl: "http://localhost:3001" },
        { fetch: unauthFetch }
      )
    ).rejects.toMatchObject({
      name: "ConditionalResultError",
      status: 401,
      errorCode: "unauthorized"
    });

    const forbiddenFetch = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          error: "Caller is not authorized to read this query result",
          errorCode: "forbidden"
        }),
        { status: 403, headers: { "Content-Type": "application/json" } }
      )
    );

    await expect(
      fetchConditionalQueryResult(
        {
          traceId: "trace-123",
          payer: "GOTHER_PAYER",
          etag: '"v1-abc"',
          apiBaseUrl: "http://localhost:3001"
        },
        { fetch: forbiddenFetch }
      )
    ).rejects.toThrow(ConditionalResultError);
  });
});
