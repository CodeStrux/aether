const V2_REASONS = [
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
] as const;

const STELLAR_REASONS = [
  "network_mismatch",
  "verification_failed",
  "authentication_not_configured",
  "invalid_exact_stellar_expired_auth",
  "invalid_exact_stellar_payload_event_missing_contract_id",
  "invalid_exact_stellar_payload_event_not_transfer",
  "invalid_exact_stellar_payload_event_wrong_amount",
  "invalid_exact_stellar_payload_event_wrong_asset",
  "invalid_exact_stellar_payload_event_wrong_from",
  "invalid_exact_stellar_payload_event_wrong_to",
  "invalid_exact_stellar_payload_facilitator_in_auth",
  "invalid_exact_stellar_payload_facilitator_is_payer",
  "invalid_exact_stellar_payload_fee_exceeds_maximum",
  "invalid_exact_stellar_payload_has_subinvocations",
  "invalid_exact_stellar_payload_malformed",
  "invalid_exact_stellar_payload_missing_payer_signature",
  "invalid_exact_stellar_payload_multiple_transfers",
  "invalid_exact_stellar_payload_no_auth_entries",
  "invalid_exact_stellar_payload_no_transfer_events",
  "invalid_exact_stellar_payload_simulation_failed",
  "invalid_exact_stellar_payload_unexpected_pending_signatures",
  "invalid_exact_stellar_payload_unsafe_tx_or_op_source",
  "invalid_exact_stellar_payload_unsupported_credential_type",
  "invalid_exact_stellar_payload_wrong_amount",
  "invalid_exact_stellar_payload_wrong_asset",
  "invalid_exact_stellar_payload_wrong_function_name",
  "invalid_exact_stellar_payload_wrong_operation",
  "invalid_exact_stellar_payload_wrong_recipient",
  "invalid_exact_stellar_signature_expiration_too_far",
  "settle_exact_stellar_signer_selection_failed",
  "settle_exact_stellar_transaction_signing_failed",
  "settle_exact_stellar_fee_bump_signing_failed",
  "settle_exact_stellar_transaction_submission_failed",
  "settle_exact_stellar_transaction_failed",
] as const;

const UPTO_STELLAR_REASONS = [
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
  "invalid_upto_stellar_approved_allowance_mismatch",
  "invalid_upto_stellar_payload_event_missing_contract_id",
  "invalid_upto_stellar_payload_event_not_transfer",
  "invalid_upto_stellar_payload_event_wrong_asset",
  "invalid_upto_stellar_payload_event_wrong_from",
  "invalid_upto_stellar_payload_event_wrong_to",
  "invalid_upto_stellar_payload_event_wrong_amount",
  "invalid_upto_stellar_payload_no_transfer_events",
  "invalid_upto_stellar_payload_multiple_transfers",
  "settle_upto_stellar_transaction_signing_failed",
  "settle_upto_stellar_fee_bump_signing_failed",
  "settle_upto_stellar_approval_submission_failed",
  "settle_upto_stellar_approval_failed",
  "settle_upto_stellar_transfer_submission_failed",
  "settle_upto_stellar_transfer_failed",
] as const;

const BINDING_FIELDS = [
  "network", "asset", "method", "arguments", "from", "to", "payee", "amount", "resource",
  "resource_url", "authorization", "unknown", "sponsored_source",
  "operation_count", "envelope_signatures", "timeout", "operation_type", "operation_source",
  "authorization_entry_count", "authorization_signer", "authorization_expiration", "current_ledger",
  "authorization_method", "authorization_sub_invocations", "authorization_signature", "invocation",
] as const;

const BINDING_REASONS = BINDING_FIELDS.map(
  (field) => `invalid_exact_stellar_binding_${field}` as const,
);

const BAZAAR_REASONS = [
  "invalid_discovery_query",
  "invalid_discovery_limit",
  "invalid_discovery_offset",
  "invalid_discovery_cursor",
  "invalid_discovery_filter",
  "discovery_unavailable",
  "bazaar_extension_malformed",
  "bazaar_schema_external_ref",
  "bazaar_schema_unsafe_regex",
  "bazaar_schema_unsafe_keyword",
  "bazaar_schema_invalid",
  "bazaar_schema_missing_input",
  "bazaar_schema_input_type_unpinned",
  "bazaar_schema_too_complex",
  "bazaar_info_schema_mismatch",
  "bazaar_info_invalid",
  "bazaar_info_too_complex",
  "bazaar_resource_url_invalid",
] as const;

/** The sole source of wire-safe rejection reason strings. */
export const REASONS = Object.freeze([
  ...V2_REASONS,
  ...STELLAR_REASONS,
  ...UPTO_STELLAR_REASONS,
  ...BINDING_REASONS,
  ...BAZAAR_REASONS,
]);
export type RejectionReason = (typeof REASONS)[number];

/** Named accessors keep rejection strings out of every other service module. */
export const REASON = Object.freeze({
  INSUFFICIENT_FUNDS: "insufficient_funds",
  INVALID_NETWORK: "invalid_network",
  NETWORK_MISMATCH: "network_mismatch",
  INVALID_PAYLOAD: "invalid_payload",
  INVALID_PAYMENT_REQUIREMENTS: "invalid_payment_requirements",
  INVALID_SCHEME: "invalid_scheme",
  INVALID_X402_VERSION: "invalid_x402_version",
  INVALID_TRANSACTION_STATE: "invalid_transaction_state",
  UNEXPECTED_VERIFY_ERROR: "unexpected_verify_error",
  UNEXPECTED_SETTLE_ERROR: "unexpected_settle_error",
  VERIFICATION_FAILED: "verification_failed",
  AUTHENTICATION_NOT_CONFIGURED: "authentication_not_configured",
  INVALID_EXACT_STELLAR_EXPIRED_AUTH: "invalid_exact_stellar_expired_auth",
  INVALID_EXACT_STELLAR_PAYLOAD_MALFORMED: "invalid_exact_stellar_payload_malformed",
  INVALID_EXACT_STELLAR_PAYLOAD_SIMULATION_FAILED: "invalid_exact_stellar_payload_simulation_failed",
  INVALID_UPTO_STELLAR_PAYLOAD_MALFORMED: "invalid_upto_stellar_payload_malformed",
  INVALID_UPTO_STELLAR_PAYLOAD_SIMULATION_FAILED: "invalid_upto_stellar_payload_simulation_failed",
  INVALID_UPTO_STELLAR_PAYLOAD_FEE_EXCEEDS_MAXIMUM: "invalid_upto_stellar_payload_fee_exceeds_maximum",
  INVALID_UPTO_STELLAR_PAYER_TRUSTLINE_MISSING: "invalid_upto_stellar_payer_trustline_missing",
  INVALID_UPTO_STELLAR_RECIPIENT_TRUSTLINE_MISSING: "invalid_upto_stellar_recipient_trustline_missing",
  SETTLE_EXACT_STELLAR_TRANSACTION_SUBMISSION_FAILED: "settle_exact_stellar_transaction_submission_failed",
  SETTLE_EXACT_STELLAR_TRANSACTION_FAILED: "settle_exact_stellar_transaction_failed",
  SETTLE_UPTO_STELLAR_APPROVAL_SUBMISSION_FAILED: "settle_upto_stellar_approval_submission_failed",
  SETTLE_UPTO_STELLAR_APPROVAL_FAILED: "settle_upto_stellar_approval_failed",
  SETTLE_UPTO_STELLAR_TRANSFER_SUBMISSION_FAILED: "settle_upto_stellar_transfer_submission_failed",
  SETTLE_UPTO_STELLAR_TRANSFER_FAILED: "settle_upto_stellar_transfer_failed",
  SETTLE_UPTO_STELLAR_TRANSACTION_SIGNING_FAILED: "settle_upto_stellar_transaction_signing_failed",
  SETTLE_UPTO_STELLAR_FEE_BUMP_SIGNING_FAILED: "settle_upto_stellar_fee_bump_signing_failed",
  INVALID_DISCOVERY_QUERY: "invalid_discovery_query",
  INVALID_DISCOVERY_LIMIT: "invalid_discovery_limit",
  INVALID_DISCOVERY_OFFSET: "invalid_discovery_offset",
  INVALID_DISCOVERY_CURSOR: "invalid_discovery_cursor",
  INVALID_DISCOVERY_FILTER: "invalid_discovery_filter",
  DISCOVERY_UNAVAILABLE: "discovery_unavailable",
  BAZAAR_EXTENSION_MALFORMED: "bazaar_extension_malformed",
  BAZAAR_SCHEMA_EXTERNAL_REF: "bazaar_schema_external_ref",
  BAZAAR_SCHEMA_UNSAFE_REGEX: "bazaar_schema_unsafe_regex",
  BAZAAR_SCHEMA_UNSAFE_KEYWORD: "bazaar_schema_unsafe_keyword",
  BAZAAR_SCHEMA_INVALID: "bazaar_schema_invalid",
  BAZAAR_SCHEMA_MISSING_INPUT: "bazaar_schema_missing_input",
  BAZAAR_SCHEMA_INPUT_TYPE_UNPINNED: "bazaar_schema_input_type_unpinned",
  BAZAAR_SCHEMA_TOO_COMPLEX: "bazaar_schema_too_complex",
  BAZAAR_INFO_SCHEMA_MISMATCH: "bazaar_info_schema_mismatch",
  BAZAAR_INFO_INVALID: "bazaar_info_invalid",
  BAZAAR_INFO_TOO_COMPLEX: "bazaar_info_too_complex",
  BAZAAR_RESOURCE_URL_INVALID: "bazaar_resource_url_invalid",
} as const satisfies Record<string, RejectionReason>);

const knownReasons = new Set<string>(REASONS);

export function bindingReason(field: string): RejectionReason {
  const normalized = field
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  const candidate = `invalid_exact_stellar_binding_${normalized || "unknown"}`;
  const fallback = "invalid_exact_stellar_binding_unknown";
  return knownReasons.has(candidate) ? (candidate as RejectionReason) : fallback;
}

export function isRejectionReason(value: unknown): value is RejectionReason {
  return typeof value === "string" && knownReasons.has(value);
}

/** Convert untrusted upstream strings to a non-null, wire-safe reason. */
export function reason(value: unknown, phase: "verification" | "settlement" = "settlement"): RejectionReason {
  if (isRejectionReason(value)) return value;
  return phase === "verification" ? REASON.VERIFICATION_FAILED : REASON.UNEXPECTED_SETTLE_ERROR;
}
