import { tokenColor } from "../../appearance/AppearanceTokens.js";

function normalizedValues(values = [], pointCount = values.length) {
  const padding = Array(Math.max(0, pointCount - values.length)).fill(null);
  return [...padding, ...values.map(value => Number.isFinite(Number(value)) ? Number(value) : null)];
}

function drawChart(record, series, max) {
  const { canvas, container } = record;
  let width = record.cachedWidth;
  let height = record.cachedHeight;
  if (!width || !height) {
    width = Math.max(80, Math.floor(container.clientWidth || record.width || 200));
    height = Math.max(28, Math.floor(container.clientHeight || record.height || 64));
    record.cachedWidth = width;
    record.cachedHeight = height;
  }
  const ratio = Math.max(1, Math.min(2, window.devicePixelRatio || 1));
  const targetW = Math.round(width * ratio);
  const targetH = Math.round(height * ratio);
  if (canvas.width !== targetW || canvas.height !== targetH) {
    canvas.width = targetW;
    canvas.height = targetH;
    canvas.style.width = `${width}px`;
    canvas.style.height = `${height}px`;
  }
  const context = canvas.getContext("2d");
  if (!context) return;
  context.setTransform(ratio, 0, 0, ratio, 0, 0);
  context.clearRect(0, 0, width, height);
  // Colours from the theme tokens, resolved where the chart sits (light/dark, contrast, accent).
  const gridColor = tokenColor("var(--os-text-muted)", container, 18);
  const seriesColors = [tokenColor("var(--os-accent)", container), tokenColor("var(--os-info)", container)];
  context.strokeStyle = gridColor;
  context.lineWidth = 1;
  for (const fraction of [.25, .5, .75]) {
    const y = Math.round(height * fraction) + .5;
    context.beginPath(); context.moveTo(0, y); context.lineTo(width, y); context.stroke();
  }
  const pointCount = Math.max(1, ...series.map(item => item.values?.length || 0));
  const normalized = series.map(item => ({ ...item, values: normalizedValues(item.values, pointCount) }));
  const observedMax = Math.max(1, ...normalized.flatMap(item => item.values.filter(Number.isFinite)));
  const ceiling = Math.max(1, Number(max) || observedMax);
  normalized.forEach((item, seriesIndex) => {
    context.beginPath();
    context.strokeStyle = item.color ? (item.color.includes("var(") ? tokenColor(item.color, container) : item.color) : seriesColors[seriesIndex ? 1 : 0];
    context.lineWidth = item.width || 2;
    context.lineJoin = "round";
    context.lineCap = "round";
    context.setLineDash(item.dash || []);
    let started = false;
    item.values.forEach((value, index) => {
      if (!Number.isFinite(value)) { started = false; return; }
      const x = pointCount <= 1 ? width : index / (pointCount - 1) * width;
      const y = Math.max(1, Math.min(height - 1, height - value / ceiling * (height - 2)));
      if (!started) { context.moveTo(x, y); started = true; }
      else context.lineTo(x, y);
    });
    context.stroke();
  });
  context.setLineDash([]);
}

export async function updateTelemetryChart(owner, key, container, series, { max = null, height = 64 } = {}) {
  if (!container || !series?.length) return;
  owner.telemetryCharts ||= new Map();
  let record = owner.telemetryCharts.get(key);
  if (!record || record.container !== container) {
    record?.ro?.disconnect();
    record?.canvas?.remove();
    const canvas = document.createElement("canvas");
    canvas.className = "appmage-telemetry-canvas";
    canvas.setAttribute("aria-hidden", "true");
    container.replaceChildren(canvas);
    record = { canvas, container, height, cachedWidth: 0, cachedHeight: 0, ro: null };
    if (typeof ResizeObserver !== "undefined") {
      record.ro = new ResizeObserver(entries => {
        for (const entry of entries) {
          const cr = entry.contentRect;
          if (cr.width > 0) record.cachedWidth = Math.max(80, Math.floor(cr.width));
          if (cr.height > 0) record.cachedHeight = Math.max(28, Math.floor(cr.height));
        }
      });
      record.ro.observe(container);
    }
    owner.telemetryCharts.set(key, record);
  }
  drawChart(record, series, max);
}

export function destroyTelemetryCharts(owner) {
  for (const record of owner.telemetryCharts?.values?.() || []) {
    record.ro?.disconnect();
    record.canvas?.remove();
  }
  owner.telemetryCharts?.clear?.();
}

