import {
  Account,
  Address,
  FeeBumpTransaction,
  Keypair,
  Networks,
  Transaction,
  TransactionBuilder,
  nativeToScVal,
  scValToNative,
  xdr,
} from "@stellar/stellar-sdk";
import { describe, expect, it, vi } from "vitest";

import { buildUptoAuthorization } from "../src/client.js";
import { UptoStellarFacilitator, transferSimulationReason } from "../src/facilitator.js";
import type {
  UptoPaymentPayload,
  UptoPaymentRequirements,
  UptoRpc,
  UptoSettlementContext,
  UptoSigner,
  UptoSubmissionEvidence,
} from "../src/types.js";

const payer = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 31));
const spenderKeypair = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 32));
const feeKeypair = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 33));
const recipient = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 34));
const asset = Address.contract(Buffer.alloc(32, 35)).toString();
const nowSeconds = 1_786_500_000;
const currentLedger = 20_000;

const maximumRequirements: UptoPaymentRequirements = {
  scheme: "upto",
  network: "stellar:testnet",
  amount: "100",
  asset,
  payTo: recipient.publicKey(),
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

function signer(keypair: Keypair): UptoSigner {
  return {
    address: keypair.publicKey(),
    signTransaction: async (transactionXdr, options) => {
      const transaction = TransactionBuilder.fromXDR(transactionXdr, options.networkPassphrase);
      transaction.sign(keypair);
      return { signedTxXdr: transaction.toXDR() };
    },
  };
}

async function payload(): Promise<UptoPaymentPayload> {
  return buildUptoAuthorization({
    requirements: maximumRequirements,
    supported: { spender: spenderKeypair.publicKey(), signers: [spenderKeypair.publicKey()] },
    payer: payer.publicKey(),
    signer: payer,
    currentLedger,
    nowSeconds,
    nonce: 901n,
  });
}

function functionName(transaction: Transaction | FeeBumpTransaction): string {
  const inner = transaction instanceof FeeBumpTransaction
    ? transaction.innerTransaction
    : transaction;
  const operation = inner.operations[0];
  if (operation.type !== "invokeHostFunction") throw new Error("expected invokeHostFunction");
  return operation.func.invokeContract().functionName().toString();
}

function transferEvent(overrides: {
  from?: string;
  to?: string;
  amount?: bigint;
  asset?: string | null;
  symbol?: string;
  sep0011?: xdr.ScVal;
} = {}): xdr.DiagnosticEvent {
  const selectedAsset = overrides.asset === undefined ? asset : overrides.asset;
  const contractId = selectedAsset === null
    ? null
    : Address.fromString(selectedAsset).toScAddress().contractId();
  return new xdr.DiagnosticEvent({
    inSuccessfulContractCall: true,
    event: new xdr.ContractEvent({
      ext: new xdr.ExtensionPoint(0),
      contractId,
      type: xdr.ContractEventType.contract(),
      body: new xdr.ContractEventBody(0, new xdr.ContractEventV0({
        topics: [
          nativeToScVal(overrides.symbol ?? "transfer", { type: "symbol" }),
          Address.fromString(overrides.from ?? payer.publicKey()).toScVal(),
          Address.fromString(overrides.to ?? recipient.publicKey()).toScVal(),
          ...(overrides.sep0011 ? [overrides.sep0011] : []),
        ],
        data: nativeToScVal(overrides.amount ?? 37n, { type: "i128" }),
      })),
    }),
  });
}

function makeHarness(options: {
  allowance?: bigint;
  feeBump?: boolean;
  transactionStatuses?: string[];
} = {}) {
  const events: string[] = [];
  const submitted: Array<Transaction | FeeBumpTransaction> = [];
  const statuses = [...(options.transactionStatuses ?? ["SUCCESS", "SUCCESS"])];
  const rpc: UptoRpc = {
    getLatestLedger: vi.fn(async () => ({ sequence: currentLedger })),
    getAccount: vi.fn(async () => new Account(spenderKeypair.publicKey(), String(submitted.length + 1))),
    simulateTransaction: vi.fn(async (transaction) => ({
      transactionData: { build: () => undefined },
      minResourceFee: "100",
      events: functionName(transaction) === "transfer_from" ? [transferEvent()] : [],
    }) as never),
    sendTransaction: vi.fn(async (transaction) => {
      submitted.push(transaction);
      events.push(`send:${functionName(transaction)}`);
      return {
        status: "PENDING",
        hash: Buffer.from(transaction.hash()).toString("hex"),
      };
    }),
    getTransaction: vi.fn(async () => {
      const status = statuses.shift() ?? "SUCCESS";
      events.push(`poll:${status}`);
      return { status };
    }),
    allowance: vi.fn(async () => options.allowance ?? 0n),
  };
  let observation = 0;
  const evidence: UptoSubmissionEvidence[] = [];
  const context: UptoSettlementContext = {
    phase: options.allowance === undefined || options.allowance === 0n ? "submitting" : "approved",
    recordSubmitted: vi.fn(async (item) => { evidence.push(item); }),
    recordApproved: vi.fn(async () => { events.push("record:approved"); }),
    recordTerminal: vi.fn(),
  };
  const facilitator = new UptoStellarFacilitator({
    network: "stellar:testnet",
    spender: signer(spenderKeypair),
    ...(options.feeBump ? { feeSigner: signer(feeKeypair) } : {}),
    rpc,
    horizon: {
      latestLedger: vi.fn(async () => currentLedger),
      assetPosition: vi.fn(async (address) => address === payer.publicKey()
        ? { trustline: true, available: 100n, receivingCapacity: 1_000n }
        : { trustline: true, available: 0n, receivingCapacity: 1_000n }),
    },
    nowSeconds: () => nowSeconds,
    assembleTransaction: (transaction) => transaction,
    pollIntervalMs: 0,
    observeSubmission: async (callbacks, operation) => {
      const marker = (++observation).toString(16).padStart(64, "0");
      await callbacks.recordSubmitted({
        hash: marker,
        source: spenderKeypair.publicKey(),
        submittedAtMs: nowSeconds * 1_000,
        expiresAtMs: (nowSeconds + 60) * 1_000,
      });
      const result = await operation();
      callbacks.recordTerminal("success");
      return result;
    },
  });
  return { facilitator, rpc, context, submitted, evidence, events };
}

describe("UptoStellarFacilitator settlement", () => {
  it("short-circuits actual zero with a required amount and no transaction", async () => {
    const harness = makeHarness();

    await expect(harness.facilitator.settle(
      await payload(),
      { ...maximumRequirements, amount: "0" },
      harness.context,
    )).resolves.toEqual({
      success: true,
      transaction: "",
      network: "stellar:testnet",
      payer: payer.publicKey(),
      amount: "0",
    });

    expect(harness.rpc.sendTransaction).not.toHaveBeenCalled();
    expect(harness.rpc.getAccount).not.toHaveBeenCalled();
    expect(harness.context.recordApproved).not.toHaveBeenCalled();
  });

  it("confirms approve, persists approved, then simulates and submits transfer_from(actual)", async () => {
    const harness = makeHarness();
    vi.mocked(harness.rpc.allowance)
      .mockResolvedValueOnce(0n)
      .mockResolvedValueOnce(100n);

    const response = await harness.facilitator.settle(
      await payload(),
      { ...maximumRequirements, amount: "37" },
      harness.context,
    );

    expect(response).toMatchObject({
      success: true,
      network: "stellar:testnet",
      payer: payer.publicKey(),
      amount: "37",
    });
    expect(response.transaction).toMatch(/^[0-9a-f]{64}$/u);
    expect(harness.events).toEqual([
      "send:approve",
      "poll:SUCCESS",
      "record:approved",
      "send:transfer_from",
      "poll:SUCCESS",
    ]);
    expect(harness.submitted.map(functionName)).toEqual(["approve", "transfer_from"]);
    const transfer = harness.submitted[1] as Transaction;
    const operation = transfer.operations[0];
    if (operation.type !== "invokeHostFunction") throw new Error("expected invokeHostFunction");
    const args = operation.func.invokeContract().args();
    expect(args.map((arg: xdr.ScVal) => scValToNative(arg))).toEqual([
      spenderKeypair.publicKey(),
      payer.publicKey(),
      recipient.publicKey(),
      37n,
    ]);
    expect(harness.evidence.map(({ stage }) => stage)).toEqual(["approval", "transfer"]);
    expect(harness.evidence[1]).toMatchObject({
      amount: "37",
      payer: payer.publicKey(),
    });
  });

  it("resumes an approved payment with transfer_from only", async () => {
    const harness = makeHarness({ allowance: 100n });

    await expect(harness.facilitator.settle(
      await payload(),
      { ...maximumRequirements, amount: "37" },
      harness.context,
    )).resolves.toMatchObject({ success: true, amount: "37" });

    expect(harness.submitted.map(functionName)).toEqual(["transfer_from"]);
    expect(harness.context.recordApproved).not.toHaveBeenCalled();
    expect(harness.evidence.map(({ stage }) => stage)).toEqual(["transfer"]);
  });

  it("fee-bump wraps and signs both facilitator-paid transactions", async () => {
    const harness = makeHarness({ feeBump: true });
    vi.mocked(harness.rpc.allowance)
      .mockResolvedValueOnce(0n)
      .mockResolvedValueOnce(100n);

    await harness.facilitator.settle(
      await payload(),
      { ...maximumRequirements, amount: "37" },
      harness.context,
    );

    expect(harness.submitted).toHaveLength(2);
    for (const transaction of harness.submitted) {
      expect(transaction).toBeInstanceOf(FeeBumpTransaction);
      expect((transaction as FeeBumpTransaction).feeSource).toBe(feeKeypair.publicKey());
      expect((transaction as FeeBumpTransaction).innerTransaction.source).toBe(spenderKeypair.publicKey());
    }
  });

  it("does not submit transfer_from when approval is confirmed failed", async () => {
    const harness = makeHarness({ transactionStatuses: ["FAILED"] });

    await expect(harness.facilitator.settle(
      await payload(),
      { ...maximumRequirements, amount: "37" },
      harness.context,
    )).resolves.toMatchObject({
      success: false,
      amount: "37",
      errorReason: "settle_upto_stellar_approval_failed",
    });

    expect(harness.submitted.map(functionName)).toEqual(["approve"]);
    expect(harness.context.recordApproved).not.toHaveBeenCalled();
  });

  it("records approved before returning a confirmed transfer failure", async () => {
    const harness = makeHarness({ transactionStatuses: ["SUCCESS", "FAILED"] });
    vi.mocked(harness.rpc.allowance)
      .mockResolvedValueOnce(0n)
      .mockResolvedValueOnce(100n);

    await expect(harness.facilitator.settle(
      await payload(),
      { ...maximumRequirements, amount: "37" },
      harness.context,
    )).resolves.toMatchObject({
      success: false,
      amount: "37",
      errorReason: "settle_upto_stellar_transfer_failed",
    });

    expect(harness.events.indexOf("record:approved")).toBeLessThan(
      harness.events.indexOf("send:transfer_from"),
    );
  });
});

describe("transfer simulation event pinning", () => {
  it("accepts exactly one matching SAC transfer event", () => {
    expect(transferSimulationReason(
      [transferEvent()],
      payer.publicKey(),
      recipient.publicKey(),
      37n,
      asset,
    )).toBeUndefined();
  });

  // Classic-asset SACs (e.g. PLAY, USDC) append the SEP-0011 asset string as a fourth
  // topic. The validator refusing that shape is exactly the bug the first live PLAY run
  // hit; this pins the real event model.
  it("accepts the classic-asset SAC transfer event with the SEP-0011 fourth topic", () => {
    expect(transferSimulationReason(
      [transferEvent({ sep0011: nativeToScVal("PLAY:GEXAMPLE", { type: "string" }) })],
      payer.publicKey(),
      recipient.publicKey(),
      37n,
      asset,
    )).toBeUndefined();
  });

  it("rejects a four-topic event whose fourth topic is not a string", () => {
    expect(transferSimulationReason(
      [transferEvent({ sep0011: nativeToScVal(1n, { type: "i128" }) })],
      payer.publicKey(),
      recipient.publicKey(),
      37n,
      asset,
    )).toBe("invalid_upto_stellar_payload_event_not_transfer");
  });

  it.each([
    [[], "invalid_upto_stellar_payload_no_transfer_events"],
    [[transferEvent(), transferEvent()], "invalid_upto_stellar_payload_multiple_transfers"],
    [[transferEvent({ symbol: "approve" })], "invalid_upto_stellar_payload_event_not_transfer"],
    [[transferEvent({ asset: null })], "invalid_upto_stellar_payload_event_missing_contract_id"],
    [[transferEvent({ asset: Address.contract(Buffer.alloc(32, 36)).toString() })], "invalid_upto_stellar_payload_event_wrong_asset"],
    [[transferEvent({ from: feeKeypair.publicKey() })], "invalid_upto_stellar_payload_event_wrong_from"],
    [[transferEvent({ to: feeKeypair.publicKey() })], "invalid_upto_stellar_payload_event_wrong_to"],
    [[transferEvent({ amount: 38n })], "invalid_upto_stellar_payload_event_wrong_amount"],
  ] as const)("rejects event drift as %s", (events, reason) => {
    expect(transferSimulationReason(
      events,
      payer.publicKey(),
      recipient.publicKey(),
      37n,
      asset,
    )).toBe(reason);
  });

  it("rejects address-shaped strings instead of accepting them as address topics", () => {
    const event = transferEvent();
    const body = event.event().body().v0();
    const topics = [...body.topics()];
    topics[1] = nativeToScVal(payer.publicKey(), { type: "string" });
    body.topics(topics);

    expect(transferSimulationReason(
      [event],
      payer.publicKey(),
      recipient.publicKey(),
      37n,
      asset,
    )).toBe("invalid_upto_stellar_payload_event_not_transfer");
  });
});
