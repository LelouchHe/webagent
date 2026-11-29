import assert from "node:assert/strict";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { describe, it } from "node:test";
import {
  checkGeneratedContracts,
  compileSchemaExpr,
  loadSchemaRegistry,
  validateEnumSchema,
  type SchemaRegistry,
} from "../scripts/codegen-contracts.ts";
import {
  BashRequestSchema,
  CreateTokenRequestSchema,
  HostCancelAgentActorSchema,
  InboxMessageIngressSchema,
  IsoTimestampSchema,
  LinkEnvelopeSchema,
  LinkPushResponseSchema,
  PermissionActionRequestSchema,
  PromptAttachmentRefSchema,
  PromptRequestSchema,
  SetConfigRequestSchema,
  SetTitleRequestSchema,
  StoredEventSchema,
  TaskListEntrySchema,
  UuidSchema,
  VisibilityRequestSchema,
} from "../src/contracts/index.ts";
import {
  LinkProtocolError,
  parseLinkEnvelope,
} from "../src/shared/link-envelope.ts";

const ROOT = resolve(import.meta.dirname, "..");
const SCHEMAS_DIR = join(ROOT, "contracts/schemas");
const CONTRACTS_DIR = join(ROOT, "src/contracts");

// Standard UUID format including nil/max UUIDs (aligned with Zod 4 z.uuid())
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const RFC3339_DATETIME_RE =
  /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:[Zz]|([+-])(\d{2}):(\d{2}))$/;

function isValidRfc3339DateTime(value: string): boolean {
  const m = RFC3339_DATETIME_RE.exec(value);
  if (!m) return false;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = Number(m[4]);
  const minute = Number(m[5]);
  const second = Number(m[6]);
  if (month < 1 || month > 12) return false;
  if (hour > 23 || minute > 59 || second > 59) return false;
  if (m[7]) {
    const offH = Number(m[8]);
    const offM = Number(m[9]);
    if (offH > 23 || offM > 59) return false;
  }
  // Exact calendar day check (rejects normalized non-existent dates like 2026-02-31)
  const check = new Date(Date.UTC(year, month - 1, day));
  return (
    check.getUTCFullYear() === year &&
    check.getUTCMonth() === month - 1 &&
    check.getUTCDate() === day
  );
}

function matchesJsonType(value: unknown, typeName: string): boolean {
  switch (typeName) {
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "integer":
      return typeof value === "number" && Number.isSafeInteger(value);
    case "boolean":
      return typeof value === "boolean";
    case "null":
      return value === null;
    case "array":
      return Array.isArray(value);
    case "object":
      return (
        value !== null && typeof value === "object" && !Array.isArray(value)
      );
    default:
      return false;
  }
}

function validateStringConstraints(
  value: string,
  schema: Record<string, unknown>,
): boolean {
  if (schema.format === "uuid" && !UUID_RE.test(value)) return false;
  if (schema.format === "date-time" && !isValidRfc3339DateTime(value)) {
    return false;
  }
  const codePointLen = [...value].length;
  if (typeof schema.minLength === "number" && codePointLen < schema.minLength) {
    return false;
  }
  if (typeof schema.maxLength === "number" && codePointLen > schema.maxLength) {
    return false;
  }
  if (
    typeof schema.pattern === "string" &&
    !new RegExp(schema.pattern).test(value)
  ) {
    return false;
  }
  return true;
}

function validateNumberConstraints(
  value: number,
  schema: Record<string, unknown>,
): boolean {
  if (typeof schema.minimum === "number" && value < schema.minimum) {
    return false;
  }
  if (typeof schema.maximum === "number" && value > schema.maximum) {
    return false;
  }
  return true;
}

function validateObjectConstraints(
  obj: Record<string, unknown>,
  schema: Record<string, unknown>,
  currentDomain: string,
  registry: SchemaRegistry,
): boolean {
  const props = (schema.properties ?? {}) as Record<
    string,
    Record<string, unknown>
  >;
  for (const reqKey of (schema.required ?? []) as string[]) {
    if (!Object.prototype.hasOwnProperty.call(obj, reqKey)) return false;
  }
  for (const [k, v] of Object.entries(obj)) {
    if (Object.prototype.hasOwnProperty.call(props, k)) {
      if (!validateAgainstJsonSchema(v, props[k], currentDomain, registry)) {
        return false;
      }
    } else if (schema.additionalProperties === false) {
      return false;
    }
  }
  return true;
}

function validateAgainstJsonSchema(
  value: unknown,
  schema: Record<string, unknown>,
  currentDomain: string,
  registry: SchemaRegistry,
): boolean {
  if (typeof schema.$ref === "string") {
    const [filePart, frag] = schema.$ref.split("#");
    const targetDomain = filePart ? basename(filePart, ".json") : currentDomain;
    const defName = frag.slice("/$defs/".length);
    const target = registry.files.get(targetDomain)!.defs[defName];
    return validateAgainstJsonSchema(value, target, targetDomain, registry);
  }
  if (Object.prototype.hasOwnProperty.call(schema, "const")) {
    return value === schema.const;
  }
  if (Array.isArray(schema.enum)) {
    return schema.enum.includes(value);
  }
  if (Array.isArray(schema.oneOf)) {
    let matches = 0;
    for (const branch of schema.oneOf as Record<string, unknown>[]) {
      if (validateAgainstJsonSchema(value, branch, currentDomain, registry)) {
        matches++;
      }
    }
    return matches === 1;
  }
  if (Array.isArray(schema.type)) {
    if (!(schema.type as string[]).some((t) => matchesJsonType(value, t))) {
      return false;
    }
  } else if (typeof schema.type === "string") {
    if (!matchesJsonType(value, schema.type)) return false;
  }
  if (typeof value === "string") {
    return validateStringConstraints(value, schema);
  }
  if (typeof value === "number") {
    return validateNumberConstraints(value, schema);
  }
  if (Array.isArray(value) && schema.items) {
    return value.every((item) =>
      validateAgainstJsonSchema(
        item,
        schema.items as Record<string, unknown>,
        currentDomain,
        registry,
      ),
    );
  }
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    return validateObjectConstraints(
      value as Record<string, unknown>,
      schema,
      currentDomain,
      registry,
    );
  }
  return true;
}

describe("contracts codegen", () => {
  it("passes checkGeneratedContracts on the committed tree", async () => {
    const result = await checkGeneratedContracts(SCHEMAS_DIR, CONTRACTS_DIR);
    assert.deepEqual(result, {
      ok: true,
      missing: [],
      changed: [],
      orphans: [],
    });
  });

  it("detects drift, missing files, and unexpected orphan files", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "contracts-codegen-"));
    try {
      const outCopy = join(tmp, "contracts");
      cpSync(CONTRACTS_DIR, outCopy, { recursive: true });

      // 1. Tampered generated file → changed
      writeFileSync(
        join(outCopy, "generated/common.ts"),
        "// tampered\n",
        "utf-8",
      );
      const drifted = await checkGeneratedContracts(SCHEMAS_DIR, outCopy);
      assert.equal(drifted.ok, false);
      assert.deepEqual(drifted.changed, ["generated/common.ts"]);

      // 2. Restore and add an unexpected orphan file → orphans
      cpSync(CONTRACTS_DIR, outCopy, { recursive: true });
      writeFileSync(
        join(outCopy, "generated/orphan.ts"),
        "export const x = 1;\n",
        "utf-8",
      );
      const withOrphan = await checkGeneratedContracts(SCHEMAS_DIR, outCopy);
      assert.equal(withOrphan.ok, false);
      assert.deepEqual(withOrphan.orphans, ["generated/orphan.ts"]);

      // 3. Remove a required file → missing
      rmSync(join(outCopy, "generated/orphan.ts"));
      rmSync(join(outCopy, "generated/inbox.ts"));
      const withMissing = await checkGeneratedContracts(SCHEMAS_DIR, outCopy);
      assert.equal(withMissing.ok, false);
      assert.deepEqual(withMissing.missing, ["generated/inbox.ts"]);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("fails closed on unsupported JSON Schema constructs", () => {
    const registry = loadSchemaRegistry(SCHEMAS_DIR);
    const imports = new Map<string, Set<string>>();

    const unsupported: Array<[string, Record<string, unknown>]> = [
      ["empty schema {}", {}],
      ["anyOf keyword", { anyOf: [{ type: "string" }, { type: "number" }] }],
      ["allOf keyword", { allOf: [{ type: "string" }] }],
      ["not keyword", { not: { type: "null" } }],
      ["if/then keyword", { if: { type: "string" }, then: { minLength: 1 } }],
      ["unknown format", { type: "string", format: "email" }],
      [
        "object without explicit additionalProperties",
        { type: "object", properties: { a: { type: "string" } } },
      ],
      [
        "required property missing from properties",
        {
          type: "object",
          additionalProperties: false,
          required: ["ghost"],
          properties: { a: { type: "string" } },
        },
      ],
      ["array without items", { type: "array" }],
      ["non-string enum", { enum: [1, 2, 3] }],
      ["empty enum", { type: "string", enum: [] }],
      [
        "enum combined with minLength",
        { type: "string", enum: ["a"], minLength: 1 },
      ],
      [
        "duplicate entries in type array",
        { type: ["string", "string", "string", "string", "string", "string"] },
      ],
      [
        "non-disjoint oneOf branches",
        {
          oneOf: [
            {
              type: "object",
              additionalProperties: true,
              properties: { a: { type: "string" } },
            },
            {
              type: "object",
              additionalProperties: true,
              properties: { b: { type: "string" } },
            },
          ],
        },
      ],
      [
        "overlapping nullable oneOf ({ type: null } vs { const: null })",
        { oneOf: [{ type: "null" }, { const: null }] },
      ],
      ["integer without explicit safe-integer bounds", { type: "integer" }],
      [
        "default on required property",
        {
          type: "object",
          additionalProperties: false,
          required: ["a"],
          properties: { a: { type: "string", default: "x" } },
        },
      ],
      [
        "invalid default value not in enum",
        {
          type: "object",
          additionalProperties: false,
          properties: {
            mode: { type: "string", enum: ["a", "b"], default: "z" },
          },
        },
      ],
      ["unresolved $ref", { $ref: "./common.json#/$defs/DoesNotExist" }],
    ];

    for (const [label, schema] of unsupported) {
      assert.throws(
        () => compileSchemaExpr(schema, "common", registry, imports, label),
        Error,
        `Expected fail-closed error for ${label}`,
      );
    }

    assert.throws(
      () =>
        validateEnumSchema(
          { type: "string", enum: ["a"], minLength: 1 },
          "top-level enum",
        ),
      Error,
    );
    assert.throws(
      () =>
        validateEnumSchema(
          { type: "string", enum: ["a"], default: "a" },
          "top-level enum default",
        ),
      Error,
    );
  });

  it("maintains 100% accept/reject parity between JSON Schema and generated Zod schemas", () => {
    const registry = loadSchemaRegistry(SCHEMAS_DIR);
    const validUuid = "11111111-1111-4111-8111-111111111111";

    const parityCases: Array<{
      domain: string;
      def: string;
      zodSchema: { safeParse: (v: unknown) => { success: boolean } };
      samples: Array<[string, unknown, boolean]>;
    }> = [
      {
        domain: "common",
        def: "IsoTimestamp",
        zodSchema: IsoTimestampSchema,
        samples: [
          ["UTC Z timestamp", "2026-11-28T12:00:00.000Z", true],
          ["RFC3339 offset timestamp", "2026-11-28T14:00:00+02:00", true],
          ["lowercase t/z rejected by pattern", "2026-11-28t12:00:00z", false],
          ["non-ISO string", "not-a-date", false],
        ],
      },
      {
        domain: "common",
        def: "Uuid",
        zodSchema: UuidSchema,
        samples: [
          ["standard v4 uuid", validUuid, true],
          ["nil uuid accepted", "00000000-0000-0000-0000-000000000000", true],
          ["non-uuid rejected", "not-a-uuid", false],
        ],
      },
      {
        domain: "events",
        def: "StoredEvent",
        zodSchema: StoredEventSchema,
        samples: [
          [
            "safe integer max accepted",
            {
              id: Number.MAX_SAFE_INTEGER,
              taskId: "t1",
              seq: 1,
              type: "user_message",
              data: "{}",
              fromRef: "user",
              createdAt: "2026-11-28T12:00:00.000Z",
            },
            true,
          ],
          [
            "unsafe integer 2**53 rejected",
            {
              id: 2 ** 53,
              taskId: "t1",
              seq: 1,
              type: "user_message",
              data: "{}",
              fromRef: "user",
              createdAt: "2026-11-28T12:00:00.000Z",
            },
            false,
          ],
        ],
      },
      {
        domain: "tasks",
        def: "HostCancelAgentActor",
        zodSchema: HostCancelAgentActorSchema,
        samples: [
          [
            "150 supplementary-plane Unicode code points (300 UTF-16 units) accepted under maxLength 256",
            {
              kind: "agent",
              reason: "stop",
              sourceLabel: "😀".repeat(150),
            },
            true,
          ],
          [
            "257 supplementary-plane Unicode code points rejected under maxLength 256",
            {
              kind: "agent",
              reason: "stop",
              sourceLabel: "😀".repeat(257),
            },
            false,
          ],
        ],
      },
      {
        domain: "common",
        def: "PromptAttachmentRef",
        zodSchema: PromptAttachmentRefSchema,
        samples: [
          [
            "valid attachment",
            {
              kind: "image",
              attachmentId: "a1",
              displayName: "x.png",
              mimeType: "image/png",
            },
            true,
          ],
          [
            "smuggled path rejected",
            {
              kind: "image",
              attachmentId: "a1",
              displayName: "x.png",
              mimeType: "image/png",
              path: "/etc/passwd",
            },
            false,
          ],
        ],
      },
      {
        domain: "tasks",
        def: "PromptRequest",
        zodSchema: PromptRequestSchema,
        samples: [
          ["valid prompt", { text: "hi", attachments: [] }, true],
          ["unknown top-level key allowed", { text: "hi", extra: 1 }, true],
          ["empty object rejected", {}, false],
          ["empty text rejected", { text: "" }, false],
          ["null rejected", null, false],
          [
            "attachments: false rejected",
            { text: "hi", attachments: false },
            false,
          ],
        ],
      },
      {
        domain: "tasks",
        def: "BashRequest",
        zodSchema: BashRequestSchema,
        samples: [
          ["valid bash", { command: "ls" }, true],
          ["empty object rejected", {}, false],
          ["empty command rejected", { command: "" }, false],
        ],
      },
      {
        domain: "tasks",
        def: "SetConfigRequest",
        zodSchema: SetConfigRequestSchema,
        samples: [
          ["string value", { value: "claude" }, true],
          ["boolean value", { value: true }, true],
          ["empty object rejected", {}, false],
        ],
      },
      {
        domain: "tasks",
        def: "SetTitleRequest",
        zodSchema: SetTitleRequestSchema,
        samples: [
          ["valid title", { value: "My Task" }, true],
          ["empty object rejected", {}, false],
          ["empty string rejected", { value: "" }, false],
        ],
      },
      {
        domain: "tasks",
        def: "PermissionActionRequest",
        zodSchema: PermissionActionRequestSchema,
        samples: [
          ["resolve optionId", { optionId: "allow" }, true],
          ["deny true", { denied: true }, true],
          ["empty object rejected", {}, false],
          ["denied false without optionId rejected", { denied: false }, false],
        ],
      },
      {
        domain: "link",
        def: "LinkPushResponse",
        zodSchema: LinkPushResponseSchema,
        samples: [
          ["accepted true", { accepted: true }, true],
          ["legacy ok/applied rejected", { ok: true, applied: true }, false],
        ],
      },
      {
        domain: "link",
        def: "LinkEnvelope",
        zodSchema: LinkEnvelopeSchema,
        samples: [
          [
            "valid receipt",
            {
              id: validUuid,
              category: "receipt",
              data: { originalEntryId: validUuid, status: "delivered" },
            },
            true,
          ],
          [
            "known category with extra forward-compat fields",
            {
              id: validUuid,
              category: "receipt",
              extraEnvelopeField: 123,
              data: {
                originalEntryId: validUuid,
                status: "delivered",
                extraDataField: "future",
              },
            },
            true,
          ],
          [
            "invalid uuid rejected",
            {
              id: "not-a-uuid",
              category: "receipt",
              data: { originalEntryId: validUuid, status: "delivered" },
            },
            false,
          ],
          [
            "unknown category rejected",
            {
              id: validUuid,
              category: "future_unknown",
              data: {},
            },
            false,
          ],
        ],
      },
      {
        domain: "tasks",
        def: "TaskListEntry",
        zodSchema: TaskListEntrySchema,
        samples: [
          [
            "external parent",
            { id: "p1", host: null, parentId: null, title: null },
            true,
          ],
          [
            "remote child",
            {
              id: "c1",
              host: "webagent2",
              parentId: "p1",
              title: "worker",
              unreachable: true,
            },
            true,
          ],
        ],
      },
      {
        domain: "system",
        def: "VisibilityRequest",
        zodSchema: VisibilityRequestSchema,
        samples: [
          ["valid taskIds", { taskIds: ["t1"] }, true],
          ["empty string taskId rejected", { taskIds: [""] }, false],
          ["null rejected", null, false],
        ],
      },
    ];

    for (const group of parityCases) {
      const schemaDef = registry.files.get(group.domain)!.defs[group.def];
      for (const [label, sample, expected] of group.samples) {
        const jsResult = validateAgainstJsonSchema(
          sample,
          schemaDef,
          group.domain,
          registry,
        );
        const zodResult = group.zodSchema.safeParse(sample).success;
        assert.equal(
          jsResult,
          expected,
          `JSON Schema ${group.domain}#${group.def} (${label}) expected ${expected}, got ${jsResult}`,
        );
        assert.equal(
          zodResult,
          jsResult,
          `Parity mismatch for ${group.domain}#${group.def} (${label}): JSON Schema=${jsResult}, Zod=${zodResult}`,
        );
      }
    }

    // Fail-closed on non-enum/non-const defaults (prevents out-of-bounds default bypass)
    assert.throws(
      () =>
        compileSchemaExpr(
          {
            type: "object",
            additionalProperties: false,
            properties: {
              s: { type: "string", minLength: 2, default: "a" },
            },
          },
          "common",
          registry,
          new Map(),
          "BadStringDefault",
        ),
      /default is only supported on optional enum or const/,
    );
    assert.throws(
      () =>
        compileSchemaExpr(
          {
            type: "object",
            additionalProperties: false,
            properties: {
              n: { type: "integer", minimum: 0, maximum: 10, default: 11 },
            },
          },
          "common",
          registry,
          new Map(),
          "BadIntDefault",
        ),
      /default is only supported on optional enum or const/,
    );

    // Fail-closed on top-level and array items defaults
    assert.throws(
      () =>
        compileSchemaExpr(
          { type: "string", minLength: 2, default: "a" },
          "common",
          registry,
          new Map(),
          "TopLevelDefault",
        ),
      /default is only supported on optional object properties/,
    );
    assert.throws(
      () =>
        compileSchemaExpr(
          {
            type: "array",
            items: { type: "integer", minimum: 0, maximum: 10, default: 11 },
          },
          "common",
          registry,
          new Map(),
          "ArrayItemDefault",
        ),
      /default is only supported on optional object properties/,
    );

    // Calendar-invalid date & leap second rejected consistently by both oracle and Zod
    const isoDef = registry.files.get("common")?.defs.IsoTimestamp as Record<
      string,
      unknown
    >;
    for (const badTs of ["2026-02-31T14:00:00Z", "2016-12-31T23:59:60Z"]) {
      assert.equal(validateStringConstraints(badTs, isoDef), false);
      assert.equal(IsoTimestampSchema.safeParse(badTs).success, false);
    }

    // Separate default-value resolution checks
    const inboxParsed = InboxMessageIngressSchema.safeParse({
      from_ref: "cron:nightly",
      to: "user",
      title: "Nightly",
      body: "All green",
      extraField: "stripped-by-zod",
    });
    assert.equal(inboxParsed.success, true);
    assert.equal(inboxParsed.data.deliver, "push");

    const tokenParsed = CreateTokenRequestSchema.safeParse({ name: "bot" });
    assert.equal(tokenParsed.success, true);
    assert.equal(tokenParsed.data.scope, "api");

    // LinkEnvelope backward compatibility: extra fields accepted & stripped; unknown category throws LinkProtocolError
    const parsedLink = parseLinkEnvelope({
      id: validUuid,
      category: "message",
      extraTop: "ignored",
      data: {
        sourceTaskId: "s1",
        targetTaskId: "t1",
        sourceLabel: "parent",
        body: "hello",
        extraNested: "ignored",
      },
    });
    assert.equal("extraTop" in parsedLink, false);
    assert.equal("extraNested" in parsedLink.data, false);
    assert.throws(
      () =>
        parseLinkEnvelope({
          id: validUuid,
          category: "unknown_category",
          data: {},
        }),
      LinkProtocolError,
    );
  });
});
