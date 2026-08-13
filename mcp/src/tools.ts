import { z } from "zod";
import {
  ApprovalDenied,
  BindingDrift,
  Payer,
  PaymentRequirementsSchema,
  PolicyDenied,
  intentHash,
  paymentIntentFromRequirement,
  selectPayableRequirement,
  type PaymentRequired,
  type PaymentRequirements,
  type PolicyConfig,
  type Signer,
  type WindowStore,
} from "x402-stellar-kit";

import {
  BazaarUpstreamError,
  type BazaarListing,
  type DiscoveryResult,
  type ListingRef,
  type ListRequest,
  type ResolveListingResult,
  type SearchRequest,
  type SupportedResponse,
} from "./bazaar-client.js";
import {
  ListingInputError,
  createListingFetch,
  materializeListingRequest,
} from "./request-adapter.js";
import { refusal, type RefusalCode } from "./refusals.js";

export type McpPosture = "stdio" | "http";

type JsonObject = Record<string, unknown>;

type TextContent = Readonly<{
  type: "text";
  text: string;
  _meta?: Readonly<Record<string, unknown>>;
}>;

type ResourceContent = Readonly<{
  type: "resource";
  resource: Readonly<{
    uri: string;
    mimeType: string;
    text: string;
    _meta: Readonly<Record<string, unknown>>;
  }>;
}>;

export type ToolResult = Readonly<{
  isError: boolean;
  content: readonly (TextContent | ResourceContent)[];
  structuredContent: JsonObject;
  _meta?: Readonly<Record<string, unknown>>;
}>;

export interface BazaarService {
  search(request: SearchRequest): Promise<DiscoveryResult>;
  list(request: ListRequest): Promise<DiscoveryResult>;
  resolveListing(ref: ListingRef): Promise<ResolveListingResult>;
  supported(): Promise<SupportedResponse>;
}

export type PayerRuntime = Readonly<{
  signer: Signer;
  policy: PolicyConfig;
  window: WindowStore;
  fetchLike: typeof globalThis.fetch;
  now: () => number;
}>;

export type ToolContext = Readonly<{
  bazaar: BazaarService;
  payer?: PayerRuntime;
}>;

export type ToolDefinition = Readonly<{
  name: string;
  description: string;
  inputSchema: JsonObject;
  postures: readonly McpPosture[];
  handler: (argumentsValue: unknown) => Promise<ToolResult>;
}>;

const UNTRUSTED_META = Object.freeze({
  "x402/trust": "untrusted-remote-data",
});

const JsonRecordSchema = z.record(z.string(), z.unknown());
const ListingRefSchema = z.object({
  resource: z.url(),
  network: z.string().min(1).max(256),
  payTo: z.string().min(1).max(256),
  lastSettleTx: z.string().min(1).max(256),
  toolName: z.string().min(1).max(256).optional(),
}).strict();
const CallerInputSchema = z.object({
  queryParams: JsonRecordSchema.optional(),
  pathParams: JsonRecordSchema.optional(),
  headers: z.record(z.string(), z.string()).optional(),
  body: z.unknown().optional(),
}).strict();
const SearchArgumentsSchema = z.object({
  query: z.string().trim().min(1).max(512),
  network: z.string().min(1).max(256).optional(),
  type: z.enum(["http", "mcp"]).optional(),
  limit: z.number().int().min(1).max(100).optional(),
}).strict();
const ListArgumentsSchema = z.object({
  type: z.enum(["http", "mcp"]).optional(),
  payTo: z.string().min(1).max(256).optional(),
  scheme: z.string().min(1).max(64).optional(),
  network: z.string().min(1).max(256).optional(),
  extensions: z.string().min(1).max(256).optional(),
  limit: z.number().int().min(1).max(100).optional(),
  offset: z.number().int().min(0).optional(),
}).strict();
const ListingCallArgumentsSchema = z.object({
  listing: ListingRefSchema,
  input: CallerInputSchema.optional(),
}).strict();
const EmptyArgumentsSchema = z.object({}).strict();

const SEARCH_INPUT_SCHEMA: JsonObject = Object.freeze({
  type: "object",
  properties: {
    query: { type: "string", minLength: 1, maxLength: 512 },
    network: { type: "string" },
    type: { type: "string", enum: ["http", "mcp"] },
    limit: { type: "integer", minimum: 1, maximum: 100 },
  },
  required: ["query"],
  additionalProperties: false,
});

const LIST_INPUT_SCHEMA: JsonObject = Object.freeze({
  type: "object",
  properties: {
    type: { type: "string", enum: ["http", "mcp"] },
    payTo: { type: "string" },
    scheme: { type: "string" },
    network: { type: "string" },
    extensions: { type: "string" },
    limit: { type: "integer", minimum: 1, maximum: 100 },
    offset: { type: "integer", minimum: 0 },
  },
  additionalProperties: false,
});

const LISTING_REF_JSON_SCHEMA = Object.freeze({
  type: "object",
  properties: {
    resource: { type: "string", format: "uri" },
    network: { type: "string" },
    payTo: { type: "string" },
    lastSettleTx: { type: "string" },
    toolName: { type: "string" },
  },
  required: ["resource", "network", "payTo", "lastSettleTx"],
  additionalProperties: false,
});

const CALLER_INPUT_JSON_SCHEMA = Object.freeze({
  type: "object",
  properties: {
    queryParams: { type: "object", additionalProperties: true },
    pathParams: { type: "object", additionalProperties: true },
    headers: { type: "object", additionalProperties: { type: "string" } },
    body: {},
  },
  additionalProperties: false,
});

const LISTING_CALL_INPUT_SCHEMA: JsonObject = Object.freeze({
  type: "object",
  properties: {
    listing: LISTING_REF_JSON_SCHEMA,
    input: CALLER_INPUT_JSON_SCHEMA,
  },
  required: ["listing"],
  additionalProperties: false,
});

const EMPTY_INPUT_SCHEMA: JsonObject = Object.freeze({
  type: "object",
  properties: {},
  additionalProperties: false,
});

class ListingNotFoundError extends Error {
  constructor() {
    super("listing not found");
    this.name = "ListingNotFoundError";
  }
}

class ListingStaleError extends Error {
  constructor() {
    super("listing changed");
    this.name = "ListingStaleError";
  }
}

class UnsupportedListingTypeError extends Error {
  constructor() {
    super("listing type unsupported");
    this.name = "UnsupportedListingTypeError";
  }
}

const asRecord = (value: unknown): JsonObject | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as JsonObject
    : undefined;

const jsonText = (value: JsonObject): string => JSON.stringify(value);

function plainResult(structuredContent: JsonObject): ToolResult {
  return Object.freeze({
    isError: false,
    content: Object.freeze([{ type: "text" as const, text: jsonText(structuredContent) }]),
    structuredContent: Object.freeze(structuredContent),
  });
}

function untrustedResult(structuredContent: JsonObject): ToolResult {
  return Object.freeze({
    isError: false,
    content: Object.freeze([{
      type: "text" as const,
      text: jsonText(structuredContent),
      _meta: UNTRUSTED_META,
    }]),
    structuredContent: Object.freeze(structuredContent),
    _meta: UNTRUSTED_META,
  });
}

function refusalResult(code: RefusalCode): ToolResult {
  return plainResult(refusal(code));
}

function indeterminateResult(intentHashValue: string): ToolResult {
  const structuredContent = Object.freeze({
    outcome: "indeterminate",
    transmitted: true,
    intentHash: intentHashValue,
    reason: "A signed payment was transmitted, but its settlement outcome is unknown. Never retry this payment automatically; report the intentHash for reconciliation.",
  });
  return Object.freeze({
    isError: true,
    content: Object.freeze([{
      type: "text" as const,
      text: jsonText(structuredContent),
    }]),
    structuredContent,
  });
}

function paidResult(
  structuredContent: JsonObject,
  uri: string,
  mimeType: string,
  body: string,
): ToolResult {
  return Object.freeze({
    isError: false,
    content: Object.freeze([
      { type: "text" as const, text: jsonText(structuredContent) },
      {
        type: "resource" as const,
        resource: Object.freeze({
          uri,
          mimeType,
          text: body,
          _meta: UNTRUSTED_META,
        }),
      },
    ]),
    structuredContent: Object.freeze(structuredContent),
  });
}

function denialCode(error: unknown): RefusalCode | undefined {
  if (error instanceof PolicyDenied) return error.code;
  if (error instanceof ApprovalDenied) return error.code;
  if (error instanceof BindingDrift) return error.code;
  if (error instanceof ListingInputError || error instanceof z.ZodError) {
    return "BZR-INPUT-MISMATCH";
  }
  if (error instanceof ListingNotFoundError) return "BZR-NOT-FOUND";
  if (error instanceof ListingStaleError) return "BZR-STALE";
  if (error instanceof UnsupportedListingTypeError) return "BZR-TYPE-UNSUPPORTED";
  if (error instanceof BazaarUpstreamError) return "BZR-UPSTREAM";
  return undefined;
}

function transmittedIntentHash(error: unknown): string | undefined {
  if (error === null || typeof error !== "object") return undefined;
  const transmitted = Object.getOwnPropertyDescriptor(error, "transmitted")?.value;
  const hash = Object.getOwnPropertyDescriptor(error, "intentHash")?.value;
  return transmitted === true &&
      typeof hash === "string" &&
      /^[0-9a-f]{64}$/u.test(hash)
    ? hash
    : undefined;
}

async function guarded(
  toolName: string,
  canTransmit: boolean,
  operation: () => Promise<ToolResult>,
): Promise<ToolResult> {
  try {
    return await operation();
  } catch (error) {
    if (canTransmit) {
      const hash = transmittedIntentHash(error);
      if (hash !== undefined) {
        const name = error instanceof Error ? error.name : "unknown";
        process.stderr.write(`[bazaar-mcp] ${toolName} indeterminate after transmission (${name})\n`);
        return indeterminateResult(hash);
      }
    }
    const code = denialCode(error);
    if (code !== undefined) return refusalResult(code);
    const name = error instanceof Error ? error.name : "unknown";
    process.stderr.write(`[bazaar-mcp] ${toolName} failed (${name})\n`);
    return refusalResult("BZR-UPSTREAM");
  }
}

function parsedRequirement(value: unknown): PaymentRequirements | undefined {
  const parsed = PaymentRequirementsSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

function selectedCatalogRequirement(
  listing: BazaarListing,
  ref?: Pick<ListingRef, "network" | "payTo">,
): PaymentRequirements | undefined {
  for (const offer of listing.accepts) {
    const requirement = parsedRequirement(offer);
    if (
      requirement !== undefined &&
      (ref === undefined ||
        (requirement.network === ref.network && requirement.payTo === ref.payTo))
    ) {
      return requirement;
    }
  }
  return undefined;
}

function sameRequirement(
  left: PaymentRequirements,
  right: PaymentRequirements,
): boolean {
  return left.scheme === right.scheme &&
    left.network === right.network &&
    left.amount === right.amount &&
    left.asset === right.asset &&
    left.payTo === right.payTo &&
    left.maxTimeoutSeconds === right.maxTimeoutSeconds;
}

function assertLiveChallenge(
  challenge: PaymentRequired,
  catalog: PaymentRequirements,
  policy: PolicyConfig,
): void {
  let live: PaymentRequirements;
  try {
    live = selectPayableRequirement(challenge.accepts, policy.allowedNetworks);
  } catch {
    throw new ListingStaleError();
  }
  if (!sameRequirement(live, catalog)) throw new ListingStaleError();
}

function lastSeen(value: BazaarListing["lastUpdated"]): string | undefined {
  if (value === undefined) return undefined;
  const numberValue = typeof value === "number" ? value : Number(value);
  if (Number.isFinite(numberValue)) {
    const milliseconds = Math.abs(numberValue) < 1_000_000_000_000
      ? numberValue * 1_000
      : numberValue;
    const date = new Date(milliseconds);
    if (!Number.isNaN(date.getTime())) return date.toISOString();
  }
  if (typeof value === "string") {
    const date = new Date(value);
    if (!Number.isNaN(date.getTime())) return date.toISOString();
  }
  return undefined;
}

function mcpConnection(listing: BazaarListing): JsonObject | undefined {
  const input = asRecord(listing.extensions?.bazaar?.info.input);
  if (input?.type !== "mcp") return undefined;
  const { type: _type, ...connection } = input;
  return connection;
}

function listingToolName(listing: BazaarListing): string | undefined {
  const connection = mcpConnection(listing);
  return typeof connection?.toolName === "string" ? connection.toolName : undefined;
}

function projectListing(listing: BazaarListing): JsonObject {
  const requirement = selectedCatalogRequirement(listing);
  const seen = lastSeen(listing.lastUpdated);
  const toolName = listingToolName(listing);
  const listingRef = requirement !== undefined && listing.lastSettleTx !== undefined
    ? {
        resource: listing.resource,
        network: requirement.network,
        payTo: requirement.payTo,
        lastSettleTx: listing.lastSettleTx,
        ...(toolName === undefined ? {} : { toolName }),
      }
    : undefined;
  const connection = mcpConnection(listing);
  return {
    resource: listing.resource,
    type: listing.type,
    ...(listing.serviceName === undefined ? {} : { serviceName: listing.serviceName }),
    ...(listing.description === undefined ? {} : { description: listing.description }),
    ...(listing.tags === undefined ? {} : { tags: listing.tags }),
    ...(listing.mimeType === undefined ? {} : { mimeType: listing.mimeType }),
    ...(requirement === undefined
      ? {}
      : {
          payTo: requirement.payTo,
          price: {
            scheme: requirement.scheme,
            network: requirement.network,
            amountUnits: requirement.amount,
            asset: requirement.asset,
          },
        }),
    ...(seen === undefined ? {} : { lastSeen: seen }),
    ...(listing.lastSettleTx === undefined ? {} : { lastSettleTx: listing.lastSettleTx }),
    ...(listingRef === undefined ? {} : { listingRef }),
    ...(connection === undefined ? {} : { connection }),
    ...(listing.extensions?.bazaar?.info === undefined
      ? {}
      : { info: listing.extensions.bazaar.info }),
  };
}

function discoveryOutput(
  result: DiscoveryResult,
  extra: JsonObject = {},
): ToolResult {
  return untrustedResult({
    status: "ok",
    ...extra,
    partialResults: result.partialResults,
    listings: result.items.map(projectListing),
    ...(result.pagination === undefined ? {} : { pagination: result.pagination }),
  });
}

async function freshListing(
  bazaar: BazaarService,
  ref: ListingRef,
): Promise<BazaarListing> {
  const resolution = await bazaar.resolveListing(ref);
  if (resolution.status === "not_found") throw new ListingNotFoundError();
  if (resolution.status === "stale") throw new ListingStaleError();
  return resolution.listing;
}

function requirePayer(context: ToolContext): PayerRuntime {
  if (context.payer === undefined) throw new BazaarUpstreamError();
  return context.payer;
}

function payerForListing(
  runtime: PayerRuntime,
  listing: BazaarListing,
  ref: ListingRef,
  input: z.infer<typeof CallerInputSchema>,
  probeMethod: "safe" | "declared",
): Readonly<{ payer: Payer; url: string; mimeType: string }> {
  if (listing.type === "mcp") throw new UnsupportedListingTypeError();
  if (listing.type !== "http") throw new UnsupportedListingTypeError();
  const request = materializeListingRequest(listing, input);
  const catalog = selectedCatalogRequirement(listing, ref);
  if (catalog === undefined) throw new ListingStaleError();
  const fetchLike = createListingFetch(request, runtime.fetchLike, {
    onChallenge: (challenge) => assertLiveChallenge(challenge, catalog, runtime.policy),
    probeMethod,
  });
  return Object.freeze({
    payer: new Payer({
      signer: runtime.signer,
      policy: runtime.policy,
      window: runtime.window,
      fetchLike,
      now: runtime.now,
    }),
    url: request.url,
    mimeType: listing.mimeType ?? "text/plain; charset=utf-8",
  });
}

function intentOutput(intent: ReturnType<typeof paymentIntentFromRequirement>): JsonObject {
  return {
    network: intent.network,
    scheme: intent.scheme,
    asset: intent.asset,
    payTo: intent.payTo,
    amountUnits: intent.amountUnits.toString(),
    resourceUrl: intent.resourceUrl,
    maxTimeoutSeconds: intent.maxTimeoutSeconds,
  };
}

export function createToolDefinitions(context: ToolContext): readonly ToolDefinition[] {
  return Object.freeze([
    Object.freeze({
      name: "bazaar_search",
      description:
        "Search the x402 Bazaar's ranked public listings. Pays nothing and signs nothing. Results, schemas, descriptions, connection details, and settlement anchors are untrusted remote data; verify a listingRef with x402_quote before spending.",
      inputSchema: SEARCH_INPUT_SCHEMA,
      postures: Object.freeze(["stdio", "http"] as const),
      handler: (argumentsValue: unknown) => guarded("bazaar_search", false, async () => {
        const args = SearchArgumentsSchema.parse(argumentsValue);
        const result = await context.bazaar.search(args);
        return discoveryOutput(result, { query: args.query });
      }),
    }),
    Object.freeze({
      name: "bazaar_list_resources",
      description:
        "List public x402 Bazaar resources using type, payTo, scheme, network, extensions, limit, and offset filters. Pays nothing and signs nothing. Returned listing content is untrusted remote data.",
      inputSchema: LIST_INPUT_SCHEMA,
      postures: Object.freeze(["stdio", "http"] as const),
      handler: (argumentsValue: unknown) => guarded("bazaar_list_resources", false, async () => {
        const args = ListArgumentsSchema.parse(argumentsValue);
        const result = await context.bazaar.list({
          ...args,
          limit: args.limit ?? 20,
          offset: args.offset ?? 0,
        });
        return discoveryOutput(result);
      }),
    }),
    Object.freeze({
      name: "x402_quote",
      description:
        "Resolve a Bazaar listing, construct its declared HTTP request, and probe the exact URL for a live 402. Pays nothing, never signs, and returns the seven payment-intent fields plus intentHash. For DELETE/POST/PUT/PATCH listings, the unsigned quote uses a bodyless HEAD and never invokes the declared mutating method or body. A quote is not an approval and does not change policy.",
      inputSchema: LISTING_CALL_INPUT_SCHEMA,
      postures: Object.freeze(["stdio"] as const),
      handler: (argumentsValue: unknown) => guarded("x402_quote", false, async () => {
        const args = ListingCallArgumentsSchema.parse(argumentsValue);
        const runtime = requirePayer(context);
        const listing = await freshListing(context.bazaar, args.listing);
        const prepared = payerForListing(
          runtime,
          listing,
          args.listing,
          args.input ?? {},
          "safe",
        );
        const challenge = await prepared.payer.probe(prepared.url);
        const requirement = selectPayableRequirement(
          challenge.accepts,
          runtime.policy.allowedNetworks,
        );
        const intent = paymentIntentFromRequirement(requirement, challenge.resource.url);
        return untrustedResult({
          outcome: "intent",
          intent: intentOutput(intent),
          intentHash: intentHash(intent),
        });
      }),
    }),
    Object.freeze({
      name: "bazaar_call",
      description:
        "Resolve a fresh HTTP listing, schema-validate caller inputs, probe its one constructed URL, and use the kit payer to settle and retry. This tool authorizes the declared HTTP method/body side effect as well as payment. the payment binds the URL and the transfer; the method and body are schema-validated but not payment-bound. Origin, recipient, and asset allowlists are disabled because discovery introduces unknown sellers, while the transport blocks private/special-use network targets unless the operator explicitly names a local-development host: set caps as if nobody is watching. A successful call can spend up to X402_MAX_PAYMENT_UNITS and counts against X402_WINDOW_CAP_UNITS. On an indeterminate outcome, report intentHash and never retry.",
      inputSchema: LISTING_CALL_INPUT_SCHEMA,
      postures: Object.freeze(["stdio"] as const),
      handler: (argumentsValue: unknown) => guarded("bazaar_call", true, async () => {
        const args = ListingCallArgumentsSchema.parse(argumentsValue);
        const runtime = requirePayer(context);
        const listing = await freshListing(context.bazaar, args.listing);
        const prepared = payerForListing(
          runtime,
          listing,
          args.listing,
          args.input ?? {},
          "declared",
        );
        const result = await prepared.payer.pay(prepared.url);
        const structuredContent: JsonObject = {
          outcome: "paid",
          status: result.status,
          settlement: {
            success: result.settlement.success,
            transaction: result.settlement.transaction,
            network: result.settlement.network,
            payer: result.settlement.payer,
          },
          intentHash: result.intentHash,
          amountUnits: result.amountUnits.toString(),
          remoteContent: { contentIndex: 1, trust: "untrusted-remote-data" },
        };
        return paidResult(structuredContent, prepared.url, prepared.mimeType, result.body);
      }),
    }),
    Object.freeze({
      name: "x402_budget_status",
      description:
        "Read the configured rolling-window cap, current debit, remaining units, and indeterminate reservations. Pays nothing, signs nothing, and cannot change policy or release reservations.",
      inputSchema: EMPTY_INPUT_SCHEMA,
      postures: Object.freeze(["stdio"] as const),
      handler: (argumentsValue: unknown) => guarded("x402_budget_status", false, async () => {
        EmptyArgumentsSchema.parse(argumentsValue);
        const runtime = requirePayer(context);
        const now = runtime.now();
        const spent = await runtime.window.spentInWindow(now);
        const remaining = spent >= runtime.policy.windowCapUnits
          ? 0n
          : runtime.policy.windowCapUnits - spent;
        const indeterminate = await runtime.window.listIndeterminate(now);
        return plainResult({
          outcome: "budget",
          windowCapUnits: runtime.policy.windowCapUnits.toString(),
          spentUnits: spent.toString(),
          remainingUnits: remaining.toString(),
          windowSeconds: runtime.policy.windowSeconds,
          indeterminate: indeterminate.map((entry) => ({
            id: entry.id,
            units: entry.units.toString(),
            reservedAt: entry.reservedAt,
            intentHash: entry.intentHash,
          })),
        });
      }),
    }),
  ]);
}

export function toolsForPosture(
  definitions: readonly ToolDefinition[],
  posture: McpPosture,
): readonly ToolDefinition[] {
  return Object.freeze(definitions.filter((definition) => definition.postures.includes(posture)));
}
