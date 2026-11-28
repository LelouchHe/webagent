import assert from "node:assert/strict";
import { resolve } from "node:path";
import { describe, it } from "node:test";
import { ESLint } from "eslint";

const ROOT = resolve(import.meta.dirname, "..");

const eslint = new ESLint({ cwd: ROOT });

async function restrictedImportErrors(
  relPath: string,
  code: string,
): Promise<string[]> {
  const [result] = await eslint.lintText(code, {
    filePath: resolve(ROOT, relPath),
  });
  assert.equal(
    result.fatalErrorCount,
    0,
    `fatal lint error while checking ${relPath}: ${result.messages
      .filter((m) => m.fatal)
      .map((m) => m.message)
      .join("; ")}`,
  );
  return result.messages
    .filter((message) => message.ruleId === "no-restricted-imports")
    .map((message) => message.message);
}

describe("ESLint architecture dependency boundary matrix", () => {
  it("allows Core modules to import the neutral host/api.ts port", async () => {
    for (const [file, code] of [
      [
        "src/task-ops.ts",
        'import type { TaskHost } from "./host/api.ts";\nexport type X = TaskHost;\n',
      ],
      [
        "src/task-delete.ts",
        'import type { RemoteTaskDeleter } from "./host/api.ts";\nexport type X = RemoteTaskDeleter;\n',
      ],
      [
        "src/task-manager.ts",
        'import type { RemoteTaskDeleter } from "./host/api.ts";\nexport type X = RemoteTaskDeleter;\n',
      ],
      [
        "src/store/index.ts",
        'import type { TaskHost } from "../host/api.ts";\nexport type X = TaskHost;\n',
      ],
      [
        "src/store/tasks.ts",
        'import type { TaskHost } from "../host/api.ts";\nexport type X = TaskHost;\n',
      ],
    ] as const) {
      const errors = await restrictedImportErrors(file, code);
      assert.deepEqual(
        errors,
        [],
        `${file} should be allowed to import host/api.ts`,
      );
    }
  });

  it("forbids Core modules from importing concrete host implementations", async () => {
    for (const [file, specifier] of [
      ["src/task-ops.ts", "./host/local/adapter.ts"],
      ["src/task-ops.ts", "./host/remote/registry.ts"],
      ["src/task-ops.ts", "./host/tasks.ts"],
      ["src/task-ops.ts", "./host/link-sync.ts"],
      ["src/task-manager.ts", "./host/local/adapter.ts"],
      ["src/task-manager.ts", "./host/tasks.ts"],
      ["src/store/index.ts", "../host/tasks.ts"],
      ["src/store/tasks.ts", "../host/local/adapter.ts"],
    ] as const) {
      const errors = await restrictedImportErrors(
        file,
        `import type * as x from "${specifier}";\nexport type X = typeof x;\n`,
      );
      assert.ok(
        errors.length > 0,
        `${file} must not be allowed to import ${specifier}`,
      );
    }
  });

  it("forbids HTTP, MCP, and api/** from importing host/** including host/api.ts", async () => {
    for (const [file, specifier] of [
      ["src/http/routes.ts", "../host/api.ts"],
      ["src/http/routes.ts", "../host/tasks.ts"],
      ["src/mcp/tools.ts", "../host/api.ts"],
      ["src/mcp/tools.ts", "../host/tasks.ts"],
      ["src/api/tasks.ts", "../host/api.ts"],
    ] as const) {
      const errors = await restrictedImportErrors(
        file,
        `import type * as x from "${specifier}";\nexport type X = typeof x;\n`,
      );
      assert.ok(
        errors.length > 0,
        `${file} must not be allowed to import ${specifier}`,
      );
    }
  });

  it("forbids host/local and host/remote cross-imports across shallow and deep relative paths", async () => {
    for (const [file, specifier] of [
      ["src/host/local/adapter.ts", "../remote/registry.ts"],
      ["src/host/local/adapter.ts", "../../remote/connection.ts"],
      ["src/host/local/adapter.ts", "../../host/remote/registry.ts"],
      ["src/host/remote/registry.ts", "../local/adapter.ts"],
      ["src/host/remote/registry.ts", "../../local/adapter.ts"],
      ["src/host/remote/registry.ts", "../../host/local/adapter.ts"],
    ] as const) {
      const errors = await restrictedImportErrors(
        file,
        `import type * as x from "${specifier}";\nexport type X = typeof x;\n`,
      );
      assert.ok(
        errors.length > 0,
        `${file} must not be allowed to import ${specifier}`,
      );
    }
  });

  it("forbids TaskManager, Store, and Host modules from importing HTTP or MCP entrypoints", async () => {
    for (const [file, specifier] of [
      ["src/task-manager.ts", "./mcp/server.ts"],
      ["src/task-manager.ts", "./mcp/capability.ts"],
      ["src/task-manager.ts", "./http/routes.ts"],
      ["src/store/index.ts", "../http/routes.ts"],
      ["src/store/index.ts", "../mcp/server.ts"],
      ["src/store/tasks.ts", "../http/routes.ts"],
      ["src/store/tasks.ts", "../mcp/server.ts"],
      ["src/host/tasks.ts", "../mcp/server.ts"],
      ["src/host/tasks.ts", "../http/routes.ts"],
    ] as const) {
      const errors = await restrictedImportErrors(
        file,
        `import type * as x from "${specifier}";\nexport type X = typeof x;\n`,
      );
      assert.ok(
        errors.length > 0,
        `${file} must not be allowed to import ${specifier}`,
      );
    }
  });

  it("forbids host/api.ts from importing or re-exporting concrete Host implementations or local services", async () => {
    const allowed = await restrictedImportErrors(
      "src/host/api.ts",
      'import type { TaskOps } from "../api/tasks.ts";\nexport type X = TaskOps;\n',
    );
    assert.deepEqual(
      allowed,
      [],
      "host/api.ts should be allowed to import ../api/tasks.ts",
    );

    for (const specifier of [
      "./local/adapter.ts",
      "./remote/registry.ts",
      "./tasks.ts",
      "./link-sync.ts",
      "../store/index.ts",
      "../store/ops.ts",
      "../task-manager.ts",
    ]) {
      const importErrors = await restrictedImportErrors(
        "src/host/api.ts",
        `import type * as x from "${specifier}";\nexport type X = typeof x;\n`,
      );
      assert.ok(
        importErrors.length > 0,
        `src/host/api.ts must not be allowed to import ${specifier}`,
      );
      const reexportErrors = await restrictedImportErrors(
        "src/host/api.ts",
        `export type * from "${specifier}";\n`,
      );
      assert.ok(
        reexportErrors.length > 0,
        `src/host/api.ts must not be allowed to re-export ${specifier}`,
      );
    }
  });

  it("forbids restricted layers from importing or re-exporting store/index.ts or deep store submodules", async () => {
    for (const [file, specifier] of [
      ["src/api/tasks.ts", "../store/index.ts"],
      ["src/api/tasks.ts", "../store/ops.ts"],
      ["src/mcp/tools.ts", "../store/index.ts"],
      ["src/mcp/tools.ts", "../store/ops.ts"],
      ["src/host/remote/registry.ts", "../../store/index.ts"],
      ["src/host/remote/registry.ts", "../../store/ops.ts"],
      ["src/host/api.ts", "../store/index.ts"],
      ["src/host/api.ts", "../store/ops.ts"],
      ["src/shared/sync/request.ts", "../../store/index.ts"],
      ["src/shared/sync/request.ts", "../../store/ops.ts"],
    ] as const) {
      const importErrors = await restrictedImportErrors(
        file,
        `import type * as x from "${specifier}";\nexport type X = typeof x;\n`,
      );
      assert.ok(
        importErrors.length > 0,
        `${file} must not be allowed to import ${specifier}`,
      );
      const reexportErrors = await restrictedImportErrors(
        file,
        `export type * from "${specifier}";\n`,
      );
      assert.ok(
        reexportErrors.length > 0,
        `${file} must not be allowed to re-export ${specifier}`,
      );
    }
  });

  it("exempts server.ts as the composition root", async () => {
    const errors = await restrictedImportErrors(
      "src/server.ts",
      [
        'import type * as a from "./mcp/server.ts";',
        'import type * as b from "./http/routes.ts";',
        'import type * as c from "./host/tasks.ts";',
        'import type * as d from "./host/local/adapter.ts";',
        'import type * as e from "./host/remote/registry.ts";',
        "export type X = [typeof a, typeof b, typeof c, typeof d, typeof e];",
      ].join("\n"),
    );
    assert.deepEqual(
      errors,
      [],
      "server.ts must remain exempt as the composition root",
    );
  });
});
