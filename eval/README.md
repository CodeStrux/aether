# Bazaar evaluation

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
scripts/dev-stack.sh down
```

The first command writes `eval/results/<git-sha>.json`, prints overall and per-class
nDCG@10, MRR@10, Recall@50, and zero-result rate. `--check` rejects an overall nDCG@10
relative decline greater than 2% compared with `baseline.json`. Use `DATABASE_URL` to
point at a compatible local PostgreSQL instance; its database name is replaced with
`x402f_eval` by the runner.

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
