# f04 Stellar `upto` Allowance Mode Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Settle Stellar x402 v2 `upto` payments on testnet by authorizing a maximum SEP-41 allowance and charging an actual amount in a resumable two-transaction flow, with an upstream-ready specification and candid trust model.

**Architecture:** `upto-stellar` is an independently buildable package containing the client artifact builder, structural/signature verifier, chain-injected facilitator, deterministic vectors, and normative draft. The existing per-network facilitator engine routes by scheme and gives `upto` a one-member `ChannelPool` around a dedicated spender; the shared settlement store adds `approved` as the durable boundary between the confirmed `approve` transaction and `transfer_from`. Submission evidence is phase-tagged so an ambiguous approval is reconciled to `approved`, while an ambiguous transfer is never blindly duplicated.

**Tech Stack:** Node.js 22, TypeScript 6, Vitest 4, `@stellar/stellar-sdk` 16.1.0, x402 v2 schemas, Hono, PostgreSQL 17, Stellar RPC/Horizon, SEP-41 SAC.

## Global Constraints

- Protocol v2 only; networks are exactly `stellar:testnet` and `stellar:pubnet`.
- Allowance mode is contract-free and MUST use two sequential one-operation Soroban transactions: `approve`, then `transfer_from`.
- At `/verify`, `requirements.amount` is MAX; at `/settle`, it is actual. Settlement MUST re-verify the signed authorization against MAX from the payload.
- `actual <= MAX`; `actual == 0` succeeds with `amount: "0"`, `transaction: ""`, and no on-chain transaction.
- `extra.upto` contains exactly `mode`, `spender`, `validAfter`, and `deadline`; every field is consumed.
- The dedicated spender serializes both transactions and may be fee-bump wrapped for each; the payer never needs XLM.
- Durable status is `submitting -> approved -> settled|failed`; an `approved` retry skips `approve` and attempts only `transfer_from`.
- No escrow contract, pubnet execution, publishing, commits, remotes, or upstream PRs.
- All dependency ranges are exact. Secrets remain env-only and never enter logs, argv, committed files, or serializable engine state.
- The implementation MUST preserve the existing exact-scheme behavior and Bazaar’s scheme-agnostic catalog path.

---

### Task 1: Normative scheme draft and package contract

**Files:**
- Create: `upto-stellar/spec/scheme_upto_stellar.md`
- Create: `upto-stellar/package.json`
- Create: `upto-stellar/package-lock.json`
- Create: `upto-stellar/tsconfig.json`
- Create: `upto-stellar/src/types.ts`
- Create: `upto-stellar/src/index.ts`
- Modify: `upto-stellar/README.md`
- Test: `upto-stellar/test/spec.test.ts`

**Interfaces:**
- Produces `UptoExtra`, `UptoPaymentRequirements`, `UptoPaymentPayload`, `UptoVerifyResponse`, `UptoSettlementResponse`, `UptoSigner`, `UptoRpc`, `UptoHorizon`, and `UptoSettlementContext`.
- `UptoSettlementResponse.amount` is required on every success and on known-amount failures.

- [ ] **Step 1: Write the failing spec-contract tests.** Assert the draft contains all authoring-checklist headings, both networks, RFC-2119 phase rules, all five properties with enforcement locus, all three allowance weaknesses, the three required client mitigations, two-transaction fees/latency, the Stellar one-operation citation, account preconditions per role, the complete error registry, `capture`/`void`/`settle_batch`, `__check_auth`, and references to all four fixture files.
- [ ] **Step 2: Run `cd upto-stellar && npm test -- spec.test.ts` and confirm it fails because the package/spec do not exist.**
- [ ] **Step 3: Add the exact-pinned package and type contracts, then write the template-structured normative draft.** State without qualification that recipient binding, compliant single-settlement, and `validAfter` are facilitator-enforced; a malicious spender can redirect up to MAX and can call `transfer_from` again while residual allowance remains. State that a post-approval failure leaves the full allowance live until `expiration_ledger`, but only the already-authorized spender gains that residue. Reserve escrow as the phase-2 fix for recipient binding, single-settlement, and failure atomicity.
- [ ] **Step 4: Run the focused spec test and `npm run build`; both must pass.**

### Task 2: Deterministic client authorization and fixtures

**Files:**
- Create: `upto-stellar/src/client.ts`
- Create: `upto-stellar/src/fixtures.ts`
- Create: `upto-stellar/fixtures/valid-authorize-100-settle-37.json`
- Create: `upto-stellar/fixtures/over-max.json`
- Create: `upto-stellar/fixtures/expired.json`
- Create: `upto-stellar/fixtures/spender-mismatch.json`
- Test: `upto-stellar/test/client.test.ts`
- Test: `upto-stellar/test/fixtures.test.ts`

**Interfaces:**
- Produces `buildUptoAuthorization(intent: UptoAuthorizationIntent): Promise<UptoPaymentPayload>`.
- `UptoAuthorizationIntent` supplies the payer signer/keypair, CAIP-2 network, SAC address, spender, MAX bigint, `validAfter`, `deadline`, trusted `currentLedger`, optional estimated ledger seconds (default exactly `5`), and optional nonce for deterministic vectors.
- Produces `fixtureDocuments()` and a CLI with `--write` and `--check`; verification uses `--check`.

- [ ] **Step 1: Write failing tests for one unsigned envelope containing one `approve` invocation with argument switches `[scvAddress, scvAddress, scvI128, scvU32]`, matching authorization invocation, payer signature, zero envelope signatures, and equal allowance/auth expiration ledgers.**
- [ ] **Step 2: Run the client tests and confirm the missing export failure.**
- [ ] **Step 3: Implement the smallest client builder using SDK primitives directly.** Include one source comment justifying the direct SDK pin: RPC/XDR auth-entry construction is required and the kit does not export this allowance client surface. Enforce positive MAX, `validAfter <= deadline`, deadline within the advertised timeout, u32 ledger bounds, G-account payer, C-address asset, G-account spender, and deterministic/random i64 nonce.
- [ ] **Step 4: Run the client tests and confirm green.**
- [ ] **Step 5: Write failing fixture drift tests for the four named deterministic vector files.**
- [ ] **Step 6: Implement the generator, commit the generated JSON through the patch workflow, and run `npm run fixtures:check`.**

### Task 3: Structural, signature, time, allowance, and account verification

**Files:**
- Create: `upto-stellar/src/facilitator.ts`
- Test: `upto-stellar/test/facilitator-structure.test.ts`
- Test: `upto-stellar/test/facilitator-verify.test.ts`

**Interfaces:**
- Produces `class UptoStellarFacilitator` with `verify(payload, requirements, { phase, approved? })` and `settle(payload, requirements, context)`.
- Constructor consumes `{ network, spender, feeSigner?, rpc, horizon, observeSubmission, nowSeconds?, estimatedLedgerSeconds?, maxTransactionFeeStroops? }`.
- `UptoRpc` exposes latest ledger, source account loading, simulation/assembly, allowance read, submission, and polling; `UptoHorizon.assetPosition(address, sac)` returns `{ trustline, available }` after deriving SAC ids from classic balances.

- [ ] **Step 1: Add table-driven failing structure tests for wrong function, wrong arg count, each wrong ScVal switch, asset/spender/MAX mismatch, unsafe sources, envelope signatures, missing/wrong auth signer, subinvocations, invocation drift, expiration mismatch, and invalid signature.** Name the exact `invalid_upto_stellar_*` reason expected for every case.
- [ ] **Step 2: Run the structure suite and verify RED.**
- [ ] **Step 3: Implement canonical XDR parsing and signature verification over the Soroban authorization preimage.** Decode values only after pinning switches, compare the authorized invocation byte-for-byte with the operation invocation, and never accept a facilitator/spender as payer or client-selected source.
- [ ] **Step 4: Run the structure suite and verify GREEN.**
- [ ] **Step 5: Add failing verification tests for `validAfter`, deadline/auth expiry, simulation failure/fee ceiling, payer trustline and balance `>= MAX`, payTo trustline, and nonzero prior allowance.**
- [ ] **Step 6: Implement live-state verification.** `/verify` requires accepted MAX equality and allowance zero. `/settle` reads actual from requirements, reconstructs verification requirements with the signed/accepted MAX, verifies the signature against MAX, rejects over-MAX before state mutation, and permits the expected live allowance only when resuming `approved`.
- [ ] **Step 7: Add and pass the explicit phase-rule test proving `actual=37` still verifies the signature/approve amount as `MAX=100`.**

### Task 4: Two-transaction settlement and safe resumption

**Files:**
- Modify: `upto-stellar/src/facilitator.ts`
- Test: `upto-stellar/test/facilitator-settle.test.ts`

**Interfaces:**
- `UptoSettlementContext.phase` is `"submitting" | "approved"`.
- `recordSubmitted(evidence)` persists evidence tagged `approval` or `transfer` before bytes leave the process.
- `recordApproved({ transaction })` durably crosses the intermediate boundary and resets stage-local evidence.
- `recordTerminal(status)` records RPC certainty for the currently submitted stage.

- [ ] **Step 1: Write a failing zero-settlement test asserting no simulation/source-account/submission call and exact success `{ success:true, transaction:"", network, payer, amount:"0" }`.**
- [ ] **Step 2: Implement and pass the zero short-circuit after full signed-MAX verification and over-MAX validation.**
- [ ] **Step 3: Write failing ordered-flow tests asserting approval simulation/submission/poll success precedes transfer simulation/submission/poll, both use the spender queue externally, both can be fee-bump wrapped, and only actual reaches `transfer_from`.**
- [ ] **Step 4: Implement transaction reconstruction, fresh simulation/resource assembly, fee ceiling, signer isolation, optional fee bump, submission observation, and terminal polling for each transaction.**
- [ ] **Step 5: Write a failing approved-resume test that begins at `context.phase === "approved"` and proves no approve simulation/submission occurs.**
- [ ] **Step 6: Implement resume-only `transfer_from`, including live allowance `>= actual`, fresh simulation against the post-approval ledger, and a retryable error path that leaves the store approved.**
- [ ] **Step 7: Run all `upto-stellar` unit tests and build.**

### Task 5: Durable `approved` idempotency phase

**Files:**
- Create: `facilitator/migrations/003_upto_approved.sql`
- Modify: `facilitator/src/idempotency.ts`
- Modify: `facilitator/test/idempotency.test.ts`
- Modify: `facilitator/test/migrate.test.ts`

**Interfaces:**
- `SettlementStatus = "submitting" | "approved" | "settled" | "failed"`.
- `SettlementLookup` adds `{ state: "approved" }` while a phase-tagged ambiguous transfer still presents as `submitting`.
- `SubmissionEvidence.stage` is `"exact" | "approval" | "transfer"`; transfer evidence also persists `amount`, `payer`, and `approvalTransaction` needed to reconstruct success.
- `SettlementExecutionContext` adds `phase` and `recordApproved`.

- [ ] **Step 1: Add failing DB tests for the transition to approved, retry ownership of an approved row, duplicate settled response equality, approval-success reconciliation to approved, transfer-success reconciliation to settled with amount, transfer-absence reconciliation back to approved, and terminal failed replay.**
- [ ] **Step 2: Run the DB suite with `DATABASE_URL` and verify the new cases fail on the old check constraint/store.**
- [ ] **Step 3: Add the migration and minimally extend the single-instance store.** Preserve exact behavior. Use the synchronous in-memory owner claim before awaits to serialize same-process resumes; startup reconciliation remains the cross-restart safety mechanism. Never retry a row carrying indeterminate transfer evidence.
- [ ] **Step 4: Run idempotency and migration tests, then the full facilitator unit suite.**

### Task 6: Network-engine and HTTP registration

**Files:**
- Modify: `facilitator/package.json`
- Modify: `facilitator/package-lock.json`
- Modify: `facilitator/src/config.ts`
- Modify: `facilitator/src/engine.ts`
- Modify: `facilitator/src/app.ts`
- Modify: `facilitator/src/main.ts`
- Modify: `facilitator/src/reasons.ts`
- Modify: `facilitator/src/submission-observer.ts`
- Modify: `facilitator/Dockerfile`
- Modify: `docker-compose.yml`
- Test: `facilitator/test/config.test.ts`
- Test: `facilitator/test/engine.test.ts`
- Test: `facilitator/test/app.test.ts`
- Test: `facilitator/test/reasons.test.ts`
- Test: `facilitator/test/submission-observer.test.ts`

**Interfaces:**
- `UPTO_ENABLED_NETWORKS` defaults to empty; accepted values are `testnet,pubnet` subsets of enabled facilitator networks.
- `STELLAR_<NETWORK>_UPTO_SPENDER_SECRET` is required only when that network enables `upto`.
- `NetworkEngine.verify(..., { phase })` routes exact or upto by requirements scheme; exact binding hooks remain exact-only.
- `supportedKinds()` adds `{ x402Version:2, scheme:"upto", network, extra:{ areFeesSponsored:true, upto:{ mode:"allowance", spender }}}` and publishes the spender in `signers["stellar:*"]`.

- [ ] **Step 1: Add failing config tests for default-off, enabled-secret requirement, invalid/duplicate/unselected networks, secret redaction, and spender isolation.**
- [ ] **Step 2: Implement config parsing and Compose passthrough without retaining or logging raw secrets.**
- [ ] **Step 3: Add failing engine tests for scheme routing, a one-member spender pool held across both transactions, supported metadata/signers, spender XLM health, and recovery routing by evidence source.**
- [ ] **Step 4: Add the file dependency/build wiring and implement the engine adapter around `UptoStellarFacilitator`, RPC/Horizon, the existing `ChannelPool`, and submission observer.** Change the Docker build context so both independently pinned packages build before runtime pruning.
- [ ] **Step 5: Add failing app tests for verify MAX equality, settle-only amount variance, over-MAX reason propagation, zero success normalization, approved resume, and byte-identical completed replay.**
- [ ] **Step 6: Make request parsing accept only `exact|upto`, compare all accepted/requirements fields except `amount` only on `upto` settle, call phase-aware verification, and preserve the settlement amount in successful responses.**
- [ ] **Step 7: Register the complete reason list and pass reason-centralization/completeness tests.**

### Task 7: Bazaar, e2e, operator docs, and evidence

**Files:**
- Create: `e2e/upto-flow.ts`
- Modify: `scripts/dev-stack.sh`
- Modify: `e2e/README.md`
- Modify: `facilitator/test/app-bazaar.test.ts`
- Modify: `docs/THREATMODEL.md`
- Modify: `docs/spec-notes.md`
- Modify: `docs/operator.md`
- Modify: `docs/evidence.md`

**Interfaces:**
- E2E output includes exactly `settled_actual=37`, `payer_delta=-37`, `duplicate_settle=recorded-response`, `over_max=invalid_upto_stellar_payload_settlement_exceeds_amount`, `zero_settle=ok-no-tx`, and the settled hash.
- Evidence rows identify `upto-allowance`, network, transfer hash, MAX, actual, and before/after proof balances.

- [ ] **Step 1: Add a failing Bazaar app test using `scheme:"upto"`, accepted MAX, settlement actual, and a Bazaar extension; assert catalog receives the upto scheme and successful transfer hash.**
- [ ] **Step 2: Fix only scheme assumptions found by the test and pass the Bazaar suite.**
- [ ] **Step 3: Implement the PLAY-based e2e using existing mode-0600 keys and PLAY setup.** Snapshot payer/payTo Horizon balances, authorize 100 atomic units, settle 37, repeat `/settle` byte-for-byte, test over-MAX 150, expired verification, and zero settlement. Append evidence idempotently only after all assertions pass.
- [ ] **Step 4: Document spender provisioning/rotation, XLM funding, env activation, two fees/two ledgers, monitoring, residual allowance, post-approval recovery, and the three unvarnished trust weaknesses.** Add the drift-ledger row recording that multi-op atomicity was rejected by protocol docs and the SDK guard before code shipped.
- [ ] **Step 5: Run focused unit/package verification before touching the live stack.**

### Task 8: Security review and full verification

**Files:**
- Review all files changed above; modify only to resolve verified in-scope findings.

**Interfaces:**
- Threat boundaries: untrusted client XDR, untrusted server actual/payTo/extra, facilitator spender authority, RPC/Horizon disagreement, Postgres replay state, ambiguous network submission, fee-bump isolation, and secret ingress.

- [ ] **Step 1: Invoke `security-guidance:security-review` and inspect the full diff plus auth, replay, submission, and config paths.** Specifically challenge recipient redirection, residual double spend, actual/MAX confusion, signature/type confusion, spender-as-value-source, sequence races, ambiguous tx duplication, stale allowance, deadline/ledger drift, fee inflation, and secret exposure.
- [ ] **Step 2: For each verified finding, first add a failing regression test, then apply the minimal fix and rerun its focused suite.**
- [ ] **Step 3: Invoke `superpowers:verification-before-completion`; run both clean installs/verifiers, secret scan, license check, full DB tests, stack `/supported` assertions, and the live PLAY e2e exactly as written in brief f04.**
- [ ] **Step 4: Re-run the authoring-checklist self-check and scan the spec/plan for placeholders or contradictions.**
- [ ] **Step 5: Tear down the stack and report hashes, test counts, any skipped/blocked live evidence, and remaining contract-free trust limitations without claiming more than the evidence proves.**
