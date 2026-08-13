import type { CatalogOutcome } from "./types.js";

const HEADER = "EXTENSION-RESPONSES";

/** The sole response-header writer for Bazaar processing outcomes. */
export function withExtensionResponse(
  response: Response,
  outcome: CatalogOutcome | undefined,
): Response {
  if (!outcome) return response;
  const value = Buffer.from(JSON.stringify({ bazaar: outcome }), "utf8").toString("base64");
  const headers = new Headers(response.headers);
  headers.append(HEADER, value);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
