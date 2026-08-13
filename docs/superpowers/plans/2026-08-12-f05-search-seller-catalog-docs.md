# Brief f05 Search, Seller Kit, Catalog, and Guides Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking. This run is explicitly inline and sequential: do not dispatch subagents.

**Goal:** Lift the frozen Bazaar capability and task-phrasing metrics, add optional semantic reranking, package seller discovery, serve the catalog/status UI, arm CI evaluation, and turn the role notes into executable developer guides.

**Architecture:** PostgreSQL remains the lexical source of truth, with one parameterized candidate query containing direct, conditional OR-fallback, and penalized expansion tiers. OpenRouter is an optional bounded post-retrieval ranker backed by a standard PostgreSQL array cache. Seller tooling is an independent package, while the UI is a fixed same-origin static asset allowlist served by the existing Hono process.

**Tech Stack:** Node.js 22, TypeScript 6, Hono, PostgreSQL 17 (`tsvector`, `pg_trgm`, `double precision[]`), Vitest, vanilla HTML/CSS/JavaScript, OpenRouter embeddings API.

## Global Constraints

- Do not commit, branch, push, publish, or modify any path under `reference/`.
- Run every production-code change through a witnessed failing test followed by the smallest passing implementation.
- Preserve f00–f04 contracts unless brief f05 explicitly names the file or behavior.
- Measure the OR fallback against all six frozen classes before creating or wiring the expansion table.
- Never record a rerank metric without a real OpenRouter key-backed run.
- Keep reranking disabled by default; lexical self-hosting needs no key.
- Keep `ui/STYLE.md` binding: no new literal colors and no raw type/spacing sizes in feature CSS; do not scaffold or restyle the pack.
- Replace every normal plan “commit” checkpoint with `git diff --check`, focused tests, and plan-status updates.

---

### Task 1: Conditional content-word OR fallback and isolated measurement

**Files:**
- Modify: `facilitator/src/bazaar/search.ts`
- Modify: `facilitator/test/bazaar-search.test.ts`
- Read: `eval/baseline.json`
- Produce temporary evidence: `/tmp/f05-or-fallback.json`

**Interfaces:**
- Produces: `contentWordOrQuery(query: string): string`
- Preserves: `searchResources(db, request, ranker): Promise<SearchResult>`
- SQL values: raw query plus a safe `word OR word` fallback string; no interpolated query text.

- [ ] **Step 1: Add failing fallback-query unit tests**

```ts
it("builds a bounded OR query from content words", () => {
  expect(contentWordOrQuery("I need to price a USD payment in colones"))
    .toBe("price OR USD OR payment OR colones");
});

it("admits fallback rows only when direct retrieval is empty", async () => {
  await searchResources(db as never, { query: "plan an outdoor picnic", limit: 20 });
  expect(calls[0].sql).toContain("not exists (select 1 from direct_candidates)");
  expect(calls[0].sql).toContain("fallback_query");
});
```

- [ ] **Step 2: Run the focused test and confirm the new assertions fail for missing fallback behavior**

Run: `cd facilitator && npx vitest run test/bazaar-search.test.ts`

- [ ] **Step 3: Implement bounded content-word extraction and the direct/fallback CTEs**

Use a committed stop-word set, Unicode word tokenization, a 32-word/64-character-per-word cap,
and `websearch_to_tsquery('english', $n)` for the prebuilt OR string. The fallback score is the
existing complete weighted score multiplied by `0.9`.

- [ ] **Step 4: Run search tests and the facilitator build**

Run: `cd facilitator && npx vitest run test/bazaar-search.test.ts && npm run build`

- [ ] **Step 5: Start PostgreSQL, run the real frozen eval before expansions exist, and preserve the report**

```sh
scripts/dev-stack.sh up
node --experimental-strip-types eval/run.ts
cp eval/results/nogit.json /tmp/f05-or-fallback.json 2>/dev/null || \
  cp "$(ls -t eval/results/*.json | head -1)" /tmp/f05-or-fallback.json
```

Read and retain all six per-class metrics. Do not edit or create `search-expansions.ts` before this step completes.

---

### Task 2: Generalized lexical expansion and final lexical measurement

**Files:**
- Create: `facilitator/src/bazaar/search-expansions.ts`
- Create: `facilitator/test/search-expansions.test.ts`
- Modify: `facilitator/src/bazaar/search.ts`
- Modify: `facilitator/test/bazaar-search.test.ts`
- Modify after measurement: `eval/README.md`
- Modify after measurement: `eval/baseline.json`

**Interfaces:**
- Produces: `expandSearchQuery(query: string): readonly string[]`
- Produces: `expansionOrQuery(query: string): string`
- SQL tier: expanded-only candidates use complete weighted score × `0.8` and never outrank an equivalent direct row.

- [ ] **Step 1: Write failing generalization tests with phrasings absent from the frozen labels**

```ts
expect(expandSearchQuery("exchange euros to yen")).toEqual(
  expect.arrayContaining(["fx", "currency"]),
);
expect(expandSearchQuery("locate this street address")).toEqual(
  expect.arrayContaining(["geocode", "maps"]),
);
expect(expandSearchQuery("pollution reading nearby")).toEqual(
  expect.arrayContaining(["air quality", "particulate", "ozone"]),
);
expect(expandSearchQuery("unrelated ceramic recipe")).toEqual([]);
```

- [ ] **Step 2: Run the expansion test and confirm it fails because the module is absent**

Run: `cd facilitator && npx vitest run test/search-expansions.test.ts`

- [ ] **Step 3: Implement concept rules and an explicit anti-overfitting comment**

Rules may inspect normalized tokens and short domain phrases. No entry may contain a complete query from `eval/queries.jsonl`, `I need to`, or a class label.

- [ ] **Step 4: Add a failing SQL-tier test, then wire expansion candidates**

Assert the retrieval SQL receives a separate expansion parameter, multiplies expansion scores by `0.8`, unions expansions with direct/fallback candidates, and takes one highest-scoring row per resource.

- [ ] **Step 5: Run focused search tests and build**

Run: `cd facilitator && npx vitest run test/search-expansions.test.ts test/bazaar-search.test.ts && npm run build`

- [ ] **Step 6: Run the real final lexical eval and enforce the brief thresholds**

```sh
node --experimental-strip-types eval/run.ts
python3 - <<'PY'
import glob, json, os
r=json.load(open(max(glob.glob('eval/results/*.json'), key=os.path.getmtime)))
assert r['byClass']['capability']['ndcgAt10'] >= .5
assert r['byClass']['task-phrasing']['ndcgAt10'] >= .5
for key,before in {'exact-name':1.0,'mcp-tool':.7785578521428745,'misspelling':.8917319412712956,'parameter-centric':.9630929753571458}.items():
    assert r['byClass'][key]['ndcgAt10'] >= before*.98
PY
```

- [ ] **Step 7: Write measured README tables and replace the baseline with the final lexical report**

The README’s first section contains baseline, `/tmp/f05-or-fallback.json`, and final nDCG@10 plus zero-result rate for every class. Its rerank section documents commands and says “not measured in this repository.”

---

### Task 3: Env-gated OpenRouter embeddings and top-50 rerank

**Files:**
- Create: `facilitator/migrations/004_resource_embeddings.sql`
- Create: `facilitator/src/bazaar/embedding-document.ts`
- Create: `facilitator/src/bazaar/openrouter-embeddings.ts`
- Create: `facilitator/src/bazaar/embedding-ranker.ts`
- Create: `facilitator/test/openrouter-embeddings.test.ts`
- Create: `facilitator/test/embedding-ranker.test.ts`
- Modify: `facilitator/src/bazaar/search.ts`
- Modify: `facilitator/src/bazaar/ingest.ts`
- Modify: `facilitator/src/bazaar/index.ts`
- Modify: `facilitator/src/config.ts`
- Modify: `facilitator/src/main.ts`
- Modify: `facilitator/test/config.test.ts`
- Modify: `facilitator/test/bazaar-ingest.test.ts`
- Modify: `facilitator/test/bazaar-migration.test.ts`

**Interfaces:**
- `EmbeddingClient.embed(inputs: readonly string[]): Promise<readonly number[][]>`
- `EmbeddingIndexer.index(resourceId: string, document: string): Promise<void>`
- `createEmbeddingRanker(db, client): Ranker` with `window: 50`
- `Ranker.window?: number`

- [ ] **Step 1: Add failing config tests**

Cover default-off/no-key, enabled missing key/model rejection, enabled valid values, timeout default `800`, invalid timeout bounds, and secret-safe errors.

- [ ] **Step 2: Run config tests red, implement parsing, then run them green**

Run red and green: `cd facilitator && npx vitest run test/config.test.ts`

- [ ] **Step 3: Add failing migration assertions and implement the array-backed cache migration**

Assert the primary key, resource cascade, model/content hash, vector cardinality bound, and timestamp.

- [ ] **Step 4: Write OpenRouter client failure-first tests**

Tests cover the fixed endpoint and bearer header, timeout/abort, non-2xx response, oversized response, missing/duplicate indexes, non-finite values, mismatched dimensions, and a valid ordered batch. Inject `fetch` and use literal response fixtures.

- [ ] **Step 5: Implement the bounded OpenRouter client and pass its tests**

Run: `cd facilitator && npx vitest run test/openrouter-embeddings.test.ts`

- [ ] **Step 6: Write ranker tests for cache reuse, missing-document batch, cosine ordering, and lexical fallback signaling**

Use real ranker logic with a small queryable fake that mirrors complete embedding rows. Assert semantic order and `window === 50`; do not assert only mock call counts.

- [ ] **Step 7: Implement canonical document hashing, cache access, cosine ranker, and best-effort stores**

Document strings are truncated to the committed bound. Vector writes use parameterized SQL. Provider/cache failures throw to the existing `searchResources` degradation path.

- [ ] **Step 8: Add a failing pagination regression test and implement the fixed rerank window**

Page one and page two must be non-overlapping slices of the same first-50 semantic order. Cursor hash includes `ranker.name`.

- [ ] **Step 9: Add an ingest test showing post-transaction indexing, then schedule the indexer only after successful upsert**

The settlement response must not await or fail on embedding work. Failed/rejected/processing catalog outcomes do not schedule indexing.

- [ ] **Step 10: Wire the client/indexer/ranker only when config enables OpenRouter**

Default `createBazaarCatalog` behavior stays lexical. No OpenRouter key is read or required in the off path.

- [ ] **Step 11: Run all focused tests and facilitator verification**

```sh
cd facilitator
npx vitest run test/config.test.ts test/bazaar-migration.test.ts \
  test/openrouter-embeddings.test.ts test/embedding-ranker.test.ts \
  test/bazaar-search.test.ts test/bazaar-ingest.test.ts
npm run verify
```

---

### Task 4: Eval CLI, metrics history, mining, and CI gate

**Files:**
- Modify: `eval/run.ts`
- Create: `eval/mine-queries.ts`
- Create: `facilitator/test/eval-runner.test.ts`
- Create: `facilitator/test/mine-queries.test.ts`
- Create: `ui/metrics-history.json`
- Modify: `facilitator/test/eval-contract.test.ts`
- Modify: `.github/workflows/verify.yml`

**Interfaces:**
- `parseEvalArgs(argv)` returns `{check, rerank, queriesPath, isDefault}`
- `resultFilename(gitSha, queriesPath, rerank)` returns a path-safe filename
- `appendMetricsHistory(path, report, querySet, mode)` deduplicates equivalent runs
- `mineQueryCandidates(db, limit)` returns query-shaped candidate records.

- [ ] **Step 1: Write failing runner unit tests**

Cover default and alternate paths, missing `--queries` value, unknown flags, basename sanitization, rerank suffix, default-only baseline checks, and history deduplication without raw query text.

- [ ] **Step 2: Refactor the runner into import-safe helpers and pass the tests**

Guard CLI execution with an `import.meta.url`/`process.argv[1]` comparison. Resolve an explicit query path from the caller’s working directory.

- [ ] **Step 3: Add failing mining tests with seeded zero-result and low-rank-click rows**

The expected literal JSONL objects have empty judgments and stable classes; top-rank clicks and ordinary non-clicked results are excluded.

- [ ] **Step 4: Implement parameterized mining SQL and a stdout-only CLI**

Default limit is bounded; database credentials and raw errors are not printed. `chosen_resource_id` rank is calculated with `array_position`.

- [ ] **Step 5: Seed metrics history with the old baseline, then run the final runner once to append final metrics**

Run: `node --experimental-strip-types eval/run.ts`

- [ ] **Step 6: Add the seller-kit verify step and separate PostgreSQL eval job to CI**

Use `postgres:17-alpine`, fixed test-only credentials, a health check, facilitator build, and `eval/run.ts --check`. Cache paths include all three package lockfiles.

- [ ] **Step 7: Run focused tests and exercise alternative query naming**

```sh
cd facilitator && npx vitest run test/eval-runner.test.ts test/mine-queries.test.ts test/eval-contract.test.ts
cd ..
node --experimental-strip-types eval/run.ts --queries eval/queries.jsonl
node --experimental-strip-types eval/run.ts --check
```

---

### Task 5: Publish-shaped seller SDK and Hono consumption

**Files:**
- Create: `seller-kit/package.json`
- Create: `seller-kit/package-lock.json` (generated by npm)
- Create: `seller-kit/tsconfig.json`
- Create: `seller-kit/src/index.ts`
- Create: `seller-kit/src/types.ts`
- Create: `seller-kit/src/validate.ts`
- Create: `seller-kit/test/discovery.test.ts`
- Create: `seller-kit/test/package-shape.test.ts`
- Create: `seller-kit/README.md`
- Create: `examples/seller-hono/package.json`
- Create: `examples/seller-hono/package-lock.json` (generated by npm)
- Modify: `examples/seller-hono/index.ts`
- Delete: `examples/seller-hono/discovery.ts`
- Modify: `examples/seller-hono/README.md`
- Modify: `facilitator/test/example-discovery.test.ts`
- Modify: `scripts/license-check.sh`

**Interfaces:**
- `declareDiscovery(config: DiscoveryConfig): BazaarDiscovery`
- `withDiscovery<T extends ResourceServerRequirements>(requirements: T, declaration: BazaarDiscovery): T & {extensions: ...}`
- `SellerDiscoveryError.code` is stable and contains no submitted secret/example data.

- [ ] **Step 1: Create only the package manifests/config and failing API tests**

Tests assert derivation, optional parameters, strict route/resource/metadata rejection, existing Bazaar collision, info/schema bounds, unsafe schema rejection, and no mutation of requirements/declaration.

- [ ] **Step 2: Generate lockfile, install dependencies, and witness the missing-implementation failures**

```sh
cd seller-kit
npm install --package-lock-only --ignore-scripts
npm ci --ignore-scripts
npx vitest run
```

- [ ] **Step 3: Implement types, declaration derivation, and standalone facilitator-parity validation**

Use Ajv 2020 and the same safe schema subset, node/depth/enum limits, route grammar, printable-ASCII metadata rules, URL protocol/credential/IP checks, and no external refs.

- [ ] **Step 4: Add the dev-only facilitator dependency and round-trip test**

The test imports `validateBazaarExtension` only from the local facilitator development dependency and asserts the facilitator’s valid value has exactly the original info/schema/route template.

- [ ] **Step 5: Pass seller-kit build, tests, and dry-run package shape**

Run: `cd seller-kit && npm run verify`

- [ ] **Step 6: Create the example manifest and update the seller to use both helpers**

Build a request-specific declaration, call `withDiscovery` around the Hono adapter options, and use the attached extension in the existing challenge rewrite. Keep payment fields byte-for-byte intact.

- [ ] **Step 7: Generate the example lockfile and run its type/runtime smoke checks**

```sh
npm --prefix seller-kit run build
npm --prefix examples/seller-hono install --package-lock-only --ignore-scripts
npm --prefix examples/seller-hono ci --ignore-scripts
node --experimental-strip-types -e "import('./examples/seller-hono/index.ts')"
```

- [ ] **Step 8: Add seller-kit to production license scanning and run focused package gates**

Run: `for p in facilitator mcp seller-kit; do (cd "$p" && npm run verify); done && scripts/license-check.sh`

---

### Task 6: Static catalog browser and status page

**Files:**
- Create: `ui/index.html`
- Create: `ui/status.html`
- Create: `ui/app.css`
- Create: `ui/catalog.js`
- Create: `ui/status.js`
- Create: `scripts/ui-contract-check.mjs`
- Create: `facilitator/test/ui-static.test.ts`
- Modify: `facilitator/src/app.ts`
- Modify: `facilitator/Dockerfile`
- Modify: `facilitator/package.json`
- Modify: `ui/README.md`

**Interfaces:**
- Explicit routes `/`, `/status`, `/tokens.css`, `/base.css`, `/components.css`, `/app.css`, `/catalog.js`, `/status.js`, `/metrics-history.json`.
- Catalog consumes existing list/search envelopes and health consumes the existing `/health` contract.

- [ ] **Step 1: Write failing route tests before UI files/routes exist**

Assert HTML content types and identifiers, asset MIME types, CSP/no-sniff/frame/referrer headers, API route precedence, and unchanged JSON 404 behavior.

- [ ] **Step 2: Run the route test red**

Run: `cd facilitator && npx vitest run test/ui-static.test.ts`

- [ ] **Step 3: Add the explicit static route allowlist and security headers**

Use `serveStatic({root: resolvedUiRoot, path: fixedFilename})` per route. CSP permits the exact hash of the inline no-FOUC script and same-origin scripts/styles/connect only.

- [ ] **Step 4: Build semantic HTML shells and feature CSS against existing pack tokens**

No inline style, external asset, new literal color, `px`, `rem`, or `em` occurs in feature files. Both pages load `tokens.css`, `base.css`, `components.css`, `app.css` in order.

- [ ] **Step 5: Implement catalog behavior with safe DOM APIs**

Search/list endpoints receive URLSearchParams. Chips use `aria-pressed`. All remote strings use `textContent`. Price stays numeric under a base-unit label; asset is a separate field. Only validated 64-hex transaction hashes create explorer links.

- [ ] **Step 6: Implement status behavior and measured-history rendering**

Fetch once on load and on explicit refresh. Render every network/channel with table headers carrying the XLM unit. Render metrics independently from service health. File-protocol failures retain an actionable static shell.

- [ ] **Step 7: Add and run the UI contract checker**

The checker validates feature CSS token discipline, no `innerHTML`, no remote assets, no inline styles, correct no-FOUC ordering, labels/landmarks, and both theme values. Add it to facilitator `verify`.

- [ ] **Step 8: Copy UI assets into the production image and pass UI/facilitator gates**

```sh
cd facilitator
npx vitest run test/ui-static.test.ts
npm run verify
```

---

### Task 7: Command-complete developer guides and threat model

**Files:**
- Modify: `docs/sellers.md`
- Modify: `docs/agents.md`
- Modify: `docs/operator.md`
- Modify: `docs/THREATMODEL.md`
- Modify: `README.md`

**Interfaces:** Human documentation only; every command must be executable from the repository root or explicitly `cd` first.

- [ ] **Step 1: Rewrite seller guide as install → declare → verify → paid call → Bazaar path**

Use the exact seller-kit/example package commands produced in Task 5 and link the local settlement evidence.

- [ ] **Step 2: Rewrite agent guide as install → harness connect → search → quote → bounded pay → refusals**

Keep hosted discovery-only and local self-custody boundaries distinct. Include all four caps and the indeterminate no-retry rule.

- [ ] **Step 3: Rewrite operator guide as Compose → env → channels → keys → monitoring → scale → upgrade/rollback**

Document the four rerank variables, data egress, single-instance channel pool, database backup, forward migration, application rollback, and database restore boundary.

- [ ] **Step 4: Update threat model and root layout/status text**

Add lexical expansion abuse considerations, OpenRouter privacy/availability boundaries, vector validation, static UI XSS/path controls, and seller build-time validation’s non-authoritative role.

- [ ] **Step 5: Check commands, links, secret examples, and repository whitespace**

Run: `scripts/secret-scan.sh && git diff --check`

---

### Task 8: Required security review and remediation

**Files:** Read-only review of the complete f05 change set; fixes remain limited to files above and receive tests first.

- [ ] **Step 1: Establish the exact changed-file scope and trust-boundary map**

Use `git status --short`, file inventories, and focused diffs/content because this repository has no initial commit.

- [ ] **Step 2: Trace realistic attack paths**

Review tsquery/SQL injection, cursor confusion, OpenRouter SSRF/key/body/vector hazards, untrusted browser rendering/link construction, static traversal/CSP, schema ReDoS/complexity, workflow injection, raw-log privacy, and payment-boundary regressions.

- [ ] **Step 3: For every material finding, write a failing regression test and fix only the reachable issue**

Discard hook matches without an attacker-controlled path. Record defense-in-depth notes separately from exploitable findings.

- [ ] **Step 4: State internally whether any material finding remains, then rerun all focused security tests**

No write occurs while performing the review itself; remediation begins only after the finding is established.

---

### Task 9: Full clean-room verification

**Files:** No production edits unless a failing gate is first reproduced by a regression test.

- [ ] **Step 1: Run the exact package verification loop from a clean `npm ci`**

```sh
set -euo pipefail
for p in facilitator mcp seller-kit; do
  ( cd "$p" && npm ci --ignore-scripts && npm run verify )
done
```

- [ ] **Step 2: Run repository hygiene gates**

Run: `scripts/secret-scan.sh && scripts/license-check.sh`

- [ ] **Step 3: Start the real Compose stack and rerun facilitator tests against its PostgreSQL**

```sh
scripts/dev-stack.sh up
( cd facilitator && DATABASE_URL=postgres://aether:aether-local@127.0.0.1:5434/aether npm test )
```

- [ ] **Step 4: Run the exact eval check and threshold assertion**

```sh
node --experimental-strip-types eval/run.ts --check | tee /tmp/eval.out
python3 - <<'PY'
import glob, json, os
r = json.load(open(max(glob.glob('eval/results/*.json'), key=os.path.getmtime)))
by = r['byClass']
assert by['capability']['ndcgAt10'] >= 0.5, by['capability']
assert by['task-phrasing']['ndcgAt10'] >= 0.5, by['task-phrasing']
prev = {'exact-name': 1.0, 'mcp-tool': 0.7785578521428745,
        'misspelling': 0.8917319412712956,
        'parameter-centric': 0.9630929753571458}
for key, before in prev.items():
    after = by[key]['ndcgAt10']
    assert after >= before * 0.98, (key, before, after)
PY
```

- [ ] **Step 5: Verify both UI routes from the production container**

```sh
curl -fsS http://127.0.0.1:8402/ | grep -qi bazaar
curl -fsS http://127.0.0.1:8402/status | grep -qi channel
```

- [ ] **Step 6: Stop and remove the local stack**

Run: `scripts/dev-stack.sh down`

- [ ] **Step 7: Verify protected and workspace state**

```sh
test ! -e reference/upstream-x402 || test -z "$(git -C reference/upstream-x402 status --porcelain)"
git diff --check
git status --short
```

- [ ] **Step 8: Report every command’s actual exit/result without claiming rerank measurement**

The final report lists package builds/tests/pack checks, hygiene gates, Compose status, database-backed tests, per-class eval values, UI curls, stack teardown, and reference cleanliness.
