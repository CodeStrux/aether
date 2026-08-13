import { describe, expect, it } from "vitest";

import { withExtensionResponse } from "../src/bazaar/extension-response.js";

function decode(response: Response): unknown {
  const encoded = response.headers.get("extension-responses");
  return encoded ? JSON.parse(Buffer.from(encoded, "base64").toString("utf8")) : undefined;
}

describe("withExtensionResponse", () => {
  it.each([
    [{ status: "processing" as const }, { bazaar: { status: "processing" } }],
    [{ status: "success" as const }, { bazaar: { status: "success" } }],
    [
      { status: "rejected" as const, rejectedReason: "bazaar_schema_external_ref" as const },
      { bazaar: { status: "rejected", rejectedReason: "bazaar_schema_external_ref" } },
    ],
  ])("base64-encodes the spec object for %s", (outcome, expected) => {
    const original = new Response(JSON.stringify({ ok: true }), {
      headers: { "content-type": "application/json", "x-existing": "kept" },
    });
    const response = withExtensionResponse(original, outcome);

    expect(decode(response)).toEqual(expected);
    expect(response.headers.get("x-existing")).toBe("kept");
  });

  it("does not add a header when the extension was absent", () => {
    const response = withExtensionResponse(new Response("ok"), undefined);

    expect(response.headers.has("extension-responses")).toBe(false);
  });
});
