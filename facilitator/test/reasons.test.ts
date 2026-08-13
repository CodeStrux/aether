import { describe, expect, it } from "vitest";
import { readdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { REASONS, isRejectionReason, reason } from "../src/reasons.js";
import { UPTO_REASON } from "@codestrux/upto-stellar";

const candidates = [
  "insufficient_funds",
  "invalid_exact_evm_payload_authorization_valid_after",
  "invalid_exact_evm_payload_authorization_valid_before",
  "invalid_exact_evm_payload_authorization_value_mismatch",
  "invalid_exact_evm_payload_signature",
  "invalid_exact_evm_payload_recipient_mismatch",
  "invalid_network",
  "invalid_payload",
  "invalid_payment_requirements",
  "invalid_scheme",
  "unsupported_scheme",
  "invalid_x402_version",
  "invalid_transaction_state",
  "unexpected_verify_error",
  "unexpected_settle_error",
  "network_mismatch",
  "verification_failed",
  "authentication_not_configured",
  "invalid_exact_stellar_expired_auth",
  "invalid_exact_stellar_payload_malformed",
  "invalid_exact_stellar_payload_wrong_operation",
  "invalid_exact_stellar_payload_wrong_function_name",
  "invalid_exact_stellar_payload_wrong_asset",
  "invalid_exact_stellar_payload_wrong_recipient",
  "invalid_exact_stellar_payload_wrong_amount",
  "invalid_exact_stellar_payload_fee_exceeds_maximum",
  "invalid_exact_stellar_payload_no_auth_entries",
  "invalid_exact_stellar_payload_missing_payer_signature",
  "invalid_exact_stellar_payload_unexpected_pending_signatures",
  "invalid_exact_stellar_signature_expiration_too_far",
  "invalid_exact_stellar_payload_unsupported_credential_type",
  "invalid_exact_stellar_payload_has_subinvocations",
  "invalid_exact_stellar_payload_facilitator_in_auth",
  "invalid_exact_stellar_payload_unsafe_tx_or_op_source",
  "invalid_exact_stellar_payload_simulation_failed",
  "invalid_exact_stellar_payload_multiple_transfers",
  "invalid_exact_stellar_payload_event_wrong_from",
  "invalid_exact_stellar_payload_event_wrong_to",
  "invalid_exact_stellar_payload_event_wrong_amount",
  "invalid_exact_stellar_payload_event_missing_contract_id",
  "invalid_exact_stellar_payload_event_wrong_asset",
  "invalid_exact_stellar_payload_no_transfer_events",
  "invalid_exact_stellar_payload_event_not_transfer",
  "invalid_exact_stellar_payload_facilitator_is_payer",
  "settle_exact_stellar_signer_selection_failed",
  "settle_exact_stellar_transaction_signing_failed",
  "settle_exact_stellar_fee_bump_signing_failed",
  "settle_exact_stellar_transaction_submission_failed",
  "settle_exact_stellar_transaction_failed",
  "invalid_discovery_query",
  "invalid_discovery_limit",
  "invalid_discovery_offset",
  "invalid_discovery_cursor",
  "invalid_discovery_filter",
  "discovery_unavailable",
  "bazaar_extension_malformed",
  "bazaar_schema_external_ref",
  "bazaar_schema_invalid",
  "bazaar_schema_missing_input",
  "bazaar_schema_input_type_unpinned",
  "bazaar_schema_too_complex",
  "bazaar_info_schema_mismatch",
  "bazaar_info_invalid",
  "bazaar_resource_url_invalid",
] as const;

describe("REASONS", () => {
  it("contains every known v2 and pinned Stellar rejection reason", () => {
    for (const candidate of candidates) {
      expect(REASONS).toContain(candidate);
      expect(isRejectionReason(candidate)).toBe(true);
    }
  });

  it("maps arbitrary upstream strings to a non-null registry fallback", () => {
    expect(reason("new_upstream_failure")).toBe("unexpected_settle_error");
    expect(reason(undefined, "verification")).toBe("verification_failed");
  });

  it("contains every reason emitted by the upto verifier and settlement path", () => {
    for (const candidate of Object.values(UPTO_REASON)) {
      expect(REASONS).toContain(candidate);
      expect(isRejectionReason(candidate)).toBe(true);
    }
  });

  it("keeps reason literals centralized in reasons.ts", async () => {
    const source = join(dirname(fileURLToPath(import.meta.url)), "..", "src");
    const offenders: string[] = [];
    const reasonLiteral = /["'`](?:invalid_[a-z0-9_]+|unexpected_[a-z0-9_]+|unsupported_[a-z0-9_]+|verification_failed|authentication_[a-z0-9_]+|insufficient_funds|settle_(?:exact|upto)[a-z0-9_]*|network_mismatch)["'`]/gu;
    for (const name of (await readdir(source)).filter((entry) => entry.endsWith(".ts") && entry !== "reasons.ts")) {
      const contents = await readFile(join(source, name), "utf8");
      for (const match of contents.matchAll(reasonLiteral)) offenders.push(`${name}:${match[0]}`);
    }
    expect(offenders).toEqual([]);
  });
});
