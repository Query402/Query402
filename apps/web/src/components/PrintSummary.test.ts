import test, { describe } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import PrintSummary from "./PrintSummary.js";
import type { Query402Receipt } from "@query402/shared";
import { buildPrintSummary } from "../lib/receipt.js";

const receipt: Query402Receipt = {
  schema: "query402.receipt.v1",
  generatedAt: "2026-06-30T12:34:56.000Z",
  mode: "search",
  providerId: "search.basic",
  providerName: "Basic Search",
  quotedPriceUsd: 0.01,
  traceId: "trace_print",
  resultTimestamp: "2026-06-30T12:34:00.000Z",
  payment: {
    mode: "wallet",
    status: "settled",
    evidenceKind: "settled",
    transactionHash: "a".repeat(64),
    network: "stellar:testnet"
  }
};

const printStyles = readFileSync(new URL("../styles.css", import.meta.url), "utf8");

describe("PrintSummary", () => {
  test("renders the allowlisted summary fields", () => {
    const summary = buildPrintSummary({
      receipt,
      result: {
        source: "live",
        execution: { usedFallback: false },
        items: [{ title: "Result title", url: "https://example.com/a" }]
      }
    });
    const html = renderToStaticMarkup(React.createElement(PrintSummary, { summary }));

    assert.match(html, /Query summary/);
    assert.match(html, /Basic Search/);
    assert.match(html, /Confirmed on-chain/);
    assert.match(html, /example\.com/);
    assert.match(html, /Result title/);
  });

  test("labels demo and fallback results", () => {
    const summary = buildPrintSummary({
      receipt: {
        ...receipt,
        payment: { ...receipt.payment, mode: "demo", status: "demo-paid", evidenceKind: "demo" }
      },
      result: {
        source: "deterministic-fallback",
        execution: { usedFallback: true, fallbackReason: "timeout" },
        items: []
      }
    });
    const html = renderToStaticMarkup(React.createElement(PrintSummary, { summary }));

    assert.match(html, /Demo result/);
    assert.match(html, /Fallback data/);
    assert.match(html, /No citation sources recorded/);
  });

  test("does not render query text, wallet data or raw responses", () => {
    const summary = buildPrintSummary({
      receipt,
      result: {
        source: "live",
        execution: { usedFallback: false },
        items: [{ title: "Public result", url: "https://public.example.com/a" }]
      }
    });
    const html = renderToStaticMarkup(React.createElement(PrintSummary, { summary }));

    for (const secret of [
      "private research query",
      "raw-provider-response",
      "paymentResponseHeader",
      "GAAAAAAAAAAAA"
    ]) {
      assert.equal(html.includes(secret), false, `print view leaked ${secret}`);
    }
  });

  test("print styles hide the dashboard and show only the print summary", () => {
    assert.match(printStyles, /@media print/);
    assert.match(printStyles, /\.print-summary\s*\{\s*display:\s*none;/);
    assert.match(printStyles, /\.q402-shell > :not\(\.print-summary\)\s*\{\s*display:\s*none !important;/);
    assert.match(printStyles, /\.print-summary\s*\{\s*display:\s*block !important;/);
  });
});
