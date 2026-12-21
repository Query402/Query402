import test, { describe } from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { renderToString } from "react-dom/server";
import ProviderComparisonPanel from "./ProviderComparisonPanel.js";
import {
  buildProviderComparison,
  type ProviderComparisonInput
} from "../lib/providerComparison.js";

function provider(overrides: ProviderComparisonInput = {}): ProviderComparisonInput {
  return {
    id: "search.basic",
    name: "Basic Search",
    category: "search",
    priceUsd: 0.01,
    latencyEstimateMs: 700,
    qualityScore: 75,
    sourceType: "deterministic-fallback",
    provenance: "mock",
    enabled: true,
    slaBadge: {
      latencyBand: "fast",
      reliabilityBand: "demo",
      paymentMode: "demo",
      badgeCopy: "Fast response · Demo provider · Demo payment"
    },
    slaBadges: {
      latencyBand: "fast",
      latencyLabel: "Fast response",
      reliabilityBand: "fallback",
      reliabilityLabel: "Fallback cached",
      paymentMode: "x402",
      paymentLabel: "Pay-per-query (x402)"
    },
    ...overrides
  };
}

function renderPanel(options: {
  providers?: ProviderComparisonInput[];
  selectedProviderId?: string | null;
  focusedProviderId?: string | null;
  announcement?: string;
  limit?: number;
}): string {
  const providers = options.providers ?? [provider()];
  const comparison = buildProviderComparison(providers, "search", {
    limit: options.limit,
    selectedProviderId: options.selectedProviderId ?? null
  });

  const html = renderToString(
    React.createElement(ProviderComparisonPanel, {
      mode: "search",
      comparison,
      selectedProviderId: options.selectedProviderId ?? null,
      focusedProviderId: options.focusedProviderId ?? null,
      announcement: options.announcement ?? "",
      onFocusChange: () => {},
      onTransfer: () => {}
    })
  );

  // React separates text nodes with comment markers during SSR.
  return html.replaceAll("<!-- -->", "");
}

describe("ProviderComparisonPanel", () => {
  test("renders an accessible listbox scoped to the selected mode", () => {
    const html = renderPanel({
      providers: [
        provider(),
        provider({ id: "search.pro", name: "Pro Search", priceUsd: 0.02 }),
        provider({ id: "news.fast", name: "Fast News", category: "news", priceUsd: 0.015 })
      ],
      selectedProviderId: "search.pro",
      focusedProviderId: "search.basic"
    });

    assert.match(html, /role="listbox"/);
    assert.match(html, /aria-label="Providers supporting Search mode"/);
    assert.match(html, /aria-orientation="vertical"/);
    assert.match(html, /aria-describedby="provider-comparison-hint"/);
    assert.match(html, /id="provider-comparison-hint"/);
    assert.match(html, /showing 2 of 2/);

    const options = html.match(/role="option"/g) ?? [];
    assert.equal(options.length, 2);
    assert.doesNotMatch(html, /Fast News/);
  });

  test("marks the form selection and uses a roving tab index", () => {
    const html = renderPanel({
      providers: [provider(), provider({ id: "search.pro", name: "Pro Search", priceUsd: 0.02 })],
      selectedProviderId: "search.pro",
      focusedProviderId: "search.basic"
    });

    assert.match(html, /id="provider-compare-option-search\.pro"[^>]*aria-selected="true"/);
    assert.match(html, /In query form/);
    assert.match(html, /tabindex="0"/);
    assert.match(html, /tabindex="-1"/);
  });

  test("renders explicit unknown values instead of inventing metadata", () => {
    const html = renderPanel({
      providers: [{ id: "search.mystery", category: "search" }],
      selectedProviderId: "search.mystery"
    });

    assert.match(html, /data-unknown-fields="[^"]*priceUsd/);
    assert.match(html, /Unknown: /);
    assert.match(html, /Reliability: unknown/);
    assert.match(html, /Payment: unknown/);
    assert.match(html, /Status: unknown/);
    assert.match(html, /data-unknown="true"/);
    assert.match(html, /have unpublished metadata, shown as unknown/);
  });

  test("offers a labelled transfer control that does not pay", () => {
    const html = renderPanel({
      announcement: "Basic Search is selected. No query has been submitted."
    });

    assert.match(html, /data-testid="provider-comparison-transfer"/);
    assert.match(html, /Use in query form/);
    assert.match(html, /no query is run until you press Run paid query/);
    assert.match(html, /role="status"/);
    assert.match(html, /aria-live="polite"/);
    assert.match(html, /No query has been submitted\./);
  });

  test("disables transfer when nothing can be compared", () => {
    const html = renderPanel({ providers: [] });

    assert.match(html, /No providers with published metadata support Search mode\./);
    assert.match(html, /<button[^>]*disabled=""[^>]*data-testid="provider-comparison-transfer"/);
  });

  test("explains a bounded comparison and skipped catalog entries", () => {
    const providers = Array.from({ length: 7 }, (_, index) =>
      provider({ id: `search.p${index}`, priceUsd: 0.01 + index / 1000 })
    );
    providers.push({ name: "No stable id", category: "search", priceUsd: 0.02 });

    const html = renderPanel({ providers, limit: 3 });

    assert.match(html, /Comparison is bounded to 3 providers; 4 more support Search mode\./);
    assert.match(html, /1 catalog entry skipped \(missing stable id or mode\)\./);
  });
});
