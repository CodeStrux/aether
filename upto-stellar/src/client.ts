import { randomBytes } from "node:crypto";

// Direct SDK use is intentional: allowance mode needs RPC/XDR auth-entry construction that
// x402-stellar-kit does not export, while the exact pin keeps this money-path surface auditable.
import {
  Account,
  Address,
  BASE_FEE,
  Contract,
  Keypair,
  Networks,
  Operation,
  StrKey,
  TransactionBuilder,
  authorizeEntry,
  nativeToScVal,
  xdr,
  type SigningCallback,
} from "@stellar/stellar-sdk";

import type {
  StellarNetwork,
  UptoPaymentPayload,
  UptoPaymentRequirements,
} from "./types.js";

export const DEFAULT_ESTIMATED_LEDGER_SECONDS = 5;
export const SPONSORED_SOURCE = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";

const MAX_U32 = 0xffff_ffff;
const MAX_I128 = (1n << 127n) - 1n;
const MIN_I64 = -(1n << 63n);
const MAX_I64 = (1n << 63n) - 1n;

export class UptoClientError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UptoClientError";
  }
}

export type UptoAuthorizationIntent = Readonly<{
  requirements: UptoPaymentRequirements;
  supported: Readonly<{ spender: string; signers: readonly string[] }>;
  payer: string;
  signer: Keypair | SigningCallback;
  currentLedger: number;
  nowSeconds?: number;
  estimatedLedgerSeconds?: number;
  nonce?: bigint;
  resource?: Readonly<Record<string, unknown>>;
  extensions?: Readonly<Record<string, unknown>>;
}>;

function networkPassphrase(network: StellarNetwork): string {
  if (network === "stellar:testnet") return Networks.TESTNET;
  if (network === "stellar:pubnet") return Networks.PUBLIC;
  throw new UptoClientError("Unsupported Stellar network");
}

function safeUnix(value: number, field: string): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new UptoClientError(`${field} must be a non-negative Unix second`);
  }
}

function parseMaximum(value: string): bigint {
  if (!/^[1-9]\d*$/u.test(value)) {
    throw new UptoClientError("MAX must be a positive decimal integer");
  }
  const maximum = BigInt(value);
  if (maximum > MAX_I128) throw new UptoClientError("MAX exceeds signed i128");
  return maximum;
}

function selectedNonce(value: bigint | undefined): bigint {
  const nonce = value ?? randomBytes(8).readBigInt64BE();
  if (nonce < MIN_I64 || nonce > MAX_I64) {
    throw new UptoClientError("Authorization nonce exceeds signed i64");
  }
  return nonce;
}

function validateRequirements(
  requirements: UptoPaymentRequirements,
  supported: UptoAuthorizationIntent["supported"],
  payer: string,
  signer: Keypair | SigningCallback,
  nowSeconds: number,
): bigint {
  if (requirements.scheme !== "upto") throw new UptoClientError("Scheme must be upto");
  networkPassphrase(requirements.network);
  if (!StrKey.isValidContract(requirements.asset)) {
    throw new UptoClientError("Asset must be a Stellar contract address");
  }
  if (!StrKey.isValidEd25519PublicKey(payer)) {
    throw new UptoClientError("Payer must be a Stellar G-account");
  }
  if (!StrKey.isValidEd25519PublicKey(requirements.payTo)) {
    throw new UptoClientError("Recipient must be a Stellar G-account");
  }
  if (
    requirements.extra?.areFeesSponsored !== true ||
    requirements.extra.upto?.mode !== "allowance"
  ) throw new UptoClientError("Allowance mode requires fee sponsorship");
  if (!StrKey.isValidEd25519PublicKey(requirements.extra.upto.spender)) {
    throw new UptoClientError("Spender must be a Stellar G-account");
  }
  if (
    !StrKey.isValidEd25519PublicKey(supported.spender) ||
    supported.spender !== requirements.extra.upto.spender ||
    !Array.isArray(supported.signers) ||
    !supported.signers.includes(supported.spender) ||
    supported.signers.some((address) => !StrKey.isValidEd25519PublicKey(address))
  ) {
    throw new UptoClientError("Spender does not match the authenticated /supported response");
  }
  if (signer instanceof Keypair && signer.publicKey() !== payer) {
    throw new UptoClientError("Signer does not control the payer address");
  }
  if (!Number.isSafeInteger(requirements.maxTimeoutSeconds) || requirements.maxTimeoutSeconds < 1) {
    throw new UptoClientError("maxTimeoutSeconds must be a positive integer");
  }
  const { validAfter, deadline } = requirements.extra.upto;
  safeUnix(validAfter, "validAfter");
  safeUnix(deadline, "deadline");
  safeUnix(nowSeconds, "nowSeconds");
  if (deadline <= validAfter) throw new UptoClientError("deadline must follow validAfter");
  if (deadline <= nowSeconds) throw new UptoClientError("deadline has passed");
  if (deadline - validAfter > requirements.maxTimeoutSeconds) {
    throw new UptoClientError("Authorization window exceeds maxTimeoutSeconds");
  }
  return parseMaximum(requirements.amount);
}

/** Build the client-owned signed approval artifact carried by x402 PaymentPayload. */
export async function buildUptoAuthorization(
  intent: UptoAuthorizationIntent,
): Promise<UptoPaymentPayload> {
  const nowSeconds = intent.nowSeconds ?? Math.floor(Date.now() / 1_000);
  const maximum = validateRequirements(
    intent.requirements,
    intent.supported,
    intent.payer,
    intent.signer,
    nowSeconds,
  );
  if (
    !Number.isSafeInteger(intent.currentLedger) ||
    intent.currentLedger < 0 ||
    intent.currentLedger > MAX_U32
  ) throw new UptoClientError("currentLedger must fit u32");

  const estimatedLedgerSeconds = intent.estimatedLedgerSeconds ?? DEFAULT_ESTIMATED_LEDGER_SECONDS;
  if (!Number.isFinite(estimatedLedgerSeconds) || estimatedLedgerSeconds <= 0) {
    throw new UptoClientError("estimatedLedgerSeconds must be positive");
  }
  const ledgerTimeout = Math.ceil(
    (intent.requirements.extra.upto.deadline - nowSeconds) / estimatedLedgerSeconds,
  );
  const expirationLedger = intent.currentLedger + ledgerTimeout;
  if (!Number.isSafeInteger(expirationLedger) || expirationLedger > MAX_U32) {
    throw new UptoClientError("Authorization expiration exceeds u32");
  }

  const unsignedOperation = new Contract(intent.requirements.asset).call(
    "approve",
    Address.fromString(intent.payer).toScVal(),
    Address.fromString(intent.requirements.extra.upto.spender).toScVal(),
    nativeToScVal(maximum, { type: "i128" }),
    nativeToScVal(expirationLedger, { type: "u32" }),
  );
  const hostFunction = unsignedOperation.body().invokeHostFunctionOp().hostFunction();
  const invocation = hostFunction.invokeContract();
  const unsignedEntry = new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(
      new xdr.SorobanAddressCredentials({
        address: Address.fromString(intent.payer).toScAddress(),
        nonce: xdr.Int64.fromString(selectedNonce(intent.nonce).toString()),
        signatureExpirationLedger: 0,
        signature: xdr.ScVal.scvVec([]),
      }),
    ),
    rootInvocation: new xdr.SorobanAuthorizedInvocation({
      function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
        xdr.InvokeContractArgs.fromXDR(invocation.toXDR()),
      ),
      subInvocations: [],
    }),
  });
  const operationWithUnsignedEntry = Operation.invokeHostFunction({
    func: hostFunction,
    auth: [unsignedEntry],
  });
  const normalizedEntry = Operation.fromXDRObject(operationWithUnsignedEntry).auth?.[0];
  if (!normalizedEntry) throw new UptoClientError("Could not construct authorization entry");
  const signedEntry = await authorizeEntry(
    normalizedEntry,
    intent.signer,
    expirationLedger,
    networkPassphrase(intent.requirements.network),
  );
  const operation = Operation.invokeHostFunction({ func: hostFunction, auth: [signedEntry] });
  const transaction = new TransactionBuilder(new Account(SPONSORED_SOURCE, "0"), {
    fee: BASE_FEE,
    networkPassphrase: networkPassphrase(intent.requirements.network),
  })
    .addOperation(operation)
    .setTimebounds(0, intent.requirements.extra.upto.deadline)
    .build();

  return {
    x402Version: 2,
    ...(intent.resource === undefined ? {} : { resource: intent.resource }),
    accepted: intent.requirements,
    payload: { transaction: transaction.toXDR() },
    ...(intent.extensions === undefined ? {} : { extensions: intent.extensions }),
  };
}
