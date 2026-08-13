import {
  POLICY_CODE_DESCRIPTIONS,
  type PolicyCode,
} from "x402-stellar-kit";

export const BZR_CODE_DESCRIPTIONS = Object.freeze({
  "BZR-NOT-FOUND": "The selected Bazaar listing was not found.",
  "BZR-STALE": "The selected Bazaar listing changed since discovery; search again before proceeding.",
  "BZR-INPUT-MISMATCH": "The caller input does not match the listing's declared schema or request shape.",
  "BZR-TYPE-UNSUPPORTED": "MCP listings are discoverable but cannot be proxied by bazaar_call v1.",
  "BZR-UPSTREAM": "An upstream service was unreachable or returned an invalid response.",
} as const);

export type BazaarCode = keyof typeof BZR_CODE_DESCRIPTIONS;
export type RefusalCode = BazaarCode | PolicyCode;

export const REFUSAL_CODE_DESCRIPTIONS: Readonly<Record<RefusalCode, string>> = Object.freeze({
  ...POLICY_CODE_DESCRIPTIONS,
  ...BZR_CODE_DESCRIPTIONS,
});

export type ToolRefusal = Readonly<{
  status: "refused";
  code: RefusalCode;
  reason: string;
  retryable: false;
}>;

export const refusal = (code: RefusalCode): ToolRefusal => Object.freeze({
  status: "refused",
  code,
  reason: REFUSAL_CODE_DESCRIPTIONS[code],
  retryable: false,
});
