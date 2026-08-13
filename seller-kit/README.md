# Aether Seller Kit

`@codestrux/aether-seller-kit` builds and validates Bazaar discovery metadata
before a seller deploys it.

```sh
npm install @codestrux/aether-seller-kit x402-stellar-kit
```

Declare each query parameter once, including the description agents will use
to select it:

```ts
import { createResourceServer } from "x402-stellar-kit";
import { declareDiscovery, withDiscovery } from "@codestrux/aether-seller-kit";

const discovery = declareDiscovery({
  method: "GET",
  query: {
    from: { description: "ISO 4217 source currency.", example: "USD" },
    to: { description: "ISO 4217 destination currency.", example: "CRC" },
  },
  output: {
    type: "json",
    format: "application/json",
    example: { rate: "512.34" },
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
    description: "Foreign-exchange quote API.",
    serviceName: "FX quotes",
    tags: ["fx", "currency"],
  },
}, discovery);

const server = createResourceServer(requirements);
```

`declareDiscovery` derives both `info` and its Draft 2020-12 schema.
`withDiscovery` copies the requirements, preserves non-Bazaar extensions, and
throws `SellerDiscoveryError` for anything the facilitator would reject or
silently omit. Error messages never contain submitted examples or metadata;
use the stable `error.code` field in build tooling.
