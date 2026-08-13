create table if not exists resource_embeddings (
  resource_id uuid not null references resources(id) on delete cascade,
  model text not null check (length(model) between 1 and 200),
  content_hash text not null check (content_hash ~ '^[0-9a-f]{64}$'),
  embedding double precision[] not null check (
    array_ndims(embedding) = 1 and cardinality(embedding) between 1 and 8192
  ),
  updated_at timestamptz not null default now(),
  primary key (resource_id, model)
);

create index if not exists resource_embeddings_model_idx
  on resource_embeddings (model);
