import type { ListingRow } from "./store.js";

export type SearchArrayKey = "resources" | "items" | "both";

/** The only public discovery-listing shaper. */
export function serializeListing(listing: ListingRow) {
  const metadata = {
    ...(listing.description ? { description: listing.description } : {}),
    ...(listing.mimeType ? { mimeType: listing.mimeType } : {}),
    ...(listing.serviceName ? { serviceName: listing.serviceName } : {}),
    ...(listing.tags.length > 0 ? { tags: listing.tags } : {}),
    ...(listing.iconUrl ? { iconUrl: listing.iconUrl } : {}),
  };
  return {
    resource: listing.resourceUrl,
    type: listing.type,
    x402Version: 2,
    accepts: listing.accepts,
    lastUpdated: Math.floor(listing.lastSeenAt.getTime() / 1_000),
    // f03's named exception to f02-output-read-only: the public on-ledger
    // settlement anchor is the Bazaar's anti-spoof evidence.
    lastSettleTx: listing.lastSettleTx,
    ...metadata,
    metadata,
    extensions: {
      bazaar: {
        info: listing.info,
        schema: listing.inputSchema,
        ...(listing.routeTemplate ? { routeTemplate: listing.routeTemplate } : {}),
      },
    },
  };
}

export function serializeListEnvelope(
  listings: readonly ListingRow[],
  pagination: Readonly<{ limit: number; offset: number; total: number }>,
) {
  return {
    x402Version: 2,
    items: listings.map(serializeListing),
    pagination,
  };
}

export function serializeSearchEnvelope(
  listings: readonly ListingRow[],
  options: Readonly<{ limit: number; cursor: string | null; partialResults: boolean }>,
  key: SearchArrayKey,
) {
  const items = listings.map(serializeListing);
  return {
    x402Version: 2,
    ...(key === "resources" || key === "both" ? { resources: items } : {}),
    ...(key === "items" || key === "both" ? { items } : {}),
    partialResults: options.partialResults,
    pagination: { limit: options.limit, cursor: options.cursor },
  };
}
