# Threat model

## Settlement path

`src/app.ts` bounds and validates facilitator request bodies, dispatches only on
an enabled exact CAIP-2 network, and never writes settlement state from
`/verify`. `src/engine.ts` registers the pinned `@x402/stellar`
`ExactStellarScheme` through `@x402/core`; those upstream packages remain the
authority for simulation, authorization checks, signing, fee-bump wrapping,
submission, and terminal confirmation. Every upstream failure is normalized
through `src/reasons.ts`, so a rejected wire response always has a registered,
non-null machine reason.

Before `/settle` creates replay state or waits for a channel, `src/app.ts`
requires the payload's accepted requirements to equal the outer requirements
and runs the canonical verifier once on the read-only path. This prevents
unsigned, unique fake nonces from growing the settlement table or its in-memory
queue, and prevents altered outer requirements from poisoning the canonical
retry key. Settlement still verifies again inside the upstream scheme at the
point of use.

`src/hooks.ts` is an independent narrowing check, not a replacement verifier.
It compares Horizon core/history ledgers with Soroban RPC within a 20-ledger
bound and gives the Horizon ledger to the kit binding validator. `observe` logs
a structured `kit_divergence` without changing an upstream approval; `enforce`
may turn an upstream approval into a field-specific binding rejection. Neither
mode can convert an upstream rejection into approval. `src/channels.ts` holds a
leased channel from sequence acquisition through a terminal settlement verdict
and lets other channels proceed independently. If submission or confirmation
becomes ambiguous, `src/engine.ts` quarantines that channel and polls RPC without
making its sequence number available again. On restart, `src/main.ts` rehydrates
those quarantines from durable submission evidence before accepting traffic.
Channel and optional fee keys never leave the process; only their public
addresses are advertised.

## Discovery trust boundary

Filled by f02.

## Key handling

Long-lived operational secrets belong in the deployment secret store, never in
Compose files or Git. `STELLAR_*_CHANNEL_SECRETS` and `STELLAR_*_FEE_SECRET`
are signing authority and must be independently rotated and access-controlled.
The testnet setup creates throwaway keys only in ignored
`e2e/.testnet-keys.env` with mode `0600`; scripts never print those values.

The test client and server keys are test credentials, not production identities.
An operator treasury secret is consumed only by `fund-client.ts` through
`X402F_FUNDER_SECRET`; it is not written to the generated file.

## Replay & idempotency

`src/idempotency.ts` parses the signed exact-scheme XDR and hashes the concrete
network, transfer payer, and matching authorization-entry nonce. Before the
first side effect it inserts a `submitting` row whose canonical request hash is
protected by `pg_advisory_xact_lock(hashtext(auth_key))`. A completed duplicate
gets the recorded JSON response; a concurrent duplicate waits up to
`SETTLE_LOCK_TIMEOUT_MS`. Reusing the nonce with different requirements is an
`invalid_transaction_state` rejection.

A crash can leave `submitting` state. The scheduled sweeper considers only rows
with persisted submission evidence and reconciles explicit RPC `SUCCESS` and
`FAILED` results. A `NOT_FOUND` result proves absence only after the signed
envelope's time bound has expired according to the RPC ledger clock and only
while the locally recorded submission instant still falls inside that RPC
server's reported retention window. Before those conditions—or after history
has been pruned—the result stays indeterminate, the replay row stays
`submitting`, and its channel stays unavailable. Rows without a known hash also
remain untouched because absence cannot be proven. The database is the replay
record and must be backed up and retained for the operator's full retry and
dispute window.

`src/submission-observer.ts` observes only the current async settlement's
Soroban submission and confirmation JSON-RPC calls. It derives the deterministic
network hash, inner channel source, and envelope expiry from the signed XDR and
exact network passphrase, then persists that evidence before sending the first
submission byte. If any evidence field cannot be derived, submission fails
closed without forwarding the request; a `PENDING` response must report the
same hash. Explicit
`SUCCESS`, `FAILED`, and pre-acceptance rejection states are recorded separately
from transport loss or polling timeout. Async-local context isolates
simultaneous settlements and enabled networks; unrelated HTTP calls pass
through unchanged.

## Catalog poisoning

Filled by f02.

## Denial of service

`/verify` can consume RPC capacity and `/settle` can consume transaction fees.
Put the facilitator behind authenticated ingress when
`TESTNET_REQUIRE_API_KEY=true` or `PUBNET_REQUIRE_API_KEY=true`, rate-limit both paths, cap request bodies at
the edge, and alert on queueing, lock timeouts, RPC failures, and fee depletion.
Channel accounts spread sequence-number contention, but they do not make a
single process horizontally safe without shared coordination.
