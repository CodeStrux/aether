import { describe, expect, it } from "vitest";

import { ChannelPool } from "../src/channels.js";

const signer = (address: string) => ({ address });

describe("ChannelPool", () => {
  it("leases free channels in deterministic least-recently-used order", async () => {
    const pool = new ChannelPool([signer("A"), signer("B")]);

    const first = await pool.lease();
    const second = await pool.lease();
    first.release();
    const third = await pool.lease();

    expect([first.signer.address, second.signer.address, third.signer.address]).toEqual([
      "A",
      "B",
      "A",
    ]);
    second.release();
    third.release();
  });

  it("rotates to a never-used free channel after a sequential release", async () => {
    const pool = new ChannelPool([signer("A"), signer("B"), signer("C")]);
    const used: string[] = [];
    for (let index = 0; index < 4; index += 1) {
      const lease = await pool.lease();
      used.push(lease.signer.address);
      lease.release();
    }
    expect(used).toEqual(["A", "B", "C", "A"]);
  });

  it("serializes work for the same selected channel while other channels run in parallel", async () => {
    const pool = new ChannelPool([signer("A"), signer("B")]);
    const events: string[] = [];
    let releaseA!: () => void;
    const waitA = new Promise<void>((resolve) => {
      releaseA = resolve;
    });

    const one = pool.withLease(async (selected) => {
      events.push(`start-${selected.address}`);
      if (selected.address === "A") await waitA;
      events.push(`end-${selected.address}`);
      return selected.address;
    });
    const two = pool.withLease(async (selected) => {
      events.push(`start-${selected.address}`);
      events.push(`end-${selected.address}`);
      return selected.address;
    });

    await Promise.resolve();
    expect(events).toEqual(["start-A", "start-B", "end-B"]);
    releaseA();
    await expect(Promise.all([one, two])).resolves.toEqual(["A", "B"]);
  });

  it("does not reserve a channel for verify-only callers", async () => {
    const pool = new ChannelPool([signer("A")]);
    const seen: string[] = [];

    await Promise.all([
      pool.verify(async () => {
        seen.push("one");
      }),
      pool.verify(async () => {
        seen.push("two");
      }),
    ]);

    expect(seen.sort()).toEqual(["one", "two"]);
    expect(pool.busyCount).toBe(0);
  });

  it("reports per-channel sequence and native XLM health without exposing signer objects", async () => {
    const pool = new ChannelPool([signer("A"), signer("B")]);
    const health = await pool.health({
      fetchSequence: async (address) => (address === "A" ? 4 : 5),
      fetchNativeBalance: async (address) => (address === "A" ? "12.5" : "0"),
    });

    expect(health).toEqual([
      { pub: "A", ok: true, balanceXlm: "12.5" },
      { pub: "B", ok: true, balanceXlm: "0" },
    ]);
    expect(JSON.stringify(health)).not.toContain("signAuthEntry");
  });
});
