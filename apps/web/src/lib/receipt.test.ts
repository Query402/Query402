import test, { describe } from "node:test";
import assert from "node:assert/strict";
import { query402ReceiptSchema } from "@query402/shared";
import { isPaymentProofFresh } from "@query402/shared";
import type { PaidQueryResponse, PublicPaymentEvidence } from "../types.js";
import type { Query402Receipt } from "@query402/shared";
import {
  MAX_RECEIPT_FILE_BYTES,
  PRINT_SUMMARY_FIELD_ALLOWLIST,
  buildPrintSummary,
  buildReceipt,
  evaluatePaymentEvidenceGate,
  inspectReceiptFile,
  inspectReceiptText,
  receiptFilename,
  serializeReceipt,
  validateReceipt
} from "./receipt.js";
import { isReceiptFresh } from "./freshness.js";
function settledEvidence(overrides: Partial<PublicPaymentEvidence> = {}): PublicPaymentEvidence {
  return {
    kind: "settled",
    status: "settled",
    network: "stellar:testnet",
    asset: "USDC",
    amount: "100000",
    payTo: "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
    facilitatorUrl: "https://facilitator.example",
    transactionHash: "abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789",
    ...overrides
  };
}

function settledResponse(overrides: Partial<PaidQueryResponse> = {}): PaidQueryResponse {
  return {
    payment: {
      network: "stellar:testnet",
      facilitatorUrl: "https://facilitator.example",
      evidence: settledEvidence()
    },
    result: {
      mode: "search",
      providerId: "search.basic",
      providerName: "Basic Search",
      priceUsd: 0.01,
      latencyMs: 250,
      timestamp: "2026-06-30T12:00:00.000Z",
      traceId: "trace_123",
      items: [{ title: "t", url: "https://example.com", snippet: "s", score: 1 }],
      source: "deterministic-fallback"
    },
    ...overrides
  };
}

const FIXED_DATE = new Date("2026-06-30T12:34:56.000Z");
const RESULT_NOW = new Date("2026-06-30T12:01:00.000Z");
const INSPECT_NOW = new Date("2026-06-30T12:35:00.000Z");
const MAX_AGE_MS = 5 * 60 * 1000;

describe("buildReceipt", () => {
  test("captures all required fields from a settled wallet response", () => {
    const receipt = buildReceipt({
      response: settledResponse(),
      userPaymentMode: "wallet",
      generatedAt: FIXED_DATE,
      now: RESULT_NOW
    });

    query402ReceiptSchema.parse(receipt);

    assert.equal(receipt.schema, "query402.receipt.v1");
    assert.equal(receipt.generatedAt, FIXED_DATE.toISOString());
    assert.equal(receipt.mode, "search");
    assert.equal(receipt.providerId, "search.basic");
    assert.equal(receipt.providerName, "Basic Search");
    assert.equal(receipt.quotedPriceUsd, 0.01);
    assert.equal(receipt.traceId, "trace_123");
    assert.equal(receipt.resultTimestamp, "2026-06-30T12:00:00.000Z");
    assert.equal(receipt.payment.mode, "wallet");
    assert.equal(receipt.payment.status, "settled");
    assert.equal(receipt.payment.evidenceKind, "settled");
    assert.equal(receipt.payment.network, "stellar:testnet");
  });

  test("infers demo mode when the API stamps evidence.kind === demo", () => {
    const receipt = buildReceipt({
      response: settledResponse({
        payment: {
          network: "stellar:testnet",
          facilitatorUrl: "https://facilitator.example",
          evidence: {
            kind: "demo",
            status: "demo-paid",
            network: "stellar:testnet"
          }
        }
      }),
      userPaymentMode: "sponsored",
      generatedAt: FIXED_DATE,
      now: RESULT_NOW
    });

    // Demo evidence wins over the user-selected sponsored toggle.
    assert.equal(receipt.payment.mode, "demo");
    assert.equal(receipt.payment.evidenceKind, "demo");
    assert.equal(receipt.payment.status, "demo-paid");
    assert.equal(receipt.payment.transactionHash, null);
    assert.equal(receipt.payment.network, "stellar:testnet");
  });

  test("renders missing payment fields as null", () => {
    const receipt = buildReceipt({
      response: settledResponse({
        payment: {
          network: "stellar:testnet",
          facilitatorUrl: "https://facilitator.example",
          evidence: settledEvidence({
            kind: "verified",
            status: "verified",
            transactionHash: undefined
          })
        }
      }),
      userPaymentMode: "wallet",
      generatedAt: FIXED_DATE,
      now: RESULT_NOW
    });

    assert.equal(receipt.payment.transactionHash, null);
    assert.equal(receipt.payment.evidenceKind, "verified");
    assert.equal(receipt.payment.status, "verified");
  });

  test("falls back from bare {kind, status} evidence to top-level payment.network", () => {
    // Simulates the API's pre-settlement fallback shape where evidence only
    // carries { kind: "verified", status: "settlement-pending" } and the other
    // fields are populated on the outer payment envelope.
    const receipt = buildReceipt({
      response: settledResponse({
        payment: {
          network: "stellar:testnet",
          facilitatorUrl: "https://facilitator.example",
          evidence: { kind: "verified", status: "settlement-pending", network: "stellar:testnet" }
        }
      }),
      userPaymentMode: "wallet",
      generatedAt: FIXED_DATE
    });

    query402ReceiptSchema.parse(receipt);

    // settlement-pending is an internal-only value; the public schema drops it.
    assert.equal(receipt.payment.status, null);
    assert.equal(receipt.payment.evidenceKind, "verified");
    assert.equal(receipt.payment.transactionHash, null);
    assert.equal(receipt.payment.network, "stellar:testnet");
  });

  test("does not embed any secret fields (payment header, signatures, grant)", () => {
    const receipt = buildReceipt({
      response: settledResponse(),
      userPaymentMode: "wallet",
      generatedAt: FIXED_DATE
    });
    const json = serializeReceipt(receipt);

    assert.equal(
      json.includes("paymentResponseHeader"),
      false,
      "must not include paymentResponseHeader"
    );
    assert.equal(json.includes("facilitatorResult"), false, "must not include facilitatorResult");
    assert.equal(
      json.includes("X-Sponsorship-Grant"),
      false,
      "must not include sponsorship grant header"
    );
    assert.equal(json.includes("Bearer "), false, "must not include facilitator auth header");
    assert.equal(json.includes("BEGIN"), false, "must not include any PEM/private key material");
    assert.equal(json.includes("payer"), false, "must not include payer wallet (public-key leak)");
    assert.equal(json.includes("authEntry"), false, "must not include signed Soroban auth entries");
  });

  test("schema version literal survives round-trip via zod", () => {
    const receipt = buildReceipt({
      response: settledResponse(),
      userPaymentMode: "wallet",
      generatedAt: FIXED_DATE
    });

    const parsed = query402ReceiptSchema.parse(receipt);
    assert.deepEqual(parsed, receipt);
  });

  test("defensively normalizes a response with missing payment envelope", () => {
    // Belt-and-suspenders: the runtime response shape can never actually be
    // missing payment, but buildReceipt must still return a parseable receipt
    // (rather than throw) so the UI never crashes when a reviewer clicks
    // Export against a stale state.
    const response: PaidQueryResponse = {
      payment: undefined as unknown as PaidQueryResponse["payment"],
      result: settledResponse().result
    };

    const receipt = buildReceipt({
      response,
      userPaymentMode: "wallet",
      generatedAt: FIXED_DATE
    });

    query402ReceiptSchema.parse(receipt);
    assert.equal(receipt.payment.status, null);
    assert.equal(receipt.payment.transactionHash, null);
    assert.equal(receipt.payment.network, null);
  });
});

describe("payment proof freshness", () => {
  test("a fresh proof is accepted by the shared helper and shown as paid", () => {
    const response = settledResponse();
    const proofTimestamp = "2026-06-30T12:34:00.000Z";

    assert.equal(
      isPaymentProofFresh({
        proofTimestamp,
        now: FIXED_DATE,
        maxAgeMs: MAX_AGE_MS
      }),
      true
    );
    assert.equal(
      isReceiptFresh({
        proofTimestamp,
        now: FIXED_DATE,
        maxAgeMs: MAX_AGE_MS
      }),
      true
    );
    assert.equal(response.payment.evidence.status, "settled");
  });

  test("a proof at the exact boundary is rejected by both the shared helper and the web client", () => {
    const boundaryTimestamp = new Date(FIXED_DATE.getTime() - MAX_AGE_MS).toISOString();

    assert.equal(
      isPaymentProofFresh({
        proofTimestamp: boundaryTimestamp,
        now: FIXED_DATE,
        maxAgeMs: MAX_AGE_MS
      }),
      false
    );
    assert.equal(
      isReceiptFresh({
        proofTimestamp: boundaryTimestamp,
        now: FIXED_DATE,
        maxAgeMs: MAX_AGE_MS
      }),
      false
    );
  });

  test("an expired proof is not shown as paid on the web fixture", () => {
    const expiredTimestamp = new Date(FIXED_DATE.getTime() - MAX_AGE_MS - 1).toISOString();

    assert.equal(
      isReceiptFresh({
        proofTimestamp: expiredTimestamp,
        now: FIXED_DATE,
        maxAgeMs: MAX_AGE_MS
      }),
      false
    );
  });
});

describe("receiptFilename", () => {
  test("produces a stable, slugged filename", () => {
    const receipt = buildReceipt({
      response: settledResponse(),
      userPaymentMode: "wallet",
      generatedAt: FIXED_DATE
    });
    const filename = receiptFilename(receipt, FIXED_DATE);

    assert.match(
      filename,
      /^query402-receipt-search-search\.basic-2026-06-30T12-34-56-000Z\.json$/
    );
  });
});

describe("validateReceipt + evaluatePaymentEvidenceGate", () => {
  const now = Date.parse("2026-06-30T12:34:56.000Z");

  test("accepts a fresh built receipt", () => {
    const receipt = buildReceipt({
      response: settledResponse(),
      userPaymentMode: "wallet",
      generatedAt: FIXED_DATE
    });

    assert.deepEqual(validateReceipt(receipt), receipt);
    const gate = evaluatePaymentEvidenceGate(receipt, now);
    assert.equal(gate.show, true);
    assert.equal(gate.reason, "ok");
  });

  test("rejects an invalid receipt", () => {
    assert.equal(validateReceipt({ schema: "nope" }), null);
    const gate = evaluatePaymentEvidenceGate({ schema: "nope" }, now);
    assert.equal(gate.show, false);
    assert.equal(gate.reason, "invalid_receipt");
  });

  test("rejects a stale receipt with a fake clock", () => {
    const receipt = buildReceipt({
      response: settledResponse({
        result: {
          ...settledResponse().result,
          timestamp: "2026-06-30T10:00:00.000Z"
        }
      }),
      userPaymentMode: "wallet",
      generatedAt: new Date("2026-06-30T10:00:00.000Z")
    });

    const gate = evaluatePaymentEvidenceGate(receipt, now);
    assert.equal(gate.show, false);
    assert.equal(gate.reason, "stale_receipt");
  });
});

// --- #368: local receipt inspection -----------------------------------------

function demoReceipt(): Query402Receipt {
  return buildReceipt({
    response: settledResponse({
      payment: {
        network: "stellar:testnet",
        facilitatorUrl: "https://facilitator.example",
        evidence: { kind: "demo", status: "demo-paid", network: "stellar:testnet" }
      }
    }),
    userPaymentMode: "wallet",
    generatedAt: FIXED_DATE,
    now: RESULT_NOW
  });
}

function walletReceipt(): Query402Receipt {
  return buildReceipt({
    response: settledResponse(),
    userPaymentMode: "wallet",
    generatedAt: FIXED_DATE,
    now: RESULT_NOW
  });
}

describe("receipt inspection", () => {
  test("accepts a valid demo receipt without claiming settlement", () => {
    const inspection = inspectReceiptText(serializeReceipt(demoReceipt()), { now: INSPECT_NOW });

    assert.equal(inspection.status, "valid");
    assert.equal(inspection.structuralValidity, "valid");
    assert.equal(inspection.settlementConfirmed, false);
    assert.equal(inspection.summary?.paymentMode, "demo");
    assert.equal(inspection.summary?.evidenceStatus, "demo-paid");
    assert.equal(inspection.summary?.settlementState, "demo");
    assert.deepEqual(inspection.summary?.explorerReferences, []);
  });

  test("accepts a valid wallet receipt and exposes only a public explorer reference", () => {
    const receipt = walletReceipt();
    const inspection = inspectReceiptText(serializeReceipt(receipt), { now: INSPECT_NOW });

    assert.equal(inspection.status, "valid");
    assert.equal(inspection.settlementConfirmed, true);
    assert.equal(inspection.summary?.paymentMode, "wallet");
    assert.equal(inspection.summary?.evidenceStatus, "settled");
    assert.equal(inspection.summary?.explorerReferences.length, 1);
    assert.match(
      inspection.summary!.explorerReferences[0].url,
      /^https:\/\/stellar\.expert\/explorer\/testnet\/tx\/[0-9a-f]{64}$/
    );
  });

  test("rejects malformed JSON", () => {
    const inspection = inspectReceiptText("{not json", { now: INSPECT_NOW });
    assert.equal(inspection.status, "malformed");
    assert.equal(inspection.structuralValidity, "invalid");
    assert.equal(inspection.receipt, null);
  });

  test("rejects a receipt with an invalid schema shape", () => {
    const receipt = walletReceipt() as unknown as Record<string, unknown>;
    const inspection = inspectReceiptText(JSON.stringify({ ...receipt, providerName: "" }), {
      now: INSPECT_NOW
    });
    assert.equal(inspection.status, "malformed");
    assert.match(inspection.message, /schema validation failed/i);
  });

  test("reports an unsupported newer schema distinctly from malformed input", () => {
    const receipt = walletReceipt() as unknown as Record<string, unknown>;
    const inspection = inspectReceiptText(JSON.stringify({ ...receipt, schema: "query402.receipt.v2" }), {
      now: INSPECT_NOW
    });
    assert.equal(inspection.status, "unsupported");
    assert.match(inspection.message, /query402\.receipt\.v1/);
  });

  test("rejects oversized text and oversized files before reading them", async () => {
    const oversized = "x".repeat(MAX_RECEIPT_FILE_BYTES + 1);
    assert.equal(inspectReceiptText(oversized).status, "oversized");

    let readCalled = false;
    const inspection = await inspectReceiptFile({
      size: MAX_RECEIPT_FILE_BYTES + 1,
      text: async () => {
        readCalled = true;
        return "{}";
      }
    });
    assert.equal(inspection.status, "oversized");
    assert.equal(readCalled, false);
  });

  test("marks a stale receipt as outdated but keeps its structural summary", () => {
    const inspection = inspectReceiptText(serializeReceipt(walletReceipt()), {
      now: new Date("2026-06-30T13:00:00.000Z")
    });

    assert.equal(inspection.status, "outdated");
    assert.equal(inspection.structuralValidity, "valid");
    assert.ok(inspection.summary);
    assert.ok(inspection.warnings.some((warning) => /freshness window/.test(warning)));
  });

  test("inspection performs zero network requests", async () => {
    const originalFetch = globalThis.fetch;
    let fetchCalls = 0;
    globalThis.fetch = (async () => {
      fetchCalls += 1;
      throw new Error("network access is forbidden during receipt inspection");
    }) as typeof fetch;

    try {
      inspectReceiptText(serializeReceipt(walletReceipt()), { now: INSPECT_NOW });
      await inspectReceiptFile({
        size: 10,
        text: async () => serializeReceipt(demoReceipt())
      });
    } finally {
      globalThis.fetch = originalFetch;
    }

    assert.equal(fetchCalls, 0);
  });

  test("never surfaces unknown raw payload fields", () => {
    const receipt = walletReceipt() as unknown as Record<string, unknown>;
    const payload = {
      ...receipt,
      raw: { secret: "raw-response-must-not-appear" },
      paymentResponseHeader: "sensitive-header"
    };
    const inspection = inspectReceiptText(JSON.stringify(payload), { now: INSPECT_NOW });

    assert.equal(inspection.status, "valid");
    const serialized = JSON.stringify(inspection);
    assert.equal(serialized.includes("raw-response-must-not-appear"), false);
    assert.equal(serialized.includes("sensitive-header"), false);
  });
});

// --- #372: printable summary -------------------------------------------------

function printResult(overrides: Record<string, unknown> = {}) {
  return {
    source: "live",
    execution: { usedFallback: false, fallbackReason: undefined },
    items: [
      { title: "First result", url: "https://a.example.com/one" },
      { title: "Second result", url: "https://b.example.com/two" }
    ],
    ...overrides
  };
}

describe("print summary model", () => {
  test("uses exactly the allowlisted fields", () => {
    const summary = buildPrintSummary({ receipt: walletReceipt(), result: printResult() });
    assert.deepEqual(Object.keys(summary), [...PRINT_SUMMARY_FIELD_ALLOWLIST]);
  });

  test("truncates long result titles for the print layout", () => {
    const longTitle = "T".repeat(500);
    const summary = buildPrintSummary({
      receipt: walletReceipt(),
      result: printResult({ items: [{ title: longTitle, url: "https://example.com" }] })
    });
    assert.ok(summary.resultTitle);
    assert.ok(summary.resultTitle!.length <= 200);
    assert.match(summary.resultTitle!, /…$/);
  });

  test("handles missing citation sources", () => {
    const summary = buildPrintSummary({
      receipt: walletReceipt(),
      result: printResult({ items: [] })
    });
    assert.deepEqual(summary.citedDomains, []);
    assert.equal(summary.citationCount, 0);
  });

  test("collects deduplicated cited domains and ignores invalid URLs", () => {
    const summary = buildPrintSummary({
      receipt: walletReceipt(),
      result: printResult({
        items: [
          { title: "A", url: "https://A.example.com/one" },
          { title: "B", url: "https://a.example.com/two" },
          { title: "C", url: "not-a-url" },
          { title: "D", url: "javascript:alert(1)" }
        ]
      })
    });
    assert.deepEqual(summary.citedDomains, ["a.example.com"]);
    assert.equal(summary.citationCount, 4);
  });

  test("labels demo results and fallback data", () => {
    const demo = buildPrintSummary({
      receipt: demoReceipt(),
      result: printResult({ source: "deterministic-fallback", execution: { usedFallback: true } })
    });
    assert.equal(demo.isDemo, true);
    assert.equal(demo.isFallback, true);
    assert.equal(demo.settlementConfirmed, false);

    const live = buildPrintSummary({ receipt: walletReceipt(), result: printResult() });
    assert.equal(live.isDemo, false);
    assert.equal(live.isFallback, false);
  });

  test("excludes query text, wallet data and raw responses", () => {
    const sensitiveResult = {
      ...printResult(),
      query: "private research query",
      url: "https://private.example.com/secret",
      raw: { response: "raw-provider-response" },
      walletAddress: "G" + "A".repeat(55),
      paymentResponseHeader: "sensitive-payment-header"
    };
    const summary = buildPrintSummary({ receipt: walletReceipt(), result: sensitiveResult });
    const serialized = JSON.stringify(summary);

    for (const secret of [
      "private research query",
      "private.example.com/secret",
      "raw-provider-response",
      "sensitive-payment-header",
      "G".repeat(20)
    ]) {
      assert.equal(serialized.includes(secret), false, `print model leaked ${secret}`);
    }
  });
});
