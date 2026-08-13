import { createHash } from "node:crypto";

import type { Pool, PoolClient, QueryResult, QueryResultRow } from "pg";

import type { JsonObject } from "./types.js";

export interface Queryable {
  query<R extends QueryResultRow = QueryResultRow>(
    text: string,
    values?: readonly unknown[],
  ): Promise<QueryResult<R>>;
}

export type ListingInput = Readonly<{
  network: string;
  resourceUrl: string;
  toolName: string | null;
  payTo: string;
  type: "http" | "mcp";
  info: JsonObject;
  inputSchema: JsonObject;
  routeTemplate: string | null;
  serviceName: string | null;
  description: string | null;
  tags: string[];
  iconUrl: string | null;
  mimeType: string | null;
  paramText: string;
  accepts: unknown[];
  settleTx: string;
  payloadHash: string;
  eventReason: string | null;
}>;

export type ListingRow = Readonly<{
  id: string;
  network: string;
  resourceUrl: string;
  toolName: string | null;
  payTo: string;
  type: "http" | "mcp";
  info: JsonObject;
  inputSchema: JsonObject;
  routeTemplate: string | null;
  serviceName: string | null;
  description: string | null;
  tags: string[];
  iconUrl: string | null;
  mimeType: string | null;
  paramText: string;
  accepts: unknown[];
  lastSettleTx: string;
  firstSeenAt: Date;
  lastSeenAt: Date;
  timesSeen: number;
  version: number;
  delistedAt: Date | null;
}>;

export type ListFilters = Readonly<{
  type?: "http" | "mcp";
  payTo?: string;
  scheme?: string;
  network?: string;
  extensions?: string;
  limit: number;
  offset: number;
}>;

export type ListResult = Readonly<{ items: ListingRow[]; total: number }>;

export const RESOURCE_SELECT_COLUMNS = `
  id,
  network,
  resource_url as "resourceUrl",
  tool_name as "toolName",
  pay_to as "payTo",
  type,
  info,
  input_schema as "inputSchema",
  route_template as "routeTemplate",
  service_name as "serviceName",
  description,
  tags,
  icon_url as "iconUrl",
  mime_type as "mimeType",
  param_text as "paramText",
  accepts,
  last_settle_tx as "lastSettleTx",
  first_seen_at as "firstSeenAt",
  last_seen_at as "lastSeenAt",
  times_seen as "timesSeen",
  version,
  delisted_at as "delistedAt"
`;

function resourceValues(input: ListingInput): unknown[] {
  return [
    input.network,
    input.resourceUrl,
    input.toolName,
    input.payTo,
    input.type,
    input.info,
    input.inputSchema,
    input.routeTemplate,
    input.serviceName,
    input.description,
    input.tags,
    input.iconUrl,
    input.mimeType,
    input.paramText,
    // node-postgres maps JavaScript arrays to PostgreSQL array literals. This
    // column is JSONB, so encode the JSON array explicitly at the boundary.
    JSON.stringify(input.accepts),
    input.settleTx,
  ];
}

export function buildListWhere(
  filters: Omit<ListFilters, "limit" | "offset">,
  startIndex = 1,
): Readonly<{ clause: string; values: unknown[]; nextIndex: number }> {
  const conditions = ["delisted_at is null"];
  const values: unknown[] = [];
  let index = startIndex;
  const add = (condition: (placeholder: string) => string, value: unknown) => {
    const placeholder = `$${index}`;
    index += 1;
    values.push(value);
    conditions.push(condition(placeholder));
  };

  if (filters.type !== undefined) add((p) => `type = ${p}`, filters.type);
  if (filters.payTo !== undefined) add((p) => `pay_to = ${p}`, filters.payTo);
  if (filters.scheme !== undefined) {
    add(
      (p) => `exists (
        select 1 from jsonb_array_elements(accepts) accepted
        where accepted ->> 'scheme' = ${p}
      )`,
      filters.scheme,
    );
  }
  if (filters.network !== undefined) add((p) => `network = ${p}`, filters.network);
  if (filters.extensions !== undefined && filters.extensions !== "bazaar") conditions.push("false");

  return { clause: conditions.join(" and "), values, nextIndex: index };
}

async function insertListingEvent(
  db: Queryable,
  resourceId: string,
  event: "created" | "updated",
  input: ListingInput,
): Promise<void> {
  await db.query(
    `insert into listing_events (resource_id, event, reason, payload_hash, settle_tx)
     values ($1, $2, $3, $4, $5)`,
    [resourceId, event, input.eventReason, input.payloadHash, input.settleTx],
  );
}

export interface BazaarStore {
  upsert(input: ListingInput): Promise<Readonly<{
    listing: ListingRow;
    event: "created" | "updated" | "unchanged";
  }>>;
  recordRejected(reason: string, payloadHash: string, settleTx: string): Promise<void>;
  getByIdentity(identity: Readonly<{
    network: string;
    resourceUrl: string;
    toolName?: string | null;
    payTo: string;
  }>): Promise<ListingRow | null>;
  list(filters: ListFilters): Promise<ListResult>;
  count(): Promise<number>;
  delist(resourceId: string, reason: string, actor: string): Promise<boolean>;
  restore(resourceId: string, reason: string, actor: string): Promise<boolean>;
}

export function createBazaarStore(db: Queryable | Pool | PoolClient): BazaarStore {
  const queryable = db as Queryable;

  const selectByIdentity = async (
    identity: Parameters<BazaarStore["getByIdentity"]>[0],
    forUpdate: boolean,
  ): Promise<ListingRow | null> => {
    const result = await queryable.query<ListingRow & QueryResultRow>(
      `select ${RESOURCE_SELECT_COLUMNS}
       from resources
       where network = $1
         and resource_url = $2
         and coalesce(tool_name, '') = coalesce($3::text, '')
         and pay_to = $4
       ${forUpdate ? "for update" : ""}`,
      [identity.network, identity.resourceUrl, identity.toolName ?? null, identity.payTo],
    );
    return result.rows[0] ?? null;
  };
  const getByIdentity: BazaarStore["getByIdentity"] = (identity) =>
    selectByIdentity(identity, false);

  return {
    async upsert(input) {
      const values = resourceValues(input);
      const inserted = await queryable.query<ListingRow & QueryResultRow>(
        `insert into resources (
           network, resource_url, tool_name, pay_to, type, info, input_schema,
           route_template, service_name, description, tags, icon_url, mime_type,
           param_text, accepts, last_settle_tx
         ) values (
           $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16
         )
         on conflict (network, resource_url, (coalesce(tool_name, '')), pay_to) do nothing
         returning ${RESOURCE_SELECT_COLUMNS}`,
        values,
      );
      if (inserted.rows[0]) {
        await insertListingEvent(queryable, inserted.rows[0].id, "created", input);
        return { listing: inserted.rows[0], event: "created" };
      }

      // Ingest invokes this store inside one transaction. Locking the identity
      // serializes concurrent settlements before consulting the durable event
      // history, so replaying A after a later settlement B cannot roll catalog
      // metadata back to A.
      const existing = await selectByIdentity({
        network: input.network,
        resourceUrl: input.resourceUrl,
        toolName: input.toolName,
        payTo: input.payTo,
      }, true);
      if (!existing) throw new Error("Bazaar identity disappeared during upsert");

      const replay = await queryable.query<{ seen: boolean } & QueryResultRow>(
        `select exists (
           select 1 from listing_events
           where resource_id = $1
             and settle_tx = $2
             and event in ('created', 'updated')
         ) as seen`,
        [existing.id, input.settleTx],
      );
      if (replay.rows[0]?.seen) return { listing: existing, event: "unchanged" };

      const updated = await queryable.query<ListingRow & QueryResultRow>(
        `update resources set
           type = $5,
           info = $6,
           input_schema = $7,
           route_template = $8,
           service_name = $9,
           description = $10,
           tags = $11,
           icon_url = $12,
           mime_type = $13,
           param_text = $14,
           accepts = $15,
           last_settle_tx = $16,
           last_seen_at = now(),
           times_seen = times_seen + 1,
           version = version + 1
         where network = $1
           and resource_url = $2
           and coalesce(tool_name, '') = coalesce($3::text, '')
           and pay_to = $4
           and last_settle_tx is distinct from $16
         returning ${RESOURCE_SELECT_COLUMNS}`,
        values,
      );
      if (updated.rows[0]) {
        await insertListingEvent(queryable, updated.rows[0].id, "updated", input);
        return { listing: updated.rows[0], event: "updated" };
      }
      return { listing: existing, event: "unchanged" };
    },

    async recordRejected(reason, payloadHash, settleTx) {
      await queryable.query(
        `insert into listing_events (event, reason, payload_hash, settle_tx)
         values ('rejected', $1, $2, $3)
         on conflict do nothing`,
        [reason, payloadHash, settleTx],
      );
    },

    getByIdentity,

    async list(filters) {
      const where = buildListWhere(filters);
      const countResult = await queryable.query<{ total: number } & QueryResultRow>(
        `select count(*)::int as total from resources where ${where.clause}`,
        where.values,
      );
      const pageValues = [...where.values, filters.limit, filters.offset];
      const result = await queryable.query<ListingRow & QueryResultRow>(
        `select ${RESOURCE_SELECT_COLUMNS}
         from resources
         where ${where.clause}
         order by last_seen_at desc, id
         limit $${where.nextIndex} offset $${where.nextIndex + 1}`,
        pageValues,
      );
      return { items: result.rows, total: countResult.rows[0]?.total ?? 0 };
    },

    async count() {
      const result = await queryable.query<{ count: number } & QueryResultRow>(
        "select count(*)::int as count from resources where delisted_at is null",
      );
      return result.rows[0]?.count ?? 0;
    },

    async delist(resourceId, reason, actor) {
      const payloadHash = createHash("sha256")
        .update(`moderation:delisted:${resourceId}:${reason}:${actor}`)
        .digest("hex");
      const result = await queryable.query<{ resource_id: string } & QueryResultRow>(
        `with changed as (
           update resources set delisted_at = now()
           where id = $1 and delisted_at is null
           returning id
         ), moderation as (
           insert into moderation_actions (resource_id, action, reason, actor)
           select id, 'delisted', $2, $3 from changed
         )
         insert into listing_events (resource_id, event, reason, payload_hash)
         select id, 'delisted', $2, $4 from changed
         returning resource_id`,
        [resourceId, reason, actor, payloadHash],
      );
      return result.rowCount === 1;
    },

    async restore(resourceId, reason, actor) {
      const payloadHash = createHash("sha256")
        .update(`moderation:restored:${resourceId}:${reason}:${actor}`)
        .digest("hex");
      const result = await queryable.query<{ resource_id: string } & QueryResultRow>(
        `with changed as (
           update resources set delisted_at = null
           where id = $1 and delisted_at is not null
           returning id
         ), moderation as (
           insert into moderation_actions (resource_id, action, reason, actor)
           select id, 'restored', $2, $3 from changed
         )
         insert into listing_events (resource_id, event, reason, payload_hash)
         select id, 'restored', $2, $4 from changed
         returning resource_id`,
        [resourceId, reason, actor, payloadHash],
      );
      return result.rowCount === 1;
    },
  };
}
