/**
 * Explicit browser HTTP over `sendSyncHttp`: adds `Authorization: Bearer
 * <token>` to same-origin /api/* requests, and clears the token + redirects to
 * /login on 401 responses from those same paths. Other URLs never receive the
 * token.
 */
import { TOKEN_STORAGE_KEY } from "./login-core.ts";
import { HTTP_STATUS } from "../../src/http-status.ts";
import {
  sendSyncHttp,
  type SyncHttpFetch,
  type SyncHttpRequest,
} from "../../src/shared/sync/index.ts";

interface BrowserHttpOptions {
  /** Underlying fetch; defaults to the platform fetch. Tests pass a stub. */
  fetch?: SyncHttpFetch;
  /** Called when a same-origin /api/* request returns 401. Defaults to
   *  redirecting via location.replace. Tests pass a stub. */
  onUnauthorized?: (loginUrl: string) => void;
}

const tokenChangeListeners = new Set<(token: string | null) => void>();

let storageListenerInstalled = false;
function handleStorageEvent(event: StorageEvent): void {
  if (event.key !== TOKEN_STORAGE_KEY) return;
  for (const listener of tokenChangeListeners) {
    listener(event.newValue ?? null);
  }
}

function defaultRedirect(loginUrl: string): void {
  // Use replace() so the user can't "Back" into the unauthenticated state.
  location.replace(loginUrl);
}

export function getStoredToken(): string | null {
  try {
    return localStorage.getItem(TOKEN_STORAGE_KEY);
  } catch {
    return null;
  }
}

export function onStoredTokenChange(
  listener: (token: string | null) => void,
): () => void {
  if (!storageListenerInstalled && typeof window !== "undefined") {
    window.addEventListener("storage", handleStorageEvent);
    storageListenerInstalled = true;
  }
  tokenChangeListeners.add(listener);
  return () => {
    tokenChangeListeners.delete(listener);
  };
}

/**
 * Conditional 401 invalidation shared by `auth-fetch.ts` and `SyncHub`:
 * clears the stored token and redirects to `/login` ONLY when the token sent
 * on the failing request still matches the current token in `localStorage`.
 * Prevents a stale 401 from an old tab/worker from wiping a fresh login.
 */
export function handleUnauthorizedToken(
  sentToken: string | null,
  onUnauthorized?: (loginUrl: string) => void,
): boolean {
  const current = getStoredToken();
  if (sentToken !== null && current !== null && current !== sentToken) {
    return false;
  }
  if (sentToken === null && current !== null) {
    return false;
  }
  try {
    localStorage.removeItem(TOKEN_STORAGE_KEY);
  } catch {
    // ignore storage failures (private mode, quota); redirect anyway
  }
  for (const listener of tokenChangeListeners) listener(null);
  (onUnauthorized ?? defaultRedirect)("/login");
  return true;
}

/** Same-origin pathname, or null for malformed/cross-origin URLs. */
function apiPathname(url: string): string | null {
  try {
    if (url.startsWith("/")) return url.split("?")[0];
    const parsed = new URL(url);
    if (parsed.origin !== location.origin) return null;
    return parsed.pathname;
  } catch {
    return null;
  }
}

/** Routes whose 401 means an expired/tampered capability, not a bad token. */
function usesUrlCapability(pathname: string): boolean {
  return (
    pathname === "/api/v1/files/content" ||
    /^\/api\/v1\/tasks\/[A-Za-z0-9_-]+\/attachments\/[^/]+$/.test(pathname)
  );
}

function extractBearerToken(headers: Headers): string | null {
  const raw = headers.get("Authorization");
  if (!raw) return null;
  const match = /^Bearer\s+(.+)$/i.exec(raw.trim());
  return match ? match[1] : null;
}

export async function browserHttp(
  request: SyncHttpRequest,
  opts: BrowserHttpOptions = {},
): Promise<Response> {
  const pathname = apiPathname(request.url);
  const isApi = pathname?.startsWith("/api/") ?? false;

  let next = request;
  let sentToken: string | null = null;
  if (isApi) {
    const headers = new Headers(request.headers);
    sentToken = extractBearerToken(headers);
    if (sentToken === null) {
      const token = getStoredToken();
      if (token) {
        headers.set("Authorization", `Bearer ${token}`);
        sentToken = token;
        next = { ...request, headers };
      }
    }
  }

  const res = await sendSyncHttp(
    next,
    opts.fetch ? { fetch: opts.fetch } : undefined,
  );

  if (
    isApi &&
    res.status === HTTP_STATUS.UNAUTHORIZED &&
    pathname !== null &&
    !usesUrlCapability(pathname)
  ) {
    handleUnauthorizedToken(sentToken, opts.onUnauthorized);
  }

  return res;
}
