type QueryParameter = Readonly<{
  description: string;
  example: string;
}>;

type JsonOutput = Readonly<{
  type: "json";
  example: Record<string, unknown>;
}>;

export type DiscoveryConfig = Readonly<{
  method: "GET" | "HEAD" | "DELETE";
  query: Readonly<Record<string, QueryParameter>>;
  output: JsonOutput;
  routeTemplate?: string;
}>;

type JsonSchema = Readonly<Record<string, unknown>>;

export type BazaarDiscovery = Readonly<{
  bazaar: Readonly<{
    info: Readonly<{
      input: Readonly<{
        type: "http";
        method: DiscoveryConfig["method"];
        queryParams: Readonly<Record<string, string>>;
      }>;
      output: JsonOutput;
    }>;
    schema: JsonSchema;
    routeTemplate?: string;
  }>;
}>;

/**
 * Declare Bazaar metadata once, deriving the example input and its JSON Schema
 * from the documented query parameters so they cannot silently drift apart.
 */
export const declareDiscovery = (config: DiscoveryConfig): BazaarDiscovery => {
  const queryParams = Object.fromEntries(
    Object.entries(config.query).map(([name, parameter]) => [name, parameter.example]),
  );
  const queryProperties = Object.fromEntries(
    Object.entries(config.query).map(([name, parameter]) => [
      name,
      { type: "string", description: parameter.description },
    ]),
  );

  return {
    bazaar: {
      info: {
        input: { type: "http", method: config.method, queryParams },
        output: config.output,
      },
      schema: {
        $schema: "https://json-schema.org/draft/2020-12/schema",
        type: "object",
        properties: {
          input: {
            type: "object",
            properties: {
              type: { type: "string", const: "http" },
              method: { type: "string", enum: ["GET", "HEAD", "DELETE"] },
              queryParams: {
                type: "object",
                properties: queryProperties,
                required: Object.keys(config.query),
                additionalProperties: false,
              },
            },
            required: ["type", "method"],
            additionalProperties: false,
          },
          output: {
            type: "object",
            properties: { type: { type: "string" }, example: {} },
            required: ["type"],
          },
        },
        required: ["input"],
      },
      ...(config.routeTemplate === undefined ? {} : { routeTemplate: config.routeTemplate }),
    },
  };
};
