import { describe, expect, it, vi } from "vitest";

import {
  createStellarNetworkEngine,
  HorizonClient,
  NetworkEngine,
  RpcClient,
  type UpstreamScheme,
} from "../src/engine.js";
import { NETWORKS } from "x402-stellar-kit";
import { Asset, Keypair, Networks, TransactionBuilder } from "@stellar/stellar-sdk";

const signer = (address: string) => ({ address });
const requirement = { network: "stellar:testnet", scheme: "exact" };
const payload = { accepted: { network: "stellar:testnet" } };

describe("NetworkEngine", () => {
  it("routes upto through its dedicated one-member spender queue and advertises it", async () => {
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    const upto = {
      verify: vi.fn(async () => ({ isValid: true, payer: "Gpayer" })),
      settle: vi.fn(async () => {
        await blocked;
        return {
          success: true,
          transaction: "a".repeat(64),
          network: "stellar:testnet" as const,
          payer: "Gpayer",
          amount: "37",
        };
      }),
    };
    const selected = new NetworkEngine({
      network: "stellar:testnet",
      channelSigners: [signer("Gchannel")],
      schemeFactory: () => ({ verify: async () => ({ isValid: true }), settle: async () => ({ success: true }) }),
      healthReader: { fetchSequence: async () => "1", fetchNativeBalance: async () => "2.0000000" },
      upto: { signer: signer("Gspender"), scheme: upto },
    });
    const uptoRequirements = { scheme: "upto", network: "stellar:testnet", amount: "37" };
    const context = {
      phase: "submitting" as const,
      recordSubmitted: vi.fn(async () => undefined),
      recordApproved: vi.fn(async () => undefined),
      recordTerminal: vi.fn(),
      reconcileSubmitted: vi.fn(async () => undefined),
    };

    await expect(selected.verify(payload, uptoRequirements, {
      phase: "settle",
      approved: false,
    })).resolves.toEqual({ isValid: true, payer: "Gpayer" });
    expect(upto.verify).toHaveBeenCalledWith(payload, uptoRequirements, {
      phase: "settle",
      approved: false,
    });

    const first = selected.settle(payload, uptoRequirements, context);
    const second = selected.settle(payload, uptoRequirements, context);
    await Promise.resolve();
    expect(upto.settle).toHaveBeenCalledTimes(1);
    release();
    await Promise.all([first, second]);
    expect(upto.settle).toHaveBeenCalledTimes(2);
    expect(selected.supportedKinds()).toEqual({
      kinds: [
        { x402Version: 2, scheme: "exact", network: "stellar:testnet", extra: { areFeesSponsored: true } },
        {
          x402Version: 2,
          scheme: "upto",
          network: "stellar:testnet",
          extra: {
            areFeesSponsored: true,
            upto: { mode: "allowance", spender: "Gspender" },
          },
        },
      ],
      signers: { "stellar:*": ["Gchannel", "Gspender"] },
    });
    await expect(selected.health()).resolves.toMatchObject({
      uptoSpender: { pub: "Gspender", ok: true, balanceXlm: "2.0000000" },
    });
  });

  it("does not retain the upto spender secret in serializable engine state", () => {
    const channelSecret = Keypair.random().secret();
    const uptoSpenderSecret = Keypair.random().secret();
    const selected = createStellarNetworkEngine({
      network: "stellar:testnet",
      channelSecrets: [channelSecret],
      uptoSpenderSecret,
      rpcUrl: "https://rpc.example",
      horizonUrl: "https://horizon.example",
    });

    expect(JSON.stringify(selected)).not.toContain(uptoSpenderSecret);
  });

  it("does not retain channel or fee secrets in serializable engine state", () => {
    const channelSecret = Keypair.random().secret();
    const feeSecret = Keypair.random().secret();
    const engine = createStellarNetworkEngine({
      network: "stellar:testnet",
      channelSecrets: [channelSecret],
      feeSecret,
      rpcUrl: "https://rpc.example",
      horizonUrl: "https://horizon.example",
    });

    const serialized = JSON.stringify(engine);
    expect(serialized).not.toContain(channelSecret);
    expect(serialized).not.toContain(feeSecret);
  });

  it.each(["stellar:testnet", "stellar:pubnet"] as const)(
    "constructs the exact supported kind for %s and includes channel plus fee signer public keys",
    (network) => {
      const engine = new NetworkEngine({
        network,
        channelSigners: [signer("Gchannel")],
        feeSigner: signer("Gfee"),
        schemeFactory: () => ({ verify: async () => ({ isValid: true }), settle: async () => ({ success: true }) }),
        healthReader: { fetchSequence: async () => 1, fetchNativeBalance: async () => "1" },
      });

      expect(engine.supportedKinds()).toEqual({
        kinds: [{ x402Version: 2, scheme: "exact", network, extra: { areFeesSponsored: true } }],
        signers: { "stellar:*": ["Gchannel", "Gfee"] },
      });
    },
  );

  it("holds the selected channel lease through the whole upstream settlement", async () => {
    let unblock!: () => void;
    const blocked = new Promise<void>((resolve) => { unblock = resolve; });
    const settle = vi.fn(async (_payload: unknown, _requirements: unknown) => {
      await blocked;
      return { success: true, transaction: "tx", network: "stellar:testnet" };
    });
    const schemeFactory = vi.fn((_signers: readonly { address: string }[]): UpstreamScheme => ({
      verify: async () => ({ isValid: true }),
      settle,
    }));
    const engine = new NetworkEngine({
      network: "stellar:testnet",
      channelSigners: [signer("Gchannel")],
      schemeFactory,
      healthReader: { fetchSequence: async () => 1, fetchNativeBalance: async () => "1" },
    });

    const first = engine.settle(payload, requirement);
    const second = engine.settle(payload, requirement);
    await Promise.resolve();
    expect(settle).toHaveBeenCalledTimes(1);
    unblock();
    await Promise.all([first, second]);
    expect(settle).toHaveBeenCalledTimes(2);
    expect(schemeFactory).toHaveBeenCalledWith([signer("Gchannel")], undefined);
  });

  it("quarantines an ambiguously submitted channel until RPC proves a terminal outcome", async () => {
    vi.useFakeTimers();
    const channel = `G${"A".repeat(55)}`;
    vi.spyOn(TransactionBuilder, "fromXDR").mockReturnValue({
      hash: () => Buffer.from("f".repeat(64), "hex"),
      source: channel,
      timeBounds: { minTime: "0", maxTime: "2000000000" },
    } as never);
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({
      result: { status: "PENDING", hash: "f".repeat(64) },
    })));
    const rpc = new RpcClient("https://rpc.example");
    const status = vi.spyOn(rpc, "transactionStatus")
      .mockResolvedValueOnce("indeterminate")
      .mockResolvedValue("absent");
    const settle = vi.fn(async () => {
      await fetch("https://rpc.example", {
        method: "POST",
        body: JSON.stringify({
          method: "sendTransaction",
          params: { transaction: "AAAA" },
        }),
      });
      return {
        success: false,
        transaction: "f".repeat(64),
        errorReason: "settle_exact_stellar_transaction_failed",
      };
    });
    const engine = new NetworkEngine({
      network: "stellar:testnet",
      channelSigners: [signer(channel)],
      schemeFactory: (): UpstreamScheme => ({ verify: async () => ({ isValid: true }), settle }),
      healthReader: { fetchSequence: async () => 1, fetchNativeBalance: async () => "1" },
      rpcClient: rpc,
      quarantinePollMs: 10,
    });
    const reconcileSubmitted = vi.fn(async () => undefined);
    const context = {
      recordSubmitted: vi.fn(async () => undefined),
      recordTerminal: vi.fn(),
      reconcileSubmitted,
    };

    try {
      await expect(engine.settle(payload, requirement, context)).resolves.toMatchObject({ success: false });
      expect(engine.pool.busyCount).toBe(1);
      const waiting = engine.settle(payload, requirement);
      expect(settle).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(10);
      expect(status).toHaveBeenCalledTimes(1);
      expect(engine.pool.busyCount).toBe(1);
      await vi.advanceTimersByTimeAsync(10);
      await expect(waiting).resolves.toMatchObject({ success: false });
      expect(reconcileSubmitted).toHaveBeenCalledWith("absent");
      expect(engine.pool.busyCount).toBe(0);
    } finally {
      vi.useRealTimers();
      vi.restoreAllMocks();
    }
  });

  it("keeps every facilitator channel visible to settlement verification while selecting the lease first", async () => {
    const schemeFactory = vi.fn((_signers: readonly { address: string }[]): UpstreamScheme => ({
      verify: async () => ({ isValid: true }),
      settle: async () => ({ success: true, transaction: "tx", network: "stellar:testnet" }),
    }));
    const engine = new NetworkEngine({
      network: "stellar:testnet",
      channelSigners: [signer("Gone"), signer("Gtwo")],
      schemeFactory,
      healthReader: { fetchSequence: async () => 1, fetchNativeBalance: async () => "1" },
    });

    await engine.settle(payload, requirement);
    await engine.settle(payload, requirement);

    expect(schemeFactory.mock.calls.slice(1).map(([signers]) => signers)).toEqual([
      [signer("Gone"), signer("Gtwo")],
      [signer("Gtwo"), signer("Gone")],
    ]);
  });

  it("normalizes arbitrary upstream rejections", async () => {
    const engine = new NetworkEngine({
      network: "stellar:testnet",
      channelSigners: [signer("Gchannel")],
      schemeFactory: () => ({
        verify: async () => ({ isValid: false, invalidReason: "untrusted words" }),
        settle: async () => ({ success: false, errorReason: "untrusted words" }),
      }),
      reasonNormalizer: () => "invalid_payload",
      healthReader: { fetchSequence: async () => 1, fetchNativeBalance: async () => "1" },
    });

    await expect(engine.verify(payload, requirement)).resolves.toMatchObject({ invalidReason: "invalid_payload" });
    await expect(engine.settle(payload, requirement)).resolves.toMatchObject({ errorReason: "invalid_payload" });
  });

  it("classifies only proven USDC trustline shortfalls as insufficient funds", async () => {
    const fetchLike = vi.fn(async () => Response.json({
      sequence: "1",
      balances: [{
        asset_code: "USDC",
        asset_issuer: NETWORKS.testnet.usdcIssuer,
        balance: "0.5000000",
        selling_liabilities: "0.1000000",
      }],
    })) as unknown as typeof fetch;
    const horizon = new HorizonClient(NETWORKS.testnet.horizonUrl, fetchLike);
    const engine = new NetworkEngine({
      network: "stellar:testnet",
      channelSigners: [signer("Gchannel")],
      schemeFactory: () => ({
        verify: async () => ({
          isValid: false,
          payer: "Gpayer",
          invalidReason: "invalid_exact_stellar_payload_simulation_failed",
        }),
        settle: async () => ({ success: false }),
      }),
      healthReader: horizon,
      horizonClient: horizon,
    });

    await expect(engine.verify(payload, {
      ...requirement,
      asset: NETWORKS.testnet.usdcContract,
      amount: "4000001",
    })).resolves.toMatchObject({ invalidReason: "insufficient_funds" });
    await expect(engine.verify(payload, {
      ...requirement,
      asset: NETWORKS.testnet.usdcContract,
      amount: "4000000",
    })).resolves.toMatchObject({
      invalidReason: "invalid_exact_stellar_payload_simulation_failed",
    });
  });

  it("refuses payment endpoints but keeps health available when authentication has no key store", async () => {
    const engine = new NetworkEngine({
      network: "stellar:testnet",
      requireApiKey: true,
      channelSigners: [signer("Gchannel")],
      schemeFactory: () => ({ verify: async () => ({ isValid: true }), settle: async () => ({ success: true }) }),
      healthReader: { fetchSequence: async () => 1, fetchNativeBalance: async () => "1" },
    });

    await expect(engine.verify(payload, requirement)).resolves.toEqual({ isValid: false, invalidReason: "authentication_not_configured" });
    await expect(engine.settle(payload, requirement)).resolves.toMatchObject({ success: false, errorReason: "authentication_not_configured" });
    expect(engine.supportedKinds()).toEqual({ error: "authentication_not_configured" });
    await expect(engine.health()).resolves.toEqual({
      rpc: "error",
      horizon: "error",
      ledgerDrift: null,
      channels: [{ pub: "Gchannel", ok: true, balanceXlm: "1" }],
    });
  });
});

describe("RpcClient transaction finality", () => {
  const evidence = {
    hash: "a".repeat(64),
    source: "GCHANNEL",
    submittedAtMs: 100_000,
    expiresAtMs: 150_000,
  };

  it.each([
    ["SUCCESS", "success"],
    ["FAILED", "failed"],
  ] as const)("maps terminal RPC status %s", async (status, expected) => {
    const rpc = new RpcClient("https://rpc.example", vi.fn(async () => Response.json({
      result: { status },
    })) as unknown as typeof fetch);

    await expect(rpc.transactionStatus(evidence)).resolves.toBe(expected);
  });

  it("accepts NOT_FOUND as absence only after expiry and while submission time remains in retention", async () => {
    const retained = new RpcClient("https://rpc.example", vi.fn(async () => Response.json({
      result: {
        status: "NOT_FOUND",
        latestLedgerCloseTime: 200,
        oldestLedgerCloseTime: 50,
      },
    })) as unknown as typeof fetch);
    const pruned = new RpcClient("https://rpc.example", vi.fn(async () => Response.json({
      result: {
        status: "NOT_FOUND",
        latestLedgerCloseTime: 200,
        oldestLedgerCloseTime: 101,
      },
    })) as unknown as typeof fetch);
    const notExpired = new RpcClient("https://rpc.example", vi.fn(async () => Response.json({
      result: {
        status: "NOT_FOUND",
        latestLedgerCloseTime: 149,
        oldestLedgerCloseTime: 50,
      },
    })) as unknown as typeof fetch);

    await expect(retained.transactionStatus(evidence)).resolves.toBe("absent");
    await expect(pruned.transactionStatus(evidence)).resolves.toBe("indeterminate");
    await expect(notExpired.transactionStatus(evidence)).resolves.toBe("indeterminate");
    await expect(retained.transactionStatus({ ...evidence, expiresAtMs: null })).resolves.toBe("indeterminate");
  });
});

describe("HorizonClient SAC positions", () => {
  it("derives a classic trustline from its SAC id and subtracts liabilities", async () => {
    const issuer = Keypair.random().publicKey();
    const play = new Asset("PLAY", issuer);
    const fetchLike = vi.fn(async () => Response.json({
      sequence: "1",
      balances: [{
        asset_type: "credit_alphanum4",
        asset_code: "PLAY",
        asset_issuer: issuer,
        balance: "10.0000000",
        limit: "100.0000000",
        buying_liabilities: "2.0000000",
        selling_liabilities: "3.0000000",
        is_authorized: true,
      }],
    })) as unknown as typeof fetch;
    const horizon = new HorizonClient("https://horizon.example", fetchLike);

    await expect(horizon.assetPosition(
      Keypair.random().publicKey(),
      play.contractId(Networks.TESTNET),
      "stellar:testnet",
    )).resolves.toEqual({
      trustline: true,
      available: 70_000_000n,
      receivingCapacity: 880_000_000n,
    });
  });
});
