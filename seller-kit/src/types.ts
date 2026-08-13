import type { ResourceServerOptions } from "x402-stellar-kit";

export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };

export type QueryParameter = Readonly<{
  description: string;
  example: string;
  /** Parameters are required unless explicitly marked false. */
  required?: boolean;
}>;

export type DiscoveryOutput = Readonly<{
  type: string;
  format?: string;
  example: JsonValue;
}>;

export type DiscoveryConfig = Readonly<{
  method: "GET" | "HEAD" | "DELETE";
  query: Readonly<Record<string, QueryParameter>>;
  output: DiscoveryOutput;
  routeTemplate?: string;
}>;

export type JsonSchema = Readonly<Record<string, unknown>>;

export type BazaarDiscovery = Readonly<{
  bazaar: Readonly<{
    info: Readonly<{
      input: Readonly<{
        type: "http";
        method: DiscoveryConfig["method"];
        queryParams: Readonly<Record<string, string>>;
      }>;
      output: DiscoveryOutput;
    }>;
    schema: JsonSchema;
    routeTemplate?: string;
  }>;
}>;

export type ResourceServerRequirements = ResourceServerOptions & Readonly<{
  extensions?: Readonly<Record<string, unknown>>;
}>;

export type RequirementsWithDiscovery<T extends ResourceServerRequirements> = T & Readonly<{
  extensions: Readonly<Record<string, unknown>> & BazaarDiscovery;
}>;
