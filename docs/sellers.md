# Seller guide

What you'll have at the end: a testnet Hono endpoint that rejects invalid
discovery metadata before startup, returns its first paid FX quote, and appears
in the searchable Bazaar with a public settlement anchor. The repository's
[live evidence](./evidence.md) records the completed settlement used to prove
this path.

Run every command below from the repository root. The runnable seller is
`examples/seller-hono`; it exposes `GET /convert?from=&to=` and uses the local
PLAY asset so the example has no price-feed dependency.

## 1. Install the seller kit

The package is publish-shaped as `x402-stellar-seller-kit` but remains private
until the release ceremony. Build it, then install the example whose manifest
uses the exact local dependency `file:../../seller-kit`:

```sh
( cd seller-kit && npm ci --ignore-scripts && npm run build )
( cd examples/seller-hono && npm ci --ignore-scripts )
```

After publication, the equivalent application dependency will be:

```sh
npm install x402-stellar-seller-kit x402-stellar-kit
```

## 2. Declare the resource

Import both helpers from the package. Put each parameter description beside
its example so the schema and the searchable Bazaar description cannot drift:

```ts
import { declareDiscovery, withDiscovery } from "x402-stellar-seller-kit";

const discovery = declareDiscovery({
  method: "GET",
  query: {
    from: {
      description: "ISO 4217 currency code to convert from.",
      example: "USD",
    },
    to: {
      description: "ISO 4217 currency code to convert to.",
      example: "CRC",
    },
  },
  output: {
    type: "json",
    format: "application/json",
    example: { from: "USD", to: "CRC", rate: "512.34" },
  },
  routeTemplate: "/convert",
});

const requirements = withDiscovery({
  price: "0.0001",
  payTo,
  asset,
  network,
  facilitator,
  resource: {
    url: "https://seller.example/convert?from=USD&to=CRC",
    description: "Deterministic foreign-exchange quote API.",
    serviceName: "Deterministic FX",
    tags: ["fx", "currency", "quote"],
  },
}, discovery);
```

`declareDiscovery` derives `extensions.bazaar.info` and its Draft 2020-12
schema. Parameters are required unless `required: false` is explicit.
`withDiscovery` copies the kit requirements, preserves non-Bazaar extensions,
and throws `SellerDiscoveryError` if the facilitator would reject the
declaration or silently drop its service name, tags, or icon URL. The error's
stable `code` is safe for build logs; its message never echoes submitted
examples or metadata.

The facilitator remains authoritative. Build-time validation does not prove
hostname ownership, seller honesty, availability, or future compatibility with
a differently configured facilitator.

## 3. Verify locally

Run the package's type, unit, facilitator-round-trip, and package-shape checks,
then prove the example module resolves only its declared dependencies:

```sh
( cd seller-kit && npm run verify )
node --experimental-strip-types -e "import('./examples/seller-hono/index.ts')"
```

The current `x402-stellar-kit` Hono adapter does not yet serialize arbitrary
server extensions. The example passes the object returned by `withDiscovery`
to the adapter and keeps one narrow challenge rewrite that copies the attached
extension without changing any payment field. Remove that compatibility layer
when the upstream adapter exposes an extension hook.

## 4. Make the first paid call

Create reusable throwaway testnet accounts, issue the local PLAY asset, start
PostgreSQL and the facilitator, then run the scripted payer. Exit code 2 from
the account setup means only that Circle testnet USDC is unfunded; PLAY setup
can still continue.

```sh
( cd facilitator && npm ci --ignore-scripts )
node --experimental-strip-types e2e/setup-testnet-accounts.ts || [ "$?" -eq 2 ]
node --experimental-strip-types e2e/setup-play.ts
scripts/dev-stack.sh up
node --experimental-strip-types e2e/local-flow.ts
```

`e2e/local-flow.ts` starts the seller, validates the initial 402, quotes and
pays with bounded policy, checks the paid response, waits for catalog ingest,
and prints these proof fields on success:

```text
settle_tx=<64-hex transaction>
catalog_status=success
search_rank<=3
```

The generated `e2e/.testnet-keys.env` is ignored, mode `0600`, and testnet-only.
Do not copy its issuer, buyer, seller, channel, fee, or spender seeds into an
application or deployment.

## 5. See the listing in the Bazaar

Query the same public endpoint agents use:

```sh
curl -fsSG http://127.0.0.1:8402/discovery/search \
  --data-urlencode 'query=convert a USD payment to colones' \
  --data-urlencode 'type=http' \
  --data-urlencode 'network=stellar:testnet' \
  --data-urlencode 'limit=10' | python3 -m json.tool
```

Open `http://127.0.0.1:8402/` for the catalog browser. The card shows the
service name, parameter-derived description, tags, accepted price, last-seen
time, and a `lastSettleTx` link to Stellar Expert testnet. The payment proves
that the submitted payer paid the listed recipient; it does not prove that the
recipient owns the hostname.

Stop the local stack when finished:

```sh
scripts/dev-stack.sh down
```
