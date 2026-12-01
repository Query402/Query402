import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { FacilitatorTimeoutError, HTTPFacilitatorClient } from "@x402/core/server";
import type { PaymentPayload, PaymentRequirements } from "@x402/core/types";
import {
  FACILITATOR_MAX_RESPONSE_BYTES,
  FacilitatorResponseTooLargeError,
  registerFacilitatorResponseLimit
} from "./bounded-facilitator-client.js";

/*
 * Drives the real x402 SDK HTTPFacilitatorClient against a local HTTP facilitator
 * to show that verify, settle and supported all pass through the response cap,
 * and that the SDK's request timeout and redirect handling are unchanged.
 */

type Operation = "verify" | "settle" | "supported";
type Handler = (req: IncomingMessage, res: ServerResponse) => void;

const OPERATIONS: Operation[] = ["verify", "settle", "supported"];

const VALID_BODIES: Record<Operation, unknown> = {
  verify: { isValid: true, payer: "0xpayer" },
  settle: { success: true, transaction: "0xtx", network: "eip155:84532" },
  supported: { kinds: [], extensions: [], signers: {} }
};

const paymentPayload = { x402Version: 2 } as unknown as PaymentPayload;
const paymentRequirements = {} as unknown as PaymentRequirements;

function call(client: HTTPFacilitatorClient, operation: Operation): Promise<unknown> {
  switch (operation) {
    case "verify":
      return client.verify(paymentPayload, paymentRequirements);
    case "settle":
      return client.settle(paymentPayload, paymentRequirements);
    case "supported":
      return client.getSupported();
  }
}

let server: Server;
let baseUrl: string;
let handler: Handler;
const originalFetch = globalThis.fetch;

beforeAll(async () => {
  server = createServer((req, res) => {
    // Disable keep-alive so stalled sockets torn down between tests are never reused.
    res.setHeader("connection", "close");
    handler(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  registerFacilitatorResponseLimit(baseUrl);
});

afterEach(() => {
  server.closeAllConnections();
  vi.restoreAllMocks();
});

afterAll(async () => {
  globalThis.fetch = originalFetch;
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe.each(OPERATIONS)("HTTPFacilitatorClient %s", (operation) => {
  it("rejects a streamed body over the cap with the typed error", async () => {
    handler = (_req, res) => {
      // No Content-Length: the cap must be enforced while streaming.
      res.writeHead(200, { "content-type": "application/json" });
      res.end("x".repeat(FACILITATOR_MAX_RESPONSE_BYTES + 1));
    };
    const client = new HTTPFacilitatorClient({ url: baseUrl });

    await expect(call(client, operation)).rejects.toBeInstanceOf(FacilitatorResponseTooLargeError);
  });

  it("rejects an over-cap error (non-2xx) body with the typed error", async () => {
    handler = (_req, res) => {
      res.writeHead(500, { "content-type": "text/plain" });
      res.end("e".repeat(FACILITATOR_MAX_RESPONSE_BYTES + 1));
    };
    const client = new HTTPFacilitatorClient({ url: baseUrl });

    await expect(call(client, operation)).rejects.toBeInstanceOf(FacilitatorResponseTooLargeError);
  });

  it("accepts a valid body padded to exactly the cap", async () => {
    const json = JSON.stringify(VALID_BODIES[operation]);
    const body = json + " ".repeat(FACILITATOR_MAX_RESPONSE_BYTES - Buffer.byteLength(json));
    expect(Buffer.byteLength(body)).toBe(FACILITATOR_MAX_RESPONSE_BYTES);
    handler = (_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(body);
    };
    const client = new HTTPFacilitatorClient({ url: baseUrl });

    await expect(call(client, operation)).resolves.toMatchObject(VALID_BODIES[operation] as object);
  });

  it("forwards the SDK's redirect and timeout options to fetch unchanged", async () => {
    handler = (_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(VALID_BODIES[operation]));
    };
    const underlying = vi.spyOn(globalThis, "fetch");
    const client = new HTTPFacilitatorClient({ url: baseUrl });

    await call(client, operation);

    // The spy wraps the bounded fetch; its first argument/init are what the SDK passed.
    const [input, init] = underlying.mock.calls[0] ?? [];
    expect(String(input)).toBe(`${baseUrl}/${operation}`);
    expect(init?.redirect).toBe("follow");
    expect(init?.signal).toBeInstanceOf(AbortSignal);
  });

  it("still follows redirects, and the cap still applies to the redirected body", async () => {
    let redirected = false;
    handler = (req, res) => {
      if (req.url === `/${operation}`) {
        res.writeHead(307, { location: `/moved/${operation}` });
        res.end();
        return;
      }
      redirected = true;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(VALID_BODIES[operation]));
    };
    const client = new HTTPFacilitatorClient({ url: baseUrl });

    await expect(call(client, operation)).resolves.toMatchObject(VALID_BODIES[operation] as object);
    expect(redirected).toBe(true);

    handler = (req, res) => {
      if (req.url === `/${operation}`) {
        res.writeHead(307, { location: `/moved/${operation}` });
        res.end();
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end("x".repeat(FACILITATOR_MAX_RESPONSE_BYTES + 1));
    };

    await expect(call(client, operation)).rejects.toBeInstanceOf(FacilitatorResponseTooLargeError);
  });

  it("still surfaces the SDK timeout when the body stalls mid-stream", async () => {
    handler = (_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.write("{"); // never finish the body
    };
    const client = new HTTPFacilitatorClient({ url: baseUrl, timeoutMs: 100 });

    const error = await call(client, operation).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(FacilitatorTimeoutError);
    expect(error).toMatchObject({ operation, timeoutMs: 100 });
  });
});

describe("SDK defaults the cap relies on", () => {
  it("keeps the SDK's 90-second default request timeout", () => {
    const client = new HTTPFacilitatorClient({ url: baseUrl }) as unknown as {
      timeoutMs: number;
    };
    expect(client.timeoutMs).toBe(90_000);
  });
});
