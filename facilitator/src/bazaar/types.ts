import type { RejectionReason } from "../reasons.js";

export type JsonObject = Record<string, unknown>;

export type BazaarReason = Extract<RejectionReason, `bazaar_${string}`>;

export type HttpQueryInput = Readonly<{
  type: "http";
  method: "GET" | "HEAD" | "DELETE";
  queryParams?: JsonObject;
  pathParams?: JsonObject;
  headers?: Record<string, string>;
}>;

export type HttpBodyInput = Readonly<{
  type: "http";
  method: "POST" | "PUT" | "PATCH";
  bodyType: "json" | "form-data" | "text";
  body: JsonObject | string;
  queryParams?: JsonObject;
  pathParams?: JsonObject;
  headers?: Record<string, string>;
}>;

export type McpInput = Readonly<{
  type: "mcp";
  toolName: string;
  description?: string;
  transport: "streamable-http" | "sse";
  inputSchema: JsonObject;
  example?: JsonObject;
}>;

export type DiscoveryOutput = Readonly<{
  type: string;
  format?: string;
  example?: unknown;
}>;

export type BazaarInfo = Readonly<{
  input: HttpQueryInput | HttpBodyInput | McpInput;
  output?: DiscoveryOutput;
}>;

export type ValidatedBazaar = Readonly<{
  type: "http" | "mcp";
  resourceUrl: string;
  toolName?: string;
  info: BazaarInfo;
  schema: JsonObject;
  routeTemplate: string | null;
}>;

export type BazaarValidation =
  | Readonly<{ valid: true; value: ValidatedBazaar }>
  | Readonly<{ valid: false; reason: BazaarReason }>;

export type CatalogOutcome =
  | Readonly<{ status: "processing" }>
  | Readonly<{ status: "success" }>
  | Readonly<{ status: "rejected"; rejectedReason: BazaarReason }>;

export type SoftDrop = Readonly<{
  field: "serviceName" | "tags" | "iconUrl";
  rule: string;
}>;

export type SanitizedResourceMetadata = Readonly<{
  serviceName?: string;
  tags?: string[];
  iconUrl?: string;
}>;
