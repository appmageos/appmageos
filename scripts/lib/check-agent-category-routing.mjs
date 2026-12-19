// The top-level os-cfg categories, from the catalogue's os-cfg commands (sources.cli, generated
// from os-cfg's own command tree; most commands are defined in server/ai/commands/cli/, not in
// os-cfg.js, so the source text is not the list).
export const topLevelCommandNames = cli => new Set(
  (cli?.commands || []).map(command => String(command.path || "").split(" ")[0]).filter(Boolean)
);

export function unroutedAgentCategories(cli, topics) {
  const routed = new Set((topics || []).flatMap(topic => Array.isArray(topic.osCfg) ? topic.osCfg : []));
  return [...topLevelCommandNames(cli)].filter(category => !routed.has(category)).sort();
}
