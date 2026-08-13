import { AsyncLocalStorage } from "node:async_hooks";
import { FeeBumpTransaction, TransactionBuilder } from "@stellar/stellar-sdk";

import type {
  SubmissionEvidence,
  SubmissionTerminalStatus,
} from "./idempotency.js";

export type SubmissionObserverCallbacks = Readonly<{
  recordSubmitted(evidence: SubmissionEvidence): Promise<void>;
  recordTerminal(status: SubmissionTerminalStatus): void;
}>;

type SubmissionContext = {
  rpcUrl: string;
  networkPassphrase: string;
  callbacks: SubmissionObserverCallbacks;
  evidence?: SubmissionEvidence;
};

type RpcRequest = Readonly<{
  method?: unknown;
  params?: { transaction?: unknown; hash?: unknown };
}>;

const contexts = new AsyncLocalStorage<SubmissionContext>();
let downstreamFetch: typeof fetch = globalThis.fetch.bind(globalThis);

const requestUrl = (input: Parameters<typeof fetch>[0]): string =>
  new URL(input instanceof Request ? input.url : input.toString()).href;

const requestBody = (_input: Parameters<typeof fetch>[0], init?: RequestInit): string | undefined =>
  typeof init?.body === "string" ? init.body : undefined;

function observedRequest(
  context: SubmissionContext,
  input: Parameters<typeof fetch>[0],
  init?: RequestInit,
): RpcRequest | undefined {
  try {
    if (requestUrl(input) !== new URL(context.rpcUrl).href) return undefined;
  } catch {
    return undefined;
  }
  const method = init?.method ?? (input instanceof Request ? input.method : "GET");
  if (method.toUpperCase() !== "POST") return undefined;
  const body = requestBody(input, init);
  if (!body) return undefined;
  try {
    return JSON.parse(body) as RpcRequest;
  } catch {
    return undefined;
  }
}

function transactionEvidence(
  context: SubmissionContext,
  request: RpcRequest,
): SubmissionEvidence | undefined {
  if (request.method !== "sendTransaction" || typeof request.params?.transaction !== "string") {
    return undefined;
  }
  try {
    const decoded = TransactionBuilder.fromXDR(
      request.params.transaction,
      context.networkPassphrase,
    );
    const inner = decoded instanceof FeeBumpTransaction ? decoded.innerTransaction : decoded;
    const source = "source" in inner ? inner.source : undefined;
    const maxTime = "timeBounds" in inner ? inner.timeBounds?.maxTime : undefined;
    if (typeof source !== "string" || typeof maxTime !== "string" || !/^\d+$/u.test(maxTime)) {
      return undefined;
    }
    const maxTimeSeconds = Number(maxTime);
    if (!Number.isSafeInteger(maxTimeSeconds)) return undefined;
    return {
      hash: Buffer.from(decoded.hash()).toString("hex"),
      source,
      submittedAtMs: Date.now(),
      expiresAtMs: maxTimeSeconds === 0 ? null : maxTimeSeconds * 1_000,
    };
  } catch {
    return undefined;
  }
}

async function jsonResult(response: Response): Promise<Record<string, unknown> | undefined> {
  if (!response.ok) return undefined;
  try {
    const body = await response.clone().json() as { result?: unknown };
    return body.result !== null && typeof body.result === "object" && !Array.isArray(body.result)
      ? body.result as Record<string, unknown>
      : undefined;
  } catch {
    // The SDK consumes the untouched response and remains authoritative for
    // malformed RPC response handling.
    return undefined;
  }
}

const observedFetch: typeof fetch = async (input, init) => {
  const context = contexts.getStore();
  if (!context) return downstreamFetch(input, init);

  const request = observedRequest(context, input, init);
  if (!request) return downstreamFetch(input, init);

  const evidence = transactionEvidence(context, request);
  if (request.method === "sendTransaction" && !evidence) {
    // Never permit a transaction to leave this process unless its immutable
    // hash, channel source and expiry have been derived for durable replay
    // reconciliation.
    throw new Error("Stellar submission evidence could not be derived");
  }
  if (evidence) {
    // The hash is deterministic from signed XDR plus the network passphrase.
    // Persist before forwarding the first submission byte so a lost response
    // never strands an unreconcilable replay record.
    await context.callbacks.recordSubmitted(evidence);
    context.evidence = evidence;

    const response = await downstreamFetch(input, init);
    const result = await jsonResult(response);
    if (
      result?.status === "PENDING" &&
      typeof result.hash === "string" &&
      /^[0-9a-f]{64}$/iu.test(result.hash) &&
      result.hash.toLowerCase() !== evidence.hash
    ) {
      throw new Error("Soroban RPC returned an unexpected transaction hash");
    }
    if (result?.status === "ERROR" || result?.status === "TRY_AGAIN_LATER") {
      context.callbacks.recordTerminal("rejected");
    }
    return response;
  }

  const response = await downstreamFetch(input, init);
  if (
    request.method === "getTransaction" &&
    context.evidence &&
    typeof request.params?.hash === "string" &&
    request.params.hash.toLowerCase() === context.evidence.hash
  ) {
    const result = await jsonResult(response);
    if (result?.status === "SUCCESS") context.callbacks.recordTerminal("success");
    if (result?.status === "FAILED") context.callbacks.recordTerminal("failed");
  }
  return response;
};

function installObserver(): void {
  if (globalThis.fetch === observedFetch) return;
  downstreamFetch = globalThis.fetch.bind(globalThis);
  globalThis.fetch = observedFetch;
}

/**
 * Observe only this async settlement's Soroban submission and confirmation.
 * AsyncLocalStorage isolates concurrent engines; unrelated fetches pass
 * byte-for-byte through to the previously installed implementation.
 */
export async function withRpcSubmissionObserver<T>(
  rpcUrl: string,
  networkPassphrase: string,
  callbacks: SubmissionObserverCallbacks,
  operation: () => Promise<T>,
): Promise<T> {
  installObserver();
  return contexts.run({ rpcUrl, networkPassphrase, callbacks }, operation);
}
