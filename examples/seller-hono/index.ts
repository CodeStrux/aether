import { fileURLToPath } from "node:url";

import { serve } from "@hono/node-server";
import { Hono } from "hono";
import * as kit from "x402-stellar-kit";
import * as honoAdapter from "x402-stellar-kit/server/hono";
import { declareDiscovery, withDiscovery } from "@codestrux/aether-seller-kit";

type SellerConfig = Readonly<{
  baseUrl?: string;
  port?: number;
  payTo?: string;
  asset?: string;
  price?: string;
  facilitatorUrl?: string;
}>;

type Seller = Readonly<{
  url: string;
  extensionResponses(): Readonly<{ verify?: string; settle?: string }>;
  close(): Promise<void>;
}>;

const required = (value: string | undefined, variable: string): string => {
  if (!value) throw new Error(`${variable} is required`);
  return value;
};

const resolveBaseUrl = (config: SellerConfig): string => {
  const configured = config.baseUrl ?? process.env.SELLER_BASE_URL;
  if (configured) return new URL(configured).origin;
  return `http://127.0.0.1:${config.port ?? Number(process.env.SELLER_PORT ?? "8404")}`;
};

const quote = (from: string, to: string): Readonly<{ rate: string; amount: string }> => {
  const pair = `${from.toUpperCase()}:${to.toUpperCase()}`;
  const rates: Readonly<Record<string, string>> = {
    "USD:CRC": "512.34",
    "CRC:USD": "0.001952",
    "USD:EUR": "0.92",
    "EUR:USD": "1.087",
  };
  const rate = rates[pair] ?? "1";
  return { rate, amount: rate };
};

const discoveryFor = (from: string, to: string) => declareDiscovery({
  method: "GET",
  query: {
    from: {
      description: "ISO 4217 currency code to convert from.",
      example: from.toUpperCase(),
    },
    to: {
      description: "ISO 4217 currency code to convert to.",
      example: to.toUpperCase(),
    },
  },
  output: {
    type: "json",
    format: "application/json",
    example: {
      from: from.toUpperCase(),
      to: to.toUpperCase(),
      ...quote(from, to),
    },
  },
  routeTemplate: "/convert",
});

const extensionResponsesHeader = "EXTENSION-RESPONSES";

/**
 * Starts the deterministic FX seller. The kit currently emits challenges
 * without an extension option, so the wrapper adds the declared Bazaar block
 * to the encoded PAYMENT-REQUIRED value and leaves every payment field intact.
 */
export const startSeller = async (config: SellerConfig = {}): Promise<Seller> => {
  const baseUrl = resolveBaseUrl(config);
  const app = new Hono();
  const facilitatorExtensionResponses: { verify?: string; settle?: string } = {};
  const captureFacilitatorResponse: typeof fetch = async (input, init) => {
    const response = await fetch(input, init);
    const requestUrl = input instanceof Request
      ? input.url
      : input instanceof URL
        ? input.toString()
        : input;
    const path = new URL(requestUrl).pathname;
    if (path === "/verify" || path === "/settle") {
      facilitatorExtensionResponses[path.slice(1) as "verify" | "settle"] =
        response.headers.get(extensionResponsesHeader) ?? undefined;
    }
    return response;
  };
  const facilitator = new kit.HttpFacilitator({
    baseUrl: config.facilitatorUrl ?? process.env.FACILITATOR_URL ?? "http://127.0.0.1:8402",
    allowHttpOnLoopback: true,
    fetchLike: captureFacilitatorResponse,
  });
  const price = config.price ?? process.env.SELLER_PRICE ?? "0.0001";
  const payTo = config.payTo ?? required(process.env.SELLER_PAY_TO, "SELLER_PAY_TO");
  const asset = config.asset ?? required(process.env.SELLER_ASSET, "SELLER_ASSET");
  const paymentFor = (resourceUrl: string, from: string, to: string) => {
    const requirements = withDiscovery({
      price,
      payTo,
      asset,
      network: kit.NETWORKS.testnet.caip2,
      facilitator,
      resource: {
        url: resourceUrl,
        description: "Deterministic foreign-exchange quote API.",
        mimeType: "application/json",
        serviceName: "Deterministic FX",
        tags: ["fx", "currency", "quote"],
      },
    }, discoveryFor(from, to));
    return {
      middleware: honoAdapter.x402Hono(requirements),
      extensions: requirements.extensions,
    };
  };

  app.get("/health", (context: any) => context.json({ ok: true }));
  app.get("/convert", async (context: any, next: () => Promise<void>) => {
    const from = context.req.query("from");
    const to = context.req.query("to");
    if (!/^[a-z]{3}$/iu.test(from ?? "") || !/^[a-z]{3}$/iu.test(to ?? "")) {
      return context.json({ error: "from and to must be three-letter currency codes" }, 400);
    }
    const incomingUrl = new URL(context.req.url);
    const resourceUrl = new URL(`${incomingUrl.pathname}${incomingUrl.search}`, baseUrl).toString();
    if (context.req.raw.headers.get(kit.HEADERS.paymentSignature) !== null) {
      delete facilitatorExtensionResponses.verify;
      delete facilitatorExtensionResponses.settle;
    }
    const payment = paymentFor(resourceUrl, from, to);
    const response = await payment.middleware(context, next);
    const encoded = response?.status === 402
      ? response.headers.get(kit.HEADERS.paymentRequired)
      : null;
    if (encoded === null) {
      if (facilitatorExtensionResponses.settle !== undefined) {
        context.header(extensionResponsesHeader, facilitatorExtensionResponses.settle);
      }
      return response;
    }

    const challenge = kit.decodePaymentRequired(encoded);
    const rewritten = kit.encodePaymentRequired({
      ...challenge,
      extensions: { ...(challenge.extensions ?? {}), ...payment.extensions },
    });
    const headers = new Headers(response.headers);
    headers.set(kit.HEADERS.paymentRequired, rewritten);
    return new Response(response.body, { status: response.status, headers });
  }, (context: any) => {
    const from = context.req.query("from");
    const to = context.req.query("to");
    if (!from || !to) return context.json({ error: "from and to are required" }, 400);
    return context.json({ from: from.toUpperCase(), to: to.toUpperCase(), ...quote(from, to) });
  });

  const port = Number(new URL(baseUrl).port || 80);
  const server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port });
  return {
    url: baseUrl,
    extensionResponses: () => Object.freeze({ ...facilitatorExtensionResponses }),
    close: () => new Promise<void>((resolveClose, rejectClose) => {
      server.close((error?: Error) => (error === undefined ? resolveClose() : rejectClose(error)));
    }),
  };
};

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const seller = await startSeller();
  process.stdout.write(`seller_url=${seller.url}\n`);
}
