// What the conformance fixture server lists: its tools, resources, resource templates and prompts.

export const tools = [
  {
    name: "test_simple_text",
    description: "Returns simple text content for conformance testing.",
    inputSchema: { $schema: "https://json-schema.org/draft/2020-12/schema", type: "object", properties: {} },
  },
  {
    name: "test_image_content",
    description: "Returns a base64-encoded PNG image.",
    inputSchema: { $schema: "https://json-schema.org/draft/2020-12/schema", type: "object", properties: {} },
  },
  {
    name: "test_audio_content",
    description: "Returns a base64-encoded WAV audio clip.",
    inputSchema: { $schema: "https://json-schema.org/draft/2020-12/schema", type: "object", properties: {} },
  },
  {
    name: "test_embedded_resource",
    description: "Returns an embedded text resource.",
    inputSchema: { $schema: "https://json-schema.org/draft/2020-12/schema", type: "object", properties: {} },
  },
  {
    name: "test_multiple_content_types",
    description: "Returns mixed text, image, and embedded resource content.",
    inputSchema: { $schema: "https://json-schema.org/draft/2020-12/schema", type: "object", properties: {} },
  },
  {
    name: "test_error_handling",
    description: "Returns a tool execution error (isError: true).",
    inputSchema: { $schema: "https://json-schema.org/draft/2020-12/schema", type: "object", properties: {} },
  },
  {
    name: "test_tool_with_progress",
    description: "Emits notifications/progress updates when _meta.progressToken is set.",
    inputSchema: { $schema: "https://json-schema.org/draft/2020-12/schema", type: "object", properties: {} },
  },
  {
    name: "test_missing_capability",
    description: "Requires client sampling capability; returns -32021 when undeclared.",
    inputSchema: { $schema: "https://json-schema.org/draft/2020-12/schema", type: "object", properties: {} },
  },
  {
    name: "test_logging_tool",
    description: "Diagnostic logging tool; emits no log notifications without _meta.logLevel.",
    inputSchema: { $schema: "https://json-schema.org/draft/2020-12/schema", type: "object", properties: {} },
  },
  {
    name: "test_streaming_elicitation",
    description: "Exercises MRTR input_required elicitation without independent stream requests.",
    inputSchema: { $schema: "https://json-schema.org/draft/2020-12/schema", type: "object", properties: {} },
  },
  {
    name: "test_input_required_result_elicitation",
    description: "Exercises basic SEP-2322 InputRequiredResult elicitation flow.",
    inputSchema: { $schema: "https://json-schema.org/draft/2020-12/schema", type: "object", properties: {} },
  },
  {
    name: "test_input_required_result_request_state",
    description: "Exercises SEP-2322 sealed requestState round-trip validation.",
    inputSchema: { $schema: "https://json-schema.org/draft/2020-12/schema", type: "object", properties: {} },
  },
  {
    name: "test_input_required_result_tampered_state",
    description: "Exercises SEP-2322 rejection of tampered HMAC-sealed requestState.",
    inputSchema: { $schema: "https://json-schema.org/draft/2020-12/schema", type: "object", properties: {} },
  },
  {
    name: "test_input_required_result_sampling",
    description: "Exercises SEP-2322 InputRequiredResult with a sampling/createMessage input request.",
    inputSchema: { $schema: "https://json-schema.org/draft/2020-12/schema", type: "object", properties: {} },
  },
  {
    name: "test_input_required_result_list_roots",
    description: "Exercises SEP-2322 InputRequiredResult with a roots/list input request.",
    inputSchema: { $schema: "https://json-schema.org/draft/2020-12/schema", type: "object", properties: {} },
  },
  {
    name: "test_input_required_result_multiple_inputs",
    description: "Exercises SEP-2322 elicitation, sampling and roots/list input requests in one result.",
    inputSchema: { $schema: "https://json-schema.org/draft/2020-12/schema", type: "object", properties: {} },
  },
  {
    name: "test_input_required_result_multi_round",
    description: "Exercises a three-round SEP-2322 flow with a requestState that changes every round.",
    inputSchema: { $schema: "https://json-schema.org/draft/2020-12/schema", type: "object", properties: {} },
  },
  {
    name: "test_input_required_result_capabilities",
    description: "Asks only for input the client declared it can give (SEP-2322).",
    inputSchema: { $schema: "https://json-schema.org/draft/2020-12/schema", type: "object", properties: {} },
  },
  {
    name: "json_schema_2020_12_tool",
    description: "Tests JSON Schema 2020-12 keywords ($defs, $anchor, allOf/anyOf, if/then/else, additionalProperties).",
    inputSchema: {
      $schema: "https://json-schema.org/draft/2020-12/schema",
      type: "object",
      $defs: {
        address: {
          $anchor: "addressDef",
          type: "object",
          properties: { street: { type: "string" }, city: { type: "string" } },
        },
      },
      properties: {
        name: { type: "string" },
        address: { $ref: "#/$defs/address" },
        contactMethod: { type: "string", enum: ["phone", "email"] },
        phone: { type: "string" },
        email: { type: "string" },
      },
      allOf: [{ anyOf: [{ required: ["phone"] }, { required: ["email"] }] }],
      if: { properties: { contactMethod: { const: "phone" } }, required: ["contactMethod"] },
      then: { required: ["phone"] },
      else: { required: ["email"] },
      additionalProperties: false,
    },
  },
];

export const resources = [
  { uri: "test://static-text", name: "Static Text", description: "A static plain-text resource", mimeType: "text/plain" },
  { uri: "test://static-binary", name: "Static Binary", description: "A static binary PNG resource", mimeType: "image/png" },
];

export const resourceTemplates = [
  { uriTemplate: "test://template/{id}/data", name: "Template Resource", description: "Parameterized test resource", mimeType: "application/json" },
];

export const prompts = [
  { name: "test_simple_prompt", description: "A simple prompt without arguments." },
  {
    name: "test_prompt_with_arguments",
    description: "A prompt taking two arguments.",
    arguments: [
      { name: "arg1", description: "First argument", required: true },
      { name: "arg2", description: "Second argument", required: true },
    ],
  },
  {
    name: "test_prompt_with_embedded_resource",
    description: "A prompt that embeds a resource.",
    arguments: [{ name: "resourceUri", description: "URI of resource to embed", required: true }],
  },
  { name: "test_prompt_with_image", description: "A prompt containing image content." },
  { name: "test_input_required_result_prompt", description: "A prompt that asks the person for context first (SEP-2322)." },
];
