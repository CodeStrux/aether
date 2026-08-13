import { z } from "zod";

export const WELL_KNOWN_PATH = "/.well-known/x402-mcp";

export const McpManifestSchema = z.object({
  name: z.string(),
  version: z.string(),
  transport: z.enum(["streamable-http", "stdio"]),
  endpoint: z.string(),
  skill: z.string(),
  tools: z.array(
    z.object({
      name: z.string(),
      description: z.string(),
    }),
  ),
  authentication: z.object({
    scheme: z.enum(["none", "bearer"]),
    howToObtain: z.string().optional(),
  }),
  limits: z.record(z.string(), z.unknown()).optional(),
});

export type ManifestOptions = Readonly<{
  tools?: readonly Readonly<{ name: string; description: string }>[];
  requireToken?: boolean;
  limits?: Readonly<Record<string, unknown>>;
  version?: string;
}>;

export function x402StellarBazaarManifest(
  baseUrl: string,
  options: ManifestOptions = {},
) {
  return {
    name: "x402-stellar-bazaar-mcp",
    version: options.version ?? "0.0.0",
    transport: "streamable-http" as const,
    endpoint: new URL("/mcp", baseUrl).toString(),
    skill: new URL("/skill", baseUrl).toString(),
    tools: (options.tools ?? []).map(({ name, description }) => ({ name, description })),
    authentication: options.requireToken === true
      ? {
          scheme: "bearer" as const,
          howToObtain: "Bearer tokens are configured by the server operator; this service has no token-issuance endpoint.",
        }
      : { scheme: "none" as const },
    ...(options.limits === undefined ? {} : { limits: options.limits }),
  };
}
