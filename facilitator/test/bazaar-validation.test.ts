import { describe, expect, it } from "vitest";

import { validatedRouteTemplate } from "../src/bazaar/route-template.js";
import { sanitizeResourceMetadata } from "../src/bazaar/soft-drop.js";
import { validateBazaarExtension } from "../src/bazaar/validate.js";

type JsonRecord = Record<string, unknown>;

const inputSchema = (type: "http" | "mcp", properties: JsonRecord, required: string[]) => ({
  type: "object",
  properties: {
    type: { type: "string", const: type },
    ...properties,
  },
  required: ["type", ...required],
  additionalProperties: true,
});

const extension = (info: JsonRecord, input: JsonRecord): JsonRecord => ({
  info,
  schema: {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    type: "object",
    properties: {
      input,
      output: {
        type: "object",
        properties: { type: { type: "string" }, example: {} },
        required: ["type"],
      },
    },
    required: ["input"],
  },
});

const payload = (bazaar: unknown): JsonRecord => ({
  x402Version: 2,
  resource: { url: "https://seller.example/convert?from=USD&to=CRC" },
  extensions: { bazaar },
});

describe("validateBazaarExtension", () => {
  it("returns undefined when Bazaar was not present", () => {
    expect(validateBazaarExtension({ extensions: {} })).toBeUndefined();
  });

  it.each([
    {
      name: "HTTP query",
      info: { input: { type: "http", method: "GET", queryParams: { city: "San Jose" } } },
      schema: inputSchema("http", {
        method: { type: "string", enum: ["GET", "HEAD", "DELETE"] },
        queryParams: { type: "object" },
      }, ["method"]),
      type: "http",
    },
    {
      name: "HTTP body",
      info: {
        input: { type: "http", method: "POST", bodyType: "json", body: { query: "stellar" } },
        output: { type: "json", example: { results: [] } },
      },
      schema: inputSchema("http", {
        method: { type: "string", enum: ["POST", "PUT", "PATCH"] },
        bodyType: { type: "string", enum: ["json", "form-data", "text"] },
        body: { type: ["object", "string"] },
      }, ["method", "bodyType", "body"]),
      type: "http",
    },
    {
      name: "MCP",
      info: {
        input: {
          type: "mcp",
          toolName: "quote_asset",
          inputSchema: { type: "object", properties: { asset: { type: "string" } } },
        },
      },
      schema: inputSchema("mcp", {
        toolName: { type: "string" },
        inputSchema: { type: "object" },
        transport: { type: "string", enum: ["streamable-http", "sse"] },
      }, ["toolName", "inputSchema"]),
      type: "mcp",
    },
  ])("accepts valid $name discovery info", ({ info, schema, type }) => {
    const result = validateBazaarExtension(payload(extension(info, schema)));

    expect(result).toMatchObject({ valid: true, value: { type } });
    if (type === "mcp" && result?.valid) {
      expect(result.value.info.input).toMatchObject({ transport: "streamable-http" });
    }
  });

  it.each([
    {
      name: "does not require input",
      mutate(schema: JsonRecord) { schema.required = []; },
      reason: "bazaar_schema_missing_input",
    },
    {
      name: "does not require the input type",
      mutate(schema: JsonRecord) {
        ((schema.properties as JsonRecord).input as JsonRecord).required = ["method"];
      },
      reason: "bazaar_schema_input_type_unpinned",
    },
    {
      name: "does not pin input.type with const",
      mutate(schema: JsonRecord) {
        const input = (schema.properties as JsonRecord).input as JsonRecord;
        ((input.properties as JsonRecord).type as JsonRecord).const = undefined;
      },
      reason: "bazaar_schema_input_type_unpinned",
    },
    {
      name: "pins the wrong input.type",
      mutate(schema: JsonRecord) {
        const input = (schema.properties as JsonRecord).input as JsonRecord;
        ((input.properties as JsonRecord).type as JsonRecord).const = "mcp";
      },
      reason: "bazaar_schema_input_type_unpinned",
    },
    {
      name: "uses another JSON Schema draft",
      mutate(schema: JsonRecord) { schema.$schema = "http://json-schema.org/draft-07/schema#"; },
      reason: "bazaar_schema_invalid",
    },
    {
      name: "does not validate info",
      mutate(schema: JsonRecord) {
        const input = (schema.properties as JsonRecord).input as JsonRecord;
        ((input.properties as JsonRecord).method as JsonRecord).enum = ["DELETE"];
      },
      reason: "bazaar_info_schema_mismatch",
    },
  ])("rejects a schema that $name", ({ mutate, reason }) => {
    const ext = extension(
      { input: { type: "http", method: "GET" } },
      inputSchema("http", { method: { type: "string", enum: ["GET"] } }, ["method"]),
    );
    mutate(ext.schema as JsonRecord);

    expect(validateBazaarExtension(payload(ext))).toEqual({ valid: false, reason });
  });

  it.each([
    "https://schemas.example/input.json",
    "file:///etc/passwd",
    "schemas/input.json",
    "../input.json",
  ])("rejects external or relative schema reference %s", (reference) => {
    const ext = extension(
      { input: { type: "http", method: "GET" } },
      inputSchema("http", { method: { type: "string", enum: ["GET"] } }, ["method"]),
    );
    (ext.schema as JsonRecord).$defs = { hostile: { $ref: reference } };

    expect(validateBazaarExtension(payload(ext))).toEqual({
      valid: false,
      reason: "bazaar_schema_external_ref",
    });
  });

  it.each([42, null, {}, []])("rejects a non-string $ref/$id value (%j)", (value) => {
    const ext = extension(
      { input: { type: "http", method: "GET" } },
      inputSchema("http", { method: { type: "string", enum: ["GET"] } }, ["method"]),
    );
    (ext.schema as JsonRecord).$defs = { hostile: { $id: value } };

    expect(validateBazaarExtension(payload(ext))).toEqual({
      valid: false,
      reason: "bazaar_schema_external_ref",
    });
  });

  it("allows resolvable same-document fragments", () => {
    const ext = extension(
      { input: { type: "http", method: "GET" } },
      inputSchema("http", { method: { $ref: "#/$defs/method" } }, ["method"]),
    );
    (ext.schema as JsonRecord).$defs = { method: { type: "string", const: "GET" } };

    expect(validateBazaarExtension(payload(ext))).toMatchObject({ valid: true });
  });

  it("accepts input and discriminator constraints pinned through same-document refs", () => {
    const ext = extension(
      { input: { type: "http", method: "GET" } },
      { $ref: "#/$defs/httpInput" },
    );
    (ext.schema as JsonRecord).$defs = {
      httpInput: inputSchema("http", {
        type: { $ref: "#/$defs/httpType" },
        method: { type: "string", const: "GET" },
      }, ["method"]),
      httpType: { type: "string", const: "http" },
    };

    expect(validateBazaarExtension(payload(ext))).toMatchObject({ valid: true });
  });

  it.each([
    {
      keyword: "pattern",
      add(schema: JsonRecord) {
        schema.$defs = { hostile: { type: "string", pattern: "^(a+)+$" } };
      },
    },
    {
      keyword: "patternProperties",
      add(schema: JsonRecord) {
        schema.$defs = { hostile: { type: "object", patternProperties: { "^(a+)+$": {} } } };
      },
    },
  ])("rejects native-regex schema keyword $keyword before Ajv compilation", ({ add }) => {
    const ext = extension(
      { input: { type: "http", method: "GET" } },
      inputSchema("http", { method: { type: "string", const: "GET" } }, ["method"]),
    );
    add(ext.schema as JsonRecord);

    expect(validateBazaarExtension(payload(ext))).toEqual({
      valid: false,
      reason: "bazaar_schema_unsafe_regex",
    });
  });

  it.each([
    {
      name: "examples annotation",
      carrier: { examples: [{ type: "string", pattern: "^(a+)+$" }] },
      ref: "#/$defs/carrier/examples/0",
    },
    {
      name: "const data",
      carrier: { const: { type: "string", pattern: "^(a+)+$" } },
      ref: "#/$defs/carrier/const",
    },
  ])("scans a schema reached through a local ref into $name", ({ carrier, ref }) => {
    const ext = extension(
      { input: { type: "http", method: "GET" }, output: { type: "aaaaaaaa" } },
      inputSchema("http", { method: { type: "string", const: "GET" } }, ["method"]),
    );
    const schema = ext.schema as JsonRecord;
    schema.$defs = { carrier };
    const output = (schema.properties as JsonRecord).output as JsonRecord;
    (output.properties as JsonRecord).type = { $ref: ref };

    expect(validateBazaarExtension(payload(ext))).toEqual({
      valid: false,
      reason: "bazaar_schema_unsafe_regex",
    });
  });

  it("scans transitive local refs before compiling the terminal schema", () => {
    const ext = extension(
      { input: { type: "http", method: "GET" }, output: { type: "aaaaaaaa" } },
      inputSchema("http", { method: { type: "string", const: "GET" } }, ["method"]),
    );
    const schema = ext.schema as JsonRecord;
    schema.$defs = {
      first: { $ref: "#/$defs/second" },
      second: { examples: [{ type: "string", pattern: "^(a+)+$" }] },
    };
    const output = (schema.properties as JsonRecord).output as JsonRecord;
    (output.properties as JsonRecord).type = { $ref: "#/$defs/first" };
    ((schema.$defs as JsonRecord).first as JsonRecord).$ref = "#/$defs/second/examples/0";

    expect(validateBazaarExtension(payload(ext))).toEqual({
      valid: false,
      reason: "bazaar_schema_unsafe_regex",
    });
  });

  it.each([
    ["unresolved pointer", "#/$defs/missing"],
    ["named anchor", "#unsafe"],
    ["malformed JSON Pointer escape", "#/$defs/~2bad"],
  ])("rejects a local ref with an %s", (_name, ref) => {
    const ext = extension(
      { input: { type: "http", method: "GET" }, output: { type: "text" } },
      inputSchema("http", { method: { type: "string", const: "GET" } }, ["method"]),
    );
    const schema = ext.schema as JsonRecord;
    const output = (schema.properties as JsonRecord).output as JsonRecord;
    (output.properties as JsonRecord).type = { $ref: ref };

    expect(validateBazaarExtension(payload(ext))).toEqual({
      valid: false,
      reason: "bazaar_schema_invalid",
    });
  });

  it("accepts a referenced boolean schema without confusing it for annotation data", () => {
    const ext = extension(
      { input: { type: "http", method: "GET" }, output: { type: "text" } },
      inputSchema("http", { method: { type: "string", const: "GET" } }, ["method"]),
    );
    const schema = ext.schema as JsonRecord;
    schema.$defs = { unrestricted: true };
    const output = (schema.properties as JsonRecord).output as JsonRecord;
    (output.properties as JsonRecord).type = { $ref: "#/$defs/unrestricted" };

    expect(validateBazaarExtension(payload(ext))).toMatchObject({ valid: true });
  });

  it.each([
    ["uniqueItems", { uniqueItems: true }],
    ["contains", { contains: { type: "string" } }],
    ["minContains", { minContains: 2 }],
    ["maxContains", { maxContains: 2 }],
    ["allOf", { allOf: [{ type: "string" }] }],
    ["anyOf", { anyOf: [{ type: "string" }] }],
    ["oneOf", { oneOf: [{ type: "string" }] }],
    ["not", { not: { type: "null" } }],
    ["if/then/else", { if: {}, then: {}, else: {} }],
    ["dependentSchemas", { dependentSchemas: { value: {} } }],
    ["unevaluatedProperties", { unevaluatedProperties: false }],
    ["dynamic references", { $dynamicRef: "#node" }],
  ])("rejects superlinear or branching schema construct %s", (_name, hostile) => {
    const ext = extension(
      { input: { type: "http", method: "GET" } },
      inputSchema("http", { method: { type: "string", const: "GET" } }, ["method"]),
    );
    (ext.schema as JsonRecord).$defs = { hostile };

    expect(validateBazaarExtension(payload(ext))).toEqual({
      valid: false,
      reason: "bazaar_schema_unsafe_keyword",
    });
  });

  it("rejects an oversized enum while retaining ordinary method enums", () => {
    const ext = extension(
      { input: { type: "http", method: "GET" } },
      inputSchema("http", { method: { type: "string", enum: ["GET"] } }, ["method"]),
    );
    (ext.schema as JsonRecord).$defs = {
      hostile: { enum: Array.from({ length: 101 }, (_, index) => ({ index })) },
    };

    expect(validateBazaarExtension(payload(ext))).toEqual({
      valid: false,
      reason: "bazaar_schema_unsafe_keyword",
    });
  });

  it("does not confuse parameter names and annotation data with schema keywords", () => {
    const ext = extension(
      {
        input: {
          type: "http",
          method: "GET",
          queryParams: { pattern: "daily", not: "archived", uniqueItems: "allowed" },
        },
      },
      inputSchema("http", {
        method: { type: "string", const: "GET" },
        queryParams: {
          type: "object",
          properties: {
            pattern: { type: "string", description: "Literal parameter name" },
            not: { type: "string" },
            uniqueItems: { type: "string", examples: [{ pattern: "literal data" }] },
          },
          additionalProperties: false,
        },
      }, ["method"]),
    );

    expect(validateBazaarExtension(payload(ext))).toMatchObject({ valid: true });
  });

  it("allows uniqueItems false because it performs no pairwise validation", () => {
    const ext = extension(
      { input: { type: "http", method: "GET" } },
      inputSchema("http", { method: { type: "string", const: "GET" } }, ["method"]),
    );
    (ext.schema as JsonRecord).$defs = {
      harmless: { type: "array", uniqueItems: false },
    };

    expect(validateBazaarExtension(payload(ext))).toMatchObject({ valid: true });
  });

  it("rejects discovery info beyond the independent instance budget", () => {
    const ext = extension(
      {
        input: { type: "http", method: "GET" },
        output: {
          type: "json",
          example: Object.fromEntries(
            Array.from({ length: 4_100 }, (_, index) => [`value${index}`, index]),
          ),
        },
      },
      inputSchema("http", { method: { type: "string", const: "GET" } }, ["method"]),
    );

    expect(validateBazaarExtension(payload(ext))).toEqual({
      valid: false,
      reason: "bazaar_info_too_complex",
    });
  });

  it("rejects a schema document beyond the bounded node budget", () => {
    const ext = extension(
      { input: { type: "http", method: "GET" } },
      inputSchema("http", { method: { type: "string", const: "GET" } }, ["method"]),
    );
    const defs: JsonRecord = {};
    for (let index = 0; index < 10_100; index += 1) defs[`p${index}`] = { type: "string" };
    (ext.schema as JsonRecord).$defs = defs;

    expect(validateBazaarExtension(payload(ext))).toEqual({
      valid: false,
      reason: "bazaar_schema_too_complex",
    });
  });

  it.each([
    {
      name: "query method with bodyType",
      input: { type: "http", method: "GET", bodyType: "json" },
    },
    {
      name: "body method without body",
      input: { type: "http", method: "POST", bodyType: "json" },
    },
    {
      name: "body method with invalid bodyType",
      input: { type: "http", method: "PATCH", bodyType: "xml", body: "<x/>" },
    },
    {
      name: "MCP without a tool name",
      input: { type: "mcp", inputSchema: {} },
    },
    {
      name: "MCP with invalid transport",
      input: { type: "mcp", toolName: "x", inputSchema: {}, transport: "stdio" },
    },
    {
      name: "output without a type",
      input: { type: "http", method: "GET" },
      output: { example: {} },
    },
  ])("rejects structurally invalid $name info", ({ input, output }) => {
    const type = input.type as "http" | "mcp";
    const inputDefinition = type === "http"
      ? inputSchema("http", {
        method: { type: "string" }, bodyType: {}, body: {},
      }, ["method"])
      : inputSchema("mcp", { toolName: {}, inputSchema: {}, transport: {} }, []);
    const ext = extension({ input, ...(output ? { output } : {}) }, inputDefinition);
    if (output && !("type" in output)) {
      const schema = ext.schema as JsonRecord;
      ((schema.properties as JsonRecord).output as JsonRecord).required = [];
    }

    expect(validateBazaarExtension(payload(ext))).toEqual({
      valid: false,
      reason: "bazaar_info_invalid",
    });
  });

  it.each([
    {
      name: "query method with a body",
      input: { type: "http", method: "GET", body: { query: "stellar" } },
    },
    {
      name: "query method with string query parameters",
      input: { type: "http", method: "GET", queryParams: "city=San+Jose" },
    },
    {
      name: "query method with array path parameters",
      input: { type: "http", method: "GET", pathParams: ["San Jose"] },
    },
    {
      name: "HTTP headers with a non-string value",
      input: { type: "http", method: "GET", headers: { authorization: 42 } },
    },
    {
      name: "body method with an undeclared input field",
      input: {
        type: "http",
        method: "POST",
        bodyType: "json",
        body: { query: "stellar" },
        toolName: "not-http",
      },
    },
    {
      name: "MCP with a numeric description",
      input: { type: "mcp", toolName: "quote", inputSchema: {}, description: 42 },
    },
    {
      name: "MCP with an array example",
      input: { type: "mcp", toolName: "quote", inputSchema: {}, example: [] },
    },
    {
      name: "MCP with an HTTP-only field",
      input: { type: "mcp", toolName: "quote", inputSchema: {}, headers: {} },
    },
  ])("rejects a permissive-schema $name", ({ input }) => {
    const ext = extension(
      { input },
      inputSchema(input.type as "http" | "mcp", {}, []),
    );

    expect(validateBazaarExtension(payload(ext))).toEqual({
      valid: false,
      reason: "bazaar_info_invalid",
    });
  });

  it.each([
    { output: { type: "json", format: 42 }, name: "non-string output format" },
    { output: { type: "json", extra: true }, name: "undeclared output field" },
  ])("rejects a permissive-schema $name", ({ output }) => {
    const ext = extension(
      { input: { type: "http", method: "GET" }, output },
      inputSchema("http", {}, []),
    );
    ((ext.schema as JsonRecord).properties as JsonRecord).output = {
      type: "object",
      additionalProperties: true,
    };

    expect(validateBazaarExtension(payload(ext))).toEqual({
      valid: false,
      reason: "bazaar_info_invalid",
    });
  });

  it("rejects malformed extension envelopes and resource URLs", () => {
    expect(validateBazaarExtension(payload(null))).toEqual({
      valid: false,
      reason: "bazaar_extension_malformed",
    });
    const ext = extension(
      { input: { type: "http", method: "GET" } },
      inputSchema("http", { method: { const: "GET" } }, ["method"]),
    );
    expect(validateBazaarExtension({
      resource: { url: "not a URL" },
      extensions: { bazaar: ext },
    })).toEqual({ valid: false, reason: "bazaar_resource_url_invalid" });
  });
});

describe("validatedRouteTemplate", () => {
  it.each([
    ["/users/:userId", "/users/:userId"],
    ["/weather/:country/:city", "/weather/:country/:city"],
    ["/api/v1/items-~.%20", "/api/v1/items-~.%20"],
    [undefined, null],
    ["", null],
    ["users/:id", null],
    ["/users/../admin", null],
    ["/users/%2e%2e/admin", null],
    ["/proxy/http%3A%2F%2Fevil.example", null],
    ["/bad?query=1", null],
    ["/%ZZ", null],
  ])("maps %j to %j", (value, expected) => {
    expect(validatedRouteTemplate(value)).toBe(expected);
  });
});

describe("sanitizeResourceMetadata", () => {
  it("keeps valid fields and reports each invalid tag or duplicate", () => {
    const result = sanitizeResourceMetadata({
      serviceName: "Weather Atlas",
      tags: ["Weather", "weather", "", "x".repeat(33), "forecast", "alerts", "radar", "api", "extra"],
      iconUrl: "https://münich.example/icon.png",
    });

    expect(result.metadata).toEqual({
      serviceName: "Weather Atlas",
      tags: ["Weather", "forecast", "alerts", "radar", "api"],
      iconUrl: "https://münich.example/icon.png",
    });
    expect(new URL(result.metadata.iconUrl!).hostname).toBe("xn--mnich-kva.example");
    expect(result.drops).toEqual(expect.arrayContaining([
      { field: "tags", rule: "duplicate" },
      { field: "tags", rule: "empty" },
      { field: "tags", rule: "too_long" },
      { field: "tags", rule: "max_entries" },
    ]));
  });

  it.each([
    ["", "empty"],
    ["x".repeat(33), "too_long"],
    ["Weather\nAtlas", "non_printable_ascii"],
    ["Météo", "non_printable_ascii"],
    [42, "not_string"],
  ])("soft-drops invalid serviceName %j", (serviceName, rule) => {
    expect(sanitizeResourceMetadata({ serviceName }).drops).toContainEqual({
      field: "serviceName",
      rule,
    });
  });

  it("drops a non-array tags field and invalid entry types/controls", () => {
    expect(sanitizeResourceMetadata({ tags: "weather" }).drops).toEqual([
      { field: "tags", rule: "not_array" },
    ]);
    expect(sanitizeResourceMetadata({ tags: [1, "ok\u0000", "Météo"] }).drops).toEqual([
      { field: "tags", rule: "not_string" },
      { field: "tags", rule: "non_printable_ascii" },
      { field: "tags", rule: "non_printable_ascii" },
    ]);
  });

  it.each([
    ["", "empty"],
    ["x".repeat(2049), "too_long"],
    ["https://icons.example/x\n.png", "control_character"],
    ["https://icons.example/x\u0085.png", "control_character"],
    ["relative/icon.png", "invalid_absolute_url"],
    ["file:///tmp/icon.png", "invalid_protocol"],
    ["https://user:password@icons.example/x.png", "credentials"],
    ["https://127.0.0.1/icon.png", "ip_literal"],
    ["https://[::1]/icon.png", "ip_literal"],
    ["https://localhost/icon.png", "loopback_hostname"],
    ["https://ｌｏｃａｌｈｏｓｔ/icon.png", "loopback_hostname"],
    ["https://localhost./icon.png", "loopback_hostname"],
    ["https://localhost.localdomain/icon.png", "loopback_hostname"],
    ["https://ip6-localhost/icon.png", "loopback_hostname"],
    ["https://ip6-loopback/icon.png", "loopback_hostname"],
    ["https://ip6-loopback./icon.png", "loopback_hostname"],
    ["https://%31%32%37.0.0.1/icon.png", "ip_literal"],
    ["https://2130706433/icon.png", "ip_literal"],
    ["https://0x7f000001/icon.png", "ip_literal"],
    [42, "not_string"],
  ])("soft-drops unsafe iconUrl %j", (iconUrl, rule) => {
    expect(sanitizeResourceMetadata({ iconUrl }).drops).toContainEqual({
      field: "iconUrl",
      rule,
    });
  });
});
