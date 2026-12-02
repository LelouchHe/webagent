// The menu's one-line agent hint.
//
// Agents are a small closed set with short, typeable ids; paths are an open set
// that must be completed. So the menus never offer agent rows — they end with
// one non-selectable line that names the configured agents and shows the
// coordinate syntax once. It only explains how to type; it never ranks or
// annotates availability (whether an agent starts is decided when it is used).

import { parseCoordinate } from "./create-command.ts";
import type { Candidate } from "./slash-tree.ts";

/**
 * The hint row for a raw argument field, or null when there is nothing to
 * explain: fewer than two configured agents (a single-agent menu stays
 * byte-for-byte as it was), or a field that already is a coordinate (`id:` has
 * been typed, so the syntax is in use).
 */
export function agentHintRow(
  rawRemainder: string,
  ids: readonly string[],
  baselineAgentId: string | null,
  hosts: readonly string[] = [],
): Candidate | null {
  const coord = parseCoordinate(rawRemainder, ids, hosts);
  if (coord.host !== null || coord.agentId !== null) return null;

  const hasAgents = ids.length >= 2;
  const hasHosts = hosts.length > 0;
  if (!hasAgents && !hasHosts) return null;

  const ordered = [
    ...ids.filter((id) => id !== baselineAgentId),
    ...ids.filter((id) => id === baselineAgentId),
  ];
  let primary: string;
  if (hasAgents && hasHosts) {
    primary = `agents: ${ordered.join(", ")} · hosts: ${hosts.join(", ")} · type "${ordered[0]}:" or "@${hosts[0]}:"`;
  } else if (hasAgents) {
    primary = `agents: ${ordered.join(", ")} · type "${ordered[0]}:"`;
  } else {
    primary = `hosts: ${hosts.join(", ")} · type "@${hosts[0]}:"`;
  }
  return {
    spec: { primary },
    // A placeholder: not selectable, unchanged on hover, italic and dim.
    prefix: "",
    kind: "placeholder",
  };
}
