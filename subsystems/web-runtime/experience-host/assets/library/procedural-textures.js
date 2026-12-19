// Reusable library helper: "library/procedural-textures".
//
// PURPOSE: procedural canvas textures for space scenes -- planet surfaces (sun, mercury, venus, earth,
// mars, jupiter, saturn) and a starfield dome texture. These are ILLUSTRATIVE stand-ins (mark entities
// that use them with entity.setFidelity("illustrative", ...)); a real downloaded texture should replace
// them where one exists.
//
// USAGE: const tex = (await ctx.loadModule("library/procedural-textures")).definition.create(ctx);
//        material.diffuseTexture = tex.planet("earth");   // also: sun, mercury, venus, mars, jupiter, saturn
//        material.emissiveTexture = tex.starfield({ seed: 101, stars: 2400 });
//        tex.kinds  -> list of planet kinds
AppMageExperience.defineModule({
  id: "library/procedural-textures",

  create(ctx) {
    const { DynamicTexture } = ctx.babylon;
      const rng = (seed) => () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
      const paint = (name, w, h, draw) => {
        const tex = new DynamicTexture(name, { width: w, height: h }, ctx.scene, true);
        const g = tex.getContext();
        draw(g, w, h);
        tex.update();
        return tex;
      };
      const blob = (g, x, y, r, color) => { g.fillStyle = color; g.beginPath(); g.ellipse(x, y, r, r * 0.7, 0, 0, Math.PI * 2); g.fill(); };
      const bands = (g, w, h, colors, rnd) => {
        const n = 26;
        for (let i = 0; i < n; i++) {
          g.fillStyle = colors[Math.floor(rnd() * colors.length)];
          g.globalAlpha = 0.55 + rnd() * 0.45;
          g.fillRect(0, (i / n) * h, w, h / n + 2);
        }
        g.globalAlpha = 0.18;
        for (let i = 0; i < 160; i++) { g.fillStyle = rnd() > 0.5 ? "#fff" : "#000"; g.fillRect(rnd() * w, rnd() * h, 40 + rnd() * 120, 1 + rnd() * 3); }
        g.globalAlpha = 1;
      };
      const craters = (g, w, h, rnd, count, dark) => {
        for (let i = 0; i < count; i++) {
          const x = rnd() * w, y = rnd() * h, r = 3 + rnd() * rnd() * 26;
          g.fillStyle = dark; g.globalAlpha = 0.5; g.beginPath(); g.arc(x, y, r, 0, Math.PI * 2); g.fill();
          g.strokeStyle = "#ffffff"; g.globalAlpha = 0.16; g.lineWidth = 1.5; g.stroke();
        }
        g.globalAlpha = 1;
      };
      const painters = {
        sun: (g, w, h) => {
          const r = rng(11); g.fillStyle = "#ff9d1c"; g.fillRect(0, 0, w, h);
          for (let i = 0; i < 900; i++) blob(g, r() * w, r() * h, 6 + r() * 22, r() > 0.45 ? "rgba(255,220,90,0.35)" : "rgba(200,70,0,0.30)");
        },
        mercury: (g, w, h) => { const r = rng(21); g.fillStyle = "#8d8a86"; g.fillRect(0, 0, w, h); craters(g, w, h, r, 220, "#4a4845"); },
        venus: (g, w, h) => {
          const r = rng(31); g.fillStyle = "#e3c27a"; g.fillRect(0, 0, w, h);
          g.globalAlpha = 0.22; for (let i = 0; i < 140; i++) { g.strokeStyle = r() > 0.5 ? "#fff3cf" : "#b98a3c"; g.lineWidth = 3 + r() * 9; g.beginPath(); const y = r() * h; g.moveTo(0, y); g.bezierCurveTo(w * 0.3, y + (r() - 0.5) * 70, w * 0.6, y + (r() - 0.5) * 70, w, y + (r() - 0.5) * 40); g.stroke(); }
          g.globalAlpha = 1;
        },
        earth: (g, w, h) => {
          const r = rng(41);
          const sea = g.createLinearGradient(0, 0, 0, h); sea.addColorStop(0, "#1b4f8f"); sea.addColorStop(0.5, "#1f6fb8"); sea.addColorStop(1, "#1b4f8f");
          g.fillStyle = sea; g.fillRect(0, 0, w, h);
          for (let c = 0; c < 9; c++) { const cx = r() * w, cy = h * (0.25 + r() * 0.5); for (let i = 0; i < 70; i++) blob(g, cx + (r() - 0.5) * w * 0.16, cy + (r() - 0.5) * h * 0.2, 6 + r() * 20, r() > 0.35 ? "#3f8a3a" : "#a18a52"); }
          g.fillStyle = "#f2f6fa"; g.fillRect(0, 0, w, h * 0.07); g.fillRect(0, h * 0.93, w, h * 0.07);
          g.globalAlpha = 0.45; for (let i = 0; i < 90; i++) { g.strokeStyle = "#fff"; g.lineWidth = 2 + r() * 6; g.beginPath(); const y = r() * h, x = r() * w; g.moveTo(x, y); g.bezierCurveTo(x + 40, y - 12, x + 90, y + 14, x + 150, y); g.stroke(); }
          g.globalAlpha = 1;
        },
        mars: (g, w, h) => {
          const r = rng(51); g.fillStyle = "#b5532e"; g.fillRect(0, 0, w, h);
          for (let i = 0; i < 60; i++) blob(g, r() * w, h * (0.3 + r() * 0.4), 14 + r() * 40, r() > 0.5 ? "rgba(90,40,25,0.45)" : "rgba(220,140,90,0.35)");
          craters(g, w, h, r, 120, "#5a2412"); g.fillStyle = "#f4f1ec"; g.fillRect(0, 0, w, h * 0.05); g.fillRect(0, h * 0.95, w, h * 0.05);
        },
        jupiter: (g, w, h) => {
          const r = rng(61); bands(g, w, h, ["#d9b48a", "#b98a5e", "#efe0c8", "#a8683c", "#cfa27a"], r);
          g.fillStyle = "#b5472b"; g.beginPath(); g.ellipse(w * 0.62, h * 0.62, 46, 24, 0, 0, Math.PI * 2); g.fill();
          g.strokeStyle = "rgba(255,230,200,0.5)"; g.lineWidth = 3; g.stroke();
        },
        saturn: (g, w, h) => { const r = rng(71); bands(g, w, h, ["#e6d3a0", "#d3b97a", "#f0e4bd", "#c4a566"], r); },
      };

    return {
      kinds: Object.keys(painters),
      planet: (kind, w = 1024, h = 512) => {
        if (!painters[kind]) throw new Error(`Unknown procedural planet kind "${kind}"`);
        return paint(`${kind}Tex`, w, h, painters[kind]);
      },
      starfield: ({ seed = 101, stars = 2400, w = 2048, h = 1024 } = {}) => {
        const sr = rng(seed);
        return paint("starsTex", w, h, (g) => {
          g.fillStyle = "#02030a"; g.fillRect(0, 0, w, h);
          for (let i = 0; i < stars; i++) {
            const mag = sr(), band = i % 3 === 0;
            const x = sr() * w, y = band ? h * (0.5 + Math.sin(x / w * Math.PI * 2) * 0.22 + (sr() - 0.5) * 0.14) : sr() * h;
            const size = mag > 0.985 ? 2.4 : mag > 0.9 ? 1.5 : 0.9;
            g.globalAlpha = band ? 0.35 + sr() * 0.4 : 0.4 + mag * 0.6;
            g.fillStyle = sr() > 0.8 ? "#bcd3ff" : sr() > 0.7 ? "#ffe2b0" : "#ffffff";
            g.fillRect(x, y, size, size);
          }
          g.globalAlpha = 1;
        });
      },
    };
  },

  dispose() {},
});
