create extension if not exists pg_trgm;

create table if not exists resources (
  id uuid primary key default gen_random_uuid(),
  network text not null,
  resource_url text not null,
  tool_name text,
  pay_to text not null,
  type text not null check (type in ('http', 'mcp')),
  info jsonb not null,
  input_schema jsonb not null,
  route_template text,
  service_name text,
  description text,
  tags text[] not null default '{}',
  icon_url text,
  mime_type text,
  param_text text not null default '',
  accepts jsonb not null,
  last_settle_tx text not null,
  first_seen_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  times_seen integer not null default 1 check (times_seen >= 1),
  version integer not null default 1 check (version >= 1),
  delisted_at timestamptz,
  search_tsv tsvector generated always as (
    setweight(to_tsvector('english'::regconfig, coalesce(service_name, '')), 'A') ||
    setweight(
      to_tsvector(
        'english'::regconfig,
        coalesce(tool_name, '') || ' ' || coalesce(description, '')
      ),
      'B'
    ) ||
    setweight(
      to_tsvector(
        'english'::regconfig,
        coalesce(tags[1], '') || ' ' ||
        coalesce(tags[2], '') || ' ' ||
        coalesce(tags[3], '') || ' ' ||
        coalesce(tags[4], '') || ' ' ||
        coalesce(tags[5], '')
      ),
      'C'
    ) ||
    setweight(to_tsvector('english'::regconfig, coalesce(param_text, '')), 'D')
  ) stored
);

create unique index if not exists resources_identity_idx
  on resources (network, resource_url, coalesce(tool_name, ''), pay_to);

create index if not exists resources_search_tsv_idx
  on resources using gin (search_tsv);

create index if not exists resources_service_name_trgm_idx
  on resources using gin (service_name gin_trgm_ops);

create table if not exists listing_events (
  id bigint generated always as identity primary key,
  resource_id uuid references resources(id) on delete set null,
  event text not null check (event in ('created', 'updated', 'rejected', 'delisted', 'restored')),
  reason text,
  payload_hash text not null,
  settle_tx text,
  at timestamptz not null default now()
);

create index if not exists listing_events_resource_at_idx
  on listing_events (resource_id, at desc);

create unique index if not exists listing_events_rejected_settlement_idx
  on listing_events (event, payload_hash, settle_tx)
  where event = 'rejected' and settle_tx is not null;

create unique index if not exists listing_events_catalog_settlement_idx
  on listing_events (resource_id, settle_tx)
  where event in ('created', 'updated') and settle_tx is not null;

create table if not exists moderation_actions (
  id bigint generated always as identity primary key,
  resource_id uuid not null references resources(id) on delete cascade,
  action text not null check (action in ('delisted', 'restored')),
  reason text not null,
  actor text not null,
  at timestamptz not null default now()
);

create index if not exists moderation_actions_resource_at_idx
  on moderation_actions (resource_id, at desc);

create table if not exists search_log (
  id bigint generated always as identity primary key,
  query text not null,
  network text,
  result_ids uuid[] not null default '{}',
  top_score double precision,
  partial boolean not null,
  chosen_resource_id uuid references resources(id) on delete set null,
  at timestamptz not null default now()
);

create index if not exists search_log_at_idx on search_log (at desc);
