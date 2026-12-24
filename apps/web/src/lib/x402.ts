import { x402Client } from "@x402/core/client";
import { wrapFetchWithPayment } from "@x402/fetch";
import type { ClientStellarSigner } from "@x402/stellar";
import { ExactStellarScheme } from "@x402/stellar/exact/client";
import { buildPaymentProofLinks, requestedQuoteSchema } from "@query402/shared";
import type { PaidQueryResponse } from "../types.js";
import { paidQueryHeaders } from "./api.js";

// Optional chain keeps this module importable outside Vite (node:test); Vite
// still injects the full import.meta.env object in both dev and build.
const stellarRpcUrl =
  import.meta.env?.VITE_STELLAR_RPC_URL ?? "https://soroban-testnet.stellar.org";

function createMachineSigner(
  wallet: import("./wallet/index.js").WalletSessionMachine
): ClientStellarSigner {
  const networkPassphrase = wallet.getTargetNetworkPassphrase();
  const payerAddress = wallet.getState().address;
  if (!payerAddress || wallet.getState().status !== "connected") {
    throw new Error("Wallet is not connected");
  }

  const assertPayerUnchanged = () => {
    const currentState = wallet.getState();
    if (currentState.status !== "connected" || currentState.address !== payerAddress) {
      throw new Error("Wallet account changed during checkout");
    }
  };

  return {
    address: payerAddress,
    signAuthEntry: async (authEntryXdr, opts) => {
      assertPayerUnchanged();
      const res = await wallet.signAuthEntry(authEntryXdr, {
        ...opts,
        networkPassphrase: opts?.networkPassphrase ?? networkPassphrase
      });
      return res;
    },
    signTransaction: async (transactionXdr, opts) => {
      assertPayerUnchanged();
      const res = await wallet.signTransaction(transactionXdr, {
        ...opts,
        networkPassphrase: opts?.networkPassphrase ?? networkPassphrase
      });
      return res;
    }
  };
}

function enrichWithProofLinks(payload: PaidQueryResponse): PaidQueryResponse {
  if (payload?.payment?.evidence) {
    const ev = payload.payment.evidence;
    if (!ev.proofLinks) {
      ev.proofLinks = buildPaymentProofLinks({
        transactionHash: ev.transactionHash,
        payerPublicKey: ev.payer,
        payToAddress: ev.payTo,
        network: ev.network,
        asset: ev.asset ?? undefined
      });
    }
  }
  return payload;
}

export async function runWalletPaidQuery(input: {
  apiBaseUrl: string;
  mode: "search" | "news" | "scrape";
  provider: string;
  query?: string;
  url?: string;
  wallet: import("./wallet/index.js").WalletSessionMachine;
}): Promise<PaidQueryResponse> {
  const params = new URLSearchParams({ provider: input.provider });

  if (input.mode === "scrape") {
    if (!input.url) {
      throw new Error("url is required for scrape mode");
    }
    params.set("url", input.url);
  } else {
    if (!input.query) {
      throw new Error("query is required for search/news mode");
    }
    params.set("q", input.query);
  }

  const endpoint = `${input.apiBaseUrl}/x402/${input.mode}?${params.toString()}`;
  const walletState = input.wallet.getState();
  const walletAddress = walletState.address;
  if (walletState.status !== "connected" || !walletAddress) {
    throw new Error("Wallet is not connected");
  }

  const headers = paidQueryHeaders({
    requestUrl: endpoint,
    mode: input.mode,
    provider: input.provider,
    query: input.query,
    url: input.url,
    // The payer wallet address is the payment reference for the x402 flow.
    paymentReference: walletAddress
  });

  const signer = createMachineSigner(input.wallet);
  const client = new x402Client().register(
    "stellar:*",
    new ExactStellarScheme(signer, { url: stellarRpcUrl })
  );
  const fetchWithPayment = wrapFetchWithPayment(fetch, client);

  const response = await fetchWithPayment(endpoint, {
    method: "GET",
    headers
  });
  const payload = await response.json();

  if (!response.ok) {
    if (typeof payload?.error === "string" && payload.error.length > 0) {
      throw new Error(payload.error);
    }
    throw new Error(JSON.stringify(payload));
  }

  return enrichWithProofLinks(payload as PaidQueryResponse);
}

// --- Quote review during checkout (#371) --------------------------------------
//
// The review flow compares the quote the user actually reviewed against a
// refreshed quote before any payment is signed. Only an explicit confirmation
// proceeds to the existing paid-query path; the checkout never retries a
// payment on its own.

/** Canonical amount precision for the USDC token used by the x402 flow. */
export const QUOTE_AMOUNT_DECIMALS = 7;

export interface QuoteSnapshot {
  providerId: string;
  network: string;
  asset: string;
  /** Exact amount in token base units, compared as a string. */
  amountBaseUnits: string;
  priceUsd: number;
}

export type QuoteDifferenceField = "provider" | "network" | "amount" | "asset";

export interface QuoteDifference {
  field: QuoteDifferenceField;
  reviewed: string;
  refreshed: string;
}

export interface QuoteComparison {
  changed: boolean;
  differences: QuoteDifference[];
  reviewed: QuoteSnapshot;
  refreshed: QuoteSnapshot;
}

function canonicalBaseUnits(value: string): string {
  return value.replace(/^0+/, "") || "0";
}

/**
 * Convert a USD price to exact token base units. Formatting-only differences
 * (`0.01` vs `0.0100000`) collapse to the same value, so they never trigger a
 * quote review.
 */
export function toQuoteAmountBaseUnits(
  priceUsd: number,
  decimals: number = QUOTE_AMOUNT_DECIMALS
): string {
  if (!Number.isFinite(priceUsd) || priceUsd < 0) {
    throw new Error("Invalid quote price");
  }
  const normalized = priceUsd.toFixed(decimals);
  return canonicalBaseUnits(normalized.replace(".", ""));
}

/**
 * Build a validated quote snapshot. The shared requested-quote schema is the
 * same contract the agent client uses to bind a 402 challenge to a quote.
 */
export function buildQuoteSnapshot(input: {
  providerId: string;
  priceUsd: number;
  network: string;
  asset?: string;
}): QuoteSnapshot {
  const asset = input.asset ?? "USDC";
  const amountBaseUnits = toQuoteAmountBaseUnits(input.priceUsd);
  requestedQuoteSchema.parse({
    provider: input.providerId,
    amount: amountBaseUnits,
    asset,
    network: input.network
  });
  return {
    providerId: input.providerId,
    network: input.network,
    asset,
    amountBaseUnits,
    priceUsd: input.priceUsd
  };
}

function assertQuoteSnapshot(snapshot: QuoteSnapshot): void {
  requestedQuoteSchema.parse({
    provider: snapshot.providerId,
    amount: canonicalBaseUnits(snapshot.amountBaseUnits),
    asset: snapshot.asset,
    network: snapshot.network
  });
}

/** Compare the reviewed provider, network and exact amount to a refreshed quote. */
export function compareQuoteSnapshots(
  reviewed: QuoteSnapshot,
  refreshed: QuoteSnapshot
): QuoteComparison {
  assertQuoteSnapshot(reviewed);
  assertQuoteSnapshot(refreshed);

  const differences: QuoteDifference[] = [];
  if (reviewed.providerId !== refreshed.providerId) {
    differences.push({
      field: "provider",
      reviewed: reviewed.providerId,
      refreshed: refreshed.providerId
    });
  }
  if (reviewed.network !== refreshed.network) {
    differences.push({
      field: "network",
      reviewed: reviewed.network,
      refreshed: refreshed.network
    });
  }
  if (reviewed.asset !== refreshed.asset) {
    differences.push({ field: "asset", reviewed: reviewed.asset, refreshed: refreshed.asset });
  }
  const reviewedAmount = canonicalBaseUnits(reviewed.amountBaseUnits);
  const refreshedAmount = canonicalBaseUnits(refreshed.amountBaseUnits);
  if (reviewedAmount !== refreshedAmount) {
    differences.push({
      field: "amount",
      reviewed: reviewedAmount,
      refreshed: refreshedAmount
    });
  }

  return {
    changed: differences.length > 0,
    differences,
    reviewed,
    refreshed
  };
}

/**
 * Stable key for the checkout context. A new key invalidates an outstanding
 * review so a stale confirmation can never pay for different inputs.
 */
export function buildQuoteContextKey(input: {
  mode: string;
  provider: string;
  paymentMode: string;
  walletAddress: string | null | undefined;
  query?: string;
  url?: string;
}): string {
  return JSON.stringify({
    mode: input.mode,
    provider: input.provider,
    paymentMode: input.paymentMode,
    walletAddress: input.walletAddress ?? null,
    query: input.query ?? null,
    url: input.url ?? null
  });
}

export type QuoteCheckoutStatus =
  | "idle"
  | "refreshing"
  | "review_required"
  | "paying"
  | "paid"
  | "failed"
  | "cancelled"
  | "invalidated";

export interface QuoteCheckoutState {
  status: QuoteCheckoutStatus;
  reviewed: QuoteSnapshot | null;
  refreshed: QuoteSnapshot | null;
  differences: QuoteDifference[];
  error: string | null;
  paymentAttempted: boolean;
  response: PaidQueryResponse | null;
}

export const EMPTY_QUOTE_CHECKOUT_STATE: QuoteCheckoutState = {
  status: "idle",
  reviewed: null,
  refreshed: null,
  differences: [],
  error: null,
  paymentAttempted: false,
  response: null
};

function cloneState(state: QuoteCheckoutState): QuoteCheckoutState {
  return {
    ...state,
    differences: state.differences.map((difference) => ({ ...difference })),
    reviewed: state.reviewed ? { ...state.reviewed } : null,
    refreshed: state.refreshed ? { ...state.refreshed } : null
  };
}

/**
 * Checkout state machine for a single payment attempt.
 *
 * 1. `start` refreshes the quote and pays only when it matches what the user
 *    reviewed.
 * 2. A changed quote stops the flow in `review_required`; `confirm` is the
 *    only path that pays the refreshed quote.
 * 3. `invalidate` (form or wallet change) and `cancel` drop the review.
 * 4. `paymentAttempted` is a one-way latch: a failed payment is reported, never
 *    retried or resubmitted automatically.
 */
export class QuoteCheckout {
  private state: QuoteCheckoutState = cloneState(EMPTY_QUOTE_CHECKOUT_STATE);
  private contextKey: string | null = null;
  private refreshToken = 0;
  private pay: ((quote: QuoteSnapshot) => Promise<PaidQueryResponse>) | null = null;

  getState(): QuoteCheckoutState {
    return cloneState(this.state);
  }

  getContextKey(): string | null {
    return this.contextKey;
  }

  /** Drop a review when the checkout context changed. Returns true when reset. */
  invalidate(contextKey?: string): boolean {
    if (contextKey !== undefined && this.contextKey === contextKey) {
      return false;
    }
    this.refreshToken += 1;
    this.contextKey = contextKey ?? null;
    this.pay = null;
    this.state = { ...cloneState(EMPTY_QUOTE_CHECKOUT_STATE), status: "invalidated" };
    return true;
  }

  cancel(): QuoteCheckoutState {
    this.refreshToken += 1;
    this.pay = null;
    this.state = {
      ...cloneState(EMPTY_QUOTE_CHECKOUT_STATE),
      reviewed: this.state.reviewed,
      status: "cancelled"
    };
    return this.getState();
  }

  async start(input: {
    quote: QuoteSnapshot;
    contextKey: string;
    refresh: () => Promise<QuoteSnapshot>;
    pay: (quote: QuoteSnapshot) => Promise<PaidQueryResponse>;
  }): Promise<QuoteCheckoutState> {
    assertQuoteSnapshot(input.quote);
    this.contextKey = input.contextKey;
    this.pay = input.pay;
    const token = (this.refreshToken += 1);
    this.state = {
      ...cloneState(EMPTY_QUOTE_CHECKOUT_STATE),
      status: "refreshing",
      reviewed: input.quote
    };

    let refreshed: QuoteSnapshot;
    try {
      refreshed = await input.refresh();
    } catch (error) {
      if (token !== this.refreshToken) {
        return this.getState();
      }
      this.state = {
        ...this.state,
        status: "failed",
        error: error instanceof Error ? error.message : "Quote refresh failed"
      };
      return this.getState();
    }

    // A stale refresh response (form change, cancel, newer attempt) is dropped.
    if (token !== this.refreshToken) {
      return this.getState();
    }

    const comparison = compareQuoteSnapshots(input.quote, refreshed);
    this.state = {
      ...this.state,
      refreshed,
      differences: comparison.differences
    };

    if (comparison.changed) {
      this.state = { ...this.state, status: "review_required" };
      return this.getState();
    }

    return this.payOnce(refreshed);
  }

  async confirm(): Promise<QuoteCheckoutState> {
    if (this.state.status !== "review_required" || !this.state.refreshed) {
      return this.getState();
    }
    return this.payOnce(this.state.refreshed);
  }

  private async payOnce(quote: QuoteSnapshot): Promise<QuoteCheckoutState> {
    if (this.state.paymentAttempted) {
      this.state = {
        ...this.state,
        error: "Payment was already attempted; refusing to resubmit automatically."
      };
      return this.getState();
    }
    if (!this.pay) {
      this.state = { ...this.state, status: "failed", error: "No payment handler is available." };
      return this.getState();
    }

    this.state = { ...this.state, status: "paying", paymentAttempted: true, error: null };
    try {
      const response = await this.pay(quote);
      this.state = { ...this.state, status: "paid", response };
    } catch (error) {
      this.state = {
        ...this.state,
        status: "failed",
        error: error instanceof Error ? error.message : "Payment failed"
      };
    }
    return this.getState();
  }
}
