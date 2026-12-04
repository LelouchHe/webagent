// ESLint plugin enforcing that direct network primitives live only under src/shared/sync/.
// Independent rule ID (`webagent/no-direct-network`) so ESLint flat-config blocks
// using `no-restricted-syntax` or `no-restricted-imports` never overwrite it.

const GLOBAL_NETWORK_NAMES = new Set([
  "fetch",
  "EventSource",
  "WebSocket",
  "XMLHttpRequest",
]);
const GLOBAL_OBJECTS = new Set(["globalThis", "window", "self"]);
const NODE_HTTP_MODULES = new Set(["node:http", "node:https", "http", "https"]);
const NODE_HTTP_OUTBOUND = new Set(["request", "get"]);
const INJECTED_FETCH_NAMES = new Set(["fetchImpl"]);
const INJECTED_CTOR_NAMES = new Set([
  "EventSourceImpl",
  "WebSocketImpl",
  "XMLHttpRequestImpl",
]);
const NETWORK_CTOR_TYPE_NAMES = new Set([
  "EventSource",
  "WebSocket",
  "XMLHttpRequest",
]);

function getStaticPropertyName(node, computed) {
  if (!computed && node.type === "Identifier") return node.name;
  if (computed && node.type === "Literal" && typeof node.value === "string") {
    return node.value;
  }
  if (
    computed &&
    node.type === "TemplateLiteral" &&
    node.expressions.length === 0 &&
    node.quasis.length === 1
  ) {
    return node.quasis[0].value.cooked ?? null;
  }
  return null;
}

function getObjectPatternKeyName(prop) {
  if (prop.type !== "Property") return null;
  return getStaticPropertyName(prop.key, prop.computed);
}

function unwrapRuntimeExpr(node) {
  let cur = node;
  while (
    cur &&
    (cur.type === "TSNonNullExpression" ||
      cur.type === "TSAsExpression" ||
      cur.type === "TSSatisfiesExpression" ||
      cur.type === "TSTypeAssertion" ||
      cur.type === "ChainExpression")
  ) {
    cur = cur.expression;
  }
  return cur;
}

function isTypeOnlyNode(node) {
  let cur = node;
  let parent = node.parent;
  while (parent) {
    if (parent.type.startsWith("TS")) {
      if (
        (parent.type === "TSAsExpression" ||
          parent.type === "TSSatisfiesExpression" ||
          parent.type === "TSTypeAssertion" ||
          parent.type === "TSInstantiationExpression") &&
        cur === parent.expression
      ) {
        cur = parent;
        parent = parent.parent;
        continue;
      }
      if (
        parent.type === "TSNonNullExpression" ||
        parent.type === "TSParameterProperty"
      ) {
        cur = parent;
        parent = parent.parent;
        continue;
      }
      return true;
    }
    cur = parent;
    parent = parent.parent;
  }
  return false;
}

function findVariable(sourceCode, node, name) {
  let scope = sourceCode.getScope(node);
  while (scope) {
    const variable = scope.set.get(name);
    if (variable) return variable;
    scope = scope.upper;
  }
  return null;
}

function isUnshadowedGlobal(sourceCode, node, name) {
  const variable = findVariable(sourceCode, node, name);
  return variable === null || variable.defs.length === 0;
}

function isGlobalObjectExpr(sourceCode, expr) {
  const unwrapped = unwrapRuntimeExpr(expr);
  return (
    unwrapped?.type === "Identifier" &&
    GLOBAL_OBJECTS.has(unwrapped.name) &&
    isUnshadowedGlobal(sourceCode, unwrapped, unwrapped.name)
  );
}

function isNavigatorExpr(sourceCode, expr) {
  const unwrapped = unwrapRuntimeExpr(expr);
  if (!unwrapped) return false;
  if (
    unwrapped.type === "Identifier" &&
    unwrapped.name === "navigator" &&
    isUnshadowedGlobal(sourceCode, unwrapped, "navigator")
  ) {
    return true;
  }
  if (
    unwrapped.type === "MemberExpression" &&
    isGlobalObjectExpr(sourceCode, unwrapped.object) &&
    getStaticPropertyName(unwrapped.property, unwrapped.computed) ===
      "navigator"
  ) {
    return true;
  }
  return false;
}

function isDeclarationFileSymbol(symbol) {
  if (!symbol) return false;
  const decls = symbol.getDeclarations?.() ?? [];
  return decls.some((decl) => decl.getSourceFile().isDeclarationFile);
}

function collectUnionMembers(type) {
  if (!type) return [];
  if (type.isUnion?.()) return type.types;
  return [type];
}

function isAmbientFetchType(context, node) {
  const services = context.sourceCode.parserServices;
  if (!services?.program || !services.esTreeNodeToTSNodeMap) return false;
  const checker = services.program.getTypeChecker();
  const tsNode = services.esTreeNodeToTSNodeMap.get(node);
  if (!tsNode) return false;
  const type = checker.getTypeAtLocation(tsNode);
  for (const member of collectUnionMembers(type)) {
    const sym = member.getSymbol?.();
    if (sym?.name === "fetch" && isDeclarationFileSymbol(sym)) {
      return true;
    }
  }
  return false;
}

function isAmbientNetworkCtorType(context, node) {
  const services = context.sourceCode.parserServices;
  if (!services?.program || !services.esTreeNodeToTSNodeMap) return false;
  const checker = services.program.getTypeChecker();
  const tsNode = services.esTreeNodeToTSNodeMap.get(node);
  if (!tsNode) return false;
  const type = checker.getTypeAtLocation(tsNode);
  for (const member of collectUnionMembers(type)) {
    const constructSigs = member.getConstructSignatures?.() ?? [];
    for (const sig of constructSigs) {
      const returnType = sig.getReturnType();
      const sym = returnType.getSymbol?.();
      if (
        sym &&
        NETWORK_CTOR_TYPE_NAMES.has(sym.name) &&
        isDeclarationFileSymbol(sym)
      ) {
        return true;
      }
    }
  }
  return false;
}

function isUndiciModule(source) {
  return source === "undici" || source.startsWith("undici/");
}

function getStaticString(node) {
  if (!node) return null;
  if (node.type === "Literal" && typeof node.value === "string") {
    return node.value;
  }
  if (
    node.type === "TemplateLiteral" &&
    node.expressions.length === 0 &&
    node.quasis.length === 1
  ) {
    return node.quasis[0].value.cooked ?? null;
  }
  return null;
}

const MSG =
  "Direct network primitives are only allowed in src/shared/sync/. Route outbound HTTP through shared/sync/http (or add a line-level ratchet eslint-disable-next-line with reason and closing condition).";

const noDirectNetworkRule = {
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow direct network primitives outside src/shared/sync/",
    },
    schema: [],
  },
  create(context) {
    const sourceCode = context.sourceCode;
    const reportedNodes = new Set();
    const nodeHttpNamespaceVars = new Set();

    function report(node, detail) {
      reportedNodes.add(node);
      context.report({
        node,
        message: detail ? `${MSG} (${detail})` : MSG,
      });
    }

    function checkDestructure(pattern, initExpr) {
      if (pattern?.type !== "ObjectPattern" || !initExpr) return;
      if (isGlobalObjectExpr(sourceCode, initExpr)) {
        for (const prop of pattern.properties) {
          const key = getObjectPatternKeyName(prop);
          if (key && GLOBAL_NETWORK_NAMES.has(key)) {
            report(prop, `global ${key}`);
          }
        }
        return;
      }
      if (isNavigatorExpr(sourceCode, initExpr)) {
        for (const prop of pattern.properties) {
          if (getObjectPatternKeyName(prop) === "sendBeacon") {
            report(prop, "navigator.sendBeacon");
          }
        }
        return;
      }
      const unwrapped = unwrapRuntimeExpr(initExpr);
      if (unwrapped?.type === "Identifier") {
        const variable = findVariable(sourceCode, unwrapped, unwrapped.name);
        if (variable && nodeHttpNamespaceVars.has(variable)) {
          for (const prop of pattern.properties) {
            const key = getObjectPatternKeyName(prop);
            if (key && NODE_HTTP_OUTBOUND.has(key)) {
              report(prop, `outbound node:http ${key}`);
            }
          }
        }
      }
    }

    return {
      ImportDeclaration(node) {
        if (node.importKind === "type") return;
        const source = node.source.value;
        if (typeof source !== "string") return;
        if (isUndiciModule(source)) {
          report(node, `import from "${source}"`);
          return;
        }
        if (NODE_HTTP_MODULES.has(source)) {
          for (const spec of node.specifiers) {
            if (spec.importKind === "type") continue;
            if (
              spec.type === "ImportSpecifier" &&
              NODE_HTTP_OUTBOUND.has(spec.imported.name)
            ) {
              report(spec, `outbound ${source} ${spec.imported.name}`);
            } else if (
              spec.type === "ImportDefaultSpecifier" ||
              spec.type === "ImportNamespaceSpecifier"
            ) {
              const variable = findVariable(
                sourceCode,
                spec.local,
                spec.local.name,
              );
              if (variable) nodeHttpNamespaceVars.add(variable);
            }
          }
        }
      },

      ExportNamedDeclaration(node) {
        if (node.exportKind === "type" || !node.source) return;
        const source = node.source.value;
        if (typeof source !== "string") return;
        if (isUndiciModule(source)) {
          report(node, `re-export from "${source}"`);
          return;
        }
        if (NODE_HTTP_MODULES.has(source)) {
          for (const spec of node.specifiers) {
            if (spec.exportKind === "type") continue;
            if (NODE_HTTP_OUTBOUND.has(spec.local.name)) {
              report(spec, `outbound ${source} ${spec.local.name}`);
            }
          }
        }
      },

      ExportAllDeclaration(node) {
        if (node.exportKind === "type") return;
        const source = node.source.value;
        if (typeof source !== "string") return;
        if (isUndiciModule(source) || NODE_HTTP_MODULES.has(source)) {
          report(node, `re-export all from "${source}"`);
        }
      },

      ImportExpression(node) {
        const source = getStaticString(node.source);
        if (source && isUndiciModule(source)) {
          report(node, `dynamic import("${source}")`);
        }
      },

      MemberExpression(node) {
        if (isTypeOnlyNode(node)) return;
        const prop = getStaticPropertyName(node.property, node.computed);
        if (!prop) return;

        if (
          GLOBAL_NETWORK_NAMES.has(prop) &&
          isGlobalObjectExpr(sourceCode, node.object)
        ) {
          report(node, `global ${prop}`);
          return;
        }
        if (prop === "sendBeacon" && isNavigatorExpr(sourceCode, node.object)) {
          report(node, "navigator.sendBeacon");
          return;
        }
        if (NODE_HTTP_OUTBOUND.has(prop)) {
          const obj = unwrapRuntimeExpr(node.object);
          if (obj?.type === "Identifier") {
            const variable = findVariable(sourceCode, obj, obj.name);
            if (variable && nodeHttpNamespaceVars.has(variable)) {
              report(node, `outbound node:http ${prop}`);
            }
          }
        }
      },

      VariableDeclarator(node) {
        checkDestructure(node.id, node.init);
      },

      AssignmentExpression(node) {
        checkDestructure(node.left, node.right);
      },

      CallExpression(node) {
        const callee = unwrapRuntimeExpr(node.callee);
        if (!callee || reportedNodes.has(callee)) return;
        if (
          callee.type === "Identifier" &&
          GLOBAL_NETWORK_NAMES.has(callee.name) &&
          isUnshadowedGlobal(sourceCode, callee, callee.name)
        ) {
          // Reported as a global identifier reference in Program:exit
          return;
        }
        if (
          callee.type === "MemberExpression" &&
          isGlobalObjectExpr(sourceCode, callee.object) &&
          GLOBAL_NETWORK_NAMES.has(
            getStaticPropertyName(callee.property, callee.computed) ?? "",
          )
        ) {
          // Reported by MemberExpression visitor
          return;
        }
        const nameMatch =
          (callee.type === "Identifier" &&
            INJECTED_FETCH_NAMES.has(callee.name)) ||
          (callee.type === "MemberExpression" &&
            INJECTED_FETCH_NAMES.has(
              getStaticPropertyName(callee.property, callee.computed) ?? "",
            ));
        if (nameMatch || isAmbientFetchType(context, callee)) {
          report(node, "injected fetch call");
        }
      },

      NewExpression(node) {
        const callee = unwrapRuntimeExpr(node.callee);
        if (!callee || reportedNodes.has(callee)) return;
        if (
          callee.type === "Identifier" &&
          GLOBAL_NETWORK_NAMES.has(callee.name) &&
          isUnshadowedGlobal(sourceCode, callee, callee.name)
        ) {
          // Reported as a global identifier reference in Program:exit
          return;
        }
        if (
          callee.type === "MemberExpression" &&
          isGlobalObjectExpr(sourceCode, callee.object) &&
          GLOBAL_NETWORK_NAMES.has(
            getStaticPropertyName(callee.property, callee.computed) ?? "",
          )
        ) {
          // Reported by MemberExpression visitor
          return;
        }
        const nameMatch =
          (callee.type === "Identifier" &&
            INJECTED_CTOR_NAMES.has(callee.name)) ||
          (callee.type === "MemberExpression" &&
            INJECTED_CTOR_NAMES.has(
              getStaticPropertyName(callee.property, callee.computed) ?? "",
            ));
        if (nameMatch || isAmbientNetworkCtorType(context, callee)) {
          report(node, "injected network constructor");
        }
      },

      "Program:exit"() {
        const scopeManager = sourceCode.scopeManager;
        if (!scopeManager) return;
        const globalScope = scopeManager.globalScope;
        if (!globalScope) return;

        const seenIds = new Set();
        const checkRef = (ref) => {
          const id = ref.identifier;
          if (!id || seenIds.has(id) || reportedNodes.has(id)) return;
          seenIds.add(id);
          if (!GLOBAL_NETWORK_NAMES.has(id.name)) return;
          if (ref.isTypeReference && !ref.isValueReference) return;
          if (isTypeOnlyNode(id)) return;
          report(id, `global ${id.name}`);
        };

        for (const ref of globalScope.through) {
          checkRef(ref);
        }
        for (const name of GLOBAL_NETWORK_NAMES) {
          const variable = globalScope.set.get(name);
          if (variable && variable.defs.length === 0) {
            for (const ref of variable.references) {
              checkRef(ref);
            }
          }
        }
      },
    };
  },
};

export const webagentPlugin = {
  rules: {
    "no-direct-network": noDirectNetworkRule,
  },
};
