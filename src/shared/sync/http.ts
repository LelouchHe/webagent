export type SyncHttpFetch = typeof globalThis.fetch;

export interface SyncHttpRequest {
  readonly url: string;
  readonly method: string;
  readonly headers?: HeadersInit;
  readonly body?: Uint8Array;
  readonly signal: AbortSignal;
}

export interface SyncHttpOptions {
  readonly fetch?: SyncHttpFetch;
}

/**
 * Single raw HTTP attempt over the platform fetch primitive.
 *
 * Enforces `redirect: "error"` and uses only the caller's `signal`. Does not
 * resolve credentials, retry, classify status codes, pre-read the response
 * body, start timers, or inspect WebAgent-specific headers.
 */
export function sendSyncHttp(
  request: SyncHttpRequest,
  options?: SyncHttpOptions,
): Promise<Response> {
  const fetchFn = options?.fetch ?? globalThis.fetch;
  const method = request.method.toUpperCase();
  const init: RequestInit = {
    method: request.method,
    redirect: "error",
    signal: request.signal,
  };
  if (request.headers !== undefined) {
    init.headers = request.headers;
  }
  if (request.body !== undefined && method !== "GET" && method !== "HEAD") {
    init.body = Uint8Array.from(request.body);
  }
  return fetchFn(request.url, init);
}
