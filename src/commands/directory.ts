import type { DirectoryOps } from "../api/index.ts";
import type { DirectoryHost } from "../host/api.ts";

/**
 * Core directory command surface facing `server.ts`.
 *
 * Each command makes one routed call through the neutral `DirectoryHost` port;
 * caller generation authorization and local-vs-remote dispatch live in `src/host/`.
 */
export function createDirectoryOps(host: DirectoryHost): DirectoryOps {
  return {
    listAgents(caller, targetHost) {
      return host.listAgents(caller, targetHost);
    },

    getAgent(caller, agentId, targetHost) {
      return host.getAgent(caller, agentId, targetHost);
    },

    probeAgent(caller, agentId, targetHost) {
      return host.probeAgent(caller, agentId, targetHost);
    },

    listHosts(caller) {
      return host.listHosts(caller);
    },
  };
}
