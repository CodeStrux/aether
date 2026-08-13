# Bazaar evaluation

## f05 search-quality result

The lexical-only change lifts the two measured gaps past the acceptance floor while
preserving every previously non-zero class. Optional embedding reranking has now been
measured with a real key — see "Embedding rerank, measured" below. It does not pay for
itself on this corpus, which is why it stays off by default.

| Class | f02 nDCG@10 | f05 lexical nDCG@10 | Relative change |
| --- | ---: | ---: | ---: |
| exact-name | 1.0000 | 1.0000 | 0.0% |
| capability | 0.0000 | 0.8000 | new coverage |
| task-phrasing | 0.0000 | 0.8431 | new coverage |
| mcp-tool | 0.7786 | 0.7786 | 0.0% |
| misspelling | 0.8917 | 0.8917 | 0.0% |
| parameter-centric | 0.9631 | 0.9631 | 0.0% |

### Isolated OR-fallback checkpoint

The OR content-word fallback was measured on the frozen 60-query fixture before any
query-expansion vocabulary was introduced. The run used the real migrations, PostgreSQL
FTS/trigram operators, catalog implementation, and in-process HTTP handler. It changed
only retrieval after the direct AND/trigram pass returned no rows.

| Class | f02 nDCG@10 | OR fallback nDCG@10 | f02 zero-result | OR fallback zero-result |
| --- | ---: | ---: | ---: | ---: |
| exact-name | 1.0000 | 1.0000 | 0.0000 | 0.0000 |
| capability | 0.0000 | 0.3500 | 0.9000 | 0.4000 |
| task-phrasing | 0.0000 | 0.3500 | 1.0000 | 0.4000 |
| mcp-tool | 0.7786 | 0.7786 | 0.0000 | 0.0000 |
| misspelling | 0.8917 | 0.8917 | 0.1000 | 0.1000 |
| parameter-centric | 0.9631 | 0.9631 | 0.0000 | 0.0000 |

### Expansion on top of the fallback

The committed concept aliases were then enabled without changing the fixture or labels.
The table maps broad task vocabulary to domain terms and deliberately contains no literal
evaluation query. Expanded-only matches carry a 0.8 score penalty and are considered only
when direct AND/trigram retrieval is empty.

| Class | OR fallback nDCG@10 | Final lexical nDCG@10 | OR fallback zero-result | Final zero-result |
| --- | ---: | ---: | ---: | ---: |
| exact-name | 1.0000 | 1.0000 | 0.0000 | 0.0000 |
| capability | 0.3500 | 0.8000 | 0.4000 | 0.0000 |
| task-phrasing | 0.3500 | 0.8431 | 0.4000 | 0.0000 |
| mcp-tool | 0.7786 | 0.7786 | 0.0000 | 0.0000 |
| misspelling | 0.8917 | 0.8917 | 0.1000 | 0.1000 |
| parameter-centric | 0.9631 | 0.9631 | 0.0000 | 0.0000 |

### Held-out generalization check (`queries-holdout.jsonl`)

A labelled set lifted from 0.0000 by a hand-written vocabulary table proves very little on
its own: the ten `capability` queries map one-to-one onto the fixture's ten domains, so a
table keyed to those ten phrasings would clear any threshold without generalizing at all.

These 15 queries were therefore **pre-registered** — written against the fixture domains
before implementation began, kept outside the repository for the whole of it, and scored
only afterwards. They use deliberately different surface vocabulary from the labelled set
("seven day outlook", "smog", "ethereum", "postcodes", "snap gps points to roads") and
mirror its labelling convention exactly: one grade-3 judgment on each domain's named
listing, so the scores are directly comparable.

| Class | Queries | nDCG@10 | MRR@10 | Recall@50 | zero-result |
| --- | ---: | ---: | ---: | ---: | ---: |
| capability-holdout | 8 | 0.8289 | 0.8125 | 1.0000 | 0.0000 |
| task-phrasing-holdout | 7 | 0.8571 | 0.8571 | 1.0000 | 0.0000 |
| overall | 15 | 0.8421 | 0.8333 | 1.0000 | 0.0000 |

Held-out 0.8289 / 0.8571 against labelled 0.8000 / 0.8431: the improvement transfers to
queries the implementation never saw. Reproduce with:

```sh
node --experimental-strip-types eval/run.ts --queries eval/queries-holdout.jsonl
```

Because this file is now committed it is no longer held out. A future search change that
wants the same assurance needs a fresh pre-registered set, written before the work starts.

### Embedding rerank, measured (2026-08-12)

Run with a real operator-owned OpenRouter key against
`openai/text-embedding-3-small`, cosine rerank of the top-50 lexical candidates.

| Class | Lexical | + rerank | Δ |
| --- | ---: | ---: | ---: |
| **overall (60 labelled)** | **0.8794** | **0.8556** | **−2.7%** |
| capability | 0.8000 | 0.7131 | −10.9% |
| exact-name | 1.0000 | 1.0000 | 0.0% |
| mcp-tool | 0.7786 | 0.8155 | +4.7% |
| misspelling | 0.8917 | 0.7917 | −11.2% |
| parameter-centric | 0.9631 | 1.0000 | +3.8% |
| task-phrasing | 0.8431 | 0.8131 | −3.6% |
| **overall (15 held-out)** | **0.8421** | **0.8667** | **+2.9%** |
| capability-holdout | 0.8289 | 0.7500 | −9.5% |
| task-phrasing-holdout | 0.8571 | 1.0000 | +16.7% |

**Rerank is net negative on the labelled set and roughly a wash overall.** The one
consistent signal across both sets is that terse capability fragments get *worse*
(−10.9% / −9.5%): where the lexical signal is sharp, semantic similarity pulls the twelve
near-identical generic listings up past the specific named one. Longer natural-language
phrasings are where it earns anything (held-out task-phrasing reaches 1.0000).
Recall@50 is unchanged by construction — reranking reorders the lexical candidate set, it
cannot recall anything the lexical pass missed.

Read this as one model against one corpus, not a verdict on semantic search: the fixture's
120 generated listings share near-identical descriptions by design, which is close to the
worst case for embeddings. It is enough to justify the shipped default. **Off unless an
operator turns it on, and now for a measured reason rather than an assumed one.**

One wart found while measuring: `SEARCH_RERANK_TIMEOUT_MS` is a per-request latency budget,
but it is also applied to the cold bulk backfill in `indexMany`. At the production default
of 800ms a first run over 152 documents raises `SearchRerankTimeoutError` and the runner
correctly refuses to write a report. The numbers above used 30000ms for the backfill. In
production, documents are embedded one at a time as listings are cataloged, so the default
is not wrong there — but the two deadlines should be separate settings.

This is the frozen lexical-retrieval evaluation corpus for Bazaar discovery. It contains
152 deterministic listings and 60 hand-labeled queries. The runner always rebuilds only
the disposable `x402f_eval` PostgreSQL database, applies the facilitator migrations,
loads the fixture, verifies every judgment key through the in-process list route, then
sends each query through `GET /discovery/search`. It never scores by calling SQL directly.

Start the local PostgreSQL service, then run:

```sh
scripts/dev-stack.sh up
( cd facilitator && npm run build )
node --experimental-strip-types eval/run.ts
node --experimental-strip-types eval/run.ts --check
node --experimental-strip-types eval/run.ts --queries path/to/labels.jsonl
scripts/dev-stack.sh down
```

Each run writes `eval/results/<git-sha>-<query-basename>.json`, prints overall and
per-class nDCG@10, MRR@10, Recall@50, and zero-result rate, and appends only aggregate
metrics to `ui/metrics-history.json`. Rerank reports add `-rerank`, so neither a held-out
set nor a provider-backed run can overwrite the primary lexical result. `--check` is
accepted only for the default lexical set; it enforces the overall and every baseline
class with a 2% relative tolerance. Use `DATABASE_URL` to point at a compatible local
PostgreSQL instance; its database name is replaced with `x402f_eval` by the runner.

To run the optional provider path after setting real operator-owned credentials:

```sh
SEARCH_RERANK=openrouter \
OPENROUTER_API_KEY="$OPENROUTER_API_KEY" \
SEARCH_RERANK_MODEL="vendor/embedding-model" \
SEARCH_RERANK_TIMEOUT_MS=800 \
node --experimental-strip-types eval/run.ts --rerank
```

This sends the public listing text and each evaluation query to OpenRouter. The runner
backfills model/content-hash-scoped document embeddings before scoring and refuses to
write a rerank report if a rerank call fails or times out. No rerank numbers are claimed
in this repository; they require a key-backed run by the orchestrator.

Production search logs can be turned into unlabeled review candidates without treating
behavior as relevance truth:

```sh
DATABASE_URL="postgres://..." \
node --experimental-strip-types eval/mine-queries.ts --limit 50 > candidates.jsonl
```

The output uses the same `{query,class,judgments}` JSONL shape with empty `judgments` and
classes `mined-zero-result` or `mined-low-rank-click`. A human must label it before it can
be used as an evaluation set.

To add a query, add one JSON object per line to `queries.jsonl` with a stable fixture
resource key in `judgments`. Labels are relevance judgments, not an export from search:
**3** means the result directly fulfills the request and is the preferred answer; **2**
means it substantially fulfills the request but has a meaningful limitation; **1** means
it is related and may help as a fallback; **0** means it is intentionally non-relevant
and is useful only for documenting a confusing near-match. Keep queries distributed across
the six existing intent classes and label distractors where they are plausibly retrieved.

The catalog fixture is deterministic SQL rather than runtime-generated fake data. It keeps
near-name, tag-stuffed, stale, same-URL/different-payTo, and MCP cases so ranking changes
are measured against adversarial examples as well as ordinary listings.
