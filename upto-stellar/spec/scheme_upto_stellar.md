# Scheme: `upto` on `Stellar`

## Versions supported

- ❌ `v1`
- ✅ `v2` (`x402Version: 2`)

This specification uses the v2 `PaymentRequirements`, `PaymentPayload`, and
`SettlementResponse` messages. Amounts are decimal strings in the asset's atomic units.

## Supported networks

This specification uses canonical Stellar CAIP-2 identifiers:

- `stellar:testnet` — Stellar testnet
- `stellar:pubnet` — Stellar public network

Implementations MAY enable either network independently. Network selection MUST NOT be inferred
from an RPC URL or an asset address.

## Summary

The Stellar `upto` scheme lets a payer authorize a maximum amount, called **MAX**, before a
resource is used and lets the resource server request a smaller **actual** amount after usage is
known. It is intended for metered work such as generated tokens, bytes transferred, or bounded
compute time.

This version defines contract-free **allowance mode** for Stellar Asset Contracts (SACs) that
implement the [SEP-41 token interface][SEP-41]. The payer signs one Soroban authorization entry
for:

```text
approve(payer, spender, MAX, expiration_ledger)
```

The facilitator then settles in two sequential transactions: the signed `approve`, followed by a
facilitator-authorized `transfer_from(spender, payer, payTo, actual)`. Stellar smart-contract
transactions can contain [exactly one operation][stellar-operations], so these two contract calls
cannot be placed in one atomic transaction without introducing another contract.

Allowance mode is deliberately weaker than the network-agnostic `upto` ideal. MAX, the spender,
the expiration ledger, and the Soroban nonce are cryptographically/on-chain enforced. Recipient
binding, single settlement, and `validAfter` are enforced only by a compliant facilitator and its
durable store. The exact consequences are normative in [Trust model of allowance
mode](#trust-model-of-allowance-mode).

This scheme adds no new facilitator endpoints. It uses only `verify`, `settle`, and `supported`.
The resource server needs no Stellar RPC; the facilitator has RPC and Horizon access. The client
uses RPC only to obtain a current ledger when constructing the authorization.

## Core properties and enforcement

| Core property | Required behavior in allowance mode | Enforcement |
| --- | --- | --- |
| Single-use authorization | A compliant facilitator MUST create one replay record from `sha256(network || payer || auth_nonce)` and MUST return the recorded terminal response on replay. | **Facilitator-enforced.** The signed Soroban nonce makes `approve` single-use on-chain, but nothing on-chain prevents another `transfer_from` while allowance remains. |
| Time-bound authorization | `validAfter <= now <= deadline` MUST hold at verify and settle. The allowance and auth entry MUST use the same absolute `expiration_ledger`. | **On-chain:** auth/allowance expiration. **Facilitator-enforced:** Unix `validAfter` and `deadline`. |
| Recipient binding | A compliant facilitator MUST transfer only to `requirements.payTo`, and MUST validate the simulated transfer event against that address. | **Facilitator-enforced only.** The signed `approve` does not contain `payTo`; allowance mode does not provide the core scheme's cryptographic recipient binding against a malicious facilitator. |
| Maximum amount enforcement | `actual` MUST be non-negative and MUST be no greater than signed MAX. `transfer_from` reduces the allowance by actual. | **On-chain:** allowance caps cumulative spend at MAX. **Facilitator-enforced:** the one requested actual and its recipient. |
| Phase-dependent `amount` semantics | At verify, `requirements.amount` is MAX. At settle, it is actual. The facilitator MUST re-verify the client signature against MAX and MUST NOT verify that signature against actual. | **Facilitator-enforced**, with MAX cryptographically bound in the signed `approve`. |

The table is an explicit conformance warning: contract-free allowance mode does not achieve
cryptographic recipient binding or on-chain single settlement. An upstream implementation that
requires those properties against a malicious facilitator MUST use the future escrow mode, not
allowance mode.

## Trust model of allowance mode

The payer trusts the configured facilitator's dedicated spender. A compliant facilitator follows
the request's `payTo` and its durable single-settlement record. The token contract does not know
either rule.

A malicious facilitator controlling the advertised spender can:

1. **Redirect funds:** it can spend up to MAX to any recipient before the deadline because
   `approve` binds the spender but not `payTo`.
2. **Spend residual allowance again:** the compliant store settles at most once, but nothing
   on-chain prevents a second `transfer_from` while `MAX - actual` remains. Total successful
   `transfer_from` calls remain capped by MAX and the allowance expiration.
3. **Leave authority live after a partial failure:** if the `approve` transaction succeeds and
   settlement then fails before the transfer succeeds, the full allowance remains live until
   `expiration_ledger`. That residue is spendable only by the same spender. It therefore adds no
   capability beyond the first two weaknesses: a malicious facilitator already could redirect or
   repeatedly spend up to MAX. It does increase the duration and operational likelihood of that
   exposure after an honest failure.

Put plainly, nothing on-chain prevents a second `transfer_from`. After transaction 1, the full allowance remains live until `expiration_ledger`.
The post-approval residue adds no capability beyond the first two weaknesses.

Allowance mode also trusts the resource server to forward the client's accepted requirements
without weakening `validAfter`. `validAfter` is not present in the Soroban authorization preimage;
the facilitator compares it in the x402 messages and enforces it by wall clock.
Because `payTo` is also absent from that preimage, a malicious resource server can rewrite both
the accepted and outer `payTo` after the client signs and a compliant facilitator cannot
distinguish that rewrite from the client's choice. It can likewise move `validAfter` earlier. It
cannot change the signed asset, spender, MAX, nonce, or expiration ledger. Clients therefore trust
the authenticated resource-server origin as well as the advertised facilitator for recipient and
start-time fidelity; spender verification does not mitigate a malicious resource server.

Clients using allowance mode MUST apply all three mitigations:

- choose short deadlines so residual authority expires quickly;
- choose a right-sized MAX for one request, not a standing or account-wide limit; and
- verify the spender against `/supported` (both the selected kind's `extra.upto.spender` and the
  network signer list) before signing. A client MUST refuse a mismatch.

The resource server MUST obtain `supported` from its configured facilitator and MUST NOT invent a
spender. The client SHOULD authenticate that facilitator selection out of band; as with other x402
schemes, the client normally communicates with the facilitator through the resource server rather
than calling payment endpoints directly.

Phase-2 escrow is the fix for all three off-chain gaps: it binds the recipient on-chain, consumes a
voucher exactly once, and makes capture or void failure-atomic within one contract invocation.

## Protocol flow

1. The resource server obtains the facilitator's `upto` kind and spender from `supported`.
2. The resource server returns `PaymentRequirements` with `scheme: "upto"`, amount MAX, and the
   required `extra.upto` values.
3. The client verifies the advertised spender, reads a current ledger, constructs `approve`, and
   signs only the payer's Soroban authorization entry. The envelope has no signatures.
4. The resource server sends the unchanged payload and MAX requirements to `verify`.
5. The facilitator performs structural, signature, wall-clock, Horizon, allowance, and simulation
   checks without changing chain or replay state.
6. After measuring usage, the resource server sends the same payload to `settle`, changing only
   `PaymentRequirements.amount` from MAX to actual.
7. The facilitator re-verifies the signed authorization against MAX from
   `PaymentPayload.accepted.amount`, verifies `actual <= MAX`, and atomically claims the replay key.
8. For nonzero actual, the facilitator serializes both transactions through the spender queue:
   transaction 1 submits the signed `approve`, polls to `SUCCESS`, and durably records `approved`;
   transaction 2 is simulated against the now-live allowance, submits `transfer_from`, and polls to
   `SUCCESS`.
9. The facilitator returns the transfer transaction hash and required actual `amount`. Normal
   latency is approximately two ledgers and two network fees. Both fees are facilitator-paid;
   optional fee-bump wrapping applies independently to each transaction.

`settle` MUST perform full verification independently and MUST NOT assume that `verify` was called.

## Wire format

### `PaymentRequirements`

Scheme data belongs only in `extra`; this specification defines no top-level or extension fields.
The `extra` object has exactly `areFeesSponsored` and `upto`; `extra.upto` has exactly four fields:
`mode`, `spender`, `validAfter`, and `deadline`.

```json
{
  "scheme": "upto",
  "network": "stellar:testnet",
  "amount": "100",
  "asset": "CDLZFC3SYJYDODTPWDG2LOGP7R2H5S37OZ7VAQ2MVIUKVBLUM5Q52HLN",
  "payTo": "GB3T4W7O5SFIHY2UV6ZKCB7UMNO5WEYIIAFHFZ6BGE2IWDQEVO6R34AR",
  "maxTimeoutSeconds": 60,
  "extra": {
    "areFeesSponsored": true,
    "upto": {
      "mode": "allowance",
      "spender": "GAFVCOWZWSJEAFOKBEBO2B4QITJ2YXN6YIYG6BUURQINVDVW4OPS3OL6",
      "validAfter": 1786500000,
      "deadline": 1786500060
    }
  }
}
```

All times are Unix seconds. All amounts are canonical unsigned decimal strings in atomic units:
`"0"` or a nonzero digit followed by digits, with no sign, decimal point, or leading zero.

| Field | Required | Consumer and normative use |
| --- | --- | --- |
| `extra.areFeesSponsored` | Yes | The client MUST require `true`; the facilitator pays both transaction fees. |
| `extra.upto.mode` | Yes | Client and facilitator MUST require `"allowance"`; other values select future, separately specified modes. |
| `extra.upto.spender` | Yes | Client binds it into `approve`; facilitator MUST require it to equal its dedicated spender and its `supported` value. |
| `extra.upto.validAfter` | Yes | Client MUST reject an already-invalid interval; facilitator MUST enforce it by wall clock at verify and settle. |
| `extra.upto.deadline` | Yes | Client maps it to `expiration_ledger` and auth expiration; facilitator enforces it by wall clock and ledger bound. |

`deadline - validAfter` MUST be positive and MUST NOT exceed `maxTimeoutSeconds`. A facilitator MAY
apply a stricter operator maximum.

### Ledger mapping

At signing time, with trusted current ledger `L`, wall-clock `now`, and a positive estimated ledger
close duration, the client MUST compute:

```text
ledgerTimeout = ceil((deadline - now) / estimatedLedgerSeconds)
expiration_ledger = L + ledgerTimeout
signatureExpirationLedger = expiration_ledger
```

Implementations SHOULD use a current network estimate for `estimatedLedgerSeconds`; when none is
available, they MUST use the fallback value of `5` seconds, as Stellar `exact` does. Both results
MUST fit `u32`. The facilitator MUST require the two expiration values to be identical and no later
than its trusted current-ledger projection of `deadline` and `maxTimeoutSeconds`. A tolerance of at
most two ledgers MAY be added for observation skew. Wall-clock `deadline` remains authoritative if
ledger closes stall.

### `PaymentPayload.payload`

The payload shape is the same as Stellar `exact`:

```json
{
  "transaction": "AAAAAgAAAABAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA..."
}
```

`transaction` is canonical base64 XDR for a transaction envelope with:

- the sponsored placeholder source account;
- zero envelope signatures;
- exactly one `invokeHostFunction` operation;
- an `approve` call on `requirements.asset`;
- exactly one signed payer authorization entry; and
- no authorized subinvocations.

The four invocation arguments MUST have these exact XDR switches:

| Index | SEP-41 argument | XDR type | Required value |
| ---: | --- | --- | --- |
| 0 | `from` | `scvAddress` | payer address that signed the auth entry |
| 1 | `spender` | `scvAddress` | `extra.upto.spender` and the facilitator's configured spender |
| 2 | `amount` | `scvI128` | signed MAX, never settlement actual |
| 3 | `expiration_ledger` | `scvU32` | same value as `signatureExpirationLedger` |

The authorization entry's root invocation MUST byte-for-byte match the operation invocation.
The client MUST sample a fresh, unpredictable signed-i64 Soroban auth nonce for each authorization
and MUST NOT use a sequential account nonce. Fixed nonces are permitted only in test vectors.

### Partial-settlement request

At settle, the payload remains unchanged and only the server-to-facilitator requirements amount
changes:

```json
{
  "x402Version": 2,
  "paymentPayload": {
    "x402Version": 2,
    "accepted": {
      "scheme": "upto",
      "network": "stellar:testnet",
      "amount": "100",
      "asset": "CDLZFC3SYJYDODTPWDG2LOGP7R2H5S37OZ7VAQ2MVIUKVBLUM5Q52HLN",
      "payTo": "GB3T4W7O5SFIHY2UV6ZKCB7UMNO5WEYIIAFHFZ6BGE2IWDQEVO6R34AR",
      "maxTimeoutSeconds": 60,
      "extra": { "areFeesSponsored": true, "upto": { "mode": "allowance", "spender": "G...", "validAfter": 1786500000, "deadline": 1786500060 } }
    },
    "payload": { "transaction": "AAAAAg..." }
  },
  "paymentRequirements": {
    "scheme": "upto",
    "network": "stellar:testnet",
    "amount": "37",
    "asset": "CDLZFC3SYJYDODTPWDG2LOGP7R2H5S37OZ7VAQ2MVIUKVBLUM5Q52HLN",
    "payTo": "GB3T4W7O5SFIHY2UV6ZKCB7UMNO5WEYIIAFHFZ6BGE2IWDQEVO6R34AR",
    "maxTimeoutSeconds": 60,
    "extra": { "areFeesSponsored": true, "upto": { "mode": "allowance", "spender": "G...", "validAfter": 1786500000, "deadline": 1786500060 } }
  }
}
```

Every field other than `amount` MUST equal `PaymentPayload.accepted`. The accepted amount remains
MAX (`100`); settlement requirements carry actual (`37`).

### `supported` advertisement

```json
{
  "kinds": [{
    "x402Version": 2,
    "scheme": "upto",
    "network": "stellar:testnet",
    "extra": {
      "areFeesSponsored": true,
      "upto": { "mode": "allowance", "spender": "G..." }
    }
  }],
  "signers": { "stellar:*": ["G..."] }
}
```

The spender MUST appear in both locations. `validAfter` and `deadline` are request values and
therefore do not belong in `supported`.

## Verification

A facilitator MUST treat the client payload and resource-server requirements as untrusted and MUST
perform the checks below in order. A failed check MUST return `isValid: false` with the most
specific registered reason and MUST NOT create replay state or submit a transaction.

1. **Protocol and phase**
   - `x402Version` MUST equal `2`.
   - Both schemes MUST be `upto`, networks MUST match, and the network MUST be enabled.
   - At verify, accepted amount and `requirements.amount` MUST both equal MAX.
   - All non-amount accepted fields MUST exactly match requirements.
2. **Scheme data**
   - `areFeesSponsored` MUST be `true`; mode MUST be `allowance`.
   - `spender` MUST equal the facilitator's dedicated spender and advertised supported value.
   - `validAfter` and `deadline` MUST be safe integer Unix seconds with
     `validAfter <= now <= deadline` and a window no longer than `maxTimeoutSeconds`.
3. **Envelope and invocation**
   - The XDR MUST be canonical, parse as a non-fee-bump transaction, contain zero envelope
     signatures, and contain exactly one operation with no operation source.
   - Transaction and operation sources MUST NOT be a facilitator signer or the payer.
   - The host function MUST invoke `requirements.asset.approve` with the exact types and values in
     the ScVal table. MAX MUST be positive and fit i128.
4. **Authorization**
   - Exactly one address-credential authorization entry MUST name the payer; source-account
     credentials are not valid in this mode.
   - Its invocation MUST match the operation, contain no subinvocations, and its Ed25519 signature
     MUST verify over the selected network passphrase, nonce, invocation, and expiration ledger.
   - The payer MUST NOT be a facilitator signer.
5. **Time and replay state**
   - The auth and allowance expiration ledgers MUST be identical, unexpired, and within the
     `deadline`/`maxTimeoutSeconds` projection using trusted current ledger state.
   - The current `allowance(asset, payer, spender)` MUST equal zero. A nonzero value indicates an
     unsettled or leaked authorization and MUST fail with `invalid_upto_stellar_prior_allowance`.
6. **Account preconditions**
   - Horizon MUST show an active payer trustline for the classic asset represented by the SAC and
     available payer balance of at least MAX after selling liabilities.
   - Horizon MUST show an active recipient trustline with capacity for MAX. Using MAX gives the
     resource server the strongest pre-use guarantee even when eventual actual is smaller.
7. **Simulation and fees**
   - The facilitator MUST simulate the signed `approve`, not merely validate its structure.
   - Simulation MUST succeed with the exact SAC call and signed payer invocation pinned above;
     structural acceptance without a successful simulation is non-conforming.
   - The facilitator MUST derive Soroban resource data and fees from fresh simulation, ignore the
     client fee bid, add at least the network base fee, and reject either transaction above its
     configured fee ceiling (recommended default `50,000` stroops per transaction).

Horizon trustline lookup for an SAC MUST derive the contract id for each classic balance's
`asset_code:asset_issuer` under the selected network passphrase and compare it with
`requirements.asset`; it MUST NOT trust a client-supplied asset code or issuer.

## Settlement

### Settle-time verification and amount rule

Before any state mutation, settlement MUST repeat all applicable structural, signature, time,
account, and simulation checks. It MUST apply the phase-dependent rule as follows:

1. Read MAX from the signed `approve` invocation and require it to equal
   `PaymentPayload.accepted.amount`.
2. Reconstruct verification requirements using that MAX. The facilitator MUST re-verify the client
   signature against MAX and MUST NOT verify that signature against actual.
3. Parse actual from settlement-time `requirements.amount`; it MUST be a non-negative i128.
4. Require `actual <= MAX`, otherwise fail with
   `invalid_upto_stellar_payload_settlement_exceeds_amount`.
5. Require every other requirements field to equal the accepted field exactly.

### Zero settlement

If `actual = 0`, the facilitator MUST atomically consume the replay key in its durable store and
return success without submitting `approve` or `transfer_from`. The response MUST contain
`amount: "0"` and `transaction: ""`. This is an off-chain consumption only; the signed approve
nonce remains unused on-chain until it expires.

### Nonzero two-transaction flow

The facilitator MUST hold the dedicated spender's serialized single-member queue from before its
first source-account read through terminal confirmation of the second transaction.

1. Atomically create a `submitting` replay record keyed by
   `sha256(network || payer || approve_auth_nonce)` and the canonical payload/actual hash.
2. Rebuild transaction 1 with the spender as source, the signed `approve` operation and auth entry,
   a fresh sequence, fresh simulation resource data, and a facilitator-controlled fee.
3. If configured, wrap transaction 1 in a fee bump. Persist immutable submission evidence before
   sending any transaction byte, submit, and poll until `SUCCESS` or `FAILED`.
4. Only after confirmed `SUCCESS`, durably transition the record to `approved`. This transition is
   the recovery boundary.
5. Read the live allowance and require it to equal signed MAX. A lower value can mean a prior
   transfer succeeded or another spender action occurred; the facilitator MUST NOT risk a second
   debit and MUST fail with `invalid_upto_stellar_approved_allowance_mismatch`.
6. Build transaction 2 containing exactly one `transfer_from(spender, payer, payTo, actual)` call.
   Its exact argument switches are `scvAddress`, `scvAddress`, `scvAddress`, `scvI128`.
7. Simulate transaction 2 against the now-live allowance. Simulation MUST succeed and emit exactly
   one SEP-41 `transfer` event from payer to `payTo` for actual from the required asset contract;
   any missing, additional, or mismatched transfer event MUST fail settlement.
8. Apply the same fee derivation/ceiling, optional fee bump, pre-send evidence persistence,
   submission, and terminal polling to transaction 2.
9. After confirmed `SUCCESS`, transition to `settled` and return the transfer transaction hash.

The two transactions are not failure-atomic. They normally require approximately two ledgers and
two network fees, both facilitator-paid.

### Recovery and idempotency

Durable status MUST follow:

```text
`submitting` → `approved` → `settled` or `failed`
```

- A replay of `settled` or `failed` MUST return the recorded response byte-for-byte and MUST submit
  nothing.
- A concurrent replay of an owned `submitting` or `approved` record MUST wait for or return its
  recorded outcome; it MUST NOT start another chain action.
- If approval submission was ambiguous, the facilitator MUST reconcile its recorded hash on-chain.
  Confirmed approval success transitions to `approved`; proven absence may safely fail before any
  approval is retried.
- A retry of an `approved` payment MUST re-check the signed MAX authorization and live allowance,
  then attempt only transaction 2. It MUST NOT submit a second `approve`; the Soroban auth nonce is
  already consumed.
- If transfer submission is ambiguous, the record MUST retain the transfer hash and MUST NOT retry
  while chain status is indeterminate. Confirmed success settles; proven absence returns the record
  to retryable `approved`; confirmed failure records the terminal failure.

Persistent storage is required for allowance mode because compliant single settlement and
failure recovery are not discoverable in full from chain state. Deployments that run more than one
facilitator instance MUST use a cross-instance ownership lock; a single-process mutex is
insufficient.

## SettlementResponse

The Stellar `upto` response extends the core `SettlementResponse` with required `amount`:

```json
{
  "success": true,
  "transaction": "9f7d8f2f6cb3b5d50f7f3f7c5ae64dc2cc7af24d687d9b0611ab9ef33e9d1550",
  "network": "stellar:testnet",
  "payer": "G...",
  "amount": "37"
}
```

| Field | Required | Meaning |
| --- | --- | --- |
| `success` | Yes | Whether settlement reached its terminal result. |
| `transaction` | Yes | Confirmed `transfer_from` transaction hash; empty only for zero success or failure. |
| `network` | Yes | Exact CAIP-2 network. |
| `payer` | Yes on success | Address whose allowance funded the payment. |
| `amount` | Yes | Settlement-time actual amount, including `"0"`. On failure this is the attempted actual, not a claim that funds moved. |
| `errorReason` | Yes on failure | Registered reason below. |

Every well-formed `upto` settlement response MUST include `amount`; failures MUST echo the
canonical settlement-time actual so callers do not confuse it with signed MAX.

The approval hash is operational recovery evidence, not an x402 settlement transaction, and MUST
NOT replace the transfer hash in `transaction`.

## Error reasons

Implementations MUST use the following reasons where applicable:

| Reason | Condition |
| --- | --- |
| `invalid_upto_stellar_payload_malformed` | Payload or XDR cannot be decoded canonically. |
| `invalid_upto_stellar_payload_wrong_operation` | Envelope is not one supported invoke operation. |
| `invalid_upto_stellar_payload_wrong_function_name` | Invocation is not `approve` with four arguments. |
| `invalid_upto_stellar_payload_wrong_asset` | Invoked contract differs from `requirements.asset`. |
| `invalid_upto_stellar_payload_wrong_spender` | Signed spender differs from extra, supported, or configured spender. |
| `invalid_upto_stellar_payload_wrong_amount` | Signed approve amount differs from verify-time MAX or accepted MAX. |
| `invalid_upto_stellar_payload_wrong_expiration_ledger` | Allowance and auth expiration ledgers differ or are invalid. |
| `invalid_upto_stellar_payload_wrong_argument_type` | Any invocation ScVal switch differs from the pinned table. |
| `invalid_upto_stellar_payload_no_auth_entries` | No payer auth entry is present. |
| `invalid_upto_stellar_payload_missing_payer_signature` | Exactly one valid payer signature is not present. |
| `invalid_upto_stellar_payload_unsupported_credential_type` | Auth uses source-account or another unsupported credential. |
| `invalid_upto_stellar_payload_has_subinvocations` | Auth grants any subinvocation. |
| `invalid_upto_stellar_payload_authorization_mismatch` | Authorized invocation differs from the operation. |
| `invalid_upto_stellar_payload_unsafe_tx_or_op_source` | Client selects a payer/facilitator transaction or operation source. |
| `invalid_upto_stellar_payload_facilitator_is_payer` | A facilitator-controlled signer is the approved `from`. |
| `invalid_upto_stellar_payload_expired_auth` | Auth ledger expiration is already past. |
| `invalid_upto_stellar_payload_authorization_valid_after` | Wall clock is before `validAfter`. |
| `invalid_upto_stellar_payload_authorization_deadline` | Wall clock is after deadline or the Unix interval is invalid. |
| `invalid_upto_stellar_signature_expiration_too_far` | Auth expiration exceeds the deadline/timeout ledger projection. |
| `invalid_upto_stellar_payload_simulation_failed` | Required approve or transfer simulation fails or has wrong effects. |
| `invalid_upto_stellar_payload_fee_exceeds_maximum` | Either simulation-derived fee exceeds the operator ceiling. |
| `invalid_upto_stellar_payer_trustline_missing` | Payer lacks an active SAC-underlying trustline. |
| `invalid_upto_stellar_recipient_trustline_missing` | `payTo` lacks an active/capacious SAC-underlying trustline. |
| `invalid_upto_stellar_prior_allowance` | Initial allowance to this spender is nonzero. |
| `invalid_upto_stellar_payload_settlement_exceeds_amount` | actual exceeds signed MAX; this mirrors the EVM/SVM name. |
| `invalid_upto_stellar_allowance_below_settlement` | Live allowance cannot cover actual. |
| `invalid_upto_stellar_approved_allowance_mismatch` | Approved retry allowance is no longer exactly signed MAX. |
| `invalid_upto_stellar_payload_event_missing_contract_id` | Simulated tx2 transfer event has no emitting contract id. |
| `invalid_upto_stellar_payload_event_not_transfer` | Simulated tx2 contains an unexpected contract event instead of one SEP-41 `transfer`. |
| `invalid_upto_stellar_payload_event_wrong_asset` | Simulated transfer event was emitted by another asset contract. |
| `invalid_upto_stellar_payload_event_wrong_from` | Simulated transfer event debits an address other than the payer. |
| `invalid_upto_stellar_payload_event_wrong_to` | Simulated transfer event credits an address other than `payTo`. |
| `invalid_upto_stellar_payload_event_wrong_amount` | Simulated transfer event amount differs from actual. |
| `invalid_upto_stellar_payload_no_transfer_events` | Simulated tx2 emits no SEP-41 transfer event. |
| `invalid_upto_stellar_payload_multiple_transfers` | Simulated tx2 emits more than one transfer event. |
| `settle_upto_stellar_transaction_signing_failed` | Spender could not sign either inner transaction. |
| `settle_upto_stellar_fee_bump_signing_failed` | Configured fee signer could not wrap either transaction. |
| `settle_upto_stellar_approval_submission_failed` | Approval was conclusively rejected before pending. |
| `settle_upto_stellar_approval_failed` | Approval transaction was confirmed failed. |
| `settle_upto_stellar_transfer_submission_failed` | Transfer was conclusively rejected before pending. |
| `settle_upto_stellar_transfer_failed` | Transfer transaction was confirmed failed. |

Generic v2 reasons such as `invalid_network`, `invalid_payment_requirements`,
`invalid_transaction_state`, `insufficient_funds`, `unexpected_verify_error`, and
`unexpected_settle_error` remain available when no more specific reason is provable.

## Account preconditions

| Role | Preconditions |
| --- | --- |
| Payer | A G-account capable of Ed25519 Soroban auth-entry signing; active trustline to the SAC's underlying classic asset; available balance at least MAX; initial allowance to the advertised spender equal to zero. The payer needs no XLM because fees are sponsored. |
| Resource server | No Stellar account and no RPC are required. It MUST preserve the client payload, measure actual in atomic units, keep all non-amount requirements unchanged, and use a configured facilitator's supported spender. |
| Recipient (`payTo`) | Active, authorized trustline to the underlying classic asset with sufficient receiving capacity. No XLM is required for settlement. |
| Facilitator | A dedicated, funded spender G-account per enabled network with enough XLM reserve for sequences and two Soroban transactions; optional separately funded fee-bump signer; RPC and Horizon access; exact-payment channels if exact is also advertised; durable idempotency storage and serialized spender ownership. |
| Asset | A SEP-41-compatible Stellar Asset Contract whose classic asset identity can be verified from Horizon positions and whose `approve`, `allowance`, and `transfer_from` behavior matches SEP-41. |

The spender SHOULD be used only for allowance-mode settlement and SHOULD NOT hold payment assets.
Operators MUST monitor its native balance, sequence, stuck `approved` records, and outstanding
allowances approaching deadline.

## Security considerations

- The client MUST derive token decimals and asset identity from authoritative chain/wallet data,
  never a server-provided informational field. This spec intentionally adds no decimals field.
- The facilitator MUST pin ScVal switches before native decoding; native conversion is lossy across
  integer and string-like XDR variants.
- The spender signs only transactions whose single operation is the expected asset invocation. It
  MUST NOT appear as payer/from or authorize any unrelated value movement.
- Both simulations and final event validation are mandatory. Structural validation alone does not
  prove balance, trustline, allowance, or issuer policy state.
- Fees and resource limits MUST come from fresh simulation and remain below an operator ceiling.
- An RPC latest ledger and the older of Horizon's history/core heads that differ by more than two
  ledgers MUST fail closed as `invalid_network`.
- A fee bump changes who pays fees, not the inner spender source or its authorization.
- A resource server or client cannot choose the spender. Secret spender material MUST remain in the
  facilitator's key boundary and MUST never be returned by health or supported responses.

## Future modes

`extra.upto.mode` reserves `mode: "escrow"` for a Soroban escrow/voucher contract. Escrow mode is
not wire-compatible with allowance mode and requires its own canonical contract id and spec. Its
contract surface SHOULD reserve:

- `capture` — consume one recipient-bound voucher for an actual amount;
- `void` — close unused authorization and return all locked value; and
- `settle_batch` — amortize facilitator fees without precluding individual authorization capture.

The escrow authorization MUST bind asset, payer, recipient, MAX, valid-after time, deadline,
single-use nonce, facilitator/capture authority, and domain/network. Capture MUST atomically mark
the voucher consumed and move only actual, fixing recipient binding, single settlement, and the
post-approval failure window on-chain.

Authorization-capture and batch settlement remain future work; their names are reserved here so
allowance-mode SDK APIs do not occupy or foreclose them.

## Test vectors

The deterministic vector generator is `src/fixtures.ts`. Implementations SHOULD consume the
committed JSON rather than copying XDR from this prose:

- `fixtures/valid-authorize-100-settle-37.json` — signed MAX 100, actual 37;
- `fixtures/over-max.json` — signed MAX 100, requested actual 150;
- `fixtures/expired.json` — deadline and auth interval are expired at verification; and
- `fixtures/spender-mismatch.json` — signed spender differs from requirements/supported spender.

Seeds, nonce, current ledger, network passphrase, and timestamps are fixed by the generator. The
files MUST be regenerated byte-for-byte by its `--check` mode.

## Appendix: smart-account `__check_auth`

Allowance mode v1 specifies Ed25519 G-account auth entries. A future smart-account profile MAY use
a C-account's `__check_auth` implementation. That profile MUST specify the signature payload and
MUST test the account's auth policy under simulation; treating an opaque C-account signature as an
Ed25519 map is invalid.

A purpose-built `__check_auth` policy could narrow allowance mode by refusing any authorization
whose invocation is not the canonical asset `approve`, by allowlisting a spender, and by applying a
per-request MAX/deadline policy. It still cannot see the later `transfer_from` recipient because
recipient is absent from `approve`; cryptographic recipient binding therefore still requires the
escrow/voucher design or an authorization tree that calls such a contract.

Smart-account mode beyond this interoperability note is out of scope.

[SEP-41]: https://stellar.org/protocol/sep-41
[stellar-operations]: https://developers.stellar.org/docs/learn/fundamentals/transactions/list-of-operations
