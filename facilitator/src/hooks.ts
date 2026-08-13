import { paymentIntentFromRequirement, verifyStellarBinding } from "x402-stellar-kit";
import { Address, TransactionBuilder } from "@stellar/stellar-sdk";
import { bindingReason, REASON, type RejectionReason } from "./reasons.js";

/** Minimal structural types keep this defensive layer independent of a server framework. */
export type VerifyResponse = {
  isValid: boolean;
  payer?: string;
  invalidReason?: string;
  invalidMessage?: string;
};

export type SettleFailure = {
  success: false;
  network: string;
  transaction: string;
  payer?: string;
  errorReason: string;
};

export type KitBindingMode = "off" | "observe" | "enforce";

export interface BindingHookDependencies {
  mode: KitBindingMode;
  derivePayer(transaction: string): string;
  paymentIntent(requirements: Record<string, unknown>, resourceUrl: string): unknown;
  readHorizonRoot(): Promise<{ history_latest_ledger: number; core_latest_ledger: number }>;
  readRpcLatestLedger(): Promise<number>;
  verifyBinding(transaction: string, intent: unknown, payer: string, policy: { currentLedger: number }): void;
  logger?: (event: { event: "kit_divergence"; reason: string }) => void;
  normalizeBindingError?: (error: unknown) => string;
}

export interface KitBindingOptions {
  mode: KitBindingMode;
  horizonUrl: string;
  rpcUrl: string;
  logger?: BindingHookDependencies["logger"];
  fetchLike?: typeof fetch;
}

/** Production defaults; the individual operations remain injectable for unit tests. */
export function createKitBindingDependencies(options: KitBindingOptions): BindingHookDependencies {
  const fetchLike = options.fetchLike ?? fetch;
  return {
    mode: options.mode,
    logger: options.logger,
    derivePayer: (transaction) => payerFromAuthorization(transaction),
    paymentIntent: (requirements, resourceUrl) =>
      paymentIntentFromRequirement(requirements as Parameters<typeof paymentIntentFromRequirement>[0], resourceUrl),
    readHorizonRoot: async () => {
      const base = options.horizonUrl.endsWith("/") ? options.horizonUrl : `${options.horizonUrl}/`;
      const response = await fetchLike(new URL("", base), {
        redirect: "error",
        signal: AbortSignal.timeout(10_000),
      });
      if (!response.ok) throw new Error("horizon root unavailable");
      return (await response.json()) as { history_latest_ledger: number; core_latest_ledger: number };
    },
    readRpcLatestLedger: async () => {
      const response = await fetchLike(options.rpcUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: "kit-binding", method: "getLatestLedger" }),
        redirect: "error",
        signal: AbortSignal.timeout(10_000),
      });
      if (!response.ok) throw new Error("rpc latest ledger unavailable");
      const body = (await response.json()) as { result?: { sequence?: unknown } };
      if (typeof body.result?.sequence !== "number") throw new Error("rpc latest ledger malformed");
      return body.result.sequence;
    },
    verifyBinding: verifyStellarBinding,
  };
}

type Payload = Record<string, unknown>;
type Requirements = Record<string, unknown>;

const MAX_LEDGER_DISAGREEMENT = 20;

const transactionOf = (payload: Payload): string => {
  const candidate = (payload.payload as Record<string, unknown> | undefined)?.transaction;
  if (typeof candidate !== "string") throw new Error("transaction");
  return candidate;
};

const resourceUrlOf = (payload: Payload): string => {
  const url = (payload.resource as Record<string, unknown> | undefined)?.url;
  if (typeof url !== "string") throw new Error("resource_url");
  return url;
};

const bindingField = (error: unknown, normalizer?: (error: unknown) => string): string => {
  if (normalizer) return normalizer(error);
  const message = error instanceof Error ? error.message : String(error);
  const known = message.match(
    /(?:transaction\s+)?(network|asset|method|arguments|from|to|payee|amount|timeout|resource(?:[_ ]url)?|authorization(?:\s+\w+)?|sponsored source|operation count|envelope signatures|current ledger)/i,
  )?.[1];
  return (known ?? "unknown")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_|_$/g, "");
};

const enforcedBindingReason = (
  field: string,
  transaction?: string,
  currentLedger?: number,
): RejectionReason => {
  if (field === "authorization_expiration" && transaction && currentLedger !== undefined) {
    try {
      const decoded = TransactionBuilder.fromXDR(transaction, "Test SDF Network ; September 2015");
      if ("operations" in decoded) {
        const operation = decoded.operations[0] as {
          auth?: Array<{ credentials(): { address(): { signatureExpirationLedger(): number } } }>;
        } | undefined;
        const expiration = operation?.auth?.[0]?.credentials().address().signatureExpirationLedger();
        if (typeof expiration === "number" && expiration < currentLedger) {
          return REASON.INVALID_EXACT_STELLAR_EXPIRED_AUTH;
        }
      }
    } catch {
      // The binding validator remains authoritative for malformed XDR.
    }
  }
  return bindingReason(field);
};

function payerFromAuthorization(transaction: string): string {
  // The network is deliberately tried only across the two concrete networks
  // this engine accepts. Binding later pins the actual requirement network.
  for (const passphrase of ["Test SDF Network ; September 2015", "Public Global Stellar Network ; September 2015"]) {
    try {
      const decoded = TransactionBuilder.fromXDR(transaction, passphrase);
      if (!("operations" in decoded)) continue;
      const operation = decoded.operations[0] as {
        auth?: Array<{ credentials(): { address(): { address(): unknown } } }>;
      } | undefined;
      const credentials = operation?.auth?.[0]?.credentials().address();
      if (credentials) return Address.fromScAddress(credentials.address() as never).toString();
    } catch {
      // Try the other concrete Stellar passphrase, then make this a binding failure.
    }
  }
  throw new Error("authorization signer");
}

type BindingResult = { payer: string } | { failure: RejectionReason; payer?: string };

async function checkBinding(
  payload: Payload,
  requirements: Requirements,
  deps: BindingHookDependencies,
): Promise<BindingResult> {
  if (deps.mode === "off") return { payer: "" };
  let transaction: string;
  let payer: string | undefined;
  try {
    transaction = transactionOf(payload);
    payer = deps.derivePayer(transaction);
  } catch (error) {
    const field = bindingField(error, deps.normalizeBindingError);
    if (deps.mode === "observe") {
      deps.logger?.({ event: "kit_divergence", reason: field });
      return { payer: payer ?? "" };
    }
    return { failure: enforcedBindingReason(field), payer };
  }

  let rpcLedger: number;
  let trustedLedger: number;
  try {
    const [root, rpc] = await Promise.all([
      deps.readHorizonRoot(),
      deps.readRpcLatestLedger(),
    ]);
    rpcLedger = rpc;
    if (
      !Number.isInteger(root.history_latest_ledger) ||
      !Number.isInteger(root.core_latest_ledger) ||
      !Number.isInteger(rpcLedger) ||
      Math.abs(root.history_latest_ledger - root.core_latest_ledger) > MAX_LEDGER_DISAGREEMENT ||
      Math.abs(root.history_latest_ledger - rpcLedger) > MAX_LEDGER_DISAGREEMENT ||
      Math.abs(root.core_latest_ledger - rpcLedger) > MAX_LEDGER_DISAGREEMENT
    ) {
      return { failure: REASON.INVALID_NETWORK, payer };
    }
    trustedLedger = Math.max(root.history_latest_ledger, root.core_latest_ledger);
  } catch {
    // Ledger-source failure/disagreement is infrastructure, not an observed
    // transaction drift. Never convert it into an approval in observe mode.
    return { failure: REASON.INVALID_NETWORK, payer };
  }

  try {
    const intent = deps.paymentIntent(requirements, resourceUrlOf(payload));
    deps.verifyBinding(transaction, intent, payer, { currentLedger: trustedLedger });
    return { payer };
  } catch (error) {
    const field = bindingField(error, deps.normalizeBindingError);
    if (deps.mode === "observe") {
      deps.logger?.({ event: "kit_divergence", reason: field });
      return { payer: payer ?? "" };
    }
    return { failure: enforcedBindingReason(field, transaction, trustedLedger), payer };
  }
}

/**
 * Calls the canonical upstream verifier first. A kit result may only reject a
 * successful upstream verdict; it can never turn an upstream rejection into a pass.
 */
export async function verifyWithBinding(
  upstreamVerify: () => Promise<VerifyResponse>,
  payload: Payload,
  requirements: Requirements,
  deps: BindingHookDependencies,
): Promise<VerifyResponse> {
  const upstream = await upstreamVerify();
  if (!upstream.isValid || deps.mode === "off") return upstream;

  const binding = await checkBinding(payload, requirements, deps);
  if ("failure" in binding) {
    return { isValid: false, payer: upstream.payer ?? binding.payer, invalidReason: binding.failure };
  }
  return upstream;
}

/** Runs the independent pre-settlement binding check and returns an x402 failure, never throws. */
export async function bindingFailureForSettle(
  payload: Payload,
  requirements: Requirements,
  deps: BindingHookDependencies,
): Promise<SettleFailure | undefined> {
  if (deps.mode === "off") return undefined;
  const binding = await checkBinding(payload, requirements, deps);
  if (!("failure" in binding)) return undefined;
  return {
    success: false,
    network: typeof requirements.network === "string" ? requirements.network : "",
    transaction: "",
    payer: binding.payer,
    errorReason: binding.failure,
  };
}
