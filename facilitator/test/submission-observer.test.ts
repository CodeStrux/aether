import { afterEach, describe, expect, it, vi } from "vitest";
import { TransactionBuilder } from "@stellar/stellar-sdk";

import { withRpcSubmissionObserver } from "../src/submission-observer.js";

describe("withRpcSubmissionObserver", () => {
  afterEach(() => vi.restoreAllMocks());

  it("records the deterministic transaction hash before forwarding sendTransaction", async () => {
    const order: string[] = [];
    const transaction = {
      hash: () => Buffer.from("a".repeat(64), "hex"),
      source: "GCHANNEL",
      timeBounds: { minTime: "0", maxTime: "2000000000" },
    };
    vi.spyOn(TransactionBuilder, "fromXDR").mockReturnValue(transaction as never);
    vi.stubGlobal("fetch", vi.fn(async () => {
      order.push("rpc-forwarded");
      return Response.json({
        jsonrpc: "2.0",
        id: 1,
        result: { status: "PENDING", hash: "a".repeat(64) },
      });
    }));

    await withRpcSubmissionObserver(
      "https://rpc.example",
      "Test SDF Network ; September 2015",
      {
        recordSubmitted: async (evidence) => {
          expect(evidence).toMatchObject({
            hash: "a".repeat(64),
            source: "GCHANNEL",
            expiresAtMs: 2_000_000_000_000,
          });
          expect(evidence.submittedAtMs).toBeTypeOf("number");
          order.push("persisted");
        },
        recordTerminal: vi.fn(),
      },
      async () => {
        const response = await fetch("https://rpc.example", {
          method: "POST",
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "sendTransaction",
            params: { transaction: "AAAA" },
          }),
        });
        order.push("settle-continued");
        return response.status;
      },
    );

    expect(order).toEqual(["persisted", "rpc-forwarded", "settle-continued"]);
  });

  it.each(["SUCCESS", "FAILED"] as const)(
    "records a terminal %s getTransaction result",
    async (status) => {
      const transaction = {
        hash: () => Buffer.from("b".repeat(64), "hex"),
        source: "GCHANNEL",
        timeBounds: { minTime: "0", maxTime: "2000000000" },
      };
      vi.spyOn(TransactionBuilder, "fromXDR").mockReturnValue(transaction as never);
      vi.stubGlobal("fetch", vi.fn(async (_input, init) => {
        const request = JSON.parse(String(init?.body)) as { method: string };
        return request.method === "sendTransaction"
          ? Response.json({ result: { status: "PENDING", hash: "b".repeat(64) } })
          : Response.json({ result: { status } });
      }));
      const recordTerminal = vi.fn();

      await withRpcSubmissionObserver(
        "https://rpc.example",
        "Test SDF Network ; September 2015",
        { recordSubmitted: vi.fn(), recordTerminal },
        async () => {
          await fetch("https://rpc.example", {
            method: "POST",
            body: JSON.stringify({
              method: "sendTransaction",
              params: { transaction: "AAAA" },
            }),
          });
          await fetch("https://rpc.example", {
            method: "POST",
            body: JSON.stringify({
              method: "getTransaction",
              params: { hash: "b".repeat(64) },
            }),
          });
        },
      );

      expect(recordTerminal).toHaveBeenCalledWith(status.toLowerCase());
    },
  );

  it("does not observe other RPC methods or endpoints", async () => {
    const recordSubmitted = vi.fn();
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ result: { sequence: 1 } })));

    await withRpcSubmissionObserver(
      "https://rpc.example",
      "Test SDF Network ; September 2015",
      { recordSubmitted, recordTerminal: vi.fn() },
      async () => fetch("https://other.example", {
        method: "POST",
        body: JSON.stringify({ method: "sendTransaction" }),
      }),
    );

    expect(recordSubmitted).not.toHaveBeenCalled();
  });

  it("refuses to forward sendTransaction when durable evidence cannot be derived", async () => {
    vi.spyOn(TransactionBuilder, "fromXDR").mockImplementation(() => {
      throw new Error("malformed envelope");
    });
    const downstream = vi.fn(async () => Response.json({
      result: { status: "PENDING" },
    }));
    vi.stubGlobal("fetch", downstream);

    await expect(withRpcSubmissionObserver(
      "https://rpc.example",
      "Test SDF Network ; September 2015",
      { recordSubmitted: vi.fn(), recordTerminal: vi.fn() },
      async () => fetch("https://rpc.example", {
        method: "POST",
        body: JSON.stringify({
          method: "sendTransaction",
          params: { transaction: "not-xdr" },
        }),
      }),
    )).rejects.toThrow("submission evidence");

    expect(downstream).not.toHaveBeenCalled();
  });
});
