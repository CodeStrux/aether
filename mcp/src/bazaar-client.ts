import { isDeepStrictEqual } from "node:util";

import { z } from "zod";

import { boundedFetch } from "./bounded-fetch.js";

const JsonObjectSchema = z.record(z.string(), z.unknown());

export const BazaarAcceptSchema = z.object({
  scheme: z.string(),
  network: z.string().optional(),
  amount: z.string().optional(),
  asset: z.string().optional(),
  payTo: z.string().optional(),
  maxTimeoutSeconds: z.number().optional(),
}).passthrough();

const BazaarExtensionSchema = z.object({
  info: JsonObjectSchema,
  schema: JsonObjectSchema,
  routeTemplate: z.string().optional(),
}).passthrough();

export const BazaarListingSchema = z.object({
  resource: z.string(),
  type: z.string(),
  x402Version: z.number().optional(),
  accepts: z.array(BazaarAcceptSchema),
  lastUpdated: z.union([z.number(), z.string()]).optional(),
  lastSettleTx: z.string().optional(),
  description: z.string().optional(),
  mimeType: z.string().optional(),
  serviceName: z.string().optional(),
  tags: z.array(z.string()).optional(),
  iconUrl: z.string().optional(),
  metadata: JsonObjectSchema.optional(),
  extensions: z.object({
    bazaar: BazaarExtensionSchema.optional(),
  }).passthrough().optional(),
}).passthrough();

const PaginationSchema = z.object({
  limit: z.number().optional(),
  offset: z.number().optional(),
  total: z.number().optional(),
  cursor: z.string().nullable().optional(),
}).passthrough();

const DiscoveryEnvelopeSchema = z.object({
  x402Version: z.number().optional(),
  items: z.array(BazaarListingSchema).optional(),
  resources: z.array(BazaarListingSchema).optional(),
  partialResults: z.boolean().optional(),
  pagination: PaginationSchema.optional(),
}).passthrough().refine(
  (value) => value.items !== undefined || value.resources !== undefined,
  { message: "discovery response has no listing array" },
);

const SupportedSchema = z.object({
  kinds: z.array(JsonObjectSchema),
  extensions: z.array(z.string()).optional(),
  signers: JsonObjectSchema.optional(),
}).passthrough();

export type BazaarAccept = z.infer<typeof BazaarAcceptSchema>;
export type BazaarListing = z.infer<typeof BazaarListingSchema>;
export type SupportedResponse = z.infer<typeof SupportedSchema>;

export type ListingRef = Readonly<{
  resource: string;
  network: string;
  payTo: string;
  lastSettleTx: string;
  toolName?: string;
}>;

export type ListRequest = Readonly<{
  type?: "http" | "mcp";
  payTo?: string;
  scheme?: string;
  network?: string;
  extensions?: string;
  limit: number;
  offset: number;
}>;

export type SearchRequest = Readonly<{
  query: string;
  network?: string;
  type?: "http" | "mcp";
  limit?: number;
}>;

export type DiscoveryResult = Readonly<{
  items: readonly BazaarListing[];
  partialResults: boolean;
  pagination?: z.infer<typeof PaginationSchema>;
  raw: z.infer<typeof DiscoveryEnvelopeSchema>;
}>;

export type ResolveListingResult =
  | Readonly<{ status: "found"; listing: BazaarListing }>
  | Readonly<{ status: "not_found" }>
  | Readonly<{ status: "stale" }>;

export class BazaarUpstreamError extends Error {
  readonly code = "BZR-UPSTREAM" as const;

  constructor() {
    super("Bazaar facilitator was unreachable or returned an invalid response");
    this.name = "BazaarUpstreamError";
  }
}

export type BazaarClientOptions = Readonly<{
  baseUrl: string;
  fetchLike?: typeof globalThis.fetch;
  timeoutMs?: number;
  maxResponseBytes?: number;
}>;

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_RESPONSE_BYTES = 1_048_576;
const MAX_LOOKUP_PAGES = 100;

function add(url: URL, name: string, value: string | number | undefined): void {
  if (value !== undefined) url.searchParams.append(name, String(value));
}

function envelopeItems(envelope: z.infer<typeof DiscoveryEnvelopeSchema>): BazaarListing[] {
  if (
    envelope.items !== undefined &&
    envelope.resources !== undefined &&
    !isDeepStrictEqual(envelope.items, envelope.resources)
  ) {
    throw new BazaarUpstreamError();
  }
  return envelope.resources ?? envelope.items ?? [];
}

function exactIdentityMatches(listing: BazaarListing, ref: ListingRef): boolean {
  const accepted = listing.accepts.some((offer) =>
    offer.scheme === "exact" &&
    offer.network === ref.network &&
    offer.payTo === ref.payTo
  );
  if (!accepted || listing.resource !== ref.resource) return false;
  const info = listing.extensions?.bazaar?.info;
  const input = info?.input;
  const toolName = input !== null && typeof input === "object" && !Array.isArray(input) &&
      typeof (input as Record<string, unknown>).toolName === "string"
    ? (input as Record<string, unknown>).toolName as string
    : undefined;
  return toolName === ref.toolName;
}

export class BazaarClient {
  readonly #baseUrl: URL;
  readonly #fetch: typeof globalThis.fetch;

  constructor(options: BazaarClientOptions) {
    try {
      this.#baseUrl = new URL(options.baseUrl);
    } catch {
      throw new TypeError("Bazaar base URL must be absolute");
    }
    this.#fetch = boundedFetch(
      options.fetchLike ?? globalThis.fetch.bind(globalThis),
      {
        timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
        maxResponseBytes: options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES,
      },
    );
  }

  async #json(path: string, params: (url: URL) => void): Promise<unknown> {
    const url = new URL(path, this.#baseUrl);
    params(url);
    try {
      const response = await this.#fetch(url, {
        method: "GET",
        redirect: "manual",
        headers: { accept: "application/json" },
      });
      if (!response.ok) throw new BazaarUpstreamError();
      return await response.json();
    } catch (error) {
      if (error instanceof BazaarUpstreamError) throw error;
      throw new BazaarUpstreamError();
    }
  }

  async list(request: ListRequest): Promise<DiscoveryResult> {
    const value = await this.#json("discovery/resources", (url) => {
      add(url, "type", request.type);
      add(url, "payTo", request.payTo);
      add(url, "scheme", request.scheme);
      add(url, "network", request.network);
      add(url, "extensions", request.extensions);
      add(url, "limit", request.limit);
      add(url, "offset", request.offset);
    });
    try {
      const raw = DiscoveryEnvelopeSchema.parse(value);
      return Object.freeze({
        items: Object.freeze(envelopeItems(raw)),
        partialResults: raw.partialResults ?? false,
        ...(raw.pagination === undefined ? {} : { pagination: raw.pagination }),
        raw,
      });
    } catch (error) {
      if (error instanceof BazaarUpstreamError) throw error;
      throw new BazaarUpstreamError();
    }
  }

  async search(request: SearchRequest): Promise<DiscoveryResult> {
    const value = await this.#json("discovery/search", (url) => {
      add(url, "query", request.query);
      add(url, "network", request.network);
      add(url, "type", request.type);
      add(url, "limit", request.limit);
    });
    try {
      const raw = DiscoveryEnvelopeSchema.parse(value);
      return Object.freeze({
        items: Object.freeze(envelopeItems(raw)),
        partialResults: raw.partialResults ?? false,
        ...(raw.pagination === undefined ? {} : { pagination: raw.pagination }),
        raw,
      });
    } catch (error) {
      if (error instanceof BazaarUpstreamError) throw error;
      throw new BazaarUpstreamError();
    }
  }

  async supported(): Promise<SupportedResponse> {
    const value = await this.#json("supported", () => undefined);
    try {
      return SupportedSchema.parse(value);
    } catch {
      throw new BazaarUpstreamError();
    }
  }

  async resolveListing(ref: ListingRef): Promise<ResolveListingResult> {
    let offset = 0;
    for (let page = 0; page < MAX_LOOKUP_PAGES; page += 1) {
      const result = await this.list({
        payTo: ref.payTo,
        scheme: "exact",
        network: ref.network,
        extensions: "bazaar",
        limit: 100,
        offset,
      });
      const current = result.items.find((candidate) => exactIdentityMatches(candidate, ref));
      if (current !== undefined) {
        if (
          ref.lastSettleTx.length === 0 ||
          current.lastSettleTx === undefined ||
          current.lastSettleTx !== ref.lastSettleTx
        ) {
          return Object.freeze({ status: "stale" });
        }
        return Object.freeze({ status: "found", listing: current });
      }

      const total = result.pagination?.total;
      offset += result.items.length;
      if (result.items.length === 0 || total === undefined || offset >= total) {
        return Object.freeze({ status: "not_found" });
      }
    }
    throw new BazaarUpstreamError();
  }
}
