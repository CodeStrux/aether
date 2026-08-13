import {
  ChannelPool,
  type ChannelHealthReader,
  type ChannelLease,
  type ChannelSigner,
} from "./channels.js";
import { x402Facilitator } from "@x402/core/facilitator";
import { createEd25519Signer } from "@x402/stellar";
import { ExactStellarScheme } from "@x402/stellar/exact/facilitator";
import { Networks } from "@stellar/stellar-sdk";
import { NETWORKS, parseUnits } from "x402-stellar-kit";
import { REASON, reason as normalizeRejectionReason } from "./reasons.js";
import { withRpcSubmissionObserver } from "./submission-observer.js";
import type {
  ChainTransactionStatus,
  SettlementExecutionContext,
  SubmissionEvidence,
} from "./idempotency.js";
import {
  bindingFailureForSettle,
  createKitBindingDependencies,
  verifyWithBinding,
  type BindingHookDependencies,
  type VerifyResponse,
} from "./hooks.js";

export type StellarNetwork = "stellar:testnet" | "stellar:pubnet";

export interface UpstreamScheme {
  verify(payload: unknown, requirements: unknown): Promise<VerifyResponse>;
  settle(payload: unknown, requirements: unknown): Promise<UpstreamSettleResponse>;
}

export interface UpstreamSettleResponse {
  success: boolean;
  network?: string;
  transaction?: string;
  payer?: string;
  errorReason?: string;
  [key: string]: unknown;
}

export type SettlementContext = SettlementExecutionContext;

export interface SupportedKindsResponse {
  kinds: Array<{
    x402Version: 2;
    scheme: "exact";
    network: StellarNetwork;
    extra: { areFeesSponsored: true };
  }>;
  signers: Record<"stellar:*", string[]>;
}

export interface NetworkEngineOptions<TSigner extends ChannelSigner = ChannelSigner> {
  /** Exact concrete CAIP-2 network; wildcard registration is deliberately forbidden. */
  network: StellarNetwork;
  /** Supply already-constructed signers in tests or in an external key-custody integration. */
  channelSigners?: readonly TSigner[];
  feeSigner?: TSigner;
  /** Creates an upstream ExactStellarScheme for these exact selected channel signers. */
  schemeFactory: (signers: readonly TSigner[], feeSigner?: TSigner) => UpstreamScheme;
  healthReader: ChannelHealthReader;
  binding?: BindingHookDependencies;
  /** There is intentionally no key store in this engine. */
  requireApiKey?: boolean;
  /** Turns untrusted library reasons into the local rejection taxonomy. */
  reasonNormalizer?: (reason: unknown) => string;
  rpcClient?: RpcClient;
  horizonClient?: HorizonClient;
  quarantinePollMs?: number;
}

export interface StellarNetworkEngineOptions {
  network: StellarNetwork;
  channelSecrets: readonly string[];
  feeSecret?: string;
  rpcUrl: string;
  horizonUrl: string;
  requireApiKey?: boolean;
  reasonNormalizer?: (reason: unknown) => string;
  binding?: BindingHookDependencies;
  kitBindingMode?: "off" | "observe" | "enforce";
  fetchLike?: typeof fetch;
}

class SubmissionPersistenceError extends Error {
  constructor() {
    super("Settlement submission evidence could not be persisted");
    this.name = "SubmissionPersistenceError";
  }
}

/** A small, instance-owned Horizon reader used both by health and binding setup. */
export class HorizonClient implements ChannelHealthReader {
  constructor(
    readonly baseUrl: string,
    private readonly fetchLike: typeof fetch = fetch,
  ) {}

  async fetchSequence(address: string): Promise<string> {
    const account = await this.account(address);
    if (typeof account.sequence !== "string") throw new Error("horizon sequence missing");
    return account.sequence;
  }

  async fetchNativeBalance(address: string): Promise<string> {
    const account = await this.account(address);
    const balances = Array.isArray(account.balances) ? account.balances : [];
    const native = balances.find((balance) =>
      balance !== null && typeof balance === "object" && (balance as Record<string, unknown>).asset_type === "native",
    ) as Record<string, unknown> | undefined;
    if (!native || typeof native.balance !== "string") throw new Error("horizon native balance missing");
    return native.balance;
  }

  async availableAssetBalance(
    address: string,
    code: string,
    issuer: string,
  ): Promise<bigint> {
    const account = await this.account(address);
    const balances = Array.isArray(account.balances) ? account.balances : [];
    const balance = balances.find((candidate) =>
      candidate !== null &&
      typeof candidate === "object" &&
      (candidate as Record<string, unknown>).asset_code === code &&
      (candidate as Record<string, unknown>).asset_issuer === issuer,
    ) as Record<string, unknown> | undefined;
    if (!balance) return 0n;
    const total = typeof balance.balance === "string" ? balance.balance : undefined;
    const selling = typeof balance.selling_liabilities === "string"
      ? balance.selling_liabilities
      : "0";
    if (!total) throw new Error("horizon asset balance missing");
    return parseUnits(total) - parseUnits(selling);
  }

  async latestLedgers(): Promise<{ history: number; core: number }> {
    const response = await this.fetchLike(new URL("", withTrailingSlash(this.baseUrl)), {
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) throw new Error("horizon root unavailable");
    const body = await response.json() as {
      history_latest_ledger?: unknown;
      core_latest_ledger?: unknown;
    };
    if (
      !Number.isInteger(body.history_latest_ledger) ||
      !Number.isInteger(body.core_latest_ledger) ||
      (body.history_latest_ledger as number) < 0 ||
      (body.core_latest_ledger as number) < 0
    ) throw new Error("horizon ledger malformed");
    return {
      history: body.history_latest_ledger as number,
      core: body.core_latest_ledger as number,
    };
  }

  private async account(address: string): Promise<Record<string, unknown>> {
    const response = await this.fetchLike(
      new URL(`accounts/${encodeURIComponent(address)}`, withTrailingSlash(this.baseUrl)),
      { redirect: "error", signal: AbortSignal.timeout(10_000) },
    );
    if (!response.ok) throw new Error("horizon account unavailable");
    const body = await response.json();
    if (body === null || typeof body !== "object" || Array.isArray(body)) throw new Error("horizon account malformed");
    return body as Record<string, unknown>;
  }
}

/** Instance-owned RPC reader for consumers that need a trusted latest-ledger probe. */
export class RpcClient {
  constructor(
    readonly url: string,
    private readonly fetchLike: typeof fetch = fetch,
  ) {}

  async latestLedger(): Promise<number> {
    const response = await this.fetchLike(this.url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: "facilitator-health", method: "getLatestLedger" }),
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) throw new Error("rpc latest ledger unavailable");
    const result = await response.json() as { result?: { sequence?: unknown } };
    if (typeof result.result?.sequence !== "number") throw new Error("rpc latest ledger malformed");
    return result.result.sequence;
  }

  async transactionStatus(evidence: SubmissionEvidence): Promise<ChainTransactionStatus> {
    try {
      const response = await this.fetchLike(this.url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "facilitator-idempotency",
          method: "getTransaction",
          params: { hash: evidence.hash },
        }),
        redirect: "error",
        signal: AbortSignal.timeout(10_000),
      });
      if (!response.ok) return "indeterminate";
      const body = await response.json() as {
        result?: {
          status?: unknown;
          latestLedgerCloseTime?: unknown;
          oldestLedgerCloseTime?: unknown;
        };
      };
      if (body.result?.status === "SUCCESS") return "success";
      if (body.result?.status === "FAILED") return "failed";
      if (body.result?.status === "NOT_FOUND") {
        const latestCloseMs = rpcCloseTimeMs(body.result.latestLedgerCloseTime);
        const oldestCloseMs = rpcCloseTimeMs(body.result.oldestLedgerCloseTime);
        if (
          evidence.expiresAtMs !== null &&
          latestCloseMs !== undefined &&
          oldestCloseMs !== undefined &&
          latestCloseMs > evidence.expiresAtMs &&
          oldestCloseMs <= evidence.submittedAtMs
        ) return "absent";
      }
      return "indeterminate";
    } catch {
      return "indeterminate";
    }
  }
}

function rpcCloseTimeMs(value: unknown): number | undefined {
  const numeric = typeof value === "number"
    ? value
    : typeof value === "string" && /^\d+$/u.test(value)
      ? Number(value)
      : Number.NaN;
  const milliseconds = numeric * 1_000;
  return Number.isSafeInteger(milliseconds) && milliseconds >= 0
    ? milliseconds
    : undefined;
}

/**
 * Concrete production constructor. `createEd25519Signer` is called per secret
 * with the exact CAIP-2 network, and each settlement gets a fresh upstream
 * scheme bound to its leased channel before any upstream sequence fetch.
 */
export function createStellarNetworkEngine(options: StellarNetworkEngineOptions): NetworkEngine<ReturnType<typeof createEd25519Signer>> {
  const {
    network,
    channelSecrets,
    feeSecret,
    rpcUrl,
    horizonUrl,
    requireApiKey,
    reasonNormalizer,
    binding,
    kitBindingMode,
    fetchLike,
  } = options;
  const horizon = new HorizonClient(horizonUrl, fetchLike);
  const rpc = new RpcClient(rpcUrl, fetchLike);
  // Convert secrets to closure-backed signer functions before constructing
  // the long-lived engine. Raw S-keys are never retained in engine state.
  const channelSigners = channelSecrets.map((secret) =>
    createEd25519Signer(secret, network));
  const feeSigner = feeSecret
    ? createEd25519Signer(feeSecret, network)
    : undefined;
  return new NetworkEngine({
    network,
    channelSigners,
    feeSigner,
    healthReader: horizon,
    requireApiKey,
    reasonNormalizer,
    binding: binding ?? (kitBindingMode
      ? createKitBindingDependencies({
          mode: kitBindingMode,
          horizonUrl,
          rpcUrl: rpc.url,
          logger: (event) => console.warn(JSON.stringify({ ...event, network })),
          fetchLike,
        })
      : undefined),
    horizonClient: horizon,
    rpcClient: rpc,
    schemeFactory: (signers, feeBumpSigner) => {
      // The upstream verifier's unsafe-source/auth checks use its normal
      // signer set. Include a distinct fee-bump key there too, while the
      // selector below still guarantees that only the leased channel is used
      // as the inner transaction source.
      const safetySigners = [...signers];
      if (feeBumpSigner && !safetySigners.some(({ address }) => address === feeBumpSigner.address)) {
        safetySigners.push(feeBumpSigner);
      }
      const scheme = new ExactStellarScheme(safetySigners, {
        rpcConfig: { url: rpcUrl },
        feeBumpSigner,
        // A settlement puts the leased signer first while retaining every
        // channel in the scheme's unsafe-source checks.
        selectSigner: (addresses) => addresses[0]!,
      });
      return new x402Facilitator()
        .register(network, scheme) as unknown as UpstreamScheme;
    },
  });
}

const authFailure = REASON.AUTHENTICATION_NOT_CONFIGURED;

/**
 * A per-network Stellar facilitator engine. It owns no global state: its pool,
 * upstream schemes, RPC/Horizon health reader and key-derived signers belong
 * only to this instance.
 */
export class NetworkEngine<TSigner extends ChannelSigner = ChannelSigner> {
  readonly network: StellarNetwork;
  readonly pool: ChannelPool<TSigner>;
  readonly rpc?: RpcClient;
  readonly horizon?: HorizonClient;
  readonly #channelSigners: readonly TSigner[];
  readonly #feeSigner?: TSigner;
  readonly #verifyScheme: UpstreamScheme;
  readonly #schemeFactory: NetworkEngineOptions<TSigner>["schemeFactory"];
  readonly #healthReader: ChannelHealthReader;
  readonly #binding?: BindingHookDependencies;
  readonly #requireApiKey: boolean;
  readonly #reasonNormalizer?: (reason: unknown) => string;
  readonly #quarantinePollMs: number;

  constructor(options: NetworkEngineOptions<TSigner>) {
    this.network = options.network;
    this.rpc = options.rpcClient;
    this.horizon = options.horizonClient;
    if (!options.channelSigners?.length) throw new Error("at least one channel signer is required");
    this.#channelSigners = options.channelSigners;
    this.#feeSigner = options.feeSigner;
    this.#schemeFactory = options.schemeFactory;
    this.#healthReader = options.healthReader;
    this.#binding = options.binding;
    this.#requireApiKey = options.requireApiKey === true;
    this.#reasonNormalizer = options.reasonNormalizer;
    this.#quarantinePollMs = options.quarantinePollMs ?? 1_000;
    this.pool = new ChannelPool(this.#channelSigners);
    // Verification never leases a settlement channel, so this multi-signer
    // scheme is safe and has no sequence-number consequence.
    this.#verifyScheme = this.#schemeFactory(this.#channelSigners, this.#feeSigner);
  }

  toJSON(): Readonly<{ network: StellarNetwork }> {
    return { network: this.network };
  }

  [Symbol.for("nodejs.util.inspect.custom")](): string {
    return `NetworkEngine(${this.network})`;
  }

  async verify(payload: unknown, requirements: unknown): Promise<VerifyResponse> {
    if (this.authenticationUnavailable()) {
      return { isValid: false, invalidReason: authFailure };
    }
    const runUpstream = () => this.pool.verify(() => this.#verifyScheme.verify(payload, requirements));
    try {
      const result = this.#binding
        ? await verifyWithBinding(runUpstream, asRecord(payload), asRecord(requirements), this.#binding)
        : await runUpstream();
      return this.classifyInsufficientFunds(
        this.normalizeVerify(result),
        requirements,
      );
    } catch (error) {
      return { isValid: false, invalidReason: this.normalizeReason(error, "verification") };
    }
  }

  async settle(
    payload: unknown,
    requirements: unknown,
    context?: SettlementContext,
  ): Promise<UpstreamSettleResponse> {
    const network = this.networkOf(requirements, payload);
    if (this.authenticationUnavailable()) return this.settleFailure(network, authFailure);

    if (this.#binding) {
      const bindingFailure = await bindingFailureForSettle(
        asRecord(payload),
        asRecord(requirements),
        this.#binding,
      );
      if (bindingFailure) return bindingFailure;
    }

    let lease: ChannelLease<TSigner> | undefined;
    let evidence: SubmissionEvidence | undefined;
    let terminal: "success" | "failed" | "rejected" | undefined;
    try {
      // Lease before creating/calling the selected upstream scheme. This covers
      // its own verification, account/sequence fetch and terminal submission.
      lease = await this.pool.lease();
      const signer = lease.signer;
      const otherSigners = this.#channelSigners.filter((candidate) => candidate.address !== signer.address);
      const submit = () => this.#schemeFactory([signer, ...otherSigners], this.#feeSigner)
        .settle(payload, requirements);
      const result = context && this.rpc
        ? await withRpcSubmissionObserver(
            this.rpc.url,
            this.network === "stellar:testnet" ? Networks.TESTNET : Networks.PUBLIC,
            {
              recordSubmitted: async (submitted) => {
                if (submitted.source !== signer.address) {
                  throw new Error("Submitted transaction source does not match the channel lease");
                }
                evidence = submitted;
                try {
                  await context.recordSubmitted(submitted);
                } catch {
                  // The observer has not forwarded any transaction bytes yet;
                  // failure to durably record evidence is a proven local
                  // rejection, not an ambiguous network submission.
                  terminal = "rejected";
                  context.recordTerminal("rejected");
                  throw new SubmissionPersistenceError();
                }
              },
              recordTerminal: (status) => {
                terminal = status;
                context.recordTerminal(status);
              },
            },
            submit,
          )
        : await submit();
      const normalized = this.normalizeSettle(result, network);
      if (context && evidence && terminal === undefined && normalized.success !== true) {
        this.#startQuarantine(lease, evidence, context.reconcileSubmitted);
        lease = undefined;
      }
      return normalized;
    } catch (error) {
      if (context && lease && evidence && terminal === undefined) {
        this.#startQuarantine(lease, evidence, context.reconcileSubmitted);
        lease = undefined;
      }
      if (error instanceof SubmissionPersistenceError) throw error;
      return this.settleFailure(network, this.normalizeReason(error, "settlement"));
    } finally {
      lease?.release();
    }
  }

  /** Rehydrate a channel quarantine from durable startup state. */
  recoverSubmission(
    evidence: SubmissionEvidence,
    reconcile: (status: Exclude<ChainTransactionStatus, "indeterminate">) => Promise<void>,
  ): boolean {
    const lease = this.pool.leaseFor(evidence.source);
    if (!lease) return false;
    this.#startQuarantine(lease, evidence, reconcile);
    return true;
  }

  supportedKinds(): SupportedKindsResponse | { error: typeof authFailure } {
    if (this.authenticationUnavailable()) return { error: authFailure };
    const signers = this.#channelSigners.map((signer) => signer.address);
    if (this.#feeSigner && !signers.includes(this.#feeSigner.address)) signers.push(this.#feeSigner.address);
    return {
      kinds: [{ x402Version: 2, scheme: "exact", network: this.network, extra: { areFeesSponsored: true } }],
      signers: { "stellar:*": signers },
    };
  }

  async health() {
    const channelsPromise = this.pool.health(this.#healthReader);
    const rpcPromise = this.rpc?.latestLedger();
    const horizonPromise = this.horizon?.latestLedgers();
    const [channels, rpcResult, horizonResult] = await Promise.all([
      channelsPromise,
      rpcPromise
        ? rpcPromise.then((ledger) => ({ ok: true as const, ledger })).catch(() => ({ ok: false as const }))
        : Promise.resolve({ ok: false as const }),
      horizonPromise
        ? horizonPromise.then((ledgers) => ({ ok: true as const, ledgers })).catch(() => ({ ok: false as const }))
        : Promise.resolve({ ok: false as const }),
    ]);
    const ledgerDrift = rpcResult.ok && horizonResult.ok
      ? Math.max(
          Math.abs(rpcResult.ledger - horizonResult.ledgers.history),
          Math.abs(rpcResult.ledger - horizonResult.ledgers.core),
          Math.abs(horizonResult.ledgers.history - horizonResult.ledgers.core),
        )
      : null;
    return {
      rpc: rpcResult.ok ? "ok" as const : "error" as const,
      horizon: horizonResult.ok ? "ok" as const : "error" as const,
      ledgerDrift,
      channels,
    };
  }

  private authenticationUnavailable(): boolean {
    return this.#requireApiKey;
  }

  #startQuarantine(
    lease: ChannelLease<TSigner>,
    evidence: SubmissionEvidence,
    reconcile: (status: Exclude<ChainTransactionStatus, "indeterminate">) => Promise<void>,
  ): void {
    const rpc = this.rpc;
    if (!rpc) {
      // Production submission observation is enabled only alongside an RPC
      // client. Keep the defensive branch fail-closed if that invariant drifts.
      return;
    }
    void (async () => {
      for (;;) {
        await delay(this.#quarantinePollMs);
        try {
          const status = await rpc.transactionStatus(evidence);
          if (status === "indeterminate") continue;
          await reconcile(status);
          lease.release();
          return;
        } catch {
          console.error(JSON.stringify({
            event: "settlement_reconciliation_failed",
            network: this.network,
            transaction: evidence.hash,
          }));
          // A reconciliation/storage fault is not proof that the transaction
          // is terminal. Keep retrying with the sequence-number lease held.
        }
      }
    })();
  }

  private normalizeVerify(result: VerifyResponse): VerifyResponse {
    if (result.isValid) return result;
    return { ...result, invalidReason: this.normalizeReason(result.invalidReason, "verification") };
  }

  private async classifyInsufficientFunds(
    result: VerifyResponse,
    requirements: unknown,
  ): Promise<VerifyResponse> {
    if (
      result.isValid ||
      result.invalidReason !== REASON.INVALID_EXACT_STELLAR_PAYLOAD_SIMULATION_FAILED ||
      typeof result.payer !== "string" ||
      !this.horizon
    ) return result;

    const requirement = asRecord(requirements);
    const network = this.network === "stellar:testnet" ? NETWORKS.testnet : NETWORKS.pubnet;
    if (
      requirement.asset !== network.usdcContract ||
      typeof requirement.amount !== "string" ||
      !/^\d+$/u.test(requirement.amount)
    ) return result;
    try {
      const available = await this.horizon.availableAssetBalance(
        result.payer,
        "USDC",
        network.usdcIssuer,
      );
      return available < BigInt(requirement.amount)
        ? { ...result, invalidReason: REASON.INSUFFICIENT_FUNDS }
        : result;
    } catch {
      return result;
    }
  }

  private normalizeSettle(result: UpstreamSettleResponse, network: string): UpstreamSettleResponse {
    if (result.success) return result;
    return { ...result, network: result.network ?? network, transaction: result.transaction ?? "", errorReason: this.normalizeReason(result.errorReason, "settlement") };
  }

  private normalizeReason(reason: unknown, phase: "verification" | "settlement"): string {
    const candidate = this.#reasonNormalizer?.(reason) ?? reason;
    return normalizeRejectionReason(candidate, phase);
  }

  private networkOf(requirements: unknown, payload: unknown): string {
    const requirementsNetwork = asRecord(requirements).network;
    if (typeof requirementsNetwork === "string") return requirementsNetwork;
    const acceptedNetwork = asRecord(asRecord(payload).accepted).network;
    return typeof acceptedNetwork === "string" ? acceptedNetwork : this.network;
  }

  private settleFailure(network: string, errorReason: string): UpstreamSettleResponse {
    return { success: false, network, transaction: "", errorReason };
  }
}

const asRecord = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};

const withTrailingSlash = (url: string): string => url.endsWith("/") ? url : `${url}/`;
const delay = (milliseconds: number) => new Promise<void>((resolve) => {
  const timer = setTimeout(resolve, milliseconds);
  timer.unref();
});
