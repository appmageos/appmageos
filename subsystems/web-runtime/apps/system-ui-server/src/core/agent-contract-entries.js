// Pure projection shared by installed CLI and Assistant discovery.
export function uiContractEntries(shard) {
  const entries = (shard.batches || []).map(item => ({ id: item.id,
    description: item.description || "", contract: item }));
  for (const app of shard.static || []) {
    for (const category of ["commands", "controls", "states"]) {
      for (const item of app[category] || []) entries.push({
        id: `${app.appId}:${category}:${item.id}`,
        description: item.description || item.accessibleName || "",
        contract: { ...item, appId: app.appId, category }
      });
    }
  }
  for (const category of ["commands", "states"]) {
    for (const item of shard.shellFeatures?.[category] || []) entries.push({
      id: `shell:${category}:${item.id}`,
      description: item.description || "",
      contract: { ...item, category, surfaceCoverage: "resolve-live" }
    });
  }
  return entries.sort((a, b) => a.id.localeCompare(b.id));
}
