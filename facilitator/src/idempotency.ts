import { createHash } from "node:crypto";

import type { Pool } from "pg";
import { Address, Networks, scValToNative, TransactionBuilder } from "@stellar/stellar-sdk";
import { REASON } from "./reasons.js";

export type ReplayIdentity = Readonly<{ payer: string; nonce: string | bigint }>;
export type SettlementStatus = "submitting" | "settled" | "failed";
export type SubmissionEvidence = Readonly<{
  hash: string;
  source: string;
  submittedAtMs: number;
  expiresAtMs: number | null;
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
  recordSubmitted: (evidence: SubmissionEvidence) => Promise<void>;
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
  return typeof evidence.hash === "string" && /^[0-9a-f]{64}$/u.test(evidence.hash) &&
    typeof evidence.source === "string" && /^G[A-Z2-7]{55}$/u.test(evidence.source) &&
    typeof evidence.submittedAtMs === "number" && Number.isSafeInteger(evidence.submittedAtMs) &&
    evidence.submittedAtMs >= 0 &&
    (evidence.expiresAtMs === null || (
      typeof evidence.expiresAtMs === "number" &&
      Number.isSafeInteger(evidence.expiresAtMs) &&
      evidence.expiresAtMs >= evidence.submittedAtMs
    ));
}

function evidenceFromResponse(response: unknown, txHash?: string | null): SubmissionEvidence | undefined {
  if (response === null || typeof response !== "object" || Array.isArray(response)) return undefined;
  const evidence = (response as Record<string, unknown>).submission;
  if (!isSubmissionEvidence(evidence)) return undefined;
  return txHash && evidence.hash !== txHash ? undefined : evidence;
}

function reconciledResponse(
  network: string,
  evidence: SubmissionEvidence,
  status: Exclude<ChainTransactionStatus, "indeterminate">,
): SettlementResult {
  if (status === "success") {
    return { success: true, transaction: evidence.hash, network };
  }
  return {
    success: false,
    transaction: "",
    network,
    errorReason: status === "failed"
      ? REASON.SETTLE_EXACT_STELLAR_TRANSACTION_FAILED
      : REASON.SETTLE_EXACT_STELLAR_TRANSACTION_SUBMISSION_FAILED,
  };
}

function terminalFailure(
  network: string,
  terminal: Exclude<SubmissionTerminalStatus, "success"> | undefined,
): SettlementResult {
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
    if (await this.#claim(authKey, payloadHash, network)) {
      return this.#executeOwner(authKey, network, execute);
    }
    return this.#waitForOutcome(authKey);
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

  async #claim(authKey: string, payloadHash: string, network: string): Promise<boolean> {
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
        await client.query("commit");
        return false;
      }
      await client.query(
        "insert into settlements(auth_key, payload_hash, network, status) values ($1, $2, $3, 'submitting')",
        [authKey, payloadHash, network],
      );
      await client.query("commit");
      return true;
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
  ): Promise<SettlementResult> {
    this.#active.add(authKey);
    let evidence: SubmissionEvidence | undefined;
    let terminal: SubmissionTerminalStatus | undefined;
    try {
      let response: SettlementResult;
      try {
        response = await execute({
          recordSubmitted: async (submitted) => {
            evidence = submitted;
            await this.recordSubmitted(authKey, submitted);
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
          response = reconciledResponse(network, evidence, "success");
          await this.#complete(authKey, "settled", response);
          return response;
        }
        if (!evidence || terminal !== undefined) {
          await this.#complete(authKey, "failed", terminalFailure(
            network,
            terminal === "success" ? undefined : terminal,
          ));
        }
        throw error;
      }

      if (terminal === "success" && response.success !== true && evidence) {
        response = reconciledResponse(network, evidence, "success");
      } else if ((terminal === "failed" || terminal === "rejected") && response.success === true) {
        response = terminalFailure(network, terminal);
      }

      // A failed result after the transaction bytes were sent but before a
      // terminal RPC verdict is ambiguous. Preserve `submitting`; the engine
      // keeps that channel quarantined and reconciles it asynchronously.
      if (response.success !== true && evidence && terminal === undefined) return response;

      await this.#complete(authKey, responseStatus(response), response);
      return response;
    } finally {
      this.#active.delete(authKey);
    }
  }

  /** Persist enough evidence to reconcile a lost send/poll response safely. */
  async recordSubmitted(authKey: string, evidence: SubmissionEvidence): Promise<void> {
    if (!isSubmissionEvidence(evidence)) throw new TypeError("submission evidence is invalid");
    const result = await this.pool.query(
      "update settlements set tx_hash = $2, response = $3::jsonb where auth_key = $1 and status = 'submitting'",
      [authKey, evidence.hash, JSON.stringify({ submission: evidence })],
    );
    if (result.rowCount !== 1) {
      throw new Error("Submitting settlement record is unavailable");
    }
  }

  async reconcileSubmitted(
    authKey: string,
    network: string,
    evidence: SubmissionEvidence,
    status: Exclude<ChainTransactionStatus, "indeterminate">,
  ): Promise<number> {
    if (!isSubmissionEvidence(evidence)) throw new TypeError("submission evidence is invalid");
    const response = reconciledResponse(network, evidence, status);
    const result = await this.pool.query(
      "update settlements set status = $2, response = $3::jsonb, tx_hash = $4, completed_at = now() where auth_key = $1 and network = $5 and status = 'submitting' and tx_hash = $4",
      [
        authKey,
        responseStatus(response),
        JSON.stringify(response),
        evidence.hash,
        network,
      ],
    );
    return result.rowCount ?? 0;
  }

  async #complete(authKey: string, status: SettlementStatus, response: SettlementResult): Promise<void> {
    const result = await this.pool.query(
      "update settlements set status = $2, response = $3::jsonb, tx_hash = coalesce($4, tx_hash), completed_at = now() where auth_key = $1 and status = 'submitting'",
      [authKey, status, JSON.stringify(response), transactionHash(response)],
    );
    if (result.rowCount !== 1) {
      throw new Error("Submitting settlement record could not be completed");
    }
  }

  async #waitForOutcome(authKey: string): Promise<SettlementResult> {
    const deadline = Date.now() + this.#lockTimeoutMs;
    while (Date.now() <= deadline) {
      const result = await this.pool.query<SettlementRow>(
        "select status, response from settlements where auth_key = $1",
        [authKey],
      );
      const row = result.rows[0];
      if (row && row.status !== "submitting" && row.response !== null) {
        return row.response as SettlementResult;
      }
      await timeout(this.#pollIntervalMs);
    }
    const final = await this.pool.query<SettlementRow>(
      "select status, response from settlements where auth_key = $1",
      [authKey],
    );
    const row = final.rows[0];
    if (row && row.status !== "submitting" && row.response !== null) {
      return row.response as SettlementResult;
    }
    throw new Error("Settlement ownership did not complete before lock timeout");
  }
}

export function createSettlementStore(pool: Pool, options?: SettlementStoreOptions): SettlementStore {
  return new SettlementStore(pool, options);
}
