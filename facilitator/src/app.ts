import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { PaymentPayloadV2Schema, PaymentRequirementsV2Schema } from "@x402/core/schemas";

import type { ChannelHealth } from "./channels.js";
import type {
  SettlementContext,
  StellarNetwork,
  SupportedKindsResponse,
  UpstreamSettleResponse,
} from "./engine.js";
import {
  canonicalPayloadHash,
  IdempotencyConflictError,
  replayKey as stellarReplayKey,
  ReplayExtractionError,
  type SettlementExecution,
  type SettlementResult,
} from "./idempotency.js";
import { REASON, reason as normalizeReason, type RejectionReason } from "./reasons.js";

const MAX_PAYMENT_BODY_BYTES = 256 * 1024;

type VerifyResponse = Readonly<{
  isValid: boolean;
  payer?: string;
  invalidReason?: string;
  invalidMessage?: string;
  [key: string]: unknown;
}>;

export type NetworkHealth = Readonly<{
  rpc: "ok" | "error";
  horizon: "ok" | "error";
  ledgerDrift: number | null;
  channels: ChannelHealth[];
}>;

export interface AppEngine {
  readonly network: StellarNetwork;
  verify(payload: unknown, requirements: unknown): Promise<VerifyResponse>;
  settle(
    payload: unknown,
    requirements: unknown,
    context?: SettlementContext,
  ): Promise<UpstreamSettleResponse>;
  supportedKinds(): SupportedKindsResponse | { error: typeof REASON.AUTHENTICATION_NOT_CONFIGURED };
  health(): Promise<NetworkHealth>;
}

export interface AppSettlementStore {
  settle(
    authKey: string,
    payloadHash: string,
    network: string,
    execute: SettlementExecution,
  ): Promise<SettlementResult>;
  lookup?(
    authKey: string,
    payloadHash: string,
    network: string,
  ): Promise<
    | { state: "absent" }
    | { state: "submitting" }
    | { state: "completed"; response: SettlementResult }
  >;
}

export interface AppDependencies {
  checkDb?: () => Promise<void>;
  engines?: Iterable<AppEngine>;
  settlementStore?: AppSettlementStore;
  replayKey?: (payload: unknown) => string;
}

type PaymentRequest = Readonly<{
  x402Version: 2;
  paymentPayload: Record<string, unknown>;
  paymentRequirements: Record<string, unknown> & { network: string };
}>;

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;

function fallbackNetwork(engines: ReadonlyMap<string, AppEngine>): StellarNetwork {
  return engines.keys().next().value as StellarNetwork | undefined ?? "stellar:testnet";
}

function settleFailure(network: string, errorReason: RejectionReason): UpstreamSettleResponse {
  return { success: false, transaction: "", network, errorReason };
}

function normalizeSettlementResponse(
  response: SettlementResult,
  network: string,
): SettlementResult {
  if (
    response.success === true &&
    typeof response.transaction === "string" &&
    response.transaction.length > 0
  ) {
    return { ...response, success: true, transaction: response.transaction, network };
  }
  return {
    ...response,
    success: false,
    network,
    transaction: "",
    errorReason: normalizeReason(response.errorReason, "settlement"),
  };
}

function requirementsMatch(
  payload: Record<string, unknown>,
  requirements: Record<string, unknown>,
): boolean {
  return canonicalPayloadHash(payload.accepted) === canonicalPayloadHash(requirements);
}

function mismatchReason(
  payload: Record<string, unknown>,
  requirements: Record<string, unknown>,
): RejectionReason {
  const accepted = asRecord(payload.accepted);
  return accepted?.network !== requirements.network
    ? REASON.NETWORK_MISMATCH
    : REASON.INVALID_PAYMENT_REQUIREMENTS;
}

async function parsePaymentRequest(context: Context): Promise<
  | { request: PaymentRequest }
  | { reason: RejectionReason; network?: string }
> {
  let body: unknown;
  try {
    body = await context.req.json();
  } catch {
    return { reason: REASON.INVALID_PAYLOAD };
  }
  const record = asRecord(body);
  if (!record) return { reason: REASON.INVALID_PAYLOAD };

  const requirementsRecord = asRecord(record.paymentRequirements);
  const network = typeof requirementsRecord?.network === "string"
    ? requirementsRecord.network
    : undefined;
  if (record.x402Version === undefined) return { reason: REASON.INVALID_PAYLOAD, network };
  if (record.x402Version !== 2) {
    return { reason: REASON.INVALID_X402_VERSION, network };
  }

  const payload = PaymentPayloadV2Schema.safeParse(record.paymentPayload);
  if (!payload.success) return { reason: REASON.INVALID_PAYLOAD, network };
  const requirements = PaymentRequirementsV2Schema.safeParse(record.paymentRequirements);
  if (!requirements.success) return { reason: REASON.INVALID_PAYMENT_REQUIREMENTS, network };
  if (requirements.data.scheme !== "exact") {
    return { reason: REASON.INVALID_SCHEME, network: requirements.data.network };
  }

  return {
    request: {
      x402Version: 2,
      paymentPayload: payload.data,
      paymentRequirements: requirements.data,
    },
  };
}

function paymentBodyLimit(kind: "verify" | "settle", engines: ReadonlyMap<string, AppEngine>) {
  return bodyLimit({
    maxSize: MAX_PAYMENT_BODY_BYTES,
    onError: (context) => kind === "verify"
      ? context.json({ isValid: false, invalidReason: REASON.INVALID_PAYLOAD })
      : context.json(settleFailure(fallbackNetwork(engines), REASON.INVALID_PAYLOAD)),
  });
}

export function createApp(deps: AppDependencies) {
  const app = new Hono();
  const engines = new Map<string, AppEngine>();
  for (const engine of deps.engines ?? []) {
    if (engines.has(engine.network)) throw new Error(`duplicate engine for ${engine.network}`);
    engines.set(engine.network, engine);
  }

  app.get("/supported", (context) => {
    const kinds: SupportedKindsResponse["kinds"] = [];
    const signers = new Set<string>();
    for (const engine of engines.values()) {
      const supported = engine.supportedKinds();
      if ("error" in supported) {
        return context.json({ errorReason: REASON.AUTHENTICATION_NOT_CONFIGURED }, 503);
      }
      kinds.push(...supported.kinds);
      for (const signer of supported.signers["stellar:*"]) signers.add(signer);
    }
    return context.json({ kinds, extensions: [], signers: { "stellar:*": [...signers] } });
  });

  app.post("/verify", paymentBodyLimit("verify", engines), async (context) => {
    const parsed = await parsePaymentRequest(context);
    if ("reason" in parsed) {
      return context.json({ isValid: false, invalidReason: parsed.reason });
    }
    const { paymentPayload, paymentRequirements } = parsed.request;
    const engine = engines.get(paymentRequirements.network);
    if (!engine) {
      return context.json({ isValid: false, invalidReason: REASON.INVALID_NETWORK });
    }
    if (!requirementsMatch(paymentPayload, paymentRequirements)) {
      return context.json({
        isValid: false,
        invalidReason: mismatchReason(paymentPayload, paymentRequirements),
      });
    }
    try {
      const response = await engine.verify(paymentPayload, paymentRequirements);
      if (response.isValid) return context.json(response);
      return context.json({
        ...response,
        invalidReason: normalizeReason(response.invalidReason, "verification"),
      });
    } catch {
      return context.json({ isValid: false, invalidReason: REASON.UNEXPECTED_VERIFY_ERROR });
    }
  });

  app.post("/settle", paymentBodyLimit("settle", engines), async (context) => {
    const parsed = await parsePaymentRequest(context);
    if ("reason" in parsed) {
      return context.json(settleFailure(parsed.network ?? fallbackNetwork(engines), parsed.reason));
    }
    const { paymentPayload, paymentRequirements } = parsed.request;
    const network = paymentRequirements.network;
    const engine = engines.get(network);
    if (!engine) return context.json(settleFailure(network, REASON.INVALID_NETWORK));
    if (!requirementsMatch(paymentPayload, paymentRequirements)) {
      return context.json(settleFailure(
        network,
        mismatchReason(paymentPayload, paymentRequirements),
      ));
    }
    if (!deps.settlementStore) {
      return context.json(settleFailure(network, REASON.UNEXPECTED_SETTLE_ERROR));
    }

    try {
      const authKey = (deps.replayKey ?? stellarReplayKey)(paymentPayload);
      const payloadHash = canonicalPayloadHash({ paymentPayload, paymentRequirements });
      const existing = await deps.settlementStore.lookup?.(authKey, payloadHash, network);
      if (existing?.state === "completed") return context.json(existing.response);
      if (existing?.state === "submitting") {
        const response = await deps.settlementStore.settle(
          authKey,
          payloadHash,
          network,
          async () => {
            throw new Error("A submitting replay record unexpectedly became claimable");
          },
        );
        return context.json(response);
      }

      // Verification is read-only. Run it before minting durable replay state
      // or consuming a bounded settlement channel so malformed unique nonces
      // cannot grow either resource.
      const verified = await engine.verify(paymentPayload, paymentRequirements);
      if (!verified.isValid) {
        return context.json({
          ...settleFailure(
            network,
            normalizeReason(verified.invalidReason, "verification"),
          ),
          ...(typeof verified.payer === "string" ? { payer: verified.payer } : {}),
        });
      }
      const response = await deps.settlementStore.settle(
        authKey,
        payloadHash,
        network,
        async (settlementContext) => normalizeSettlementResponse(
          await engine.settle(
            paymentPayload,
            paymentRequirements,
            settlementContext,
          ) as SettlementResult,
          network,
        ),
      );
      return context.json(response);
    } catch (error) {
      const errorReason = error instanceof ReplayExtractionError
        ? REASON.INVALID_EXACT_STELLAR_PAYLOAD_MALFORMED
        : error instanceof IdempotencyConflictError
          ? REASON.INVALID_TRANSACTION_STATE
          : REASON.UNEXPECTED_SETTLE_ERROR;
      return context.json(settleFailure(network, errorReason));
    }
  });

  app.get("/health", async (context) => {
    let status: "ok" | "degraded" = "ok";
    let db = deps.checkDb ? "ok" : "not_configured";
    if (deps.checkDb) {
      try {
        await deps.checkDb();
      } catch {
        status = "degraded";
        db = "error";
      }
    }

    const networks: Record<string, NetworkHealth> = {};
    await Promise.all([...engines.values()].map(async (engine) => {
      try {
        const health = await engine.health();
        networks[engine.network] = health;
        if (
          health.rpc !== "ok" ||
          health.horizon !== "ok" ||
          health.channels.some((channel) => !channel.ok)
        ) status = "degraded";
      } catch {
        status = "degraded";
        networks[engine.network] = {
          rpc: "error",
          horizon: "error",
          ledgerDrift: null,
          channels: [],
        };
      }
    }));

    return context.json({
      status,
      service: "x402-stellar-facilitator",
      networks: engines.size === 0 ? [] : networks,
      db,
    });
  });

  app.notFound((context) => context.json({ error: "not_found" }, 404));
  app.onError((_error, context) => context.json({ error: "internal_error" }, 500));

  return app;
}
