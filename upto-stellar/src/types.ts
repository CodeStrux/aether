import type {
  Account,
  FeeBumpTransaction,
  Transaction,
} from "@stellar/stellar-sdk";
import type { Api } from "@stellar/stellar-sdk/rpc";

export type StellarNetwork = "stellar:testnet" | "stellar:pubnet";

export type UptoExtra = Readonly<{
  areFeesSponsored: true;
  upto: Readonly<{
    mode: "allowance";
    spender: string;
    validAfter: number;
    deadline: number;
  }>;
}>;

export type UptoPaymentRequirements = Readonly<{
  scheme: "upto";
  network: StellarNetwork;
  amount: string;
  asset: string;
  payTo: string;
  maxTimeoutSeconds: number;
  extra: UptoExtra;
  [key: string]: unknown;
}>;

export type UptoPaymentPayload = Readonly<{
  x402Version: 2;
  accepted: UptoPaymentRequirements;
  payload: Readonly<{ transaction: string }>;
  resource?: Readonly<Record<string, unknown>>;
  extensions?: Readonly<Record<string, unknown>>;
  [key: string]: unknown;
}>;

export type UptoVerifyResponse = Readonly<{
  isValid: boolean;
  payer?: string;
  invalidReason?: string;
  invalidMessage?: string;
}>;

export type UptoSettlementResponse = Readonly<{
  success: boolean;
  transaction: string;
  network: StellarNetwork;
  payer?: string;
  amount: string;
  errorReason?: string;
}>;

export type UptoSigner = Readonly<{
  address: string;
  signTransaction(
    transactionXdr: string,
    options: Readonly<{ networkPassphrase: string }>,
  ): Promise<Readonly<{ signedTxXdr: string; error?: unknown }>>;
}>;

export type UptoAssetPosition = Readonly<{
  trustline: boolean;
  available: bigint;
  receivingCapacity: bigint;
}>;

export interface UptoHorizon {
  latestLedger(): Promise<number>;
  assetPosition(address: string, sac: string): Promise<UptoAssetPosition>;
}

export interface UptoRpc {
  getLatestLedger(): Promise<Readonly<{ sequence: number }>>;
  getAccount(address: string): Promise<Account>;
  simulateTransaction(transaction: Transaction): Promise<Api.SimulateTransactionResponse>;
  sendTransaction(
    transaction: Transaction | FeeBumpTransaction,
  ): Promise<Readonly<{ status: string; hash?: string }>>;
  getTransaction(hash: string): Promise<Readonly<{ status: string }>>;
  allowance(asset: string, payer: string, spender: string): Promise<bigint>;
}

export type UptoSubmissionTerminalStatus = "success" | "failed" | "rejected";
export type UptoSubmissionStage = "approval" | "transfer";

export type UptoSubmissionEvidence = Readonly<{
  hash: string;
  source: string;
  submittedAtMs: number;
  expiresAtMs: number | null;
  stage: UptoSubmissionStage;
  amount?: string;
  payer?: string;
  approvalTransaction?: string;
}>;

export type UptoSubmissionObserver = <T>(
  callbacks: Readonly<{
    recordSubmitted(evidence: Omit<UptoSubmissionEvidence, "stage">): Promise<void>;
    recordTerminal(status: UptoSubmissionTerminalStatus): void;
  }>,
  operation: () => Promise<T>,
) => Promise<T>;

export type UptoSettlementContext = Readonly<{
  phase: "submitting" | "approved";
  approvalTransaction?: string;
  recordSubmitted(evidence: UptoSubmissionEvidence): Promise<void>;
  recordApproved(approval: Readonly<{ transaction: string }>): Promise<void>;
  recordTerminal(status: UptoSubmissionTerminalStatus): void;
}>;
