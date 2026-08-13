import {
  Address,
  Keypair,
  Networks,
  StrKey,
  Transaction,
  TransactionBuilder,
  hash,
  scValToNative,
  xdr,
} from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";

import { buildUptoAuthorization } from "../src/client.js";
import type { UptoPaymentRequirements } from "../src/types.js";

const payer = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 1));
const spender = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 2));
const payTo = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 3));
const asset = StrKey.encodeContract(Buffer.alloc(32, 4));
const nowSeconds = 1_786_500_000;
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
      spender: spender.publicKey(),
      validAfter: nowSeconds,
      deadline: nowSeconds + 60,
    },
  },
};
const supported = { spender: spender.publicKey(), signers: [spender.publicKey()] };

describe("buildUptoAuthorization", () => {
  it("builds one signed approve authorization with pinned ScVal types and deadline ledger mapping", async () => {
    const payment = await buildUptoAuthorization({
      requirements,
      supported,
      payer: payer.publicKey(),
      signer: payer,
      currentLedger: 1_000,
      nowSeconds,
      nonce: 7n,
    });

    expect(payment.accepted).toEqual(requirements);
    const decoded = TransactionBuilder.fromXDR(payment.payload.transaction, Networks.TESTNET);
    expect(decoded).toBeInstanceOf(Transaction);
    if (!(decoded instanceof Transaction)) throw new Error("expected transaction");
    expect(decoded.source).toBe("GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF");
    expect(decoded.signatures).toHaveLength(0);
    expect(decoded.timeBounds).toEqual({
      minTime: "0",
      maxTime: String(nowSeconds + 60),
    });
    expect(decoded.operations).toHaveLength(1);

    const operation = decoded.operations[0];
    expect(operation.type).toBe("invokeHostFunction");
    if (operation.type !== "invokeHostFunction") throw new Error("expected host function");
    expect(operation.source).toBeUndefined();
    expect(operation.func.switch().name).toBe("hostFunctionTypeInvokeContract");
    const invocation = operation.func.invokeContract();
    expect(Address.fromScAddress(invocation.contractAddress()).toString()).toBe(asset);
    expect(invocation.functionName().toString()).toBe("approve");
    const args = invocation.args();
    expect(args.map((arg) => arg.switch().name)).toEqual([
      "scvAddress",
      "scvAddress",
      "scvI128",
      "scvU32",
    ]);
    expect(args.map(scValToNative)).toEqual([
      payer.publicKey(),
      spender.publicKey(),
      100n,
      1_012,
    ]);

    expect(operation.auth).toHaveLength(1);
    const entry = operation.auth![0];
    expect(entry.rootInvocation().subInvocations()).toHaveLength(0);
    const authorized = entry.rootInvocation().function().contractFn();
    expect(authorized.toXDR().equals(invocation.toXDR())).toBe(true);
    const credentials = entry.credentials().address();
    expect(Address.fromScAddress(credentials.address()).toString()).toBe(payer.publicKey());
    expect(credentials.nonce().toString()).toBe("7");
    expect(credentials.signatureExpirationLedger()).toBe(1_012);

    const nativeSignature = scValToNative(credentials.signature());
    expect(nativeSignature).toHaveLength(1);
    const signature = Buffer.from(nativeSignature[0].signature);
    const preimage = xdr.HashIdPreimage.envelopeTypeSorobanAuthorization(
      new xdr.HashIdPreimageSorobanAuthorization({
        networkId: hash(Buffer.from(Networks.TESTNET, "utf8")),
        nonce: credentials.nonce(),
        invocation: entry.rootInvocation(),
        signatureExpirationLedger: credentials.signatureExpirationLedger(),
      }),
    );
    expect(payer.verify(hash(preimage.toXDR()), signature)).toBe(true);
  });

  it("uses the exact fallback of five estimated ledger seconds", async () => {
    const payment = await buildUptoAuthorization({
      requirements: {
        ...requirements,
        maxTimeoutSeconds: 11,
        extra: {
          ...requirements.extra,
          upto: { ...requirements.extra.upto, deadline: nowSeconds + 11 },
        },
      },
      supported,
      payer: payer.publicKey(),
      signer: payer,
      currentLedger: 50,
      nowSeconds,
      nonce: 8n,
    });
    const decoded = TransactionBuilder.fromXDR(payment.payload.transaction, Networks.TESTNET);
    if (!(decoded instanceof Transaction)) throw new Error("expected transaction");
    const operation = decoded.operations[0];
    if (operation.type !== "invokeHostFunction") throw new Error("expected host function");
    expect(scValToNative(operation.func.invokeContract().args()[3])).toBe(53);
  });

  it.each([
    ["zero MAX", { ...requirements, amount: "0" }],
    ["negative MAX", { ...requirements, amount: "-1" }],
    ["fractional MAX", { ...requirements, amount: "1.5" }],
    ["wrong scheme", { ...requirements, scheme: "exact" }],
    ["unsponsored", { ...requirements, extra: { ...requirements.extra, areFeesSponsored: false } }],
  ])("refuses %s", async (_label, selected) => {
    await expect(buildUptoAuthorization({
      requirements: selected as UptoPaymentRequirements,
      supported,
      payer: payer.publicKey(),
      signer: payer,
      currentLedger: 1_000,
      nowSeconds,
      nonce: 7n,
    })).rejects.toThrow();
  });

  it.each([
    ["deadline before now", nowSeconds - 1, nowSeconds + 60, 60],
    ["validAfter after deadline", nowSeconds + 61, nowSeconds + 60, 60],
    ["window beyond maxTimeoutSeconds", nowSeconds, nowSeconds + 61, 60],
  ])("refuses %s", async (_label, validAfter, deadline, maxTimeoutSeconds) => {
    await expect(buildUptoAuthorization({
      requirements: {
        ...requirements,
        maxTimeoutSeconds,
        extra: {
          ...requirements.extra,
          upto: { ...requirements.extra.upto, validAfter, deadline },
        },
      },
      supported,
      payer: payer.publicKey(),
      signer: payer,
      currentLedger: 1_000,
      nowSeconds,
      nonce: 7n,
    })).rejects.toThrow();
  });

  it("refuses a spender absent from the authenticated supported response", async () => {
    await expect(buildUptoAuthorization({
      requirements,
      supported: { spender: payTo.publicKey(), signers: [payTo.publicKey()] },
      payer: payer.publicKey(),
      signer: payer,
      currentLedger: 1_000,
      nowSeconds,
      nonce: 7n,
    })).rejects.toThrow("authenticated /supported");

    await expect(buildUptoAuthorization({
      requirements,
      supported: { spender: spender.publicKey(), signers: [payTo.publicKey()] },
      payer: payer.publicKey(),
      signer: payer,
      currentLedger: 1_000,
      nowSeconds,
      nonce: 7n,
    })).rejects.toThrow("authenticated /supported");
  });
});
