# Operator guide

What you'll have at the end: a locally running Aether, an x402 facilitator for
Stellar, with Bazaar, funded and observable settlement channels, an explicit
key and rerank boundary, and a documented scale/upgrade/rollback procedure.
Compare the deployment with the repository's [live evidence](./evidence.md)
before promoting it.

Commands assume the repository root, Node.js 22, curl, PostgreSQL client tools,
and Docker Compose or Podman Compose.

## 1. Compose up

For local testnet, create the ignored throwaway channel pool once. Exit code 2
only reports an unfunded client USDC trustline and does not prevent the
facilitator or PLAY proof from running.

```sh
( cd facilitator && npm ci --ignore-scripts )
node --experimental-strip-types e2e/setup-testnet-accounts.ts || [ "$?" -eq 2 ]
scripts/dev-stack.sh up
curl -fsS http://127.0.0.1:8402/health | python3 -m json.tool
```

The script builds the facilitator and MCP images, starts PostgreSQL at
`127.0.0.1:5434`, applies every unapplied migration transactionally, and waits
for facilitator and MCP health. Stop and remove the local database volume with:

```sh
scripts/dev-stack.sh down
```

`POSTGRES_USER` and `POSTGRES_DB` apply only when PostgreSQL first initializes
its volume. An existing developer adopting the Aether database/user names must
run `scripts/compose.sh down -v` before restarting the stack. This destroys all
local development data in that volume; back it up first if it matters.

## 2. Environment reference

### Facilitator and Bazaar

| Variable | Requirement and default |
| --- | --- |
| `DATABASE_URL` | Required PostgreSQL URL. Local host tools default to `postgres://aether:aether-local@127.0.0.1:5434/aether`. Store its password as a deployment secret. |
| `PORT` | Listener port; default `8402`. |
| `FACILITATOR_NETWORKS` | Comma-list of `testnet,pubnet`; default `testnet`. |
| `STELLAR_TESTNET_RPC_URL` | Default `https://soroban-testnet.stellar.org`. |
| `STELLAR_PUBNET_RPC_URL` | Required when pubnet is enabled. |
| `STELLAR_TESTNET_HORIZON_URL` | Default `https://horizon-testnet.stellar.org`. |
| `STELLAR_PUBNET_HORIZON_URL` | Default `https://horizon.stellar.org`. |
| `STELLAR_TESTNET_CHANNEL_SECRETS` / `STELLAR_PUBNET_CHANNEL_SECRETS` | Required comma-list for each enabled network; entries must be distinct Stellar seeds. |
| `STELLAR_TESTNET_FEE_SECRET` / `STELLAR_PUBNET_FEE_SECRET` | Optional dedicated fee-bump seed. Empty means absent. |
| `UPTO_ENABLED_NETWORKS` | Comma-list opt-in; default empty/off. Every entry must also be enabled above. |
| `STELLAR_TESTNET_UPTO_SPENDER_SECRET` / `STELLAR_PUBNET_UPTO_SPENDER_SECRET` | Required dedicated seed when `upto` is enabled; it cannot equal a channel or fee seed. |
| `TESTNET_REQUIRE_API_KEY` / `PUBNET_REQUIRE_API_KEY` | Defaults `false` / `true`. No key store ships here, so `true` fails closed with `authentication_not_configured`. |
| `KIT_BINDING_MODE` | `off`, `observe`, or `enforce`; default `observe`. Review divergence logs before enforcement. |
| `SETTLE_LOCK_TIMEOUT_MS` | Replay-lock wait; default `65000`. |
| `IDEMPOTENCY_SWEEP_MS` | Stale-submission sweep interval; default `5000`; `0` disables it. |
| `STALE_SUBMITTING_MS` | Submission age eligible for reconciliation; default `300000`. |
| `BAZAAR_INGEST_BUDGET_MS` | Catalog write/statement budget, 1–5000; default `250`. |
| `BAZAAR_SEARCH_ARRAY_KEY` | Search compatibility shape: `resources`, `items`, or default `both`. |
| `SEARCH_RERANK` | Default `off`. Set exactly `openrouter` to enable embedding ingest/query rerank. |
| `OPENROUTER_API_KEY` | Required only for OpenRouter rerank; keep in the secret store. |
| `SEARCH_RERANK_MODEL` | Required provider model identifier when rerank is enabled. |
| `SEARCH_RERANK_TIMEOUT_MS` | Per-request embedding budget (one search query, one newly cataloged listing), 1–30000; default `800`. Timeout returns lexical order with `partialResults:true`. |
| `SEARCH_RERANK_BACKFILL_TIMEOUT_MS` | Per-batch budget for the cold bulk backfill of existing listings, 1–300000; default `30000`. Nobody waits on a backfill, so it is not held to the per-request deadline. |
| `SEARCH_RERANK_MIN_QUERY_WORDS` | Skip reranking queries with fewer content words than this; default `4`, measured (see `eval/README.md`); `0` reranks everything, which measured *worse* than lexical. No provider request is made for a skipped query, so the gate also cuts spend. |

Remote RPC/Horizon endpoints must use HTTPS. URLs containing credentials,
queries, or fragments are refused; use an authenticated loopback proxy if a
provider needs a secret-bearing request. With rerank enabled, bounded public
listing text and each user search query leave the deployment for OpenRouter.
The lexical baseline needs no key. Embeddings in `resource_embeddings` are
model/content-hash scoped, validated as finite bounded vectors, and can be
deleted when disabling or changing a provider. When reranking is enabled,
rate-limit `/discovery/search` at the edge and alert on OpenRouter spend and
timeouts; each public search consumes a provider request.

### Hosted MCP

Compose fixes `MCP_TRANSPORT=http`, `MCP_HTTP_PORT=8403`, and the internal
`BAZAAR_BASE_URL`. The hosted Aether instance is
`https://aether.codestrux.tech`, with MCP at
`https://aether.codestrux.tech/mcp`. For a public deployment, set
`MCP_HTTP_HOST`, the canonical HTTPS `MCP_PUBLIC_BASE_URL`,
`MCP_REQUIRE_TOKEN=true`, and a comma-list of
lowercase SHA-256 token digests in `MCP_TOKENS_SHA256`. Tune
`MCP_RATE_LIMIT_PER_MINUTE`, `MCP_RATE_LIMIT_WINDOW_SECONDS`,
`MCP_REQUEST_TIMEOUT_MS`, `MCP_MAX_REQUEST_BYTES`, and
`MCP_MAX_RESPONSE_BYTES` at both the process and edge. Raw bearer tokens do not
belong in the manifest or database.

## 3. Provision channels

The local provisioning command creates and Friendbot-funds three testnet
channel accounts plus separate fee and test spender accounts, then writes only
the ignored mode-`0600` file:

```sh
node --experimental-strip-types e2e/setup-testnet-accounts.ts || [ "$?" -eq 2 ]
stat -c '%a %n' e2e/.testnet-keys.env
```

Production provisioning belongs in the operator's Stellar/key-management
workflow. For every enabled network:

1. Create at least three distinct G-accounts and keep each seed in the secret
   manager under that network's channel variable.
2. Fund enough native XLM for reserves and repeated Soroban fees.
3. Use a separate funded fee account when fee bumping is enabled.
4. Use another dedicated funded account for `upto`; a nonzero allowance
   settlement normally needs two Soroban transactions.
5. Start the process and verify every public address and XLM balance under the
   matching network in `/health`.

Remove a channel seed from configuration before draining or rotating it. An
ambiguous submission quarantines that account; do not reuse it in another
process until RPC proves a terminal outcome or reconciliation is complete.

## 4. Protect keys and replay state

`STELLAR_*_CHANNEL_SECRETS`, `STELLAR_*_FEE_SECRET`,
`STELLAR_*_UPTO_SPENDER_SECRET`, the database password, OpenRouter key, and MCP
tokens belong in a deployment secret store—not `.env`, Compose YAML, Git, logs,
chat, or command arguments. Mount or inject them at process start with least
privilege. The process logs variable names and redacts Stellar seeds and
database passwords from startup errors.

PostgreSQL is financial replay/reconciliation state. Back up `settlements`,
`schema_migrations`, Bazaar lifecycle tables, and the rest of the database for
the full authorization and dispute window. Restrict `search_log`: it contains
raw user queries and needs an explicit short retention/deletion policy.

## 5. Monitor `/health` and `/status`

Machine monitoring should poll JSON and alert on a non-`ok` service status,
database error, RPC/Horizon error, channel `ok:false`, falling XLM balance,
unexpected ledger drift, zero available channels, or catalog-count failures:

```sh
curl -fsS http://127.0.0.1:8402/health | python3 -m json.tool
curl -fsS http://127.0.0.1:8402/supported | python3 -m json.tool
curl -fsS http://127.0.0.1:8403/health | python3 -m json.tool
```

Humans can use `http://127.0.0.1:8402/status`. It renders one panel per network,
channel balances, the catalog count, and committed lexical evaluation history.
Also alert on settlement refusal bursts, lock timeouts, quarantined
submissions, `kit_divergence`, `idempotency_sweep_failed`, embedding timeouts,
and depleted fee accounts.

## 6. Scale deliberately

Run a single instance for one channel/spender pool. Channel leases and spender
sequence queues are in process memory; PostgreSQL replay locks do not make two
replicas safe when they share signing accounts. Multiple instances are allowed
only with disjoint channel, fee, and spender keys. True horizontal scaling with
a shared pool requires an atomic cross-instance channel/sequence coordinator
and recovery ownership protocol. Keep one PostgreSQL authority for replay
consistency, and scale ingress/read capacity around this constraint.

## 7. Upgrade and rollback

Before every upgrade, retain the currently running image/tree, run all package
and evaluation gates, and take a custom-format database backup:

```sh
for p in facilitator mcp seller-kit; do ( cd "$p" && npm ci --ignore-scripts && npm run verify ); done
node --experimental-strip-types eval/run.ts --check
pg_dump --format=custom --file=/var/backups/aether-before-upgrade.dump "$DATABASE_URL"
scripts/compose.sh build --pull facilitator mcp
scripts/compose.sh up -d facilitator mcp
curl -fsS http://127.0.0.1:8402/health | python3 -m json.tool
```

Startup applies forward-only, named, transactional migrations. An application
rollback is safe only while the retained older application understands the
new schema; stop traffic, deploy that retained image/tree, then recheck health.
Do not fake rollback by deleting rows from `schema_migrations`.

If the older application is schema-incompatible, database restore is the
boundary. Stop payment traffic and both application services, preserve a copy
of the failed database for reconciliation, then restore the pre-upgrade backup:

```sh
scripts/compose.sh stop facilitator mcp
pg_dump --format=custom --file=/var/backups/aether-failed-upgrade.dump "$DATABASE_URL"
pg_restore --clean --if-exists --no-owner --dbname="$DATABASE_URL" /var/backups/aether-before-upgrade.dump
scripts/compose.sh up -d facilitator mcp
curl -fsS http://127.0.0.1:8402/health | python3 -m json.tool
```

Restoring loses every post-backup replay, catalog, and moderation row. Reconcile
all payments submitted after the backup before accepting traffic; never retry
an indeterminate settlement merely because its database row was rolled back.
