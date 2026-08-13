# Operator guide

Run one facilitator instance per channel-account pool. The current locking and
channel allocation model is single-instance; horizontal replicas need a shared,
atomic channel/sequence coordinator before they may share a pool. Provision at
least several funded channel accounts and, when fee bumping is enabled, a
separate funded fee account for each enabled network; rotate them before
exhaustion or compromise.

| Variable | Purpose / safe default |
| --- | --- |
| `DATABASE_URL` | Required PostgreSQL connection string; keep its password in a secret store. |
| `PORT` | HTTP listener port; `8402` locally. |
| `FACILITATOR_NETWORKS` | Comma-separated enabled networks; local Compose defaults to `testnet`. |
| `STELLAR_TESTNET_RPC_URL` / `STELLAR_PUBNET_RPC_URL` | Network-specific Soroban RPC endpoint. Testnet defaults to `https://soroban-testnet.stellar.org`; pubnet has no default and must be explicit. Remote endpoints must use HTTPS; HTTP is accepted only on loopback. Credentials, query strings, and fragments are rejected, so use an authenticated local proxy when a provider requires them. |
| `STELLAR_TESTNET_HORIZON_URL` / `STELLAR_PUBNET_HORIZON_URL` | Network-specific Horizon endpoint. Defaults are `https://horizon-testnet.stellar.org` and `https://horizon.stellar.org`; the same HTTPS, loopback, and no-secret-URL rules apply. |
| `STELLAR_TESTNET_CHANNEL_SECRETS` / `STELLAR_PUBNET_CHANNEL_SECRETS` | Comma-separated channel signer secrets. Never commit or log them. |
| `STELLAR_TESTNET_FEE_SECRET` / `STELLAR_PUBNET_FEE_SECRET` | Optional fee-bump signer secret, distinct from channel accounts. Omit it for upstream single-signer fee sponsorship. |
| `TESTNET_REQUIRE_API_KEY` / `PUBNET_REQUIRE_API_KEY` | Defaults to `false` / `true`. This brief has no key store, so `true` deliberately refuses payment and supported-surface requests with `authentication_not_configured`. |
| `KIT_BINDING_MODE` | `off`, `observe`, or `enforce`; defaults to `observe`. Promote only after reviewing divergence logs for the canonical clients you support. |
| `SETTLE_LOCK_TIMEOUT_MS` | Maximum time to wait for an in-flight settlement lock; local default `65000`. |
| `IDEMPOTENCY_SWEEP_MS` | Stale-submission reconciliation interval; defaults to `5000` outside tests. `0` disables it. It does not delete replay records. |
| `STALE_SUBMITTING_MS` | Age at which a submitting idempotency record is considered stale; local default `300000`. |

For testnet, create the throwaway accounts with `e2e/setup-testnet-accounts.ts`,
then fund the printed client USDC trustline from an operator treasury using
`e2e/fund-client.ts`. Friendbot only supplies XLM; the workflow intentionally
does not call the Circle faucet. Testnet channel and fee secrets may be supplied
to Compose through the ignored generated file; production secrets should come
from the deployment platform.

Each channel account needs enough native XLM for reserves and repeated Soroban
settlement fees, and it must be provisioned on only one enabled network. Use at
least three channels for testnet operation, monitor their sequence fetch and XLM
balance in `/health`, and remove a key from configuration before draining or
rotating it. The process leases channels least-recently-used and serializes each
one through ledger-terminal settlement. An ambiguous submission quarantines its
channel; do not rotate that account into another process until RPC proves a
terminal outcome or the operator has reconciled it. Do not point two facilitator
replicas at the same channel list: the in-memory lease state is intentionally
single-instance.
