/**
 * Centralized remote HTTP timeout policy registry.
 *
 * Pure move of per-operation timeouts — values and credential-budget semantics
 * are intentionally distinct per operation and must not be unified into one
 * number.
 */
export interface RemoteTimeoutPolicy {
  readonly ms: number;
  readonly includesCredentialResolution: boolean;
  readonly rationale: string;
}

export const REMOTE_TIMEOUTS = {
  lifecycleCommand: {
    ms: 8_000,
    includesCredentialResolution: false,
    rationale:
      "Per-attempt deadline for retried lifecycle commands (create, cancel, delete); credential is resolved once up front and reused across retries.",
  },
  commandRead: {
    ms: 8_000,
    includesCredentialResolution: true,
    rationale:
      "Single-attempt deadline for remote history and agent-directory reads (events, listAgents, getAgent); credential resolution runs under the attempt signal.",
  },
  taskStatus: {
    ms: 2_000,
    includesCredentialResolution: true,
    rationale:
      "Short per-child deadline for parallel task_list status reads (overridable via HostRegistryOptions.statusTimeoutMs); credential resolution shares the attempt signal.",
  },
  agentProbe: {
    ms: 40_000,
    includesCredentialResolution: true,
    rationale:
      "Must exceed owner DEFAULT_AGENT_PROBE_TIMEOUT_MS (30_000ms) so the owner reports probe outcome before the caller times out (overridable via HostConnectionOptions.probeTimeoutMs); credential resolution shares the attempt signal.",
  },
  forwardHop: {
    ms: 30_000,
    includesCredentialResolution: true,
    rationale:
      "Per-hop budget for REST task and machine forwarding covering credential resolution, upstream HTTP, and response body read (overridable via HostRegistryOptions.forwardTimeoutMs / ForwardHttpAttemptInput.timeoutMs).",
  },
  linkPush: {
    ms: 8_000,
    includesCredentialResolution: true,
    rationale:
      "Per-attempt deadline for link outbox push via SyncOutbox (overridable via LinkSyncHubPusherOptions.timeoutMs); credential resolution shares the attempt signal.",
  },
  linkOutboxRead: {
    ms: 8_000,
    includesCredentialResolution: false,
    rationale:
      "Independent per-page HTTP deadline for link outbox catch-up started after credential resolution finishes under the feed signal.",
  },
  tokenCommand: {
    ms: 5_000,
    includesCredentialResolution: true,
    rationale:
      "Upper bound on external shell credential command (!cmd) execution before terminating the subprocess.",
  },
} as const satisfies Record<string, RemoteTimeoutPolicy>;

export const REMOTE_STATUS_TIMEOUT_MS: number = REMOTE_TIMEOUTS.taskStatus.ms;
export const REMOTE_PROBE_TIMEOUT_MS: number = REMOTE_TIMEOUTS.agentProbe.ms;
export const FORWARD_REQUEST_TIMEOUT_MS: number = REMOTE_TIMEOUTS.forwardHop.ms;
export const TOKEN_COMMAND_TIMEOUT_MS: number = REMOTE_TIMEOUTS.tokenCommand.ms;
