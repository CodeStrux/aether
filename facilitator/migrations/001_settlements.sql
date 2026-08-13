create table if not exists settlements (
  auth_key text primary key,
  payload_hash text not null,
  network text not null,
  status text not null default 'submitting'
    check (status in ('submitting', 'settled', 'failed')),
  response jsonb,
  tx_hash text,
  created_at timestamptz not null default now(),
  completed_at timestamptz
);

create index if not exists settlements_submitting_created_at_idx
  on settlements (created_at)
  where status = 'submitting';

create index if not exists settlements_network_tx_hash_idx
  on settlements (network, tx_hash)
  where tx_hash is not null;
