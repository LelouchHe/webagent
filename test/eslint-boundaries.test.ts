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
        "src/core-services.ts",
        'import type { TaskHost } from "./host/api.ts";\nexport type X = TaskHost;\n',
      ],
      [
        "src/task-delete.ts",
        'import type { TaskHost } from "./host/api.ts";\nexport type X = TaskHost;\n',
      ],
      [
        "src/task/index.ts",
        'import type { TaskHost } from "../host/api.ts";\nexport type X = TaskHost;\n',
      ],
      [
        "src/task/lifecycle.ts",
        'import type { TaskHost } from "../host/api.ts";\nexport type X = TaskHost;\n',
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

  it("forbids Core modules from importing host/index.ts or concrete host implementations", async () => {
    for (const [file, specifier] of [
      ["src/core-services.ts", "./host/index.ts"],
      ["src/core-services.ts", "./host/local/adapter.ts"],
      ["src/core-services.ts", "./host/remote/registry.ts"],
      ["src/core-services.ts", "./host/tasks.ts"],
      ["src/core-services.ts", "./host/link-sync.ts"],
      ["src/task/index.ts", "../host/index.ts"],
      ["src/task/index.ts", "../host/local/adapter.ts"],
      ["src/task/index.ts", "../host/tasks.ts"],
      ["src/task/turns.ts", "../host/index.ts"],
      ["src/task/turns.ts", "../host/local/adapter.ts"],
      ["src/store/index.ts", "../host/index.ts"],
      ["src/store/index.ts", "../host/tasks.ts"],
      ["src/store/tasks.ts", "../host/index.ts"],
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

  it("forbids HTTP, MCP, api/**, and shared/sync/** from importing host/** including host/api.ts and host/index.ts", async () => {
    for (const [file, specifier] of [
      ["src/http/index.ts", "../host/api.ts"],
      ["src/http/index.ts", "../host/index.ts"],
      ["src/http/tasks.ts", "../host/api.ts"],
      ["src/http/tasks.ts", "../host/tasks.ts"],
      ["src/mcp/tools.ts", "../host/api.ts"],
      ["src/mcp/tools.ts", "../host/index.ts"],
      ["src/mcp/tools.ts", "../host/tasks.ts"],
      ["src/api/tasks.ts", "../host/api.ts"],
      ["src/api/tasks.ts", "../host/index.ts"],
      ["src/shared/sync/request.ts", "../../host/api.ts"],
      ["src/shared/sync/request.ts", "../../host/index.ts"],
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

  it("forbids host/local and host/remote cross-imports and own host/index.ts back-imports", async () => {
    for (const [file, specifier] of [
      ["src/host/local/adapter.ts", "../api.ts"],
      ["src/host/remote/registry.ts", "../api.ts"],
    ] as const) {
      const errors = await restrictedImportErrors(
        file,
        `import type * as x from "${specifier}";\nexport type X = typeof x;\n`,
      );
      assert.deepEqual(
        errors,
        [],
        `${file} should be allowed to import ${specifier}`,
      );
    }

    for (const [file, specifier] of [
      ["src/host/local/adapter.ts", "../remote/registry.ts"],
      ["src/host/local/adapter.ts", "../../remote/connection.ts"],
      ["src/host/local/adapter.ts", "../../host/remote/registry.ts"],
      ["src/host/local/adapter.ts", "../index.ts"],
      ["src/host/local/adapter.ts", "../../host/index.ts"],
      ["src/host/remote/registry.ts", "../local/adapter.ts"],
      ["src/host/remote/registry.ts", "../../local/adapter.ts"],
      ["src/host/remote/registry.ts", "../../host/local/adapter.ts"],
      ["src/host/remote/registry.ts", "../index.ts"],
      ["src/host/remote/registry.ts", "../../host/index.ts"],
      ["src/host/tasks.ts", "./index.ts"],
      ["src/host/tasks.ts", "../host/index.ts"],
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
      ["src/task/index.ts", "../mcp/index.ts"],
      ["src/task/index.ts", "../mcp/server.ts"],
      ["src/task/index.ts", "../mcp/capability.ts"],
      ["src/task/index.ts", "../http/index.ts"],
      ["src/task/turns.ts", "../mcp/index.ts"],
      ["src/task/turns.ts", "../http/index.ts"],
      ["src/store/index.ts", "../http/index.ts"],
      ["src/store/index.ts", "../mcp/index.ts"],
      ["src/store/tasks.ts", "../http/index.ts"],
      ["src/store/tasks.ts", "../mcp/index.ts"],
      ["src/host/tasks.ts", "../mcp/index.ts"],
      ["src/host/tasks.ts", "../http/index.ts"],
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

  it("forbids host/api.ts from importing or re-exporting host/index.ts, concrete Host implementations, or local services", async () => {
    const allowed = await restrictedImportErrors(
      "src/host/api.ts",
      'import type { TaskOps } from "../api/index.ts";\nexport type X = TaskOps;\n',
    );
    assert.deepEqual(
      allowed,
      [],
      "host/api.ts should be allowed to import ../api/index.ts",
    );

    for (const specifier of [
      "./index.ts",
      "../host/index.ts",
      "./local/adapter.ts",
      "./remote/registry.ts",
      "./tasks.ts",
      "./directory.ts",
      "./link-sync.ts",
      "../store/index.ts",
      "../store/ops.ts",
      "../task/index.ts",
      "../task/turns.ts",
      "../http/index.ts",
      "../mcp/index.ts",
      "../api/tasks.ts",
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

  it("forbids HTTP, MCP, api/**, host/remote, host/api, and shared/sync from importing or re-exporting store/ or task/ (zero exceptions)", async () => {
    for (const [file, specifier] of [
      ["src/http/index.ts", "../store/index.ts"],
      ["src/http/index.ts", "../store/ops.ts"],
      ["src/http/index.ts", "../task/index.ts"],
      ["src/http/index.ts", "../task/turns.ts"],
      ["src/http/tasks.ts", "../store/index.ts"],
      ["src/http/tasks.ts", "../task/index.ts"],
      ["src/http/ops-adapter.ts", "../store/index.ts"],
      ["src/http/ops-adapter.ts", "../store/ops.ts"],
      ["src/api/tasks.ts", "../store/index.ts"],
      ["src/api/tasks.ts", "../store/ops.ts"],
      ["src/api/tasks.ts", "../task/index.ts"],
      ["src/api/tasks.ts", "../task/turns.ts"],
      ["src/mcp/tools.ts", "../store/index.ts"],
      ["src/mcp/tools.ts", "../store/ops.ts"],
      ["src/mcp/tools.ts", "../task/index.ts"],
      ["src/mcp/tools.ts", "../task/turns.ts"],
      ["src/host/remote/registry.ts", "../../store/index.ts"],
      ["src/host/remote/registry.ts", "../../store/ops.ts"],
      ["src/host/remote/registry.ts", "../../task/index.ts"],
      ["src/host/remote/registry.ts", "../../task/turns.ts"],
      ["src/host/api.ts", "../store/index.ts"],
      ["src/host/api.ts", "../store/ops.ts"],
      ["src/host/api.ts", "../task/index.ts"],
      ["src/host/api.ts", "../task/turns.ts"],
      ["src/shared/sync/request.ts", "../../store/index.ts"],
      ["src/shared/sync/request.ts", "../../store/ops.ts"],
      ["src/shared/sync/request.ts", "../../task/index.ts"],
      ["src/shared/sync/request.ts", "../../task/turns.ts"],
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

  it("enforces package index.ts entrypoints across store, task, api, http, mcp, host, and shared/sync", async () => {
    for (const [file, specifier] of [
      ["src/core-services.ts", "./store/index.ts"],
      ["src/core-services.ts", "./task/index.ts"],
      ["src/core-services.ts", "./api/index.ts"],
      ["src/core-services.ts", "./shared/sync/index.ts"],
      ["src/http/tasks.ts", "../api/index.ts"],
      ["src/http/tasks.ts", "../shared/sync/index.ts"],
      ["src/mcp/tools.ts", "../api/index.ts"],
      ["src/host/tasks.ts", "../store/index.ts"],
      ["src/host/tasks.ts", "../task/index.ts"],
      ["src/host/tasks.ts", "../api/index.ts"],
      ["src/host/local/adapter.ts", "../../store/index.ts"],
      ["src/host/local/adapter.ts", "../../task/index.ts"],
      ["src/host/local/adapter.ts", "../../api/index.ts"],
      ["src/server.ts", "./store/index.ts"],
      ["src/server.ts", "./task/index.ts"],
      ["src/server.ts", "./api/index.ts"],
      ["src/server.ts", "./http/index.ts"],
      ["src/server.ts", "./mcp/index.ts"],
      ["src/server.ts", "./host/index.ts"],
      ["src/server.ts", "./shared/sync/index.ts"],
      ["test/ops-store.test.ts", "../src/store/index.ts"],
      ["test/ops-store.test.ts", "../src/task/index.ts"],
      ["test/ops-store.test.ts", "../src/api/index.ts"],
      ["test/ops-store.test.ts", "../src/http/index.ts"],
      ["test/ops-store.test.ts", "../src/mcp/index.ts"],
      ["test/ops-store.test.ts", "../src/host/index.ts"],
      ["test/ops-store.test.ts", "../src/host/api.ts"],
      ["test/ops-store.test.ts", "../src/shared/sync/index.ts"],
      ["scripts/create-token.ts", "../src/store/index.ts"],
      ["scripts/create-token.ts", "../src/task/index.ts"],
      ["scripts/create-token.ts", "../src/api/index.ts"],
      ["scripts/create-token.ts", "../src/http/index.ts"],
      ["scripts/create-token.ts", "../src/mcp/index.ts"],
      ["scripts/create-token.ts", "../src/host/index.ts"],
      ["scripts/create-token.ts", "../src/host/api.ts"],
      ["scripts/create-token.ts", "../src/shared/sync/index.ts"],
    ] as const) {
      const errors = await restrictedImportErrors(
        file,
        `import type * as x from "${specifier}";\nexport type X = typeof x;\n`,
      );
      assert.deepEqual(
        errors,
        [],
        `${file} should be allowed to import ${specifier}`,
      );
    }

    for (const [file, specifier] of [
      ["src/core-services.ts", "./store/tasks.ts"],
      ["src/core-services.ts", "./task/turns.ts"],
      ["src/core-services.ts", "./api/tasks.ts"],
      ["src/core-services.ts", "./shared/sync/request.ts"],
      ["src/http/tasks.ts", "../api/tasks.ts"],
      ["src/http/tasks.ts", "../shared/sync/request.ts"],
      ["src/mcp/tools.ts", "../api/tasks.ts"],
      ["src/host/tasks.ts", "../store/tasks.ts"],
      ["src/host/tasks.ts", "../task/turns.ts"],
      ["src/host/tasks.ts", "../api/tasks.ts"],
      ["src/host/local/adapter.ts", "../../store/tasks.ts"],
      ["src/host/local/adapter.ts", "../../task/turns.ts"],
      ["src/host/local/adapter.ts", "../../api/tasks.ts"],
      ["src/server.ts", "./store/tasks.ts"],
      ["src/server.ts", "./task/turns.ts"],
      ["src/server.ts", "./api/tasks.ts"],
      ["src/server.ts", "./http/tasks.ts"],
      ["src/server.ts", "./mcp/server.ts"],
      ["src/server.ts", "./host/tasks.ts"],
      ["src/server.ts", "./host/local/adapter.ts"],
      ["src/server.ts", "./host/remote/registry.ts"],
      ["src/server.ts", "./shared/sync/request.ts"],
      ["test/ops-store.test.ts", "../src/store/ops.ts"],
      ["test/ops-store.test.ts", "../src/task/turns.ts"],
      ["test/ops-store.test.ts", "../src/api/tasks.ts"],
      ["test/ops-store.test.ts", "../src/http/ops-adapter.ts"],
      ["test/ops-store.test.ts", "../src/mcp/server.ts"],
      ["test/ops-store.test.ts", "../src/host/tasks.ts"],
      ["test/ops-store.test.ts", "../src/host/local/adapter.ts"],
      ["test/ops-store.test.ts", "../src/host/remote/registry.ts"],
      ["test/ops-store.test.ts", "../src/shared/sync/request.ts"],
      ["scripts/create-token.ts", "../src/store/tasks.ts"],
      ["scripts/create-token.ts", "../src/task/turns.ts"],
      ["scripts/create-token.ts", "../src/api/tasks.ts"],
      ["scripts/create-token.ts", "../src/http/tasks.ts"],
      ["scripts/create-token.ts", "../src/mcp/server.ts"],
      ["scripts/create-token.ts", "../src/host/tasks.ts"],
      ["scripts/create-token.ts", "../src/shared/sync/request.ts"],
    ] as const) {
      const errors = await restrictedImportErrors(
        file,
        `import type * as x from "${specifier}";\nexport type X = typeof x;\n`,
      );
      assert.ok(
        errors.length > 0,
        `${file} must not be allowed to deep-import ${specifier}`,
      );
    }
  });

  it("forbids package submodules from importing their own index.ts while allowing sibling imports", async () => {
    for (const [file, specifier] of [
      ["src/store/tasks.ts", "./types.ts"],
      ["src/store/tasks.ts", "../task/index.ts"],
      ["src/task/turns.ts", "./types.ts"],
      ["src/task/turns.ts", "../store/index.ts"],
      ["src/api/task-commands.ts", "./tasks.ts"],
      ["src/http/tasks.ts", "./shared.ts"],
      ["src/mcp/tools.ts", "./capability.ts"],
      ["src/shared/sync/feed.ts", "./request.ts"],
    ] as const) {
      const errors = await restrictedImportErrors(
        file,
        `import type * as x from "${specifier}";\nexport type X = typeof x;\n`,
      );
      assert.deepEqual(
        errors,
        [],
        `${file} should be allowed to import ${specifier}`,
      );
    }

    for (const [file, specifier] of [
      ["src/store/tasks.ts", "./index.ts"],
      ["src/store/tasks.ts", "../store/index.ts"],
      ["src/store/tasks.ts", "../task/turns.ts"],
      ["src/task/turns.ts", "./index.ts"],
      ["src/task/turns.ts", "../task/index.ts"],
      ["src/task/turns.ts", "../store/tasks.ts"],
      ["src/api/task-commands.ts", "./index.ts"],
      ["src/api/task-commands.ts", "../api/index.ts"],
      ["src/http/tasks.ts", "./index.ts"],
      ["src/http/tasks.ts", "../http/index.ts"],
      ["src/mcp/tools.ts", "./index.ts"],
      ["src/mcp/tools.ts", "../mcp/index.ts"],
      ["src/shared/sync/feed.ts", "./index.ts"],
      ["src/shared/sync/feed.ts", "../sync/index.ts"],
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

  it("forbids browser code in public/js/ from importing http/, mcp/, host/, store/, task/, or deep shared/sync/", async () => {
    for (const specifier of [
      "../../src/shared/sync/index.ts",
      "../../src/shared/file-viewer-limits.ts",
    ]) {
      const errors = await restrictedImportErrors(
        "public/js/state.ts",
        `import type * as x from "${specifier}";\nexport type X = typeof x;\n`,
      );
      assert.deepEqual(
        errors,
        [],
        `public/js/state.ts should be allowed to import ${specifier}`,
      );
    }

    for (const specifier of [
      "../../src/http/index.ts",
      "../../src/http/files.ts",
      "../../src/mcp/index.ts",
      "../../src/host/index.ts",
      "../../src/host/api.ts",
      "../../src/store/index.ts",
      "../../src/store/types.ts",
      "../../src/task/index.ts",
      "../../src/task/types.ts",
      "../../src/shared/sync/request.ts",
    ]) {
      const errors = await restrictedImportErrors(
        "public/js/state.ts",
        `import type * as x from "${specifier}";\nexport type X = typeof x;\n`,
      );
      assert.ok(
        errors.length > 0,
        `public/js/state.ts must not be allowed to import ${specifier}`,
      );
    }
  });

  it("allows server.ts to compose package entrypoints without deep internal imports or host/api.ts", async () => {
    const errors = await restrictedImportErrors(
      "src/server.ts",
      [
        'import type * as a from "./mcp/index.ts";',
        'import type * as b from "./http/index.ts";',
        'import type * as c from "./host/index.ts";',
        'import type * as e from "./api/index.ts";',
        'import type * as f from "./store/index.ts";',
        'import type * as g from "./task/index.ts";',
        'import type * as h from "./shared/sync/index.ts";',
        "export type X = [typeof a, typeof b, typeof c, typeof e, typeof f, typeof g, typeof h];",
      ].join("\n"),
    );
    assert.deepEqual(
      errors,
      [],
      "server.ts must be allowed to assemble package entrypoints",
    );

    const serverHostApiErrors = await restrictedImportErrors(
      "src/server.ts",
      'import type * as x from "./host/api.ts";\nexport type X = typeof x;\n',
    );
    assert.ok(
      serverHostApiErrors.length > 0,
      "server.ts must assemble Host via ./host/index.ts, not Core-only ./host/api.ts",
    );

    for (const [file, specifier] of [
      ["src/host/api.ts", "././index.ts"],
      ["src/host/api.ts", ".//index.ts"],
      ["src/host/api.ts", "../host/./local/../index.ts"],
      ["src/host/remote/registry.ts", "./../index.ts"],
      ["src/host/remote/registry.ts", "..//index.ts"],
      ["src/host/remote/registry.ts", "../remote/../index.ts"],
      ["src/host/local/adapter.ts", "../../host/./index.ts"],
      ["src/host/local/adapter.ts", "..//index.ts"],
      ["src/host/local/adapter.ts", "../local/../index.ts"],
      ["src/host/local/adapter.ts", "../local./../index.ts"],
    ] as const) {
      const backImportErrors = await restrictedImportErrors(
        file,
        `import type * as x from "${specifier}";\nexport type X = typeof x;\n`,
      );
      assert.ok(
        backImportErrors.length > 0,
        `${file} must not be allowed to back-import Host barrel via ${specifier}`,
      );
    }

    for (const file of [
      "src/host/local/adapter.ts",
      "src/host/remote/registry.ts",
    ] as const) {
      const hostApiErrors = await restrictedImportErrors(
        file,
        'import type * as x from "../api.ts";\nexport type X = typeof x;\n',
      );
      assert.deepEqual(
        hostApiErrors,
        [],
        `${file} must remain allowed to import ../api.ts`,
      );
    }
  });

  it("enforces contracts/ single-entrypoint, platform neutrality, and shared/sync isolation", async () => {
    // Allowed: external layers (Core, HTTP, MCP, api, host, browser, tests) import contracts/index.ts
    for (const [file, specifier] of [
      ["src/types.ts", "./contracts/index.ts"],
      ["src/http/task-writes.ts", "../contracts/index.ts"],
      ["src/api/task-commands.ts", "../contracts/index.ts"],
      ["src/host/remote/connection.ts", "../../contracts/index.ts"],
      ["public/js/api.ts", "../../src/contracts/index.ts"],
      ["test/contracts-codegen.test.ts", "../src/contracts/index.ts"],
    ] as const) {
      const errors = await restrictedImportErrors(
        file,
        `import type * as x from "${specifier}";\nexport type X = typeof x;\n`,
      );
      assert.deepEqual(
        errors,
        [],
        `${file} should be allowed to import ${specifier}`,
      );
    }

    // Allowed: contracts/generated/* may import sibling generated files
    const siblingErrors = await restrictedImportErrors(
      "src/contracts/generated/events.ts",
      'import type * as x from "./common.ts";\nexport type X = typeof x;\n',
    );
    assert.deepEqual(siblingErrors, []);

    // Forbidden: external layers deep-importing contracts/generated/*
    for (const [file, specifier] of [
      ["src/types.ts", "./contracts/generated/common.ts"],
      ["src/http/task-writes.ts", "../contracts/generated/tasks.ts"],
      ["src/api/task-commands.ts", "../contracts/generated/tasks.ts"],
      ["src/host/remote/connection.ts", "../../contracts/generated/link.ts"],
      ["public/js/api.ts", "../../src/contracts/generated/tasks.ts"],
      [
        "test/contracts-codegen.test.ts",
        "../src/contracts/generated/common.ts",
      ],
    ] as const) {
      const errors = await restrictedImportErrors(
        file,
        `import type * as x from "${specifier}";\nexport type X = typeof x;\n`,
      );
      assert.ok(
        errors.length > 0,
        `${file} must not be allowed to deep-import ${specifier}`,
      );
    }

    // Forbidden: shared/sync importing contracts/** at all
    for (const specifier of [
      "../../contracts/index.ts",
      "../../contracts/generated/events.ts",
      "../../contracts/generated/link.ts",
    ]) {
      const errors = await restrictedImportErrors(
        "src/shared/sync/feed.ts",
        `import type * as x from "${specifier}";\nexport type X = typeof x;\n`,
      );
      assert.ok(
        errors.length > 0,
        `src/shared/sync/feed.ts must not be allowed to import ${specifier}`,
      );
    }

    // Forbidden: contracts/** importing Node, bare fs, SQLite, server/domain layers, or back-importing index.ts
    for (const specifier of [
      "fs",
      "node:fs",
      "better-sqlite3",
      "../../core-services.ts",
      "../../auth.ts",
      "../../store/index.ts",
      "../../task/index.ts",
      "../../host/api.ts",
      "../../http/index.ts",
      "../../mcp/index.ts",
      "../../api/index.ts",
      "../index.ts",
    ]) {
      const errors = await restrictedImportErrors(
        "src/contracts/generated/common.ts",
        `import type * as x from "${specifier}";\nexport type X = typeof x;\n`,
      );
      assert.ok(
        errors.length > 0,
        `src/contracts/generated/common.ts must not be allowed to import ${specifier}`,
      );
    }
  });

  it("enforces C3 closed dependency boundary on src/commands/** and audited pure leaf src/shared/task-title.ts", async () => {
    async function boundaryErrors(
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
        .filter(
          (message) =>
            message.ruleId === "no-restricted-imports" ||
            message.ruleId === "no-restricted-syntax",
        )
        .map((message) => `${message.ruleId}: ${message.message}`);
    }

    // Allowed in src/commands/: sibling './*.ts', '../api/index.ts', '../host/api.ts', '../shared/task-title.ts'
    for (const [file, specifier] of [
      ["src/commands/reads.ts", "./relations.ts"],
      ["src/commands/reads.ts", "../api/index.ts"],
      ["src/commands/reads.ts", "../host/api.ts"],
      ["src/commands/reads.ts", "../shared/task-title.ts"],
    ] as const) {
      const errors = await boundaryErrors(
        file,
        `import type * as x from "${specifier}";\nexport type X = typeof x;\n`,
      );
      assert.deepEqual(
        errors,
        [],
        `${file} should be allowed to import ${specifier}`,
      );
    }

    // Negative proof 1: direct store/ and task/ imports & re-exports
    for (const specifier of [
      "../store/index.ts",
      "../store/tasks.ts",
      "../task/index.ts",
      "../task/turns.ts",
    ]) {
      const impErrors = await boundaryErrors(
        "src/commands/reads.ts",
        `import type * as x from "${specifier}";\nexport type X = typeof x;\n`,
      );
      assert.ok(
        impErrors.length > 0,
        `src/commands/reads.ts must not import ${specifier}`,
      );
      const reexportErrors = await boundaryErrors(
        "src/commands/reads.ts",
        `export type * from "${specifier}";\n`,
      );
      assert.ok(
        reexportErrors.length > 0,
        `src/commands/reads.ts must not re-export ${specifier}`,
      );
    }

    // Negative proof 2: unscoped helper / value import / value re-export / non-audited shared/** / Node modules
    for (const specifier of [
      "../core-services.ts",
      "../task-collaboration.ts",
      "../obligation-controller.ts",
      "../shared/time.ts",
      "../shared/sync/index.ts",
      "../contracts/index.ts",
      "node:fs",
      "node:crypto",
      "zod",
      "./index.ts",
      "../commands/index.ts",
    ]) {
      const errors = await boundaryErrors(
        "src/commands/reads.ts",
        `import type * as x from "${specifier}";\nexport type X = typeof x;\n`,
      );
      assert.ok(
        errors.length > 0,
        `src/commands/reads.ts must not import unscoped module ${specifier}`,
      );
    }
    const valueHelperErrors = await boundaryErrors(
      "src/commands/reads.ts",
      'import { createCoreServices } from "../core-services.ts";\nexport const leak = createCoreServices;\n',
    );
    assert.ok(
      valueHelperErrors.length > 0,
      "src/commands/reads.ts must forbid value import of unscoped helper ../core-services.ts",
    );

    // Negative proof 2b: backslash path smuggling (Node/TS resolve ./..\store\index.ts -> src/store/index.ts)
    for (const [file, code] of [
      [
        "src/commands/reads.ts",
        'import { Store } from "./..\\\\store\\\\index.ts";\nexport const leak = Store;\n',
      ],
      [
        "src/commands/reads.ts",
        'import { createCoreServices } from "./..\\\\core-services.ts";\nexport const leak = createCoreServices;\n',
      ],
      [
        "src/core-services.ts",
        'import { createTaskOps } from "./commands\\\\index.ts";\nexport const leak = createTaskOps;\n',
      ],
      [
        "src/http/tasks.ts",
        'import { createTaskOps } from "./..\\\\commands\\\\index.ts";\nexport const leak = createTaskOps;\n',
      ],
      [
        "src/api/tasks.ts",
        'export { createCoreServices } from "./..\\\\core-services.ts";\n',
      ],
      [
        "src/host/api.ts",
        'export { createCoreServices } from "./..\\\\core-services.ts";\n',
      ],
    ] as const) {
      const errors = await boundaryErrors(file, code);
      assert.ok(
        errors.length > 0,
        `${file} must forbid backslash import smuggling: ${code.trim()}`,
      );
    }

    // Negative proof 2c: value re-export of an unscoped top-level helper through allowed barrels
    // (api/index.ts, api/*.ts, host/api.ts) and their transitive leaves must fail.
    for (const [file, code] of [
      [
        "src/api/index.ts",
        'export { createCoreServices } from "../core-services.ts";\n',
      ],
      [
        "src/api/tasks.ts",
        'export { createCoreServices } from "../core-services.ts";\n',
      ],
      [
        "src/host/api.ts",
        'export { createCoreServices } from "../core-services.ts";\n',
      ],
      [
        "src/host/api.ts",
        'import { createCoreServices } from "../core-services.ts";\nexport const leak = createCoreServices;\n',
      ],
      [
        "src/http-status.ts",
        'export { createCoreServices } from "./core-services.ts";\n',
      ],
      [
        "src/shared/workflow-status.ts",
        'export { createCoreServices } from "../core-services.ts";\n',
      ],
      [
        "src/contracts/index.ts",
        'export { createCoreServices } from "../core-services.ts";\n',
      ],
    ] as const) {
      const errors = await boundaryErrors(file, code);
      assert.ok(
        errors.length > 0,
        `${file} must forbid value re-export/import of unscoped helper: ${code.trim()}`,
      );
    }

    // Negative proof 2d: node:http is type-only and scoped strictly to src/api/ports.ts
    // so runtime HTTP APIs cannot leak into src/commands/** through api/index.ts.
    assert.deepEqual(
      await boundaryErrors(
        "src/api/ports.ts",
        'import type { IncomingMessage, ServerResponse } from "node:http";\nexport type Pair = [IncomingMessage, ServerResponse];\n',
      ),
      [],
      "src/api/ports.ts should allow type-only imports from node:http",
    );
    for (const [file, code] of [
      [
        "src/api/ports.ts",
        'import http from "node:http";\nexport const leak = http;\n',
      ],
      [
        "src/api/ports.ts",
        'import { request } from "node:http";\nexport const leak = request;\n',
      ],
      [
        "src/api/ports.ts",
        'import { type IncomingMessage, request } from "node:http";\nexport type Req = IncomingMessage;\nexport const leak = request;\n',
      ],
      ["src/api/ports.ts", 'export * from "node:http";\n'],
      ["src/api/ports.ts", 'export { request } from "node:http";\n'],
      ["src/api/index.ts", 'export * from "node:http";\n'],
      [
        "src/api/tasks.ts",
        'import type { IncomingMessage } from "node:http";\nexport type Req = IncomingMessage;\n',
      ],
      [
        "src/api/tasks.ts",
        'import http from "node:http";\nexport const leak = http;\n',
      ],
    ] as const) {
      const errors = await boundaryErrors(file, code);
      assert.ok(
        errors.length > 0,
        `${file} must forbid non-type or out-of-scope node:http dependency: ${code.trim()}`,
      );
    }

    // Negative proof 3: any new file added inside src/commands/** (including nested subdirs)
    // resolves the exact same closed C3 rule block as existing command files.
    const existingConfig = (await eslint.calculateConfigForFile(
      resolve(ROOT, "src/commands/reads.ts"),
    )) as { rules?: Record<string, unknown> };
    for (const relPath of [
      "src/commands/brand-new-command.ts",
      "src/commands/nested/escape.ts",
    ]) {
      const virtualConfig = (await eslint.calculateConfigForFile(
        resolve(ROOT, relPath),
      )) as { rules?: Record<string, unknown> };
      assert.deepEqual(
        virtualConfig.rules?.["no-restricted-imports"],
        existingConfig.rules?.["no-restricted-imports"],
        `new file ${relPath} must inherit the exact C3 no-restricted-imports rule`,
      );
      assert.deepEqual(
        virtualConfig.rules?.["no-restricted-syntax"],
        existingConfig.rules?.["no-restricted-syntax"],
        `new file ${relPath} must inherit the exact C3 no-restricted-syntax rule`,
      );
    }

    // Old entrypoint & Host bans still fire inside src/commands/
    for (const [file, specifier] of [
      ["src/commands/reads.ts", "../http/index.ts"],
      ["src/commands/reads.ts", "../mcp/index.ts"],
      ["src/commands/reads.ts", "../host/index.ts"],
      ["src/commands/reads.ts", "../host/tasks.ts"],
      ["src/commands/reads.ts", "../host/local/adapter.ts"],
      ["src/commands/reads.ts", "../host/remote/registry.ts"],
      ["src/commands/directory.ts", "../host/directory.ts"],
      ["src/commands/directory.ts", "../host/local/directory.ts"],
      ["src/commands/directory.ts", "../store/index.ts"],
      ["src/commands/directory.ts", "../task/index.ts"],
    ] as const) {
      const errors = await boundaryErrors(
        file,
        `import type * as x from "${specifier}";\nexport type X = typeof x;\n`,
      );
      assert.ok(
        errors.length > 0,
        `${file} must preserve entrypoint/Host/store/task ban on ${specifier}`,
      );
    }

    // Dynamic import(), require(), and inline import() types are forbidden
    for (const code of [
      'export async function f() { return import("../store/index.ts"); }\n',
      'declare function require(id: string): unknown;\nexport const s = require("../store/index.ts");\n',
      'export type S = import("../store/index.ts").Store;\n',
    ]) {
      const errors = await boundaryErrors("src/commands/reads.ts", code);
      assert.ok(
        errors.length > 0,
        `src/commands/reads.ts must forbid dynamic/inline import syntax: ${code.trim()}`,
      );
    }

    // Audited pure leaf src/shared/task-title.ts is transitively locked to zero imports
    for (const specifier of ["../store/index.ts", "./time.ts", "node:path"]) {
      const errors = await boundaryErrors(
        "src/shared/task-title.ts",
        `import type * as x from "${specifier}";\nexport type X = typeof x;\n`,
      );
      assert.ok(
        errors.length > 0,
        `audited pure leaf src/shared/task-title.ts must not import ${specifier}`,
      );
    }

    // Only server.ts (composition root) may import commands/index.ts; no deep imports anywhere
    const serverAllowed = await restrictedImportErrors(
      "src/server.ts",
      'import type * as c from "./commands/index.ts";\nexport type X = typeof c;\n',
    );
    assert.deepEqual(serverAllowed, []);
    const serverDeep = await restrictedImportErrors(
      "src/server.ts",
      'import type * as c from "./commands/reads.ts";\nexport type X = typeof c;\n',
    );
    assert.ok(serverDeep.length > 0);

    for (const [file, specifier] of [
      ["src/http/tasks.ts", "../commands/index.ts"],
      ["src/mcp/tools.ts", "../commands/index.ts"],
      ["src/api/tasks.ts", "../commands/index.ts"],
      ["src/core-services.ts", "./commands/index.ts"],
      ["src/host/tasks.ts", "../commands/index.ts"],
      ["src/host/local/adapter.ts", "../../commands/index.ts"],
      ["src/host/remote/registry.ts", "../../commands/index.ts"],
      ["src/store/tasks.ts", "../commands/index.ts"],
      ["src/task/turns.ts", "../commands/index.ts"],
      ["public/js/state.ts", "../../src/commands/index.ts"],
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

  it("enforces webagent/no-direct-network across Node, browser, and Worker without clobbering existing rules [behavior proof]", async () => {
    async function lintMessages(relPath: string, code: string) {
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
      return result.messages;
    }

    async function directNetworkErrors(relPath: string, code: string) {
      const msgs = await lintMessages(relPath, code);
      return msgs
        .filter((m) => m.ruleId === "webagent/no-direct-network")
        .map((m) => `${m.line}: ${m.message}`);
    }

    // Allowed inside src/shared/sync/
    assert.deepEqual(
      await directNetworkErrors(
        "src/shared/sync/http.ts",
        "export function run(url: string) { return globalThis.fetch(url); }\n",
      ),
      [],
      "src/shared/sync/ must be allowed to use globalThis.fetch",
    );

    // Allowed non-violations outside src/shared/sync/: type-only refs, inbound createServer, business .fetch()
    for (const [file, code] of [
      [
        "src/host/remote/forward.ts",
        "export type F = typeof fetch;\nexport type GF = typeof globalThis.fetch;\nexport type ES = EventSource | WebSocket | XMLHttpRequest;\n",
      ],
      [
        "src/server.ts",
        'import { createServer } from "node:http";\nimport type { IncomingMessage } from "node:http";\nexport type R = IncomingMessage;\nexport const s = createServer();\n',
      ],
      [
        "src/server.ts",
        'import http from "node:http";\nexport const s = http.createServer();\n',
      ],
      [
        "public/js/commands.ts",
        'const node = { fetch: (q: string) => [q] };\nexport const out = node.fetch("x");\n',
      ],
    ] as const) {
      assert.deepEqual(
        await directNetworkErrors(file, code),
        [],
        `${file} must allow non-network usage: ${code.trim()}`,
      );
    }

    // Forbidden across Node, Browser, and Worker: bare, dot, bracket, alias, destructure, sendBeacon, injected fetch, node:http outbound, undici
    for (const [file, code] of [
      ["src/host/remote/forward.ts", 'export const p = fetch("http://x");\n'],
      ["src/host/remote/forward.ts", "export const f = fetch;\n"],
      [
        "src/host/remote/forward.ts",
        'export const p = globalThis.fetch("http://x");\n',
      ],
      [
        "src/host/remote/forward.ts",
        'export const p = globalThis["fetch"]("http://x");\n',
      ],
      [
        "src/host/remote/forward.ts",
        "const { fetch: f } = globalThis;\nexport const x = f;\n",
      ],
      [
        "src/host/remote/forward.ts",
        'export function call(deps: { fetchImpl: typeof globalThis.fetch }) { return deps.fetchImpl("http://x"); }\n',
      ],
      [
        "src/host/remote/forward.ts",
        'export function call(fn: typeof globalThis.fetch) { return fn("http://x"); }\n',
      ],
      [
        "src/host/remote/forward.ts",
        'import { request } from "node:http";\nexport const r = request;\n',
      ],
      [
        "src/host/remote/forward.ts",
        'import { get } from "node:https";\nexport const r = get;\n',
      ],
      [
        "src/host/remote/forward.ts",
        'import * as http from "node:http";\nexport const r = http.request;\n',
      ],
      [
        "src/host/remote/forward.ts",
        'import http from "node:https";\nexport const r = http["get"];\n',
      ],
      [
        "src/host/remote/forward.ts",
        'import { fetch as uFetch } from "undici";\nexport const r = uFetch;\n',
      ],
      ["public/js/api.ts", 'export const p = window.fetch("/api/v1/tasks");\n'],
      [
        "public/js/api.ts",
        'export const es = new window["EventSource"]("/s");\n',
      ],
      ["public/js/api.ts", 'export const ws = new WebSocket("ws://x");\n'],
      ["public/js/api.ts", "export const xhr = new XMLHttpRequest();\n"],
      [
        "public/js/api.ts",
        'export const ok = navigator.sendBeacon("/b", "1");\n',
      ],
      [
        "public/js/api.ts",
        'export const ok = window.navigator["sendBeacon"]("/b", "1");\n',
      ],
      [
        "public/js/sync-worker.ts",
        'export const p = self[`fetch`]("/api/v1/tasks");\n',
      ],
      [
        "public/js/sync-worker.ts",
        'export const es = new self.EventSource("/s");\n',
      ],
    ] as const) {
      const errors = await directNetworkErrors(file, code);
      assert.ok(
        errors.length > 0,
        `${file} must forbid direct network primitive: ${code.trim()}`,
      );
    }

    // Same-file ratchet: disabled line passes, immediately adjacent new violation fails
    for (const [file, code] of [
      [
        "src/host/remote/sse-relay.ts",
        [
          "export async function probe(fetchImpl: typeof globalThis.fetch) {",
          "  // eslint-disable-next-line webagent/no-direct-network -- ratcheted exception",
          '  await fetchImpl("http://allowed.example");',
          '  return fetchImpl("http://adjacent-violation.example");',
          "}",
          "",
        ].join("\n"),
      ],
      [
        "public/js/api-transport.ts",
        [
          "export async function send() {",
          "  // eslint-disable-next-line webagent/no-direct-network -- ratcheted exception",
          '  await fetch("/allowed");',
          '  return fetch("/adjacent-violation");',
          "}",
          "",
        ].join("\n"),
      ],
    ] as const) {
      const errors = await directNetworkErrors(file, code);
      assert.equal(
        errors.length,
        1,
        `${file} should report exactly the adjacent violation (got: ${errors.join("; ")})`,
      );
      assert.ok(
        errors[0]?.startsWith("4:"),
        `${file} violation should point to line 4, got ${errors[0]}`,
      );
    }

    // Existing rules remain intact alongside webagent/no-direct-network
    const browserMsgs = await lintMessages(
      "public/js/api-transport.ts",
      [
        'import { Store } from "../../src/store/index.ts";',
        "declare const dom: { input: { value: string } };",
        'dom.input.value = "bad";',
        "export const leak = Store;",
        "",
      ].join("\n"),
    );
    assert.ok(
      browserMsgs.some((m) => m.ruleId === "no-restricted-syntax"),
      "public/js no-restricted-syntax (dom.input.value) must stay active",
    );
    assert.ok(
      browserMsgs.some((m) => m.ruleId === "no-restricted-imports"),
      "public/js no-restricted-imports must stay active",
    );

    const viewerMsgs = await lintMessages(
      "public/js/share/viewer.ts",
      "export function render(ev: { type: string }) { switch (ev.type) { default: return 1; } }\n",
    );
    assert.ok(
      viewerMsgs.some((m) => m.ruleId === "no-restricted-syntax"),
      "share/viewer.ts no-restricted-syntax (switch ev.type) must stay active",
    );

    const cmdMsgs = await lintMessages(
      "src/commands/reads.ts",
      'export function leak() { return import("../store/index.ts"); }\n',
    );
    assert.ok(
      cmdMsgs.some((m) => m.ruleId === "no-restricted-syntax"),
      "src/commands no-restricted-syntax (dynamic import) must stay active",
    );
  });
});
