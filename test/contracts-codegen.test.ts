import assert from "node:assert/strict";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import {
  checkGeneratedContracts,
  compileSchemaExpr,
  loadSchemaRegistry,
} from "../scripts/codegen-contracts.ts";
import {
  CreateTokenRequestSchema,
  InboxMessageIngressSchema,
  LinkEnvelopeSchema,
  PromptAttachmentRefSchema,
  PromptRequestSchema,
  TaskListEntrySchema,
  VisibilityRequestSchema,
} from "../src/contracts/index.ts";

const ROOT = resolve(import.meta.dirname, "..");
const SCHEMAS_DIR = join(ROOT, "contracts/schemas");
const CONTRACTS_DIR = join(ROOT, "src/contracts");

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
      ["array without items", { type: "array" }],
      ["non-string enum", { enum: [1, 2, 3] }],
      ["unresolved $ref", { $ref: "./common.json#/$defs/DoesNotExist" }],
    ];

    for (const [label, schema] of unsupported) {
      assert.throws(
        () => compileSchemaExpr(schema, "common", registry, imports, label),
        Error,
        `Expected fail-closed error for ${label}`,
      );
    }
  });

  it("matches JSON Schema acceptance and rejection boundaries in generated Zod schemas", () => {
    // 1. Strict additionalProperties: false rejects unknown fields (attachment smuggling)
    assert.equal(
      PromptAttachmentRefSchema.safeParse({
        kind: "image",
        attachmentId: "a1",
        displayName: "x.png",
        mimeType: "image/png",
      }).success,
      true,
    );
    assert.equal(
      PromptAttachmentRefSchema.safeParse({
        kind: "image",
        attachmentId: "a1",
        displayName: "x.png",
        mimeType: "image/png",
        path: "/etc/passwd",
      }).success,
      false,
    );

    // 2. PromptRequest rejects null, non-array attachments, extra properties
    assert.equal(PromptRequestSchema.safeParse(null).success, false);
    assert.equal(
      PromptRequestSchema.safeParse({ text: "hi", attachments: false }).success,
      false,
    );
    assert.equal(
      PromptRequestSchema.safeParse({ text: "hi", attachments: [] }).success,
      true,
    );

    // 3. Default value + passthrough additionalProperties: true (InboxMessageIngress)
    const inboxParsed = InboxMessageIngressSchema.safeParse({
      from_ref: "cron:nightly",
      to: "user",
      title: "Nightly",
      body: "All green",
      extraField: "allowed-passthrough",
    });
    assert.equal(inboxParsed.success, true);
    assert.equal(inboxParsed.data.deliver, "push");
    assert.equal(
      InboxMessageIngressSchema.safeParse({
        from_ref: "task:bad",
        to: "user",
        title: "Bad",
        body: "x",
      }).success,
      false,
    );

    // 4. Default value on CreateTokenRequest (strict)
    const tokenParsed = CreateTokenRequestSchema.safeParse({ name: "bot" });
    assert.equal(tokenParsed.success, true);
    assert.equal(tokenParsed.data.scope, "api");
    assert.equal(
      CreateTokenRequestSchema.safeParse({ name: "bot", scope: "admin" })
        .success,
      false,
    );

    // 5. Discriminated union + UUID format (LinkEnvelope)
    const validUuid = "11111111-1111-4111-8111-111111111111";
    assert.equal(
      LinkEnvelopeSchema.safeParse({
        id: validUuid,
        category: "receipt",
        data: { originalEntryId: validUuid, status: "delivered" },
      }).success,
      true,
    );
    assert.equal(
      LinkEnvelopeSchema.safeParse({
        id: "not-a-uuid",
        category: "receipt",
        data: { originalEntryId: validUuid, status: "delivered" },
      }).success,
      false,
    );
    assert.equal(
      LinkEnvelopeSchema.safeParse({
        id: validUuid,
        category: "receipt",
        data: { originalEntryId: validUuid, status: "failed" },
      }).success,
      false,
    );

    // 6. 3-way TaskListEntry union (local / remote child / external parent)
    assert.equal(
      TaskListEntrySchema.safeParse({
        id: "p1",
        host: null,
        parentId: null,
        title: null,
      }).success,
      true,
    );
    assert.equal(
      TaskListEntrySchema.safeParse({
        id: "c1",
        host: "webagent2",
        parentId: "p1",
        title: "worker",
        unreachable: true,
      }).success,
      true,
    );

    // 7. VisibilityRequest rejects empty taskId strings and non-object bodies
    assert.equal(VisibilityRequestSchema.safeParse(null).success, false);
    assert.equal(
      VisibilityRequestSchema.safeParse({ taskIds: [""] }).success,
      false,
    );
    assert.equal(
      VisibilityRequestSchema.safeParse({ taskIds: ["t1"] }).success,
      true,
    );
  });
});
