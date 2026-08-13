import { Ajv2020 } from "ajv/dist/2020.js";

import { REASON } from "../reasons.js";
import { validatedRouteTemplate } from "./route-template.js";
import type {
  BazaarInfo,
  BazaarValidation,
  HttpBodyInput,
  HttpQueryInput,
  JsonObject,
  McpInput,
} from "./types.js";

const QUERY_METHODS = new Set(["GET", "HEAD", "DELETE"]);
const BODY_METHODS = new Set(["POST", "PUT", "PATCH"]);
const BODY_TYPES = new Set(["json", "form-data", "text"]);
const MCP_TRANSPORTS = new Set(["streamable-http", "sse"]);
const HTTP_QUERY_FIELDS = new Set(["type", "method", "queryParams", "pathParams", "headers"]);
const HTTP_BODY_FIELDS = new Set([
  "type", "method", "bodyType", "body", "queryParams", "pathParams", "headers",
]);
const MCP_FIELDS = new Set([
  "type", "toolName", "description", "transport", "inputSchema", "example",
]);
const INFO_FIELDS = new Set(["input", "output"]);
const OUTPUT_FIELDS = new Set(["type", "format", "example"]);
const UNSAFE_SCHEMA_KEYWORDS = new Set([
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
  "dependentSchemas",
  "unevaluatedItems",
  "unevaluatedProperties",
  "$dynamicRef",
  "$dynamicAnchor",
  "$recursiveRef",
  "$recursiveAnchor",
  "dependencies",
]);
const SCHEMA_MAP_KEYWORDS = new Set(["$defs", "definitions", "properties"]);
const SCHEMA_ARRAY_KEYWORDS = new Set(["prefixItems"]);
const SCHEMA_VALUE_KEYWORDS = new Set([
  "additionalItems",
  "additionalProperties",
  "contentSchema",
  "propertyNames",
]);
const MAX_ENUM_VALUES = 100;
const MAX_SCHEMA_NODES = 2_048;
const MAX_SCHEMA_DEPTH = 32;
const MAX_INFO_NODES = 4_096;
const MAX_INFO_DEPTH = 32;
const DRAFT_2020_12 = "https://json-schema.org/draft/2020-12/schema";

const isRecord = (value: unknown): value is JsonObject =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const hasOwn = (value: JsonObject, key: string): boolean =>
  Object.prototype.hasOwnProperty.call(value, key);

const hasOnlyKeys = (value: JsonObject, allowed: ReadonlySet<string>): boolean =>
  Object.keys(value).every((key) => allowed.has(key));

const hasOptionalRecord = (value: JsonObject, key: string): boolean =>
  !hasOwn(value, key) || isRecord(value[key]);

const hasOptionalStringHeaders = (value: JsonObject): boolean => {
  if (!hasOwn(value, "headers")) return true;
  if (!isRecord(value.headers)) return false;
  return Object.values(value.headers).every((header) => typeof header === "string");
};

type SchemaScan =
  | "ok"
  | "external"
  | "invalid"
  | "unsafe_regex"
  | "unsafe_keyword"
  | "complex";
type ScanMode = "schema" | "schema_map" | "schema_array" | "data";

function scanSchema(root: JsonObject): SchemaScan {
  const stack: Array<{ value: unknown; depth: number; mode: ScanMode }> = [
    { value: root, depth: 0, mode: "schema" },
  ];
  const referencedTargets = new Set<unknown>();
  let nodes = 0;
  while (stack.length > 0) {
    const current = stack.pop()!;
    nodes += 1;
    if (nodes > MAX_SCHEMA_NODES || current.depth > MAX_SCHEMA_DEPTH) return "complex";
    if (Array.isArray(current.value)) {
      const childMode = current.mode === "schema_array" ? "schema" : "data";
      for (const child of current.value) {
        stack.push({ value: child, depth: current.depth + 1, mode: childMode });
      }
      continue;
    }
    if (!isRecord(current.value)) continue;
    if (current.mode === "schema_map") {
      for (const child of Object.values(current.value)) {
        stack.push({ value: child, depth: current.depth + 1, mode: "schema" });
      }
      continue;
    }
    if (current.mode === "data") {
      for (const child of Object.values(current.value)) {
        stack.push({ value: child, depth: current.depth + 1, mode: "data" });
      }
      continue;
    }
    for (const [key, child] of Object.entries(current.value)) {
      // Ajv's default regexp engine is the synchronous native RegExp. Even a
      // short nested-quantifier pattern can monopolize the event loop, so the
      // initial facilitator subset rejects every schema path that can compile
      // an attacker-controlled regexp. A future RE2-backed engine can safely
      // relax this without changing the wire contract.
      if (
        (key === "pattern" && typeof child === "string") ||
        (key === "patternProperties" && isRecord(child))
      ) return "unsafe_regex";
      // Bazaar v0 intentionally supports the linear JSON Schema subset. Ajv
      // runs synchronously, so keywords with pairwise comparison or branching
      // evaluation are rejected before compilation. Instance bounds below
      // then cap every remaining per-node validation path.
      if (
        (key === "uniqueItems" && child === true) ||
        UNSAFE_SCHEMA_KEYWORDS.has(key) ||
        (key === "enum" && Array.isArray(child) && child.length > MAX_ENUM_VALUES)
      ) return "unsafe_keyword";
      if (key === "$ref" || key === "$id") {
        if (typeof child !== "string" || (child !== "#" && !child.startsWith("#/"))) {
          return typeof child === "string" && child.startsWith("#")
            ? "invalid"
            : "external";
        }
        if (key === "$ref") {
          const target = resolveLocalJsonPointer(root, child);
          if (target === undefined || (!isRecord(target) && typeof target !== "boolean")) {
            return "invalid";
          }
          // A JSON Pointer can make annotation data active as a schema. Scan
          // every referenced target in schema mode before Ajv sees it, even
          // when its storage location (examples/const/default) was data mode.
          // Object identity makes reference cycles finite without confusing
          // unreferenced annotation data for schema keywords.
          if (!referencedTargets.has(target)) {
            referencedTargets.add(target);
            stack.push({ value: target, depth: current.depth + 1, mode: "schema" });
          }
        }
      }
      const childMode: ScanMode = SCHEMA_MAP_KEYWORDS.has(key)
        ? "schema_map"
        : SCHEMA_ARRAY_KEYWORDS.has(key)
          ? "schema_array"
          : key === "items"
            ? (Array.isArray(child) ? "schema_array" : "schema")
            : SCHEMA_VALUE_KEYWORDS.has(key)
              ? "schema"
              : "data";
      stack.push({ value: child, depth: current.depth + 1, mode: childMode });
    }
  }
  return "ok";
}

function isBoundedJson(root: unknown, maximumNodes: number, maximumDepth: number): boolean {
  const stack: Array<{ value: unknown; depth: number }> = [{ value: root, depth: 0 }];
  let nodes = 0;
  while (stack.length > 0) {
    const current = stack.pop()!;
    nodes += 1;
    if (nodes > maximumNodes || current.depth > maximumDepth) return false;
    if (Array.isArray(current.value)) {
      for (const child of current.value) stack.push({ value: child, depth: current.depth + 1 });
    } else if (isRecord(current.value)) {
      for (const child of Object.values(current.value)) {
        stack.push({ value: child, depth: current.depth + 1 });
      }
    }
  }
  return true;
}

/** Resolve a plain same-document JSON Pointer without consulting any external loader. */
export function resolveLocalJsonPointer(root: JsonObject, ref: string): unknown | undefined {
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
      if (!/^(?:0|[1-9][0-9]*)$/.test(token)) return undefined;
      const index = Number(token);
      if (!Number.isSafeInteger(index) || index >= current.length) return undefined;
      current = current[index];
      continue;
    }
    if (!isRecord(current) || !hasOwn(current, token)) return undefined;
    current = current[token];
  }
  return current;
}

/**
 * Follow a plain same-document JSON Pointer chain. Cycles and references to
 * non-schema values are treated as unresolved here; Ajv remains the final
 * semantic validator after the mandatory Bazaar pins have been located.
 */
function schemaChain(root: JsonObject, start: JsonObject): JsonObject[] | undefined {
  const chain: JsonObject[] = [];
  const visited = new Set<JsonObject>();
  let current = start;
  while (true) {
    if (visited.has(current)) return undefined;
    visited.add(current);
    chain.push(current);

    if (!hasOwn(current, "$ref")) return chain;
    if (typeof current.$ref !== "string") return undefined;
    const resolved = resolveLocalJsonPointer(root, current.$ref);
    if (!isRecord(resolved)) return undefined;
    current = resolved;
  }
}

function requiresProperty(root: JsonObject, schema: JsonObject, property: string): boolean {
  const chain = schemaChain(root, schema);
  return chain?.some(
    (current) => Array.isArray(current.required) && current.required.includes(property),
  ) ?? false;
}

function propertySchemas(
  root: JsonObject,
  schema: JsonObject,
  property: string,
): JsonObject[] | undefined {
  const chain = schemaChain(root, schema);
  if (!chain) return undefined;

  const matches: JsonObject[] = [];
  for (const current of chain) {
    if (!hasOwn(current, "properties")) continue;
    if (!isRecord(current.properties)) return undefined;
    if (!hasOwn(current.properties, property)) continue;
    const candidate = current.properties[property];
    if (!isRecord(candidate)) return undefined;
    matches.push(candidate);
  }
  return matches;
}

function pinnedInputType(schema: JsonObject, actualType: unknown): boolean | "missing" {
  if (!requiresProperty(schema, schema, "input")) return "missing";
  const inputSchemas = propertySchemas(schema, schema, "input");
  if (!inputSchemas || inputSchemas.length === 0) return "missing";

  if (!inputSchemas.some((input) => requiresProperty(schema, input, "type"))) return false;
  const typeSchemas = inputSchemas.flatMap(
    (input) => propertySchemas(schema, input, "type") ?? [],
  );
  if (actualType !== "http" && actualType !== "mcp") return false;
  return typeSchemas.some((typeSchema) =>
    schemaChain(schema, typeSchema)?.some((current) => current.const === actualType),
  );
}

function normalizeInfo(info: unknown): BazaarInfo | undefined {
  if (!isRecord(info) || !hasOnlyKeys(info, INFO_FIELDS) || !isRecord(info.input)) {
    return undefined;
  }
  const input = info.input;
  let normalizedInput: HttpQueryInput | HttpBodyInput | McpInput;

  if (input.type === "http") {
    if (
      typeof input.method !== "string" ||
      !hasOptionalRecord(input, "queryParams") ||
      !hasOptionalRecord(input, "pathParams") ||
      !hasOptionalStringHeaders(input)
    ) return undefined;
    if (QUERY_METHODS.has(input.method)) {
      if (!hasOnlyKeys(input, HTTP_QUERY_FIELDS)) return undefined;
      normalizedInput = input as unknown as HttpQueryInput;
    } else if (BODY_METHODS.has(input.method)) {
      if (
        !hasOnlyKeys(input, HTTP_BODY_FIELDS) ||
        typeof input.bodyType !== "string" ||
        !BODY_TYPES.has(input.bodyType) ||
        !hasOwn(input, "body") ||
        !(typeof input.body === "string" || isRecord(input.body))
      ) return undefined;
      normalizedInput = input as unknown as HttpBodyInput;
    } else {
      return undefined;
    }
  } else if (input.type === "mcp") {
    if (
      !hasOnlyKeys(input, MCP_FIELDS) ||
      typeof input.toolName !== "string" ||
      input.toolName.length === 0 ||
      !isRecord(input.inputSchema) ||
      (input.description !== undefined && typeof input.description !== "string") ||
      (input.example !== undefined && !isRecord(input.example)) ||
      (input.transport !== undefined &&
        (typeof input.transport !== "string" || !MCP_TRANSPORTS.has(input.transport)))
    ) return undefined;
    normalizedInput = {
      ...input,
      type: "mcp",
      toolName: input.toolName,
      inputSchema: input.inputSchema,
      transport: (input.transport ?? "streamable-http") as "streamable-http" | "sse",
    } as McpInput;
  } else {
    return undefined;
  }

  let output: BazaarInfo["output"];
  if (info.output !== undefined) {
    if (
      !isRecord(info.output) ||
      !hasOnlyKeys(info.output, OUTPUT_FIELDS) ||
      typeof info.output.type !== "string" ||
      info.output.type.length === 0 ||
      (info.output.format !== undefined && typeof info.output.format !== "string")
    ) {
      return undefined;
    }
    output = info.output as BazaarInfo["output"];
  }
  return { input: normalizedInput, ...(output ? { output } : {}) };
}

function resourceUrl(payload: JsonObject): string | undefined {
  if (!isRecord(payload.resource) || typeof payload.resource.url !== "string") return undefined;
  try {
    const parsed = new URL(payload.resource.url);
    if (
      (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
      parsed.username !== "" ||
      parsed.password !== ""
    ) return undefined;
    return parsed.href;
  } catch {
    return undefined;
  }
}

/** Strictly validate the optional Bazaar extension carried by a v2 payment payload. */
export function validateBazaarExtension(payload: unknown): BazaarValidation | undefined {
  if (!isRecord(payload) || !isRecord(payload.extensions) || !hasOwn(payload.extensions, "bazaar")) {
    return undefined;
  }
  const extension = payload.extensions.bazaar;
  if (!isRecord(extension) || !isRecord(extension.info) || !isRecord(extension.schema)) {
    return { valid: false, reason: REASON.BAZAAR_EXTENSION_MALFORMED };
  }

  const url = resourceUrl(payload);
  if (!url) return { valid: false, reason: REASON.BAZAAR_RESOURCE_URL_INVALID };

  const scan = scanSchema(extension.schema);
  if (scan === "external") return { valid: false, reason: REASON.BAZAAR_SCHEMA_EXTERNAL_REF };
  if (scan === "invalid") return { valid: false, reason: REASON.BAZAAR_SCHEMA_INVALID };
  if (scan === "unsafe_regex") {
    return { valid: false, reason: REASON.BAZAAR_SCHEMA_UNSAFE_REGEX };
  }
  if (scan === "unsafe_keyword") {
    return { valid: false, reason: REASON.BAZAAR_SCHEMA_UNSAFE_KEYWORD };
  }
  if (scan === "complex") return { valid: false, reason: REASON.BAZAAR_SCHEMA_TOO_COMPLEX };
  if (extension.schema.$schema !== DRAFT_2020_12) {
    return { valid: false, reason: REASON.BAZAAR_SCHEMA_INVALID };
  }
  if (!isBoundedJson(extension.info, MAX_INFO_NODES, MAX_INFO_DEPTH)) {
    return { valid: false, reason: REASON.BAZAAR_INFO_TOO_COMPLEX };
  }

  const input = extension.info.input;
  if (!isRecord(input)) return { valid: false, reason: REASON.BAZAAR_INFO_INVALID };
  const pinned = pinnedInputType(extension.schema, input.type);
  if (pinned === "missing") return { valid: false, reason: REASON.BAZAAR_SCHEMA_MISSING_INPUT };
  if (!pinned) return { valid: false, reason: REASON.BAZAAR_SCHEMA_INPUT_TYPE_UNPINNED };

  try {
    const ajv = new Ajv2020({
      allErrors: true,
      strict: false,
      validateFormats: false,
    });
    const validate = ajv.compile(extension.schema);
    if (!validate(extension.info)) {
      return { valid: false, reason: REASON.BAZAAR_INFO_SCHEMA_MISMATCH };
    }
  } catch {
    return { valid: false, reason: REASON.BAZAAR_SCHEMA_INVALID };
  }

  const info = normalizeInfo(extension.info);
  if (!info) return { valid: false, reason: REASON.BAZAAR_INFO_INVALID };
  const type = info.input.type;
  return {
    valid: true,
    value: {
      type,
      resourceUrl: url,
      ...(type === "mcp" ? { toolName: info.input.toolName } : {}),
      info,
      schema: extension.schema,
      routeTemplate: type === "http" ? validatedRouteTemplate(extension.routeTemplate) : null,
    },
  };
}
