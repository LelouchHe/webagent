import { parseCoordinate } from "./create-command.ts";
import type { Candidate } from "./slash-tree.ts";

/** A non-selectable syntax hint until the input names an agent or host. */
export function agentHintRow(
  rawRemainder: string,
  ids: readonly string[],
  baselineAgentId: string | null,
  hosts: readonly string[] = [],
): Candidate | null {
  const coord = parseCoordinate(rawRemainder, ids);
  if (coord.host !== null || coord.agentId !== null) return null;

  const hasAgents = ids.length >= 2;
  const hasHosts = hosts.length > 0;
  if (!hasAgents && !hasHosts) return null;

  const ordered = [
    ...ids.filter((id) => id !== baselineAgentId),
    ...ids.filter((id) => id === baselineAgentId),
  ];
  const lines: string[] = [];
  if (hasAgents) {
    lines.push(`agents: ${ordered.join(", ")} · type "${ordered[0]}:"`);
  }
  if (hasHosts) {
    lines.push(`hosts: ${hosts.join(", ")} · <agent>@${hosts[0]}:`);
  }
  return {
    spec: { primary: lines.join("\n"), multilinePrimary: true },
    prefix: "",
    kind: "placeholder",
  };
}
