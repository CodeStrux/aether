import { Ajv2020 } from "ajv/dist/2020.js";
import {
  HEADERS,
  decodePaymentPayload,
  decodePaymentRequired,
  encodePaymentPayload,
  normalizeResourceUrl,
  type PaymentRequired,
} from "x402-stellar-kit";

import type { BazaarListing } from "./bazaar-client.js";

type JsonObject = Record<string, unknown>;

export type ListingCallerInput = Readonly<{
  queryParams?: JsonObject;
  pathParams?: JsonObject;
  headers?: Record<string, string>;
  body?: unknown;
}>;

export type MaterializedListingRequest = Readonly<{
  url: string;
  method: "GET" | "HEAD" | "DELETE" | "POST" | "PUT" | "PATCH";
  headers: Readonly<Record<string, string>>;
  body: () => BodyInit | undefined;
  info: JsonObject;
}>;

export class ListingInputError extends Error {
  readonly code = "BZR-INPUT-MISMATCH" as const;

  constructor() {
    super("Caller input does not match the listing request shape");
    this.name = "ListingInputError";
  }
}

const CALLER_KEYS = new Set(["queryParams", "pathParams", "headers", "body"]);
const QUERY_METHODS = new Set(["GET", "HEAD", "DELETE"]);
const BODY_METHODS = new Set(["POST", "PUT", "PATCH"]);
const PROTECTED_HEADERS = new Set([
  "accept-encoding",
  "authorization",
  "connection",
  "content-length",
  "cookie",
  "host",
  "keep-alive",
  "payment-required",
  "payment-response",
  "payment-signature",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/u;
const ROUTE_TEMPLATE = /^\/[a-zA-Z0-9_/:.\-~%]+$/u;
const ROUTE_PARAMETER = /:([A-Za-z_][A-Za-z0-9_]*)/gu;
const MAX_SCHEMA_NODES = 2_048;
const MAX_SCHEMA_DEPTH = 32;

const PROHIBITED_SCHEMA_KEYWORDS = new Set([
  "pattern",
  "patternProperties",
  "contains",
  "minContains",
  "maxContains",
  "allOf",
  "anyOf",
  "oneOf",
  "not",
  "if",
  "then",
  "else",
  "unevaluatedItems",
  "unevaluatedProperties",
  "$dynamicRef",
  "$dynamicAnchor",
  "$recursiveRef",
  "$recursiveAnchor",
  "dependencies",
  "dependentSchemas",
]);

const asRecord = (value: unknown): JsonObject | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as JsonObject
    : undefined;

type ScanMode = "schema" | "schema_map" | "schema_array" | "data";
const SCHEMA_MAP_KEYWORDS = new Set(["$defs", "definitions", "properties"]);
const SCHEMA_ARRAY_KEYWORDS = new Set(["prefixItems"]);
const SCHEMA_VALUE_KEYWORDS = new Set([
  "additionalItems",
  "additionalProperties",
  "contentSchema",
  "items",
  "propertyNames",
]);

function cloneRecord(value: unknown): JsonObject {
  const record = asRecord(value);
  if (record === undefined) throw new ListingInputError();
  try {
    return structuredClone(record) as JsonObject;
  } catch {
    throw new ListingInputError();
  }
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

function resolveLocalJsonPointer(root: JsonObject, ref: string): unknown | undefined {
  if (ref === "#") return root;
  if (!ref.startsWith("#/")) return undefined;
  let pointer: string;
  try {
    pointer = decodeURIComponent(ref.slice(1));
  } catch {
    return undefined;
  }
  let current: unknown = root;
  for (const encodedToken of pointer.slice(1).split("/")) {
    if (/~(?:[^01]|$)/u.test(encodedToken)) return undefined;
    const token = encodedToken.replaceAll("~1", "/").replaceAll("~0", "~");
    if (Array.isArray(current)) {
      if (!/^(?:0|[1-9][0-9]*)$/u.test(token)) return undefined;
      const index = Number(token);
      if (!Number.isSafeInteger(index) || index >= current.length) return undefined;
      current = current[index];
      continue;
    }
    const record = asRecord(current);
    if (record === undefined || !Object.hasOwn(record, token)) return undefined;
    current = record[token];
  }
  return current;
}

function assertSafeSchema(root: JsonObject): void {
  let nodes = 0;
  const referencedTargets = new Set<unknown>();
  const stack: Array<{ value: unknown; depth: number; mode: ScanMode }> = [
    { value: root, depth: 0, mode: "schema" },
  ];
  while (stack.length > 0) {
    const current = stack.pop()!;
    nodes += 1;
    if (nodes > MAX_SCHEMA_NODES || current.depth > MAX_SCHEMA_DEPTH) {
      throw new ListingInputError();
    }
    if (Array.isArray(current.value)) {
      const childMode = current.mode === "schema_array" ? "schema" : "data";
      for (const child of current.value) {
        stack.push({ value: child, depth: current.depth + 1, mode: childMode });
      }
      continue;
    }
    const schema = asRecord(current.value);
    if (schema === undefined) continue;
    if (current.mode === "schema_map") {
      for (const child of Object.values(schema)) {
        stack.push({ value: child, depth: current.depth + 1, mode: "schema" });
      }
      continue;
    }
    if (current.mode === "data") {
      for (const child of Object.values(schema)) {
        stack.push({ value: child, depth: current.depth + 1, mode: "data" });
      }
      continue;
    }

    for (const [key, child] of Object.entries(schema)) {
      if (PROHIBITED_SCHEMA_KEYWORDS.has(key)) throw new ListingInputError();
      if (key === "patternProperties" || (key === "pattern" && typeof child === "string")) {
        throw new ListingInputError();
      }
      if (key === "$id") throw new ListingInputError();
      if (key === "$ref") {
        if (typeof child !== "string") throw new ListingInputError();
        const target = resolveLocalJsonPointer(root, child);
        if (
          target === undefined ||
          (typeof target !== "boolean" && asRecord(target) === undefined)
        ) {
          throw new ListingInputError();
        }
        if (!referencedTargets.has(target)) {
          referencedTargets.add(target);
          stack.push({ value: target, depth: current.depth + 1, mode: "schema" });
        }
      }
      if (key === "uniqueItems" && child === true) throw new ListingInputError();
      if (key === "enum" && Array.isArray(child) && child.length > 100) {
        throw new ListingInputError();
      }
      const mode: ScanMode = SCHEMA_MAP_KEYWORDS.has(key)
        ? "schema_map"
        : SCHEMA_ARRAY_KEYWORDS.has(key)
          ? "schema_array"
          : SCHEMA_VALUE_KEYWORDS.has(key)
            ? (key === "items" && Array.isArray(child) ? "schema_array" : "schema")
            : "data";
      stack.push({ value: child, depth: current.depth + 1, mode });
    }
  }
}

function validateInfo(schema: JsonObject, info: JsonObject): void {
  assertSafeSchema(schema);
  try {
    const validate = new Ajv2020({
      strict: false,
      allErrors: false,
      validateFormats: false,
    }).compile(schema);
    if (!validate(info)) throw new ListingInputError();
  } catch (error) {
    if (error instanceof ListingInputError) throw error;
    throw new ListingInputError();
  }
}

function scalar(value: unknown): string {
  if (typeof value === "string" || typeof value === "boolean") return String(value);
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  throw new ListingInputError();
}

function queryValues(value: unknown): readonly string[] {
  if (Array.isArray(value)) return value.map(scalar);
  return [scalar(value)];
}

function queryUrl(base: URL, queryParams: unknown): void {
  if (queryParams === undefined) return;
  const query = asRecord(queryParams);
  if (query === undefined) throw new ListingInputError();
  base.search = "";
  for (const name of Object.keys(query).sort()) {
    for (const value of queryValues(query[name])) base.searchParams.append(name, value);
  }
}

function routePath(resource: URL, template: string | undefined, pathParams: unknown): string {
  if (template === undefined) {
    const supplied = asRecord(pathParams);
    if (supplied !== undefined && Object.keys(supplied).length > 0) throw new ListingInputError();
    return resource.pathname;
  }
  let decoded: string;
  try {
    decoded = decodeURIComponent(template);
  } catch {
    throw new ListingInputError();
  }
  if (
    !ROUTE_TEMPLATE.test(template) ||
    decoded.includes("..") ||
    decoded.includes("://")
  ) {
    throw new ListingInputError();
  }
  const values = asRecord(pathParams);
  if (values === undefined) throw new ListingInputError();
  const names = [...template.matchAll(ROUTE_PARAMETER)].map((match) => match[1]!);
  if (
    names.length === 0 ||
    new Set(names).size !== names.length ||
    Object.keys(values).some((key) => !names.includes(key))
  ) {
    throw new ListingInputError();
  }
  let path = template;
  for (const name of names) {
    if (!Object.hasOwn(values, name)) throw new ListingInputError();
    path = path.replace(`:${name}`, encodeURIComponent(scalar(values[name])));
  }
  if (ROUTE_PARAMETER.test(path)) throw new ListingInputError();
  ROUTE_PARAMETER.lastIndex = 0;
  return path;
}

function normalizeHeaders(value: unknown): Record<string, string> {
  if (value === undefined) return {};
  const record = asRecord(value);
  if (record === undefined) throw new ListingInputError();
  const headers: Record<string, string> = {};
  for (const [rawName, rawValue] of Object.entries(record)) {
    const name = rawName.toLowerCase();
    if (
      !HEADER_NAME.test(rawName) ||
      PROTECTED_HEADERS.has(name) ||
      name.startsWith("proxy-") ||
      typeof rawValue !== "string" ||
      /[\r\n]/u.test(rawValue)
    ) {
      throw new ListingInputError();
    }
    headers[name] = rawValue;
  }
  return headers;
}

function formEntries(body: unknown): readonly (readonly [string, string])[] {
  const record = asRecord(body);
  if (record === undefined) throw new ListingInputError();
  const result: Array<readonly [string, string]> = [];
  for (const name of Object.keys(record).sort()) {
    for (const value of queryValues(record[name])) result.push([name, value]);
  }
  return Object.freeze(result);
}

function bodyFactory(
  method: string,
  bodyType: unknown,
  body: unknown,
  headers: Record<string, string>,
): () => BodyInit | undefined {
  if (QUERY_METHODS.has(method)) {
    if (bodyType !== undefined || body !== undefined) throw new ListingInputError();
    return () => undefined;
  }
  if (!BODY_METHODS.has(method)) throw new ListingInputError();

  if (bodyType === "json") {
    let serialized: string | undefined;
    try {
      serialized = JSON.stringify(body);
    } catch {
      throw new ListingInputError();
    }
    if (serialized === undefined) throw new ListingInputError();
    headers["content-type"] ??= "application/json";
    return () => serialized;
  }
  if (bodyType === "text") {
    if (typeof body !== "string") throw new ListingInputError();
    headers["content-type"] ??= "text/plain; charset=utf-8";
    return () => body;
  }
  if (bodyType === "form-data") {
    if (headers["content-type"] !== undefined) throw new ListingInputError();
    const entries = formEntries(body);
    return () => {
      const form = new FormData();
      for (const [name, value] of entries) form.append(name, value);
      return form;
    };
  }
  throw new ListingInputError();
}

export function materializeListingRequest(
  listing: BazaarListing,
  callerInput: Readonly<Record<string, unknown>> = {},
): MaterializedListingRequest {
  if (Object.keys(callerInput).some((key) => !CALLER_KEYS.has(key))) {
    throw new ListingInputError();
  }
  const bazaar = listing.extensions?.bazaar;
  if (bazaar === undefined) throw new ListingInputError();
  const info = cloneRecord(bazaar.info);
  const declaredInput = cloneRecord(info.input);
  if (declaredInput.type !== "http" || typeof declaredInput.method !== "string") {
    throw new ListingInputError();
  }
  const method = declaredInput.method;
  if (!QUERY_METHODS.has(method) && !BODY_METHODS.has(method)) throw new ListingInputError();

  const candidateInput: JsonObject = { ...declaredInput };
  for (const key of CALLER_KEYS) {
    if (Object.hasOwn(callerInput, key)) candidateInput[key] = structuredClone(callerInput[key]);
  }
  candidateInput.type = declaredInput.type;
  candidateInput.method = method;
  if (declaredInput.bodyType !== undefined) candidateInput.bodyType = declaredInput.bodyType;
  const candidateInfo = { ...info, input: candidateInput };
  validateInfo(cloneRecord(bazaar.schema), candidateInfo);

  let resource: URL;
  try {
    resource = new URL(listing.resource);
  } catch {
    throw new ListingInputError();
  }
  if (
    (resource.protocol !== "http:" && resource.protocol !== "https:") ||
    resource.username !== "" ||
    resource.password !== ""
  ) {
    throw new ListingInputError();
  }
  resource.pathname = routePath(resource, bazaar.routeTemplate, candidateInput.pathParams);
  resource.hash = "";
  queryUrl(resource, candidateInput.queryParams);

  const headers = normalizeHeaders(candidateInput.headers);
  const makeBody = bodyFactory(
    method,
    candidateInput.bodyType,
    candidateInput.body,
    headers,
  );
  const normalizedUrl = normalizeResourceUrl(resource.toString());

  return Object.freeze({
    url: normalizedUrl,
    method: method as MaterializedListingRequest["method"],
    headers: Object.freeze({ ...headers }),
    body: makeBody,
    info: deepFreeze(candidateInfo),
  });
}

const inputUrl = (input: string | URL | Request): string =>
  input instanceof Request ? input.url : input.toString();

export function createListingFetch(
  request: MaterializedListingRequest,
  fetchLike: typeof globalThis.fetch,
  options: Readonly<{
    onChallenge?: (challenge: PaymentRequired) => void | Promise<void>;
    probeMethod?: "safe" | "declared";
  }> = {},
): typeof globalThis.fetch {
  let challengeExtensions: Record<string, unknown> | undefined;

  return async (input, init) => {
    if (inputUrl(input) !== request.url) throw new ListingInputError();
    const headers = new Headers(request.headers);
    const payerHeaders = new Headers(init?.headers);
    for (const [name, value] of payerHeaders) headers.set(name, value);

    const signature = headers.get(HEADERS.paymentSignature);
    if (signature !== null && challengeExtensions !== undefined) {
      try {
        const payload = decodePaymentPayload(signature);
        headers.set(HEADERS.paymentSignature, encodePaymentPayload({
          ...payload,
          extensions: {
            ...(payload.extensions ?? {}),
            ...challengeExtensions,
          },
        }));
      } catch {
        // The Payer owns wire validation and will classify its own signature.
        // Do not replace that error with a catalog-input diagnosis.
      }
    }

    const safeProbe = signature === null &&
      options.probeMethod !== "declared" &&
      request.method !== "GET" &&
      request.method !== "HEAD";
    if (safeProbe) headers.delete("content-type");
    const response = await fetchLike(request.url, {
      ...init,
      method: safeProbe ? "HEAD" : request.method,
      headers,
      body: safeProbe ? undefined : request.body(),
    });
    if (signature === null && response.status === 402) {
      const encoded = response.headers.get(HEADERS.paymentRequired);
      if (encoded !== null) {
        let challenge: PaymentRequired | undefined;
        try {
          challenge = decodePaymentRequired(encoded);
          const extensions = challenge.extensions;
          if (extensions !== null && typeof extensions === "object" && !Array.isArray(extensions)) {
            challengeExtensions = extensions;
          }
        } catch {
          // Payer.probe decodes the same header and reports the canonical wire failure.
        }
        if (challenge !== undefined) await options.onChallenge?.(challenge);
      }
    }
    return response;
  };
}
