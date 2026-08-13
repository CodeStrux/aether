# Brief f05 Search, Seller Kit, Catalog, and Guides Design

## Status and constraints

This design was approved on 2026-08-12. Implementation runs non-interactively in the
current workspace, sequentially and test-first. It creates no commits, branches, remotes,
or published packages. Files below `reference/` are outside the change boundary. Existing
f00–f04 behavior remains authoritative unless brief f05 names a deliverable.

The frozen evaluation fixture and labels are the search-quality contract. Search claims
must come from `eval/run.ts`; rerank metrics must not be stated without an OpenRouter-backed
run.

## Search architecture

### Lexical retrieval tiers

`searchResources` keeps one PostgreSQL candidate-retrieval query. Its CTEs calculate a
shared base score from the committed `RANK_WEIGHTS` and combine three candidate tiers:

1. **Direct** (`1.0`): the existing `websearch_to_tsquery` match or service/tool trigram
   match. This preserves exact-name and typo behavior.
2. **Content-word OR fallback** (`0.9`): an OR `websearch_to_tsquery` built from bounded,
   normalized content words. It is admitted only when the complete direct candidate CTE is
   empty after filters. This prevents fallback noise from perturbing successful searches.
3. **Lexical expansion** (`0.8`): OR terms produced by committed domain-vocabulary rules.
   Expansion candidates may supplement either direct or fallback results. A row reachable
   through more than one tier keeps its highest score.

The tier multiplier applies to the complete weighted score so expanded matches remain
below equivalent literal matches. Content-word and expansion strings are generated from
tokenized input, never interpolated into SQL, and are passed as query parameters.

`search-expansions.ts` contains term and phrase concepts such as exchange/currency,
weather/forecast, geocoding/maps, web search, grounded answers, transit, crypto tickers,
air quality, news, and time zones. Rules match vocabulary a stranger would plausibly use;
they do not contain complete evaluation queries or depend on class labels.

The OR fallback is implemented and measured before `search-expansions.ts` is introduced.
The README records baseline, fallback-only, and final lexical nDCG@10 for every class.

### Pagination and ranker window

The ranker interface gains an optional `window` value. The lexical identity ranker has no
window. The OpenRouter ranker declares a 50-row window. For offsets within that window,
retrieval starts at zero, reranks the fixed first 50 candidates, then slices the requested
page. This prevents duplicate or missing items across cursored pages. Rows after the first
50 retain lexical order. Cursor hashes include the ranker name so a cursor cannot cross
ranking modes.

Search logging remains best effort. Logging failure returns ranked results with
`partialResults: true` and never changes a successful search to HTTP 503.

## Embedding rerank

Reranking is disabled by default. Configuration is:

- `SEARCH_RERANK=off|openrouter` (default `off`)
- `OPENROUTER_API_KEY` (required only for `openrouter`)
- `SEARCH_RERANK_MODEL` (required only for `openrouter`)
- `SEARCH_RERANK_TIMEOUT_MS` (default `800`)

The OpenRouter URL is the fixed official `https://openrouter.ai/api/v1/embeddings`
endpoint. The client uses global `fetch`, an abort deadline, bounded request text, bounded
response bytes, indexed response validation, equal finite vector dimensions, and no
retries. Errors never include the API key or remote response body.

Migration `004_resource_embeddings.sql` adds a standard-PostgreSQL table keyed by
`(resource_id, model)` with content hash, bounded `double precision[]`, and timestamp. No
pgvector extension or alternate database image is required.

An embedding document is a deterministic, size-bounded concatenation of service name,
tool name, description, tags, and parameter text. Successful ingest schedules a best-effort
document embedding after its bounded catalog transaction. Search reads valid cached
embeddings and batches the query plus any missing/stale top-50 documents in one OpenRouter
call. New document vectors are stored best effort. Cosine similarity orders the first 50,
with lexical score and ID as deterministic ties. Any cache, network, timeout, parsing, or
dimension failure restores lexical order and sets `partialResults: true`.

Raw search text and listing text cross the OpenRouter trust boundary only when explicitly
enabled. Operator documentation calls out this data egress.

## Evaluation and mining

`eval/run.ts` parses these modes:

- default labels: `eval/queries.jsonl`
- `--queries <path>`: an alternative file with the identical labelled JSONL shape
- `--rerank`: instantiate the env-configured OpenRouter ranker
- `--check`: compare only a default, lexical run with `eval/baseline.json`

Reports are written as `eval/results/<git-sha>-<sanitized-basename>.json`; rerank reports
add `-rerank`. Alternative sets therefore cannot replace the primary report. Every
judgment key is still checked through the real list route and every query is still scored
through the real search route.

The regression check enforces the committed overall and per-class nDCG@10 floors with a
2% relative tolerance. The final baseline must independently satisfy capability and
task-phrasing nDCG@10 of at least 0.5.

Each run appends a deduplicated aggregate entry to `ui/metrics-history.json`. History
contains no query strings or judgments. The file is a measured evaluation history, not
live service health.

`eval/mine-queries.ts` reads `search_log` and writes JSONL to stdout. It emits high-frequency
zero-result queries and queries whose `chosen_resource_id` was clicked below rank three,
with classes `mined-zero-result` and `mined-low-rank-click` and empty `judgments` objects
for human labeling. It never promotes behavioral logs directly into relevance labels.

CI gains a separate PostgreSQL-backed eval job that builds the facilitator and runs the
default lexical `--check` mode.

## Seller kit

`seller-kit/` is an independently installable, private, publish-shaped ESM package named
`x402-stellar-seller-kit`. It follows the MCP package conventions: Node 22, strict
TypeScript, exact dependencies, `src` to `dist`, Vitest, dry-run packing, README, and a
file allowlist.

`declareDiscovery(config)` accepts HTTP query declarations with an uppercase query method,
per-parameter string example and description, optional required flags, output declaration,
and optional route template. It derives `extensions.bazaar.info` and a Draft 2020-12 schema
from the same source.

`withDiscovery(requirements, declaration)` returns a copy of kit
`createResourceServer`/adapter requirements with `extensions.bazaar` attached. Other
extension keys are preserved; an existing Bazaar key is rejected to avoid ambiguous
metadata. Kit 0.2.0 ignores the extra option, so the Hono example retains only the narrow
challenge encode/decode compatibility boundary and reads the attached extension from that
returned object.

Runtime validation is self-contained. It rejects malformed or unsafe schema constructs,
oversized info/schema trees, mismatched info, invalid route templates, invalid resource
URLs, and every metadata value the facilitator would soft-drop (`serviceName`, tags, and
`iconUrl`). This intentionally turns seller mistakes into startup/build-time errors. The
facilitator remains authoritative and is imported only by seller-kit tests through a
development-only local dependency. A round-trip test proves that a valid declaration
reaches facilitator validation without mutation.

`examples/seller-hono` receives its own manifest with
`"x402-stellar-seller-kit": "file:../../seller-kit"`, uses both exported helpers, and
retains the current extension-forwarding compatibility behavior until the upstream kit
provides native hooks.

## Catalog and status UI

The facilitator serves an explicit static allowlist:

- `/` → `ui/index.html`
- `/status` → `ui/status.html`
- the named local CSS, JavaScript, and metrics JSON assets used by those pages

No wildcard filesystem route is registered. API routes keep their current JSON behavior,
and unknown paths still return the existing JSON 404. The Docker image copies `ui/` to
`/app/ui`.

Static documents receive `nosniff`, no-referrer, frame-denial, and a restrictive CSP whose
only inline script allowance is the exact hashed no-FOUC theme initializer. All data calls
are same-origin.

The UI follows `ui/STYLE.md` without scaffolding or visual replacement. Existing token,
base, component, theme, example, and style files remain intact unless a missing semantic
token is genuinely required. Feature CSS uses only tokenized colors, type sizes, and
spacing. The layout uses 13px dense rows, hairline rules, ring boundaries, tabular
right-aligned numbers, and violet only for selection and the primary action.

The catalog page provides labelled search, type/network toggle chips, count and partial
state, and dense listing articles. It renders service name, description, tags, type,
network, base-unit price, asset, last-seen time, and a transaction link. Transaction links
are constructed only for a 64-hex hash and map testnet/public networks to the corresponding
Stellar Expert explorer. Catalog strings are inserted with DOM text APIs; icon URLs are not
fetched.

The status page fetches `/health` on load and explicit refresh, not on a tight poll. It
renders service/database/catalog state, per-network RPC and Horizon state, ledger drift,
channel/spender public keys and XLM balances, and aggregate eval history from the committed
JSON file. Health and evaluation are labelled as separate evidence sources.

Both pages have inline no-FOUC initialization before styles, theme toggles, skip links,
semantic landmarks, labelled controls, visible focus, textual loading/error/empty states,
and file-relative assets. When opened with `file://`, the shell and explanatory state
render even though same-origin API fetches are unavailable.

## Developer guides

Each guide begins with “What you'll have at the end” and links `docs/evidence.md`.

- `docs/sellers.md`: build/install seller-kit and the Hono example, declare discovery,
  verify locally, run the first paid PLAY call, and query the Bazaar listing.
- `docs/agents.md`: install the MCP package, configure hosted and stdio connections for
  Claude Code/Desktop, Cursor, and VS Code, search, quote, pay with explicit caps, and
  handle every refusal/indeterminate outcome.
- `docs/operator.md`: Compose startup, complete env reference including rerank, channel and
  key provisioning, `/health` and `/status`, single-instance scaling constraint, and
  backup-first upgrade/rollback.

Commands are rooted in this repository and make testnet versus pubnet boundaries explicit.

## Security review scope

Before final verification, a read-only threat review traces:

- SQL/tsquery construction and cursor integrity;
- query/listing data sent to OpenRouter, response-size/vector bounds, timeouts, and key
  diagnostics;
- seller declaration/resource validation versus the authoritative facilitator;
- untrusted catalog strings, transaction links, CSP, and static path traversal;
- raw query logging and mined output;
- CI service credentials and shell/workflow injection;
- unchanged payment binding, replay, recipient, and settlement boundaries.

Material findings are fixed through a new failing regression test before the full gates.

## Verification

The exact brief verification block is the final authority. In addition, focused red/green
cycles cover lexical tiers, expansion generalization, OpenRouter failures and vector
validation, config, migrations, mining, runner naming/check semantics, seller validation
and round-trip, static serving/security headers, and UI contract linting. The upstream
reference checkout, when present, must end with an empty porcelain status.
