# f03 MCP Discovery Server Implementation Plan

> **For agentic workers:** Execute this plan inline with test-driven development. The brief forbids commits, so the usual per-task commit steps are intentionally omitted.

**Goal:** Ship one publish-shaped `x402-stellar-bazaar-mcp` binary whose local stdio posture can discover, quote, and safely pay Bazaar listings while its hosted HTTP posture exposes discovery only.

**Architecture:** `mcp/src/tools.ts` is the sole tool registry and filters definitions by posture before both MCP registration and manifest serialization. A standalone Bazaar HTTP client owns generous public wire parsing; quote/call resolve an opaque listing reference against fresh discovery data, then a request adapter validates the caller input, materializes one URL, and delegates policy, signing, reservation, settlement, and indeterminate accounting to `x402-stellar-kit`'s public `Payer`. HTTP uses a stateless SDK Streamable HTTP transport behind Hono authentication/rate limiting; stdio uses the SDK transport with no stdout diagnostics.

**Tech Stack:** Node.js 22, TypeScript 6, Zod 4, Ajv 2020, Hono 4, MCP SDK 1.30, `x402-stellar-kit` 0.2, Vitest 4.

## Global Constraints

- `MCP_TRANSPORT=stdio|http`, default `stdio`; only stdio constructs signer, payer policy, or spending tools.
- HTTP registers only `bazaar_search` and `bazaar_list_resources`; `x402_quote`, `bazaar_call`, and `x402_budget_status` are absent.
- Stdio selects `stellar:testnet` or `stellar:pubnet`, reads only the matching secret env variable, and requires explicit hard-cap/window/auto-approval env values.
- Origin, recipient, and asset allowlists are `"DISABLED"` for discovery; descriptions must say “set caps as if nobody is watching”.
- Every ordinary refusal is `{status:"refused",code,reason,retryable:false}` from one registry; kit `POL-*` codes pass through unchanged.
- A post-transmission uncertainty is a non-thrown `isError:true` tool result carrying `intentHash`; it is never represented as a retryable refusal.
- The payment binds the URL and the transfer; the method and body are schema-validated but not payment-bound.
- Construct and normalize the payable URL once. The probe and signed retry receive that exact string.
- Paid response bodies are embedded resources marked `_meta: {"x402/trust":"untrusted-remote-data"}`.
- Public Bazaar traffic uses bounded fetch (30 seconds and 1 MiB defaults), manual redirects on paid resources, and no facilitator-internal imports.
- Non-loopback Bazaar HTTP is rejected unless its hostname is explicitly named in `BAZAAR_INSECURE_HTTP_HOSTS`; Compose names only `facilitator`.
- No secrets in arguments, examples, stdout, logs, durable files, or Git.
- Do not publish, deploy, add remotes, commit, proxy MCP listings, or perform pubnet actions.

---

### Task 1: Settlement anchor serialization

**Files:**
- Modify: `facilitator/src/bazaar/serialize.ts`
- Test: `facilitator/test/bazaar-serialize.test.ts`

**Interfaces:**
- Produces: every public serialized listing has top-level `lastSettleTx: string` copied exactly from `ListingRow.lastSettleTx`.

- [ ] Add an exact serializer expectation for `lastSettleTx` and run the focused test to observe the missing-field failure.
- [ ] Add only the named serializer exception and rerun the focused test.
- [ ] Run the facilitator build and complete test suite after MCP integration is complete.

### Task 2: Configuration, refusal registry, and bounded HTTP

**Files:**
- Create: `mcp/src/config.ts`
- Create: `mcp/src/refusals.ts`
- Create: `mcp/src/bounded-fetch.ts`
- Test: `mcp/test/config.test.ts`
- Test: `mcp/test/refusals.test.ts`

**Interfaces:**
- Produces: `loadConfig(env): McpConfig`, `BZR_CODE_DESCRIPTIONS`, `refusal(code)`, `boundedFetch(fetchLike, options)`.
- `McpConfig` has a common discovery/server section and an optional stdio-only payer section so HTTP never reads or validates secrets.

- [ ] Write failing tests for defaults, HTTPS/loopback validation, the exact Compose HTTP-host allowlist, conditional secret parsing, bigint/safe-integer caps, token hash validation, and fixed refusal shape.
- [ ] Implement Zod preprocessing without coercing secret values or bigint amounts through `number`.
- [ ] Write failing tests for response time/byte bounds and implement a streaming wrapper that cancels oversized bodies and preserves the source response URL.
- [ ] Run the focused tests until green.

### Task 3: Generous Bazaar HTTP client

**Files:**
- Create: `mcp/src/bazaar-client.ts`
- Test: `mcp/test/bazaar-client.test.ts`

**Interfaces:**
- Produces: `BazaarClient.list(filters)`, `search(request)`, `supported()`, and `resolveListing(ref)`.
- Produces normalized `BazaarListing`, `ListingRef`, list/search envelopes, and a typed `BazaarUpstreamError` that never contains an upstream response body.

- [ ] Write failing fixtures for `items`, `resources`, both aliases, passthrough fields, numeric/ISO timestamps, malformed JSON, non-2xx, and missing identities.
- [ ] Implement independent passthrough Zod schemas and deterministic URL query construction.
- [ ] Resolve by exact resource/network/payee/tool tuple; return not-found for no match and stale for a changed/missing settlement anchor.
- [ ] Run the focused tests until green.

### Task 4: Listing request adapter and tool behavior

**Files:**
- Create: `mcp/src/request-adapter.ts`
- Create: `mcp/src/tools.ts`
- Test: `mcp/test/tools.test.ts`

**Interfaces:**
- Produces: `materializeListingRequest(listing, callerInput)` returning an immutable URL/method/header/body factory and reconstructed validated Bazaar info.
- Produces: `toolDefinitions(context)` with availability, description, JSON Schema, and handler for all five tools.

- [ ] Write failing tests proving caller input is validated against the full reconstructed `info`, mismatch occurs before any resource fetch, MCP listings refuse, route/query inputs are encoded deterministically, and forbidden transport/credential headers refuse.
- [ ] Implement bounded schema traversal and Ajv 2020 compilation for the facilitator-approved safe subset; map validation/serialization failures to `BZR-INPUT-MISMATCH`.
- [ ] Write failing tests proving quote does not invoke signer/signature paths and the payer adapter passes one byte-identical URL with one declared method/body shape to both probe and retry.
- [ ] Implement search/list projections with payee, exact price, last-seen value, `lastSettleTx`, `partialResults`, listing reference, and MCP connection info.
- [ ] Implement quote with `Payer.probe`, `selectPayableRequirement`, `paymentIntentFromRequirement`, and `intentHash` only.
- [ ] Implement call with one shared signer/window/policy, request-scoped adapter, Bazaar extension echo, kit denial classification, and untrusted embedded response content.
- [ ] Implement budget status directly from the shared `WindowStore`.
- [ ] Return all pre-transmission unexpected failures as fixed `BZR-UPSTREAM`; honor own-property `transmitted:true` only for `bazaar_call` and return indeterminate without throwing.
- [ ] Run the focused tests until green.

### Task 5: MCP transports, authentication, and manifest

**Files:**
- Modify: `mcp/src/manifest.ts`
- Create: `mcp/src/server.ts`
- Create: `mcp/src/main.ts`
- Test: `mcp/test/manifest.test.ts`
- Test: `mcp/test/server.test.ts`

**Interfaces:**
- Produces: `createMcpServer(runtime, posture)`, `serveStdio(config)`, `createHttpApp(config)`, `serveHttp(config)`, and `constantTimeTokenAccepted`.
- Manifest consumes the already-filtered tool definitions, authentication posture, and configured limits.

- [ ] Write a real `tools/list` test showing stdio has five tools and HTTP has only search/list.
- [ ] Write HTTP tests for health, skill, manifest parity, missing/bad/good bearer tokens, injected constant-time comparison use, rate limiting, and credential-safe errors.
- [ ] Implement low-level SDK handlers shared by stdio and a fresh stateless Web Standard Streamable HTTP transport per request.
- [ ] Hash presented bearer tokens with SHA-256 and compare every configured digest with `timingSafeEqual`; never store raw tokens in rate-limit keys.
- [ ] Keep every startup/error diagnostic on stderr and use a shebang-preserving `main.ts` posture dispatcher.
- [ ] Run the focused tests until green.

### Task 6: Publish-shaped package and agent instructions

**Files:**
- Modify: `mcp/package.json`
- Modify: `mcp/package-lock.json`
- Modify: `mcp/tsconfig.json`
- Create: `mcp/Dockerfile`
- Create: `mcp/README.md`
- Create: `mcp/SKILL.md`
- Create: `mcp/LICENSE`
- Test: `mcp/test/skill.test.ts`

**Interfaces:**
- Package produces binary `x402-stellar-bazaar-mcp` at `dist/main.js`; `private` stays true; `files` includes only publish artifacts.

- [ ] Add exact runtime dependency pins, binary metadata, `main`/`types`, files allowlist, and start/verify scripts; regenerate only the MCP lockfile with scripts disabled.
- [ ] Write the complete skill first, including every registry code, four harness snippets, payment-boundary sentence verbatim, caps/no-allowlists warning, and indeterminate procedure.
- [ ] Add a completeness test that derives codes from the registry and proves the skill documents each one.
- [ ] Add README snippets for Claude Code, Claude Desktop, Cursor, and VS Code using `mcpServers` except VS Code `servers`; examples contain env variable names only.
- [ ] Build the non-root multi-stage image and include README, skill, and license in the runtime/package shape.

### Task 7: Stack, docs, and stdio proof driver

**Files:**
- Create: `e2e/mcp-flow.ts`
- Modify: `docker-compose.yml`
- Modify: `scripts/dev-stack.sh`
- Modify: `docs/agents.md`
- Modify: `docs/spec-notes.md`
- Modify: `docs/evidence.md` only after successful settlement
- Modify: `e2e/README.md`

**Interfaces:**
- Compose exposes MCP HTTP on 8403 and points it at `http://facilitator:8402` through the one-host cleartext exception.
- The E2E driver starts a seller, ensures deterministic HTTP and MCP catalog listings, drives newline-delimited JSON-RPC against the built stdio binary, and appends one idempotent evidence row only after a verified transaction hash.

- [ ] Add an MCP service and an MCP health/manifest wait to the local stack without forwarding any signer secret into the hosted container.
- [ ] Replace the agent-guide placeholder with connection snippets, skill usage, trust boundary, and the full refusal table.
- [ ] Add the ecosystem method/body binding gap and optional kit body-hash enhancement rows to the drift ledger.
- [ ] Implement raw stdio initialize/list/call framing with request-id correlation and stderr isolation.
- [ ] Bootstrap the f02 seller/catalog deterministically, provoke and print `POL-MAX`, provoke and print `BZR-TYPE-UNSUPPORTED`, then search, quote, pay, verify response body/settlement hash, and append evidence idempotently.

### Task 8: Verification and threat-boundary review

**Files:**
- Review the complete resulting diff; update only files already in scope for verified fixes.

- [ ] Run `(cd mcp && npm ci --ignore-scripts && npm run verify)`.
- [ ] Run `(cd facilitator && npm ci --ignore-scripts && npm run verify)`.
- [ ] Run `scripts/secret-scan.sh && scripts/license-check.sh`.
- [ ] Review attacker-controlled catalog/schema/URL/header/body/token inputs, signer and secret boundaries, SSRF, redirects, response bounds, authentication timing, rate-limit memory, denial spoofing, and post-transmission state.
- [ ] Fix each verified in-scope material finding with a failing regression test first, then rerun all package and hygiene gates.
- [ ] Run `scripts/dev-stack.sh up`, inspect the manifest and skill assertions, execute `e2e/mcp-flow.ts`, verify all three required output markers/evidence, and always run `scripts/dev-stack.sh down`.
