import {
  sendSyncHttp,
  type SyncHttpFetch,
  type SyncTimer,
} from "../../shared/sync/index.ts";

const textEncoder = new TextEncoder();

export const DEFAULT_REMOTE_TIMER: SyncTimer = {
  setTimeout: (callback, ms) => {
    const handle = setTimeout(callback, ms);
    handle.unref();
    return handle;
  },
  clearTimeout: (handle) => {
    clearTimeout(handle as ReturnType<typeof setTimeout>);
  },
};

export function buildRemoteUrl(baseUrl: string, path: string): string {
  return `${baseUrl.replace(/\/+$/, "")}${path}`;
}

export function createTimeoutSignal(
  timeoutMs: number,
  timer?: SyncTimer,
): { signal: AbortSignal; dispose: () => void } {
  if (!timer) {
    return { signal: AbortSignal.timeout(timeoutMs), dispose: () => {} };
  }
  const controller = new AbortController();
  const handle = timer.setTimeout(() => {
    controller.abort(new Error(`Request timed out after ${timeoutMs}ms`));
  }, timeoutMs);
  return {
    signal: controller.signal,
    dispose: () => {
      timer.clearTimeout(handle);
    },
  };
}

export function sendRemoteJsonHttp(input: {
  readonly baseUrl: string;
  readonly path: string;
  readonly method: string;
  readonly token: string;
  readonly signal: AbortSignal;
  readonly fetchImpl?: SyncHttpFetch;
  readonly body?: unknown;
  readonly headers?: HeadersInit;
}): Promise<Response> {
  const headers = new Headers(input.headers);
  headers.set("Authorization", `Bearer ${input.token}`);
  const body =
    input.body === undefined
      ? undefined
      : textEncoder.encode(JSON.stringify(input.body));
  if (body !== undefined && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }
  return sendSyncHttp(
    {
      url: buildRemoteUrl(input.baseUrl, input.path),
      method: input.method,
      headers,
      body,
      signal: input.signal,
    },
    { fetch: input.fetchImpl },
  );
}

export async function readOptionalJsonBody(
  response: Response,
): Promise<unknown> {
  const text = await response.text();
  if (!text.trim()) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}
