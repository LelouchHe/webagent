# WebAgent

A terminal-style web UI for ACP-compatible agents: Node.js + TypeScript
(`--experimental-strip-types`), REST + SSE, SQLite (`better-sqlite3`), Zod, and
esbuild. Build, run, and test commands are in
[`docs/development.md`](./docs/development.md); the module map is in
[`docs/architecture/server.md`](./docs/architecture/server.md).

## Mechanism, not policy

WebAgent provides mechanisms: low-level, orthogonal primitives that compose.
Deciding how and when to use them is policy, and policy belongs to replaceable
layers above the mechanism (clients, skills, prompts, configuration), not to
WebAgent itself.

- Each capability guarantees a fact and documents its effects; it does not
  assume or enforce a particular workflow.
- Prefer one general rule over special cases. When a case seems to need an
  exception, expose an explicit primitive for the caller instead of inferring
  intent.
- One mechanism, not per-caller copies: when several callers need the same
  behavior (retry, replay, response classification), reuse or extend the
  shared primitive (`shared/sync`, an existing helper) instead of writing a
  second one. Remote calls go only through `shared/sync`.
- Keep capabilities independent, so each can be used, replaced, or removed
  without the others.

## Keep it simple

Solve the case a real path reaches; do not build for the one it cannot.

- When a scenario needs an unusual composition, an unlikely interleaving, or a
  caller that does not exist yet, record it in
  [`docs/known-issues.md`](./docs/known-issues.md) with its closing condition
  instead of adding machinery for it.
- Decide with evidence. When a measurement or a real trace shows the scenario
  is not reached, delete the mechanism built for it.
- When a fix keeps producing new findings in the machinery it added, stop and
  look for a simpler design — often removing that machinery — before adding
  another guard.
- Prefer deleting code to adding guards. Extract an abstraction when its
  second caller arrives, not before.
- Before 1.0 there is no compatibility code. When a field, route, or behavior
  goes away, delete it: no fallback for the old form and no check that rejects
  it. Record the break in the changelog.
- Deliberately evading our own checks is not a real path. Internal checks
  (lint rules, module boundaries, type constraints) catch the natural way of
  writing something, not aliasing chains or dynamic imports built to slip past
  them. Defensive handling belongs at trust boundaries: HTTP ingress, peer
  input, and agent output.
- Reviews follow the same rule: classify each finding by whether a real path
  reaches it before acting on it. A theoretical one ("X has no upper bound")
  is a known-limit candidate, not a defect.

## Remote equals local

A cross-host operation behaves exactly like the same operation on one host.
The network adds one more way to fail, nothing else.

- Start from what the local operation does. A remote design that differs needs
  an approved row in "Differences from local" in
  [`docs/architecture/multi-host.md`](./docs/architecture/multi-host.md), which
  also states how commands and link facts apply this rule.
- Do not add machinery for one remote scenario. If it seems necessary, the
  local rule is usually being violated somewhere else; fix that instead.
- A receiving instance does not branch on who called. Peer and local callers
  share one code path, one result shape, and one error format; behavior
  differs only by stored facts (such as a relation edge), never by request
  origin.
- Task-id addressing knows only direct children: when a target is not local
  within scope, forward the same request unchanged with `X-WebAgent-Parents`
  narrowed to each candidate child id. Do not pursue global topology knowledge,
  and do not open a separate code path for remote callers.

## Required invariants

- Bearer authentication is required. Public-route whitelist changes belong in
  `src/auth-middleware.ts`; HTML entrypoints are registered in
  `HTML_ENTRYPOINTS` (`src/http/static.ts`); frontend token code imports
  `TOKEN_STORAGE_KEY`. Follow [`docs/security.md`](./docs/security.md) for
  signed URLs, CSP, and assets.
- The database stores raw ACP events; display labels and signed URLs are added
  at egress. Never rewrite security-sensitive `permission_request.rawInput`.
- Each task has at most one current execution binding, globally; writable
  execution facts must hold that task's current generation. A task's execution
  environment comes from its binding, never from the caller; reads never
  require a running agent.
- New tasks may inherit the saved model but always start in agent mode.
- Frontend workers, AudioWorklets, and ServiceWorkers are same-origin static files (no `blob:`
  in CSP). Scope UI-specific CSS to its variant. Runtime logging goes through
  `public/js/log.ts` and `src/log.ts`.
- Keep repository instructions and documentation self-contained: no
  dependence on untracked personal configuration or machine-specific paths.

The full list, with rationale, is in
[`docs/implementation-invariants.md`](./docs/implementation-invariants.md).

## References

The documentation index is the "Documentation" table in
[`README.md`](./README.md#documentation); read only the section a task needs.
Before changing code, know the full invariant list
([`docs/implementation-invariants.md`](./docs/implementation-invariants.md)),
the accepted limits ([`docs/known-issues.md`](./docs/known-issues.md)), and, for
cross-host work, the "Differences from local" table in
[`docs/architecture/multi-host.md`](./docs/architecture/multi-host.md).

## Verification

```bash
npm run typecheck   # also enforced by pre-push and CI
npm run lint
npm test
npm run test:regression
npm run test:e2e [-- test/e2e/foo.spec.ts]
```

Keep `TEST_SCENARIOS.md` synchronized when coverage boundaries meaningfully
change. Add a `docs/known-issues.md` entry when you knowingly leave something
behind; keep this file free of state that goes stale.
