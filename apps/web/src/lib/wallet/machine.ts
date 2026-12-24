import { WalletAdapter, WalletState, WalletStatus } from "./types.js";

type Subscriber = (state: WalletState) => void;

/** Strip any signing payload from error text so XDR never lands in state/UI. */
function safeSignErrorMessage(error: unknown, payload: string): string {
  const raw =
    error instanceof Error ? error.message : typeof error === "string" ? error : "Signing failed";
  if (!payload) return raw || "Signing failed";
  return raw.split(payload).join("[redacted]") || "Signing failed";
}

export class WalletSessionMachine {
  private adapter: WalletAdapter | null = null;
  private state: WalletState = { status: "disconnected" };
  private subscribers: Set<Subscriber> = new Set();
  private targetNetworkPassphrase?: string;
  private unwatch: (() => void) | null = null;
  private generation = 0;
  private watcherVersion = 0;
  private refreshPromise: Promise<WalletState> | null = null;

  private readonly onVisibilityChange = () => {
    if (
      typeof document !== "undefined" &&
      document.visibilityState === "visible" &&
      (this.state.status === "connected" || this.state.status === "wrong-network")
    ) {
      void this.reconcile(true).catch(() => undefined);
    }
  };

  constructor(targetNetworkPassphrase?: string) {
    this.targetNetworkPassphrase = targetNetworkPassphrase;
  }

  getState(): WalletState {
    return this.state;
  }

  getAdapter(): WalletAdapter | null {
    return this.adapter;
  }

  /** API payment network passphrase the machine was configured with. */
  getTargetNetworkPassphrase(): string | undefined {
    return this.targetNetworkPassphrase;
  }

  subscribe(callback: Subscriber): () => void {
    this.subscribers.add(callback);
    callback(this.state);
    return () => this.subscribers.delete(callback);
  }

  private setState(newState: Partial<WalletState>) {
    this.state = { ...this.state, ...newState };
    for (const sub of this.subscribers) {
      sub(this.state);
    }
  }

  private replaceState(newState: WalletState) {
    this.state = newState;
    for (const sub of this.subscribers) {
      sub(this.state);
    }
  }

  private stateForAdapter(adapter: WalletAdapter, newState: WalletState): WalletState {
    if (
      newState.status === "connected" &&
      (!adapter.capabilities.canSignTransaction || !adapter.capabilities.canSignAuthEntry)
    ) {
      return {
        status: "unsupported",
        error: "Wallet does not support required Stellar x402 signing capabilities"
      };
    }
    return newState;
  }

  private startWatching(adapter: WalletAdapter) {
    this.stopWatching();
    const watcherVersion = this.watcherVersion;
    this.unwatch = adapter.watchChanges((newState) => {
      if (this.adapter !== adapter || this.watcherVersion !== watcherVersion) {
        return;
      }
      this.generation += 1;
      this.replaceState(this.stateForAdapter(adapter, newState));
    }, this.targetNetworkPassphrase);
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", this.onVisibilityChange);
    }
  }

  private stopWatching() {
    this.watcherVersion += 1;
    this.unwatch?.();
    this.unwatch = null;
    if (typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", this.onVisibilityChange);
    }
  }

  private reconcile(showReconnectingState = false): Promise<WalletState> {
    const adapter = this.adapter;
    if (!adapter) {
      return Promise.resolve(this.state);
    }
    if (this.refreshPromise) {
      return this.refreshPromise;
    }

    const generation = this.generation;
    if (showReconnectingState) {
      this.replaceState({ status: "reconnecting" });
    }

    const refreshPromise = adapter
      .checkState(this.targetNetworkPassphrase)
      .then((newState) => {
        if (this.adapter !== adapter || this.generation !== generation) {
          return this.state;
        }
        const freshState = this.stateForAdapter(adapter, newState);
        this.replaceState(freshState);
        return freshState;
      })
      .catch((error: unknown) => {
        if (this.adapter === adapter && this.generation === generation) {
          this.replaceState({
            status: "disconnected",
            error: error instanceof Error ? error.message : "Wallet refresh failed"
          });
        }
        throw error;
      })
      .finally(() => {
        if (this.refreshPromise === refreshPromise) {
          this.refreshPromise = null;
        }
      });
    this.refreshPromise = refreshPromise;
    return refreshPromise;
  }

  setAdapter(adapter: WalletAdapter) {
    const previousAdapter = this.adapter;
    this.generation += 1;
    this.refreshPromise = null;
    this.stopWatching();
    this.adapter = adapter;
    this.replaceState({ status: "disconnected" });
    if (previousAdapter && previousAdapter !== adapter) {
      void previousAdapter.disconnect().catch((error: unknown) => {
        if (this.adapter === adapter) {
          this.setState({
            error: error instanceof Error ? error.message : "Wallet cleanup failed"
          });
        }
      });
    }

    // Test capabilities early if needed, though they are static on the adapter
    if (!adapter.capabilities.canSignTransaction || !adapter.capabilities.canSignAuthEntry) {
      this.replaceState({
        status: "unsupported",
        error: "Wallet does not support required Stellar x402 signing capabilities"
      });
      return;
    }

    this.startWatching(adapter);

    // Initial check
    void this.reconcile().catch(() => undefined);
  }

  async connect() {
    if (!this.adapter) throw new Error("No adapter set");
    if (this.state.status === "connecting" || this.state.status === "signing") return;

    const adapter = this.adapter;
    const generation = ++this.generation;
    this.refreshPromise = null;
    this.stopWatching();
    this.replaceState({ status: "connecting" });

    try {
      const result = await adapter.connect(this.targetNetworkPassphrase);
      if (this.adapter === adapter && this.generation === generation) {
        const connectedState = this.stateForAdapter(adapter, result);
        this.replaceState(connectedState);
        if (connectedState.status === "connected" || connectedState.status === "wrong-network") {
          this.startWatching(adapter);
        }
      }
    } catch (error: unknown) {
      if (this.adapter === adapter && this.generation === generation) {
        this.replaceState({
          status: "disconnected",
          error: error instanceof Error ? error.message : "Wallet connection failed"
        });
      }
    }
  }

  async disconnect() {
    const adapter = this.adapter;
    this.generation += 1;
    this.refreshPromise = null;
    this.stopWatching();
    this.replaceState({ status: "disconnected" });
    await adapter?.disconnect();
  }

  /**
   * Re-read wallet network and refuse signing unless it matches the API config.
   * Call immediately before opening a Freighter signature request.
   */
  private async assertNetworkMatchesApiConfig(
    opts?: {
      networkPassphrase?: string;
    },
    expectedAddress?: string
  ): Promise<void> {
    const adapter = this.adapter;
    if (!adapter) throw new Error("No adapter set");
    const generation = this.generation;

    const expected = this.targetNetworkPassphrase ?? opts?.networkPassphrase;

    if (
      opts?.networkPassphrase &&
      this.targetNetworkPassphrase &&
      opts.networkPassphrase !== this.targetNetworkPassphrase
    ) {
      const error = "Signing network does not match API network config";
      this.setState({
        status: "wrong-network",
        address: this.state.address,
        network: this.state.network,
        error
      });
      throw new Error(error);
    }

    // Fresh check — covers a network switch between click and sign.
    const fresh = await this.reconcile();
    if (
      this.adapter !== adapter ||
      this.generation !== generation ||
      fresh.status !== this.state.status
    ) {
      throw new Error("Wallet connection changed during refresh");
    }

    if (fresh.status === "wrong-network") {
      throw new Error(fresh.error ?? "Wallet is on the wrong network");
    }

    if (fresh.status !== "connected") {
      throw new Error(fresh.error ?? "Wallet not connected");
    }

    if (expectedAddress && fresh.address !== expectedAddress) {
      throw new Error("Wallet account changed during refresh");
    }

    if (expected && fresh.network && fresh.network !== expected) {
      const error = `Wrong network. Expected ${expected}`;
      this.setState({
        status: "wrong-network",
        address: fresh.address,
        network: fresh.network,
        error
      });
      throw new Error(error);
    }
  }

  async signTransaction(xdr: string, opts?: { networkPassphrase?: string }) {
    const adapter = this.adapter;
    if (!adapter) throw new Error("No adapter set");
    const expectedAddress = this.state.status === "connected" ? this.state.address : undefined;
    if (!expectedAddress) throw new Error("Wallet not connected");

    await this.assertNetworkMatchesApiConfig(opts, expectedAddress);
    if (
      this.adapter !== adapter ||
      this.state.status !== "connected" ||
      this.state.address !== expectedAddress
    ) {
      throw new Error("Wallet not connected");
    }

    const prevState: WalletStatus = "connected";
    const generation = this.generation;
    this.setState({ status: "signing", error: undefined });

    try {
      const signOpts = {
        ...opts,
        networkPassphrase: opts?.networkPassphrase ?? this.targetNetworkPassphrase
      };
      const result = await adapter.signTransaction(xdr, signOpts);
      if (
        this.adapter !== adapter ||
        this.generation !== generation ||
        this.state.address !== expectedAddress ||
        result.signerAddress !== expectedAddress
      ) {
        throw new Error("Wallet account or network changed while signing");
      }
      this.setState({ status: prevState });
      return result;
    } catch (e: unknown) {
      const message = safeSignErrorMessage(e, xdr);
      const isReject = message.toLowerCase().includes("reject");
      if (this.adapter === adapter && this.generation === generation) {
        this.setState({ status: isReject ? "rejected" : prevState, error: message });
      }
      throw new Error(message);
    }
  }

  async signAuthEntry(xdr: string, opts?: { networkPassphrase?: string }) {
    const adapter = this.adapter;
    if (!adapter) throw new Error("No adapter set");
    const expectedAddress = this.state.status === "connected" ? this.state.address : undefined;
    if (!expectedAddress) throw new Error("Wallet not connected");

    await this.assertNetworkMatchesApiConfig(opts, expectedAddress);
    if (
      this.adapter !== adapter ||
      this.state.status !== "connected" ||
      this.state.address !== expectedAddress
    ) {
      throw new Error("Wallet not connected");
    }

    const prevState: WalletStatus = "connected";
    const generation = this.generation;
    this.setState({ status: "signing", error: undefined });

    try {
      const signOpts = {
        ...opts,
        networkPassphrase: opts?.networkPassphrase ?? this.targetNetworkPassphrase
      };
      const result = await adapter.signAuthEntry(xdr, signOpts);
      if (
        this.adapter !== adapter ||
        this.generation !== generation ||
        this.state.address !== expectedAddress ||
        result.signerAddress !== expectedAddress
      ) {
        throw new Error("Wallet account or network changed while signing");
      }
      this.setState({ status: prevState });
      return result;
    } catch (e: unknown) {
      const message = safeSignErrorMessage(e, xdr);
      const isReject = message.toLowerCase().includes("reject");
      if (this.adapter === adapter && this.generation === generation) {
        this.setState({ status: isReject ? "rejected" : prevState, error: message });
      }
      throw new Error(message);
    }
  }
}
