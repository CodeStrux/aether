import { z } from "zod";

export const WELL_KNOWN_PATH = "/.well-known/x402-mcp";

export const McpManifestSchema = z.object({
  transport: z.enum(["streamable-http", "stdio"]),
  endpoint: z.string(),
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

export function x402StellarBazaarManifest(baseUrl: string) {
  return {
    transport: "streamable-http" as const,
    endpoint: new URL("/mcp", baseUrl).toString(),
    tools: [],
    authentication: { scheme: "none" as const },
  };
}
