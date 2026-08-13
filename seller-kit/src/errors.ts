export type SellerDiscoveryErrorCode =
  | "invalid_configuration"
  | "invalid_parameter"
  | "invalid_output"
  | "invalid_route_template"
  | "invalid_requirements"
  | "invalid_resource_url"
  | "invalid_metadata"
  | "bazaar_collision"
  | "malformed_declaration"
  | "invalid_schema"
  | "unsafe_schema"
  | "schema_too_complex"
  | "info_too_complex"
  | "missing_input_schema"
  | "unpinned_input_type"
  | "info_schema_mismatch"
  | "invalid_info";

const MESSAGES: Readonly<Record<SellerDiscoveryErrorCode, string>> = {
  invalid_configuration: "Discovery configuration is invalid.",
  invalid_parameter: "A discovery parameter is invalid.",
  invalid_output: "The discovery output is invalid.",
  invalid_route_template: "The Bazaar route template is invalid.",
  invalid_requirements: "Resource server requirements are invalid.",
  invalid_resource_url: "The resource URL is invalid.",
  invalid_metadata: "Resource metadata would be dropped by the Bazaar.",
  bazaar_collision: "A Bazaar extension is already attached.",
  malformed_declaration: "The Bazaar declaration is malformed.",
  invalid_schema: "The Bazaar schema is invalid.",
  unsafe_schema: "The Bazaar schema uses an unsafe construct.",
  schema_too_complex: "The Bazaar schema exceeds complexity limits.",
  info_too_complex: "The Bazaar example exceeds complexity limits.",
  missing_input_schema: "The Bazaar schema does not require input.",
  unpinned_input_type: "The Bazaar schema does not pin the input type.",
  info_schema_mismatch: "The Bazaar example does not match its schema.",
  invalid_info: "The Bazaar example has an invalid shape.",
};

/** A stable, value-free validation failure suitable for build tooling. */
export class SellerDiscoveryError extends Error {
  readonly code: SellerDiscoveryErrorCode;

  constructor(code: SellerDiscoveryErrorCode) {
    super(MESSAGES[code]);
    this.name = "SellerDiscoveryError";
    this.code = code;
  }
}

export const fail = (code: SellerDiscoveryErrorCode): never => {
  throw new SellerDiscoveryError(code);
};
