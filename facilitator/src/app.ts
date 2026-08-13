import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { PaymentPayloadV2Schema, PaymentRequirementsV2Schema } from "@x402/core/schemas";

import {
  InvalidDiscoveryCursorError,
  type BazaarCatalog,
  type CatalogOutcome,
} from "./bazaar/index.js";
import { withExtensionResponse } from "./bazaar/extension-response.js";
import {
  sanitizeBazaarPayloadForCore,
  validateForVerify,
} from "./bazaar/ingest.js";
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
  catalog?: BazaarCatalog;
}

type PaymentRequest = Readonly<{
  x402Version: 2;
  paymentPayload: Record<string, unknown>;
  catalogPayload: unknown;
  catalogOutcome?: CatalogOutcome;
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
  | {
    reason: RejectionReason;
    network?: string;
    catalogOutcome?: CatalogOutcome;
  }
> {
  let body: unknown;
  try {
    body = await context.req.json();
  } catch {
    return { reason: REASON.INVALID_PAYLOAD };
  }
  const record = asRecord(body);
  if (!record) return { reason: REASON.INVALID_PAYLOAD };

  const catalogOutcome = validateForVerify(record.paymentPayload);
  const requirementsRecord = asRecord(record.paymentRequirements);
  const network = typeof requirementsRecord?.network === "string"
    ? requirementsRecord.network
    : undefined;
  if (record.x402Version === undefined) {
    return { reason: REASON.INVALID_PAYLOAD, network, catalogOutcome };
  }
  if (record.x402Version !== 2) {
    return { reason: REASON.INVALID_X402_VERSION, network, catalogOutcome };
  }

  const payload = PaymentPayloadV2Schema.safeParse(
    sanitizeBazaarPayloadForCore(record.paymentPayload),
  );
  if (!payload.success) return { reason: REASON.INVALID_PAYLOAD, network, catalogOutcome };
  const requirements = PaymentRequirementsV2Schema.safeParse(record.paymentRequirements);
  if (!requirements.success) {
    return { reason: REASON.INVALID_PAYMENT_REQUIREMENTS, network, catalogOutcome };
  }
  if (requirements.data.scheme !== "exact") {
    return {
      reason: REASON.INVALID_SCHEME,
      network: requirements.data.network,
      catalogOutcome,
    };
  }

  return {
    request: {
      x402Version: 2,
      paymentPayload: payload.data,
      catalogPayload: record.paymentPayload,
      catalogOutcome,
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

function paymentJson(
  context: Context,
  value: Record<string, unknown>,
  outcome: CatalogOutcome | undefined,
): Response {
  return withExtensionResponse(context.json(value), outcome);
}

async function catalogSuccessfulSettlement(
  catalog: BazaarCatalog | undefined,
  request: PaymentRequest,
  response: SettlementResult,
): Promise<CatalogOutcome | undefined> {
  if (
    response.success !== true ||
    typeof response.transaction !== "string" ||
    response.transaction.length === 0 ||
    request.catalogOutcome === undefined
  ) return request.catalogOutcome;
  if (!catalog) return request.catalogOutcome;
  try {
    return await catalog.catalog(
      request.catalogPayload,
      request.paymentRequirements,
      response.transaction,
    ) ?? request.catalogOutcome;
  } catch {
    return request.catalogOutcome.status === "rejected"
      ? request.catalogOutcome
      : { status: "processing" };
  }
}

type DiscoveryFilters = Readonly<{
  type?: "http" | "mcp";
  payTo?: string;
  scheme?: string;
  network?: string;
  extensions?: string;
}>;

type ParsedDiscovery<T> = { value: T } | { reason: RejectionReason };

function boundedInteger(
  value: string | undefined,
  fallback: number,
  minimum: number,
  maximum: number,
  reason: RejectionReason,
): ParsedDiscovery<number> {
  if (value === undefined) return { value: fallback };
  if (!/^\d+$/u.test(value)) return { reason };
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= minimum && parsed <= maximum
    ? { value: parsed }
    : { reason };
}

function validFilter(value: string, maximum: number): boolean {
  return value.length > 0 && value.length <= maximum && !/[\x00-\x1f\x7f]/u.test(value);
}

function discoveryFilters(context: Context): ParsedDiscovery<DiscoveryFilters> {
  const type = context.req.query("type");
  if (type !== undefined && type !== "http" && type !== "mcp") {
    return { reason: REASON.INVALID_DISCOVERY_FILTER };
  }
  const payTo = context.req.query("payTo");
  const scheme = context.req.query("scheme");
  const network = context.req.query("network");
  const extensions = context.req.query("extensions");
  if (
    (payTo !== undefined && !validFilter(payTo, 256)) ||
    (scheme !== undefined && !validFilter(scheme, 64)) ||
    (network !== undefined && !validFilter(network, 128)) ||
    (extensions !== undefined && !validFilter(extensions, 64))
  ) return { reason: REASON.INVALID_DISCOVERY_FILTER };
  return {
    value: {
      ...(type === undefined ? {} : { type }),
      ...(payTo === undefined ? {} : { payTo }),
      ...(scheme === undefined ? {} : { scheme }),
      ...(network === undefined ? {} : { network }),
      ...(extensions === undefined ? {} : { extensions }),
    },
  };
}

function discoveryError(context: Context, errorReason: RejectionReason, status: 400 | 503) {
  return context.json({ errorReason }, status);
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
    return context.json({ kinds, extensions: ["bazaar"], signers: { "stellar:*": [...signers] } });
  });

  app.post("/verify", paymentBodyLimit("verify", engines), async (context) => {
    const parsed = await parsePaymentRequest(context);
    if ("reason" in parsed) {
      return paymentJson(
        context,
        { isValid: false, invalidReason: parsed.reason },
        parsed.catalogOutcome,
      );
    }
    const { paymentPayload, paymentRequirements, catalogOutcome } = parsed.request;
    const engine = engines.get(paymentRequirements.network);
    if (!engine) {
      return paymentJson(
        context,
        { isValid: false, invalidReason: REASON.INVALID_NETWORK },
        catalogOutcome,
      );
    }
    if (!requirementsMatch(paymentPayload, paymentRequirements)) {
      return paymentJson(
        context,
        {
          isValid: false,
          invalidReason: mismatchReason(paymentPayload, paymentRequirements),
        },
        catalogOutcome,
      );
    }
    try {
      const response = await engine.verify(paymentPayload, paymentRequirements);
      if (response.isValid) return paymentJson(context, response, catalogOutcome);
      return paymentJson(
        context,
        {
          ...response,
          invalidReason: normalizeReason(response.invalidReason, "verification"),
        },
        catalogOutcome,
      );
    } catch {
      return paymentJson(
        context,
        { isValid: false, invalidReason: REASON.UNEXPECTED_VERIFY_ERROR },
        catalogOutcome,
      );
    }
  });

  app.post("/settle", paymentBodyLimit("settle", engines), async (context) => {
    const parsed = await parsePaymentRequest(context);
    if ("reason" in parsed) {
      return paymentJson(
        context,
        settleFailure(parsed.network ?? fallbackNetwork(engines), parsed.reason),
        parsed.catalogOutcome,
      );
    }
    const { paymentPayload, paymentRequirements, catalogOutcome } = parsed.request;
    const network = paymentRequirements.network;
    const engine = engines.get(network);
    if (!engine) {
      return paymentJson(
        context,
        settleFailure(network, REASON.INVALID_NETWORK),
        catalogOutcome,
      );
    }
    if (!requirementsMatch(paymentPayload, paymentRequirements)) {
      return paymentJson(
        context,
        settleFailure(network, mismatchReason(paymentPayload, paymentRequirements)),
        catalogOutcome,
      );
    }
    if (!deps.settlementStore) {
      return paymentJson(
        context,
        settleFailure(network, REASON.UNEXPECTED_SETTLE_ERROR),
        catalogOutcome,
      );
    }

    try {
      const authKey = (deps.replayKey ?? stellarReplayKey)(paymentPayload);
      const payloadHash = canonicalPayloadHash({ paymentPayload, paymentRequirements });
      const existing = await deps.settlementStore.lookup?.(authKey, payloadHash, network);
      if (existing?.state === "completed") {
        const outcome = await catalogSuccessfulSettlement(
          deps.catalog,
          parsed.request,
          existing.response,
        );
        return paymentJson(context, existing.response, outcome);
      }
      if (existing?.state === "submitting") {
        const response = await deps.settlementStore.settle(
          authKey,
          payloadHash,
          network,
          async () => {
            throw new Error("A submitting replay record unexpectedly became claimable");
          },
        );
        const outcome = await catalogSuccessfulSettlement(deps.catalog, parsed.request, response);
        return paymentJson(context, response, outcome);
      }

      // Verification is read-only. Run it before minting durable replay state
      // or consuming a bounded settlement channel so malformed unique nonces
      // cannot grow either resource.
      const verified = await engine.verify(paymentPayload, paymentRequirements);
      if (!verified.isValid) {
        return paymentJson(
          context,
          {
            ...settleFailure(
              network,
              normalizeReason(verified.invalidReason, "verification"),
            ),
            ...(typeof verified.payer === "string" ? { payer: verified.payer } : {}),
          },
          catalogOutcome,
        );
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
      const outcome = await catalogSuccessfulSettlement(deps.catalog, parsed.request, response);
      return paymentJson(context, response, outcome);
    } catch (error) {
      const errorReason = error instanceof ReplayExtractionError
        ? REASON.INVALID_EXACT_STELLAR_PAYLOAD_MALFORMED
        : error instanceof IdempotencyConflictError
          ? REASON.INVALID_TRANSACTION_STATE
          : REASON.UNEXPECTED_SETTLE_ERROR;
      return paymentJson(context, settleFailure(network, errorReason), catalogOutcome);
    }
  });

  app.get("/discovery/resources", async (context) => {
    if (!deps.catalog) return discoveryError(context, REASON.DISCOVERY_UNAVAILABLE, 503);
    const filters = discoveryFilters(context);
    if ("reason" in filters) return discoveryError(context, filters.reason, 400);
    const limit = boundedInteger(
      context.req.query("limit"),
      20,
      1,
      100,
      REASON.INVALID_DISCOVERY_LIMIT,
    );
    if ("reason" in limit) return discoveryError(context, limit.reason, 400);
    const offset = boundedInteger(
      context.req.query("offset"),
      0,
      0,
      Number.MAX_SAFE_INTEGER,
      REASON.INVALID_DISCOVERY_OFFSET,
    );
    if ("reason" in offset) return discoveryError(context, offset.reason, 400);
    try {
      return context.json(await deps.catalog.list({
        ...filters.value,
        limit: limit.value,
        offset: offset.value,
      }));
    } catch {
      return discoveryError(context, REASON.DISCOVERY_UNAVAILABLE, 503);
    }
  });

  app.get("/discovery/search", async (context) => {
    if (!deps.catalog) return discoveryError(context, REASON.DISCOVERY_UNAVAILABLE, 503);
    const query = context.req.query("query")?.trim();
    if (!query || query.length > 512 || /[\x00-\x1f\x7f]/u.test(query)) {
      return discoveryError(context, REASON.INVALID_DISCOVERY_QUERY, 400);
    }
    const filters = discoveryFilters(context);
    if ("reason" in filters) return discoveryError(context, filters.reason, 400);
    const limit = boundedInteger(
      context.req.query("limit"),
      20,
      1,
      100,
      REASON.INVALID_DISCOVERY_LIMIT,
    );
    if ("reason" in limit) return discoveryError(context, limit.reason, 400);
    const cursor = context.req.query("cursor");
    if (cursor !== undefined && (cursor.length === 0 || cursor.length > 4_096)) {
      return discoveryError(context, REASON.INVALID_DISCOVERY_CURSOR, 400);
    }
    try {
      return context.json(await deps.catalog.search({
        query,
        ...filters.value,
        limit: limit.value,
        ...(cursor === undefined ? {} : { cursor }),
      }));
    } catch (error) {
      return error instanceof InvalidDiscoveryCursorError
        ? discoveryError(context, REASON.INVALID_DISCOVERY_CURSOR, 400)
        : discoveryError(context, REASON.DISCOVERY_UNAVAILABLE, 503);
    }
  });

  app.get("/health", async (context) => {
    let status: "ok" | "degraded" = "ok";
    let db = deps.checkDb ? "ok" : "not_configured";
    let catalogListings = 0;
    if (deps.checkDb) {
      try {
        await deps.checkDb();
      } catch {
        status = "degraded";
        db = "error";
      }
    }
    if (deps.catalog) {
      try {
        catalogListings = await deps.catalog.count();
      } catch {
        status = "degraded";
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
      catalog: { listings: catalogListings },
    });
  });

  app.notFound((context) => context.json({ error: "not_found" }, 404));
  app.onError((_error, context) => context.json({ error: "internal_error" }, 500));

  return app;
}
