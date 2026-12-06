// ESLint flat config (ESLint 9).
// All enabled rules are "error". Warnings are not used — if a rule is worth
// running, violations block the build; if it isn't, we turn it off.
// Prettier handles all formatting; eslint-config-prettier disables conflicting rules.

import js from "@eslint/js";
import tseslint from "typescript-eslint";
import prettier from "eslint-config-prettier";
import globals from "globals";

function maxLines(max) {
  return { max, skipBlankLines: true, skipComments: true };
}

const hostImplementationPatterns = [
  {
    group: ["**/host/**"],
    message:
      "Entrypoints may use neutral api/** contracts, not concrete Host implementations.",
  },
];

function entrypointBoundary(peer) {
  return [
    ...hostImplementationPatterns,
    {
      group: [`**/${peer}/**`],
      message: "HTTP and MCP entrypoints cannot depend on each other.",
    },
  ];
}

const noEntrypointDependency = {
  group: ["**/http/**", "**/mcp/**"],
  message:
    "Core and host code cannot depend on HTTP or MCP entrypoints; assemble them in server.ts.",
};

const noCommandsDependency = {
  group: ["**/commands/**"],
  message:
    "Only server.ts (composition root) may import commands/index.ts; entrypoints and other layers depend on api/index.ts.",
};

const coreHostPortOnly = {
  group: ["**/host/**", "!**/host/api.ts"],
  message:
    "Core code may import only the neutral Host port from host/api.ts, not concrete Host implementations.",
};

const hostEntrypointOnly = {
  group: ["**/host/**", "!**/host/index.ts", "!**/host/api.ts"],
  message:
    "Import host/ only through host/index.ts or host/api.ts; internal submodules are private.",
};

const hostIndexOnly = {
  group: ["**/host/**", "!**/host/index.ts"],
  message:
    "server.ts must assemble Host implementations through host/index.ts (host/api.ts is the Core-only port).",
};

function packageEntrypointOnly(pkg) {
  return {
    group: [`**/${pkg}/**`, `!**/${pkg}/index.ts`],
    message: `Import ${pkg}/ only through ${pkg}/index.ts; internal submodules are private.`,
  };
}

function noOwnPackageIndex(pkg) {
  const escaped = pkg.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const tail = pkg.includes("/")
    ? `(?:${escaped}|${pkg.split("/").pop()})`
    : escaped;
  return {
    regex: `^(?:\\.\\.?\\/)+index\\.ts$|(?:^|\\/)${tail}\\/(?:\\.\\/)*index\\.ts$`,
    message: `${pkg}/ submodules must import sibling modules directly, not through ${pkg}/index.ts.`,
  };
}

const allEntrypointPackages = [
  "store",
  "task",
  "api",
  "commands",
  "http",
  "mcp",
  "shared/sync",
  "contracts",
];

const CANONICAL_SEGMENT = "(?:(?!\\.\\.?(?:/|$))[^/\\\\]+)";
const CANONICAL_RELATIVE_TAIL = `${CANONICAL_SEGMENT}(?:/${CANONICAL_SEGMENT})*$`;
const noNonCanonicalRelativeImport = {
  regex: `^\\.(?!(?:/|\\.\\/(?:\\.\\.\\/)*)${CANONICAL_RELATIVE_TAIL})`,
  message:
    "Use canonical relative import paths (single './' or leading '../' prefix, no empty, '/.', embedded '/..', or backslash segments).",
};

const noBackslashImportSpecifier = {
  regex: "\\\\",
  message:
    "Import specifiers must use POSIX forward slashes ('/'), never backslashes ('\\').",
};

const noDynamicImportSyntax = [
  {
    selector: "ImportExpression",
    message:
      "Dynamic import() is forbidden in closed boundary modules; keep dependencies statically closed.",
  },
  {
    selector: "CallExpression[callee.name='require']",
    message:
      "require() is forbidden in closed boundary modules; keep dependencies statically closed.",
  },
  {
    selector: "TSImportType",
    message:
      "Inline import() type expressions are forbidden in closed boundary modules; use static imports from allowed modules.",
  },
];

function entrypointsFor(packages) {
  return [
    noBackslashImportSpecifier,
    noNonCanonicalRelativeImport,
    ...packages.map((pkg) => packageEntrypointOnly(pkg)),
  ];
}

const externalPackageEntrypointPatterns = [
  ...entrypointsFor(allEntrypointPackages),
  hostEntrypointOnly,
];

export default tseslint.config(
  {
    ignores: [
      "node_modules/**",
      "dist/**",
      "dist-dev/**",
      "lib/**",
      "test-results/**",
      "playwright-report/**",
      "data/**",
      "coverage/**",
      "public/js/**/*.js",
      "scripts/**/*.js",
      "*.config.js",
      ":memory:/**",
      // Browser service worker — different globals, not worth wiring up here.
      "public/sw.js",
      // Theme initialization script — runs before TS bundle, plain JS.
      "public/theme-init.js",
      // CLI entry shim, plain JS.
      "bin/**",
      // Playwright config/spec files use a distinct test runner with its own globals.
      "playwright.config.ts",
      "test/e2e/*.spec.ts",
      "test/e2e/helpers.ts",
      "scripts/screenshots*.ts",
    ],
  },

  // Base
  js.configs.recommended,
  ...tseslint.configs.recommendedTypeChecked,

  // Type-aware setup
  {
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
  },

  // Project-wide rules
  {
    rules: {
      // High value — error
      "@typescript-eslint/no-floating-promises": "error",
      "@typescript-eslint/no-misused-promises": "error",
      "@typescript-eslint/no-explicit-any": "error",
      // Node's --experimental-strip-types only strips type annotations; it
      // cannot transform TS parameter properties and fails at startup.
      "@typescript-eslint/parameter-properties": "error",
      "@typescript-eslint/consistent-type-imports": [
        "error",
        // Allow `let x: typeof import("./foo")` inline type annotations;
        // common in tests that set up modules via dynamic await import().
        { disallowTypeAnnotations: false },
      ],
      "@typescript-eslint/no-unused-vars": [
        "error",
        {
          argsIgnorePattern: "^_",
          varsIgnorePattern: "^_",
          caughtErrorsIgnorePattern: "^_",
          ignoreRestSiblings: true,
        },
      ],
      eqeqeq: ["error", "always", { null: "ignore" }],
      "no-implicit-coercion": "error",
      "prefer-const": "error",
      "no-console": "error",

      // Medium value — promoted to error (0 violations after cleanup)
      "@typescript-eslint/no-unsafe-assignment": "error",
      "@typescript-eslint/no-unsafe-member-access": "error",
      "@typescript-eslint/no-unsafe-argument": "error",
      "@typescript-eslint/no-unsafe-call": "error",
      "@typescript-eslint/no-unsafe-return": "error",
      "@typescript-eslint/prefer-nullish-coalescing": "error",
      complexity: ["error", { max: 20 }],
      "@typescript-eslint/only-throw-error": "error",
      "@typescript-eslint/no-unnecessary-condition": "error",
      "@typescript-eslint/no-base-to-string": "error",
      "no-param-reassign": "error",
      "@typescript-eslint/switch-exhaustiveness-check": "error",
      "@typescript-eslint/return-await": ["error", "in-try-catch"],
      "@typescript-eslint/no-shadow": "error",
      "@typescript-eslint/prefer-for-of": "error",
      "@typescript-eslint/prefer-optional-chain": "error",
      "@typescript-eslint/prefer-readonly": "error",
      "@typescript-eslint/no-confusing-void-expression": "error",

      // Off — too noisy / not aligned with our style
      "@typescript-eslint/no-non-null-assertion": "off",
      "@typescript-eslint/explicit-function-return-type": "off",
      "@typescript-eslint/no-empty-function": "off",
      // require-await fires on wrapper async functions that return Promises
      // without awaiting — too many legitimate cases (returning a promise
      // chain, satisfying an async interface). Off.
      "@typescript-eslint/require-await": "off",
      // restrict-template-expressions on `${err}` where err is unknown is
      // 99% noise and the fix (String(err)) reads worse. Allow common ones.
      "@typescript-eslint/restrict-template-expressions": [
        "error",
        {
          allowNumber: true,
          allowBoolean: true,
          allowAny: true,
          allowNullish: true,
        },
      ],
      "@typescript-eslint/restrict-plus-operands": "error",
      "@typescript-eslint/no-unsafe-function-type": "error",
      "@typescript-eslint/no-redundant-type-constituents": "error",
    },
  },

  // src + scripts + bench: Node globals
  {
    files: ["src/**/*.ts", "scripts/**/*.{ts,js,mjs}", "bench/**/*.ts"],
    languageOptions: { globals: { ...globals.node } },
  },

  {
    files: ["src/mcp/**/*.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: ["**/store/**", "**/task/**"],
              message:
                "MCP code must use TaskOps from api/index.ts instead of importing local domain services.",
            },
            noCommandsDependency,
            ...entrypointBoundary("http"),
            noOwnPackageIndex("mcp"),
            ...entrypointsFor(["api", "shared/sync", "contracts"]),
          ],
        },
      ],
    },
  },

  {
    files: ["src/http/**/*.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: ["**/store/**", "**/task/**"],
              message:
                "HTTP entrypoints must use neutral api/index.ts contracts, not store/** or task/**.",
            },
            noCommandsDependency,
            ...entrypointBoundary("mcp"),
            noOwnPackageIndex("http"),
            ...entrypointsFor(["api", "shared/sync", "contracts"]),
          ],
        },
      ],
    },
  },

  {
    files: ["src/server.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [...entrypointsFor(allEntrypointPackages), hostIndexOnly],
        },
      ],
    },
  },

  {
    files: ["src/**/*.ts"],
    ignores: [
      "src/server.ts",
      "src/commands/**/*.ts",
      "src/shared/task-title.ts",
      "src/http-status.ts",
      "src/shared/workflow-status.ts",
      "src/http/**/*.ts",
      "src/mcp/**/*.ts",
      "src/api/**/*.ts",
      "src/host/**/*.ts",
      "src/shared/sync/**/*.ts",
      "src/contracts/**/*.ts",
      "src/store/**/*.ts",
      "src/task/**/*.ts",
    ],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            noEntrypointDependency,
            noCommandsDependency,
            coreHostPortOnly,
            ...entrypointsFor([
              "store",
              "task",
              "api",
              "shared/sync",
              "contracts",
            ]),
          ],
        },
      ],
    },
  },

  // C3 closed dependency boundary for TaskOps command implementations.
  // Preserves all entrypoint, Host-port, and package-entrypoint restrictions
  // while closing imports to sibling files, api/index.ts, host/api.ts, and
  // explicitly audited pure leaf modules (no store/, no task/, no backslashes,
  // no dynamic import/require, no unscoped helpers).
  {
    files: ["src/commands/**/*.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            noBackslashImportSpecifier,
            noNonCanonicalRelativeImport,
            noEntrypointDependency,
            coreHostPortOnly,
            {
              group: ["**/store/**", "**/task/**"],
              message:
                "Task commands in src/commands/ cannot import store/ or task/; route all execution through the Host port (host/api.ts).",
            },
            noOwnPackageIndex("commands"),
            {
              regex:
                "^(?!\\./[^/\\\\]+\\.ts$|\\.\\./api/index\\.ts$|\\.\\./host/api\\.ts$|\\.\\./shared/task-(?:title|relations)\\.ts$).*",
              message:
                "Task commands in src/commands/ may only import sibling './*.ts' modules, '../api/index.ts', '../host/api.ts', and explicitly audited pure leaf modules ('../shared/task-title.ts' and '../shared/task-relations.ts').",
            },
          ],
        },
      ],
      "no-restricted-syntax": ["error", ...noDynamicImportSyntax],
    },
  },

  // Audited pure leaf modules reachable from src/commands/ (directly or via
  // api/index.ts): transitively closed so they can never become a backdoor
  // into store/, task/, host/, or arbitrary top-level helpers.
  {
    files: [
      "src/shared/task-title.ts",
      "src/shared/task-relations.ts",
      "src/http-status.ts",
    ],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            noBackslashImportSpecifier,
            {
              regex: ".*",
              message:
                "Audited pure leaf modules reachable from src/commands/ must have zero imports.",
            },
          ],
        },
      ],
      "no-restricted-syntax": ["error", ...noDynamicImportSyntax],
    },
  },

  {
    files: ["src/shared/workflow-status.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            noBackslashImportSpecifier,
            noNonCanonicalRelativeImport,
            noEntrypointDependency,
            noCommandsDependency,
            coreHostPortOnly,
            {
              regex: "^(?!\\.\\./contracts/index\\.ts$).*",
              message:
                "src/shared/workflow-status.ts is an audited pure leaf module reachable from src/api/ and may only import '../contracts/index.ts'.",
            },
          ],
        },
      ],
      "no-restricted-syntax": ["error", ...noDynamicImportSyntax],
    },
  },

  {
    files: ["src/contracts/**/*.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            noBackslashImportSpecifier,
            {
              regex: "^(?!zod$|\\./(?:generated/)?[^/\\\\]+\\.ts$).*",
              message:
                "contracts/** must remain platform-neutral and may only import 'zod' or sibling './*.ts' modules (index.ts may re-export './generated/*.ts').",
            },
            noOwnPackageIndex("contracts"),
          ],
        },
      ],
      "no-restricted-syntax": ["error", ...noDynamicImportSyntax],
    },
  },

  {
    files: ["src/store/**/*.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            noEntrypointDependency,
            noCommandsDependency,
            coreHostPortOnly,
            noOwnPackageIndex("store"),
            ...entrypointsFor(["task", "api", "shared/sync", "contracts"]),
          ],
        },
      ],
    },
  },

  {
    files: ["src/task/**/*.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            noEntrypointDependency,
            noCommandsDependency,
            coreHostPortOnly,
            noOwnPackageIndex("task"),
            ...entrypointsFor(["store", "api", "shared/sync", "contracts"]),
          ],
        },
      ],
    },
  },

  {
    files: ["src/api/**/*.ts"],
    ignores: ["src/api/ports.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            noEntrypointDependency,
            noCommandsDependency,
            {
              group: ["**/host/**", "**/store/**", "**/task/**"],
              message:
                "api/** is a thin contract layer and cannot depend on entrypoints, Host implementations, or local persistence/runtime services.",
            },
            noOwnPackageIndex("api"),
            ...entrypointsFor(["shared/sync", "contracts"]),
            {
              regex:
                "^(?!\\./[^/\\\\]+\\.ts$|\\.\\./contracts/index\\.ts$|\\.\\./http-status\\.ts$|\\.\\./shared/workflow-status\\.ts$).*",
              message:
                "api/** is transitively closed for src/commands/ and may only import sibling './*.ts' modules, '../contracts/index.ts', '../http-status.ts', or '../shared/workflow-status.ts'.",
            },
          ],
        },
      ],
      "no-restricted-syntax": ["error", ...noDynamicImportSyntax],
    },
  },

  {
    files: ["src/api/ports.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            noEntrypointDependency,
            noCommandsDependency,
            {
              group: ["**/host/**", "**/store/**", "**/task/**"],
              message:
                "api/** is a thin contract layer and cannot depend on entrypoints, Host implementations, or local persistence/runtime services.",
            },
            noOwnPackageIndex("api"),
            ...entrypointsFor(["shared/sync", "contracts"]),
            {
              regex:
                "^(?!\\./[^/\\\\]+\\.ts$|node:http$|\\.\\./contracts/index\\.ts$|\\.\\./http-status\\.ts$|\\.\\./shared/workflow-status\\.ts$).*",
              message:
                "src/api/ports.ts is transitively closed for src/commands/ and may only import sibling './*.ts' modules, type-only 'node:http', '../contracts/index.ts', '../http-status.ts', or '../shared/workflow-status.ts'.",
            },
          ],
        },
      ],
      "no-restricted-syntax": [
        "error",
        ...noDynamicImportSyntax,
        {
          selector:
            "ImportDeclaration[source.value='node:http'][importKind!='type']",
          message:
            "src/api/ports.ts may only use type-only imports from 'node:http' (no runtime value imports).",
        },
        {
          selector: "ExportNamedDeclaration[source.value='node:http']",
          message:
            "src/api/ports.ts cannot re-export from 'node:http'; use 'import type' for local port types only.",
        },
        {
          selector: "ExportAllDeclaration[source.value='node:http']",
          message:
            "src/api/ports.ts cannot re-export from 'node:http'; use 'import type' for local port types only.",
        },
      ],
    },
  },

  {
    files: ["src/host/*.ts"],
    ignores: ["src/host/api.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            noEntrypointDependency,
            noCommandsDependency,
            noOwnPackageIndex("host"),
            {
              group: ["**/store/**", "**/task/**"],
              message:
                "Routed Host modules compose host/local and host/remote ports; put local facts in host/local/ and transports in host/remote/.",
            },
            ...entrypointsFor(["api", "shared/sync", "contracts"]),
          ],
        },
      ],
    },
  },
  // Pre-existing top-level host/ debt pinned here (ratchet: may shrink, no new
  // top-level host/*.ts files may add store/ or task/ imports).
  {
    files: ["src/host/tasks.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            noEntrypointDependency,
            noCommandsDependency,
            noOwnPackageIndex("host"),
            ...entrypointsFor([
              "store",
              "task",
              "api",
              "shared/sync",
              "contracts",
            ]),
          ],
        },
      ],
    },
  },
  {
    files: ["src/host/link-sync.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            noEntrypointDependency,
            noCommandsDependency,
            noOwnPackageIndex("host"),
            {
              group: ["**/task/**"],
              message:
                "Routed Host modules compose host/local and host/remote ports; put local facts in host/local/ and transports in host/remote/.",
            },
            ...entrypointsFor(["store", "api", "shared/sync", "contracts"]),
          ],
        },
      ],
    },
  },

  {
    files: ["src/host/api.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            noEntrypointDependency,
            noCommandsDependency,
            noOwnPackageIndex("host"),
            {
              group: [
                "./local/**",
                "./remote/**",
                "./tasks.ts",
                "./link-sync.ts",
                "**/host/local/**",
                "**/host/remote/**",
                "**/host/tasks.ts",
                "**/host/link-sync.ts",
                "**/store/**",
                "**/task/**",
              ],
              message:
                "host/api.ts is a thin Host port contract and cannot import or re-export concrete Host implementations or local services.",
            },
            ...entrypointsFor(["api", "shared/sync", "contracts"]),
            {
              regex: "^(?!\\.\\./api/index\\.ts$).*",
              message:
                "host/api.ts is transitively closed for src/commands/ and may only import '../api/index.ts'.",
            },
          ],
        },
      ],
      "no-restricted-syntax": ["error", ...noDynamicImportSyntax],
    },
  },

  {
    files: ["src/host/remote/**/*.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            noEntrypointDependency,
            noCommandsDependency,
            {
              group: [
                "**/store/**",
                "**/task/**",
                "**/host/local/**",
                "**/local/**",
              ],
              message:
                "Remote host code cannot depend on local task persistence, runtime services, or local adapters.",
            },
            noOwnPackageIndex("host"),
            ...entrypointsFor(["api", "shared/sync", "contracts"]),
          ],
        },
      ],
    },
  },

  {
    files: ["src/host/local/**/*.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            noEntrypointDependency,
            noCommandsDependency,
            {
              group: ["**/host/remote/**", "**/remote/**"],
              message:
                "Local host code cannot depend on remote host implementations.",
            },
            noOwnPackageIndex("host"),
            ...entrypointsFor([
              "store",
              "task",
              "api",
              "shared/sync",
              "contracts",
            ]),
          ],
        },
      ],
    },
  },

  {
    files: ["src/shared/sync/**/*.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            noEntrypointDependency,
            noCommandsDependency,
            {
              group: [
                "node:*",
                "better-sqlite3",
                "**/store/**",
                "**/task/**",
                "**/host/**",
                "**/contracts/**",
              ],
              message:
                "shared/sync must remain platform-neutral and depend only on injected transport, persistence, and timer ports.",
            },
            noOwnPackageIndex("shared/sync"),
            ...entrypointsFor(["api"]),
          ],
        },
      ],
    },
  },

  // public/js: browser globals + strict console ban.
  // Convention (CLAUDE.md): use `log.*` (public/js/log.ts) so entries appear
  // in the inline debug panel. console.* bypasses that channel entirely.
  // The project-wide allow list (warn/error/info) is overridden here.
  {
    files: ["public/js/**/*.ts"],
    languageOptions: {
      globals: {
        ...globals.browser,
        // Injected by esbuild `define` for browser bundles, by
        // test/frontend-setup.ts (`globalThis.__DEV__ = true`) for the node
        // test runtime. See public/js/render-event.ts for usage.
        __DEV__: "readonly",
      },
    },
    rules: {
      "no-console": "error",
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: [
                "**/http/**",
                "**/mcp/**",
                "**/host/**",
                "**/commands/**",
                "**/store/**",
                "**/task/**",
              ],
              message:
                "Browser code cannot import Node server entrypoints, Host implementations, commands, or store/task modules.",
            },
            ...entrypointsFor(["api", "shared/sync", "contracts"]),
          ],
        },
      ],
      // Ban direct `dom.input.value = ...` assignment. Programmatic value
      // writes don't fire the "input" event, which means the send button,
      // slash menu, and bash-mode toggle silently go out of sync. Always
      // route through setInputValue() in state.ts (which dispatches the
      // event so listeners re-run).
      "no-restricted-syntax": [
        "error",
        {
          selector:
            "AssignmentExpression[left.type='MemberExpression'][left.property.name='value'][left.object.type='MemberExpression'][left.object.object.name='dom'][left.object.property.name='input']",
          message:
            "Use setInputValue() from state.ts instead of assigning dom.input.value directly; direct assignment does not fire 'input' and leaves send button / slash menu / bash-mode out of sync.",
        },
      ],
    },
  },

  // Share viewer must funnel ALL content event rendering through render-event.ts
  // (the shared dispatcher used by both main app and viewer). Any local switch
  // over the event type in viewer.ts means we're rebuilding DOM in a second
  // place, which is exactly the drift the shared module exists to prevent.
  // Allowed: switching on `ev.type` is fine in event-interpreter.ts (which is
  // pure data) or in events.ts (which has additional live-only side effects),
  // but NOT in the viewer.
  {
    files: ["public/js/share/viewer.ts"],
    rules: {
      "no-restricted-syntax": [
        "error",
        {
          selector:
            "SwitchStatement > MemberExpression.discriminant[property.name='type']",
          message:
            "Do not switch on event.type in viewer.ts — route ALL content-event rendering through renderContentEvent() in render-event.ts so viewer and main app cannot drift. Add new event types to CONTENT_EVENT_TYPES in render-event.ts instead.",
        },
        {
          selector:
            "SwitchStatement > MemberExpression.discriminant[property.name='kind']",
          message:
            "Do not switch on event.kind in viewer.ts — route through renderContentEvent() in render-event.ts.",
        },
      ],
    },
  },

  // Tests + bench: relax noisy rules (mocks, dynamic JSON, console.log fine)
  {
    files: ["test/**/*.ts", "bench/**/*.ts"],
    languageOptions: { globals: { ...globals.node } },
    rules: {
      "@typescript-eslint/no-explicit-any": "off",
      "@typescript-eslint/no-unsafe-assignment": "off",
      "@typescript-eslint/no-unsafe-member-access": "off",
      "@typescript-eslint/no-unsafe-argument": "off",
      "@typescript-eslint/no-unsafe-call": "off",
      "@typescript-eslint/no-unsafe-return": "off",
      "@typescript-eslint/no-floating-promises": "off",
      "@typescript-eslint/no-misused-promises": "off",
      "no-console": "off",
      "no-restricted-imports": [
        "error",
        {
          patterns: externalPackageEntrypointPatterns,
        },
      ],
    },
  },

  {
    files: ["scripts/**/*.{ts,js,mjs}"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: externalPackageEntrypointPatterns,
        },
      ],
    },
  },

  // E2E support entrypoints run directly under `node --experimental-strip-types`
  // (seed.ts from playwright.config.ts, mock-agent.ts via config.e2e.toml).
  // Keep them linted for strip-types-incompatible syntax such as parameter
  // properties, but relax noisy style rules because the broader E2E suite is
  // intentionally excluded from project lint.
  {
    files: ["test/e2e/seed.ts", "test/e2e/mock-agent.ts"],
    languageOptions: { globals: { ...globals.node } },
    rules: {
      "no-console": "off",
      "@typescript-eslint/prefer-readonly": "off",
      "@typescript-eslint/return-await": "off",
    },
  },

  // CLI / bootstrap files: console.log is the intended user-facing output.
  // - daemon.ts: CLI commands (start/stop/status/restart) emit human-readable
  //   text to the operator's terminal — UX, not service runtime debug.
  // - server.ts: operational lifecycle output (listen, shutdown, bridge start)
  //   visible to whoever launched the process. Runtime debug callbacks inside
  //   server.ts use `log.scope(...)`.
  // - config.ts: bootstrap output, runs before setLogLevel() can be called.
  // - preflight.ts: same — runs even before config-derived log level is
  //   applied, and the whole point is operator-facing ✓/✗ lines.
  {
    files: [
      "src/daemon.ts",
      "src/server.ts",
      "src/config.ts",
      "src/preflight.ts",
      "src/startup-checks.ts",
      "scripts/**/*.ts",
    ],
    rules: { "no-console": "off" },
  },

  // File length: a ratchet. Global caps count code lines only. Files already
  // over a cap are pinned at their current size below; they may shrink, never
  // grow. When a split shrinks one, lower its pin in the same change; delete
  // the pin once the file is under the global cap.
  {
    files: ["src/**/*.ts", "public/js/**/*.ts", "scripts/**/*.ts"],
    rules: { "max-lines": ["error", maxLines(800)] },
  },
  {
    files: ["test/**/*.ts", "bench/**/*.ts"],
    rules: { "max-lines": ["error", maxLines(1500)] },
  },
  ...Object.entries({
    "public/js/events.ts": 2323,
    "src/bridge.ts": 1046,
    "public/js/slash-commands.ts": 1020,
    "src/share/routes.ts": 975,
    "public/js/markdown-stream.ts": 960,
    "public/js/state.ts": 884,
    "test/events.test.ts": 7026,
    "test/task-manager.test.ts": 2741,
    "test/link-sync.test.ts": 2210,
    "test/tasks.test.ts": 1972,
    "test/mcp-task-host.test.ts": 1953,
    "test/store.test.ts": 1888,
    "test/e2e/mock-agent.ts": 1678,
  }).map(([file, max]) => ({
    files: [file],
    rules: { "max-lines": ["error", maxLines(max)] },
  })),

  // Direct network primitives are allowed only under src/shared/sync/.
  // Existing sites outside shared/sync carry line-level ratchet disables with
  // reason and closing condition.
  {
    files: ["src/**/*.ts", "public/js/**/*.ts"],
    ignores: ["src/shared/sync/**/*.ts"],
    rules: {
      "no-restricted-globals": [
        "error",
        ...["fetch", "EventSource", "WebSocket", "XMLHttpRequest"].map(
          (name) => ({
            name,
            message:
              "Direct network primitives are only allowed in src/shared/sync/.",
          }),
        ),
      ],
      "no-restricted-properties": [
        "error",
        ...["globalThis", "window", "self"].flatMap((object) =>
          ["fetch", "EventSource", "WebSocket", "XMLHttpRequest"].map(
            (property) => ({
              object,
              property,
              message:
                "Direct network primitives are only allowed in src/shared/sync/.",
            }),
          ),
        ),
        {
          object: "navigator",
          property: "sendBeacon",
          message:
            "Direct network primitives are only allowed in src/shared/sync/.",
        },
      ],
    },
  },

  // Final: turn off rules that conflict with prettier (formatting)
  prettier,
);
