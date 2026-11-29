// The configured agent directory, as the server reports it on the metadata
// read face (`GET /api/v1/agents`, `POST /api/v1/tasks/bootstrap`).
//
// It answers exactly one question: which agents may a create target, and which
// one is the configured default. It carries no liveness — whether an agent can
// really start is decided when one is started (503 with the real reason), and
// nothing probes PATH at startup.
//
// The other agent set in this client is different and must not be merged: the
// agents of visible tasks (`task-topology.ts`) carry the parent binding a
// task's own coordinate is compared against, and the list-row baseline.

export interface AgentInfo {
  name: string;
  version: string;
}

export interface AgentDirectory {
  /** Configured agent ids, in configuration order. */
  ids: string[];
  defaultAgentId: string | null;
  defaultAgentInfo: AgentInfo | null;
}

const EMPTY: AgentDirectory = {
  ids: [],
  defaultAgentId: null,
  defaultAgentInfo: null,
};

let directory: AgentDirectory = EMPTY;

function isEntry(value: unknown): value is { id: string; info?: unknown } {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { id?: unknown }).id === "string"
  );
}

function parseAgentInfo(value: unknown): AgentInfo | null {
  if (typeof value !== "object" || value === null) return null;
  const candidate = value as { name?: unknown; version?: unknown };
  if (
    typeof candidate.name !== "string" ||
    typeof candidate.version !== "string"
  ) {
    return null;
  }
  return { name: candidate.name, version: candidate.version };
}

/**
 * Install the directory from a metadata response. Unknown shapes are ignored
 * rather than half-installed: a client without a directory simply never reads
 * a colon as a coordinate, which is the safe degradation.
 */
export function installAgentDirectory(
  agents: unknown,
  defaultAgent: unknown,
): void {
  if (!Array.isArray(agents)) return;
  const ids: string[] = [];
  const infoById = new Map<string, AgentInfo | null>();
  const seen = new Set<string>();
  for (const raw of agents) {
    if (!isEntry(raw)) continue;
    if (seen.has(raw.id)) continue;
    seen.add(raw.id);
    ids.push(raw.id);
    if ("info" in raw) {
      infoById.set(raw.id, parseAgentInfo(raw.info));
    }
  }
  const defaultAgentId =
    typeof defaultAgent === "string" && defaultAgent.length > 0
      ? defaultAgent
      : null;
  directory = {
    ids,
    defaultAgentId,
    defaultAgentInfo:
      defaultAgentId !== null ? (infoById.get(defaultAgentId) ?? null) : null,
  };
}

export function getAgentDirectory(): AgentDirectory {
  return directory;
}

export function getDefaultAgentInfo(): AgentInfo | null {
  return directory.defaultAgentInfo;
}

/** Configured ids in configuration order (the shape a parse takes). */
export function configuredAgentIds(): string[] {
  return directory.ids;
}

export function isConfiguredAgent(id: string): boolean {
  return directory.ids.includes(id);
}

export function getDefaultAgentId(): string | null {
  return directory.defaultAgentId;
}

export function resetAgentDirectoryForTest(): void {
  directory = EMPTY;
}
