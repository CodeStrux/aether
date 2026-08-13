import type { LookupFunction } from "node:net";

import { describe, expect, it, vi } from "vitest";

import {
  ResourceTargetError,
  createPinnedLookup,
  publicResourceFetch,
} from "../src/resource-fetch.js";

const resolvedLookup = (
  addresses: readonly Readonly<{ address: string; family: 4 | 6 }>[],
): LookupFunction => ((_hostname, _options, callback) => {
  callback(null, [...addresses]);
}) as LookupFunction;

describe("public resource egress", () => {
  it("rejects private, loopback, link-local, metadata, and mapped addresses", async () => {
    for (const address of [
      "10.0.0.1",
      "127.0.0.1",
      "169.254.169.254",
      "192.168.1.1",
      "::1",
      "fc00::1",
      "fe80::1",
      "::ffff:127.0.0.1",
    ]) {
      const family = address.includes(":") ? 6 : 4;
      const lookup = createPinnedLookup([], resolvedLookup([{ address, family }]));
      await expect(new Promise((resolve, reject) => {
        lookup("seller.example", { all: true }, (error, result) => {
          if (error) reject(error);
          else resolve(result);
        });
      })).rejects.toBeInstanceOf(ResourceTargetError);
    }
  });

  it("pins public DNS answers and rejects a mixed public/private answer set", async () => {
    const publicLookup = createPinnedLookup([], resolvedLookup([
      { address: "93.184.216.34", family: 4 },
    ]));
    await expect(new Promise((resolve, reject) => {
      publicLookup("seller.example", { all: true }, (error, result) => {
        if (error) reject(error);
        else resolve(result);
      });
    })).resolves.toEqual([{ address: "93.184.216.34", family: 4 }]);

    const mixedLookup = createPinnedLookup([], resolvedLookup([
      { address: "93.184.216.34", family: 4 },
      { address: "127.0.0.1", family: 4 },
    ]));
    await expect(new Promise((resolve, reject) => {
      mixedLookup("seller.example", { all: true }, (error, result) => {
        if (error) reject(error);
        else resolve(result);
      });
    })).rejects.toBeInstanceOf(ResourceTargetError);
  });

  it("rejects a private IP literal before opening a request", async () => {
    const request = vi.fn();
    const fetchLike = publicResourceFetch({
      allowedPrivateHosts: [],
      httpRequest: request as never,
      httpsRequest: request as never,
    });

    await expect(fetchLike("https://169.254.169.254/latest/meta-data"))
      .rejects.toBeInstanceOf(ResourceTargetError);
    expect(request).not.toHaveBeenCalled();
  });

  it("rejects cleartext public resources before opening a request", async () => {
    const request = vi.fn();
    const fetchLike = publicResourceFetch({
      allowedPrivateHosts: [],
      httpRequest: request as never,
      httpsRequest: request as never,
    });

    await expect(fetchLike("http://93.184.216.34/paid"))
      .rejects.toBeInstanceOf(ResourceTargetError);
    expect(request).not.toHaveBeenCalled();
  });

  it("uses the vetted DNS result as the dial lookup with no second resolution", async () => {
    let calls = 0;
    const lookup = createPinnedLookup([], ((_hostname, _options, callback) => {
      calls += 1;
      callback(null, [{ address: "93.184.216.34", family: 4 }]);
    }) as LookupFunction);

    await expect(new Promise((resolve, reject) => {
      lookup("seller.example", { all: false }, (error, address, family) => {
        if (error) reject(error);
        else resolve({ address, family });
      });
    })).resolves.toEqual({ address: "93.184.216.34", family: 4 });
    expect(calls).toBe(1);
  });

  it("allows an exact operator-configured private host for local PLAY", async () => {
    const lookup = createPinnedLookup(
      ["seller.internal"],
      resolvedLookup([{ address: "127.0.0.1", family: 4 }]),
    );
    await expect(new Promise((resolve, reject) => {
      lookup("seller.internal", { all: true }, (error, result) => {
        if (error) reject(error);
        else resolve(result);
      });
    })).resolves.toEqual([{ address: "127.0.0.1", family: 4 }]);
  });
});
