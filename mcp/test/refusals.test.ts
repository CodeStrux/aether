import { describe, expect, it } from "vitest";

import {
  BZR_CODE_DESCRIPTIONS,
  REFUSAL_CODE_DESCRIPTIONS,
  refusal,
} from "../src/refusals.js";

describe("refusal registry", () => {
  it("owns exactly the Bazaar vocabulary from f03", () => {
    expect(Object.keys(BZR_CODE_DESCRIPTIONS)).toEqual([
      "BZR-NOT-FOUND",
      "BZR-STALE",
      "BZR-INPUT-MISMATCH",
      "BZR-TYPE-UNSUPPORTED",
      "BZR-UPSTREAM",
    ]);
  });

  it("returns one deterministic non-retryable shape and preserves kit codes", () => {
    expect(refusal("BZR-TYPE-UNSUPPORTED")).toEqual({
      status: "refused",
      code: "BZR-TYPE-UNSUPPORTED",
      reason: BZR_CODE_DESCRIPTIONS["BZR-TYPE-UNSUPPORTED"],
      retryable: false,
    });
    expect(refusal("POL-MAX")).toEqual({
      status: "refused",
      code: "POL-MAX",
      reason: REFUSAL_CODE_DESCRIPTIONS["POL-MAX"],
      retryable: false,
    });
    expect(Object.isFrozen(REFUSAL_CODE_DESCRIPTIONS)).toBe(true);
  });
});
