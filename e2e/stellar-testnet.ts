import { createRequire } from "node:module";
import { dirname, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { readFileSync } from "node:fs";

const e2eDirectory = dirname(fileURLToPath(import.meta.url));
const facilitatorDirectory = resolve(e2eDirectory, "..", "facilitator");
const kitDirectory = resolve(facilitatorDirectory, "node_modules", "x402-stellar-kit");

type StellarDependencies = {
  kit: any;
  stellar: any;
};

/**
 * E2E scripts deliberately load their chain dependencies from the facilitator
 * installation. The upstream harness runs this directory without its own
 * package manifest, so ordinary bare imports would otherwise resolve from the
 * wrong project (or fail altogether).
 */
export const loadStellarDependencies = async (): Promise<StellarDependencies> => {
  const packageMetadata = JSON.parse(
    readFileSync(resolve(kitDirectory, "package.json"), "utf8"),
  ) as { main?: unknown };
  if (typeof packageMetadata.main !== "string" || !packageMetadata.main.startsWith("./")) {
    throw new Error("x402-stellar-kit has no safe package main entry");
  }
  const kitPath = resolve(kitDirectory, packageMetadata.main);
  if (!kitPath.startsWith(`${kitDirectory}${sep}`)) {
    throw new Error("x402-stellar-kit main entry escapes its package directory");
  }
  // Resolve stellar-base from the kit itself: package managers may nest this
  // transitive dependency instead of hoisting it beside facilitator/package.json.
  const stellarPath = createRequire(kitPath).resolve("@stellar/stellar-base");
  const [kit, stellar] = await Promise.all([
    import(pathToFileURL(kitPath).href),
    import(pathToFileURL(stellarPath).href),
  ]);
  return { kit, stellar };
};

export const isPositiveStellarAmount = (amount: string): boolean =>
  /^(?:0|[1-9]\d*)(?:\.\d{1,7})?$/.test(amount) && Number(amount) > 0;

export const horizonAccount = async (horizonUrl: string, address: string): Promise<any | undefined> => {
  const response = await fetch(
    new URL(`accounts/${encodeURIComponent(address)}`, withTrailingSlash(horizonUrl)),
    { redirect: "error" },
  );
  if (response.status === 404) return undefined;
  if (!response.ok) throw new Error(`Horizon account lookup returned HTTP ${response.status}`);
  return (await response.json()) as any;
};

export const hasUsdcTrustline = (account: any, network: any): boolean =>
  (account?.balances ?? []).some(
    (balance: any) =>
      balance.asset_code === "USDC" && balance.asset_issuer === network.usdcIssuer,
  );

export const usdcBalance = (account: any, network: any): string =>
  String(
    (account?.balances ?? []).find(
      (balance: any) =>
        balance.asset_code === "USDC" && balance.asset_issuer === network.usdcIssuer,
    )?.balance ?? "0",
  );

export const withTrailingSlash = (value: string): URL => {
  const url = new URL(value);
  url.pathname = `${url.pathname.replace(/\/+$/, "")}/`;
  return url;
};

export const submitClassicTransaction = async (
  transaction: any,
  horizonUrl: string,
): Promise<string> => {
  const response = await fetch(new URL("transactions", withTrailingSlash(horizonUrl)), {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ tx: transaction.toXDR() }),
    redirect: "error",
  });
  if (!response.ok) {
    throw new Error(`Horizon transaction submission returned HTTP ${response.status}`);
  }
  const body = (await response.json()) as any;
  if (typeof body.hash !== "string" || !/^[0-9a-f]{64}$/iu.test(body.hash)) {
    throw new Error("Horizon transaction submission returned no transaction hash");
  }
  return body.hash;
};
