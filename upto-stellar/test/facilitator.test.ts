import {
  Account,
  Address,
  BASE_FEE,
  Contract,
  Keypair,
  Networks,
  Operation,
  StrKey,
  Transaction,
  TransactionBuilder,
  nativeToScVal,
  xdr,
} from "@stellar/stellar-sdk";
import { describe, expect, it, vi } from "vitest";

import { buildUptoAuthorization, SPONSORED_SOURCE } from "../src/client.js";
import { UptoStellarFacilitator } from "../src/facilitator.js";
import type {
  UptoHorizon,
  UptoPaymentPayload,
  UptoPaymentRequirements,
  UptoRpc,
  UptoSigner,
} from "../src/types.js";

const payer = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 21));
const spenderKeypair = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 22));
const payTo = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 23));
const other = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 24));
const asset = StrKey.encodeContract(Buffer.alloc(32, 25));
const nowSeconds = 1_786_500_000;
const currentLedger = 10_000;
const requirements: UptoPaymentRequirements = {
  scheme: "upto",
  network: "stellar:testnet",
  amount: "100",
  asset,
  payTo: payTo.publicKey(),
  maxTimeoutSeconds: 60,
  extra: {
    areFeesSponsored: true,
    upto: {
      mode: "allowance",
      spender: spenderKeypair.publicKey(),
      validAfter: nowSeconds,
      deadline: nowSeconds + 60,
    },
  },
};

const spender: UptoSigner = {
  address: spenderKeypair.publicKey(),
  signTransaction: async (transaction) => ({ signedTxXdr: transaction }),
};

const successfulSimulation = {
  transactionData: { build: () => undefined },
  minResourceFee: "100",
  events: [],
} as never;

function dependencies(overrides: {
  allowance?: bigint;
  payerPosition?: { trustline: boolean; available: bigint; receivingCapacity: bigint };
  recipientPosition?: { trustline: boolean; available: bigint; receivingCapacity: bigint };
  simulation?: unknown;
} = {}) {
  const rpc: UptoRpc & { allowance: ReturnType<typeof vi.fn> } = {
    getLatestLedger: vi.fn(async () => ({ sequence: currentLedger })),
    getAccount: vi.fn(async () => new Account(spender.address, "1")),
    simulateTransaction: vi.fn(async () => (overrides.simulation ?? successfulSimulation) as never),
    sendTransaction: vi.fn(async () => ({ status: "PENDING", hash: "a".repeat(64) })),
    getTransaction: vi.fn(async () => ({ status: "SUCCESS" })),
    allowance: vi.fn(async () => overrides.allowance ?? 0n),
  };
  const horizon: UptoHorizon = {
    latestLedger: vi.fn(async () => currentLedger),
    assetPosition: vi.fn(async (address) => address === payer.publicKey()
      ? overrides.payerPosition ?? { trustline: true, available: 100n, receivingCapacity: 1_000n }
      : overrides.recipientPosition ?? { trustline: true, available: 0n, receivingCapacity: 1_000n }),
  };
  return { rpc, horizon };
}

async function validPayload(): Promise<UptoPaymentPayload> {
  return buildUptoAuthorization({
    requirements,
    supported: { spender: spender.address, signers: [spender.address] },
    payer: payer.publicKey(),
    signer: payer,
    currentLedger,
    nowSeconds,
    nonce: 99n,
  });
}

function rebuildWithInvocation(
  payload: UptoPaymentPayload,
  functionName: string,
  args: xdr.ScVal[],
): UptoPaymentPayload {
  const decoded = TransactionBuilder.fromXDR(payload.payload.transaction, Networks.TESTNET);
  if (!(decoded instanceof Transaction)) throw new Error("expected transaction");
  const original = decoded.operations[0];
  if (original.type !== "invokeHostFunction") throw new Error("expected host function");
  const call = new Contract(asset).call(functionName, ...args);
  const func = call.body().invokeHostFunctionOp().hostFunction();
  const operation = Operation.invokeHostFunction({ func, auth: original.auth });
  const rebuilt = new TransactionBuilder(new Account(SPONSORED_SOURCE, "0"), {
    fee: BASE_FEE,
    networkPassphrase: Networks.TESTNET,
  }).addOperation(operation).setTimebounds(0, requirements.extra.upto.deadline).build();
  return { ...payload, payload: { transaction: rebuilt.toXDR() } };
}

function invocationArgs(payload: UptoPaymentPayload): xdr.ScVal[] {
  const decoded = TransactionBuilder.fromXDR(payload.payload.transaction, Networks.TESTNET);
  if (!(decoded instanceof Transaction)) throw new Error("expected transaction");
  const operation = decoded.operations[0];
  if (operation.type !== "invokeHostFunction") throw new Error("expected host function");
  return [...operation.func.invokeContract().args()];
}

function selectedFacilitator(overrides = {}) {
  const { rpc, horizon } = dependencies(overrides);
  return {
    rpc,
    horizon,
    facilitator: new UptoStellarFacilitator({
      network: "stellar:testnet",
      spender,
      rpc,
      horizon,
      nowSeconds: () => nowSeconds,
      observeSubmission: async (_callbacks, operation) => operation(),
    }),
  };
}

describe("UptoStellarFacilitator structural verification", () => {
  it("accepts the canonical signed MAX approval", async () => {
    const { facilitator } = selectedFacilitator();
    await expect(facilitator.verify(await validPayload(), requirements)).resolves.toEqual({
      isValid: true,
      payer: payer.publicKey(),
    });
  });

  it("rejects the wrong function and argument count", async () => {
    const payment = await validPayload();
    const args = invocationArgs(payment);
    const { facilitator } = selectedFacilitator();
    await expect(facilitator.verify(
      rebuildWithInvocation(payment, "transfer", args),
      requirements,
    )).resolves.toMatchObject({
      isValid: false,
      invalidReason: "invalid_upto_stellar_payload_wrong_function_name",
    });
    await expect(facilitator.verify(
      rebuildWithInvocation(payment, "approve", args.slice(0, 3)),
      requirements,
    )).resolves.toMatchObject({
      isValid: false,
      invalidReason: "invalid_upto_stellar_payload_wrong_function_name",
    });
  });

  it.each([
    [0, nativeToScVal(payer.publicKey(), { type: "string" })],
    [1, nativeToScVal(spender.address, { type: "string" })],
    [2, nativeToScVal(100n, { type: "u128" })],
    [3, nativeToScVal(10_012n, { type: "u64" })],
  ])("pins ScVal switch for argument %i", async (index, replacement) => {
    const payment = await validPayload();
    const args = invocationArgs(payment);
    args[index] = replacement;
    const { facilitator } = selectedFacilitator();
    await expect(facilitator.verify(
      rebuildWithInvocation(payment, "approve", args),
      requirements,
    )).resolves.toMatchObject({
      isValid: false,
      invalidReason: "invalid_upto_stellar_payload_wrong_argument_type",
    });
  });

  it("rejects signed spender, MAX, and expiration drift from accepted requirements", async () => {
    const payment = await validPayload();
    const { facilitator } = selectedFacilitator();
    const mismatchedSpender: UptoPaymentRequirements = {
      ...requirements,
      extra: {
        ...requirements.extra,
        upto: { ...requirements.extra.upto, spender: other.publicKey() },
      },
    };
    await expect(facilitator.verify(
      { ...payment, accepted: mismatchedSpender },
      mismatchedSpender,
    )).resolves.toMatchObject({ invalidReason: "invalid_upto_stellar_payload_wrong_spender" });

    const mismatchedMaximum = { ...requirements, amount: "101" };
    await expect(facilitator.verify(
      { ...payment, accepted: mismatchedMaximum },
      mismatchedMaximum,
    )).resolves.toMatchObject({ invalidReason: "invalid_upto_stellar_payload_wrong_amount" });

    const args = invocationArgs(payment);
    args[3] = nativeToScVal(10_011, { type: "u32" });
    await expect(facilitator.verify(
      rebuildWithInvocation(payment, "approve", args),
      requirements,
    )).resolves.toMatchObject({
      invalidReason: "invalid_upto_stellar_payload_wrong_expiration_ledger",
    });
  });

  it("rejects an invalid payer signature", async () => {
    const payment = await validPayload();
    const decoded = TransactionBuilder.fromXDR(payment.payload.transaction, Networks.TESTNET);
    if (!(decoded instanceof Transaction)) throw new Error("expected transaction");
    const operation = decoded.operations[0];
    if (operation.type !== "invokeHostFunction") throw new Error("expected host function");
    const entry = operation.auth![0];
    entry.credentials().address().signature(xdr.ScVal.scvVec([]));
    const rebuilt = new TransactionBuilder(new Account(SPONSORED_SOURCE, "0"), {
      fee: BASE_FEE,
      networkPassphrase: Networks.TESTNET,
    }).addOperation(Operation.invokeHostFunction({ func: operation.func, auth: [entry] }))
      .setTimebounds(0, requirements.extra.upto.deadline).build();
    const { facilitator } = selectedFacilitator();
    await expect(facilitator.verify(
      { ...payment, payload: { transaction: rebuilt.toXDR() } },
      requirements,
    )).resolves.toMatchObject({
      invalidReason: "invalid_upto_stellar_payload_missing_payer_signature",
    });
  });

  it.each([
    ["asset", { ...requirements, asset: "not-a-contract" }],
    ["payTo", { ...requirements, payTo: "not-an-account" }],
    ["spender", {
      ...requirements,
      extra: { ...requirements.extra, upto: { ...requirements.extra.upto, spender: "not-an-account" } },
    }],
    ["unknown extra", { ...requirements, extra: { ...requirements.extra, unconsumed: true } }],
  ])("rejects malformed or unconsumed requirements %s", async (_label, selected) => {
    const { facilitator } = selectedFacilitator();
    await expect(facilitator.verify(
      { ...(await validPayload()), accepted: selected },
      selected,
    )).resolves.toMatchObject({
      isValid: false,
      invalidReason: "invalid_payment_requirements",
    });
  });
});

describe("UptoStellarFacilitator phase and live-state verification", () => {
  it("settle verifies the signature against signed MAX while requirements carry actual", async () => {
    const { facilitator } = selectedFacilitator();
    await expect(facilitator.verify(await validPayload(), { ...requirements, amount: "37" }, {
      phase: "settle",
    })).resolves.toEqual({ isValid: true, payer: payer.publicKey() });
  });

  it("rejects actual above signed MAX before simulation", async () => {
    const { facilitator, rpc } = selectedFacilitator();
    await expect(facilitator.verify(await validPayload(), { ...requirements, amount: "150" }, {
      phase: "settle",
    })).resolves.toMatchObject({
      invalidReason: "invalid_upto_stellar_payload_settlement_exceeds_amount",
    });
    expect(rpc.simulateTransaction).not.toHaveBeenCalled();
  });

  it("rejects non-canonical settlement amount strings", async () => {
    const { facilitator } = selectedFacilitator();
    await expect(facilitator.verify(await validPayload(), { ...requirements, amount: "037" }, {
      phase: "settle",
    })).resolves.toMatchObject({
      isValid: false,
      invalidReason: "invalid_payment_requirements",
    });
  });

  it.each([
    ["prior allowance", { allowance: 1n }, "invalid_upto_stellar_prior_allowance"],
    [
      "payer trustline",
      { payerPosition: { trustline: false, available: 100n, receivingCapacity: 0n } },
      "invalid_upto_stellar_payer_trustline_missing",
    ],
    [
      "recipient trustline",
      { recipientPosition: { trustline: false, available: 0n, receivingCapacity: 0n } },
      "invalid_upto_stellar_recipient_trustline_missing",
    ],
    [
      "payer balance",
      { payerPosition: { trustline: true, available: 99n, receivingCapacity: 1_000n } },
      "insufficient_funds",
    ],
    ["simulation", { simulation: { error: "failed" } }, "invalid_upto_stellar_payload_simulation_failed"],
  ])("rejects invalid live %s", async (_label, overrides, invalidReason) => {
    const { facilitator } = selectedFacilitator(overrides);
    await expect(facilitator.verify(await validPayload(), requirements)).resolves.toMatchObject({
      isValid: false,
      invalidReason,
    });
  });

  it("requires an approved retry allowance to remain exactly MAX", async () => {
    const { facilitator } = selectedFacilitator({ allowance: 99n });
    await expect(facilitator.verify(await validPayload(), { ...requirements, amount: "37" }, {
      phase: "settle",
      approved: true,
    })).resolves.toMatchObject({
      invalidReason: "invalid_upto_stellar_approved_allowance_mismatch",
    });
  });

  it("fails closed when RPC and Horizon heads drift by more than two ledgers", async () => {
    const { facilitator, horizon } = selectedFacilitator();
    vi.mocked(horizon.latestLedger).mockResolvedValue(currentLedger - 3);

    await expect(facilitator.verify(await validPayload(), requirements)).resolves.toMatchObject({
      isValid: false,
      invalidReason: "invalid_network",
    });
  });
});
