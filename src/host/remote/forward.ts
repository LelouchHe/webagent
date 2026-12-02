import { PARENTS_SCOPE_HEADER } from "../../api/index.ts";
import type { SyncTimer } from "../../shared/sync/index.ts";
import { errorMessage } from "../../types.ts";

/** Default timeout for a single forwarded task HTTP hop. */
export const FORWARD_REQUEST_TIMEOUT_MS = 30_000;
/**
 * Timeout for a forwarded `POST /api/v1/tasks` hop, including this hop's
 * credential preparation. Sized to cover the next hop's placement attempts
 * (`20s * 3`) plus normal credential preparation with margin, and kept below
 * the browser create budget (100s). Not a strict bound: credential commands
 * queued behind other callers can exceed it (see docs/known-issues.md); the
 * outcome is then unknown and a same-op-id replay can complete the edge.
 */
export const FORWARD_CREATE_TIMEOUT_MS = 90_000;

export interface ForwardHttpAttemptInput {
  readonly method: string;
  readonly path: string;
  readonly body?: Buffer;
  readonly contentType?: string;
  readonly parentsScope: string;
  readonly clientOpId: string | null;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

export type ForwardHttpAttemptResult =
  | {
      readonly kind: "response";
      readonly status: number;
      readonly contentType: string;
      readonly body: Buffer;
    }
  | { readonly kind: "aborted" }
  | { readonly kind: "timeout"; readonly reason: string }
  | { readonly kind: "network"; readonly reason: string };

export interface ForwardHttpDeps {
  readonly baseUrl: string;
  readonly fetchImpl: typeof globalThis.fetch;
  readonly resolveToken: (signal?: AbortSignal) => Promise<string>;
  readonly defaultTimeoutMs: number;
  readonly timer?: SyncTimer;
}

function createTimeoutSignal(
  timeoutMs: number,
  timer?: SyncTimer,
): { signal: AbortSignal; dispose: () => void } {
  if (!timer) {
    return { signal: AbortSignal.timeout(timeoutMs), dispose: () => {} };
  }
  const controller = new AbortController();
  const handle = timer.setTimeout(() => {
    controller.abort();
  }, timeoutMs);
  return {
    signal: controller.signal,
    dispose: () => {
      timer.clearTimeout(handle);
    },
  };
}

async function resolveForwardToken(
  deps: ForwardHttpDeps,
  input: ForwardHttpAttemptInput,
  timeoutSignal: AbortSignal,
  timeoutMs: number,
): Promise<{ token: string } | ForwardHttpAttemptResult> {
  const resolveSignal = input.signal
    ? AbortSignal.any([input.signal, timeoutSignal])
    : timeoutSignal;
  try {
    const token = await deps.resolveToken(resolveSignal);
    if (input.signal?.aborted) return { kind: "aborted" };
    if (timeoutSignal.aborted) {
      return {
        kind: "timeout",
        reason: `Request timed out after ${timeoutMs}ms`,
      };
    }
    return { token };
  } catch (error) {
    if (input.signal?.aborted) return { kind: "aborted" };
    if (timeoutSignal.aborted) {
      return {
        kind: "timeout",
        reason: `Request timed out after ${timeoutMs}ms`,
      };
    }
    return {
      kind: "network",
      reason: errorMessage(error) || "Host credential is unavailable",
    };
  }
}

function buildUrl(baseUrl: string, path: string): string {
  return `${baseUrl.replace(/\/+$/, "")}${path}`;
}

function buildForwardHeaders(
  token: string,
  input: ForwardHttpAttemptInput,
): Headers {
  const headers = new Headers();
  headers.set("Authorization", `Bearer ${token}`);
  headers.set(PARENTS_SCOPE_HEADER, input.parentsScope);
  if (input.clientOpId !== null) {
    headers.set("X-Client-Op-Id", input.clientOpId);
  }
  if (input.contentType) {
    headers.set("Content-Type", input.contentType);
  } else if (input.body !== undefined && input.body.length > 0) {
    headers.set("Content-Type", "application/json");
  }
  return headers;
}

function forwardBodyInit(input: ForwardHttpAttemptInput): BodyInit | undefined {
  if (
    input.body === undefined ||
    input.method === "GET" ||
    input.method === "HEAD"
  ) {
    return undefined;
  }
  return Uint8Array.from(input.body);
}

export async function executeForwardHttpAttempt(
  deps: ForwardHttpDeps,
  input: ForwardHttpAttemptInput,
): Promise<ForwardHttpAttemptResult> {
  if (input.signal?.aborted) {
    return { kind: "aborted" };
  }

  const timeoutMs = input.timeoutMs ?? deps.defaultTimeoutMs;
  const timeout = createTimeoutSignal(timeoutMs, deps.timer);
  const timeoutSignal = timeout.signal;

  try {
    const tokenResult = await resolveForwardToken(
      deps,
      input,
      timeoutSignal,
      timeoutMs,
    );
    if (!("token" in tokenResult)) return tokenResult;
    const { token } = tokenResult;

    // Once an idempotent request (clientOpId !== null) has passed credential
    // resolution and is about to be sent, client disconnect must not cancel it.
    const cancelInFlight = input.clientOpId === null;
    const fetchSignal =
      cancelInFlight && input.signal
        ? AbortSignal.any([input.signal, timeoutSignal])
        : timeoutSignal;

    try {
      const response = await deps.fetchImpl(
        buildUrl(deps.baseUrl, input.path),
        {
          method: input.method,
          headers: buildForwardHeaders(token, input),
          body: forwardBodyInit(input),
          redirect: "error",
          signal: fetchSignal,
        },
      );
      const responseBytes = Buffer.from(await response.arrayBuffer());
      const contentType =
        response.headers.get("content-type") ?? "application/json";
      return {
        kind: "response",
        status: response.status,
        contentType,
        body: responseBytes,
      };
    } catch (error) {
      if (cancelInFlight && input.signal?.aborted) {
        return { kind: "aborted" };
      }
      if (timeoutSignal.aborted) {
        return {
          kind: "timeout",
          reason: `Request timed out after ${timeoutMs}ms`,
        };
      }
      return {
        kind: "network",
        reason: errorMessage(error) || "Upstream request failed",
      };
    }
  } finally {
    timeout.dispose();
  }
}
