# Seller guide

The runnable reference seller is `examples/seller-hono`. It exposes one paid
testnet route, `GET /convert?from=&to=`, through the kit's Hono adapter and
settles with this facilitator at `http://127.0.0.1:8402`. Its quote numbers are
deterministic so the example demonstrates payment and discovery rather than an
external FX dependency. The challenge binds to each concrete validated query,
while all successful pairs catalog under the canonical `/convert` resource.

## Declare discovery once

Import the small typed helper and describe each query parameter beside its
example value:

```ts
import { declareDiscovery } from "./discovery.ts";

const extensions = declareDiscovery({
  method: "GET",
  query: {
    from: { description: "ISO 4217 source currency code.", example: "USD" },
    to: { description: "ISO 4217 destination currency code.", example: "CRC" },
  },
  output: {
    type: "json",
    example: { from: "USD", to: "CRC", rate: "512.34" },
  },
});
```

`declareDiscovery` derives both `extensions.bazaar.info` and its Draft 2020-12
schema from that declaration. Parameter descriptions become catalog search
text after a paid call. Keep examples realistic, use a stable route template
only for genuinely equivalent dynamic paths (the static `/convert` example
omits it), and describe the response in
`output` without putting secrets or customer data into examples.

The current kit release does not yet inject server extensions, echo them from
`Payer`, or surface facilitator extension-response headers. The example keeps
those three narrow compatibility wrappers at its boundary; application code
still declares the metadata exactly once. They can be removed when the kit
exposes the corresponding extension hooks.

## Run the PLAY proof

Install the facilitator dependencies, create or reuse the throwaway testnet
accounts, issue the kit-controlled PLAY asset, start the stack, and run the
scripted payer:

```sh
( cd facilitator && npm ci --ignore-scripts )
node --experimental-strip-types e2e/setup-testnet-accounts.ts
node --experimental-strip-types e2e/setup-play.ts
scripts/dev-stack.sh up
node --experimental-strip-types e2e/local-flow.ts
scripts/dev-stack.sh down
```

`setup-play.ts` is idempotent. It keeps the issuer secret and PLAY SAC contract
only in ignored `e2e/.testnet-keys.env` with mode `0600`, establishes the buyer
and seller trustlines, and tops up the buyer without relying on Circle USDC.
When that file exists, `dev-stack.sh` strictly parses it and exports only the
facilitator channel and fee signer values to Compose; buyer, seller, and issuer
secrets are not placed in the container environment.
The local flow probes the seller's 402, uses `Payer`, `StellarSigner`, and a
bounded `AutoApprover`, settles through our facilitator, waits for the
`/convert` listing, and asserts a top-three lexical result. A passing run prints
`settle_tx=`, `catalog_status=success`, `search_rank<=3`, and the verify/settle
`EXTENSION-RESPONSES` values.

To run only the seller, set the public seller address and PLAY contract:

```sh
SELLER_PAY_TO=G... SELLER_ASSET=C... SELLER_PRICE=0.0001 \
  node --experimental-strip-types examples/seller-hono/index.ts
```

Do not use testnet issuer or account secrets outside this local proof, and do
not infer hostname ownership merely because a listing has a settled payment.
