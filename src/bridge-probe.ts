import { homedir } from "node:os";
import type * as acp from "@agentclientprotocol/sdk";
import { flattenConfigOptions } from "./config-options.ts";
import { log } from "./log.ts";
import { normalizeModelConfigOptions } from "./model-identity.ts";
import type { ConfigOption } from "./types.ts";

const blog = log.scope("bridge");

export interface SessionRetireCapabilities {
  delete?: unknown;
  close?: unknown;
}

export async function retireBridgeSessionBestEffort(
  conn: acp.ClientContext | null,
  capabilities: SessionRetireCapabilities | null,
  agentSessionId: string,
): Promise<void> {
  if (!conn) return;
  const params = { sessionId: agentSessionId } as const;
  try {
    if (capabilities?.delete) {
      await conn.request("session/delete", params);
    } else if (capabilities?.close) {
      await conn.request("session/close", params);
    }
  } catch (err) {
    blog.warn("failed to retire ACP session", {
      agentSessionId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

function abortReason(signal: AbortSignal): Error {
  return signal.reason instanceof Error
    ? signal.reason
    : new Error("Probe aborted");
}

export function raceWithSignal<T>(
  promise: Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  if (!signal) return promise;
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      promise.catch(() => {});
      reject(abortReason(signal));
    };
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (err: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(err instanceof Error ? err : new Error(String(err)));
      },
    );
  });
}

export async function runBridgeProbeSession(
  conn: acp.ClientContext | null,
  capabilities: SessionRetireCapabilities | null,
  probeSessions: Set<string>,
  pendingSessionUpdates: Map<string, acp.SessionNotification["update"][]>,
  signal?: AbortSignal,
): Promise<ConfigOption[]> {
  if (!conn) throw new Error("Not connected");
  if (signal?.aborted) throw abortReason(signal);

  const retire = (sessionId: string) =>
    retireBridgeSessionBestEffort(conn, capabilities, sessionId);

  const newSessionPromise = conn.request("session/new", {
    cwd: homedir(),
    mcpServers: [],
  });

  let session: acp.NewSessionResponse;
  try {
    session = await raceWithSignal(newSessionPromise, signal);
  } catch (err) {
    if (signal?.aborted) {
      void newSessionPromise.then(
        (late) => {
          probeSessions.add(late.sessionId);
          pendingSessionUpdates.delete(late.sessionId);
          return retire(late.sessionId).finally(() => {
            probeSessions.delete(late.sessionId);
          });
        },
        () => {},
      );
    }
    throw err;
  }

  const sessionId = session.sessionId;
  probeSessions.add(sessionId);
  pendingSessionUpdates.delete(sessionId);

  let configOptions: ConfigOption[] = [];
  let normalizeError: Error | null = null;
  try {
    configOptions = Array.isArray(session.configOptions)
      ? normalizeModelConfigOptions(
          flattenConfigOptions(
            session.configOptions as unknown as ConfigOption[],
          ),
        ).configOptions
      : [];
  } catch (err) {
    normalizeError = err instanceof Error ? err : new Error(String(err));
  } finally {
    const retirePromise = retire(sessionId).finally(() => {
      probeSessions.delete(sessionId);
    });
    if (normalizeError !== null) {
      await raceWithSignal(retirePromise, signal).catch(() => {});
    } else {
      await raceWithSignal(retirePromise, signal);
    }
  }
  if (normalizeError !== null) throw normalizeError;
  return configOptions;
}
