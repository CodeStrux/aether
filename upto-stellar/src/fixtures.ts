import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { Keypair, StrKey } from "@stellar/stellar-sdk";

import { buildUptoAuthorization } from "./client.js";
import type { UptoPaymentPayload, UptoPaymentRequirements } from "./types.js";

type FixtureExpected = Readonly<{
  verify: string;
  settle: string;
  amount?: string;
}>;

export type UptoFixtureDocument = Readonly<{
  description: string;
  signing: Readonly<{
    currentLedger: number;
    now: number;
    verifyAt: number;
    nonce: string;
  }>;
  paymentPayload: UptoPaymentPayload;
  paymentRequirements: UptoPaymentRequirements;
  expected: FixtureExpected;
}>;

const signingNow = 1_786_500_000;
const currentLedger = 5_000_000;
const nonce = 4242n;
const payer = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 11));
const spender = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 12));
const mismatchedSpender = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 13));
const payTo = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 14));
const asset = StrKey.encodeContract(Buffer.alloc(32, 15));

function requirements(selectedSpender = spender.publicKey()): UptoPaymentRequirements {
  return {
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
        spender: selectedSpender,
        validAfter: signingNow,
        deadline: signingNow + 60,
      },
    },
  };
}

async function signedPayload(): Promise<UptoPaymentPayload> {
  return buildUptoAuthorization({
    requirements: requirements(),
    supported: { spender: spender.publicKey(), signers: [spender.publicKey()] },
    payer: payer.publicKey(),
    signer: payer,
    currentLedger,
    nowSeconds: signingNow,
    nonce,
    resource: { url: "https://fixtures.example.test/metered" },
  });
}

function settlementRequirements(
  base: UptoPaymentRequirements,
  amount: string,
): UptoPaymentRequirements {
  return { ...base, amount };
}

/** Generate stable, non-funded vectors from fixed raw Ed25519 seeds. */
export async function fixtureDocuments(): Promise<Record<string, UptoFixtureDocument>> {
  const payment = await signedPayload();
  const validRequirements = settlementRequirements(payment.accepted, "37");
  const mismatchAccepted = requirements(mismatchedSpender.publicKey());
  return {
    "valid-authorize-100-settle-37.json": {
      description: "Authorize MAX 100 and settle actual 37",
      signing: { currentLedger, now: signingNow, verifyAt: signingNow, nonce: nonce.toString() },
      paymentPayload: payment,
      paymentRequirements: validRequirements,
      expected: { verify: "valid", settle: "success", amount: "37" },
    },
    "over-max.json": {
      description: "Reject settlement actual 150 above signed MAX 100",
      signing: { currentLedger, now: signingNow, verifyAt: signingNow, nonce: nonce.toString() },
      paymentPayload: payment,
      paymentRequirements: settlementRequirements(payment.accepted, "150"),
      expected: {
        verify: "valid",
        settle: "invalid_upto_stellar_payload_settlement_exceeds_amount",
      },
    },
    "expired.json": {
      description: "Reject after the Unix deadline",
      signing: {
        currentLedger,
        now: signingNow,
        verifyAt: signingNow + 61,
        nonce: nonce.toString(),
      },
      paymentPayload: payment,
      paymentRequirements: payment.accepted,
      expected: {
        verify: "invalid_upto_stellar_payload_authorization_deadline",
        settle: "not_attempted",
      },
    },
    "spender-mismatch.json": {
      description: "Reject when requirements advertise a spender other than the signed approve",
      signing: { currentLedger, now: signingNow, verifyAt: signingNow, nonce: nonce.toString() },
      paymentPayload: { ...payment, accepted: mismatchAccepted },
      paymentRequirements: mismatchAccepted,
      expected: {
        verify: "invalid_upto_stellar_payload_wrong_spender",
        settle: "not_attempted",
      },
    },
  };
}

export function serializeFixture(document: UptoFixtureDocument): string {
  return `${JSON.stringify(document, null, 2)}\n`;
}

async function runCli(argument: string | undefined): Promise<void> {
  if (argument !== "--write" && argument !== "--check") {
    throw new Error("Expected --write or --check");
  }
  const fixtureRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "fixtures");
  const documents = await fixtureDocuments();
  if (argument === "--write") await mkdir(fixtureRoot, { recursive: true });
  for (const [name, document] of Object.entries(documents)) {
    const path = resolve(fixtureRoot, name);
    const expected = serializeFixture(document);
    if (argument === "--write") {
      await writeFile(path, expected, "utf8");
    } else {
      const actual = await readFile(path, "utf8");
      if (actual !== expected) throw new Error(`Fixture drift: ${name}`);
    }
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  runCli(process.argv[2]).catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
