import type { Pool, PoolClient } from "pg";

import { canonicalPayloadHash } from "../idempotency.js";
import { sanitizeResourceMetadata } from "./soft-drop.js";
import { createBazaarStore, type ListingInput, type ListingRow, type Queryable } from "./store.js";
import type { BazaarInfo, CatalogOutcome, JsonObject } from "./types.js";
import { resolveLocalJsonPointer, validateBazaarExtension } from "./validate.js";

export interface CatalogPool {
  connect(): Promise<PoolClient>;
}

const isRecord = (value: unknown): value is JsonObject =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const hasBazaar = (payload: unknown): boolean =>
  isRecord(payload) &&
  isRecord(payload.extensions) &&
  Object.prototype.hasOwnProperty.call(payload.extensions, "bazaar");

/** Normalize only Bazaar's soft-drop fields before the strict upstream core parser. */
export function sanitizeBazaarPayloadForCore(payload: unknown): unknown {
  if (!hasBazaar(payload) || !isRecord(payload) || !isRecord(payload.resource)) return payload;
  const { metadata } = sanitizeResourceMetadata(payload.resource);
  const resource = { ...payload.resource };
  delete resource.serviceName;
  delete resource.tags;
  delete resource.iconUrl;
  Object.assign(resource, metadata);
  return { ...payload, resource };
}

/** CPU-only validation used by /verify; it has no persistence capability. */
export function validateForVerify(payload: unknown): CatalogOutcome | undefined {
  const validation = validateBazaarExtension(payload);
  if (!validation) return undefined;
  return validation.valid
    ? { status: "processing" }
    : { status: "rejected", rejectedReason: validation.reason };
}

function schemaLayers(root: JsonObject, value: unknown): JsonObject[] {
  const layers: JsonObject[] = [];
  const seen = new Set<JsonObject>();
  let current = value;
  while (isRecord(current) && !seen.has(current)) {
    seen.add(current);
    layers.push(current);
    if (typeof current.$ref !== "string") break;
    current = resolveLocalJsonPointer(root, current.$ref);
  }
  return layers;
}

function propertySchemas(root: JsonObject, value: unknown): unknown[] {
  return schemaLayers(root, value).flatMap((layer) =>
    isRecord(layer.properties) ? Object.values(layer.properties) : [],
  );
}

function namedPropertySchemas(root: JsonObject, value: unknown, name: string): unknown[] {
  return schemaLayers(root, value).flatMap((layer) =>
    isRecord(layer.properties) && Object.prototype.hasOwnProperty.call(layer.properties, name)
      ? [layer.properties[name]]
      : [],
  );
}

function childSchemas(root: JsonObject, value: JsonObject): unknown[] {
  const children: unknown[] = [];
  if (typeof value.$ref === "string") {
    const target = resolveLocalJsonPointer(root, value.$ref);
    if (isRecord(target) || typeof target === "boolean") children.push(target);
  }
  // Definitions are inert until referenced, so do not index descriptions from
  // unused $defs/definitions. Every entry below is an active schema position.
  for (const key of ["properties", "patternProperties", "dependentSchemas"]) {
    if (isRecord(value[key])) children.push(...Object.values(value[key]));
  }
  for (const key of ["prefixItems", "allOf", "anyOf", "oneOf"]) {
    if (Array.isArray(value[key])) children.push(...value[key]);
  }
  for (const key of [
    "items", "contains", "additionalItems", "additionalProperties", "contentSchema",
    "propertyNames", "not", "if", "then", "else", "unevaluatedItems", "unevaluatedProperties",
  ]) {
    const child = value[key];
    if (isRecord(child) || typeof child === "boolean") children.push(child);
  }
  return children;
}

/** Extract description strings only from schemas that describe caller-supplied parameters. */
export function extractParameterText(schema: unknown, info?: BazaarInfo): string {
  const roots: unknown[] = [];
  if (info?.input.type === "mcp") {
    const inputSchema = info.input.inputSchema;
    roots.push(...propertySchemas(inputSchema, inputSchema));
  } else if (isRecord(schema)) {
    for (const input of namedPropertySchemas(schema, schema, "input")) {
      for (const key of ["queryParams", "pathParams", "headers"] as const) {
        for (const container of namedPropertySchemas(schema, input, key)) {
          roots.push(...propertySchemas(schema, container));
        }
      }
      for (const body of namedPropertySchemas(schema, input, "body")) {
        const bodyProperties = propertySchemas(schema, body);
        if (bodyProperties.length > 0) roots.push(...bodyProperties);
        else if (isRecord(body)) roots.push(body);
      }
    }
  }

  const stack = [...roots].reverse();
  const descriptions: string[] = [];
  const seen = new Set<JsonObject>();
  while (stack.length > 0) {
    const value = stack.pop();
    if (!isRecord(value) || seen.has(value)) continue;
    seen.add(value);
    if (typeof value.description === "string" && value.description.trim() !== "") {
      descriptions.push(value.description.trim());
    }
    const root = info?.input.type === "mcp" ? info.input.inputSchema : schema;
    if (isRecord(root)) stack.push(...childSchemas(root, value).reverse());
  }
  return descriptions.join(" ");
}

function canonicalCatalogUrl(resourceUrl: string, routeTemplate: string | null): string {
  const parsed = new URL(resourceUrl);
  return `${parsed.origin}${routeTemplate ?? parsed.pathname}`;
}

function listingInput(
  payload: JsonObject,
  requirements: JsonObject,
  settleTx: string,
): ListingInput | undefined {
  const validation = validateBazaarExtension(payload);
  if (!validation?.valid) return undefined;
  if (typeof requirements.network !== "string" || typeof requirements.payTo !== "string") {
    return undefined;
  }
  const resource = isRecord(payload.resource) ? payload.resource : {};
  const { metadata, drops } = sanitizeResourceMetadata(resource);
  const eventReasons = drops.map((drop) => `soft_drop:${drop.field}:${drop.rule}`);
  const extension = isRecord(payload.extensions) && isRecord(payload.extensions.bazaar)
    ? payload.extensions.bazaar
    : undefined;
  if (
    extension !== undefined &&
    Object.prototype.hasOwnProperty.call(extension, "routeTemplate") &&
    validation.value.routeTemplate === null
  ) {
    eventReasons.push(
      `soft_drop:routeTemplate:${validation.value.type === "http" ? "invalid" : "inapplicable"}`,
    );
  }
  const eventReason = eventReasons.length === 0
    ? null
    : eventReasons.join(",");
  return {
    network: requirements.network,
    resourceUrl: canonicalCatalogUrl(
      validation.value.resourceUrl,
      validation.value.type === "http" ? validation.value.routeTemplate : null,
    ),
    toolName: validation.value.toolName ?? null,
    payTo: requirements.payTo,
    type: validation.value.type,
    info: validation.value.info as unknown as JsonObject,
    inputSchema: validation.value.schema,
    routeTemplate: validation.value.routeTemplate,
    serviceName: metadata.serviceName ?? null,
    description: typeof resource.description === "string" ? resource.description : null,
    tags: metadata.tags ?? [],
    iconUrl: metadata.iconUrl ?? null,
    mimeType: typeof resource.mimeType === "string" ? resource.mimeType : null,
    paramText: extractParameterText(validation.value.schema, validation.value.info),
    accepts: [requirements],
    settleTx,
    payloadHash: canonicalPayloadHash({ payload, requirements }),
    eventReason,
  };
}

function timer(
  ms: number,
  onTimeout: () => void,
): Readonly<{ promise: Promise<"timeout">; clear(): void }> {
  let handle: ReturnType<typeof setTimeout>;
  const promise = new Promise<"timeout">((resolve) => {
    handle = setTimeout(() => {
      onTimeout();
      resolve("timeout");
    }, ms);
    handle.unref();
  });
  return { promise, clear: () => clearTimeout(handle!) };
}

async function transaction(
  pool: CatalogPool,
  budgetMs: number,
  signal: AbortSignal,
  operation: (client: Queryable) => Promise<void>,
): Promise<boolean> {
  let client: PoolClient | undefined;
  let transactionStarted = false;
  try {
    client = await pool.connect();
    if (signal.aborted) return false;
    await client.query("begin");
    transactionStarted = true;
    if (signal.aborted) throw new Error("Bazaar ingest deadline exceeded");
    await client.query(`set local statement_timeout = ${budgetMs}`);
    if (signal.aborted) throw new Error("Bazaar ingest deadline exceeded");
    const guardedClient = {
      async query(text: string, values?: readonly unknown[]) {
        if (signal.aborted) throw new Error("Bazaar ingest deadline exceeded");
        const result = await client!.query(text, values ? [...values] : undefined);
        if (signal.aborted) throw new Error("Bazaar ingest deadline exceeded");
        return result;
      },
    } as Queryable;
    await operation(guardedClient);
    if (signal.aborted) throw new Error("Bazaar ingest deadline exceeded");
    await client.query("commit");
    return true;
  } catch {
    if (client && transactionStarted) await client.query("rollback").catch(() => undefined);
    return false;
  } finally {
    client?.release();
  }
}

async function withinBudget(
  work: (signal: AbortSignal) => Promise<boolean>,
  budgetMs: number,
): Promise<boolean> {
  const controller = new AbortController();
  const deadline = timer(budgetMs, () => controller.abort());
  try {
    return await Promise.race([
      work(controller.signal).catch(() => false),
      deadline.promise.then(() => false),
    ]);
  } finally {
    deadline.clear();
  }
}

/** Best-effort, bounded settle-success cataloging. This function never rejects. */
export async function catalogOnSettle(
  pool: CatalogPool | Pool,
  payload: unknown,
  requirements: unknown,
  settleTx: string,
  options: Readonly<{
    budgetMs?: number;
    onListing?: (listing: ListingRow) => Promise<void> | void;
  }> = {},
): Promise<CatalogOutcome | undefined> {
  const validation = validateBazaarExtension(payload);
  if (!validation) return undefined;
  const budgetMs = Math.max(1, Math.min(5_000, Math.trunc(options.budgetMs ?? 250)));
  const payloadHash = (() => {
    try {
      return canonicalPayloadHash({ payload, requirements });
    } catch {
      return canonicalPayloadHash({ settleTx });
    }
  })();

  if (!validation.valid) {
    await withinBudget(
      (signal) => transaction(pool as CatalogPool, budgetMs, signal, async (client) => {
        await createBazaarStore(client).recordRejected(validation.reason, payloadHash, settleTx);
      }),
      budgetMs,
    );
    return { status: "rejected", rejectedReason: validation.reason };
  }

  if (!isRecord(payload) || !isRecord(requirements)) return { status: "processing" };
  const input = listingInput(payload, requirements, settleTx);
  if (!input) return { status: "processing" };
  let listing: ListingRow | undefined;
  const stored = await withinBudget(
    (signal) => transaction(pool as CatalogPool, budgetMs, signal, async (client) => {
      listing = (await createBazaarStore(client).upsert(input)).listing;
    }),
    budgetMs,
  );
  if (!stored) return { status: "processing" };
  if (listing && options.onListing) {
    const committedListing = listing;
    void Promise.resolve().then(() => options.onListing!(committedListing)).catch(() => {
      console.error(JSON.stringify({ event: "bazaar_embedding_index_failed" }));
    });
  }
  return { status: "success" };
}
