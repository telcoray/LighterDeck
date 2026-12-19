"use strict";
// Drawings on the charts, in Advanced mode (app.js chartMode): trend lines, horizontal and vertical lines,
// rectangles, Fibonacci retracements and a ruler that measures and goes away. They belong to the market
// (ETH, or a spread like ETH/BTC), not to a chart or a timeframe: each point is a time and a price, so a line
// drawn on 1h lands in the same place on 15m. Kept in this browser (localStorage "drawings").
//
// One ChartDrawings per chart panel: a series primitive paints them over the candles, and the mouse places,
// picks and moves them on the candles' pane. A tool picked in the drawing bar works on whichever chart is
// clicked next, for one drawing.

const DRAW_TOOLS = [
  ["trend", "Linea di tendenza", '<path d="M2.5 11.5l9-9"/><circle cx="2.5" cy="11.5" r="1.3"/><circle cx="11.5" cy="2.5" r="1.3"/>'],
  ["hline", "Linea orizzontale", '<path d="M1 7h12"/><circle cx="7" cy="7" r="1.3"/>'],
  ["vline", "Linea verticale", '<path d="M7 1v12"/><circle cx="7" cy="7" r="1.3"/>'],
  ["rect", "Rettangolo", '<rect x="2" y="3.5" width="10" height="7" rx=".5"/>'],
  ["fib", "Ritracciamento di Fibonacci", '<path d="M1.5 2.5h11M1.5 5.5h11M1.5 8h11M1.5 11.5h11"/>'],
  ["ruler", "Misura", '<path d="M1.5 9.5l8-8 3 3-8 8z"/><path d="M4 7l1.5 1.5M6 5l1 1M8 3l1.5 1.5"/>'],
];
const FIB_LEVELS = [0, 0.236, 0.382, 0.5, 0.618, 0.786, 1];
const DRAW_MAX = 200; // per market

let drawTool = null; // the tool picked in the bar, until its drawing is done (Esc puts it down)
// read on first use: app.js (load, store) comes after this file
let drawingStoreCache = null;
const drawingStore = () => (drawingStoreCache ||= (() => { const v = load("drawings", {}); return v && typeof v === "object" && !Array.isArray(v) ? v : {}; })());
const drawingsOf = (sym) => drawingStore()[sym] || [];

function saveDrawings(sym, list) {
  const all = drawingStore();
  if (list.length) all[sym] = list.slice(-DRAW_MAX); else delete all[sym];
  store("drawings", all);
  panels.forEach((p) => p.drawings && p.cfg.symbol === sym && p.drawings.refresh());
}

function setDrawTool(tool) {
  drawTool = tool && tool !== drawTool ? tool : null;
  panels.forEach((p) => p.drawings && p.drawings.cancel());
  renderDrawBar();
}

let xhPopOpen = false;
function renderDrawBar() {
  const bar = $("#drawBar");
  if (!bar) return;
  const p = activePanel(), sym = p ? p.cfg.symbol : "", n = drawingsOf(sym).length;
  // with a drawing selected the bin takes that one away; with none, all of the market's (after a second click)
  const one = !!(p && p.drawings && p.drawings.sel && p.adv());
  const title = one ? t("Togli il disegno selezionato (Canc)") : n ? t("Togli tutti i disegni di {sym} ({n}). Per toglierne uno, selezionalo prima", { sym: esc(sym), n }) : t("Nessun disegno su questo mercato");
  const mode = (typeof crosshairCfg !== "undefined" && crosshairCfg.mode) || "normal";
  const lastMode = (typeof crosshairCfg !== "undefined" && crosshairCfg.last) || (mode === "magnet" ? "magnet" : "normal");
  const sync = typeof crosshairCfg !== "undefined" ? !!crosshairCfg.sync : true;
  const xhActive = !drawTool && mode !== "off";
  const xhOpts = [["normal", t("Normale")], ["magnet", "Magnet"]]
    .map(([v, lbl]) => {
      const on = (mode === "off" ? lastMode : mode) === v;
      return `<button type="button" class="db-xh-opt${on ? " on" : ""}" data-xh="${v}"><span>${lbl}</span>${on ? "<b>✓</b>" : ""}</button>`;
    }).join("");
  const xhHtml = `<div class="db-xh-wrap">`
    + `<button type="button" data-xh-toggle class="db-xh${xhActive ? " active" : ""}" title="${t("Crosshair")}" aria-label="${t("Crosshair")}" aria-pressed="${xhActive}">`
    + `<svg viewBox="0 0 14 14" aria-hidden="true"><path d="M7 1.5v3.2M7 9.3v3.2M1.5 7h3.2M9.3 7h3.2"/><circle cx="7" cy="7" r="1"/></svg></button>`
    + `<button type="button" data-xh-menu class="db-xh-arr${xhPopOpen ? " open" : ""}" title="${t("Crosshair")}" aria-label="${t("Crosshair")}" aria-expanded="${xhPopOpen}">`
    + `<svg viewBox="0 0 10 6" aria-hidden="true"><path d="M2 1.5l3 3 3-3"/></svg></button>`
    + `<div class="db-xh-pop${xhPopOpen ? "" : " hidden"}" id="xhPop" role="menu">${xhOpts}`
    + `<span class="db-xh-sep"></span>`
    + `<label class="db-xh-sync"><input type="checkbox" data-xhsync ${sync ? "checked" : ""}><span>${t("Sincronizza tra grafici")}</span></label>`
    + `</div></div><span class="db-sep"></span>`;
  bar.innerHTML = xhHtml
    + DRAW_TOOLS.map(([k, name, icon]) => `<button type="button" data-tool="${k}" class="${drawTool === k ? "active" : ""}" title="${t(name)}" aria-label="${t(name)}" aria-pressed="${drawTool === k}"><svg viewBox="0 0 14 14" aria-hidden="true">${icon}</svg></button>`).join("")
    + `<span class="db-sep"></span><button type="button" data-clear class="${one ? "one" : ""}" ${n ? "" : "disabled"} title="${title}" aria-label="${one ? t("Togli il disegno selezionato (Canc)") : t("Togli tutti i disegni")}"><svg viewBox="0 0 14 14" aria-hidden="true"><path d="M2.5 4h9M5.5 4V2.5h3V4M3.5 4l.7 8h5.6l.7-8"/></svg></button>`;
}

function wireDrawBar() {
  const bar = $("#drawBar");
  bar.onclick = (e) => {
    const xhToggle = e.target.closest("[data-xh-toggle]");
    if (xhToggle) {
      e.stopPropagation();
      xhPopOpen = false;
      if (drawTool) {
        setDrawTool(null);
        if (crosshairCfg.mode === "off") {
          crosshairCfg.mode = crosshairCfg.last || "normal";
          store("crosshair", crosshairCfg);
          applyCrosshair();
        }
      } else {
        if (crosshairCfg.mode === "off") {
          crosshairCfg.mode = crosshairCfg.last || "normal";
        } else {
          crosshairCfg.last = crosshairCfg.mode;
          crosshairCfg.mode = "off";
        }
        store("crosshair", crosshairCfg);
        applyCrosshair();
      }
      renderDrawBar();
      return;
    }
    const xhMenu = e.target.closest("[data-xh-menu]");
    if (xhMenu) {
      e.stopPropagation();
      xhPopOpen = !xhPopOpen;
      renderDrawBar();
      return;
    }
    const xhOpt = e.target.closest("[data-xh]");
    if (xhOpt) {
      e.stopPropagation();
      crosshairCfg.mode = xhOpt.dataset.xh;
      crosshairCfg.last = xhOpt.dataset.xh;
      store("crosshair", crosshairCfg);
      applyCrosshair();
      renderDrawBar();
      return;
    }
    if (e.target.closest("#xhPop")) { e.stopPropagation(); return; }
    xhPopOpen = false;
    const tool = e.target.closest("[data-tool]");
    if (tool) return setDrawTool(tool.dataset.tool);
    const clear = e.target.closest("[data-clear]");
    if (!clear || clear.disabled) return;
    const p = activePanel(), sym = p.cfg.symbol;
    if (p.drawings && p.drawings.removeSelected()) return; // the selected one only
    // the first click asks, the second (within 3 s) removes them all
    if (!clear.classList.contains("armed")) {
      clear.classList.add("armed");
      clear.title = t("Clicca di nuovo per togliere i disegni di {sym}", { sym });
      setTimeout(() => { clear.classList.remove("armed"); renderDrawBar(); }, 3000);
      return;
    }
    saveDrawings(sym, []);
    renderDrawBar();
  };
  bar.addEventListener("change", (e) => {
    const s = e.target.closest("input[data-xhsync]");
    if (!s) return;
    crosshairCfg.sync = s.checked;
    store("crosshair", crosshairCfg);
    applyCrosshair();
  });
  document.addEventListener("click", (e) => {
    if (xhPopOpen && !e.target.closest(".db-xh-wrap")) { xhPopOpen = false; renderDrawBar(); }
  });
  document.addEventListener("keydown", (e) => {
    if (e.target.closest && e.target.closest("input, textarea, select, [contenteditable]")) return;
    if (e.key === "Escape") {
      if (xhPopOpen) { xhPopOpen = false; renderDrawBar(); }
      if (drawTool) setDrawTool(null);
      panels.forEach((p) => p.drawings && p.drawings.cancel(true));
    }
    if (e.key === "Delete" || e.key === "Backspace") {
      for (const p of panels) if (p.drawings && p.drawings.removeSelected()) e.preventDefault();
    }
  });
}

class ChartDrawings {
  constructor(panel) {
    this.p = panel;
    this._sel = null;   // id of the selected drawing (sel: the bin in the drawing bar follows it)
    this.draft = null;  // the one being placed: { type, a, b }
    this.ruler = null;  // the last measure, until the next click
    this.drag = null;
    const renderer = { draw: (target) => this.paint(target) };
    this.view = { renderer: () => renderer, zOrder: () => "top" };
    panel.series.attachPrimitive(this);
    this.wire();
  }

  // ---------- the primitive ----------
  attached(param) { this.requestUpdate = param.requestUpdate; }
  detached() { this.requestUpdate = null; }
  updateAllViews() {}
  paneViews() { return this.p.marks() ? [this.view] : []; } // drawn on a phone too; changed only in Advanced
  update() { if (this.requestUpdate) this.requestUpdate(); }

  get sel() { return this._sel; }
  set sel(id) { if (id === this._sel) return; this._sel = id; renderDrawBar(); }
  get sym() { return this.p.cfg.symbol; }
  list() { return drawingsOf(this.sym); }
  // a market changed under the chart, or the drawings changed: what isn't there any more isn't selected
  refresh() {
    if (this.sel && !this.list().some((d) => d.id === this.sel)) this.sel = null;
    this.update();
  }
  cancel(all = false) {
    this.draft = null;
    if (all) { this.ruler = null; this.sel = null; }
    this.update();
  }
  removeSelected() {
    if (!this.sel || !this.p.adv()) return false;
    saveDrawings(this.sym, this.list().filter((d) => d.id !== this.sel));
    this.sel = null;
    renderDrawBar();
    return true;
  }

  // ---------- time and price <-> the pane ----------
  bars() { return [...this.p.data.values()]; }
  step(bars) { return TF_SECS[this.p.cfg.tf] || (bars.length > 1 ? bars[bars.length - 1].time - bars[bars.length - 2].time : 60); }
  // a time as a bar index, in between bars when it falls between them, and past either end at the timeframe's pace
  logicalOf(time, bars) {
    const n = bars.length;
    if (!n) return null;
    const step = this.step(bars);
    if (time >= bars[n - 1].time) return n - 1 + (time - bars[n - 1].time) / step;
    if (time <= bars[0].time) return (time - bars[0].time) / step;
    let lo = 0, hi = n - 1;
    while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (bars[mid].time <= time) lo = mid; else hi = mid; }
    return lo + (time - bars[lo].time) / (bars[hi].time - bars[lo].time);
  }
  // a pane position as a time, on the nearest bar (or where a bar would be, past the loaded ones)
  timeOf(logical, bars) {
    const n = bars.length, i = Math.round(logical), step = this.step(bars);
    if (i >= n - 1) return bars[n - 1].time + (i - (n - 1)) * step;
    if (i <= 0) return bars[0].time + i * step;
    return bars[i].time;
  }
  xOf(time, bars) {
    const l = this.logicalOf(time, bars);
    if (l === null) return null;
    // the chart maps whole bars only (a fraction comes back as 0): in between, interpolate
    const ts = this.p.chart.timeScale(), lo = Math.floor(l), x0 = ts.logicalToCoordinate(lo);
    if (x0 === null || l === lo) return x0;
    const x1 = ts.logicalToCoordinate(lo + 1);
    return x1 === null ? null : x0 + (x1 - x0) * (l - lo);
  }
  xy(pt, bars) {
    const x = this.xOf(pt.t, bars), y = this.p.series.priceToCoordinate(pt.p);
    return x === null || y === null ? null : { x, y };
  }
  pointAt(x, y, bars = this.bars()) {
    if (!bars.length) return null;
    const l = this.p.chart.timeScale().coordinateToLogical(x), p = this.p.series.coordinateToPrice(y);
    return l === null || p === null ? null : { t: this.timeOf(l, bars), p };
  }
  // the pointer on the candles' pane, left of the price scale; null elsewhere (indicator panes, the scales)
  local(e) {
    const r = $(".chart", this.p.el).getBoundingClientRect(), x = e.clientX - r.left, y = e.clientY - r.top;
    const panes = this.p.chart.panes(), h = panes.length ? panes[0].getHeight() : r.height;
    return x >= 0 && y >= 0 && y < h && x < this.p.chart.timeScale().width() ? { x, y } : null;
  }

  // ---------- painting ----------
  paint(target) {
    const list = this.list(), extra = [this.draft, this.ruler].filter(Boolean);
    if (!list.length && !extra.length) return;
    const bars = this.bars();
    if (!bars.length) return;
    target.useMediaCoordinateSpace(({ context: c, mediaSize: size }) => {
      const m = this.p.market || { price_decimals: this.p.pairDec || 6 };
      for (const d of [...list, ...extra]) this.paintOne(c, size, d, bars, m, d.id && d.id === this.sel);
    });
  }

  paintOne(c, size, d, bars, m, selected) {
    const color = d.type === "ruler" ? null : cssVar("--blue");
    const a = this.xy(d.a, bars), b = d.b ? this.xy(d.b, bars) : null;
    c.save();
    c.lineWidth = selected ? 2 : 1.25;
    c.strokeStyle = color;
    c.font = "10.5px JetBrains Mono, monospace";
    const label = (text, x, y, align = "left", base = "bottom") => {
      c.textAlign = align;
      c.textBaseline = base;
      c.fillStyle = color || cssVar("--text");
      c.fillText(text, x, y);
    };
    const handles = (...pts) => {
      if (!selected) return;
      c.fillStyle = cssVar("--bg");
      for (const q of pts.filter(Boolean)) { c.beginPath(); c.arc(q.x, q.y, 4, 0, Math.PI * 2); c.fill(); c.stroke(); }
    };
    if (d.type === "hline") {
      const y = this.p.series.priceToCoordinate(d.a.p);
      if (y !== null) {
        c.beginPath(); c.moveTo(0, y); c.lineTo(size.width, y); c.stroke();
        label(fp(d.a.p, m), size.width - 4, y - 3, "right");
        if (selected && a) handles({ x: a.x, y });
      }
    } else if (d.type === "vline") {
      const x = this.xOf(d.a.t, bars);
      if (x !== null) { c.beginPath(); c.moveTo(x, 0); c.lineTo(x, size.height); c.stroke(); handles(a); }
    } else if (a && b) {
      if (d.type === "trend") {
        c.beginPath(); c.moveTo(a.x, a.y); c.lineTo(b.x, b.y); c.stroke();
      } else if (d.type === "rect") {
        c.fillStyle = color + "1f";
        c.fillRect(Math.min(a.x, b.x), Math.min(a.y, b.y), Math.abs(b.x - a.x), Math.abs(b.y - a.y));
        c.strokeRect(Math.min(a.x, b.x), Math.min(a.y, b.y), Math.abs(b.x - a.x), Math.abs(b.y - a.y));
      } else if (d.type === "fib") {
        // 0 at the end of the move (b), 1 at its start (a): the levels a pullback stops at, as the platforms draw them
        const x0 = Math.min(a.x, b.x), x1 = Math.max(a.x, b.x);
        c.setLineDash([4, 3]); c.globalAlpha = 0.6;
        c.beginPath(); c.moveTo(a.x, a.y); c.lineTo(b.x, b.y); c.stroke();
        c.setLineDash([]); c.globalAlpha = 1;
        for (const lv of FIB_LEVELS) {
          const price = d.b.p + (d.a.p - d.b.p) * lv, y = this.p.series.priceToCoordinate(price);
          if (y === null) continue;
          c.globalAlpha = lv === 0 || lv === 1 ? 1 : 0.75;
          c.beginPath(); c.moveTo(x0, y); c.lineTo(x1, y); c.stroke();
          label(`${lv} (${fp(price, m)})`, x0 + 3, y - 2);
        }
        c.globalAlpha = 1;
      } else if (d.type === "ruler") {
        const up = d.b.p >= d.a.p, col = up ? C.green : C.red;
        c.fillStyle = col + "26"; c.strokeStyle = col;
        c.fillRect(Math.min(a.x, b.x), Math.min(a.y, b.y), Math.abs(b.x - a.x), Math.abs(b.y - a.y));
        c.beginPath(); c.moveTo(a.x, a.y); c.lineTo(b.x, b.y); c.stroke();
        const diff = d.b.p - d.a.p, pct = d.a.p ? (diff / d.a.p) * 100 : 0;
        const nBars = Math.round(this.logicalOf(d.b.t, bars) - this.logicalOf(d.a.t, bars));
        const text = `${diff >= 0 ? "+" : "−"}${fp(Math.abs(diff), m)} (${fpct(pct)}) · ${nBars} ${t("barre")} · ${rulerSpan(Math.abs(d.b.t - d.a.t))}`;
        const w = c.measureText(text).width + 12, bx = Math.min(Math.max(4, b.x - w / 2), size.width - w - 4);
        const by = up ? Math.max(4, Math.min(a.y, b.y) - 24) : Math.min(size.height - 24, Math.max(a.y, b.y) + 6);
        c.fillStyle = col; c.fillRect(bx, by, w, 18);
        c.fillStyle = "#fff"; c.textAlign = "left"; c.textBaseline = "middle"; c.fillText(text, bx + 6, by + 9);
      }
      if (d.type !== "ruler") handles(a, b);
    }
    c.restore();
  }

  // ---------- picking ----------
  // the drawing under the pointer and the point of it being grabbed: "a", "b" or null (the whole drawing)
  hit(x, y) {
    const bars = this.bars();
    if (!bars.length) return null;
    const segDist = (p, q) => {
      const dx = q.x - p.x, dy = q.y - p.y, len = dx * dx + dy * dy;
      const k = len ? Math.max(0, Math.min(1, ((x - p.x) * dx + (y - p.y) * dy) / len)) : 0;
      return Math.hypot(x - (p.x + k * dx), y - (p.y + k * dy));
    };
    const list = this.list();
    for (let i = list.length - 1; i >= 0; i--) { // the last drawn is on top
      const d = list[i], a = this.xy(d.a, bars), b = d.b ? this.xy(d.b, bars) : null;
      for (const [k, q] of [["a", a], ["b", b]]) if (q && d.type !== "hline" && d.type !== "vline" && Math.hypot(q.x - x, q.y - y) <= 7) return { d, handle: k };
      if (d.type === "hline") { const ly = this.p.series.priceToCoordinate(d.a.p); if (ly !== null && Math.abs(ly - y) <= 5) return { d, handle: null }; continue; }
      if (d.type === "vline") { const lx = this.xOf(d.a.t, bars); if (lx !== null && Math.abs(lx - x) <= 5) return { d, handle: null }; continue; }
      if (!a || !b) continue;
      if (d.type === "trend" && segDist(a, b) <= 5) return { d, handle: null };
      const inBox = x >= Math.min(a.x, b.x) - 4 && x <= Math.max(a.x, b.x) + 4 && y >= Math.min(a.y, b.y) - 4 && y <= Math.max(a.y, b.y) + 4;
      if ((d.type === "rect" || d.type === "fib") && inBox) return { d, handle: null };
    }
    return null;
  }

  menuItems(x, y) {
    if (!this.p.adv()) return [];
    const h = this.hit(x, y);
    if (!h) return [];
    return [{ line: true, cls: "danger", label: t("Togli il disegno"), run: () => { this.sel = h.d.id; this.removeSelected(); } }];
  }

  // ---------- the mouse ----------
  wire() {
    const box = $(".chart", this.p.el);
    const finish = () => {
      const d = this.draft;
      this.draft = null;
      if (!d) return;
      if (d.type === "ruler") { this.ruler = d; this.update(); setDrawTool(null); return; }
      const list = this.list();
      const made = { id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6), type: d.type, a: d.a, ...(d.b ? { b: d.b } : {}) };
      this.sel = made.id;
      drawTool = null;
      saveDrawings(this.sym, [...list, made]);
      renderDrawBar();
    };
    // capture phase, ahead of the order lines' drag: a press that places or grabs a drawing never pans the chart
    box.addEventListener("mousedown", (e) => {
      if (e.button !== 0 || !this.p.adv()) return;
      const at = this.local(e);
      if (!at) return;
      const bars = this.bars();
      if (this.draft) { // the second click of click-click
        const pt = this.pointAt(at.x, at.y, bars);
        if (pt) this.draft.b = pt;
        e.preventDefault(); e.stopImmediatePropagation();
        finish();
        return;
      }
      if (this.ruler) { this.ruler = null; this.update(); }
      if (drawTool) {
        const pt = this.pointAt(at.x, at.y, bars);
        if (!pt) return;
        e.preventDefault(); e.stopImmediatePropagation();
        setActive(this.p.idx);
        this.draft = { type: drawTool, a: pt, ...(drawTool === "hline" || drawTool === "vline" ? {} : { b: { ...pt } }) };
        if (!this.draft.b) return finish();
        this.down = { x: at.x, y: at.y };
        this.update();
        return;
      }
      const h = this.hit(at.x, at.y);
      if (!h) { if (this.sel) { this.sel = null; this.update(); } return; }
      e.preventDefault(); e.stopImmediatePropagation();
      setActive(this.p.idx);
      this.sel = h.d.id;
      const start = this.pointAt(at.x, at.y, bars);
      this.drag = { id: h.d.id, handle: h.handle, start, startL: this.p.chart.timeScale().coordinateToLogical(at.x), orig: JSON.parse(JSON.stringify(h.d)) };
      this.update();
    }, true);
    document.addEventListener("mousemove", (e) => {
      if (!this.draft && !this.drag) {
        if (this.p.adv() && e.target.closest && e.target.closest(".chart") === box) {
          const at = this.local(e), h = at && !drawTool ? this.hit(at.x, at.y) : null;
          box.classList.toggle("draw-cursor", !!drawTool && !!at);
          box.classList.toggle("draw-grab", !!h);
        }
        return;
      }
      const r = box.getBoundingClientRect(), x = e.clientX - r.left, y = e.clientY - r.top, bars = this.bars();
      if (this.draft) {
        const pt = this.pointAt(x, y, bars);
        if (pt) { this.draft.b = pt; this.update(); }
        return;
      }
      // moving: a point follows the pointer; the whole drawing moves by the bars and the price it was moved
      const list = this.list(), d = list.find((z) => z.id === this.drag.id), o = this.drag.orig;
      if (!d) return;
      const pt = this.pointAt(x, y, bars);
      if (!pt) return;
      if (this.drag.handle) d[this.drag.handle] = pt;
      else {
        const l = this.p.chart.timeScale().coordinateToLogical(x), dl = l === null || this.drag.startL === null ? 0 : Math.round(l - this.drag.startL);
        const dp = pt.p - this.drag.start.p, shift = (q) => ({ t: this.timeOf(this.logicalOf(q.t, bars) + dl, bars), p: q.p + dp });
        d.a = shift(o.a);
        if (o.b) d.b = shift(o.b);
      }
      this.drag.moved = true;
      this.update();
    });
    document.addEventListener("mouseup", (e) => {
      if (this.drag) {
        const moved = this.drag.moved;
        this.drag = null;
        if (moved) saveDrawings(this.sym, this.list());
        return;
      }
      if (!this.draft || !this.down) return;
      const r = box.getBoundingClientRect(), x = e.clientX - r.left, y = e.clientY - r.top;
      // pressed and dragged: done on release; a click: the second click ends it
      if (Math.hypot(x - this.down.x, y - this.down.y) > 4) { this.down = null; finish(); }
      else this.down = null;
    });
  }
}

// how long a ruler spans: 3d 4h, 2h 15m, 45m
function rulerSpan(s) {
  const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), mi = Math.floor((s % 3600) / 60);
  return d ? `${d}d${h ? ` ${h}h` : ""}` : h ? `${h}h${mi ? ` ${mi}m` : ""}` : `${mi}m`;
}
