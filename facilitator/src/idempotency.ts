import { createHash } from "node:crypto";

import type { Pool } from "pg";
import { Address, Networks, scValToNative, TransactionBuilder } from "@stellar/stellar-sdk";
import { REASON } from "./reasons.js";

export type ReplayIdentity = Readonly<{ payer: string; nonce: string | bigint }>;
export type SettlementStatus = "submitting" | "approved" | "settled" | "failed";
export type SubmissionEvidence = Readonly<{
  hash: string;
  source: string;
  submittedAtMs: number;
  expiresAtMs: number | null;
  stage?: "approval" | "transfer";
  amount?: string;
  payer?: string;
  approvalTransaction?: string;
}>;
export type SubmissionTerminalStatus = "success" | "failed" | "rejected";
export type ChainTransactionStatus = "success" | "failed" | "absent" | "indeterminate";

export class ReplayExtractionError extends Error {
  constructor() {
    super("The Stellar payment replay identity could not be extracted");
    this.name = "ReplayExtractionError";
  }
}

export class IdempotencyConflictError extends Error {
  constructor() {
    super("The replay key was already used by a different payload");
    this.name = "IdempotencyConflictError";
  }
}

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function canonical(value: unknown, seen = new Set<object>()): unknown {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new TypeError("payload must be JSON-serializable");
    return value;
  }
  if (Array.isArray(value)) return value.map((item) => canonical(item, seen));
  if (typeof value === "object") {
    if (seen.has(value)) throw new TypeError("payload must not contain cycles");
    seen.add(value);
    const result: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      const item = (value as Record<string, unknown>)[key];
      if (item !== undefined) result[key] = canonical(item, seen);
    }
    seen.delete(value);
    return result;
  }
  throw new TypeError("payload must be JSON-serializable");
}

export function canonicalPayloadHash(payload: unknown): string {
  return digest(JSON.stringify(canonical(payload)));
}

/** Extract the exact-scheme payer and its authorization nonce from signed XDR. */
export function replayIdentity(payload: unknown): ReplayIdentity & { network: string } {
  try {
    const record = payload as {
      accepted?: { network?: unknown };
      payload?: { transaction?: unknown };
    };
    const network = record.accepted?.network;
    const transaction = record.payload?.transaction;
    if (
      (network !== "stellar:testnet" && network !== "stellar:pubnet") ||
      typeof transaction !== "string"
    ) throw new ReplayExtractionError();

    const passphrase = network === "stellar:testnet" ? Networks.TESTNET : Networks.PUBLIC;
    const decoded = TransactionBuilder.fromXDR(transaction, passphrase);
    if (!("operations" in decoded) || decoded.operations.length !== 1) {
      throw new ReplayExtractionError();
    }
    const operation = decoded.operations[0];
    if (operation.type !== "invokeHostFunction") throw new ReplayExtractionError();
    const args = operation.func.invokeContract().args();
    const payer = args.length > 0 ? scValToNative(args[0]) : undefined;
    if (typeof payer !== "string") throw new ReplayExtractionError();

    const matches = (operation.auth ?? []).flatMap((entry) => {
      const credentials = entry.credentials();
      if (credentials.switch().name !== "sorobanCredentialsAddress") return [];
      const address = credentials.address();
      return Address.fromScAddress(address.address()).toString() === payer
        ? [{ payer, nonce: address.nonce().toString(), network }]
        : [];
    });
    if (matches.length !== 1) throw new ReplayExtractionError();
    return matches[0];
  } catch (error) {
    if (error instanceof ReplayExtractionError) throw error;
    throw new ReplayExtractionError();
  }
}

/** Exact-scheme replay key: sha256(network || payer || auth-entry nonce). */
export function replayKey(payload: unknown): string {
  const { network, payer, nonce } = replayIdentity(payload);
  return digest(`${network}${payer}${nonce}`);
}

type SettlementRow = Readonly<{
  payload_hash: string;
  network: string;
  status: SettlementStatus;
  response: unknown | null;
}>;

export type SettlementResult = Record<string, unknown>;

export type SettlementExecutionContext = Readonly<{
  phase: "submitting" | "approved";
  approvalTransaction?: string;
  recordSubmitted: (evidence: SubmissionEvidence) => Promise<void>;
  recordApproved: (approval: Readonly<{ transaction: string }>) => Promise<void>;
  recordTerminal: (status: SubmissionTerminalStatus) => void;
  reconcileSubmitted: (status: Exclude<ChainTransactionStatus, "indeterminate">) => Promise<void>;
}>;

export type SettlementExecution = (
  context: SettlementExecutionContext,
) => Promise<SettlementResult>;

export type SettlementStoreOptions = Readonly<{
  lockTimeoutMs?: number;
  pollIntervalMs?: number;
}>;

export type SettlementLookup =
  | Readonly<{ state: "absent" }>
  | Readonly<{ state: "submitting" }>
  | Readonly<{ state: "approved"; approvalTransaction: string }>
  | Readonly<{ state: "completed"; response: SettlementResult }>;

export type SweepOptions = Readonly<{
  staleAfterMs: number;
  getTransaction: (
    network: string,
    evidence: SubmissionEvidence,
  ) => Promise<ChainTransactionStatus>;
}>;

export type PendingSubmission = Readonly<{
  authKey: string;
  network: string;
  evidence: SubmissionEvidence;
}>;

const timeout = (milliseconds: number) => new Promise<void>((resolve) => setTimeout(resolve, milliseconds));

function responseStatus(response: SettlementResult): SettlementStatus {
  return response.success === true ? "settled" : "failed";
}

function transactionHash(response: SettlementResult): string | null {
  return typeof response.transaction === "string" && response.transaction.length > 0
    ? response.transaction
    : null;
}

function isSubmissionEvidence(value: unknown): value is SubmissionEvidence {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const evidence = value as Record<string, unknown>;
  const base = typeof evidence.hash === "string" && /^[0-9a-f]{64}$/u.test(evidence.hash) &&
    typeof evidence.source === "string" && /^G[A-Z2-7]{55}$/u.test(evidence.source) &&
    typeof evidence.submittedAtMs === "number" && Number.isSafeInteger(evidence.submittedAtMs) &&
    evidence.submittedAtMs >= 0 &&
    (evidence.expiresAtMs === null || (
      typeof evidence.expiresAtMs === "number" &&
      Number.isSafeInteger(evidence.expiresAtMs) &&
      evidence.expiresAtMs >= evidence.submittedAtMs
    ));
  if (!base) return false;
  if (evidence.stage === undefined) return true;
  if (evidence.stage !== "approval" && evidence.stage !== "transfer") return false;
  if (typeof evidence.amount !== "string" || !/^(?:0|[1-9]\d*)$/u.test(evidence.amount)) return false;
  if (typeof evidence.payer !== "string" || !/^G[A-Z2-7]{55}$/u.test(evidence.payer)) return false;
  return evidence.stage !== "transfer" || (
    typeof evidence.approvalTransaction === "string" &&
    /^[0-9a-f]{64}$/u.test(evidence.approvalTransaction)
  );
}

function evidenceFromResponse(response: unknown, txHash?: string | null): SubmissionEvidence | undefined {
  if (response === null || typeof response !== "object" || Array.isArray(response)) return undefined;
  const evidence = (response as Record<string, unknown>).submission;
  if (!isSubmissionEvidence(evidence)) return undefined;
  return txHash && evidence.hash !== txHash ? undefined : evidence;
}

function approvalFromResponse(value: unknown): string | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const approval = (value as Record<string, unknown>).approval;
  if (approval === null || typeof approval !== "object" || Array.isArray(approval)) return undefined;
  const transaction = (approval as Record<string, unknown>).transaction;
  return typeof transaction === "string" && /^[0-9a-f]{64}$/u.test(transaction)
    ? transaction
    : undefined;
}

type ReconciledOutcome = Readonly<{
  status: SettlementStatus;
  response: SettlementResult;
  txHash: string | null;
}>;

function reconciledOutcome(
  network: string,
  evidence: SubmissionEvidence,
  status: Exclude<ChainTransactionStatus, "indeterminate">,
): ReconciledOutcome {
  if (evidence.stage === "approval") {
    if (status === "success") {
      return {
        status: "approved",
        response: { approval: { transaction: evidence.hash } },
        txHash: null,
      };
    }
    return {
      status: "failed",
      response: {
        success: false,
        transaction: "",
        network,
        amount: evidence.amount,
        errorReason: status === "failed"
          ? REASON.SETTLE_UPTO_STELLAR_APPROVAL_FAILED
          : REASON.SETTLE_UPTO_STELLAR_APPROVAL_SUBMISSION_FAILED,
      },
      txHash: evidence.hash,
    };
  }
  if (evidence.stage === "transfer") {
    if (status === "absent") {
      return {
        status: "approved",
        response: { approval: { transaction: evidence.approvalTransaction } },
        txHash: null,
      };
    }
    if (status === "success") {
      return {
        status: "settled",
        response: {
          success: true,
          transaction: evidence.hash,
          network,
          payer: evidence.payer,
          amount: evidence.amount,
        },
        txHash: evidence.hash,
      };
    }
    return {
      status: "failed",
      response: {
        success: false,
        transaction: "",
        network,
        amount: evidence.amount,
        errorReason: REASON.SETTLE_UPTO_STELLAR_TRANSFER_FAILED,
      },
      txHash: evidence.hash,
    };
  }
  if (status === "success") {
    return {
      status: "settled",
      response: { success: true, transaction: evidence.hash, network },
      txHash: evidence.hash,
    };
  }
  return {
    status: "failed",
    response: {
      success: false,
      transaction: "",
      network,
      errorReason: status === "failed"
        ? REASON.SETTLE_EXACT_STELLAR_TRANSACTION_FAILED
        : REASON.SETTLE_EXACT_STELLAR_TRANSACTION_SUBMISSION_FAILED,
    },
    txHash: evidence.hash,
  };
}

function terminalFailure(
  network: string,
  terminal: Exclude<SubmissionTerminalStatus, "success"> | undefined,
  evidence?: SubmissionEvidence,
): SettlementResult {
  if (evidence?.stage === "approval") {
    return {
      success: false,
      transaction: "",
      network,
      amount: evidence.amount,
      errorReason: terminal === "failed"
        ? REASON.SETTLE_UPTO_STELLAR_APPROVAL_FAILED
        : REASON.SETTLE_UPTO_STELLAR_APPROVAL_SUBMISSION_FAILED,
    };
  }
  if (evidence?.stage === "transfer") {
    return {
      success: false,
      transaction: "",
      network,
      amount: evidence.amount,
      errorReason: terminal === "failed"
        ? REASON.SETTLE_UPTO_STELLAR_TRANSFER_FAILED
        : REASON.SETTLE_UPTO_STELLAR_TRANSFER_SUBMISSION_FAILED,
    };
  }
  return {
    success: false,
    errorReason: terminal === "failed"
      ? REASON.SETTLE_EXACT_STELLAR_TRANSACTION_FAILED
      : terminal === "rejected"
        ? REASON.SETTLE_EXACT_STELLAR_TRANSACTION_SUBMISSION_FAILED
        : REASON.UNEXPECTED_SETTLE_ERROR,
    transaction: "",
    network,
  };
}

const retryableApprovedReasons = new Set<unknown>([
  REASON.UNEXPECTED_VERIFY_ERROR,
  REASON.UNEXPECTED_SETTLE_ERROR,
  REASON.INVALID_NETWORK,
  REASON.INSUFFICIENT_FUNDS,
  REASON.INVALID_UPTO_STELLAR_PAYLOAD_SIMULATION_FAILED,
  REASON.INVALID_UPTO_STELLAR_PAYLOAD_FEE_EXCEEDS_MAXIMUM,
  REASON.INVALID_UPTO_STELLAR_PAYER_TRUSTLINE_MISSING,
  REASON.INVALID_UPTO_STELLAR_RECIPIENT_TRUSTLINE_MISSING,
  REASON.SETTLE_UPTO_STELLAR_TRANSFER_SUBMISSION_FAILED,
  REASON.SETTLE_UPTO_STELLAR_TRANSFER_FAILED,
  REASON.SETTLE_UPTO_STELLAR_TRANSACTION_SIGNING_FAILED,
  REASON.SETTLE_UPTO_STELLAR_FEE_BUMP_SIGNING_FAILED,
]);

function retryableApprovedFailure(response: SettlementResult): boolean {
  return response.success !== true && retryableApprovedReasons.has(response.errorReason);
}

export class SettlementStore {
  readonly #lockTimeoutMs: number;
  readonly #pollIntervalMs: number;
  readonly #active = new Set<string>();

  constructor(readonly pool: Pool, options: SettlementStoreOptions = {}) {
    this.#lockTimeoutMs = options.lockTimeoutMs ?? 65_000;
    this.#pollIntervalMs = options.pollIntervalMs ?? 100;
  }

  /** Read-only replay probe used before live verification. Atomic claim still
   * happens in `settle`, so an absent result is never treated as ownership. */
  async lookup(
    authKey: string,
    payloadHash: string,
    network: string,
  ): Promise<SettlementLookup> {
    const result = await this.pool.query<SettlementRow>(
      "select payload_hash, network, status, response from settlements where auth_key = $1",
      [authKey],
    );
    const row = result.rows[0];
    if (!row) return { state: "absent" };
    if (row.payload_hash !== payloadHash || row.network !== network) {
      throw new IdempotencyConflictError();
    }
    if (row.status === "approved") {
      const approvalTransaction = approvalFromResponse(row.response);
      if (!approvalTransaction) throw new Error("Approved settlement recovery evidence is malformed");
      return { state: "approved", approvalTransaction };
    }
    if (row.status !== "submitting" && row.response !== null) {
      return { state: "completed", response: row.response as SettlementResult };
    }
    return { state: "submitting" };
  }

  async settle(
    authKey: string,
    payloadHash: string,
    network: string,
    execute: SettlementExecution,
  ): Promise<SettlementResult> {
    const localDeadline = Date.now() + this.#lockTimeoutMs;
    while (this.#active.has(authKey)) {
      if (Date.now() > localDeadline) {
        throw new Error("Settlement ownership did not complete before lock timeout");
      }
      await timeout(this.#pollIntervalMs);
    }
    this.#active.add(authKey);
    try {
      const claim = await this.#claim(authKey, payloadHash, network);
      if (claim.state === "owner") {
        // `return await`, not `return`. A bare `return promise` inside `try`
        // completes the try block immediately, so `finally` would drop local
        // ownership the instant execution *starts* rather than when it ends —
        // defeating both #active guards in sweepStale() and letting this
        // process sweep a submission it is still making.
        return await this.#executeOwner(
          authKey,
          network,
          execute,
          claim.phase,
          claim.approvalTransaction,
        );
      }
      return await this.#waitForOutcome(authKey);
    } finally {
      this.#active.delete(authKey);
    }
  }

  async sweepStale(options: SweepOptions): Promise<number> {
    const stale = await this.pool.query<{
      auth_key: string;
      network: string;
      tx_hash: string | null;
      response: unknown | null;
    }>(
      "select auth_key, network, tx_hash, response from settlements where status = 'submitting' and created_at < now() - ($1 * interval '1 millisecond') and tx_hash is not null",
      [options.staleAfterMs],
    );
    let swept = 0;
    for (const row of stale.rows) {
      // This service is intentionally single-instance. An in-memory active
      // owner must never race its own sweeper even if its RPC path is slow.
      if (this.#active.has(row.auth_key)) continue;
      const evidence = evidenceFromResponse(row.response, row.tx_hash);
      if (!evidence) continue;
      const status = await options.getTransaction(row.network, evidence);
      if (status === "indeterminate") continue;
      if (this.#active.has(row.auth_key)) continue;
      swept += await this.reconcileSubmitted(row.auth_key, row.network, evidence, status);
    }
    return swept;
  }

  async pendingSubmissions(): Promise<PendingSubmission[]> {
    const result = await this.pool.query<{
      auth_key: string;
      network: string;
      tx_hash: string | null;
      response: unknown | null;
    }>(
      "select auth_key, network, tx_hash, response from settlements where status = 'submitting' and tx_hash is not null",
    );
    return result.rows.map((row) => {
      const evidence = evidenceFromResponse(row.response, row.tx_hash);
      if (!evidence) throw new Error("Submitting settlement evidence is malformed");
      return { authKey: row.auth_key, network: row.network, evidence };
    });
  }

  async #claim(
    authKey: string,
    payloadHash: string,
    network: string,
  ): Promise<
    | Readonly<{ state: "owner"; phase: "submitting"; approvalTransaction?: undefined }>
    | Readonly<{ state: "owner"; phase: "approved"; approvalTransaction: string }>
    | Readonly<{ state: "wait" }>
  > {
    const client = await this.pool.connect();
    try {
      await client.query("begin");
      await client.query("select pg_advisory_xact_lock(hashtext($1))", [authKey]);
      const existing = await client.query<SettlementRow>(
        "select payload_hash, network, status, response from settlements where auth_key = $1",
        [authKey],
      );
      const row = existing.rows[0];
      if (row) {
        if (row.payload_hash !== payloadHash || row.network !== network) {
          throw new IdempotencyConflictError();
        }
        if (row.status === "approved") {
          const approvalTransaction = approvalFromResponse(row.response);
          if (!approvalTransaction) throw new Error("Approved settlement recovery evidence is malformed");
          await client.query("commit");
          return { state: "owner", phase: "approved", approvalTransaction };
        }
        await client.query("commit");
        return { state: "wait" };
      }
      await client.query(
        "insert into settlements(auth_key, payload_hash, network, status) values ($1, $2, $3, 'submitting')",
        [authKey, payloadHash, network],
      );
      await client.query("commit");
      return { state: "owner", phase: "submitting" };
    } catch (error) {
      await client.query("rollback");
      throw error;
    } finally {
      client.release();
    }
  }

  async #executeOwner(
    authKey: string,
    network: string,
    execute: SettlementExecution,
    phase: "submitting" | "approved",
    recoveredApprovalTransaction?: string,
  ): Promise<SettlementResult> {
    let evidence: SubmissionEvidence | undefined;
    let terminal: SubmissionTerminalStatus | undefined;
    let approved = phase === "approved";
    let approvalTransaction = recoveredApprovalTransaction;
    let response: SettlementResult;
    try {
      response = await execute({
        phase,
        ...(approvalTransaction === undefined ? {} : { approvalTransaction }),
        recordSubmitted: async (submitted) => {
          await this.recordSubmitted(authKey, submitted);
          evidence = submitted;
          terminal = undefined;
        },
        recordApproved: async (approval) => {
          await this.recordApproved(authKey, approval);
          approved = true;
          approvalTransaction = approval.transaction;
          evidence = undefined;
          terminal = undefined;
        },
        recordTerminal: (status) => {
          terminal = status;
        },
        reconcileSubmitted: async (status) => {
          if (!evidence) throw new Error("Settlement submission evidence is unavailable");
          await this.reconcileSubmitted(authKey, network, evidence, status);
        },
      });
    } catch (error) {
      if (terminal === "success" && evidence) {
        const outcome = reconciledOutcome(network, evidence, "success");
        await this.#applyOutcome(authKey, outcome);
        if (outcome.status === "settled") return outcome.response;
        throw error;
      }
      if (approved && (!evidence || (evidence.stage === "transfer" && terminal === "rejected"))) {
        if (!approvalTransaction) throw new Error("Approved settlement recovery evidence is unavailable");
        await this.#restoreApproved(authKey, approvalTransaction);
        throw error;
      }
      // With no terminal verdict, submitted bytes are ambiguous. Keep the
      // record in `submitting` for the channel quarantine and sweeper.
      if (evidence && terminal === undefined) throw error;
      await this.#complete(authKey, "failed", terminalFailure(
        network,
        terminal === "success" ? undefined : terminal,
        evidence,
      ));
      throw error;
    }

    if (terminal === "success" && response.success !== true && evidence) {
      const outcome = reconciledOutcome(network, evidence, "success");
      await this.#applyOutcome(authKey, outcome);
      return outcome.status === "settled" ? outcome.response : response;
    }
    if ((terminal === "failed" || terminal === "rejected") && response.success === true) {
      response = terminalFailure(network, terminal, evidence);
    }

    if (approved && response.success !== true) {
      if (!evidence || (evidence.stage === "transfer" && terminal === "rejected")) {
        if (evidence?.stage === "transfer" || retryableApprovedFailure(response)) {
          if (!approvalTransaction) throw new Error("Approved settlement recovery evidence is unavailable");
          await this.#restoreApproved(authKey, approvalTransaction);
          return response;
        }
      }
    }

    // A failed result after bytes were sent but before a terminal RPC verdict
    // stays `submitting`; it is unsafe to send either transaction again.
    if (response.success !== true && evidence && terminal === undefined) return response;

    await this.#complete(authKey, responseStatus(response), response);
    return response;
  }

  /** Persist enough evidence to reconcile a lost send/poll response safely. */
  async recordSubmitted(authKey: string, evidence: SubmissionEvidence): Promise<void> {
    if (!isSubmissionEvidence(evidence)) throw new TypeError("submission evidence is invalid");
    const result = await this.pool.query(
      "update settlements set status = 'submitting', tx_hash = $2, response = $3::jsonb, completed_at = null where auth_key = $1 and status in ('submitting', 'approved')",
      [authKey, evidence.hash, JSON.stringify({ submission: evidence })],
    );
    if (result.rowCount !== 1) {
      throw new Error("Submitting settlement record is unavailable");
    }
  }

  /** Mark tx1 final before any tx2 preparation or network read. */
  async recordApproved(
    authKey: string,
    approval: Readonly<{ transaction: string }>,
  ): Promise<void> {
    if (!/^[0-9a-f]{64}$/u.test(approval.transaction)) {
      throw new TypeError("approval transaction is invalid");
    }
    const result = await this.pool.query(
      "update settlements set status = 'approved', response = $2::jsonb, tx_hash = null, completed_at = null where auth_key = $1 and status = 'submitting'",
      [authKey, JSON.stringify({ approval })],
    );
    if (result.rowCount !== 1) throw new Error("Submitting settlement could not be marked approved");
  }

  async reconcileSubmitted(
    authKey: string,
    network: string,
    evidence: SubmissionEvidence,
    status: Exclude<ChainTransactionStatus, "indeterminate">,
  ): Promise<number> {
    if (!isSubmissionEvidence(evidence)) throw new TypeError("submission evidence is invalid");
    const outcome = reconciledOutcome(network, evidence, status);
    const result = await this.pool.query(
      "update settlements set status = $2, response = $3::jsonb, tx_hash = $4, completed_at = case when $2 in ('settled', 'failed') then now() else null end where auth_key = $1 and network = $5 and status = 'submitting' and tx_hash = $6",
      [
        authKey,
        outcome.status,
        JSON.stringify(outcome.response),
        outcome.txHash,
        network,
        evidence.hash,
      ],
    );
    return result.rowCount ?? 0;
  }

  async #complete(authKey: string, status: SettlementStatus, response: SettlementResult): Promise<void> {
    const result = await this.pool.query(
      "update settlements set status = $2, response = $3::jsonb, tx_hash = coalesce($4, tx_hash), completed_at = now() where auth_key = $1 and status in ('submitting', 'approved')",
      [authKey, status, JSON.stringify(response), transactionHash(response)],
    );
    if (result.rowCount !== 1) {
      throw new Error("Submitting settlement record could not be completed");
    }
  }

  async #restoreApproved(authKey: string, approvalTransaction: string): Promise<void> {
    const result = await this.pool.query(
      "update settlements set status = 'approved', response = $2::jsonb, tx_hash = null, completed_at = null where auth_key = $1 and status in ('submitting', 'approved')",
      [authKey, JSON.stringify({ approval: { transaction: approvalTransaction } })],
    );
    if (result.rowCount !== 1) throw new Error("Settlement could not be restored to approved");
  }

  async #applyOutcome(authKey: string, outcome: ReconciledOutcome): Promise<void> {
    const result = await this.pool.query(
      "update settlements set status = $2, response = $3::jsonb, tx_hash = $4, completed_at = case when $2 in ('settled', 'failed') then now() else null end where auth_key = $1 and status in ('submitting', 'approved')",
      [authKey, outcome.status, JSON.stringify(outcome.response), outcome.txHash],
    );
    if (result.rowCount !== 1) throw new Error("Settlement reconciliation outcome could not be stored");
  }

  async #waitForOutcome(authKey: string): Promise<SettlementResult> {
    const deadline = Date.now() + this.#lockTimeoutMs;
    while (Date.now() <= deadline) {
      const result = await this.pool.query<SettlementRow>(
        "select status, response from settlements where auth_key = $1",
        [authKey],
      );
      const row = result.rows[0];
      if (row && (row.status === "settled" || row.status === "failed") && row.response !== null) {
        return row.response as SettlementResult;
      }
      await timeout(this.#pollIntervalMs);
    }
    const final = await this.pool.query<SettlementRow>(
      "select status, response from settlements where auth_key = $1",
      [authKey],
    );
    const row = final.rows[0];
    if (row && (row.status === "settled" || row.status === "failed") && row.response !== null) {
      return row.response as SettlementResult;
    }
    throw new Error("Settlement ownership did not complete before lock timeout");
  }
}

export function createSettlementStore(pool: Pool, options?: SettlementStoreOptions): SettlementStore {
  return new SettlementStore(pool, options);
}
