import { useEffect, useMemo, useRef, useState, type ChangeEvent, type ReactNode } from "react";
import type { ProviderDefinition, QueryMode, SponsorshipPreview } from "@query402/shared";
import {
  Activity,
  AlertCircle,
  AlertTriangle,
  Check,
  CheckCircle2,
  CircleDollarSign,
  Clock,
  Clock4,
  Copy,
  Download,
  Gauge,
  Home,
  Printer,
  Radar,
  ReceiptText,
  ShieldCheck,
  Sparkles,
  TerminalSquare,
  TrendingUp,
  XCircle
} from "lucide-react";
import { Link } from "react-router-dom";
import type {
  AnalyticsResponse,
  EvidenceCheckItem,
  PaidQueryResponse,
  PrivacySafeAnalyticsResponse
} from "../types.js";
import { API_BASE_URL, fetchHealth, fetchJson, money } from "../lib/api.js";
import {
  BudgetGate,
  fetchSponsorshipEnabled,
  fetchSponsorshipPreview,
  runSponsoredPaidQuery
} from "../lib/sponsorship.js";
import {
  QUOTE_AMOUNT_DECIMALS,
  QuoteCheckout,
  buildQuoteContextKey,
  buildQuoteSnapshot,
  runWalletPaidQuery,
  type QuoteCheckoutState,
  type QuoteDifference,
  type QuoteSnapshot
} from "../lib/x402.js";
import {
  buildPrintSummary,
  buildReceipt,
  copyReceiptToClipboard,
  downloadReceipt,
  inspectReceiptFile,
  type ReceiptInspection,
  type ReceiptPaymentMode,
  receiptFilename
} from "../lib/receipt.js";
import { WalletSessionMachine, FreighterAdapter, type WalletState } from "../lib/wallet/index.js";
import PaymentEvidenceBanner from "../components/PaymentEvidenceBanner.js";
import PrintSummary from "../components/PrintSummary.js";
import { formatFreshTimestamp, isFreshTimestamp } from "../lib/freshness.js";

const modeLabels: Record<QueryMode, string> = {
  search: "Search",
  news: "News",
  scrape: "Scrape"
};

const modeDefaultProvider: Record<QueryMode, string> = {
  search: "search.basic",
  news: "news.fast",
  scrape: "scrape.page"
};

const receiptBadgeLabel: Record<ReceiptPaymentMode, string> = {
  wallet: "Wallet",
  sponsored: "Sponsored",
  demo: "Demo"
};

const TOKEN_SYMBOL = "USDC";
const TOKEN_DECIMALS = 7;
const DEFAULT_NETWORK = "Test SDF Network ; September 2015";

function toTokenBaseUnits(amountUsd: number) {
  const normalizedAmount = amountUsd.toFixed(TOKEN_DECIMALS);
  return normalizedAmount.replace(".", "").replace(/^0+/, "") || "0";
}

function PayToAddressDisplay({
  address,
  network,
  configured
}: {
  address?: string;
  network?: string;
  configured?: boolean;
}) {
  const [copied, setCopied] = useState(false);

  const handleCopy = async () => {
    if (!address) return;
    try {
      await navigator.clipboard.writeText(address);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch (err) {
      console.error("Failed to copy address", err);
    }
  };

  const isTestnet =
    network?.toLowerCase().includes("testnet") ||
    network?.toLowerCase().includes("test sdf network") ||
    network?.toLowerCase().includes("september 2015");

  if (!configured || !address) {
    return (
      <span className="pay-to-warning-badge" title="No payout address configured!">
        <AlertTriangle
          size={13}
          style={{ display: "inline-block", marginRight: "4px", verticalAlign: "-2px" }}
        />
        Missing pay-to address
      </span>
    );
  }

  return (
    <span className="pay-to-info-wrapper">
      <strong className="pay-to-address-text" title={address}>
        {address.slice(0, 6)}...{address.slice(-6)}
      </strong>
      {isTestnet && <span className="pay-to-network-badge">Testnet</span>}
      <button
        onClick={handleCopy}
        className="pay-to-copy-button"
        title="Copy full public address"
        type="button"
      >
        {copied ? (
          <Check size={11} className="copy-icon success" style={{ color: "#37e0af" }} />
        ) : (
          <Copy size={11} className="copy-icon" />
        )}
      </button>
    </span>
  );
}

export default function ControlDeckPage() {
  const [mode, setMode] = useState<QueryMode>("search");
  const [paymentMode, setPaymentMode] = useState<"wallet" | "sponsored">("wallet");
  const [walletState, setWalletState] = useState<WalletState>({ status: "disconnected" });

  const walletMachine = useMemo(() => {
    const machine = new WalletSessionMachine("Test SDF Network ; September 2015");
    machine.setAdapter(new FreighterAdapter());
    return machine;
  }, []);

  useEffect(() => {
    return walletMachine.subscribe(setWalletState);
  }, [walletMachine]);
  const [queryInput, setQueryInput] = useState("latest stellar x402 updates");
  const [urlInput, setUrlInput] = useState("https://developers.stellar.org");
  const [providers, setProviders] = useState<ProviderDefinition[]>([]);
  const [selectedProvider, setSelectedProvider] = useState<string>(modeDefaultProvider.search);
  const [result, setResult] = useState<PaidQueryResponse | null>(null);
  const [analytics, setAnalytics] = useState<AnalyticsResponse | null>(null);
  const [privacySafeAnalytics, setPrivacySafeAnalytics] =
    useState<PrivacySafeAnalyticsResponse | null>(null);
  const [isAnalyticsLoading, setIsAnalyticsLoading] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sponsorshipEnabled, setSponsorshipEnabled] = useState(false);
  const [healthDiagnostics, setHealthDiagnostics] = useState<{
    network?: string;
    payToConfigured?: boolean;
    payToAddress?: string;
  } | null>(null);
  const [preview, setPreview] = useState<SponsorshipPreview | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [isPreviewLoading, setIsPreviewLoading] = useState(false);
  const [demoMode, setDemoMode] = useState(false);
  const budgetGateRef = useRef(new BudgetGate());
  const [budgetGateDecision, setBudgetGateDecision] = useState(() => budgetGateRef.current.decision);
  const [receiptInspection, setReceiptInspection] = useState<ReceiptInspection | null>(null);
  const [isInspectingReceipt, setIsInspectingReceipt] = useState(false);
  const quoteCheckoutRef = useRef<QuoteCheckout | null>(null);
  if (!quoteCheckoutRef.current) {
    quoteCheckoutRef.current = new QuoteCheckout();
  }
  const [quoteCheckout, setQuoteCheckout] = useState<QuoteCheckoutState>(() =>
    quoteCheckoutRef.current!.getState()
  );

  const modeProviders = useMemo(
    () => providers.filter((provider) => provider.category === mode && provider.enabled),
    [providers, mode]
  );

  const selectedProviderDetails = useMemo(
    () => modeProviders.find((provider) => provider.id === selectedProvider),
    [modeProviders, selectedProvider]
  );

  const activeInput = mode === "scrape" ? urlInput : queryInput;
  const walletConnected = walletState.status === "connected";
  const activeNetwork = walletState.network ?? healthDiagnostics?.network ?? DEFAULT_NETWORK;
  const estimatedTokenAmount =
    selectedProviderDetails?.priceUsd.toFixed(TOKEN_DECIMALS) ?? "0.0000000";
  const estimatedTokenBaseUnits = selectedProviderDetails
    ? toTokenBaseUnits(selectedProviderDetails.priceUsd)
    : "0";

  const evidenceItems: EvidenceCheckItem[] = useMemo(() => {
    const resultOk = result !== null;
    const resultHasItems = (result?.result?.items?.length ?? 0) > 0;
    const paymentCaptured = result?.payment?.paymentResponseHeader != null;
    const hasUsage = (analytics?.totalQueries ?? 0) > 0;
    const hasSpend = (analytics?.totalSpendUsd ?? 0) > 0;
    const hasReceipts = (analytics?.recentTransactions?.length ?? 0) > 0;

    return [
      {
        id: "catalog",
        label: "Provider catalog loaded",
        status: providers.length > 0 ? "pass" : "pending",
        detail: providers.length > 0 ? `${providers.length} providers` : undefined
      },
      {
        id: "query-exec",
        label: "Paid/demo query executed",
        status: resultOk ? "pass" : "pending",
        detail: resultOk ? result!.result.providerName : undefined
      },
      {
        id: "result",
        label: "Result returned",
        status: resultOk ? (resultHasItems ? "pass" : "warn") : "pending",
        detail: resultOk
          ? `${result!.result.items.length} items, ${result!.result.latencyMs}ms`
          : undefined
      },
      {
        id: "payment",
        label: "Payment evidence captured",
        status: paymentCaptured ? "pass" : "pending",
        detail: paymentCaptured
          ? demoMode
            ? "demo tx (DEMO_MODE)"
            : result!.payment.paymentResponseHeader!.slice(0, 16) + "..."
          : undefined
      },
      {
        id: "usage",
        label: "Usage event persisted",
        status: hasUsage ? "pass" : "pending",
        detail: hasUsage ? `${analytics!.totalQueries} total` : undefined
      },
      {
        id: "analytics",
        label: "Analytics updated",
        status: hasSpend ? "pass" : "pending",
        detail: hasSpend ? money(analytics!.totalSpendUsd) + " tracked" : undefined
      },
      {
        id: "receipt",
        label: "Receipt/export available",
        status: hasReceipts ? "pass" : "pending",
        detail: hasReceipts ? `${analytics!.recentTransactions.length} transaction(s)` : undefined
      }
    ];
  }, [providers, result, analytics, demoMode]);

  function shortAddress(address: string) {
    if (address.length < 12) {
      return address;
    }
    return `${address.slice(0, 6)}...${address.slice(-6)}`;
  }

  async function connectWallet() {
    setError(null);
    try {
      await walletMachine.connect();
    } catch (e: any) {
      setError(e.message);
    }
  }

  function disconnectWallet() {
    setError(null);
    walletMachine.disconnect();
  }

  async function refreshMetrics() {
    setIsAnalyticsLoading(true);
    try {
      const data = await fetchJson<AnalyticsResponse>(`${API_BASE_URL}/api/analytics`);
      setAnalytics(data);

      // Fetch privacy-safe analytics
      try {
        const privacySafeData = await fetchJson<PrivacySafeAnalyticsResponse>(
          `${API_BASE_URL}/api/v1/analytics?limit=5`
        );
        setPrivacySafeAnalytics(privacySafeData);
      } catch (analyticsError) {
        // Silently fail to fetch privacy-safe analytics if endpoint not available
        console.warn("Could not fetch privacy-safe analytics", analyticsError);
      }
    } finally {
      setIsAnalyticsLoading(false);
    }
  }

  const showAnalyticsSkeleton =
    isAnalyticsLoading && analytics === null && privacySafeAnalytics === null;
  const hasUsageHistory = (analytics?.totalQueries ?? 0) > 0;

  type ReceiptFeedback = { kind: "copied" | "downloaded"; at: number } | null;
  const [receiptFeedback, setReceiptFeedback] = useState<ReceiptFeedback>(null);

  const receipt = useMemo(() => {
    if (!result) {
      return null;
    }
    return buildReceipt({ response: result, userPaymentMode: paymentMode });
  }, [result, paymentMode]);

  const printSummary = useMemo(() => {
    if (!receipt) {
      return null;
    }
    return buildPrintSummary({ receipt, result: result?.result ?? null });
  }, [receipt, result]);

  useEffect(() => {
    if (!receiptFeedback) {
      return;
    }
    const timer = window.setTimeout(() => setReceiptFeedback(null), 2400);
    return () => window.clearTimeout(timer);
  }, [receiptFeedback]);

  function exportReceipt() {
    if (!receipt) {
      setError("Run a paid query before exporting a receipt");
      return;
    }
    try {
      downloadReceipt(receipt);
      setReceiptFeedback({ kind: "downloaded", at: Date.now() });
    } catch (exportError) {
      setError(exportError instanceof Error ? exportError.message : "Failed to export receipt");
    }
  }

  async function copyReceipt() {
    if (!receipt) {
      setError("Run a paid query before copying a receipt");
      return;
    }
    try {
      const copyResult = await copyReceiptToClipboard(receipt);
      if (!copyResult.ok) {
        setError("Could not copy receipt to clipboard");
        return;
      }
      setReceiptFeedback({ kind: "copied", at: Date.now() });
    } catch (copyError) {
      setError(copyError instanceof Error ? copyError.message : "Failed to copy receipt");
    }
  }

  const receiptHintForCurrent = result
    ? `Share this receipt in the SCF issue thread to prove the ${receipt?.payment.mode ?? "wallet"} payment trail.`
    : null;

  useEffect(() => {
    async function bootstrap() {
      const [providersResponse, sponsorshipActive, health] = await Promise.all([
        fetchJson<{ providers: ProviderDefinition[] }>(`${API_BASE_URL}/api/providers`),
        fetchSponsorshipEnabled(API_BASE_URL),
        fetchHealth(API_BASE_URL)
      ]);
      setProviders(providersResponse.providers);
      setSelectedProvider(modeDefaultProvider.search);
      setSponsorshipEnabled(sponsorshipActive);
      setDemoMode(health.demoMode ?? false);
      setHealthDiagnostics({
        network: health.network ?? health.diagnostics?.network,
        payToConfigured: health.diagnostics?.payToConfigured ?? false,
        payToAddress: health.diagnostics?.payToAddress
      });
      await refreshMetrics();
    }

    bootstrap().catch((bootstrapError) => {
      setError(
        bootstrapError instanceof Error ? bootstrapError.message : "Failed to load API data"
      );
    });
  }, []);

  useEffect(() => {
    const first = modeProviders[0];
    if (first && !modeProviders.some((provider) => provider.id === selectedProvider)) {
      setSelectedProvider(first.id);
    }
  }, [modeProviders, selectedProvider]);

  useEffect(() => {
    if (!walletConnected && paymentMode === "sponsored") {
      setPaymentMode("wallet");
    }
  }, [walletConnected, paymentMode]);

  useEffect(() => {
    if (!sponsorshipEnabled && paymentMode === "sponsored") {
      setPaymentMode("wallet");
    }
  }, [sponsorshipEnabled, paymentMode]);

  // Preview the sponsorship grant status whenever the sponsored path is active
  // and the relevant inputs change. Aborts in-flight requests so rapid toggling
  // of mode/provider does not surface stale state. The BudgetGate additionally
  // guards against a late response for an older budget re-enabling the actions.
  useEffect(() => {
    if (paymentMode !== "sponsored" || !walletConnected || !sponsorshipEnabled) {
      setPreview(null);
      setPreviewError(null);
      setIsPreviewLoading(false);
      budgetGateRef.current.reset();
      setBudgetGateDecision(budgetGateRef.current.decision);
      return;
    }

    const controller = new AbortController();
    const requestId = budgetGateRef.current.beginRequest();
    setIsPreviewLoading(true);
    setPreviewError(null);

    fetchSponsorshipPreview({
      apiBaseUrl: API_BASE_URL,
      wallet: walletState.address!,
      mode,
      provider: selectedProvider,
      signal: controller.signal
    })
      .then((result) => {
        if (!controller.signal.aborted) {
          setPreview(result);
          budgetGateRef.current.applyResponse(requestId, result);
          setBudgetGateDecision(budgetGateRef.current.decision);
        }
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) {
          return;
        }
        setPreview(null);
        const reason = err instanceof Error && err.name !== "AbortError"
          ? err.message
          : "Grant preview unavailable";
        setPreviewError(reason);
        budgetGateRef.current.applyError(requestId, reason);
        setBudgetGateDecision(budgetGateRef.current.decision);
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          setIsPreviewLoading(false);
        }
      });

    return () => controller.abort();
  }, [
    paymentMode,
    walletConnected,
    sponsorshipEnabled,
    walletState.address,
    mode,
    selectedProvider
  ]);

  const checkoutContextKey = useMemo(
    () =>
      buildQuoteContextKey({
        mode,
        provider: selectedProvider,
        paymentMode,
        walletAddress: walletState.address,
        query: mode === "scrape" ? undefined : queryInput,
        url: mode === "scrape" ? urlInput : undefined
      }),
    [mode, selectedProvider, paymentMode, walletState.address, queryInput, urlInput]
  );

  // Any form or wallet account change invalidates an outstanding quote review.
  useEffect(() => {
    if (quoteCheckoutRef.current?.invalidate(checkoutContextKey)) {
      setQuoteCheckout(quoteCheckoutRef.current.getState());
    }
  }, [checkoutContextKey]);

  function normalizePaymentError(message: string | null): string {
    if (!message) {
      return "Query failed";
    }
    return message.toLowerCase().includes("reject") ? "Transaction rejected by user" : "Query failed";
  }

  async function executePaidQuery() {
    const data =
      paymentMode === "wallet"
        ? await runWalletPaidQuery({
            apiBaseUrl: API_BASE_URL,
            mode,
            provider: selectedProvider,
            query: mode === "scrape" ? undefined : queryInput,
            url: mode === "scrape" ? urlInput : undefined,
            wallet: walletMachine
          })
        : await runSponsoredPaidQuery({
            apiBaseUrl: API_BASE_URL,
            mode,
            provider: selectedProvider,
            query: mode === "scrape" ? undefined : queryInput,
            url: mode === "scrape" ? urlInput : undefined,
            walletAddress: walletState.address!
          });

    setResult(data);
    return data;
  }

  async function refreshQuoteSnapshot() {
    const [providersResponse, health] = await Promise.all([
      fetchJson<{ providers: ProviderDefinition[] }>(`${API_BASE_URL}/api/providers`),
      fetchHealth(API_BASE_URL)
    ]);
    const refreshedProvider = providersResponse.providers.find(
      (provider) => provider.id === selectedProvider
    );
    if (!refreshedProvider) {
      throw new Error("The selected provider is no longer available");
    }
    const refreshedNetwork =
      health.network ?? health.diagnostics?.network ?? walletState.network ?? DEFAULT_NETWORK;
    return buildQuoteSnapshot({
      providerId: refreshedProvider.id,
      priceUsd: refreshedProvider.priceUsd,
      network: refreshedNetwork,
      asset: TOKEN_SYMBOL
    });
  }

  async function runPaidQuery() {
    if (!selectedProviderDetails) {
      return;
    }
    if (!walletConnected) {
      setError("Connect wallet before running a paid query");
      return;
    }
    if (paymentMode === "sponsored" && !budgetGateDecision.allowed) {
      setError(budgetGateDecision.reason ?? "Sponsored budget is not available");
      return;
    }

    setError(null);
    setIsLoading(true);
    try {
      const reviewedQuote = buildQuoteSnapshot({
        providerId: selectedProvider,
        priceUsd: selectedProviderDetails.priceUsd,
        network: activeNetwork,
        asset: TOKEN_SYMBOL
      });
      const state = await quoteCheckoutRef.current!.start({
        quote: reviewedQuote,
        contextKey: checkoutContextKey,
        refresh: refreshQuoteSnapshot,
        pay: executePaidQuery
      });
      setQuoteCheckout(state);
      if (state.status === "failed") {
        setError(normalizePaymentError(state.error));
      }
      if (state.status === "paid") {
        await refreshMetrics();
      }
    } catch (runError) {
      setError(normalizePaymentError(runError instanceof Error ? runError.message : null));
    } finally {
      setIsLoading(false);
    }
  }

  async function confirmReviewedQuote() {
    setError(null);
    setIsLoading(true);
    try {
      const state = await quoteCheckoutRef.current!.confirm();
      setQuoteCheckout(state);
      if (state.status === "failed") {
        setError(normalizePaymentError(state.error));
      }
      if (state.status === "paid") {
        await refreshMetrics();
      }
    } finally {
      setIsLoading(false);
    }
  }

  function cancelQuoteReview() {
    const state = quoteCheckoutRef.current!.cancel();
    setQuoteCheckout(state);
    setError("Quote review cancelled. No payment was sent.");
  }

  async function handleReceiptFileChange(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) {
      return;
    }
    setError(null);
    setIsInspectingReceipt(true);
    try {
      // Local inspection only: the file is read in memory, never uploaded and
      // never persisted, and no paid query is triggered.
      const inspection = await inspectReceiptFile(file);
      setReceiptInspection(inspection);
    } catch {
      setError("Could not inspect the selected receipt file");
    } finally {
      setIsInspectingReceipt(false);
    }
  }

  function handlePrintSummary() {
    if (!printSummary || typeof window === "undefined") {
      return;
    }
    window.print();
  }

  return (
    <div className="q402-shell">
      <div className="q402-gridline" />
      <div className="q402-noise" />

      <header className="bridge control-topbar" id="control-deck">
        <div className="bridge-left lift-in">
          <p className="stamp">
            <Sparkles size={13} /> Query402 Control Deck
          </p>
          <h1>Agentic internet access, paid per request.</h1>
          <p className="subtitle">
            On Stellar testnet, pick a provider through the x402 flow, pay per query, and audit the
            trace instantly.
          </p>
          <Link className="ghost-btn topbar-link" to="/">
            <Home size={14} /> Back to landing
          </Link>
        </div>

        <div className="bridge-right lift-in delay-1">
          <div className="control-wallet-bar">
            <div className="wallet-row">
              <button
                type="button"
                className="wallet-btn"
                onClick={connectWallet}
                disabled={walletConnected || walletState.status === "connecting"}
              >
                {walletState.status === "connecting" ? "Connecting..." : "Connect Wallet"}
              </button>
              <button
                type="button"
                className="wallet-btn ghost"
                onClick={disconnectWallet}
                disabled={!walletConnected}
              >
                Disconnect
              </button>
              <span className={walletConnected ? "wallet-status connected" : "wallet-status"}>
                {walletConnected
                  ? `Connected: ${shortAddress(walletState.address!)}`
                  : walletState.status}
              </span>
            </div>
          </div>

          <StatTile
            label="Queries"
            value={String(analytics?.totalQueries ?? 0)}
            icon={<Activity size={16} />}
            isLoading={showAnalyticsSkeleton}
          />
          <StatTile
            label="Demo Q"
            value={String(analytics?.totalDemoQueries ?? 0)}
            icon={<Sparkles size={16} />}
            isLoading={showAnalyticsSkeleton}
          />
          <StatTile
            label="Settled"
            value={String(analytics?.totalSettledPayments ?? 0)}
            icon={<CircleDollarSign size={16} />}
            isLoading={showAnalyticsSkeleton}
          />
          <StatTile
            label="Spend"
            value={money(analytics?.totalSpendUsd ?? 0)}
            icon={<CircleDollarSign size={16} />}
            isLoading={showAnalyticsSkeleton}
          />
          <StatTile
            label="Search"
            value={money(analytics?.spendByCategory.search ?? 0)}
            icon={<Radar size={16} />}
            isLoading={showAnalyticsSkeleton}
          />
          <StatTile
            label="News"
            value={money(analytics?.spendByCategory.news ?? 0)}
            icon={<ReceiptText size={16} />}
            isLoading={showAnalyticsSkeleton}
          />
        </div>
      </header>

      <main className="dock">
        <section className="bay bay--left lift-in delay-2">
          <div className="bay-head">
            <h2>Query Bay</h2>
            <span>{modeLabels[mode]} mode</span>
          </div>

          <div className="mode-switch">
            {(Object.keys(modeLabels) as QueryMode[]).map((item) => (
              <button
                key={item}
                className={mode === item ? "mode-btn active" : "mode-btn"}
                onClick={() => setMode(item)}
                type="button"
              >
                {modeLabels[item]}
              </button>
            ))}
          </div>

          <div className="input-shell">
            <label>{mode === "scrape" ? "TARGET URL" : "RESEARCH QUERY"}</label>
            {mode === "scrape" ? (
              <input
                value={urlInput}
                onChange={(event) => setUrlInput(event.target.value)}
                placeholder="https://example.com"
              />
            ) : (
              <input
                value={queryInput}
                onChange={(event) => setQueryInput(event.target.value)}
                placeholder="latest stellar x402 updates"
              />
            )}

            <label>PAYMENT MODE (Hackathon)</label>
            <div className="payment-mode-switch">
              <button
                type="button"
                className={
                  paymentMode === "sponsored" ? "payment-mode-btn active" : "payment-mode-btn"
                }
                onClick={() => setPaymentMode("sponsored")}
                disabled={!walletConnected || !sponsorshipEnabled || !budgetGateDecision.allowed}
              >
                Sponsored tx
              </button>
              <button
                type="button"
                className={
                  paymentMode === "wallet" ? "payment-mode-btn active" : "payment-mode-btn"
                }
                onClick={() => setPaymentMode("wallet")}
                disabled={!walletConnected}
              >
                Wallet tx
              </button>
            </div>
            <p className="wallet-hint">
              Sponsored mode requires wallet connection for ownership proof and an enabled
              sponsorship policy on the API.
              {!sponsorshipEnabled ? " Sponsorship is currently disabled on the API." : null}
            </p>
          </div>

          <div className="provider-strip">
            {modeProviders.length === 0 ? (
              <p className="empty-note" style={{ margin: "1rem" }}>
                No providers enabled for {modeLabels[mode]} mode.
              </p>
            ) : (
              modeProviders.map((provider, index) => (
                <button
                  key={provider.id}
                  onClick={() => setSelectedProvider(provider.id)}
                  className={
                    provider.id === selectedProvider ? "provider-card selected" : "provider-card"
                  }
                  style={{ animationDelay: `${index * 70}ms` }}
                  type="button"
                >
                  <p className="provider-name">{provider.name}</p>
                  <p className="provider-desc">{provider.description}</p>
                  <div className="provider-metrics">
                    <span>{money(provider.priceUsd)}</span>
                    <span>{provider.latencyEstimateMs}ms</span>
                    <span>Q{provider.qualityScore}</span>
                    <span className={`source-badge ${provider.sourceType}`}>
                      {provider.sourceType}
                    </span>
                    <span className={`provenance-badge ${provider.provenance}`}>
                      {provider.provenance}
                    </span>
                  </div>
                  <div className="provider-sla-badges">
                    <span
                      className={`sla-badge sla-latency sla-latency--${provider.slaBadge.latencyBand}`}
                      title={provider.slaBadge.badgeCopy}
                    >
                      <Clock4 size={10} />{" "}
                      {provider.slaBadge.latencyBand === "fast"
                        ? "Fast"
                        : provider.slaBadge.latencyBand === "standard"
                          ? "Standard"
                          : provider.slaBadge.latencyBand === "slow"
                            ? "Slow"
                            : "Not verified"}
                    </span>
                    <span
                      className={`sla-badge sla-reliability sla-reliability--${provider.slaBadge.reliabilityBand}`}
                      title={provider.slaBadge.badgeCopy}
                    >
                      <ShieldCheck size={10} />{" "}
                      {provider.slaBadge.reliabilityBand === "live"
                        ? "Live API"
                        : provider.slaBadge.reliabilityBand === "demo"
                          ? "Demo"
                          : provider.slaBadge.reliabilityBand === "fallback"
                            ? "Fallback"
                            : "Not verified"}
                    </span>
                    <span
                      className={`sla-badge sla-payment sla-payment--${provider.slaBadge.paymentMode}`}
                      title={provider.slaBadge.badgeCopy}
                    >
                      <CircleDollarSign size={10} />{" "}
                      {provider.slaBadge.paymentMode === "x402"
                        ? "x402"
                        : provider.slaBadge.paymentMode === "demo"
                          ? "Demo"
                          : provider.slaBadge.paymentMode === "sponsored"
                            ? "Sponsored"
                            : "Not verified"}
                    </span>
                  </div>
                  {provider.slaBadges ? (
                    <div className="provider-badges">
                      <span
                        className={`badge badge-latency badge-latency-${provider.slaBadges.latencyBand}`}
                      >
                        {provider.slaBadges.latencyLabel}
                      </span>
                      <span
                        className={`badge badge-reliability badge-reliability-${provider.slaBadges.reliabilityBand}`}
                      >
                        {provider.slaBadges.reliabilityLabel}
                      </span>
                      <span
                        className={`badge badge-payment badge-payment-${provider.slaBadges.paymentMode}`}
                      >
                        {provider.slaBadges.paymentLabel}
                      </span>
                    </div>
                  ) : (
                    <div className="provider-badges">
                      <span className="badge badge-unknown">Not verified</span>
                    </div>
                  )}
                </button>
              ))
            )}
          </div>

          <div className="action-row preflight">
            <div>
              <p className="action-label">Provider lock</p>
              <p className="action-value">{selectedProviderDetails?.name ?? "Choose provider"}</p>
              <p className="action-label">
                Mode: {paymentMode === "sponsored" ? "Sponsored" : "Wallet"}
              </p>
            </div>
            <div className="preflight-details">
              <p className="action-label">
                Network: <strong>{activeNetwork}</strong>
              </p>
              <p className="action-label">
                Asset: <strong>{TOKEN_SYMBOL}</strong>
              </p>
              <p className="action-label">
                Amount: <strong>{estimatedTokenAmount}</strong> ({estimatedTokenBaseUnits} base
                units)
              </p>
              <p className="action-label">
                Pay-to:{" "}
                <PayToAddressDisplay
                  address={healthDiagnostics?.payToAddress}
                  network={healthDiagnostics?.network}
                  configured={healthDiagnostics?.payToConfigured}
                />
              </p>
            </div>
            <button
              className="run-btn"
              onClick={runPaidQuery}
              disabled={
                isLoading ||
                walletState.status === "signing" ||
                !selectedProviderDetails ||
                !walletConnected ||
                (paymentMode === "sponsored" && !budgetGateDecision.allowed)
              }
              type="button"
            >
              {isLoading || walletState.status === "signing" ? "Executing..." : "Run paid query"}
              <TerminalSquare size={16} />
            </button>
            {paymentMode === "sponsored" && !budgetGateDecision.allowed && budgetGateDecision.reason ? (
              <p className="error-box" data-testid="budget-gate-reason">
                {budgetGateDecision.reason}
              </p>
            ) : null}
          </div>

          {quoteCheckout.status === "review_required" ? (
            <QuoteReviewPanel
              differences={quoteCheckout.differences}
              reviewed={quoteCheckout.reviewed}
              refreshed={quoteCheckout.refreshed}
              onConfirm={confirmReviewedQuote}
              onCancel={cancelQuoteReview}
              isBusy={isLoading}
            />
          ) : null}

          {paymentMode === "sponsored" && walletConnected && sponsorshipEnabled ? (
            <SponsorshipPreviewPanel
              preview={preview}
              loading={isPreviewLoading}
              error={previewError}
              providerName={selectedProviderDetails?.name ?? selectedProvider}
              walletAddress={walletState.address}
            />
          ) : null}

          {walletState.error && <p className="error-box">Wallet Error: {walletState.error}</p>}
          {error ? <p className="error-box">{error}</p> : null}

          <div className="result-zone sweep">
            <div className="bay-head bay-head--compact">
              <h2>Signal Output</h2>
              <span>
                {result
                  ? isFreshTimestamp(result.result.timestamp)
                    ? new Date(result.result.timestamp).toLocaleTimeString()
                    : "stale"
                  : "waiting"}
              </span>
            </div>

            {!result ? (
              <p className="empty-note">Waiting for results. Start a query from the left panel.</p>
            ) : (
              <>
                <PaymentEvidenceBanner payment={result.payment} receipt={receipt} />

                <div className="result-meta">
                  <span>{result.result.providerName}</span>
                  <span>{money(result.result.priceUsd)}</span>
                  <span>{result.result.latencyMs}ms</span>
                  <span className={`source-badge ${result.result.source}`}>
                    Source: {result.result.source}
                  </span>
                  <span>
                    Exec: {result.result.execution.source}
                    {result.result.execution.fallbackReason
                      ? ` · ${result.result.execution.fallbackReason}`
                      : ""}
                  </span>
                </div>

                <div className="trace-box">
                  <p>
                    payment-evidence: {result.payment.evidence.kind} (
                    {result.payment.evidence.status})
                  </p>
                  <p>network: {result.payment.evidence.network}</p>
                  <p>asset: {result.payment.evidence.asset ?? "<unspecified>"}</p>
                </div>

                <div className="receipt-card">
                  <div className="receipt-card-head">
                    <p className="receipt-eyebrow">Public receipt</p>
                    <div className="receipt-badges">
                      {receipt ? (
                        <span className={`receipt-mode-badge receipt-mode-${receipt.payment.mode}`}>
                          {receiptBadgeLabel[receipt.payment.mode]}
                        </span>
                      ) : null}
                      {receipt?.payment.transactionHash ? (
                        <span className="receipt-tx-pill" title={receipt.payment.transactionHash}>
                          tx {receipt.payment.transactionHash.slice(0, 8)}…
                        </span>
                      ) : null}
                    </div>
                  </div>

                  <p className="receipt-summary">
                    Trace <strong>{result.result.traceId}</strong> · quoted{" "}
                    <strong>{money(result.result.priceUsd)}</strong> · payment proof for{" "}
                    <strong>{result.result.providerName}</strong>
                  </p>

                  <p className="receipt-hint">{receiptHintForCurrent ?? ""}</p>

                  <div className="receipt-actions">
                    <button
                      type="button"
                      className="ghost-btn receipt-btn"
                      onClick={exportReceipt}
                      disabled={!receipt}
                      title={
                        receipt ? `Download ${receiptFilename(receipt)}` : "Run a paid query first"
                      }
                    >
                      <Download size={14} /> Export JSON receipt
                    </button>
                    <button
                      type="button"
                      className="ghost-btn receipt-btn"
                      onClick={copyReceipt}
                      disabled={!receipt}
                      title="Copy a paste-ready JSON receipt to your clipboard"
                    >
                      {receiptFeedback?.kind === "copied" ? (
                        <>
                          <Check size={14} /> Copied
                        </>
                      ) : (
                        <>
                          <Copy size={14} /> Copy JSON
                        </>
                      )}
                    </button>
                    <button
                      type="button"
                      className="ghost-btn receipt-btn"
                      onClick={handlePrintSummary}
                      disabled={!printSummary}
                      title="Print a privacy-safe summary of this query"
                    >
                      <Printer size={14} /> Print summary
                    </button>
                    {receiptFeedback?.kind === "downloaded" ? (
                      <span className="receipt-toast">Receipt downloaded ✓</span>
                    ) : null}
                  </div>
                </div>

                <div className="item-stack">
                  {result.result.items.map((item) => (
                    <article key={`${item.url}-${item.title}`}>
                      <h3>{item.title}</h3>
                      <a href={item.url} target="_blank" rel="noreferrer">
                        {item.url}
                      </a>
                      <p>{item.snippet}</p>
                    </article>
                  ))}
                </div>
              </>
            )}
          </div>

          <div className="receipt-inspector" data-testid="receipt-inspector">
            <p className="receipt-eyebrow">Inspect a saved receipt</p>
            <p className="receipt-hint">
              Load a Query402 receipt JSON file to review it locally. The file is read in memory
              only — it is never uploaded, persisted, or used to run a paid query.
            </p>
            <input
              type="file"
              accept=".json,application/json"
              className="receipt-file-input"
              data-testid="receipt-file-input"
              onChange={handleReceiptFileChange}
              disabled={isInspectingReceipt}
            />
            {isInspectingReceipt ? (
              <p className="receipt-inspection-status">Reading receipt…</p>
            ) : null}
            {receiptInspection ? <ReceiptInspectionPanel inspection={receiptInspection} /> : null}
          </div>
        </section>

        <aside className="bay bay--right lift-in delay-3">
          <div className="orbital">
            <div className="orbital-center">
              <Gauge size={20} />
              <p>{money(analytics?.totalSpendUsd ?? 0)}</p>
              <span>Total spend (legacy)</span>
            </div>
          </div>

          {/* Privacy-safe Analytics Section */}
          {privacySafeAnalytics && (
            <div className="analytics-panel privacy-safe">
              <h3>
                <TrendingUp size={16} /> On-Chain Analytics (Privacy-Safe)
              </h3>

              {/* Settled Volume */}
              <div className="settlement-group">
                <div className="settlement-header">
                  <span className="badge settled">SETTLED</span>
                  <span className="settlement-label">On-Chain Confirmed</span>
                </div>
                <ul>
                  <li>
                    <span>Volume</span>
                    <strong>
                      ${privacySafeAnalytics.aggregation.settled.totalVolumeUsd.toFixed(6)}
                    </strong>
                  </li>
                  <li>
                    <span>Queries</span>
                    <strong>{privacySafeAnalytics.aggregation.settled.totalCount}</strong>
                  </li>
                  <li className="category-item">
                    <span>Search</span>
                    <strong>
                      $
                      {privacySafeAnalytics.aggregation.settled.byCategory.search.volumeUsd.toFixed(
                        6
                      )}
                    </strong>
                  </li>
                  <li className="category-item">
                    <span>News</span>
                    <strong>
                      $
                      {privacySafeAnalytics.aggregation.settled.byCategory.news.volumeUsd.toFixed(
                        6
                      )}
                    </strong>
                  </li>
                  <li className="category-item">
                    <span>Scrape</span>
                    <strong>
                      $
                      {privacySafeAnalytics.aggregation.settled.byCategory.scrape.volumeUsd.toFixed(
                        6
                      )}
                    </strong>
                  </li>
                </ul>
              </div>

              {/* Verified Volume */}
              {privacySafeAnalytics.aggregation.verified.totalCount > 0 && (
                <div className="settlement-group">
                  <div className="settlement-header">
                    <span className="badge verified">VERIFIED</span>
                    <span className="settlement-label">Verified Payments</span>
                  </div>
                  <ul>
                    <li>
                      <span>Volume</span>
                      <strong>
                        ${privacySafeAnalytics.aggregation.verified.totalVolumeUsd.toFixed(6)}
                      </strong>
                    </li>
                    <li>
                      <span>Queries</span>
                      <strong>{privacySafeAnalytics.aggregation.verified.totalCount}</strong>
                    </li>
                  </ul>
                </div>
              )}

              {/* Demo-Paid Volume */}
              {privacySafeAnalytics.aggregation.demoPaid.totalCount > 0 && (
                <div className="settlement-group demo">
                  <div className="settlement-header">
                    <span className="badge demo">DEMO</span>
                    <span className="settlement-label">Demo Queries (No Payment)</span>
                  </div>
                  <ul>
                    <li>
                      <span>Queries</span>
                      <strong>{privacySafeAnalytics.aggregation.demoPaid.totalCount}</strong>
                    </li>
                  </ul>
                </div>
              )}

              {/* Failed Volume */}
              {privacySafeAnalytics.aggregation.failed.totalCount > 0 && (
                <div className="settlement-group failed">
                  <div className="settlement-header">
                    <span className="badge failed">
                      <AlertCircle size={12} /> FAILED
                    </span>
                    <span className="settlement-label">Failed Attempts</span>
                  </div>
                  <ul>
                    <li>
                      <span>Attempts</span>
                      <strong>{privacySafeAnalytics.aggregation.failed.totalCount}</strong>
                    </li>
                  </ul>
                </div>
              )}

              <p className="privacy-notice">
                ✓ Query text and URLs redacted. Payer addresses hashed. Raw payments never exposed.
              </p>
            </div>
          )}

          <div className="analytics-panel">
            <h3>Spend by category (legacy)</h3>
            <ul>
              <li>
                <span>Search</span>
                <strong>{money(analytics?.spendByCategory.search ?? 0)}</strong>
              </li>
              <li>
                <span>News</span>
                <strong>{money(analytics?.spendByCategory.news ?? 0)}</strong>
              </li>
              <li>
                <span>Scrape</span>
                <strong>{money(analytics?.spendByCategory.scrape ?? 0)}</strong>
              </li>
            </ul>
          </div>

          <div className="analytics-panel">
            <h3>Spend by payment source</h3>
            {showAnalyticsSkeleton ? (
              <AnalyticsSkeletonRows count={3} />
            ) : !hasUsageHistory ? (
              <p className="panel-empty-note">No spend recorded yet.</p>
            ) : (
              <ul>
                {Object.entries(analytics!.spendByPaymentSource).map(([source, amount]) => (
                  <li key={source}>
                    <span>
                      {source === "demo"
                        ? "Demo"
                        : source === "sponsored"
                          ? "Sponsored"
                          : source === "wallet"
                            ? "Wallet"
                            : source}
                    </span>
                    <strong>{money(amount)}</strong>
                  </li>
                ))}
              </ul>
            )}
          </div>

          <div className="feed-panel">
            <h3>Demo activity (not on-chain)</h3>
            {showAnalyticsSkeleton ? (
              <AnalyticsSkeletonRows count={3} />
            ) : (analytics?.recentDemoActivity ?? []).length === 0 ? (
              <p className="panel-empty-note">
                No demo activity yet. Demo-paid queries appear here.
              </p>
            ) : (
              analytics!.recentDemoActivity.slice(0, 5).map((tx) => (
                <div key={tx.id} className="feed-row">
                  <p>
                    <span>{tx.providerId}</span>
                    <strong>{money(tx.amountUsd)}</strong>
                    <span className="source-badge demo">demo</span>
                  </p>
                  <small>{formatFreshTimestamp(tx.createdAt)}</small>
                </div>
              ))
            )}
          </div>

          <div className="feed-panel">
            <h3>Recent transactions (legacy)</h3>
            {(analytics?.recentTransactions ?? []).slice(0, 5).map((tx) => (
              <div key={tx.id} className="feed-row">
                <p>
                  <span>{tx.providerId}</span>
                  <strong>{money(tx.amountUsd)}</strong>
                </p>
                <small>{formatFreshTimestamp(tx.createdAt)}</small>
              </div>
            ))}
          </div>

          <div className="feed-panel">
            <h3>Execution feed (legacy)</h3>
            {(analytics?.recentUsage ?? []).slice(0, 5).map((usage) => (
              <div key={usage.id} className="feed-row">
                <p>
                  <span>
                    {usage.mode.toUpperCase()} · {usage.providerId}
                  </span>
                  <strong>{usage.latencyMs}ms</strong>
                </p>
                <small>
                  {money(usage.priceUsd)} · {formatFreshTimestamp(usage.createdAt)}
                </small>
              </div>
            ))}
          </div>

          <div className="script-panel">
            <h3>Live payload preview</h3>
            <pre>
              {JSON.stringify(
                {
                  mode,
                  route: paymentMode,
                  provider: selectedProvider,
                  input: activeInput,
                  sponsorshipEnabled
                },
                null,
                2
              )}
            </pre>
          </div>

          <div className="evidence-panel">
            <h3>
              <ShieldCheck size={14} />
              SCF Evidence Checklist
              {demoMode ? <span>DEMO</span> : null}
            </h3>
            <ul className="evidence-list">
              {evidenceItems.map((item) => (
                <EvidenceRow key={item.id} item={item} />
              ))}
            </ul>
          </div>
        </aside>
      </main>

      {printSummary ? <PrintSummary summary={printSummary} /> : null}
    </div>
  );
}

function StatTile(props: { label: string; value: string; icon: ReactNode; isLoading?: boolean }) {
  return (
    <div className="stat-tile">
      <p>
        {props.icon}
        {props.label}
      </p>
      {props.isLoading ? (
        <span className="analytics-skeleton analytics-skeleton--value" />
      ) : (
        <strong>{props.value}</strong>
      )}
    </div>
  );
}

function AnalyticsSkeletonRows(props: { count: number }) {
  return (
    <div className="analytics-skeleton-rows">
      {Array.from({ length: props.count }, (_, index) => (
        <span key={index} className="analytics-skeleton analytics-skeleton--row" />
      ))}
    </div>
  );
}

function shortAddressInline(address: string) {
  if (address.length < 12) {
    return address;
  }
  return `${address.slice(0, 6)}...${address.slice(-6)}`;
}

function SponsorshipPreviewPanel(props: {
  preview: SponsorshipPreview | null;
  loading: boolean;
  error: string | null;
  providerName: string;
  walletAddress: string | undefined;
}) {
  const { preview, loading, error, providerName, walletAddress } = props;

  if (loading && !preview) {
    return (
      <div className="grant-preview-card" data-loading="true">
        <header className="grant-preview-head">
          <ShieldCheck size={14} />
          <h3>Sponsored grant status</h3>
          <span className="grant-preview-chip pending">checking…</span>
        </header>
        <div className="grant-preview-rows">
          <span className="analytics-skeleton analytics-skeleton--row" />
          <span className="analytics-skeleton analytics-skeleton--row" />
          <span className="analytics-skeleton analytics-skeleton--row" />
        </div>
      </div>
    );
  }

  if (error) {
    return (
      <div className="grant-preview-card denied" data-loading="false">
        <header className="grant-preview-head">
          <ShieldCheck size={14} />
          <h3>Sponsored grant status</h3>
          <span className="grant-preview-chip denied">
            <XCircle size={12} /> unavailable
          </span>
        </header>
        <p className="grant-preview-summary denied">
          Could not fetch grant status: {error}. Try reconnecting wallet or refresh the page.
        </p>
      </div>
    );
  }

  if (!preview) {
    return null;
  }

  const allowed = preview.available;
  const allowLabel = allowed ? "Policy will allow" : "Policy will deny";
  const allowSubtitle = allowed
    ? "A fresh grant will be issued on execute and consumed within the budget cap."
    : previewReasonCopy(preview.decision, preview.reason);

  const walletDisplay = walletAddress ? shortAddressInline(walletAddress) : "No wallet";
  const expiryCopy = preview.grant.expiresInSeconds
    ? `expires in ${formatDuration(preview.grant.expiresInSeconds)}`
    : "expired";
  const restrictionMode = preview.grant.restrictions.mode;
  const restrictionProvider = preview.grant.restrictions.providerId;

  return (
    <div className={allowed ? "grant-preview-card allowed" : "grant-preview-card denied"}>
      <header className="grant-preview-head">
        <ShieldCheck size={14} />
        <h3>Sponsored grant status</h3>
        <span className={allowed ? "grant-preview-chip allowed" : "grant-preview-chip denied"}>
          {allowed ? (
            <>
              <CheckCircle2 size={12} /> {allowLabel}
            </>
          ) : (
            <>
              <XCircle size={12} /> {allowLabel}
            </>
          )}
        </span>
      </header>

      <p className="grant-preview-summary">{allowSubtitle}</p>

      <div className="grant-preview-grid">
        <GrantRow label="Wallet" value={walletDisplay} tone="neutral" />
        <GrantRow
          label="Grant API"
          value={
            preview.sponsorshipEnabled && preview.storageAvailable
              ? "Hypothetical grant · ready"
              : preview.sponsorshipEnabled
                ? "Storage unavailable"
                : "Sponsorship disabled"
          }
          tone="neutral"
        />
        <GrantRow label="Max per grant" value={money(preview.grant.maxAmountUsd)} tone="neutral" />
        <GrantRow
          label="Grant TTL"
          value={
            <span>
              <Clock4 size={11} /> {expiryCopy}
            </span>
          }
          tone={
            preview.grant.expiresInSeconds === 0
              ? "deny"
              : preview.grant.expiresInSeconds < 30
                ? "warn"
                : "neutral"
          }
        />
        <GrantRow label="Provider" value={providerName} tone={allowed ? "neutral" : "warn"} />
        <GrantRow
          label="Restriction"
          value={
            restrictionMode && restrictionProvider
              ? `${restrictionMode}/${restrictionProvider}`
              : restrictionMode
                ? `mode=${restrictionMode}, any provider`
                : restrictionProvider
                  ? `provider=${restrictionProvider}, any mode`
                  : "no policy lock"
          }
          tone="neutral"
        />
        <GrantRow
          label="Request price"
          value={preview.quotedPriceUsd > 0 ? money(preview.quotedPriceUsd) : "—"}
          tone={preview.priceFitsGrant ? "ok" : "deny"}
        />
        <GrantRow
          label="Wallet budget"
          value={`${money(preview.perWalletBudget.spentUsd)} / ${money(preview.perWalletBudget.limitUsd)}`}
          tone={preview.perWalletBudget.remainingUsd <= 0 ? "deny" : "neutral"}
        />
      </div>

      {!allowed ? (
        <p className="grant-preview-actionable">{denyActionableCopy(preview.decision)}</p>
      ) : (
        <p className="grant-preview-actionable ok">
          Ready to execute. Funds will be reserved against the wallet budget before the paid run.
        </p>
      )}
    </div>
  );
}

function GrantRow(props: {
  label: string;
  value: ReactNode;
  tone: "ok" | "warn" | "deny" | "neutral";
}) {
  return (
    <div className={`grant-preview-row tone-${props.tone}`}>
      <span className="grant-preview-label">{props.label}</span>
      <span className="grant-preview-value">{props.value}</span>
    </div>
  );
}

function formatDuration(totalSeconds: number) {
  if (totalSeconds < 60) {
    return `${totalSeconds}s`;
  }
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes < 60) {
    return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`;
  }
  const hours = Math.floor(minutes / 60);
  const rem = minutes % 60;
  return rem > 0 ? `${hours}h ${rem}m` : `${hours}h`;
}

function previewReasonCopy(decision: string, reason: string | undefined) {
  if (reason) {
    return `Policy will deny with ${decision} (${reason}). Adjust the request or grant, then retry.`;
  }
  return `Policy will deny with ${decision}. Adjust the request or grant, then retry.`;
}

function denyActionableCopy(decision: string) {
  switch (decision) {
    case "denied_sponsorship_disabled":
      return "Sponsorship is currently disabled on the API. Contact the operator or switch to wallet payment.";
    case "denied_storage_unavailable":
      return "Sponsorship storage is not reachable right now. Retry shortly or fall back to wallet payment.";
    case "denied_wrong_provider":
      return "This provider is not available for sponsored runs. Pick another provider for this mode or switch to wallet payment.";
    case "denied_price_exceeded":
      return "The selected provider costs more than the grant cap. Pick a cheaper provider or wait for a fresh grant with a higher cap.";
    case "denied_expired":
      return "A grant signal was already issued but is expired. Re-run to mint a new one.";
    case "denied_budget_exceeded":
      return "The daily sponsored budget is exhausted. Try again tomorrow, switch wallets, or fall back to wallet payment.";
    default:
      return "Policy will deny this request. See the reason above and adjust inputs.";
  }
}

const evidenceIconMap: Record<string, ReactNode> = {
  pass: <Check size={10} />,
  warn: <AlertTriangle size={10} />,
  pending: <Clock size={10} />
};

function formatInspectionTimestamp(value: string): string {
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? new Date(parsed).toLocaleString() : "unknown";
}

function formatQuoteBaseUnits(baseUnits: string): string {
  const padded = baseUnits.padStart(QUOTE_AMOUNT_DECIMALS + 1, "0");
  const whole = padded.slice(0, padded.length - QUOTE_AMOUNT_DECIMALS);
  const fraction = padded.slice(padded.length - QUOTE_AMOUNT_DECIMALS);
  return `${whole}.${fraction}`;
}

const quoteDifferenceLabels: Record<QuoteDifference["field"], string> = {
  provider: "Provider",
  network: "Network",
  asset: "Asset",
  amount: "Exact amount"
};

function QuoteReviewPanel(props: {
  differences: QuoteDifference[];
  reviewed: QuoteSnapshot | null;
  refreshed: QuoteSnapshot | null;
  onConfirm: () => void;
  onCancel: () => void;
  isBusy: boolean;
}) {
  const { differences, reviewed, refreshed, onConfirm, onCancel, isBusy } = props;

  return (
    <div className="quote-review-panel" data-testid="quote-review-panel">
      <header className="quote-review-head">
        <AlertTriangle size={14} />
        <h3>Quote changed — review before paying</h3>
      </header>
      <p className="quote-review-copy">
        The refreshed quote differs from the payment details you reviewed. No payment has been
        sent. Confirm the new quote to continue, or cancel and adjust the request.
      </p>
      <ul className="quote-review-list">
        {differences.map((difference) => (
          <li key={difference.field}>
            <span className="quote-review-field">{quoteDifferenceLabels[difference.field]}</span>
            <span className="quote-review-value">
              {difference.field === "amount"
                ? `${formatQuoteBaseUnits(difference.reviewed)} → ${formatQuoteBaseUnits(difference.refreshed)}`
                : `${difference.reviewed} → ${difference.refreshed}`}
            </span>
          </li>
        ))}
      </ul>
      {reviewed && refreshed ? (
        <p className="quote-review-summary">
          Reviewed {reviewed.providerId} on {reviewed.network} for{" "}
          {formatQuoteBaseUnits(reviewed.amountBaseUnits)} {reviewed.asset}. Refreshed{" "}
          {refreshed.providerId} on {refreshed.network} for{" "}
          {formatQuoteBaseUnits(refreshed.amountBaseUnits)} {refreshed.asset}.
        </p>
      ) : null}
      <div className="quote-review-actions">
        <button type="button" className="run-btn" onClick={onConfirm} disabled={isBusy}>
          Confirm refreshed quote &amp; pay
        </button>
        <button type="button" className="ghost-btn" onClick={onCancel} disabled={isBusy}>
          Cancel
        </button>
      </div>
      <p className="quote-review-note">
        Payment is sent only after explicit confirmation. A failed payment is never retried
        automatically.
      </p>
    </div>
  );
}

function ReceiptInspectionPanel(props: { inspection: ReceiptInspection }) {
  const { inspection } = props;
  const summary = inspection.summary;

  return (
    <div
      className={`receipt-inspection-panel receipt-inspection-${inspection.status}`}
      data-testid="receipt-inspection-panel"
    >
      <p className="receipt-inspection-status">{inspection.message}</p>

      {summary ? (
        <>
          <dl className="receipt-inspection-grid">
            <div>
              <dt>Generated</dt>
              <dd>{formatInspectionTimestamp(summary.generatedAt)}</dd>
            </div>
            <div>
              <dt>Payment mode</dt>
              <dd>{receiptBadgeLabel[summary.paymentMode]}</dd>
            </div>
            <div>
              <dt>Evidence status</dt>
              <dd>{summary.evidenceStatus}</dd>
            </div>
            <div>
              <dt>Schema</dt>
              <dd>Valid structure</dd>
            </div>
            <div>
              <dt>Settlement</dt>
              <dd>{summary.settlementConfirmed ? "Confirmed on-chain" : "Not confirmed"}</dd>
            </div>
            <div>
              <dt>Provider</dt>
              <dd>{summary.providerName}</dd>
            </div>
            <div>
              <dt>Quoted price</dt>
              <dd>{money(summary.priceUsd)}</dd>
            </div>
            <div>
              <dt>Network</dt>
              <dd>{summary.network ?? "unknown"}</dd>
            </div>
          </dl>

          {summary.explorerReferences.length > 0 ? (
            <ul className="receipt-inspection-links">
              {summary.explorerReferences.map((reference) => (
                <li key={reference.url}>
                  <a href={reference.url} target="_blank" rel="noreferrer">
                    {reference.label}
                  </a>
                </li>
              ))}
            </ul>
          ) : (
            <p className="receipt-hint">No supported public explorer reference for this receipt.</p>
          )}
        </>
      ) : null}

      {inspection.warnings.length > 0 ? (
        <ul className="receipt-inspection-warnings">
          {inspection.warnings.map((warning) => (
            <li key={warning}>{warning}</li>
          ))}
        </ul>
      ) : null}

      <p className="receipt-hint">
        Inspected locally. No network request, payment, or paid query was made.
      </p>
    </div>
  );
}

function EvidenceRow(props: { item: EvidenceCheckItem }) {
  const { item } = props;
  return (
    <li className="evidence-item">
      <span className={`evidence-icon ${item.status}`}>{evidenceIconMap[item.status]}</span>
      <span className="evidence-label">{item.label}</span>
      {item.detail ? <span className="evidence-detail">{item.detail}</span> : null}
    </li>
  );
}
