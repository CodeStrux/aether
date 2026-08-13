import {
  Address,
  BASE_FEE,
  Contract,
  FeeBumpTransaction,
  Keypair,
  Networks,
  Operation,
  StrKey,
  Transaction,
  TransactionBuilder,
  hash,
  nativeToScVal,
  scValToNative,
  xdr,
} from "@stellar/stellar-sdk";
import { Api, assembleTransaction } from "@stellar/stellar-sdk/rpc";

import { DEFAULT_ESTIMATED_LEDGER_SECONDS, SPONSORED_SOURCE } from "./client.js";
import type {
  StellarNetwork,
  UptoHorizon,
  UptoPaymentPayload,
  UptoPaymentRequirements,
  UptoRpc,
  UptoSettlementContext,
  UptoSettlementResponse,
  UptoSigner,
  UptoSubmissionObserver,
  UptoVerifyResponse,
} from "./types.js";

export const UPTO_REASON = Object.freeze({
  MALFORMED: "invalid_upto_stellar_payload_malformed",
  WRONG_OPERATION: "invalid_upto_stellar_payload_wrong_operation",
  WRONG_FUNCTION: "invalid_upto_stellar_payload_wrong_function_name",
  WRONG_ASSET: "invalid_upto_stellar_payload_wrong_asset",
  WRONG_SPENDER: "invalid_upto_stellar_payload_wrong_spender",
  WRONG_AMOUNT: "invalid_upto_stellar_payload_wrong_amount",
  WRONG_EXPIRATION: "invalid_upto_stellar_payload_wrong_expiration_ledger",
  WRONG_ARGUMENT_TYPE: "invalid_upto_stellar_payload_wrong_argument_type",
  NO_AUTH: "invalid_upto_stellar_payload_no_auth_entries",
  MISSING_SIGNATURE: "invalid_upto_stellar_payload_missing_payer_signature",
  UNSUPPORTED_CREDENTIAL: "invalid_upto_stellar_payload_unsupported_credential_type",
  SUBINVOCATIONS: "invalid_upto_stellar_payload_has_subinvocations",
  AUTHORIZATION_MISMATCH: "invalid_upto_stellar_payload_authorization_mismatch",
  UNSAFE_SOURCE: "invalid_upto_stellar_payload_unsafe_tx_or_op_source",
  FACILITATOR_PAYER: "invalid_upto_stellar_payload_facilitator_is_payer",
  EXPIRED_AUTH: "invalid_upto_stellar_payload_expired_auth",
  VALID_AFTER: "invalid_upto_stellar_payload_authorization_valid_after",
  DEADLINE: "invalid_upto_stellar_payload_authorization_deadline",
  EXPIRATION_TOO_FAR: "invalid_upto_stellar_signature_expiration_too_far",
  SIMULATION: "invalid_upto_stellar_payload_simulation_failed",
  FEE: "invalid_upto_stellar_payload_fee_exceeds_maximum",
  PAYER_TRUSTLINE: "invalid_upto_stellar_payer_trustline_missing",
  RECIPIENT_TRUSTLINE: "invalid_upto_stellar_recipient_trustline_missing",
  PRIOR_ALLOWANCE: "invalid_upto_stellar_prior_allowance",
  SETTLEMENT_EXCEEDS: "invalid_upto_stellar_payload_settlement_exceeds_amount",
  ALLOWANCE_BELOW: "invalid_upto_stellar_allowance_below_settlement",
  APPROVED_ALLOWANCE: "invalid_upto_stellar_approved_allowance_mismatch",
  EVENT_MISSING_CONTRACT: "invalid_upto_stellar_payload_event_missing_contract_id",
  EVENT_NOT_TRANSFER: "invalid_upto_stellar_payload_event_not_transfer",
  EVENT_WRONG_ASSET: "invalid_upto_stellar_payload_event_wrong_asset",
  EVENT_WRONG_FROM: "invalid_upto_stellar_payload_event_wrong_from",
  EVENT_WRONG_TO: "invalid_upto_stellar_payload_event_wrong_to",
  EVENT_WRONG_AMOUNT: "invalid_upto_stellar_payload_event_wrong_amount",
  NO_TRANSFER_EVENTS: "invalid_upto_stellar_payload_no_transfer_events",
  MULTIPLE_TRANSFERS: "invalid_upto_stellar_payload_multiple_transfers",
  INSUFFICIENT_FUNDS: "insufficient_funds",
  INVALID_NETWORK: "invalid_network",
  INVALID_REQUIREMENTS: "invalid_payment_requirements",
  INVALID_SCHEME: "invalid_scheme",
  UNEXPECTED_VERIFY: "unexpected_verify_error",
  UNEXPECTED_SETTLE: "unexpected_settle_error",
  SIGNING: "settle_upto_stellar_transaction_signing_failed",
  FEE_BUMP_SIGNING: "settle_upto_stellar_fee_bump_signing_failed",
  APPROVAL_SUBMISSION: "settle_upto_stellar_approval_submission_failed",
  APPROVAL_FAILED: "settle_upto_stellar_approval_failed",
  TRANSFER_SUBMISSION: "settle_upto_stellar_transfer_submission_failed",
  TRANSFER_FAILED: "settle_upto_stellar_transfer_failed",
} as const);

type UptoReason = (typeof UPTO_REASON)[keyof typeof UPTO_REASON];

class UptoValidationError extends Error {
  constructor(readonly reason: UptoReason) {
    super(reason);
    this.name = "UptoValidationError";
  }
}

class UptoSettlementError extends Error {
  constructor(readonly reason: UptoReason) {
    super(reason);
    this.name = "UptoSettlementError";
  }
}

type VerificationPhase = Readonly<{ phase?: "verify" | "settle"; approved?: boolean }>;

type ParsedAuthorization = Readonly<{
  transaction: Transaction;
  payer: string;
  maximum: bigint;
  spender: string;
  expirationLedger: number;
}>;

export type UptoStellarFacilitatorOptions = Readonly<{
  network: StellarNetwork;
  spender: UptoSigner;
  feeSigner?: UptoSigner;
  rpc: UptoRpc;
  horizon: UptoHorizon;
  observeSubmission: UptoSubmissionObserver;
  nowSeconds?: () => number;
  estimatedLedgerSeconds?: number;
  maxTransactionFeeStroops?: number;
  facilitatorAddresses?: readonly string[];
  assembleTransaction?: (
    transaction: Transaction,
    simulation: Api.SimulateTransactionResponse,
  ) => Transaction;
  pollIntervalMs?: number;
}>;

const MAX_I128 = (1n << 127n) - 1n;
const EXPIRATION_TOLERANCE_LEDGERS = 2;
const MAX_RPC_HORIZON_LEDGER_DRIFT = 2;
const DEFAULT_MAX_TRANSACTION_FEE_STROOPS = 50_000;

function reject(reason: UptoReason): never {
  throw new UptoValidationError(reason);
}

function settlementReject(reason: UptoReason): never {
  throw new UptoSettlementError(reason);
}

const delay = (milliseconds: number) => new Promise<void>((resolve) => {
  setTimeout(resolve, milliseconds);
});

function record(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) reject(UPTO_REASON.MALFORMED);
  return value as Record<string, unknown>;
}

function integerAmount(value: unknown, allowZero: boolean, reason: UptoReason): bigint {
  if (
    typeof value !== "string" ||
    !(allowZero ? /^(?:0|[1-9]\d*)$/u : /^[1-9]\d*$/u).test(value)
  ) reject(reason);
  const parsed = BigInt(value);
  if (parsed > MAX_I128) reject(reason);
  return parsed;
}

function canonical(value: unknown): unknown {
  if (value === null || typeof value === "string" || typeof value === "boolean" || typeof value === "number") {
    return value;
  }
  if (Array.isArray(value)) return value.map(canonical);
  if (typeof value !== "object") reject(UPTO_REASON.INVALID_REQUIREMENTS);
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, item]) => [key, canonical(item)]),
  );
}

function withoutAmount(requirements: UptoPaymentRequirements): Record<string, unknown> {
  const { amount: _amount, ...rest } = requirements;
  return rest;
}

function sameJson(left: unknown, right: unknown): boolean {
  return JSON.stringify(canonical(left)) === JSON.stringify(canonical(right));
}

function passphrase(network: StellarNetwork): string {
  return network === "stellar:testnet" ? Networks.TESTNET : Networks.PUBLIC;
}

function parseRequirements(value: unknown): UptoPaymentRequirements {
  const selected = record(value);
  const extra = record(selected.extra);
  const upto = record(extra.upto);
  if (selected.scheme !== "upto") reject(UPTO_REASON.INVALID_SCHEME);
  if (selected.network !== "stellar:testnet" && selected.network !== "stellar:pubnet") {
    reject(UPTO_REASON.INVALID_NETWORK);
  }
  if (
    typeof selected.asset !== "string" ||
    typeof selected.payTo !== "string" ||
    typeof selected.amount !== "string" ||
    !Number.isSafeInteger(selected.maxTimeoutSeconds) ||
    (selected.maxTimeoutSeconds as number) < 1 ||
    extra.areFeesSponsored !== true ||
    upto.mode !== "allowance" ||
    typeof upto.spender !== "string" ||
    !Number.isSafeInteger(upto.validAfter) ||
    !Number.isSafeInteger(upto.deadline) ||
    (upto.validAfter as number) < 0 ||
    (upto.deadline as number) < 0 ||
    !sameJson(Object.keys(upto).sort(), ["deadline", "mode", "spender", "validAfter"]) ||
    !sameJson(Object.keys(extra).sort(), ["areFeesSponsored", "upto"]) ||
    !StrKey.isValidContract(selected.asset) ||
    !StrKey.isValidEd25519PublicKey(selected.payTo) ||
    !StrKey.isValidEd25519PublicKey(upto.spender)
  ) reject(UPTO_REASON.INVALID_REQUIREMENTS);
  return selected as UptoPaymentRequirements;
}

function expectedSwitch(value: xdr.ScVal, expected: xdr.ScValType): void {
  if (value.switch().value !== expected.value) reject(UPTO_REASON.WRONG_ARGUMENT_TYPE);
}

function canonicalBase64(value: string): boolean {
  return value.length > 0 && Buffer.from(value, "base64").toString("base64") === value;
}

function signatureValid(
  entry: xdr.SorobanAuthorizationEntry,
  payer: string,
  networkPassphrase: string,
): boolean {
  try {
    const credentials = entry.credentials().address();
    const native = scValToNative(credentials.signature());
    if (!Array.isArray(native) || native.length !== 1) return false;
    const item = native[0] as Record<string, unknown>;
    const publicKey = Buffer.from(item.public_key as ArrayLike<number>);
    const signature = Buffer.from(item.signature as ArrayLike<number>);
    if (
      publicKey.length !== 32 ||
      signature.length !== 64 ||
      StrKey.encodeEd25519PublicKey(publicKey) !== payer
    ) return false;
    const preimage = xdr.HashIdPreimage.envelopeTypeSorobanAuthorization(
      new xdr.HashIdPreimageSorobanAuthorization({
        networkId: hash(Buffer.from(networkPassphrase, "utf8")),
        nonce: credentials.nonce(),
        invocation: entry.rootInvocation(),
        signatureExpirationLedger: credentials.signatureExpirationLedger(),
      }),
    );
    return Keypair.fromPublicKey(payer).verify(hash(preimage.toXDR()), signature);
  } catch {
    return false;
  }
}

/** Require the successful tx2 simulation to describe one exact SAC transfer. */
export function transferSimulationReason(
  events: readonly xdr.DiagnosticEvent[],
  payer: string,
  payTo: string,
  actual: bigint,
  asset: string,
): UptoReason | undefined {
  const transfers: Array<Readonly<{ from: unknown; to: unknown; amount: unknown }>> = [];
  for (const diagnostic of events) {
    try {
      if (!diagnostic.inSuccessfulContractCall()) continue;
      const event = diagnostic.event();
      if (event.type().name !== "contract") continue;
      const body = event.body().v0();
      const topics = body.topics();
      // Pure Soroban tokens emit ["transfer", from, to]; the Stellar Asset Contract for a
      // classic asset appends a fourth topic, the SEP-0011 asset string. Accept exactly
      // those two shapes and nothing else.
      if (
        (topics.length !== 3 && topics.length !== 4) ||
        topics[0].switch().value !== xdr.ScValType.scvSymbol().value ||
        topics[0].sym().toString() !== "transfer" ||
        topics[1].switch().value !== xdr.ScValType.scvAddress().value ||
        topics[2].switch().value !== xdr.ScValType.scvAddress().value ||
        (topics.length === 4 &&
          topics[3].switch().value !== xdr.ScValType.scvString().value) ||
        body.data().switch().value !== xdr.ScValType.scvI128().value
      ) return UPTO_REASON.EVENT_NOT_TRANSFER;
      const contractId = event.contractId();
      if (!contractId) return UPTO_REASON.EVENT_MISSING_CONTRACT;
      const eventAsset = Address.fromScAddress(
        xdr.ScAddress.scAddressTypeContract(contractId),
      ).toString();
      if (eventAsset !== asset) return UPTO_REASON.EVENT_WRONG_ASSET;
      transfers.push({
        from: scValToNative(topics[1]),
        to: scValToNative(topics[2]),
        amount: scValToNative(body.data()),
      });
    } catch {
      return UPTO_REASON.SIMULATION;
    }
  }
  if (transfers.length === 0) return UPTO_REASON.NO_TRANSFER_EVENTS;
  if (transfers.length > 1) return UPTO_REASON.MULTIPLE_TRANSFERS;
  if (transfers[0].from !== payer) return UPTO_REASON.EVENT_WRONG_FROM;
  if (transfers[0].to !== payTo) return UPTO_REASON.EVENT_WRONG_TO;
  if (transfers[0].amount !== actual) return UPTO_REASON.EVENT_WRONG_AMOUNT;
  return undefined;
}

export class UptoStellarFacilitator {
  readonly #network: StellarNetwork;
  readonly #spender: UptoSigner;
  readonly #feeSigner?: UptoSigner;
  readonly #rpc: UptoRpc;
  readonly #horizon: UptoHorizon;
  readonly #observeSubmission: UptoSubmissionObserver;
  readonly #nowSeconds: () => number;
  readonly #estimatedLedgerSeconds: number;
  readonly #maxTransactionFeeStroops: number;
  readonly #facilitatorAddresses: ReadonlySet<string>;
  readonly #assembleTransaction: (
    transaction: Transaction,
    simulation: Api.SimulateTransactionResponse,
  ) => Transaction;
  readonly #pollIntervalMs: number;

  constructor(options: UptoStellarFacilitatorOptions) {
    this.#network = options.network;
    this.#spender = options.spender;
    this.#feeSigner = options.feeSigner;
    this.#rpc = options.rpc;
    this.#horizon = options.horizon;
    this.#observeSubmission = options.observeSubmission;
    this.#nowSeconds = options.nowSeconds ?? (() => Math.floor(Date.now() / 1_000));
    this.#estimatedLedgerSeconds = options.estimatedLedgerSeconds ?? DEFAULT_ESTIMATED_LEDGER_SECONDS;
    this.#maxTransactionFeeStroops = options.maxTransactionFeeStroops ?? DEFAULT_MAX_TRANSACTION_FEE_STROOPS;
    this.#assembleTransaction = options.assembleTransaction ?? ((transaction, simulation) =>
      assembleTransaction(transaction, simulation).build());
    this.#pollIntervalMs = options.pollIntervalMs ?? 1_000;
    if (!Number.isFinite(this.#estimatedLedgerSeconds) || this.#estimatedLedgerSeconds <= 0) {
      throw new TypeError("estimatedLedgerSeconds must be positive");
    }
    if (!Number.isSafeInteger(this.#maxTransactionFeeStroops) || this.#maxTransactionFeeStroops < 100) {
      throw new TypeError("maxTransactionFeeStroops must be a positive integer");
    }
    if (!Number.isSafeInteger(this.#pollIntervalMs) || this.#pollIntervalMs < 0) {
      throw new TypeError("pollIntervalMs must be a non-negative integer");
    }
    this.#facilitatorAddresses = new Set([
      options.spender.address,
      ...(options.feeSigner ? [options.feeSigner.address] : []),
      ...(options.facilitatorAddresses ?? []),
    ]);
  }

  async verify(
    payloadValue: unknown,
    requirementsValue: unknown,
    options: VerificationPhase = {},
  ): Promise<UptoVerifyResponse> {
    let payer: string | undefined;
    try {
      const payload = record(payloadValue);
      if (payload.x402Version !== 2) reject(UPTO_REASON.MALFORMED);
      const accepted = parseRequirements(payload.accepted);
      const requirements = parseRequirements(requirementsValue);
      if (accepted.network !== this.#network || requirements.network !== this.#network) {
        reject(UPTO_REASON.INVALID_NETWORK);
      }
      if (requirements.extra.upto.spender !== this.#spender.address) reject(UPTO_REASON.WRONG_SPENDER);
      const phase = options.phase ?? "verify";
      if (phase === "verify") {
        if (!sameJson(accepted, requirements)) reject(UPTO_REASON.INVALID_REQUIREMENTS);
      } else if (!sameJson(withoutAmount(accepted), withoutAmount(requirements))) {
        reject(UPTO_REASON.INVALID_REQUIREMENTS);
      }
      const maximum = integerAmount(accepted.amount, false, UPTO_REASON.WRONG_AMOUNT);
      const actual = phase === "settle"
        ? integerAmount(requirements.amount, true, UPTO_REASON.INVALID_REQUIREMENTS)
        : maximum;
      if (phase === "verify" && actual !== maximum) reject(UPTO_REASON.WRONG_AMOUNT);
      if (actual > maximum) reject(UPTO_REASON.SETTLEMENT_EXCEEDS);

      const now = this.#nowSeconds();
      const { validAfter, deadline } = requirements.extra.upto;
      if (deadline <= validAfter || deadline - validAfter > requirements.maxTimeoutSeconds) {
        reject(UPTO_REASON.DEADLINE);
      }
      if (now < validAfter) reject(UPTO_REASON.VALID_AFTER);
      if (now > deadline) reject(UPTO_REASON.DEADLINE);

      const parsed = this.#parseAuthorization(payload, accepted);
      payer = parsed.payer;
      if (parsed.maximum !== maximum) reject(UPTO_REASON.WRONG_AMOUNT);
      const latest = await this.#rpc.getLatestLedger();
      if (!Number.isSafeInteger(latest.sequence) || latest.sequence < 0) reject(UPTO_REASON.INVALID_NETWORK);
      let horizonLedger: number;
      try {
        horizonLedger = await this.#horizon.latestLedger();
      } catch {
        reject(UPTO_REASON.INVALID_NETWORK);
      }
      if (
        !Number.isSafeInteger(horizonLedger) ||
        horizonLedger < 0 ||
        Math.abs(latest.sequence - horizonLedger) > MAX_RPC_HORIZON_LEDGER_DRIFT
      ) reject(UPTO_REASON.INVALID_NETWORK);
      if (parsed.expirationLedger <= latest.sequence) reject(UPTO_REASON.EXPIRED_AUTH);
      const deadlineLedgers = Math.ceil(Math.max(0, deadline - now) / this.#estimatedLedgerSeconds);
      const timeoutLedgers = Math.ceil(requirements.maxTimeoutSeconds / this.#estimatedLedgerSeconds);
      const latestPermitted = latest.sequence + Math.min(deadlineLedgers, timeoutLedgers) +
        EXPIRATION_TOLERANCE_LEDGERS;
      if (parsed.expirationLedger > latestPermitted) reject(UPTO_REASON.EXPIRATION_TOO_FAR);

      const allowance = await this.#rpc.allowance(requirements.asset, payer, this.#spender.address);
      if (options.approved) {
        if (allowance < actual) reject(UPTO_REASON.ALLOWANCE_BELOW);
        if (allowance !== maximum) reject(UPTO_REASON.APPROVED_ALLOWANCE);
      } else if (allowance !== 0n) {
        reject(UPTO_REASON.PRIOR_ALLOWANCE);
      }

      const payerPosition = await this.#horizon.assetPosition(payer, requirements.asset);
      if (!payerPosition.trustline) reject(UPTO_REASON.PAYER_TRUSTLINE);
      if (payerPosition.available < maximum) reject(UPTO_REASON.INSUFFICIENT_FUNDS);
      const recipientPosition = await this.#horizon.assetPosition(requirements.payTo, requirements.asset);
      if (!recipientPosition.trustline || recipientPosition.receivingCapacity < maximum) {
        reject(UPTO_REASON.RECIPIENT_TRUSTLINE);
      }

      if (!options.approved) {
        const simulation = await this.#rpc.simulateTransaction(parsed.transaction);
        if (!Api.isSimulationSuccess(simulation)) reject(UPTO_REASON.SIMULATION);
        const resourceFee = Number.parseInt(simulation.minResourceFee, 10);
        if (
          !Number.isSafeInteger(resourceFee) ||
          resourceFee < 0 ||
          resourceFee + Number.parseInt(BASE_FEE, 10) > this.#maxTransactionFeeStroops
        ) reject(UPTO_REASON.FEE);
      }
      return { isValid: true, payer };
    } catch (error) {
      return {
        isValid: false,
        ...(payer === undefined ? {} : { payer }),
        invalidReason: error instanceof UptoValidationError
          ? error.reason
          : UPTO_REASON.UNEXPECTED_VERIFY,
      };
    }
  }

  async settle(
    payloadValue: unknown,
    requirementsValue: unknown,
    context: UptoSettlementContext,
  ): Promise<UptoSettlementResponse> {
    let payer: string | undefined;
    let settlementAmount = "0";
    try {
      const requirements = parseRequirements(requirementsValue);
      const actual = integerAmount(requirements.amount, true, UPTO_REASON.INVALID_REQUIREMENTS);
      settlementAmount = actual.toString();
      const payload = record(payloadValue);
      const accepted = parseRequirements(payload.accepted);
      const verification = await this.verify(payloadValue, requirementsValue, {
        phase: "settle",
        approved: context.phase === "approved",
      });
      payer = verification.payer;
      if (!verification.isValid || !payer) {
        return this.#settlementFailure(
          verification.invalidReason ?? UPTO_REASON.UNEXPECTED_SETTLE,
          payer,
          settlementAmount,
        );
      }
      if (actual === 0n) {
        return {
          success: true,
          transaction: "",
          network: this.#network,
          payer,
          amount: "0",
        };
      }

      const parsed = this.#parseAuthorization(payload, accepted);
      let approvalTransaction = context.approvalTransaction;
      if (context.phase === "submitting") {
        const approval = await this.#approvalTransaction(parsed, requirements);
        approvalTransaction = await this.#submitAndConfirm(
          approval,
          "approval",
          UPTO_REASON.APPROVAL_SUBMISSION,
          UPTO_REASON.APPROVAL_FAILED,
          context,
          { amount: settlementAmount, payer },
          requirements.extra.upto.deadline,
        );
        // This write is deliberately the first action after a confirmed tx1:
        // every later network or simulation failure must be retryable as tx2-only.
        await context.recordApproved({ transaction: approvalTransaction });
        const liveAllowance = await this.#rpc.allowance(requirements.asset, payer, this.#spender.address);
        if (liveAllowance !== parsed.maximum) settlementReject(UPTO_REASON.APPROVED_ALLOWANCE);
      }

      const transfer = await this.#transferTransaction(payer, actual, requirements);
      const transferTransaction = await this.#submitAndConfirm(
        transfer,
        "transfer",
        UPTO_REASON.TRANSFER_SUBMISSION,
        UPTO_REASON.TRANSFER_FAILED,
        context,
        {
          amount: actual.toString(),
          payer,
          ...(approvalTransaction === undefined ? {} : { approvalTransaction }),
        },
        requirements.extra.upto.deadline,
      );
      return {
        success: true,
        transaction: transferTransaction,
        network: this.#network,
        payer,
        amount: actual.toString(),
      };
    } catch (error) {
      return this.#settlementFailure(
        error instanceof UptoSettlementError || error instanceof UptoValidationError
          ? error.reason
          : UPTO_REASON.UNEXPECTED_SETTLE,
        payer,
        settlementAmount,
      );
    }
  }

  async #approvalTransaction(
    parsed: ParsedAuthorization,
    requirements: UptoPaymentRequirements,
  ): Promise<Transaction | FeeBumpTransaction> {
    const operation = parsed.transaction.operations[0];
    if (operation.type !== "invokeHostFunction") settlementReject(UPTO_REASON.WRONG_OPERATION);
    const account = await this.#rpc.getAccount(this.#spender.address);
    const transaction = new TransactionBuilder(account, {
      fee: BASE_FEE,
      networkPassphrase: passphrase(this.#network),
    })
      .addOperation(Operation.invokeHostFunction({ func: operation.func, auth: operation.auth }))
      .setTimebounds(0, requirements.extra.upto.deadline)
      .build();
    return this.#prepareAndSign(transaction, UPTO_REASON.APPROVAL_FAILED);
  }

  async #transferTransaction(
    payer: string,
    actual: bigint,
    requirements: UptoPaymentRequirements,
  ): Promise<Transaction | FeeBumpTransaction> {
    const operation = new Contract(requirements.asset).call(
      "transfer_from",
      Address.fromString(this.#spender.address).toScVal(),
      Address.fromString(payer).toScVal(),
      Address.fromString(requirements.payTo).toScVal(),
      nativeToScVal(actual, { type: "i128" }),
    );
    const account = await this.#rpc.getAccount(this.#spender.address);
    const transaction = new TransactionBuilder(account, {
      fee: BASE_FEE,
      networkPassphrase: passphrase(this.#network),
    })
      .addOperation(operation)
      .setTimebounds(0, requirements.extra.upto.deadline)
      .build();
    return this.#prepareAndSign(transaction, UPTO_REASON.TRANSFER_FAILED, {
      payer,
      payTo: requirements.payTo,
      actual,
      asset: requirements.asset,
    });
  }

  async #prepareAndSign(
    transaction: Transaction,
    failureReason: UptoReason,
    expectedTransfer?: Readonly<{ payer: string; payTo: string; actual: bigint; asset: string }>,
  ): Promise<Transaction | FeeBumpTransaction> {
    let simulation: Api.SimulateTransactionResponse;
    try {
      simulation = await this.#rpc.simulateTransaction(transaction);
      if (!Api.isSimulationSuccess(simulation)) settlementReject(failureReason);
      if (expectedTransfer) {
        const eventReason = transferSimulationReason(
          simulation.events,
          expectedTransfer.payer,
          expectedTransfer.payTo,
          expectedTransfer.actual,
          expectedTransfer.asset,
        );
        if (eventReason) settlementReject(eventReason);
      }
    } catch (error) {
      if (error instanceof UptoSettlementError) throw error;
      settlementReject(failureReason);
    }
    let assembled: Transaction;
    try {
      assembled = this.#assembleTransaction(transaction, simulation);
    } catch {
      settlementReject(failureReason);
    }
    if (BigInt(assembled.fee) > BigInt(this.#maxTransactionFeeStroops)) {
      settlementReject(UPTO_REASON.FEE);
    }
    const signed = await this.#signInner(assembled);
    if (!this.#feeSigner) return signed;
    const feeBump = TransactionBuilder.buildFeeBumpTransaction(
      this.#feeSigner.address,
      BASE_FEE,
      signed,
      passphrase(this.#network),
    );
    if (BigInt(feeBump.fee) > BigInt(this.#maxTransactionFeeStroops)) {
      settlementReject(UPTO_REASON.FEE);
    }
    return this.#signFeeBump(feeBump);
  }

  async #signInner(transaction: Transaction): Promise<Transaction> {
    try {
      const result = await this.#spender.signTransaction(transaction.toXDR(), {
        networkPassphrase: passphrase(this.#network),
      });
      if (result.error || typeof result.signedTxXdr !== "string") settlementReject(UPTO_REASON.SIGNING);
      const signed = TransactionBuilder.fromXDR(result.signedTxXdr, passphrase(this.#network));
      if (
        !(signed instanceof Transaction) ||
        signed.source !== this.#spender.address ||
        !signed.hash().equals(transaction.hash()) ||
        signed.signatures.length === 0
      ) settlementReject(UPTO_REASON.SIGNING);
      return signed;
    } catch (error) {
      if (error instanceof UptoSettlementError) throw error;
      settlementReject(UPTO_REASON.SIGNING);
    }
  }

  async #signFeeBump(transaction: FeeBumpTransaction): Promise<FeeBumpTransaction> {
    const signer = this.#feeSigner;
    if (!signer) settlementReject(UPTO_REASON.FEE_BUMP_SIGNING);
    try {
      const result = await signer.signTransaction(transaction.toXDR(), {
        networkPassphrase: passphrase(this.#network),
      });
      if (result.error || typeof result.signedTxXdr !== "string") {
        settlementReject(UPTO_REASON.FEE_BUMP_SIGNING);
      }
      const signed = TransactionBuilder.fromXDR(result.signedTxXdr, passphrase(this.#network));
      if (
        !(signed instanceof FeeBumpTransaction) ||
        signed.feeSource !== signer.address ||
        !signed.hash().equals(transaction.hash()) ||
        signed.signatures.length === 0
      ) settlementReject(UPTO_REASON.FEE_BUMP_SIGNING);
      return signed;
    } catch (error) {
      if (error instanceof UptoSettlementError) throw error;
      settlementReject(UPTO_REASON.FEE_BUMP_SIGNING);
    }
  }

  async #submitAndConfirm(
    transaction: Transaction | FeeBumpTransaction,
    stage: "approval" | "transfer",
    submissionReason: UptoReason,
    failureReason: UptoReason,
    context: UptoSettlementContext,
    metadata: Readonly<{ amount: string; payer: string; approvalTransaction?: string }>,
    deadline: number,
  ): Promise<string> {
    const expectedHash = Buffer.from(transaction.hash()).toString("hex");
    try {
      return await this.#observeSubmission(
        {
          recordSubmitted: async (evidence) => {
            if (evidence.source !== this.#spender.address) settlementReject(submissionReason);
            await context.recordSubmitted({ ...evidence, ...metadata, stage });
          },
          recordTerminal: (status) => context.recordTerminal(status),
        },
        async () => {
          const submitted = await this.#rpc.sendTransaction(transaction);
          if (
            (submitted.status !== "PENDING" && submitted.status !== "DUPLICATE") ||
            typeof submitted.hash !== "string" ||
            submitted.hash.toLowerCase() !== expectedHash
          ) settlementReject(submissionReason);
          for (;;) {
            const result = await this.#rpc.getTransaction(expectedHash);
            if (result.status === "SUCCESS") return expectedHash;
            if (result.status === "FAILED") settlementReject(failureReason);
            if (Date.now() > deadline * 1_000) settlementReject(submissionReason);
            await delay(this.#pollIntervalMs);
          }
        },
      );
    } catch (error) {
      if (error instanceof UptoSettlementError) throw error;
      settlementReject(submissionReason);
    }
  }

  #settlementFailure(
    reason: string,
    payer: string | undefined,
    amount: string,
  ): UptoSettlementResponse {
    return {
      success: false,
      transaction: "",
      network: this.#network,
      ...(payer === undefined ? {} : { payer }),
      amount,
      errorReason: reason,
    };
  }

  #parseAuthorization(
    payload: Record<string, unknown>,
    requirements: UptoPaymentRequirements,
  ): ParsedAuthorization {
    const inner = record(payload.payload);
    const xdrValue = inner.transaction;
    if (typeof xdrValue !== "string" || !canonicalBase64(xdrValue)) reject(UPTO_REASON.MALFORMED);
    let transaction;
    try {
      transaction = TransactionBuilder.fromXDR(xdrValue, passphrase(this.#network));
    } catch {
      reject(UPTO_REASON.MALFORMED);
    }
    if (!(transaction instanceof Transaction)) reject(UPTO_REASON.WRONG_OPERATION);
    if (
      transaction.source !== SPONSORED_SOURCE ||
      transaction.signatures.length !== 0 ||
      transaction.timeBounds?.minTime !== "0" ||
      transaction.timeBounds?.maxTime !== String(requirements.extra.upto.deadline) ||
      transaction.operations.length !== 1
    ) reject(UPTO_REASON.UNSAFE_SOURCE);
    const operation = transaction.operations[0];
    if (operation.type !== "invokeHostFunction") reject(UPTO_REASON.WRONG_OPERATION);
    if (operation.source !== undefined) reject(UPTO_REASON.UNSAFE_SOURCE);
    if (operation.func.switch().value !== xdr.HostFunctionType.hostFunctionTypeInvokeContract().value) {
      reject(UPTO_REASON.WRONG_OPERATION);
    }
    const invocation = operation.func.invokeContract();
    if (Address.fromScAddress(invocation.contractAddress()).toString() !== requirements.asset) {
      reject(UPTO_REASON.WRONG_ASSET);
    }
    if (invocation.functionName().toString() !== "approve" || invocation.args().length !== 4) {
      reject(UPTO_REASON.WRONG_FUNCTION);
    }
    const args = invocation.args();
    expectedSwitch(args[0], xdr.ScValType.scvAddress());
    expectedSwitch(args[1], xdr.ScValType.scvAddress());
    expectedSwitch(args[2], xdr.ScValType.scvI128());
    expectedSwitch(args[3], xdr.ScValType.scvU32());
    let payer: string;
    let spender: string;
    let maximum: bigint;
    let expirationLedger: number;
    try {
      payer = scValToNative(args[0]) as string;
      spender = scValToNative(args[1]) as string;
      maximum = scValToNative(args[2]) as bigint;
      expirationLedger = scValToNative(args[3]) as number;
    } catch {
      reject(UPTO_REASON.MALFORMED);
    }
    if (spender !== requirements.extra.upto.spender || spender !== this.#spender.address) {
      reject(UPTO_REASON.WRONG_SPENDER);
    }
    if (maximum !== integerAmount(requirements.amount, false, UPTO_REASON.WRONG_AMOUNT)) {
      reject(UPTO_REASON.WRONG_AMOUNT);
    }
    if (this.#facilitatorAddresses.has(payer)) reject(UPTO_REASON.FACILITATOR_PAYER);
    if (!StrKey.isValidEd25519PublicKey(payer)) reject(UPTO_REASON.MALFORMED);
    if (!operation.auth || operation.auth.length === 0) reject(UPTO_REASON.NO_AUTH);
    if (operation.auth.length !== 1) reject(UPTO_REASON.MISSING_SIGNATURE);
    const entry = operation.auth[0];
    if (
      entry.credentials().switch().value !==
      xdr.SorobanCredentialsType.sorobanCredentialsAddress().value
    ) reject(UPTO_REASON.UNSUPPORTED_CREDENTIAL);
    const credentials = entry.credentials().address();
    if (Address.fromScAddress(credentials.address()).toString() !== payer) {
      reject(UPTO_REASON.MISSING_SIGNATURE);
    }
    if (credentials.signatureExpirationLedger() !== expirationLedger) {
      reject(UPTO_REASON.WRONG_EXPIRATION);
    }
    if (entry.rootInvocation().subInvocations().length !== 0) reject(UPTO_REASON.SUBINVOCATIONS);
    if (
      entry.rootInvocation().function().switch().value !==
      xdr.SorobanAuthorizedFunctionType.sorobanAuthorizedFunctionTypeContractFn().value
    ) reject(UPTO_REASON.AUTHORIZATION_MISMATCH);
    const authorized = entry.rootInvocation().function().contractFn();
    if (!authorized.toXDR().equals(invocation.toXDR())) reject(UPTO_REASON.AUTHORIZATION_MISMATCH);
    if (!signatureValid(entry, payer, passphrase(this.#network))) reject(UPTO_REASON.MISSING_SIGNATURE);
    return { transaction, payer, maximum, spender, expirationLedger };
  }
}
