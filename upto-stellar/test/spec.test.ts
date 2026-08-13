import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const specPath = resolve(packageRoot, "spec", "scheme_upto_stellar.md");

const requiredReasons = [
  "invalid_upto_stellar_payload_malformed",
  "invalid_upto_stellar_payload_wrong_operation",
  "invalid_upto_stellar_payload_wrong_function_name",
  "invalid_upto_stellar_payload_wrong_asset",
  "invalid_upto_stellar_payload_wrong_spender",
  "invalid_upto_stellar_payload_wrong_amount",
  "invalid_upto_stellar_payload_wrong_expiration_ledger",
  "invalid_upto_stellar_payload_wrong_argument_type",
  "invalid_upto_stellar_payload_no_auth_entries",
  "invalid_upto_stellar_payload_missing_payer_signature",
  "invalid_upto_stellar_payload_unsupported_credential_type",
  "invalid_upto_stellar_payload_has_subinvocations",
  "invalid_upto_stellar_payload_authorization_mismatch",
  "invalid_upto_stellar_payload_unsafe_tx_or_op_source",
  "invalid_upto_stellar_payload_facilitator_is_payer",
  "invalid_upto_stellar_payload_expired_auth",
  "invalid_upto_stellar_payload_authorization_valid_after",
  "invalid_upto_stellar_payload_authorization_deadline",
  "invalid_upto_stellar_signature_expiration_too_far",
  "invalid_upto_stellar_payload_simulation_failed",
  "invalid_upto_stellar_payload_fee_exceeds_maximum",
  "invalid_upto_stellar_payer_trustline_missing",
  "invalid_upto_stellar_recipient_trustline_missing",
  "invalid_upto_stellar_prior_allowance",
  "invalid_upto_stellar_payload_settlement_exceeds_amount",
  "invalid_upto_stellar_allowance_below_settlement",
] as const;

describe("scheme_upto_stellar.md", () => {
  it("addresses every new-network authoring requirement", async () => {
    const spec = await readFile(specPath, "utf8");

    for (const text of [
      "# Scheme: `upto` on `Stellar`",
      "## Versions supported",
      "## Supported networks",
      "## Summary",
      "## Core properties and enforcement",
      "## Trust model of allowance mode",
      "## Protocol flow",
      "## Wire format",
      "## Verification",
      "## Settlement",
      "## SettlementResponse",
      "## Error reasons",
      "## Account preconditions",
      "## Future modes",
      "## Test vectors",
      "## Appendix: smart-account `__check_auth`",
      "stellar:testnet",
      "stellar:pubnet",
      "x402Version: 2",
      "SEP-41",
      "atomic units",
      "no new facilitator endpoints",
      "estimatedLedgerSeconds",
      "fallback value of `5`",
      "MUST NOT use a sequential account nonce",
    ]) expect(spec).toContain(text);

    for (const field of ["mode", "spender", "validAfter", "deadline"]) {
      expect(spec).toContain(`\`${field}\``);
    }
    expect(spec).toContain("scvAddress");
    expect(spec).toContain("scvI128");
    expect(spec).toContain("scvU32");
    expect(spec).toContain("simulate");
  });

  it("states the five properties and the weaker enforcement boundary without varnish", async () => {
    const spec = await readFile(specPath, "utf8");

    for (const property of [
      "Single-use authorization",
      "Time-bound authorization",
      "Recipient binding",
      "Maximum amount enforcement",
      "Phase-dependent `amount` semantics",
    ]) expect(spec).toContain(property);
    expect(spec).toMatch(/On-chain[\s\S]*Facilitator-enforced/u);
    expect(spec).toContain("spend up to MAX to any recipient before the deadline");
    expect(spec).toContain("nothing on-chain prevents a second `transfer_from`");
    expect(spec).toContain("full allowance remains live until `expiration_ledger`");
    expect(spec).toContain("adds no capability beyond the first two weaknesses");
    expect(spec).toContain("short deadlines");
    expect(spec).toContain("right-sized MAX");
    expect(spec).toContain("verify the spender against `/supported`");
  });

  it("makes the two-transaction phase rule and recovery behavior normative", async () => {
    const spec = await readFile(specPath, "utf8");

    expect(spec).toContain("exactly one operation");
    expect(spec).toContain("two sequential transactions");
    expect(spec).toContain("approximately two ledgers");
    expect(spec).toContain("two network fees");
    expect(spec).toContain("`submitting` → `approved` → `settled` or `failed`");
    expect(spec).toContain("MUST NOT submit a second `approve`");
    expect(spec).toContain("MUST re-verify the client signature against MAX");
    expect(spec).toContain("MUST NOT verify that signature against actual");
    expect(spec).toContain("`actual = 0`");
    expect(spec).toContain('`transaction: ""`');
    expect(spec).toContain('`amount: "0"`');
    expect(spec).toContain("Every well-formed `upto` settlement response MUST include `amount`");
    expect(spec).toContain("https://developers.stellar.org/docs/learn/fundamentals/transactions/list-of-operations");
  });

  it("enumerates roles, future surfaces, errors, and committed vectors", async () => {
    const spec = await readFile(specPath, "utf8");

    for (const role of ["Payer", "Resource server", "Recipient (`payTo`)", "Facilitator"]) {
      expect(spec).toContain(role);
    }
    for (const future of ["`mode: \"escrow\"`", "`capture`", "`void`", "`settle_batch`", "`__check_auth`"]) {
      expect(spec).toContain(future);
    }
    for (const reason of requiredReasons) expect(spec).toContain(reason);
    for (const fixture of [
      "fixtures/valid-authorize-100-settle-37.json",
      "fixtures/over-max.json",
      "fixtures/expired.json",
      "fixtures/spender-mismatch.json",
    ]) expect(spec).toContain(fixture);
  });
});
