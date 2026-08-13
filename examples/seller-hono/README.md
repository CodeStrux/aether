# Deterministic FX seller

This Hono seller exposes one paid, testnet-only resource:

```text
GET /convert?from=&to=
```

It validates three-letter currency codes, returns a deterministic FX quote, and declares Bazaar metadata through
`declareDiscovery`, so the `info` example and its JSON Schema are generated
from the same documented query parameters.

Install only the facilitator dependencies, then run the local PLAY proof flow:

```sh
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
  node --experimental-strip-types examples/seller-hono/index.ts
```

The seller loads Hono and the kit from `facilitator/node_modules`, so no
example-specific package installation is needed.
