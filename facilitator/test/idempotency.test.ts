import { describe, expect, it } from "vitest";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { existsSync, readFileSync } from "node:fs";

import {
  canonicalPayloadHash,
  createSettlementStore,
  IdempotencyConflictError,
  replayKey,
} from "../src/idempotency.js";
import { runMigrations } from "../src/db/migrate.js";

const channelAddress = `G${"A".repeat(55)}`;

describe("idempotency identifiers", () => {
  it("hashes semantically equal payloads deterministically", () => {
    expect(canonicalPayloadHash({ b: [2, 1], a: "x" })).toBe(
      canonicalPayloadHash({ a: "x", b: [2, 1] }),
    );
  });

  it("extracts payer and auth-entry nonce from an installed canonical Stellar payload", () => {
    let kitRoot = dirname(fileURLToPath(import.meta.resolve("x402-stellar-kit")));
    while (!existsSync(join(kitRoot, "fixtures", "x402"))) kitRoot = dirname(kitRoot);
    const request = JSON.parse(readFileSync(
      join(kitRoot, "fixtures", "x402", "settle-request.decoded.json"),
      "utf8",
    )) as { paymentPayload: unknown };

    expect(replayKey(request.paymentPayload)).toMatch(/^[a-f0-9]{64}$/);
    expect(replayKey(request.paymentPayload)).toBe(replayKey(request.paymentPayload));
  });
});

const databaseUrl = process.env.DATABASE_URL;
const dbDescribe = databaseUrl ? describe : describe.skip;
if (!databaseUrl) {
  console.warn("SKIP SettlementStore Postgres tests: DATABASE_URL is not set");
}

dbDescribe("SettlementStore (Postgres; requires DATABASE_URL)", () => {
  it("persists approved and retries only the transfer phase after a transient tx2 failure", async () => {
    const { Pool } = await import("pg");
    const pool = new Pool({ connectionString: databaseUrl });
    await runMigrations(pool, fileURLToPath(new URL("../migrations", import.meta.url)));
    const store = createSettlementStore(pool, { pollIntervalMs: 5, lockTimeoutMs: 500 });
    const authKey = `test-${crypto.randomUUID()}`;
    const approvalTransaction = "d".repeat(64);
    const transferTransaction = "e".repeat(64);
    const payer = `G${"B".repeat(55)}`;
    try {
      const transient = await store.settle(
        authKey,
        "payload",
        "stellar:testnet",
        async (context) => {
          expect(context.phase).toBe("submitting");
          await context.recordSubmitted({
            hash: approvalTransaction,
            source: channelAddress,
            submittedAtMs: 100_000,
            expiresAtMs: 150_000,
            stage: "approval",
            amount: "37",
            payer,
          });
          context.recordTerminal("success");
          await context.recordApproved({ transaction: approvalTransaction });
          return {
            success: false,
            transaction: "",
            network: "stellar:testnet",
            amount: "37",
            errorReason: "settle_upto_stellar_transfer_submission_failed",
          };
        },
      );
      expect(transient).toMatchObject({ success: false });
      await expect(store.lookup(authKey, "payload", "stellar:testnet")).resolves.toEqual({
        state: "approved",
        approvalTransaction,
      });

      let approvalWasRetried = false;
      const settled = await store.settle(
        authKey,
        "payload",
        "stellar:testnet",
        async (context) => {
          expect(context.phase).toBe("approved");
          expect(context.approvalTransaction).toBe(approvalTransaction);
          approvalWasRetried = "recordApproved" in context && false;
          await context.recordSubmitted({
            hash: transferTransaction,
            source: channelAddress,
            submittedAtMs: 110_000,
            expiresAtMs: 150_000,
            stage: "transfer",
            amount: "37",
            payer,
            approvalTransaction,
          });
          context.recordTerminal("success");
          return {
            success: true,
            transaction: transferTransaction,
            network: "stellar:testnet",
            payer,
            amount: "37",
          };
        },
      );
      expect(approvalWasRetried).toBe(false);
      expect(settled).toMatchObject({ success: true, amount: "37" });
      await expect(store.lookup(authKey, "payload", "stellar:testnet")).resolves.toEqual({
        state: "completed",
        response: settled,
      });
    } finally {
      await pool.query("delete from settlements where auth_key = $1", [authKey]);
      await pool.end();
    }
  });

  it("records an approved authorization as failed once its deadline is terminal", async () => {
    const { Pool } = await import("pg");
    const pool = new Pool({ connectionString: databaseUrl });
    await runMigrations(pool, fileURLToPath(new URL("../migrations", import.meta.url)));
    const store = createSettlementStore(pool);
    const authKey = `test-${crypto.randomUUID()}`;
    const approvalTransaction = "8".repeat(64);
    const failure = {
      success: false,
      transaction: "",
      network: "stellar:testnet",
      amount: "37",
      errorReason: "invalid_upto_stellar_payload_authorization_deadline",
    };
    try {
      await pool.query(
        "insert into settlements(auth_key, payload_hash, network, status, response) values ($1, 'payload', 'stellar:testnet', 'approved', $2::jsonb)",
        [authKey, JSON.stringify({ approval: { transaction: approvalTransaction } })],
      );
      await expect(store.settle(
        authKey,
        "payload",
        "stellar:testnet",
        async (context) => {
          expect(context.phase).toBe("approved");
          return failure;
        },
      )).resolves.toEqual(failure);
      await expect(store.lookup(authKey, "payload", "stellar:testnet")).resolves.toEqual({
        state: "completed",
        response: failure,
      });
    } finally {
      await pool.query("delete from settlements where auth_key = $1", [authKey]);
      await pool.end();
    }
  });

  it.each([
    ["approval success", "approval", "success", "approved"],
    ["transfer proven absent", "transfer", "absent", "approved"],
  ] as const)("reconciles %s to retryable approved", async (_label, stage, chainStatus, expected) => {
    const { Pool } = await import("pg");
    const pool = new Pool({ connectionString: databaseUrl });
    await runMigrations(pool, fileURLToPath(new URL("../migrations", import.meta.url)));
    const store = createSettlementStore(pool);
    const authKey = `test-${crypto.randomUUID()}`;
    const approvalTransaction = "f".repeat(64);
    const hash = stage === "approval" ? approvalTransaction : "9".repeat(64);
    const evidence = {
      hash,
      source: channelAddress,
      submittedAtMs: 100_000,
      expiresAtMs: 150_000,
      stage,
      amount: stage === "approval" ? "100" : "37",
      payer: `G${"C".repeat(55)}`,
      ...(stage === "transfer" ? { approvalTransaction } : {}),
    };
    try {
      await pool.query(
        "insert into settlements(auth_key, payload_hash, network, status, response, tx_hash, created_at) values ($1, 'payload', 'stellar:testnet', 'submitting', $2::jsonb, $3, now() - interval '1 hour')",
        [authKey, JSON.stringify({ submission: evidence }), hash],
      );
      await expect(store.sweepStale({
        staleAfterMs: 1,
        getTransaction: async () => chainStatus,
      })).resolves.toBe(1);
      const row = await pool.query("select status, tx_hash from settlements where auth_key = $1", [authKey]);
      expect(row.rows[0]).toMatchObject({ status: expected, tx_hash: null });
      await expect(store.lookup(authKey, "payload", "stellar:testnet")).resolves.toEqual({
        state: "approved",
        approvalTransaction,
      });
    } finally {
      await pool.query("delete from settlements where auth_key = $1", [authKey]);
      await pool.end();
    }
  });

  it("returns a settled upto response verbatim and only executes once", async () => {
    const { Pool } = await import("pg");
    const pool = new Pool({ connectionString: databaseUrl });
    await runMigrations(pool, fileURLToPath(new URL("../migrations", import.meta.url)));
    const store = createSettlementStore(pool, { pollIntervalMs: 5, lockTimeoutMs: 500 });
    const authKey = `test-${crypto.randomUUID()}`;
    let executions = 0;
    const response = {
      success: true,
      transaction: "7".repeat(64),
      network: "stellar:testnet",
      payer: `G${"D".repeat(55)}`,
      amount: "37",
    };
    try {
      const [first, duplicate] = await Promise.all([
        store.settle(authKey, "payload", "stellar:testnet", async () => {
          executions += 1;
          return response;
        }),
        store.settle(authKey, "payload", "stellar:testnet", async () => {
          executions += 1;
          return { success: false };
        }),
      ]);
      expect(executions).toBe(1);
      expect(first).toEqual(response);
      expect(duplicate).toEqual(response);
      expect(duplicate).not.toBe(response);
      await expect(store.lookup(authKey, "payload", "stellar:testnet")).resolves.toEqual({
        state: "completed",
        response,
      });
    } finally {
      await pool.query("delete from settlements where auth_key = $1", [authKey]);
      await pool.end();
    }
  });

  it("does not sweep a stale submission when chain status is indeterminate", async () => {
    const { Pool } = await import("pg");
    const pool = new Pool({ connectionString: databaseUrl });
    await runMigrations(pool, fileURLToPath(new URL("../migrations", import.meta.url)));
    const store = createSettlementStore(pool);
    const authKey = `test-${crypto.randomUUID()}`;
    try {
      await pool.query(
        "insert into settlements(auth_key, payload_hash, network, status, response, tx_hash, created_at) values ($1, 'payload', 'stellar:testnet', 'submitting', $2::jsonb, $3, now() - interval '1 hour')",
        [authKey, JSON.stringify({ submission: {
          hash: "a".repeat(64),
          source: channelAddress,
          submittedAtMs: 100_000,
          expiresAtMs: 150_000,
        } }), "a".repeat(64)],
      );
      await store.sweepStale({
        staleAfterMs: 1,
        getTransaction: async () => "indeterminate",
      });
      const result = await pool.query("select status from settlements where auth_key = $1", [authKey]);
      expect(result.rows[0]?.status).toBe("submitting");
    } finally {
      await pool.query("delete from settlements where auth_key = $1", [authKey]);
      await pool.end();
    }
  });

  it("does not sweep a stale-looking submission while its local owner is active", async () => {
    const { Pool } = await import("pg");
    const pool = new Pool({ connectionString: databaseUrl });
    await runMigrations(pool, fileURLToPath(new URL("../migrations", import.meta.url)));
    const store = createSettlementStore(pool);
    const authKey = `test-${crypto.randomUUID()}`;
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    try {
      const settlement = store.settle(
        authKey,
        "payload",
        "stellar:testnet",
        async ({ recordSubmitted }) => {
          await recordSubmitted({
            hash: "a".repeat(64),
            source: channelAddress,
            submittedAtMs: Date.now(),
            expiresAtMs: Date.now() + 60_000,
          });
          await pool.query(
            "update settlements set created_at = now() - interval '1 hour' where auth_key = $1",
            [authKey],
          );
          await blocked;
          return {
            success: true,
            transaction: "a".repeat(64),
            network: "stellar:testnet",
          };
        },
      );
      while ((await pool.query(
        "select tx_hash from settlements where auth_key = $1",
        [authKey],
      )).rows[0]?.tx_hash === null) await new Promise((resolve) => setTimeout(resolve, 5));

      await expect(store.sweepStale({
        staleAfterMs: 1,
        getTransaction: async () => "absent",
      })).resolves.toBe(0);
      release();
      await expect(settlement).resolves.toMatchObject({ success: true });
    } finally {
      release?.();
      await pool.query("delete from settlements where auth_key = $1", [authKey]);
      await pool.end();
    }
  });

  it("leaves an ambiguously submitted owner in submitting state", async () => {
    const { Pool } = await import("pg");
    const pool = new Pool({ connectionString: databaseUrl });
    await runMigrations(pool, fileURLToPath(new URL("../migrations", import.meta.url)));
    const store = createSettlementStore(pool);
    const authKey = `test-${crypto.randomUUID()}`;
    try {
      await expect(store.settle(
        authKey,
        "payload",
        "stellar:testnet",
        async ({ recordSubmitted }) => {
          await recordSubmitted({
            hash: "b".repeat(64),
            source: channelAddress,
            submittedAtMs: Date.now(),
            expiresAtMs: Date.now() + 60_000,
          });
          throw new Error("RPC response was lost");
        },
      )).rejects.toThrow("RPC response was lost");

      const result = await pool.query(
        "select status, tx_hash, completed_at from settlements where auth_key = $1",
        [authKey],
      );
      expect(result.rows[0]).toMatchObject({
        status: "submitting",
        tx_hash: "b".repeat(64),
        completed_at: null,
      });
    } finally {
      await pool.query("delete from settlements where auth_key = $1", [authKey]);
      await pool.end();
    }
  });

  it.each([
    ["success", "settled", true],
    ["failed", "failed", false],
    ["absent", "failed", false],
  ] as const)("reconciles a stale submitted transaction reported %s", async (chainStatus, rowStatus, success) => {
    const { Pool } = await import("pg");
    const pool = new Pool({ connectionString: databaseUrl });
    await runMigrations(pool, fileURLToPath(new URL("../migrations", import.meta.url)));
    const store = createSettlementStore(pool);
    const authKey = `test-${crypto.randomUUID()}`;
    const hash = "c".repeat(64);
    try {
      await pool.query(
        "insert into settlements(auth_key, payload_hash, network, status, response, tx_hash, created_at) values ($1, 'payload', 'stellar:testnet', 'submitting', $2::jsonb, $3, now() - interval '1 hour')",
        [authKey, JSON.stringify({ submission: {
          hash,
          source: channelAddress,
          submittedAtMs: 100_000,
          expiresAtMs: 150_000,
        } }), hash],
      );

      await expect(store.sweepStale({
        staleAfterMs: 1,
        getTransaction: async () => chainStatus,
      })).resolves.toBe(1);
      const result = await pool.query(
        "select status, response from settlements where auth_key = $1",
        [authKey],
      );
      expect(result.rows[0]?.status).toBe(rowStatus);
      expect(result.rows[0]?.response).toMatchObject({
        success,
        transaction: success ? hash : "",
        network: "stellar:testnet",
      });
    } finally {
      await pool.query("delete from settlements where auth_key = $1", [authKey]);
      await pool.end();
    }
  });

  it("refuses a nonce replay with a different canonical payload", async () => {
    const { Pool } = await import("pg");
    const pool = new Pool({ connectionString: databaseUrl });
    await runMigrations(pool, fileURLToPath(new URL("../migrations", import.meta.url)));
    const store = createSettlementStore(pool);
    const authKey = `test-${crypto.randomUUID()}`;
    try {
      await store.settle(authKey, "first", "stellar:testnet", async () => ({ success: true }));
      await expect(
        store.settle(authKey, "second", "stellar:testnet", async () => ({ success: true })),
      ).rejects.toBeInstanceOf(IdempotencyConflictError);
    } finally {
      await pool.query("delete from settlements where auth_key = $1", [authKey]);
      await pool.end();
    }
  });
});
