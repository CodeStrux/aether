import { fail, SellerDiscoveryError } from "./errors.js";
import type {
  BazaarDiscovery,
  DiscoveryConfig,
  RequirementsWithDiscovery,
  ResourceServerRequirements,
} from "./types.js";
import { cloneJson, validateConfig, validateDeclaration, validateResource } from "./validate.js";

export { SellerDiscoveryError } from "./errors.js";
export type {
  BazaarDiscovery,
  DiscoveryConfig,
  DiscoveryOutput,
  JsonPrimitive,
  JsonSchema,
  JsonValue,
  QueryParameter,
  RequirementsWithDiscovery,
  ResourceServerRequirements,
} from "./types.js";

/** Build Bazaar info and JSON Schema from one typed, parameter-documented declaration. */
export const declareDiscovery = (config: DiscoveryConfig): BazaarDiscovery => {
  validateConfig(config);
  const parameters = Object.entries(config.query);
  const queryParams = Object.fromEntries(
    parameters.map(([name, parameter]) => [name, parameter.example]),
  );
  const queryProperties = Object.fromEntries(
    parameters.map(([name, parameter]) => [
      name,
      { type: "string", description: parameter.description },
    ]),
  );
  const requiredParameters = parameters
    .filter(([, parameter]) => parameter.required !== false)
    .map(([name]) => name);
  const output = {
    type: config.output.type,
    ...(config.output.format === undefined ? {} : { format: config.output.format }),
    example: cloneJson(config.output.example),
  };
  const outputProperties = {
    type: { type: "string", const: output.type },
    ...(output.format === undefined ? {} : {
      format: { type: "string", const: output.format },
    }),
    example: {},
  };
  const outputRequired = ["type", ...(output.format === undefined ? [] : ["format"]), "example"];

  return {
    bazaar: {
      info: {
        input: { type: "http", method: config.method, queryParams },
        output,
      },
      schema: {
        $schema: "https://json-schema.org/draft/2020-12/schema",
        type: "object",
        properties: {
          input: {
            type: "object",
            properties: {
              type: { type: "string", const: "http" },
              method: { type: "string", const: config.method },
              queryParams: {
                type: "object",
                properties: queryProperties,
                required: requiredParameters,
                additionalProperties: false,
              },
            },
            required: ["type", "method", "queryParams"],
            additionalProperties: false,
          },
          output: {
            type: "object",
            properties: outputProperties,
            required: outputRequired,
            additionalProperties: false,
          },
        },
        required: ["input", "output"],
        additionalProperties: false,
      },
      ...(config.routeTemplate === undefined ? {} : { routeTemplate: config.routeTemplate }),
    },
  };
};

/** Validate and attach a declaration without mutating the kit requirements object. */
export const withDiscovery = <T extends ResourceServerRequirements>(
  requirements: T,
  declaration: BazaarDiscovery,
): RequirementsWithDiscovery<T> => {
  if (requirements === null || typeof requirements !== "object" || Array.isArray(requirements)) {
    fail("invalid_requirements");
  }
  const existing = requirements.extensions;
  if (existing !== undefined && (existing === null || typeof existing !== "object" || Array.isArray(existing))) {
    fail("invalid_requirements");
  }
  if (existing !== undefined && Object.prototype.hasOwnProperty.call(existing, "bazaar")) {
    fail("bazaar_collision");
  }
  validateResource(requirements.resource);
  validateDeclaration(declaration);
  return {
    ...requirements,
    resource: { ...requirements.resource },
    extensions: { ...(existing ?? {}), ...declaration },
  } as RequirementsWithDiscovery<T>;
};

// Keep the runtime export live for instanceof while retaining the named re-export above.
void SellerDiscoveryError;
