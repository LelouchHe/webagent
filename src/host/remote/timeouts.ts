// Per-operation remote HTTP timeout table (pure registry; values are not unified).
export const REMOTE_TIMEOUTS = {
  lifecycleCommand: {
    ms: 8_000,
    includesCredential: false,
    reason:
      "Per-attempt budget for retried create/cancel/delete (token resolved once up front).",
  },
  commandRead: {
    ms: 8_000,
    includesCredential: true,
    reason: "Single-attempt budget for events/listAgents/getAgent.",
  },
  taskStatus: {
    ms: 2_000,
    includesCredential: true,
    reason:
      "Short parallel task_list status budget (HostRegistryOptions.statusTimeoutMs).",
  },
  agentProbe: {
    ms: 40_000,
    includesCredential: true,
    reason:
      "Exceeds owner DEFAULT_AGENT_PROBE_TIMEOUT_MS 30s (HostConnectionOptions.probeTimeoutMs).",
  },
  forwardHop: {
    ms: 30_000,
    includesCredential: true,
    reason:
      "Per-hop REST forwarding budget (HostRegistryOptions.forwardTimeoutMs).",
  },
  linkPush: {
    ms: 8_000,
    includesCredential: true,
    reason:
      "Per-attempt link outbox push budget (LinkSyncHubPusherOptions.timeoutMs).",
  },
  linkOutboxRead: {
    ms: 8_000,
    includesCredential: false,
    reason:
      "Independent per-page link catch-up budget started after feed-signal credential resolution.",
  },
  tokenCommand: {
    ms: 5_000,
    includesCredential: true,
    reason: "Subprocess timeout for shell credential command (!cmd).",
  },
} as const;

export const REMOTE_STATUS_TIMEOUT_MS: number = REMOTE_TIMEOUTS.taskStatus.ms;
export const REMOTE_PROBE_TIMEOUT_MS: number = REMOTE_TIMEOUTS.agentProbe.ms;
export const FORWARD_REQUEST_TIMEOUT_MS: number = REMOTE_TIMEOUTS.forwardHop.ms;
export const TOKEN_COMMAND_TIMEOUT_MS: number = REMOTE_TIMEOUTS.tokenCommand.ms;
