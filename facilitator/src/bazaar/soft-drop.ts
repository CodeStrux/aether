import { domainToASCII } from "node:url";

import type {
  JsonObject,
  SanitizedResourceMetadata,
  SoftDrop,
} from "./types.js";

const PRINTABLE_ASCII = /^[\x20-\x7e]+$/u;
const CONTROL_CHARACTER = /\p{Cc}/u;
const IPV4 = /^\d{1,3}(?:\.\d{1,3}){3}$/u;
const ALL_DIGITS = /^\d+$/u;
const HEX_LITERAL = /^0x[0-9a-f]+$/iu;
const LOOPBACK_HOSTNAMES = new Set([
  "localhost",
  "localhost.localdomain",
  "ip6-localhost",
  "ip6-loopback",
]);

const hasOwn = (value: JsonObject, key: string): boolean =>
  Object.prototype.hasOwnProperty.call(value, key);

function isValidServiceName(value: unknown): value is string {
  return typeof value === "string" &&
    value.length > 0 &&
    value.length <= 32 &&
    PRINTABLE_ASCII.test(value);
}

function serviceNameRule(value: unknown): string {
  if (typeof value !== "string") return "not_string";
  if (value.length === 0) return "empty";
  if (value.length > 32) return "too_long";
  return "non_printable_ascii";
}

function iconUrlRule(value: unknown): string | undefined {
  if (typeof value !== "string") return "not_string";
  if (value.length === 0) return "empty";
  if (value.length > 2048) return "too_long";
  if (CONTROL_CHARACTER.test(value)) return "control_character";

  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return "invalid_absolute_url";
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "invalid_protocol";
  if (parsed.username !== "" || parsed.password !== "") return "credentials";
  if (parsed.host.startsWith("[") || parsed.hostname.startsWith("[")) return "ip_literal";

  let hostname: string;
  try {
    hostname = decodeURIComponent(parsed.hostname);
  } catch {
    return "invalid_percent_encoding";
  }
  hostname = domainToASCII(hostname).toLowerCase();
  if (hostname === "") return "invalid_idn";
  // A terminal DNS root label is semantically equivalent (`localhost.`), so
  // strip it before applying the exact loopback and encoded-IP deny lists.
  if (hostname.endsWith(".")) hostname = hostname.slice(0, -1);
  if (LOOPBACK_HOSTNAMES.has(hostname)) return "loopback_hostname";
  if (IPV4.test(hostname) || ALL_DIGITS.test(hostname) || HEX_LITERAL.test(hostname)) {
    return "ip_literal";
  }
  return undefined;
}

function sanitizeTagValues(value: unknown, drops: SoftDrop[]): string[] | undefined {
  if (!Array.isArray(value)) {
    drops.push({ field: "tags", rule: "not_array" });
    return undefined;
  }

  const valid: string[] = [];
  const seen = new Set<string>();
  for (const entry of value) {
    if (typeof entry !== "string") {
      drops.push({ field: "tags", rule: "not_string" });
      continue;
    }
    if (entry.length === 0) {
      drops.push({ field: "tags", rule: "empty" });
      continue;
    }
    if (entry.length > 32) {
      drops.push({ field: "tags", rule: "too_long" });
      continue;
    }
    if (!PRINTABLE_ASCII.test(entry)) {
      drops.push({ field: "tags", rule: "non_printable_ascii" });
      continue;
    }
    const key = entry.toLowerCase();
    if (seen.has(key)) {
      drops.push({ field: "tags", rule: "duplicate" });
      continue;
    }
    seen.add(key);
    if (valid.length >= 5) {
      drops.push({ field: "tags", rule: "max_entries" });
      continue;
    }
    valid.push(entry);
  }

  return valid.length > 0 ? valid : undefined;
}

/** Apply the spec's field-local soft drops without rejecting the containing listing. */
export function sanitizeResourceMetadata(resource: unknown): Readonly<{
  metadata: SanitizedResourceMetadata;
  drops: SoftDrop[];
}> {
  const record = resource !== null && typeof resource === "object" && !Array.isArray(resource)
    ? resource as JsonObject
    : {};
  const metadata: {
    serviceName?: string;
    tags?: string[];
    iconUrl?: string;
  } = {};
  const drops: SoftDrop[] = [];

  if (hasOwn(record, "serviceName")) {
    if (isValidServiceName(record.serviceName as string | undefined)) {
      metadata.serviceName = record.serviceName as string;
    } else {
      drops.push({ field: "serviceName", rule: serviceNameRule(record.serviceName) });
    }
  }

  if (hasOwn(record, "tags")) {
    const tags = sanitizeTagValues(record.tags, drops);
    if (tags) metadata.tags = tags;
  }

  if (hasOwn(record, "iconUrl")) {
    const rule = iconUrlRule(record.iconUrl);
    if (rule === undefined) {
      metadata.iconUrl = record.iconUrl as string;
    } else {
      drops.push({ field: "iconUrl", rule });
    }
  }

  return { metadata, drops };
}
