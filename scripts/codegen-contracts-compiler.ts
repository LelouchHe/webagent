import { basename } from "node:path";

export interface JsonSchemaObject {
  $schema?: string;
  $id?: string;
  $defs?: Record<string, JsonSchema>;
  $ref?: string;
  title?: string;
  description?: string;
  type?: string | string[];
  enum?: unknown[];
  const?: unknown;
  properties?: Record<string, JsonSchema | false>;
  required?: string[];
  additionalProperties?: boolean;
  items?: JsonSchema;
  oneOf?: JsonSchema[];
  discriminator?: { propertyName: string };
  format?: string;
  minLength?: number;
  maxLength?: number;
  pattern?: string;
  minimum?: number;
  maximum?: number;
  default?: unknown;
  [key: string]: unknown;
}

export type JsonSchema = JsonSchemaObject;

export interface SchemaRegistry {
  files: Map<string, { fileName: string; defs: Record<string, JsonSchema> }>;
}

const ALLOWED_SCHEMA_KEYWORDS = new Set([
  "$ref",
  "title",
  "description",
  "type",
  "enum",
  "const",
  "properties",
  "required",
  "additionalProperties",
  "items",
  "oneOf",
  "discriminator",
  "format",
  "minLength",
  "maxLength",
  "pattern",
  "minimum",
  "maximum",
  "default",
]);

const META_KEYWORDS = new Set(["title", "description", "default"]);

const ALL_JSON_TYPES = new Set([
  "string",
  "number",
  "boolean",
  "object",
  "array",
  "null",
]);

function assertSupportedKeywords(schema: JsonSchema, ctx: string): void {
  const keys = Object.keys(schema);
  if (keys.length === 0) {
    throw new Error(
      `${ctx}: empty JSON Schema {} is not supported (fail closed)`,
    );
  }
  for (const key of keys) {
    if (!ALLOWED_SCHEMA_KEYWORDS.has(key)) {
      throw new Error(
        `${ctx}: unsupported JSON Schema keyword "${key}" (fail closed)`,
      );
    }
  }
}

function assertOnlyKeywords(
  schema: JsonSchema,
  allowed: ReadonlySet<string>,
  ctx: string,
): void {
  for (const key of Object.keys(schema)) {
    if (!allowed.has(key) && !META_KEYWORDS.has(key)) {
      throw new Error(
        `${ctx}: unsupported keyword combination "${key}" (fail closed)`,
      );
    }
  }
}

export function parseRef(
  ref: string,
  currentFile: string,
  ctx: string,
): { targetFile: string; defName: string } {
  const hashIdx = ref.indexOf("#");
  if (hashIdx === -1) {
    throw new Error(`${ctx}: $ref "${ref}" must include #/$defs/<Name>`);
  }
  const filePart = ref.slice(0, hashIdx);
  const frag = ref.slice(hashIdx + 1);
  if (!frag.startsWith("/$defs/")) {
    throw new Error(`${ctx}: $ref "${ref}" must target /$defs/<Name>`);
  }
  const defName = frag.slice("/$defs/".length);
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(defName)) {
    throw new Error(`${ctx}: invalid definition name "${defName}"`);
  }
  const targetFile = filePart
    ? basename(filePart, ".json")
    : basename(currentFile, ".json");
  return { targetFile, defName };
}

function resolveSchema(
  schema: JsonSchema,
  currentFile: string,
  registry: SchemaRegistry,
  ctx: string,
): { schema: JsonSchema; file: string } {
  if (schema.$ref === undefined) return { schema, file: currentFile };
  const { targetFile, defName } = parseRef(schema.$ref, currentFile, ctx);
  const target = registry.files.get(targetFile);
  if (!target || !Object.prototype.hasOwnProperty.call(target.defs, defName)) {
    throw new Error(`${ctx}: unresolved $ref "${schema.$ref}"`);
  }
  return resolveSchema(target.defs[defName], targetFile, registry, ctx);
}

function quoteKey(key: string): string {
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key) ? key : JSON.stringify(key);
}

function applyDefault(expr: string, schema: JsonSchema, ctx: string): string {
  if (!Object.prototype.hasOwnProperty.call(schema, "default")) return expr;
  const val = schema.default;
  if (
    typeof val !== "string" &&
    typeof val !== "number" &&
    typeof val !== "boolean" &&
    val !== null
  ) {
    throw new Error(`${ctx}: default value must be a JSON primitive`);
  }
  return `${expr}.default(${JSON.stringify(val)})`;
}

function compileStringType(schema: JsonSchema, ctx: string): string {
  assertOnlyKeywords(
    schema,
    new Set(["type", "format", "minLength", "maxLength", "pattern"]),
    ctx,
  );
  let expr = "z.string()";
  if (schema.format !== undefined) {
    if (schema.format === "uuid") expr = "z.uuid()";
    else if (schema.format === "date-time") {
      expr = "z.iso.datetime({ offset: true })";
    } else {
      throw new Error(
        `${ctx}: unsupported string format "${schema.format}" (fail closed)`,
      );
    }
  }
  if (schema.minLength !== undefined) {
    if (!Number.isInteger(schema.minLength) || schema.minLength < 0) {
      throw new Error(`${ctx}: invalid minLength`);
    }
    if (schema.minLength === 1) {
      expr += ".min(1)";
    } else if (schema.minLength > 1) {
      expr += `.refine((v) => [...v].length >= ${schema.minLength})`;
    }
  }
  if (schema.maxLength !== undefined) {
    if (!Number.isInteger(schema.maxLength) || schema.maxLength < 0) {
      throw new Error(`${ctx}: invalid maxLength`);
    }
    expr += `.refine((v) => [...v].length <= ${schema.maxLength})`;
  }
  if (schema.pattern !== undefined) {
    if (typeof schema.pattern !== "string") {
      throw new Error(`${ctx}: pattern must be a string`);
    }
    expr += `.regex(new RegExp(${JSON.stringify(schema.pattern)}))`;
  }
  return expr;
}

function compileNumberType(
  isInt: boolean,
  schema: JsonSchema,
  ctx: string,
): string {
  assertOnlyKeywords(schema, new Set(["type", "minimum", "maximum"]), ctx);
  let expr = isInt ? "z.number().int()" : "z.number()";
  if (isInt) {
    if (
      typeof schema.minimum !== "number" ||
      typeof schema.maximum !== "number" ||
      !Number.isSafeInteger(schema.minimum) ||
      !Number.isSafeInteger(schema.maximum) ||
      schema.minimum > schema.maximum
    ) {
      throw new Error(
        `${ctx}: integer schema must declare safe-integer minimum and maximum bounds (fail closed)`,
      );
    }
  }
  if (schema.minimum !== undefined) {
    if (typeof schema.minimum !== "number") {
      throw new Error(`${ctx}: minimum must be a number`);
    }
    expr += `.min(${schema.minimum})`;
  }
  if (schema.maximum !== undefined) {
    if (typeof schema.maximum !== "number") {
      throw new Error(`${ctx}: maximum must be a number`);
    }
    expr += `.max(${schema.maximum})`;
  }
  return expr;
}

function compilePrimitiveType(
  typeName: string,
  schema: JsonSchema,
  ctx: string,
): string {
  switch (typeName) {
    case "string":
      return compileStringType(schema, ctx);
    case "integer":
      return compileNumberType(true, schema, ctx);
    case "number":
      return compileNumberType(false, schema, ctx);
    case "boolean":
      assertOnlyKeywords(schema, new Set(["type"]), ctx);
      return "z.boolean()";
    case "null":
      assertOnlyKeywords(schema, new Set(["type"]), ctx);
      return "z.null()";
    default:
      throw new Error(`${ctx}: unsupported type "${typeName}" (fail closed)`);
  }
}

function compileRefSchema(
  schema: JsonSchema,
  currentFile: string,
  registry: SchemaRegistry,
  imports: Map<string, Set<string>>,
  ctx: string,
): string {
  assertOnlyKeywords(schema, new Set(["$ref"]), ctx);
  const { targetFile, defName } = parseRef(schema.$ref!, currentFile, ctx);
  const target = registry.files.get(targetFile);
  if (!target || !Object.prototype.hasOwnProperty.call(target.defs, defName)) {
    throw new Error(`${ctx}: unresolved $ref "${schema.$ref}"`);
  }
  if (targetFile !== currentFile) {
    let set = imports.get(targetFile);
    if (!set) {
      set = new Set();
      imports.set(targetFile, set);
    }
    set.add(`${defName}Schema`);
  }
  return applyDefault(`${defName}Schema`, schema, ctx);
}

function schemaTypeTag(schema: JsonSchema): string | null {
  if (Object.prototype.hasOwnProperty.call(schema, "const")) {
    return schema.const === null ? "null" : typeof schema.const;
  }
  if (typeof schema.type === "string") return schema.type;
  return null;
}

function hasDisjointSharedProperty(a: JsonSchema, b: JsonSchema): boolean {
  const propsA = a.properties ?? {};
  const propsB = b.properties ?? {};
  const reqA = new Set(a.required ?? []);
  const reqB = new Set(b.required ?? []);
  for (const key of Object.keys(propsA)) {
    if (!Object.prototype.hasOwnProperty.call(propsB, key)) continue;
    const pa = propsA[key];
    const pb = propsB[key];
    if (pa === false || pb === false) continue;
    const paConst = Object.prototype.hasOwnProperty.call(pa, "const");
    const pbConst = Object.prototype.hasOwnProperty.call(pb, "const");
    if (
      (reqA.has(key) || reqB.has(key)) &&
      paConst &&
      pbConst &&
      pa.const !== pb.const
    ) {
      return true;
    }
    if (reqA.has(key) && reqB.has(key) && areTwoSchemasDisjoint(pa, pb)) {
      return true;
    }
  }
  return false;
}

function hasForbiddenRequiredKey(a: JsonSchema, b: JsonSchema): boolean {
  const propsA = a.properties ?? {};
  const propsB = b.properties ?? {};
  if (a.additionalProperties === false) {
    for (const key of b.required ?? []) {
      if (!Object.prototype.hasOwnProperty.call(propsA, key)) return true;
    }
  }
  if (b.additionalProperties === false) {
    for (const key of a.required ?? []) {
      if (!Object.prototype.hasOwnProperty.call(propsB, key)) return true;
    }
  }
  return false;
}

function areTwoSchemasDisjoint(a: JsonSchema, b: JsonSchema): boolean {
  const typeA = schemaTypeTag(a);
  const typeB = schemaTypeTag(b);
  if (typeA && typeB && typeA !== typeB) {
    const bothNumeric =
      (typeA === "integer" && typeB === "number") ||
      (typeA === "number" && typeB === "integer");
    if (!bothNumeric) return true;
  }
  if (
    typeof a.const === "string" &&
    b.type === "string" &&
    typeof b.pattern === "string" &&
    !new RegExp(b.pattern).test(a.const)
  ) {
    return true;
  }
  if (
    typeof b.const === "string" &&
    a.type === "string" &&
    typeof a.pattern === "string" &&
    !new RegExp(a.pattern).test(b.const)
  ) {
    return true;
  }
  if (a.type === "object" && b.type === "object") {
    return hasDisjointSharedProperty(a, b) || hasForbiddenRequiredKey(a, b);
  }
  return false;
}

function assertOneOfDisjoint(
  oneOf: JsonSchema[],
  currentFile: string,
  registry: SchemaRegistry,
  ctx: string,
): void {
  const resolved = oneOf.map(
    (branch, idx) =>
      resolveSchema(branch, currentFile, registry, `${ctx}.oneOf[${idx}]`)
        .schema,
  );
  for (let i = 0; i < resolved.length; i++) {
    for (let j = i + 1; j < resolved.length; j++) {
      if (!areTwoSchemasDisjoint(resolved[i], resolved[j])) {
        throw new Error(
          `${ctx}: oneOf branches [${i}] and [${j}] are not provably disjoint (fail closed)`,
        );
      }
    }
  }
}

function assertDiscriminatorValid(
  oneOf: JsonSchema[],
  prop: string,
  currentFile: string,
  registry: SchemaRegistry,
  ctx: string,
): void {
  const seen = new Set<unknown>();
  for (let i = 0; i < oneOf.length; i++) {
    const resolved = resolveSchema(
      oneOf[i],
      currentFile,
      registry,
      `${ctx}.oneOf[${i}]`,
    ).schema;
    if (resolved.type !== "object" || !resolved.required?.includes(prop)) {
      throw new Error(
        `${ctx}: discriminated oneOf branch [${i}] must be an object requiring "${prop}"`,
      );
    }
    const propSchema = resolved.properties?.[prop];
    if (
      !propSchema ||
      !Object.prototype.hasOwnProperty.call(propSchema, "const")
    ) {
      throw new Error(
        `${ctx}: discriminated oneOf branch [${i}] must fix "${prop}" with const`,
      );
    }
    if (seen.has(propSchema.const)) {
      throw new Error(
        `${ctx}: duplicate discriminator const ${JSON.stringify(propSchema.const)}`,
      );
    }
    seen.add(propSchema.const);
  }
}

function assertValidDefaultValue(
  schema: JsonSchema,
  currentFile: string,
  registry: SchemaRegistry,
  ctx: string,
): void {
  if (!Object.prototype.hasOwnProperty.call(schema, "default")) return;
  const val = schema.default;
  const resolved = resolveSchema(schema, currentFile, registry, ctx).schema;
  if (Array.isArray(resolved.enum)) {
    if (!resolved.enum.includes(val)) {
      throw new Error(
        `${ctx}: default value ${JSON.stringify(val)} is not in enum (fail closed)`,
      );
    }
    return;
  }
  if (Object.prototype.hasOwnProperty.call(resolved, "const")) {
    if (val !== resolved.const) {
      throw new Error(
        `${ctx}: default value ${JSON.stringify(val)} does not match const (fail closed)`,
      );
    }
    return;
  }
  throw new Error(
    `${ctx}: default is only supported on optional enum or const schemas (fail closed)`,
  );
}

function compileOneOfSchema(
  schema: JsonSchema,
  currentFile: string,
  registry: SchemaRegistry,
  imports: Map<string, Set<string>>,
  ctx: string,
): string {
  assertOnlyKeywords(schema, new Set(["oneOf", "discriminator"]), ctx);
  const oneOf = schema.oneOf!;
  if (!Array.isArray(oneOf) || oneOf.length < 2) {
    throw new Error(`${ctx}: oneOf must have at least 2 branches`);
  }
  if (schema.discriminator !== undefined) {
    const prop = schema.discriminator.propertyName;
    if (typeof prop !== "string" || prop.length === 0) {
      throw new Error(`${ctx}: discriminator.propertyName must be non-empty`);
    }
    assertDiscriminatorValid(oneOf, prop, currentFile, registry, ctx);
    const branches = oneOf.map((branch, idx) =>
      compileSchemaExpr(
        branch,
        currentFile,
        registry,
        imports,
        `${ctx}.oneOf[${idx}]`,
      ),
    );
    return applyDefault(
      `z.discriminatedUnion(${JSON.stringify(prop)}, [${branches.join(", ")}])`,
      schema,
      ctx,
    );
  }
  // Always prove pairwise disjointness BEFORE any nullable shorthand.
  assertOneOfDisjoint(oneOf, currentFile, registry, ctx);
  if (
    oneOf.length === 2 &&
    oneOf.some((b) => Object.keys(b).length === 1 && b.type === "null")
  ) {
    const nonNull = oneOf.find((b) => b.type !== "null")!;
    const inner = compileSchemaExpr(
      nonNull,
      currentFile,
      registry,
      imports,
      `${ctx}.oneOf`,
    );
    return applyDefault(`${inner}.nullable()`, schema, ctx);
  }
  const branches = oneOf.map((branch, idx) =>
    compileSchemaExpr(
      branch,
      currentFile,
      registry,
      imports,
      `${ctx}.oneOf[${idx}]`,
    ),
  );
  return applyDefault(`z.union([${branches.join(", ")}])`, schema, ctx);
}

function compileObjectSchema(
  schema: JsonSchema,
  currentFile: string,
  registry: SchemaRegistry,
  imports: Map<string, Set<string>>,
  ctx: string,
): string {
  assertOnlyKeywords(
    schema,
    new Set(["type", "properties", "required", "additionalProperties"]),
    ctx,
  );
  if (typeof schema.additionalProperties !== "boolean") {
    throw new Error(
      `${ctx}: object schema must explicitly set boolean additionalProperties (fail closed)`,
    );
  }
  const props = schema.properties ?? {};
  const propEntries = Object.entries(props);
  const required = schema.required ?? [];
  for (const reqKey of required) {
    if (!Object.prototype.hasOwnProperty.call(props, reqKey)) {
      throw new Error(
        `${ctx}: required property "${reqKey}" is not declared in properties (fail closed)`,
      );
    }
  }
  if (propEntries.length === 0 && schema.additionalProperties) {
    return applyDefault("z.record(z.string(), z.unknown())", schema, ctx);
  }
  const requiredSet = new Set(required);
  const fields = propEntries.map(([propName, propSchema]) => {
    const propCtx = `${ctx}.properties.${propName}`;
    if (propSchema === false) {
      if (requiredSet.has(propName)) {
        throw new Error(
          `${propCtx}: forbidden property cannot also be required (fail closed)`,
        );
      }
      return `${quoteKey(propName)}: z.never().optional()`;
    }
    const hasDefault = Object.prototype.hasOwnProperty.call(
      propSchema,
      "default",
    );
    if (hasDefault && requiredSet.has(propName)) {
      throw new Error(
        `${propCtx}: default is not allowed on a required property (fail closed)`,
      );
    }
    assertValidDefaultValue(propSchema, currentFile, registry, propCtx);
    let fieldExpr = compileSchemaExpr(
      propSchema,
      currentFile,
      registry,
      imports,
      propCtx,
      !requiredSet.has(propName),
    );
    if (!requiredSet.has(propName) && !hasDefault) {
      fieldExpr += ".optional()";
    }
    return `${quoteKey(propName)}: ${fieldExpr}`;
  });
  const ctor = schema.additionalProperties ? "z.object" : "z.strictObject";
  return applyDefault(`${ctor}({ ${fields.join(", ")} })`, schema, ctx);
}

function compileTypeArray(
  types: string[],
  schema: JsonSchema,
  ctx: string,
): string {
  const unique = new Set(types);
  if (unique.size !== types.length) {
    throw new Error(
      `${ctx}: duplicate entries in type array [${types.join(", ")}] (fail closed)`,
    );
  }
  if (
    unique.size === ALL_JSON_TYPES.size &&
    [...unique].every((t) => ALL_JSON_TYPES.has(t))
  ) {
    assertOnlyKeywords(schema, new Set(["type"]), ctx);
    return applyDefault("z.unknown()", schema, ctx);
  }
  if (unique.size === 2 && unique.has("null")) {
    const nonNullType = types.find((t) => t !== "null")!;
    return applyDefault(
      `${compilePrimitiveType(nonNullType, schema, ctx)}.nullable()`,
      schema,
      ctx,
    );
  }
  throw new Error(
    `${ctx}: unsupported type union [${types.join(", ")}] (fail closed)`,
  );
}

export function validateEnumSchema(
  schema: JsonSchema,
  ctx: string,
  allowDefault = false,
): string[] {
  assertSupportedKeywords(schema, ctx);
  assertOnlyKeywords(schema, new Set(["type", "enum"]), ctx);
  if (
    !allowDefault &&
    Object.prototype.hasOwnProperty.call(schema, "default")
  ) {
    throw new Error(
      `${ctx}: default is not supported on top-level enum definitions (fail closed)`,
    );
  }
  if (schema.type !== undefined && schema.type !== "string") {
    throw new Error(`${ctx}: enum type must be "string" (fail closed)`);
  }
  if (
    !Array.isArray(schema.enum) ||
    schema.enum.length === 0 ||
    !schema.enum.every((v): v is string => typeof v === "string")
  ) {
    throw new Error(
      `${ctx}: only non-empty string enums are supported (fail closed)`,
    );
  }
  if (new Set(schema.enum).size !== schema.enum.length) {
    throw new Error(`${ctx}: duplicate entries in enum (fail closed)`);
  }
  return schema.enum;
}

export function compileSchemaExpr(
  schema: JsonSchema,
  currentFile: string,
  registry: SchemaRegistry,
  imports: Map<string, Set<string>>,
  ctx: string,
  allowDefault = false,
): string {
  assertSupportedKeywords(schema, ctx);
  if (Object.prototype.hasOwnProperty.call(schema, "default")) {
    if (!allowDefault) {
      throw new Error(
        `${ctx}: default is only supported on optional object properties (fail closed)`,
      );
    }
    assertValidDefaultValue(schema, currentFile, registry, ctx);
  }

  if (schema.$ref !== undefined) {
    return compileRefSchema(schema, currentFile, registry, imports, ctx);
  }

  if (Object.prototype.hasOwnProperty.call(schema, "const")) {
    assertOnlyKeywords(schema, new Set(["const"]), ctx);
    const val = schema.const;
    if (
      typeof val !== "string" &&
      typeof val !== "number" &&
      typeof val !== "boolean" &&
      val !== null
    ) {
      throw new Error(`${ctx}: const must be a JSON primitive`);
    }
    return applyDefault(`z.literal(${JSON.stringify(val)})`, schema, ctx);
  }

  if (schema.enum !== undefined) {
    const values = validateEnumSchema(schema, ctx, true);
    assertValidDefaultValue(schema, currentFile, registry, ctx);
    const items = values.map((v) => JSON.stringify(v)).join(", ");
    return applyDefault(`z.enum([${items}])`, schema, ctx);
  }

  if (schema.oneOf !== undefined) {
    return compileOneOfSchema(schema, currentFile, registry, imports, ctx);
  }

  if (Array.isArray(schema.type)) {
    return compileTypeArray(schema.type, schema, ctx);
  }

  if (schema.type === "array") {
    assertOnlyKeywords(schema, new Set(["type", "items"]), ctx);
    if (!schema.items) {
      throw new Error(`${ctx}: array schema must define items (fail closed)`);
    }
    const itemExpr = compileSchemaExpr(
      schema.items,
      currentFile,
      registry,
      imports,
      `${ctx}.items`,
    );
    return applyDefault(`z.array(${itemExpr})`, schema, ctx);
  }

  if (schema.type === "object") {
    return compileObjectSchema(schema, currentFile, registry, imports, ctx);
  }

  if (typeof schema.type === "string") {
    return applyDefault(
      compilePrimitiveType(schema.type, schema, ctx),
      schema,
      ctx,
    );
  }

  throw new Error(
    `${ctx}: schema must specify type, enum, const, oneOf, or $ref`,
  );
}
