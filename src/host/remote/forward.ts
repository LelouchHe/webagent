import { PARENTS_SCOPE_HEADER } from "../../api/index.ts";
import {
  MAX_RELAY_BODY_BYTES,
  sendSyncHttp,
  type SyncHttpFetch,
  type SyncTimer,
} from "../../shared/sync/index.ts";
import { errorMessage } from "../../types.ts";
import { HTTP_STATUS } from "../../http-status.ts";
import { buildRemoteUrl, createTimeoutSignal } from "./http.ts";
import { FORWARD_REQUEST_TIMEOUT_MS } from "./timeouts.ts";

export { FORWARD_REQUEST_TIMEOUT_MS };

export interface ForwardHttpAttemptInput {
  readonly method: string;
  readonly path: string;
  readonly body?: Buffer;
  readonly contentType?: string;
  readonly parentsScope?: string;
  readonly clientOpId: string | null;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

export type ForwardHttpAttemptResult =
  | {
      readonly kind: "response";
      readonly status: number;
      readonly contentType: string;
      readonly cacheControl?: string;
      readonly contentDisposition?: string;
      readonly xContentTypeOptions?: string;
      readonly contentSecurityPolicy?: string;
      readonly wwwAuthenticate?: string;
      readonly body: Buffer;
    }
  | { readonly kind: "aborted" }
  | { readonly kind: "timeout"; readonly reason: string }
  | { readonly kind: "network"; readonly reason: string };

export interface ForwardHttpDeps {
  readonly baseUrl: string;
  readonly fetchImpl?: SyncHttpFetch;
  readonly resolveToken: (signal?: AbortSignal) => Promise<string>;
  readonly defaultTimeoutMs: number;
  readonly timer?: SyncTimer;
}

async function readForwardResponseBody(
  response: Response,
): Promise<{ bytes: Buffer; tooLarge: boolean }> {
  const chunks: Buffer[] = [];
  let bytesRead = 0;
  const reader = response.body?.getReader();
  if (!reader) return { bytes: Buffer.alloc(0), tooLarge: false };
  for (;;) {
    const next = await reader.read();
    if (next.done) break;
    const chunk = Buffer.from(next.value);
    bytesRead += chunk.length;
    if (bytesRead > MAX_RELAY_BODY_BYTES) {
      await reader.cancel("relay response limit exceeded").catch(() => {});
      return {
        bytes: Buffer.from(
          JSON.stringify({
            error: "Upstream response exceeded the relay limit",
            code: "response_too_large",
          }),
        ),
        tooLarge: true,
      };
    }
    chunks.push(chunk);
  }
  return { bytes: Buffer.concat(chunks, bytesRead), tooLarge: false };
}

function forwardResponse(
  response: Response,
  body: Buffer,
): Extract<ForwardHttpAttemptResult, { kind: "response" }> {
  const optional = (name: string): Record<string, string> => {
    const value = response.headers.get(name);
    if (value === null) return {};
    const key = {
      "cache-control": "cacheControl",
      "content-disposition": "contentDisposition",
      "x-content-type-options": "xContentTypeOptions",
      "content-security-policy": "contentSecurityPolicy",
      "www-authenticate": "wwwAuthenticate",
    }[name];
    return key ? { [key]: value } : {};
  };
  return {
    kind: "response",
    status: response.status,
    contentType: response.headers.get("content-type") ?? "application/json",
    ...optional("cache-control"),
    ...optional("content-disposition"),
    ...optional("x-content-type-options"),
    ...optional("content-security-policy"),
    ...optional("www-authenticate"),
    body,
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

function buildForwardHeaders(
  token: string,
  input: ForwardHttpAttemptInput,
): Headers {
  const headers = new Headers();
  headers.set("Authorization", `Bearer ${token}`);
  if (input.parentsScope !== undefined) {
    headers.set(PARENTS_SCOPE_HEADER, input.parentsScope);
  }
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
      const response = await sendSyncHttp(
        {
          url: buildRemoteUrl(deps.baseUrl, input.path),
          method: input.method,
          headers: buildForwardHeaders(token, input),
          body: input.body,
          signal: fetchSignal,
        },
        { fetch: deps.fetchImpl },
      );
      const body = await readForwardResponseBody(response);
      return body.tooLarge
        ? {
            kind: "response",
            status: HTTP_STATUS.BAD_GATEWAY,
            contentType: "application/json",
            body: body.bytes,
          }
        : forwardResponse(response, body.bytes);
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
