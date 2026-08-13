import {
  ChannelPool,
  type ChannelHealthReader,
  type ChannelLease,
  type ChannelSigner,
} from "./channels.js";
import { x402Facilitator } from "@x402/core/facilitator";
import { createEd25519Signer } from "@x402/stellar";
import { ExactStellarScheme } from "@x402/stellar/exact/facilitator";
import {
  Address,
  Asset,
  BASE_FEE,
  Contract,
  Networks,
  TransactionBuilder,
  scValToNative,
} from "@stellar/stellar-sdk";
import { Api, Server as StellarRpcServer } from "@stellar/stellar-sdk/rpc";
import {
  UptoStellarFacilitator,
  type UptoHorizon,
  type UptoRpc,
  type UptoSettlementContext,
  type UptoSettlementResponse,
  type UptoVerifyResponse,
} from "@codestrux/upto-stellar";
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

const networkPassphrase = (network: StellarNetwork): string =>
  network === "stellar:testnet" ? Networks.TESTNET : Networks.PUBLIC;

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

export interface UptoScheme {
  verify(
    payload: unknown,
    requirements: unknown,
    options?: Readonly<{ phase?: "verify" | "settle"; approved?: boolean }>,
  ): Promise<UptoVerifyResponse>;
  settle(
    payload: unknown,
    requirements: unknown,
    context: UptoSettlementContext,
  ): Promise<UptoSettlementResponse>;
}

export type SettlementContext = SettlementExecutionContext;

export interface SupportedKindsResponse {
  kinds: Array<{
    x402Version: 2;
    scheme: "exact" | "upto";
    network: StellarNetwork;
    extra: {
      areFeesSponsored: true;
      upto?: { mode: "allowance"; spender: string };
    };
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
  upto?: Readonly<{ signer: ChannelSigner; scheme: UptoScheme }>;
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
  uptoSpenderSecret?: string;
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

  /** Resolve a classic trustline by its deterministic SAC contract id. */
  async assetPosition(
    address: string,
    sac: string,
    network: StellarNetwork,
  ): Promise<Awaited<ReturnType<UptoHorizon["assetPosition"]>>> {
    const account = await this.account(address);
    const balances = Array.isArray(account.balances) ? account.balances : [];
    const selected = balances.find((candidate) => {
      if (candidate === null || typeof candidate !== "object" || Array.isArray(candidate)) return false;
      const balance = candidate as Record<string, unknown>;
      let classic: Asset;
      if (balance.asset_type === "native") {
        classic = Asset.native();
      } else if (typeof balance.asset_code === "string" && typeof balance.asset_issuer === "string") {
        classic = new Asset(balance.asset_code, balance.asset_issuer);
      } else {
        return false;
      }
      return classic.contractId(networkPassphrase(network)) === sac;
    }) as Record<string, unknown> | undefined;
    if (!selected || typeof selected.balance !== "string") {
      return { trustline: false, available: 0n, receivingCapacity: 0n };
    }
    const native = selected.asset_type === "native";
    const authorized = native || selected.is_authorized === true;
    const balance = parseUnits(selected.balance);
    const selling = typeof selected.selling_liabilities === "string"
      ? parseUnits(selected.selling_liabilities)
      : 0n;
    const available = balance > selling ? balance - selling : 0n;
    if (native) {
      return {
        trustline: true,
        available,
        receivingCapacity: (1n << 127n) - 1n,
      };
    }
    if (typeof selected.limit !== "string") throw new Error("horizon trustline limit missing");
    const limit = parseUnits(selected.limit);
    const buying = typeof selected.buying_liabilities === "string"
      ? parseUnits(selected.buying_liabilities)
      : 0n;
    const used = balance + buying;
    return {
      trustline: authorized,
      available: authorized ? available : 0n,
      receivingCapacity: authorized && limit > used ? limit - used : 0n,
    };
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

/** SDK-backed Soroban dependency surface for allowance verification and settlement. */
export class StellarUptoRpc implements UptoRpc {
  readonly #server: StellarRpcServer;

  constructor(
    rpcUrl: string,
    readonly network: StellarNetwork,
    readonly spender: string,
  ) {
    this.#server = new StellarRpcServer(rpcUrl, {
      allowHttp: new URL(rpcUrl).protocol === "http:",
      timeout: 60_000,
    });
  }

  getLatestLedger() {
    return this.#server.getLatestLedger();
  }

  getAccount(address: string) {
    return this.#server.getAccount(address);
  }

  simulateTransaction(transaction: Parameters<UptoRpc["simulateTransaction"]>[0]) {
    return this.#server.simulateTransaction(transaction);
  }

  sendTransaction(transaction: Parameters<UptoRpc["sendTransaction"]>[0]) {
    return this.#server.sendTransaction(transaction);
  }

  getTransaction(hash: string) {
    return this.#server.getTransaction(hash);
  }

  async allowance(asset: string, payer: string, spender: string): Promise<bigint> {
    if (spender !== this.spender) throw new Error("unexpected allowance spender");
    const source = await this.#server.getAccount(this.spender);
    const transaction = new TransactionBuilder(source, {
      fee: BASE_FEE,
      networkPassphrase: networkPassphrase(this.network),
    })
      .addOperation(new Contract(asset).call(
        "allowance",
        Address.fromString(payer).toScVal(),
        Address.fromString(spender).toScVal(),
      ))
      .setTimeout(30)
      .build();
    const simulation = await this.#server.simulateTransaction(transaction);
    if (!Api.isSimulationSuccess(simulation) || !simulation.result) {
      throw new Error("allowance simulation failed");
    }
    const native = scValToNative(simulation.result.retval) as unknown;
    const allowance = typeof native === "bigint"
      ? native
      : typeof native === "number" && Number.isSafeInteger(native)
        ? BigInt(native)
        : undefined;
    if (allowance === undefined || allowance < 0n) throw new Error("allowance result malformed");
    return allowance;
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
    uptoSpenderSecret,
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
  const uptoSigner = uptoSpenderSecret
    ? createEd25519Signer(uptoSpenderSecret, network)
    : undefined;
  const uptoRpc = uptoSigner
    ? new StellarUptoRpc(rpcUrl, network, uptoSigner.address)
    : undefined;
  const uptoScheme = uptoSigner && uptoRpc
    ? new UptoStellarFacilitator({
        network,
        spender: uptoSigner,
        feeSigner,
        rpc: uptoRpc,
        horizon: {
          latestLedger: async () => {
            const { history, core } = await horizon.latestLedgers();
            return Math.min(history, core);
          },
          assetPosition: (address, sac) => horizon.assetPosition(address, sac, network),
        },
        facilitatorAddresses: channelSigners.map(({ address }) => address),
        observeSubmission: (callbacks, operation) => withRpcSubmissionObserver(
          rpcUrl,
          networkPassphrase(network),
          callbacks,
          operation,
        ),
      })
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
    ...(uptoSigner && uptoScheme
      ? { upto: { signer: uptoSigner, scheme: uptoScheme } }
      : {}),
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
  readonly uptoPool?: ChannelPool<ChannelSigner>;
  readonly #channelSigners: readonly TSigner[];
  readonly #feeSigner?: TSigner;
  readonly #verifyScheme: UpstreamScheme;
  readonly #uptoScheme?: UptoScheme;
  readonly #uptoSigner?: ChannelSigner;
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
    this.#uptoScheme = options.upto?.scheme;
    this.#uptoSigner = options.upto?.signer;
    this.uptoPool = options.upto
      ? new ChannelPool([options.upto.signer])
      : undefined;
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

  async verify(
    payload: unknown,
    requirements: unknown,
    options: Readonly<{ phase?: "verify" | "settle"; approved?: boolean }> = {},
  ): Promise<VerifyResponse> {
    if (this.authenticationUnavailable()) {
      return { isValid: false, invalidReason: authFailure };
    }
    if (this.schemeOf(requirements, payload) === "upto") {
      if (!this.#uptoScheme) return { isValid: false, invalidReason: REASON.INVALID_SCHEME };
      try {
        return this.normalizeVerify(await this.#uptoScheme.verify(payload, requirements, options));
      } catch (error) {
        return { isValid: false, invalidReason: this.normalizeReason(error, "verification") };
      }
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
    if (this.schemeOf(requirements, payload) === "upto") {
      return this.#settleUpto(payload, requirements, context, network);
    }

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
    const exactLease = this.pool.leaseFor(evidence.source);
    if (exactLease) {
      this.#startQuarantine(exactLease, evidence, reconcile);
      return true;
    }
    const uptoLease = this.uptoPool?.leaseFor(evidence.source);
    if (!uptoLease) return false;
    this.#startQuarantine(uptoLease, evidence, reconcile);
    return true;
  }

  supportedKinds(): SupportedKindsResponse | { error: typeof authFailure } {
    if (this.authenticationUnavailable()) return { error: authFailure };
    const signers = this.#channelSigners.map((signer) => signer.address);
    if (this.#feeSigner && !signers.includes(this.#feeSigner.address)) signers.push(this.#feeSigner.address);
    const kinds: SupportedKindsResponse["kinds"] = [
      { x402Version: 2, scheme: "exact", network: this.network, extra: { areFeesSponsored: true } },
    ];
    const uptoSigner = this.#uptoSigner?.address;
    if (uptoSigner) {
      kinds.push({
        x402Version: 2,
        scheme: "upto",
        network: this.network,
        extra: {
          areFeesSponsored: true,
          upto: { mode: "allowance", spender: uptoSigner },
        },
      });
      if (!signers.includes(uptoSigner)) signers.push(uptoSigner);
    }
    return {
      kinds,
      signers: { "stellar:*": signers },
    };
  }

  async health() {
    const channelsPromise = this.pool.health(this.#healthReader);
    const rpcPromise = this.rpc?.latestLedger();
    const horizonPromise = this.horizon?.latestLedgers();
    const uptoPromise = this.uptoPool?.health(this.#healthReader);
    const [channels, rpcResult, horizonResult, uptoChannels] = await Promise.all([
      channelsPromise,
      rpcPromise
        ? rpcPromise.then((ledger) => ({ ok: true as const, ledger })).catch(() => ({ ok: false as const }))
        : Promise.resolve({ ok: false as const }),
      horizonPromise
        ? horizonPromise.then((ledgers) => ({ ok: true as const, ledgers })).catch(() => ({ ok: false as const }))
        : Promise.resolve({ ok: false as const }),
      uptoPromise ?? Promise.resolve(undefined),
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
      ...(uptoChannels === undefined ? {} : { uptoSpender: uptoChannels[0] }),
    };
  }

  async #settleUpto(
    payload: unknown,
    requirements: unknown,
    context: SettlementContext | undefined,
    network: string,
  ): Promise<UpstreamSettleResponse> {
    const scheme = this.#uptoScheme;
    const pool = this.uptoPool;
    if (!scheme || !pool) return this.settleFailure(network, REASON.INVALID_SCHEME);
    if (!context) return this.settleFailure(network, REASON.UNEXPECTED_SETTLE_ERROR);
    let lease: ChannelLease<ChannelSigner> | undefined;
    let evidence: SubmissionEvidence | undefined;
    let terminal: "success" | "failed" | "rejected" | undefined;
    try {
      lease = await pool.lease();
      const result = await scheme.settle(payload, requirements, {
        phase: context.phase,
        ...(context.approvalTransaction === undefined
          ? {}
          : { approvalTransaction: context.approvalTransaction }),
        recordSubmitted: async (submitted) => {
          await context.recordSubmitted(submitted);
          evidence = submitted;
          terminal = undefined;
        },
        recordApproved: async (approval) => {
          await context.recordApproved(approval);
          evidence = undefined;
          terminal = undefined;
        },
        recordTerminal: (status) => {
          terminal = status;
          context.recordTerminal(status);
        },
      });
      if (evidence && terminal === undefined && result.success !== true) {
        this.#startQuarantine(lease, evidence, context.reconcileSubmitted);
        lease = undefined;
      }
      return result;
    } catch (error) {
      if (lease && evidence && terminal === undefined) {
        this.#startQuarantine(lease, evidence, context.reconcileSubmitted);
        lease = undefined;
      }
      return this.settleFailure(network, this.normalizeReason(error, "settlement"));
    } finally {
      lease?.release();
    }
  }

  private authenticationUnavailable(): boolean {
    return this.#requireApiKey;
  }

  #startQuarantine<T extends ChannelSigner>(
    lease: ChannelLease<T>,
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

  private schemeOf(requirements: unknown, payload: unknown): unknown {
    const requirementsScheme = asRecord(requirements).scheme;
    if (typeof requirementsScheme === "string") return requirementsScheme;
    return asRecord(asRecord(payload).accepted).scheme;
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
