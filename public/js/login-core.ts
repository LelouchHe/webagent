/**
 * Pure logic for the login page. Importable by tests; called by login.ts (DOM wiring).
 *
 * Storage key is exported so other modules (e.g. api.ts fetch wrapper)
 * agree on the same name. Choose `wa_token` to match localStorage discovery
 * conventions (short, unique, no PII).
 */
import { HTTP_STATUS } from "../../src/http-status.ts";
import {
  sendSyncHttp,
  type SyncHttpFetch,
} from "../../src/shared/sync/index.ts";

export const TOKEN_STORAGE_KEY = "wa_token";

export type VerifyResult =
  { ok: true; name: string; scope: string } | { ok: false; error: string };

interface VerifyDeps {
  fetch?: SyncHttpFetch;
}

/**
 * POST the token to /api/v1/auth/verify. On 200, persist to localStorage and
 * return success. On any other outcome, do NOT touch localStorage and return
 * a user-facing error message.
 */
export async function verifyAndStoreToken(
  rawInput: string,
  deps: VerifyDeps = {},
): Promise<VerifyResult> {
  const token = rawInput.trim();
  if (!token) return { ok: false, error: "Token is required" };

  let res: Response;
  try {
    res = await sendSyncHttp(
      {
        url: "/api/v1/auth/verify",
        method: "GET",
        headers: { Authorization: `Bearer ${token}` },
      },
      deps.fetch ? { fetch: deps.fetch } : undefined,
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, error: `Network error: ${msg}` };
  }

  if (res.status === HTTP_STATUS.OK) {
    let body: { ok?: boolean; name?: string; scope?: string };
    try {
      body = (await res.json()) as {
        ok?: boolean;
        name?: string;
        scope?: string;
      };
    } catch {
      return { ok: false, error: "Server returned invalid response" };
    }
    if (
      !body.ok ||
      typeof body.name !== "string" ||
      typeof body.scope !== "string"
    ) {
      return { ok: false, error: "Server returned malformed response" };
    }
    try {
      localStorage.setItem(TOKEN_STORAGE_KEY, token);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { ok: false, error: `Could not store token: ${msg}` };
    }
    return { ok: true, name: body.name, scope: body.scope };
  }

  if (res.status === HTTP_STATUS.UNAUTHORIZED) {
    return { ok: false, error: "Invalid or rejected token" };
  }

  return { ok: false, error: `Unexpected response (status ${res.status})` };
}
