import { describe, expect, it } from "vitest";

import { createApp } from "../src/app.js";

describe("createApp", () => {
  it("reports the scaffold health shape without a database", async () => {
    const response = await createApp({}).request("/health");

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      status: "ok",
      service: "x402-stellar-facilitator",
      networks: [],
      db: "not_configured",
    });
  });

  it("reports degraded health when the database check fails", async () => {
    const app = createApp({
      checkDb: async () => {
        throw new Error("database unavailable");
      },
    });

    const response = await app.request("/health");

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      status: "degraded",
      service: "x402-stellar-facilitator",
      networks: [],
      db: "error",
    });
  });

  it("returns JSON for unknown routes", async () => {
    const response = await createApp({}).request("/missing");

    expect(response.status).toBe(404);
    expect(response.headers.get("content-type")).toContain("application/json");
    await expect(response.json()).resolves.toEqual({ error: "not_found" });
  });
});
