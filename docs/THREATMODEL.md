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

Every Bazaar field is client-controlled even when it originally came from a
seller's 402 challenge: the payer can alter `resource`, `extensions.bazaar`, or
the schema before sending `/verify` or `/settle`. The facilitator therefore
does not treat a well-formed extension as an ownership assertion. A successful
payment proves that the submitted authorization paid the listed `payTo`; it
does not prove that `payTo` owns the hostname, that the advertised output is
truthful, or that the URL remains available.

`src/bazaar/validate.ts` accepts only Draft 2020-12 schema documents, scans the
whole document before compilation, and rejects every `$ref` or `$id` that is
not a same-document `#` fragment. Ajv is used synchronously with no
`loadSchema`, so validation cannot fetch an attacker URL or read a local file.
Because Ajv runs synchronously, Bazaar v0 admits only a deliberately linear
JSON Schema subset. Native-regex keywords (`pattern`, `patternProperties`),
pairwise array checks (`uniqueItems`), `contains`, branching/combinator and
conditional keywords, dynamic-reference and legacy `$recursive*` keywords, and enums over
100 values
are rejected before compilation. The schema scan is iterative and bounded to
2,048 nodes and depth 32; the independent `info` instance scan is bounded to
4,096 nodes and depth 32. An RE2-backed, terminable validation worker is
required before this subset can safely expand. The schema must require `input`,
require `input.type`, and pin its discriminator with `const`; the submitted
`info` must validate against it and independently pass the HTTP query/body or
MCP structural union.

Dynamic route templates are percent-decoded before checks for traversal and
scheme injection. An invalid template is discarded and the concrete URL path
is used. Resource URLs must be absolute HTTP(S) URLs without userinfo. The
catalog never fetches resource or icon URLs during verify, ingest, listing, or
search. `iconUrl` is only display metadata: it is soft-dropped for IP literals,
loopback aliases, numeric/hex host forms, credentials, invalid protocols, or
control characters after percent-decoding and IDN normalization. Any future UI
that fetches icons needs its own DNS-rebinding-safe image proxy, response-size
limit, media-type validation, and cache; this validation alone is not an SSRF
fetch policy.

`/verify` performs only CPU validation and cannot receive a catalog store.
Catalog writes run only after a successful `/settle`, including successful
replays that repair an earlier missed write. The write has a 250 ms default
budget and a matching PostgreSQL statement timeout; failure yields
`processing` in `EXTENSION-RESPONSES` and never changes the settlement JSON.
Malformed Bazaar data is reported as `rejected` but does not turn an otherwise
valid payment into a refusal.

## Key handling

Long-lived operational secrets belong in the deployment secret store, never in
Compose files or Git. `STELLAR_*_CHANNEL_SECRETS`, `STELLAR_*_FEE_SECRET`, and
`STELLAR_*_UPTO_SPENDER_SECRET`
are signing authority and must be independently rotated and access-controlled.
The testnet setup creates throwaway keys only in ignored
`e2e/.testnet-keys.env` with mode `0600`; scripts never print those values.

The test client and server keys are test credentials, not production identities.
An operator treasury secret is consumed only by `fund-client.ts` through
`AETHER_FUNDER_SECRET`; it is not written to the generated file.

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

### Upto allowance mode

Allowance mode is a deliberately weaker, contract-free v1. The payer signs one
SEP-41 `approve(payer, spender, MAX, expiration_ledger)` authorization. The
facilitator first submits that approval and waits for `SUCCESS`, durably records
`approved`, then simulates and submits a separate
`transfer_from(spender, payer, payTo, actual)`. Soroban permits exactly one
host-function operation per smart-contract transaction, so this flow is not
failure-atomic. It normally costs two facilitator-paid network fees and takes
about two ledgers.

MAX, the spender, expiration ledger, and approval nonce are on-chain. Recipient
binding, single settlement, and Unix `validAfter` are not: they are enforced by
this service and PostgreSQL. A malicious facilitator controlling the advertised
spender can therefore:

1. send up to MAX to any recipient before expiration because `payTo` is absent
   from the signed approval;
2. call `transfer_from` again against the `MAX - actual` residue even though our
   store returns only one recorded settlement; and
3. leave the full allowance live until `expiration_ledger` when tx1 succeeds but
   tx2 fails.

The third weakness adds no new capability to a malicious facilitator beyond the
first two: the residue is spendable only by that same spender, which could
already redirect or repeatedly spend up to MAX. It does increase exposure after
an honest partial failure. A confirmed `approved` retry never submits approval
again; it checks that the live allowance is still exactly MAX and retries only
tx2. An ambiguous transfer remains quarantined; proven absence returns to
`approved`, confirmed failure is terminal, and confirmed success records the
actual amount and transfer hash.

The resource server is also inside this off-chain trust boundary. Since neither
`payTo` nor `validAfter` is in the Soroban auth preimage, a malicious server can
rewrite accepted plus outer `payTo` after the client signs, or move
`validAfter` earlier, and a compliant facilitator cannot detect the rewrite.
The signed asset, spender, MAX, nonce, and expiration ledger cannot be changed.
Clients must therefore authenticate and trust the resource-server origin for
recipient/start-time fidelity; checking `/supported` does not cure this gap.

Clients are required to use short deadlines, right-size MAX for one request, and
verify the spender against both the selected `/supported` kind and its network
signer list before signing. Those controls reduce exposure; they do not create
cryptographic recipient binding or on-chain single settlement. Phase-2 escrow
is the fix for all three gaps: a recipient-bound, single-use voucher makes
capture/void failure-atomic in one contract invocation.

## Catalog poisoning

Settlement supplies an economic spam floor, not editorial trust. Listings are
uniquely keyed by `(network, resource_url, coalesce(tool_name,''), pay_to)`, so
a second recipient claiming an existing URL becomes a visibly separate row
rather than overwriting the first seller. MCP servers additionally require the
tool name because many tools share one endpoint. Replaying the same settlement
transaction is idempotent for both listings and rejected-event logging; a later
paid call advances `times_seen`, `version`, and `last_seen_at`. The on-chain
transaction hash and last-seen requirements remain attached to the row for
auditability.

Provider metadata is deliberately constrained before indexing. Invalid
`serviceName`, tag entries, `iconUrl`, and route templates are dropped
field-by-field, with the drop rules recorded on the listing event. Tags are
printable ASCII, bounded to five, and deduplicated case-insensitively, limiting
tag stuffing. Parameter search text comes only from description strings in the
validated input-schema subtree. Delisted rows are excluded from both list and
search; moderation actions and listing lifecycle events are append-only audit
records.

Lexical search stays inside PostgreSQL. The direct pass requires weighted
full-text matching or service/tool-name trigram similarity above 0.3. Only when
that pass is empty, a second predicate considers a bounded OR query made from
Unicode content words and a separately penalized committed vocabulary
expansion. Both strings remain PostgreSQL parameters; query text never becomes
SQL syntax. Content words are length/count bounded, expansion rules map broad
domain aliases rather than whole evaluation phrases, and OR-only/expanded
matches score below direct matches. A seller can still stuff legitimate alias
vocabulary into its bounded public fields, so the table is a recall aid—not a
trust or relevance oracle. Committed lexical, trigram, recency, and popularity
coefficients remain visible, and recency decay plus logarithmic popularity
reduce—but cannot eliminate—ranking games.
The frozen evaluation corpus includes near names, tag stuffing, stale rows,
MCP tools, and same-URL/different-payee cases. Operators should rate-limit
discovery and payment endpoints, monitor rejection/search logs, investigate
bursts of new payees or URLs, and use the delist/restore audit path for abuse.
Search logs contain raw user query text and therefore may contain accidental
personal or confidential data; restrict database access and establish a short
retention/deletion policy appropriate to the deployment. A search-log write
failure returns the ranked page with `partialResults:true` rather than turning
discovery into a misleading outage.

Optional OpenRouter reranking is off by default and changes the privacy and
availability boundary when enabled. The client sends only a bounded document
made from public service/tool names, descriptions, tags, parameter text, and
type; it deliberately excludes payees, accepts/payment fields, transaction
anchors, resource URLs, and secrets. Search queries are also sent to the fixed
HTTPS OpenRouter embeddings endpoint, so operators must disclose that egress
and apply an appropriate query-retention policy. The provider cannot choose a
URL. Request input/batch sizes, streamed response bytes, vector count/dimension,
finite-number values, index uniqueness, and consistent dimensions are bounded
before a vector is stored or scored. Oversized provider bodies are cancelled as
soon as they cross the byte cap rather than buffered to completion. Cosine
scoring scales finite vectors before multiplication so extreme provider values
cannot overflow into an unordered `NaN` result. A model/content hash versions each lazy
document embedding, and a resource-version predicate prevents an old provider
response from overwriting a newer listing. Only the lexical top 50 is reranked.
Provider errors, invalid vectors, or the configured deadline restore lexical
order and set `partialResults:true`; they never fail open to a fabricated
ranking. Provider availability is therefore a quality degradation, not a
catalog outage. Reranking still adds a paid upstream call to public search;
edge rate-limits and provider spend alerts are required when it is enabled.

## Seller build-time validation

`@codestrux/aether-seller-kit` copies the facilitator's accepted linear-schema,
node/depth/enum, route-template, resource-URL, and soft-drop metadata rules so a
seller fails during build/startup instead of discovering a rejected listing
after payment. It has no runtime import of the facilitator; a dev-only
round-trip test detects drift. Errors use fixed codes/messages and do not echo
examples or metadata. This is developer feedback, not an authorization
boundary: the payment payload is still attacker-controlled in transit, the
facilitator always validates independently, and a package version cannot prove
hostname ownership or seller truthfulness.

## Static catalog UI

The facilitator exposes a fixed filename allowlist rather than mapping request
paths onto the UI directory, so traversal cannot reach `STYLE.md` or arbitrary
repository files. Responses carry `nosniff`, no-referrer, and a CSP that allows
same-origin assets/connects plus only the exact hash of the inline no-FOUC
bootstrap; framing, objects, and base-URL changes are denied. Production images
copy only the committed static directory.

Every listing, health value, metric, and error is rendered with `textContent`
and element properties; the UI never uses `innerHTML`, follows listing-provided
instructions, or fetches seller icons. A settlement explorer anchor is created
only for a 64-hex transaction on `stellar:testnet`, with a fixed Stellar Expert
origin and `noopener noreferrer`. Metadata remains untrusted even when safely
rendered. The status history is a committed aggregate file; no query text or
secret enters it. `file://` mode avoids API calls and presents an explicit
offline state rather than treating missing health as success.

## MCP payer trust boundary

Hosted MCP creates no signer or payer context and registers only the two
discovery tools. Local stdio treats the facilitator response as hostile even
though this repository's facilitator sanitizes it: the request adapter resolves
and scans every active local schema reference before Ajv compilation, rejects
the same native-regex and superlinear subset described above, validates caller
input, and fixes one URL for the entire payment attempt. Discovery text,
schemas, MCP connection data, and paid bodies are labeled untrusted remote
data.

The kit's origin, payee, and asset allowlists are deliberately disabled for
open discovery, so fixed per-payment, rolling-window, timeout, and auto-approve
caps are the financial boundary. Network egress is independent of that policy:
public resources require HTTPS, all A/AAAA results must be globally routable,
and the vetted results are supplied directly to the socket lookup with a
post-connect peer-address check and redirects disabled. Exact private-host
exceptions come only from operator environment configuration and exist for
local PLAY; listing data cannot create one. This prevents catalog URL SSRF and
DNS-rebinding into loopback, RFC1918, link-local metadata, mapped, multicast,
or other special-use targets.

An unsigned quote uses GET/HEAD semantics and substitutes a bodyless HEAD for
a declared mutating method. `bazaar_call` is the explicit state-changing and
spending boundary: its probe and paid retry use the listing's validated method
and body against the same byte-identical URL. Once a signature may have left
the process, any uncertain outcome is an `isError:true` indeterminate result
with `intentHash`; the debit remains reserved and agents must never retry it.

## Denial of service

`/verify` can consume RPC capacity and `/settle` can consume transaction fees.
Put the facilitator behind authenticated ingress when
`TESTNET_REQUIRE_API_KEY=true` or `PUBNET_REQUIRE_API_KEY=true`, rate-limit both paths, cap request bodies at
the edge, and alert on queueing, lock timeouts, RPC failures, and fee depletion.
Channel accounts spread sequence-number contention, but they do not make a
single process horizontally safe without shared coordination.
