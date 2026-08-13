import { domainToASCII } from "node:url";

import { Ajv2020 } from "ajv/dist/2020.js";

import { fail, SellerDiscoveryError } from "./errors.js";
import type { BazaarDiscovery, DiscoveryConfig, JsonValue } from "./types.js";

type JsonObject = Record<string, unknown>;
type ScanMode = "schema" | "schema_map" | "schema_array" | "data";
type SchemaScan = "ok" | "external" | "invalid" | "unsafe" | "complex";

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
  "contains", "minContains", "maxContains", "allOf", "anyOf", "oneOf", "not", "if",
  "then", "else", "dependentSchemas", "unevaluatedItems", "unevaluatedProperties",
  "$dynamicRef", "$dynamicAnchor", "$recursiveRef", "$recursiveAnchor", "dependencies",
]);
const SCHEMA_MAP_KEYWORDS = new Set(["$defs", "definitions", "properties"]);
const SCHEMA_ARRAY_KEYWORDS = new Set(["prefixItems"]);
const SCHEMA_VALUE_KEYWORDS = new Set([
  "additionalItems", "additionalProperties", "contentSchema", "propertyNames",
]);
const MAX_ENUM_VALUES = 100;
const MAX_SCHEMA_NODES = 2_048;
const MAX_SCHEMA_DEPTH = 32;
const MAX_INFO_NODES = 4_096;
const MAX_INFO_DEPTH = 32;
const DRAFT_2020_12 = "https://json-schema.org/draft/2020-12/schema";
const ROUTE_TEMPLATE = /^\/[a-zA-Z0-9_/:.\-~%]+$/u;
const PARAMETER_NAME = /^[a-zA-Z][a-zA-Z0-9_.-]{0,63}$/u;
const CONTROL_CHARACTER = /\p{Cc}/u;
const PRINTABLE_ASCII = /^[\x20-\x7e]+$/u;
const IPV4 = /^\d{1,3}(?:\.\d{1,3}){3}$/u;
const ALL_DIGITS = /^\d+$/u;
const HEX_LITERAL = /^0x[0-9a-f]+$/iu;
const LOOPBACK_HOSTNAMES = new Set([
  "localhost", "localhost.localdomain", "ip6-localhost", "ip6-loopback",
]);

const isRecord = (value: unknown): value is JsonObject =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const hasOwn = (value: JsonObject, key: string): boolean =>
  Object.prototype.hasOwnProperty.call(value, key);
const hasOnlyKeys = (value: JsonObject, allowed: ReadonlySet<string>): boolean =>
  Object.keys(value).every((key) => allowed.has(key));

function isBoundedJson(root: unknown, maximumNodes: number, maximumDepth: number): boolean {
  const stack: Array<{ value: unknown; depth: number }> = [{ value: root, depth: 0 }];
  const seen = new WeakSet<object>();
  let nodes = 0;
  while (stack.length > 0) {
    const current = stack.pop()!;
    nodes += 1;
    if (nodes > maximumNodes || current.depth > maximumDepth) return false;
    const value = current.value;
    if (value === null || typeof value === "string" || typeof value === "boolean") continue;
    if (typeof value === "number") {
      if (!Number.isFinite(value)) return false;
      continue;
    }
    if (typeof value !== "object") return false;
    if (seen.has(value)) return false;
    seen.add(value);
    if (Array.isArray(value)) {
      for (const child of value) stack.push({ value: child, depth: current.depth + 1 });
      continue;
    }
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) return false;
    for (const child of Object.values(value)) {
      stack.push({ value: child, depth: current.depth + 1 });
    }
  }
  return true;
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
    } else {
      if (!isRecord(current) || !hasOwn(current, token)) return undefined;
      current = current[token];
    }
  }
  return current;
}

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
      const mode = current.mode === "schema_array" ? "schema" : "data";
      for (const child of current.value) {
        stack.push({ value: child, depth: current.depth + 1, mode });
      }
      continue;
    }
    if (!isRecord(current.value)) continue;
    if (current.mode === "schema_map" || current.mode === "data") {
      const mode = current.mode === "schema_map" ? "schema" : "data";
      for (const child of Object.values(current.value)) {
        stack.push({ value: child, depth: current.depth + 1, mode });
      }
      continue;
    }
    for (const [key, child] of Object.entries(current.value)) {
      if (
        (key === "pattern" && typeof child === "string") ||
        (key === "patternProperties" && isRecord(child)) ||
        (key === "uniqueItems" && child === true) ||
        UNSAFE_SCHEMA_KEYWORDS.has(key) ||
        (key === "enum" && Array.isArray(child) && child.length > MAX_ENUM_VALUES)
      ) return "unsafe";
      if (key === "$ref" || key === "$id") {
        if (typeof child !== "string" || (child !== "#" && !child.startsWith("#/"))) {
          return typeof child === "string" && child.startsWith("#") ? "invalid" : "external";
        }
        if (key === "$ref") {
          const target = resolveLocalJsonPointer(root, child);
          if (target === undefined || (!isRecord(target) && typeof target !== "boolean")) {
            return "invalid";
          }
          if (!referencedTargets.has(target)) {
            referencedTargets.add(target);
            stack.push({ value: target, depth: current.depth + 1, mode: "schema" });
          }
        }
      }
      const mode: ScanMode = SCHEMA_MAP_KEYWORDS.has(key)
        ? "schema_map"
        : SCHEMA_ARRAY_KEYWORDS.has(key)
          ? "schema_array"
          : key === "items"
            ? (Array.isArray(child) ? "schema_array" : "schema")
            : SCHEMA_VALUE_KEYWORDS.has(key)
              ? "schema"
              : "data";
      stack.push({ value: child, depth: current.depth + 1, mode });
    }
  }
  return "ok";
}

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
  return schemaChain(root, schema)?.some(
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
  const typeSchemas = inputSchemas.flatMap((input) => propertySchemas(schema, input, "type") ?? []);
  if (actualType !== "http" && actualType !== "mcp") return false;
  return typeSchemas.some((typeSchema) =>
    schemaChain(schema, typeSchema)?.some((current) => current.const === actualType),
  );
}

function hasOptionalRecord(value: JsonObject, key: string): boolean {
  return !hasOwn(value, key) || isRecord(value[key]);
}

function hasOptionalStringHeaders(value: JsonObject): boolean {
  if (!hasOwn(value, "headers")) return true;
  return isRecord(value.headers) &&
    Object.values(value.headers).every((header) => typeof header === "string");
}

function isNormalizedInfo(info: unknown): boolean {
  if (!isRecord(info) || !hasOnlyKeys(info, INFO_FIELDS) || !isRecord(info.input)) return false;
  const input = info.input;
  if (input.type === "http") {
    if (
      typeof input.method !== "string" || !hasOptionalRecord(input, "queryParams") ||
      !hasOptionalRecord(input, "pathParams") || !hasOptionalStringHeaders(input)
    ) return false;
    if (QUERY_METHODS.has(input.method)) {
      if (!hasOnlyKeys(input, HTTP_QUERY_FIELDS)) return false;
    } else if (BODY_METHODS.has(input.method)) {
      if (
        !hasOnlyKeys(input, HTTP_BODY_FIELDS) || typeof input.bodyType !== "string" ||
        !BODY_TYPES.has(input.bodyType) || !hasOwn(input, "body") ||
        !(typeof input.body === "string" || isRecord(input.body))
      ) return false;
    } else return false;
  } else if (input.type === "mcp") {
    if (
      !hasOnlyKeys(input, MCP_FIELDS) || typeof input.toolName !== "string" ||
      input.toolName.length === 0 || !isRecord(input.inputSchema) ||
      (input.description !== undefined && typeof input.description !== "string") ||
      (input.example !== undefined && !isRecord(input.example)) ||
      (input.transport !== undefined &&
        (typeof input.transport !== "string" || !MCP_TRANSPORTS.has(input.transport)))
    ) return false;
  } else return false;
  if (info.output !== undefined) {
    if (
      !isRecord(info.output) || !hasOnlyKeys(info.output, OUTPUT_FIELDS) ||
      typeof info.output.type !== "string" || info.output.type.length === 0 ||
      (info.output.format !== undefined && typeof info.output.format !== "string")
    ) return false;
  }
  return true;
}

function validRouteTemplate(value: unknown): boolean {
  if (typeof value !== "string" || value.length === 0 || !ROUTE_TEMPLATE.test(value)) return false;
  try {
    const decoded = decodeURIComponent(value);
    return !decoded.includes("..") && !decoded.includes("://");
  } catch {
    return false;
  }
}

function validateResourceUrl(resource: unknown): void {
  if (!isRecord(resource)) throw new SellerDiscoveryError("invalid_resource_url");
  const url = resource.url;
  if (typeof url !== "string") throw new SellerDiscoveryError("invalid_resource_url");
  try {
    const parsed = new URL(url);
    if (
      (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
      parsed.username !== "" || parsed.password !== ""
    ) fail("invalid_resource_url");
  } catch {
    fail("invalid_resource_url");
  }
}

function invalidIconUrl(value: unknown): boolean {
  if (typeof value !== "string" || value.length === 0 || value.length > 2_048) return true;
  if (CONTROL_CHARACTER.test(value)) return true;
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return true;
  }
  if (
    (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
    parsed.username !== "" || parsed.password !== "" ||
    parsed.host.startsWith("[") || parsed.hostname.startsWith("[")
  ) return true;
  let hostname: string;
  try {
    hostname = domainToASCII(decodeURIComponent(parsed.hostname)).toLowerCase();
  } catch {
    return true;
  }
  if (hostname.endsWith(".")) hostname = hostname.slice(0, -1);
  return hostname === "" || LOOPBACK_HOSTNAMES.has(hostname) || IPV4.test(hostname) ||
    ALL_DIGITS.test(hostname) || HEX_LITERAL.test(hostname);
}

export function validateResource(resource: unknown): void {
  validateResourceUrl(resource);
  const record = resource as JsonObject;
  if (hasOwn(record, "serviceName")) {
    const value = record.serviceName;
    if (
      typeof value !== "string" || value.length === 0 || value.length > 32 ||
      !PRINTABLE_ASCII.test(value)
    ) fail("invalid_metadata");
  }
  if (hasOwn(record, "tags")) {
    const tags = record.tags;
    if (!Array.isArray(tags)) throw new SellerDiscoveryError("invalid_metadata");
    const seen = new Set<string>();
    if (tags.length === 0 || tags.length > 5) fail("invalid_metadata");
    for (const tag of tags) {
      if (
        typeof tag !== "string" || tag.length === 0 || tag.length > 32 ||
        !PRINTABLE_ASCII.test(tag) || seen.has(tag.toLowerCase())
      ) fail("invalid_metadata");
      seen.add(tag.toLowerCase());
    }
  }
  if (hasOwn(record, "iconUrl") && invalidIconUrl(record.iconUrl)) fail("invalid_metadata");
}

export function validateDeclaration(declaration: unknown): asserts declaration is BazaarDiscovery {
  if (!isRecord(declaration) || !hasOnlyKeys(declaration, new Set(["bazaar"]))) {
    throw new SellerDiscoveryError("malformed_declaration");
  }
  const extension = declaration.bazaar;
  if (!isRecord(extension) || !isRecord(extension.info) || !isRecord(extension.schema)) {
    throw new SellerDiscoveryError("malformed_declaration");
  }
  if (hasOwn(extension, "routeTemplate") && !validRouteTemplate(extension.routeTemplate)) {
    fail("invalid_route_template");
  }
  const scan = scanSchema(extension.schema as JsonObject);
  if (scan === "unsafe") fail("unsafe_schema");
  if (scan === "complex") fail("schema_too_complex");
  if (scan !== "ok" || extension.schema.$schema !== DRAFT_2020_12) fail("invalid_schema");
  if (!isBoundedJson(extension.info, MAX_INFO_NODES, MAX_INFO_DEPTH)) fail("info_too_complex");
  const input = extension.info.input;
  if (!isRecord(input)) throw new SellerDiscoveryError("invalid_info");
  const pinned = pinnedInputType(extension.schema as JsonObject, input.type);
  if (pinned === "missing") fail("missing_input_schema");
  if (!pinned) fail("unpinned_input_type");
  try {
    const validate = new Ajv2020({ allErrors: true, strict: false, validateFormats: false })
      .compile(extension.schema);
    if (!validate(extension.info)) fail("info_schema_mismatch");
  } catch (error) {
    if (error instanceof Error && error.name === "SellerDiscoveryError") throw error;
    fail("invalid_schema");
  }
  if (!isNormalizedInfo(extension.info)) fail("invalid_info");
}

function validText(value: unknown, maximumLength: number): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= maximumLength &&
    !CONTROL_CHARACTER.test(value);
}

export function validateConfig(config: DiscoveryConfig): void {
  if (!isRecord(config) || !QUERY_METHODS.has(config.method) || !isRecord(config.query)) {
    fail("invalid_configuration");
  }
  const entries = Object.entries(config.query);
  if (entries.length > 100) fail("invalid_parameter");
  for (const [name, parameter] of entries) {
    if (
      !PARAMETER_NAME.test(name) || !isRecord(parameter) ||
      !validText(parameter.description, 512) || !validText(parameter.example, 2_048) ||
      (parameter.required !== undefined && typeof parameter.required !== "boolean")
    ) fail("invalid_parameter");
  }
  if (
    !isRecord(config.output) || !validText(config.output.type, 64) ||
    (config.output.format !== undefined && !validText(config.output.format, 128)) ||
    !hasOwn(config.output, "example") ||
    !isBoundedJson(config.output.example, MAX_INFO_NODES - 20, MAX_INFO_DEPTH - 4)
  ) fail("invalid_output");
  if (config.routeTemplate !== undefined && !validRouteTemplate(config.routeTemplate)) {
    fail("invalid_route_template");
  }
}

export const cloneJson = <T extends JsonValue>(value: T): T => structuredClone(value);
