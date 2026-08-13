import type { Pool } from "pg";

import { catalogOnSettle, validateForVerify } from "./ingest.js";
import { searchResources, type Ranker, type SearchRequest } from "./search.js";
import {
  serializeListEnvelope,
  serializeSearchEnvelope,
  type SearchArrayKey,
} from "./serialize.js";
import {
  createBazaarStore,
  type ListFilters,
  type ListingRow,
} from "./store.js";
import type { CatalogOutcome } from "./types.js";

export type DiscoveryFilters = Omit<ListFilters, "limit" | "offset">;

export interface BazaarCatalog {
  validate(payload: unknown): CatalogOutcome | undefined;
  catalog(
    payload: unknown,
    requirements: unknown,
    settleTx: string,
  ): Promise<CatalogOutcome | undefined>;
  list(filters: ListFilters): Promise<Record<string, unknown>>;
  search(request: SearchRequest): Promise<Record<string, unknown>>;
  count(): Promise<number>;
}

export function createBazaarCatalog(
  pool: Pool,
  options: Readonly<{
    ingestBudgetMs?: number;
    searchArrayKey?: SearchArrayKey;
    ranker?: Ranker;
    onListing?: (listing: ListingRow) => Promise<void> | void;
  }>,
): BazaarCatalog {
  const store = createBazaarStore(pool);
  return {
    validate: validateForVerify,
    catalog: (payload, requirements, settleTx) =>
      catalogOnSettle(pool, payload, requirements, settleTx, {
        budgetMs: options.ingestBudgetMs ?? 250,
        onListing: options.onListing,
      }),
    async list(filters) {
      const result = await store.list(filters);
      return serializeListEnvelope(result.items, {
        limit: filters.limit,
        offset: filters.offset,
        total: result.total,
      });
    },
    async search(request) {
      const result = await searchResources(pool, request, options.ranker);
      return serializeSearchEnvelope(
        result.items as ListingRow[],
        {
          limit: request.limit,
          cursor: result.cursor,
          partialResults: result.partialResults,
        },
        options.searchArrayKey ?? "both",
      );
    },
    count: () => store.count(),
  };
}

export { InvalidDiscoveryCursorError, LEXICAL_RANKER, RANK_WEIGHTS } from "./search.js";
export { withExtensionResponse } from "./extension-response.js";
export type { CatalogOutcome } from "./types.js";
