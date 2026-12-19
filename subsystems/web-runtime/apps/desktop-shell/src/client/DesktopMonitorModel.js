export const MONITOR_WIDGETS = [
  { id: "cpu", labelKey: "CPU Utilization", icon: "bi-cpu", showApplet: true, showGraph: true },
  { id: "memory", labelKey: "Memory & Swap", icon: "bi-memory", showApplet: true, showGraph: true },
  { id: "load", labelKey: "System Load Avg", icon: "bi-speedometer2", showApplet: true, showGraph: true },
  { id: "pressure", labelKey: "PSI Resource Pressure", icon: "bi-graph-up-arrow", showApplet: false, showGraph: false },
  { id: "disk", labelKey: "Disk I/O Rate", icon: "bi-hdd", showApplet: false, showGraph: true },
  { id: "network", labelKey: "Network Throughput", icon: "bi-arrow-down-up", showApplet: false, showGraph: true }
];

export function monitorPreferences(value, { translate = key => key, appletDefaults = ["cpu", "memory", "load"] } = {}) {
  const data = value && typeof value === "object" && !Array.isArray(value) ? value : {};
  const definitions = new Map(MONITOR_WIDGETS.map(item => [item.id, item]));
  const saved = new Map();
  for (const item of (Array.isArray(data.widgets) ? data.widgets.slice(0, 64) : [])) {
    if (item && definitions.has(item.id) && !saved.has(item.id)) saved.set(item.id, item);
  }
  const legacyMetrics = [...new Set((Array.isArray(data.metrics) ? data.metrics.slice(0, 64) : []).filter(id => definitions.has(id)))];
  const order = [...saved.keys(), ...(!saved.size ? legacyMetrics : []), ...definitions.keys()].filter((id, index, ids) => ids.indexOf(id) === index);
  const widgets = order.map(id => {
    const definition = definitions.get(id), record = saved.get(id);
    const flag = name => typeof record?.[name] === "boolean" ? record[name] : typeof record?.enabled === "boolean" ? record.enabled
      : name === "showApplet" && !saved.size ? (legacyMetrics.length ? legacyMetrics : appletDefaults).includes(id) : definition[name];
    return { id, label: translate(definition.labelKey), icon: definition.icon, showApplet: flag("showApplet"), showGraph: flag("showGraph") };
  });
  const appletMetrics = saved.size ? widgets.filter(item => item.showApplet).map(item => item.id) : legacyMetrics.length ? legacyMetrics : [...appletDefaults];
  const graphMetrics = widgets.filter(item => item.showGraph).map(item => item.id);
  const metrics = appletMetrics.length ? appletMetrics : ["cpu"];
  return { widgets, metrics, graphMetrics: graphMetrics.length ? graphMetrics : ["cpu"], metric: metrics[0],
    intervalMs: Number.isInteger(data.intervalMs) && data.intervalMs >= 1000 && data.intervalMs <= 10000 ? data.intervalMs : 2000,
    showIcons: data.showIcons !== false };
}

export function monitorPreferenceRecord(settings) {
  return { widgets: settings.widgets.map(({ id, showApplet, showGraph }) => ({ id, showApplet, showGraph })),
    metrics: [...settings.metrics], graphMetrics: [...settings.graphMetrics], metric: settings.metric,
    intervalMs: settings.intervalMs, showIcons: settings.showIcons };
}

export function changeMonitorPreference(settings, change) {
  const candidate = structuredClone(settings);
  if (change.kind === "icons" && typeof change.enabled === "boolean") candidate.showIcons = change.enabled;
  else if (change.kind === "visibility" && ["showApplet", "showGraph"].includes(change.field) && typeof change.enabled === "boolean") {
    const matches = candidate.widgets.filter(item => item.id === change.id);
    if (matches.length !== 1) throw Object.assign(new Error("Unknown or ambiguous metric widget"), { code: "TARGET_NOT_FOUND" });
    matches[0][change.field] = change.enabled;
  } else if (change.kind === "move" && ["up", "down"].includes(change.direction)) {
    const index = candidate.widgets.findIndex(item => item.id === change.id);
    if (index < 0) throw Object.assign(new Error("Unknown metric widget"), { code: "TARGET_NOT_FOUND" });
    const destination = index + (change.direction === "up" ? -1 : 1);
    if (destination < 0 || destination >= candidate.widgets.length) throw Object.assign(new Error("Widget is already at the boundary"), { code: "CONTROL_NOT_ACTIONABLE" });
    [candidate.widgets[index], candidate.widgets[destination]] = [candidate.widgets[destination], candidate.widgets[index]];
  } else throw Object.assign(new Error("Invalid monitor preference operation"), { code: "INVALID_COMMAND_INPUT" });
  return candidate;
}
