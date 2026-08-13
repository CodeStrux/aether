import { readFileSync } from "node:fs";
import { dirname, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { declareDiscovery } from "./discovery.ts";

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

const sellerDirectory = dirname(fileURLToPath(import.meta.url));
const facilitatorDirectory = resolve(sellerDirectory, "..", "..", "facilitator");

/** Load runtime dependencies from facilitator/node_modules, the documented install root. */
const importInstalled = async (specifier: string): Promise<any> => {
  const parts = specifier.split("/");
  const packageName = specifier.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0];
  const subpath = specifier.slice(packageName.length);
  const packageDirectory = resolve(facilitatorDirectory, "node_modules", packageName);
  const metadata = JSON.parse(readFileSync(resolve(packageDirectory, "package.json"), "utf8")) as any;
  const exportKey = subpath === "" ? "." : `.${subpath}`;
  const entry = metadata.exports?.[exportKey];
  const target = typeof entry === "string" ? entry : entry?.import?.default ?? entry?.import;
  if (typeof target !== "string" || !target.startsWith("./")) {
    throw new Error(`Cannot safely load ${specifier} from facilitator/node_modules`);
  }
  const modulePath = resolve(packageDirectory, target);
  if (!modulePath.startsWith(`${packageDirectory}${sep}`)) {
    throw new Error(`Resolved ${specifier} escaped facilitator/node_modules`);
  }
  return import(pathToFileURL(modulePath).href);
};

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

const discovery = declareDiscovery({
  method: "GET",
  query: {
    from: { description: "ISO 4217 currency code to convert from.", example: "USD" },
    to: { description: "ISO 4217 currency code to convert to.", example: "CRC" },
  },
  output: {
    type: "json",
    example: { from: "USD", to: "CRC", rate: "512.34", amount: "512.34" },
  },
});

const discoveryFor = (from: string, to: string) => ({
  bazaar: {
    ...discovery.bazaar,
    info: {
      ...discovery.bazaar.info,
      input: {
        ...discovery.bazaar.info.input,
        queryParams: { from: from.toUpperCase(), to: to.toUpperCase() },
      },
    },
  },
});

const extensionResponsesHeader = "EXTENSION-RESPONSES";

/**
 * Starts the deterministic FX seller. The kit currently emits challenges
 * without an extension option, so the wrapper adds the declared Bazaar block
 * to the encoded PAYMENT-REQUIRED value and leaves every payment field intact.
 */
export const startSeller = async (config: SellerConfig = {}): Promise<Seller> => {
  const [honoModule, nodeServer, kit, honoAdapter] = await Promise.all([
    importInstalled("hono"),
    importInstalled("@hono/node-server"),
    importInstalled("x402-stellar-kit"),
    importInstalled("x402-stellar-kit/server/hono"),
  ]);
  const baseUrl = resolveBaseUrl(config);
  const app = new honoModule.Hono();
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
  const paymentFor = (resourceUrl: string) => honoAdapter.x402Hono({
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
  });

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
    const payment = paymentFor(resourceUrl);
    const response = await payment(context, next);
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
      extensions: { ...(challenge.extensions ?? {}), ...discoveryFor(from, to) },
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
  const server = nodeServer.serve({ fetch: app.fetch, hostname: "127.0.0.1", port });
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
