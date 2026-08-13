# Deterministic FX seller

This Hono seller exposes one paid, testnet-only resource:

```text
GET /convert?from=&to=
```

It validates three-letter currency codes, returns a deterministic FX quote, and
uses `@codestrux/aether-seller-kit` to derive Bazaar `info` and JSON Schema from the
same per-parameter descriptions. `withDiscovery` validates the complete
resource declaration before the server starts returning it.

Install the seller package and example dependencies, then run the local PLAY
proof flow:

```sh
(cd seller-kit && npm ci --ignore-scripts && npm run build)
(cd examples/seller-hono && npm ci --ignore-scripts)
(cd facilitator && npm ci --ignore-scripts)
node --experimental-strip-types e2e/setup-testnet-accounts.ts
node --experimental-strip-types e2e/setup-play.ts
scripts/dev-stack.sh up
node --experimental-strip-types e2e/local-flow.ts
```

`setup-play.ts` stores the generated testnet issuer key only in the ignored,
mode-`0600` `e2e/.testnet-keys.env` file. It is safe to re-run and does not
print private keys. The flow uses the testnet PLAY SAC, never mainnet assets.

To start the seller separately, provide public payment configuration:

```sh
SELLER_PAY_TO=G... SELLER_ASSET=C... SELLER_PRICE=0.0001 \
  npm --prefix examples/seller-hono start
```

The example consumes `@codestrux/aether-seller-kit` through the local
`file:../../seller-kit` dependency; publishing is intentionally not part of
this repository workflow.
