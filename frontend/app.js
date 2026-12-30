"use strict";

// ================= state =================
const qs = new URLSearchParams(location.search);
if (qs.get("token")) { store("token", qs.get("token")); history.replaceState(null, "", location.pathname); }
const TOKEN = load("token", "");
// every timeframe the backend offers; 3m, 2h, 8h, 3d, 1w and 1M are merged from smaller candles
const ALL_TFS = ["1m", "3m", "5m", "15m", "30m", "1h", "2h", "4h", "8h", "12h", "1d", "3d", "1w", "1M"];
const TF_LABEL = { "1d": "1D", "3d": "3D", "1w": "1W", "1M": "1M" };
const tfLabel = (tf) => TF_LABEL[tf] || tf;
const TF_SECS = { "1m": 60, "3m": 180, "5m": 300, "15m": 900, "30m": 1800, "1h": 3600, "2h": 7200, "4h": 14400,
                  "8h": 28800, "12h": 43200, "1d": 86400, "3d": 259200, "1w": 604800, "1M": 2592000 };
// a phone has room for one row: no 30m there (it stays under More)
const DEFAULT_TFS = matchMedia("(hover: none), (max-width: 768px)").matches
  ? ["1m", "5m", "15m", "1h", "4h", "12h", "1d"]
  : ["1m", "5m", "15m", "30m", "1h", "4h", "12h", "1d"];
let shownTfs = load("tfs", DEFAULT_TFS).filter((t) => ALL_TFS.includes(t));

// The charts' times in the computer's own time zone, like the calendar (the library alone writes UTC).
// Only the labels change: the bars are still Lighter's UTC buckets, so a day's bar starts at midnight UTC.
const pad2 = (n) => String(n).padStart(2, "0");
const hhmm = (d, secs) => `${pad2(d.getHours())}:${pad2(d.getMinutes())}${secs ? ":" + pad2(d.getSeconds()) : ""}`;
function localTick(time, type) {
  if (typeof time !== "number") return null;
  const d = new Date(time * 1000);
  if (type === 0) return String(d.getFullYear());
  if (type === 1) return d.toLocaleDateString(LOCALE, { month: "short" });
  if (type === 2) return String(d.getDate());
  return hhmm(d, type === 4);
}
function localStamp(time) {
  if (typeof time !== "number") return typeof time === "string" ? time : `${time.year}-${pad2(time.month)}-${pad2(time.day)}`;
  const d = new Date(time * 1000);
  return `${d.getDate()} ${d.toLocaleDateString(LOCALE, { month: "short" })} '${String(d.getFullYear()).slice(2)}  ${hhmm(d)}`;
}
const LOCAL_TIME = { localization: { timeFormatter: localStamp }, timeScale: { tickMarkFormatter: localTick } };

// start (UTC seconds) of the bar containing ts, matching the backend's buckets
function barStart(tf, ts) {
  if (tf === "1w") { const day = Math.floor(ts / 86400); return (day - ((day + 3) % 7)) * 86400; }
  if (tf === "1M") { const d = new Date(ts * 1000); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1) / 1000; }
  const secs = TF_SECS[tf];
  return Math.floor(ts / secs) * secs;
}
function nextBarStart(tf, t) {
  if (tf === "1M") { const d = new Date(t * 1000); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1) / 1000; }
  return t + TF_SECS[tf];
}
// up and down: the theme's own green and red (read when used, so a theme change carries over)
const C = { get green() { return cssVar("--green") || "#2bd9a4"; }, get red() { return cssVar("--red") || "#f2546d"; } };

// ---------- themes: colours live in CSS variables (style.css), charts read them from there ----------
const THEMES = [ // Classic first, then alphabetical
  { id: "classic", name: "Classic", note: "i colori di Lighter" },
  { id: "ambra", name: "Ambra", note: "pro terminal look: nero, arancio e bianco" },
  { id: "champagne", name: "Champagne", note: "nero caldo, testo sabbia e oro" },
  { id: "fosforo", name: "Fosforo", note: "sfondo grafite, testo verde da terminale" },
  { id: "ghiaccio", name: "Ghiaccio", note: "blu notte, testo azzurro ghiaccio" },
  { id: "grafite", name: "Grafite", note: "il tema originale, grigi neutri" },
];
const cssVar = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

let crosshairCfg = Object.assign({ mode: "normal", last: "normal", sync: true }, load("crosshair", null) || {});
let crosshairOwner = null;
const crosshairModeNum = () => (crosshairCfg.mode === "off" ? 2 : crosshairCfg.mode === "magnet" ? 3 : 0);
function setSyncHorz(p, hide) {
  if (!!p._syncHorzOff === hide) return;
  p._syncHorzOff = hide;
  p.chart.applyOptions({ crosshair: { horzLine: { visible: !hide, labelVisible: !hide } } });
}
function applyCrosshair() {
  const mode = crosshairModeNum();
  for (const p of panels) {
    setSyncHorz(p, false);
    p.chart.applyOptions({ crosshair: { mode } });
    if (mode === 2 || !crosshairCfg.sync) {
      try { p.chart.clearCrosshairPosition(); } catch {}
    }
  }
}
function findBarAt(panel, time) {
  if (time == null || !panel.data || !panel.data.size) return null;
  const exact = panel.data.get(time);
  if (exact) return exact;
  let best = null;
  for (const [k, v] of panel.data) {
    if (k <= time && (!best || k > best.time)) best = v;
  }
  return best;
}
function syncCrosshair(src, time) {
  if (!crosshairCfg.sync || crosshairCfg.mode === "off" || panels.length < 2) return;
  const normal = crosshairCfg.mode === "normal";
  for (const p of panels) {
    if (p === src) continue;
    if (time != null) {
      const bar = findBarAt(p, time);
      if (bar) {
        const sameSym = src.cfg && p.cfg && src.cfg.symbol === p.cfg.symbol;
        const hideHorz = normal && !sameSym;
        setSyncHorz(p, hideHorz);
        const val = normal && sameSym && src.pointerPrice != null ? src.pointerPrice : (bar.close != null ? bar.close : bar.value);
        try { p.chart.setCrosshairPosition(val, bar.time, p.series); } catch {}
        p.hover = bar;
        p.renderLegend();
        continue;
      }
    }
    setSyncHorz(p, false);
    try { p.chart.clearCrosshairPosition(); } catch {}
    if (p.hover) { p.hover = null; p.renderLegend(); }
  }
}

function applyChartFont() {
  const fs = innerWidth > 860 && innerWidth <= 1160 ? 10 : 11;
  for (const p of panels) p.chart.applyOptions({ layout: { fontSize: fs } });
}
window.addEventListener("resize", applyChartFont);

function chartTheme() {
  return {
    // panes: the indicators' own (RSI, MACD, ATR) under the candles, split by a line in the theme's colour
    layout: { textColor: cssVar("--axis") || cssVar("--muted"), panes: { separatorColor: cssVar("--line"), separatorHoverColor: cssVar("--line-2") } },
    grid: { vertLines: { color: cssVar("--chart-grid") }, horzLines: { color: cssVar("--chart-grid") } },
    rightPriceScale: { borderColor: cssVar("--line") },
    timeScale: { borderColor: cssVar("--line") },
    crosshair: {
      vertLine: { color: cssVar("--line-3"), labelBackgroundColor: cssVar("--line-2") },
      horzLine: { color: cssVar("--line-3"), labelBackgroundColor: cssVar("--line-2") },
    },
  };
}

function applyTheme(id) {
  const theme = THEMES.find((t) => t.id === id) || THEMES[0];
  document.documentElement.dataset.theme = theme.id;
  store("theme", theme.id);
  panels.forEach((p) => {
    p.chart.applyOptions(chartTheme());
    p.series.applyOptions({ upColor: C.green, downColor: C.red, wickUpColor: C.green, wickDownColor: C.red });
    p._lineMode = false;
    p.drawLines();
    p.drawMarkers();
    p.drawIndicators();
  });
  $("#themeBtn").title = `${t("Cambia tema")} · ${t(theme.name)}`;
  $("#themeSwatch").innerHTML = swatch();
  $("#themeMenu").innerHTML = THEMES.map((th) => `<button data-theme="${th.id}" class="${th.id === theme.id ? "active" : ""}">
      <span class="swatch" data-preview="${th.id}"></span><span>${t(th.name)}<small>${t(th.note)}</small></span><span class="check">✓</span></button>`).join("");
  // each menu swatch shows that theme's own colours
  $$("#themeMenu [data-preview]").forEach((el) => {
    const keep = document.documentElement.dataset.theme;
    document.documentElement.dataset.theme = el.dataset.preview;
    el.innerHTML = swatch();
    document.documentElement.dataset.theme = keep;
  });
}

function swatch() {
  return [cssVar("--bg"), cssVar("--text-2"), cssVar("--muted")].map((c) => `<i style="background:${c}"></i>`).join("");
}

let info = {}, markets = [], bySymbol = {}, byId = {};
let prices = {}, account = null, events = [], lastTick = 0;
let panels = [];
// first visit: BTC and ETH on top, SPY and LIT below, to show that Lighter lists more than crypto
let panelCfg = load("panels", [
  { symbol: "BTC", tf: "1h" }, { symbol: "ETH", tf: "1h" }, { symbol: "SPY", tf: "1h" }, { symbol: "LIT", tf: "1h" },
]);
// first visit picks a layout that fits the screen: 1 on phones/tablets/narrow windows, 2 side-by-side on laptops, 4 on large desktop monitors
function defaultLayout() {
  if (matchMedia("(hover: none)").matches || window.innerWidth < 1280 || window.innerHeight < 700) return "1";
  if (window.innerWidth >= 1680 && window.innerHeight >= 900) return "4";
  return "2v";
}
let layout = load("layout", defaultLayout());
let activeIdx = Math.min(load("active", 0), 3);
// first visit; LIT/HYPE shows at once that pairs are there too
let favs = load("favs", ["BTC", "ETH", "LIT", "SPY", "XAU", "WTI", "NVDA", "LIT/HYPE"]);
let showBook = load("book", false), showTape = load("tape", false);
const ticket = { side: "buy", kind: "market" };

function load(k, d) { try { const v = localStorage.getItem("ld." + k); return v === null ? d : JSON.parse(v); } catch { return d; } }
function store(k, v) { try { localStorage.setItem("ld." + k, JSON.stringify(v)); } catch {} }
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

async function api(path, opts = {}) {
  if (Live.on) { // live trading with the key in this browser: signed here, sent to Lighter
    const r = Live.route(path, opts);
    if (r !== undefined) return r;
  }
  if (Paper.on) { // paper trading answers the trading calls in this browser
    const r = Paper.route(path, opts);
    if (r !== undefined) return r;
  }
  // a request the page already started while the scripts loaded (index.html): taken over once, if recent
  const pre = !opts.method && window.ldPre && window.ldPre[path];
  if (pre) {
    delete window.ldPre[path];
    if (Date.now() - pre.at < 20000) {
      try {
        return await new Promise((ok, no) => {
          pre.p.then(ok, no);
          if (opts.signal) opts.signal.addEventListener("abort", () => no(opts.signal.reason));
        });
      } catch {} // failed or too slow: asked again below
    }
  }
  const r = await fetch("/api" + path, { ...opts, headers: { "Content-Type": "application/json", "X-Token": TOKEN, "X-Lang": LANG, ...(opts.headers || {}) } });
  const body = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(body.detail || r.statusText), { status: r.status });
  return body;
}

// A short notice under the top bar. kind: true for an error (red mark, stays longer), "ok" for something the
// exchange or the app has just confirmed (green tick), nothing for plain information. A click sends it away.
const TOAST_ICO = {
  ok: '<svg viewBox="0 0 16 16" width="15" height="15" aria-hidden="true"><circle cx="8" cy="8" r="6.6" fill="none" stroke="currentColor" stroke-width="1.4"/><path d="M5 8.3l2.1 2.1L11 6.3" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  err: '<svg viewBox="0 0 16 16" width="15" height="15" aria-hidden="true"><circle cx="8" cy="8" r="6.6" fill="none" stroke="currentColor" stroke-width="1.4"/><path d="M8 4.6v4.2" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/><circle cx="8" cy="11.2" r=".95" fill="currentColor"/></svg>',
};
function toast(msg, kind = false, badge = "", badgeCls = "") {
  const el = $("#toast"), k = kind === true ? "err" : kind === "ok" ? "ok" : "";
  logNotice(msg, k, badge, badgeCls);
  el.innerHTML = `${k ? `<i class="toast-ico">${TOAST_ICO[k]}</i>` : ""}<span></span>`;
  el.lastChild.textContent = msg;
  if (badge) {
    const b = document.createElement("b");
    b.className = "toast-badge" + (badgeCls ? " " + badgeCls : "");
    b.textContent = badge;
    el.append(b);
  }
  el.className = "toast" + (k ? " " + k : "");
  // a computer: at the right, centred on the favourites strip. A phone: just under the top bar,
  // at the top of the screen once the page has scrolled past it
  const strip = $(".ticker"), bar = $(".topbar");
  if (innerWidth > 860 && strip) {
    const r = strip.getBoundingClientRect();
    el.style.top = `${Math.max(6, Math.round(r.top + r.height / 2 - el.offsetHeight / 2))}px`;
  } else {
    const under = bar ? bar.getBoundingClientRect().bottom : 0;
    el.style.top = `${Math.max(10, Math.round(under) + 8)}px`;
  }
  void el.offsetWidth; // so the entrance plays again when one notice follows another
  el.classList.add("show");
  clearTimeout(toast.t);
  const leave = () => { el.classList.remove("show"); toast.t = setTimeout(() => el.classList.add("hidden"), 220); };
  toast.t = setTimeout(leave, k === "err" ? 6000 : 3500);
  el.onclick = () => { clearTimeout(toast.t); leave(); };
}

// The past notices, newest first, for the bell in the top bar: a notice that came and went (with its sound)
// can still be read there. The bell's count is what arrived since the panel was last opened.
const NOTICES_MAX = 50;
let notices = load("notices", []), noticesSeen = load("noticesSeen", 0);
function logNotice(msg, k, badge = "", badgeCls = "") {
  msg = String(msg ?? "");
  if (!msg) return;
  const last = notices[0], now = Date.now();
  if (last && last.m === msg && (last.b || "") === badge && (last.bc || "") === badgeCls && now - last.at < 5000) { last.at = now; last.n = (last.n || 1) + 1; } // the same one, repeated
  else {
    const entry = { m: msg, k, at: now };
    if (badge) { entry.b = badge; if (badgeCls) entry.bc = badgeCls; }
    notices.unshift(entry);
  }
  notices.length = Math.min(notices.length, NOTICES_MAX);
  store("notices", notices);
  if (!$("#notifMenu")?.classList.contains("hidden")) noticesRead();
  renderNotices();
}
function noticesRead() { noticesSeen = Date.now(); store("noticesSeen", noticesSeen); }
function renderNotices() {
  const btn = $("#notifBtn");
  if (!btn) return;
  const unread = notices.filter((x) => x.at > noticesSeen).length, c = $("#notifCount");
  c.textContent = unread > 9 ? "9+" : unread;
  c.classList.toggle("hidden", !unread);
  btn.title = unread ? `${t("Notifiche")} · ${t("{n} non lette", { n: unread })}` : t("Notifiche");
  $("#notifClear").disabled = !notices.length;
  if ($("#notifMenu").classList.contains("hidden")) return;
  const today = new Date().toDateString();
  const when = (ts) => { const d = new Date(ts);
    return (d.toDateString() === today ? "" : d.toLocaleDateString(LOCALE, { day: "numeric", month: "short" }) + " ") + d.toLocaleTimeString(LOCALE, { hour: "2-digit", minute: "2-digit", second: "2-digit" }); };
  const list = $("#notifList");
  list.innerHTML = notices.length ? notices.map((x) => `<div class="notif-item${x.k ? " " + x.k : ""}">
      ${x.k ? `<i class="toast-ico">${TOAST_ICO[x.k]}</i>` : '<i class="toast-ico"></i>'}<span class="notif-msg"></span><time>${when(x.at)}</time></div>`).join("")
    : `<p class="notif-empty">${t("Nessuna notifica.")}</p>`;
  list.querySelectorAll(".notif-msg").forEach((el, i) => {
    const x = notices[i];
    let msg = x.m, badge = x.b || "", badgeCls = x.bc || "";
    if (!badge && msg.endsWith(" ON")) {
      const base = msg.slice(0, -3);
      if (base === t("Trading live") || base === "Live trading" || base === "Trading live") { msg = base; badge = "ON"; badgeCls = "tb-live"; }
      else if (base === t("Paper trading") || base === "Paper trading") { msg = base; badge = "ON"; badgeCls = "tb-paper"; }
    }
    el.textContent = msg;
    if (badge) {
      el.append(" ");
      const b = document.createElement("b");
      b.className = "toast-badge" + (badgeCls ? " " + badgeCls : "");
      b.textContent = badge;
      el.append(b);
    }
    if (x.n > 1) el.append(` ×${x.n}`);
  });
}
function initNotices() {
  const menu = $("#notifMenu");
  $("#notifBtn").onclick = (e) => {
    e.stopPropagation();
    $("#themeMenu").classList.add("hidden"); $("#langMenu").classList.add("hidden"); $("#netMenu")?.classList.add("hidden");
    menu.classList.toggle("hidden");
    if (!menu.classList.contains("hidden")) { noticesRead(); renderNotices(); fitInView(menu); }
  };
  menu.onclick = (e) => e.stopPropagation();
  $("#notifClear").onclick = () => { notices = []; store("notices", notices); renderNotices(); };
  document.addEventListener("click", () => menu.classList.add("hidden"));
  // another tab of LighterDeck: its notices show here too
  addEventListener("storage", (e) => {
    if (e.key === "ld.notices") { notices = load("notices", []); renderNotices(); }
    if (e.key === "ld.noticesSeen") { noticesSeen = load("noticesSeen", 0); renderNotices(); }
  });
  renderNotices();
}

// ---------- formatting ----------
const decimals = (m) => (m ? Math.min(m.price_decimals, 6) : 2);
function fp(p, m) {
  if (p === null || p === undefined || p === 0 || isNaN(p)) return "—";
  const d = decimals(m);
  return p.toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d });
}
function fusd(v, d = 2) {
  if (v === null || v === undefined || isNaN(v)) return "—";
  return (v < 0 ? "-$" : "$") + Math.abs(v).toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d });
}
function fcompact(v) {
  if (!v) return "—";
  const a = Math.abs(v);
  return "$" + (a >= 1e9 ? (v / 1e9).toFixed(2) + "B" : a >= 1e6 ? (v / 1e6).toFixed(2) + "M" : a >= 1e3 ? (v / 1e3).toFixed(1) + "K" : v.toFixed(0));
}
const fpct = (v, d = 2) => (v >= 0 ? "+" : "") + v.toFixed(d) + "%";
const cls = (v) => (v >= 0 ? "up" : "down");

// The eye in the top bar hides the open positions and the account's balance (a screenshot, a stream): shown() is
// what the page may show of the positions.
// What it does with them (closing, margin, alerts) still reads the account.
let posHidden = load("posHidden", false);
const shown = () => (posHidden || !account ? [] : account.positions);
const EYE = (off) => `<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"><path d="M1.5 8S4 3.5 8 3.5 14.5 8 14.5 8 12 12.5 8 12.5 1.5 8 1.5 8z"/><circle cx="8" cy="8" r="2"/>${off ? '<path d="M2.5 13.5l11-11"/>' : ""}</svg>`;
// in place of the table, and as tall: not an "empty" tab, which would shrink the panel and move the charts
function veil(box, text) {
  if (box.querySelector(".pos-veil")) return;
  const tb = box.querySelector("table"), h = tb ? tb.offsetHeight : 0;
  box.innerHTML = `<div class="pos-veil" style="min-height:${h}px">${text}</div>`;
}
function renderEye() {
  const b = $("#eyeBtn"), any = !!account; // it hides the balance too, so it is there with no position open
  b.classList.toggle("hidden", !any);
  document.body.classList.toggle("pos-hidden", posHidden);
  if (b.dataset.off === String(posHidden)) return;
  b.dataset.off = posHidden;
  b.innerHTML = EYE(posHidden);
  b.title = posHidden ? t("Mostra posizioni e saldo") : t("Nascondi posizioni e saldo");
  b.setAttribute("aria-label", b.title);
}
function toggleEye() {
  posHidden = !posHidden;
  renderOrdCount();
  store("posHidden", posHidden);
  renderAccount();
  panels.forEach((p) => p.drawMarkers());
  // a tab that isn't open fills again when it is: until then it must not keep what was just hidden
  for (const [id, fill] of [["#btab-orders", loadOrders], ["#btab-funding", loadFundingPaid]]) {
    if ($(id).classList.contains("hidden")) $(id).innerHTML = ""; else fill();
  }
}
// the page's last script errors, for a bug report (message, file and line; kept in memory only)
const pageErrors = [];
function keepError(what) { pageErrors.push(String(what).slice(0, 200)); if (pageErrors.length > 3) pageErrors.shift(); }
window.addEventListener("error", (e) => { if (e.message) keepError(`${e.message} (${(e.filename || "").split("/").pop().split("?")[0]}:${e.lineno})`); });
window.addEventListener("unhandledrejection", (e) => keepError((e.reason && e.reason.message) || e.reason));

// market logo (cached by the backend) with the initial underneath as fallback; one that fails to load goes
// (a listener, not an onerror attribute: the page's CSP runs no inline handlers)
document.addEventListener("error", (e) => { if (e.target.matches && e.target.matches("img[data-logo]")) e.target.remove(); }, true);
function ico(sym, size = "") {
  const m = bySymbol[sym];
  const img = m && m.has_logo ? `<img src="/logo/${encodeURIComponent(sym)}" alt="" loading="lazy" data-logo>` : "";
  return `<i class="mk-ico${size ? " " + size : ""}">${esc(sym[0])}${img}</i>`;
}
const fsize = (v, m) => Math.abs(v).toLocaleString("en-US", { maximumFractionDigits: m ? m.size_decimals : 4 });

// "ETH/BTC": a spread chart, one market's price over another's; "ETH-BTC" in the address
// a record of the charts' view (scroll position, size, data) for chasing a view that moves on its own;
// off unless localStorage "ld.debugView" is "1", then read from window.__viewLog
const VIEWLOG = (() => { try { return localStorage.getItem("ld.debugView") === "1"; } catch { return false; } })();
function viewLog(p, what) {
  if (!VIEWLOG || !p.chart) return;
  const ts = p.chart.timeScale();
  (window.__viewLog ||= []).push([Math.round(performance.now()), p.cfg.symbol, what, +ts.scrollPosition().toFixed(2), ts.options().rightOffset,
    p.el.clientWidth, p.data ? p.data.size : 0, p.last ? p.last.time : null]);
}
const pairOf = (sym) => {
  if (!sym || !sym.includes("/")) return null;
  const [a, b] = sym.split("/");
  return bySymbol[a] && bySymbol[b] && a !== b ? [bySymbol[a], bySymbol[b]] : null;
};
const ratioDecimals = (r) => Math.min(6, Math.max(2, Math.ceil(4 - Math.log10(r))));
const Z_LEN = 50; // z-score: mean and standard deviation of the last 50 closes
const PAIR_MIN_RHO = 0.3; // under this correlation a spread's hedge ratio isn't offered
function zStats(closes) {
  const mean = closes.reduce((s, v) => s + v, 0) / closes.length;
  const sd = Math.sqrt(closes.reduce((s, v) => s + (v - mean) ** 2, 0) / closes.length);
  return { mean, sd };
}

// ================= charts =================
// empty bars between the last candle and the price scale, so the live candle reads as the last one:
// fewer on a phone, where every bar of width counts
const rightGap = () => (innerWidth < 768 ? 1 : 4);

// draws a chart's breakout boxes (Panel.paintBreakout) under the candles
class BreakoutPrimitive {
  constructor(panel) {
    this.panel = panel;
    this.boxes = [];
    const renderer = { draw: (target) => this.draw(target) };
    this.view = { renderer: () => renderer, zOrder: () => "bottom" };
  }
  attached(p) { this.requestUpdate = p.requestUpdate; }
  detached() { this.requestUpdate = null; }
  updateAllViews() {}
  paneViews() { return [this.view]; }
  set(boxes) { this.boxes = boxes; if (this.requestUpdate) this.requestUpdate(); }
  draw(target) {
    if (!this.boxes.length) return;
    target.useMediaCoordinateSpace(({ context, mediaSize }) => { for (const b of this.boxes) this.panel.paintBreakout(context, mediaSize, b); });
  }
}

// keeps the position's tag (Panel.placeTag) at its price: LightweightCharts calls updateAllViews on every repaint,
// scroll, zoom and price-scale change included
class TagPrimitive {
  constructor(panel) { this.panel = panel; }
  updateAllViews() { this.panel.placeTag(); }
  paneViews() { return []; }
}

class Panel {
  constructor(idx) {
    this.idx = idx;
    this.el = document.createElement("div");
    this.el.className = "panel";
    this.el.innerHTML = `<div class="chart"></div>
      <div class="legend"><span class="ttl"></span><span class="ohlc"></span></div>
      <div class="ind-leg"></div>
      <div class="ctx-badges chart-ctx"></div>
      <div class="chart-nav">
        <button type="button" data-nav="out" title="${t("Riduci lo zoom")}" aria-label="${t("Riduci lo zoom")}"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 8h9"/></svg></button>
        <button type="button" data-nav="in" title="${t("Aumenta lo zoom")}" aria-label="${t("Aumenta lo zoom")}"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 8h9M8 3.5v9"/></svg></button>
        <button type="button" data-nav="left" title="${t("Indietro nel tempo")}" aria-label="${t("Indietro nel tempo")}"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M10 3.5L5.5 8l4.5 4.5"/></svg></button>
        <button type="button" data-nav="right" title="${t("Avanti nel tempo")}" aria-label="${t("Avanti nel tempo")}"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M6 3.5L10.5 8 6 12.5"/></svg></button>
        <button type="button" data-nav="reset" class="nav-reset" title="${t("Aggiorna il grafico")}" aria-label="${t("Aggiorna il grafico")}"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M13 8a5 5 0 1 1-1.46-3.54"/><path d="M13 2.5V5h-2.5"/></svg></button>
      </div>
      <div class="ev-tip hidden"></div>
      <div class="fund-leg hidden"></div>
      <div class="drag-ok hidden"></div>
      <div class="chart-menu hidden"></div>`;
    // pointerdown, not mousedown: on a touch screen the chart takes the touch and no mousedown follows, so a tap
    // selected nothing and only a long press (the actions menu) did
    this.el.addEventListener("pointerdown", () => { if (activeIdx !== this.idx) setActive(this.idx); });
    $(".ttl", this.el).addEventListener("click", (e) => { e.stopPropagation(); setActive(this.idx); openPalette(); });
    this.wireNav();
    this.chart = LightweightCharts.createChart($(".chart", this.el), {
      autoSize: true,
      layout: { background: { color: "transparent" }, fontSize: innerWidth > 860 && innerWidth <= 1160 ? 10 : 11, fontFamily: "JetBrains Mono, monospace" },
      rightPriceScale: { scaleMargins: { top: 0.12, bottom: 0.08 }, minimumWidth: 0 },
      timeScale: { timeVisible: true, secondsVisible: false, rightOffset: rightGap(), barSpacing: 8 },
      crosshair: { mode: crosshairModeNum(), vertLine: { style: 2, width: 2 }, horzLine: { style: 2, width: 2 } },
    });
    this.chart.applyOptions(chartTheme());
    this.chart.applyOptions(LOCAL_TIME);
    if (VIEWLOG) this.chart.timeScale().subscribeVisibleLogicalRangeChange(() => viewLog(this, "range"));
    // the chart measures itself a moment after the page builds (autoSize), often after its candles are in:
    // until then a scroll to the live edge does nothing, so the view is set again the moment it has a size
    this.chart.timeScale().subscribeSizeChange(() => {
      viewLog(this, "size");
      if (this.chart.timeScale().width() > 0 && !this.sized) { this.sized = true; this.viewFor = null; this.keepGap(); }
    });
    this.series = this.chart.addSeries(LightweightCharts.CandlestickSeries, {
      upColor: C.green, downColor: C.red, borderVisible: false, wickUpColor: C.green, wickDownColor: C.red,
      priceLineStyle: 2, priceLineWidth: 1, // last-price line and label take the candle colour
    });
    this.vol = this.chart.addSeries(LightweightCharts.HistogramSeries, { priceScaleId: "vol", priceFormat: { type: "volume" }, lastValueVisible: false, priceLineVisible: false });
    this.chart.priceScale("vol").applyOptions({ scaleMargins: { top: 0.86, bottom: 0 } });
    this.lines = [];
    this.dragOrders = [];  // open orders on this chart that can be dragged: { line, price, label, order }
    this.dragPreview = []; // ticket preview lines that can be dragged: { line, price, label, kind, preview }
    // the price scale follows the candles only: a line (an order, the ticket's SL or TP, the managed stop) shows when
    // it falls inside, and a farther one is reached with a larger timeframe or by zooming out, not by the chart
    // stretching and snapping back under it
    this.series.applyOptions({ autoscaleInfoProvider: (original) => {
      const r = original();
      if (!r || !r.priceRange) return r;
      let lo = r.priceRange.minValue, hi = r.priceRange.maxValue;
      // the mouse wheel over the price scale stretches or squeezes the prices around the middle
      if (this.yZoom !== 1) { const mid = (lo + hi) / 2, half = (hi - lo) / 2 * this.yZoom; lo = mid - half; hi = mid + half; }
      // no room added for the marks (fills, event dots): showing or hiding them doesn't resize the candles;
      // they sit in the scale's own top and bottom margins
      return { priceRange: { minValue: lo, maxValue: hi } };
    } });
    this.yZoom = 1;
    this.boxes = [];
    this.markers = LightweightCharts.createSeriesMarkers(this.series, []); // fills and macro events (v5: a plugin)
    this.breakout = new BreakoutPrimitive(this);
    this.series.attachPrimitive(this.breakout);
    this.tag = document.createElement("div");
    this.tag.className = "pos-tag hidden";
    this.el.append(this.tag);
    this.series.attachPrimitive(new TagPrimitive(this));
    this.bubbles = new ChartBubbles(this); // under the drawings: big trades and liquidations (bubbles.js)
    this.drawings = new ChartDrawings(this); // before the line drag: a press on a drawing is the drawing's
    this.wireTag();
    this.wireDrag();
    this.wirePriceZoom();
    this.wireOrderMenu();
    this.data = new Map();
    this.eventBars = new Map();
    this.fills = [];          // this market's latest fills, grouped by order
    this.fillBars = new Map(); // bar time -> the fill groups drawn on it
    this.chart.subscribeCrosshairMove((p) => {
      const at = p && p.point ? this.series.coordinateToPrice(p.point.y) : null;
      this.pointerPrice = at > 0 ? at : null;
      if (this.pointerPrice) hoverPanel = this;
      else if (hoverPanel === this) hoverPanel = null;
      const bar = p && p.time ? this.data.get(p.time) : null;
      this.hover = bar || null;
      this.renderLegend();
      this.renderEventTip(p, bar);
      if (crosshairOwner === this) syncCrosshair(this, p && p.time != null ? p.time : null);
    });
    const xhBox = $(".chart", this.el);
    xhBox.addEventListener("pointermove", () => { crosshairOwner = this; setSyncHorz(this, false); });
    xhBox.addEventListener("pointerleave", () => {
      if (crosshairOwner === this) { crosshairOwner = null; syncCrosshair(this, null); }
    });
    // a finger has no hover: a tap shows the events or fills of the nearest dot or arrow
    this.chart.subscribeClick((p) => {
      if (!touchUI() || !p || !p.point) return;
      const ts = this.chart.timeScale();
      let best = null, gap = 18;
      for (const t of new Set([...this.eventBars.keys(), ...this.fillBars.keys()])) {
        const x = ts.timeToCoordinate(t);
        if (x !== null && Math.abs(x - p.point.x) < gap) { best = t; gap = Math.abs(x - p.point.x); }
      }
      this.renderEventTip(p, best !== null ? this.data.get(best) : null, 18);
    });
  }

  get cfg() { return panelCfg[this.idx]; }
  get market() { return bySymbol[this.cfg.symbol]; }
  get pair() { return pairOf(this.cfg.symbol); }

  async load() {
    if (this.pair) return this.loadPair();
    this.clearZ();
    const m = this.market;
    if (!m) return;
    const d = decimals(m);
    this.series.applyOptions({ priceFormat: { type: "price", precision: d, minMove: 1 / 10 ** d } });
    const token = (this.loadToken = Symbol());
    // until the new candles arrive, live prices must not land on the old ones (another market's
    // candles with this market's price made one giant bar); a new market starts from an empty chart
    this.last = null;
    if (this.loadedSym !== m.symbol) {
      this.loadedSym = m.symbol;
      this.fitPrices();
      this.data = new Map();
      this.series.setData([]);
      this.vol.setData([]);
      this.clearIndicators();
      this.drawings.cancel(true);
    }
    this.loadingAt = Date.now();
    const candles = await this.fetchCandles(m);
    if (token !== this.loadToken) return;
    this.loadingAt = 0;
    if (!candles) { this.retryLoad(token); return; }
    viewLog(this, "candles in");
    this.data = new Map(candles.map((c) => [c.time, c]));
    this.series.setData(candles);
    this.vol.setData(candles.map((c) => ({ time: c.time, value: c.volume, color: c.close >= c.open ? "rgba(43,217,164,.28)" : "rgba(242,84,109,.28)" })));
    this.last = candles[candles.length - 1] || null;
    this.loadedAt = Date.now();
    this.tickAt = this.loadedAt;
    this.loadedBar = barStart(this.cfg.tf, Math.floor(this.loadedAt / 1000));
    this.loadedStale = !!(this.last && this.loadedBar > nextBarStart(this.cfg.tf, this.last.time));
    viewLog(this, "setData");
    this.keepGap();
    viewLog(this, "keepGap after load");
    this.loadFills(true);
    this.drawMarkers();
    this.drawLines();
    this.drawBreakouts();
    this.drawIndicators();
    this.renderLegend();
  }

  // the scale follows the candles again: a chart dragged up or down keeps its prices fixed, and on another market
  // those are the old one's (ETH on BTC's prices: an empty chart)
  fitPrices() { this.chart.priceScale("right").applyOptions({ autoScale: true }); }

  // the last 600 candles, or null when the request failed or timed out (it is tried again)
  fetchCandles(m) {
    return api(`/candles?market_id=${m.id}&resolution=${this.cfg.tf}&count=600`, { signal: AbortSignal.timeout(20000) })
      .then((c) => { this.failShown = false; return c; })
      .catch((e) => { // said once, not at every retry
        if (e.name !== "TimeoutError" && e.name !== "AbortError" && !this.failShown) { this.failShown = true; toast(e.message, true); }
        return null;
      });
  }
  retryLoad(token) {
    setTimeout(() => { if (token === this.loadToken) this.load(); }, 5000);
  }

  renderLegend() {
    this.renderIndLegend();
    const pair = this.pair;
    const m = this.market || (pair && { price_decimals: this.pairDec || 6 });
    if (this.ttlFor !== this.cfg.symbol + this.cfg.tf) { // avoid reloading the logo on every tick
      this.ttlFor = this.cfg.symbol + this.cfg.tf;
      const live = '<i class="dot"></i><span class="ttl-sep">·</span>'; // the dot on the selected chart, a plain separator on the others
      $(".ttl", this.el).innerHTML = pair
        ? `<span class="pair-ico">${ico(pair[0].symbol, "sm")}${ico(pair[1].symbol, "sm")}</span><b>${esc(this.cfg.symbol)}</b>${live}${tfLabel(this.cfg.tf)} · Spread`
        : `${ico(this.cfg.symbol, "sm")}<b>${esc(this.cfg.symbol)}</b>${live}${tfLabel(this.cfg.tf)} · Lighter`;
    }
    const b = this.hover || this.last;
    if (!b) { $(".ohlc", this.el).textContent = ""; return; }
    const ch = b.close - b.open, pct = b.open ? (ch / b.open) * 100 : 0;
    const c = cls(ch);
    $(".ohlc", this.el).innerHTML =
      `<span>O<em class="${c}">${fp(b.open, m)}</em></span><span>H<em class="${c}">${fp(b.high, m)}</em></span>` +
      `<span>L<em class="${c}">${fp(b.low, m)}</em></span><span>C<em class="${c}">${fp(b.close, m)}</em></span>` +
      `<em class="${c}">${ch >= 0 ? "+" : ""}${fp(ch, m).replace("—", "0")} (${fpct(pct)})</em>` +
      (pair && this.z !== undefined && this.z !== null ? `<span class="zval" title="${t("Distanza dalla media delle ultime {n} candele, in deviazioni standard", { n: Z_LEN })}">z <b class="${Math.abs(this.z) >= 2 ? "hot" : ""}">${this.z >= 0 ? "+" : "−"}${Math.abs(this.z).toFixed(2)}</b></span>` : "") +
      "";
  }

  // Advanced on this chart: on for the page, and this chart ticked in the Indicators menu
  adv() { return chartsAdvanced() && this.cfg.adv !== false; }
  // what is drawn of Advanced: everything there; on a phone, which stays Simple, the indicators and drawings made
  // on a computer with the same key (sync.js), to look at only
  marks() { return this.adv() || (phoneUI() && this.cfg.adv !== false); }

  // hedge ratio, correlation and half-life of the spread on this timeframe, next to z (Advanced)
  pairStatsHtml() {
    const st = this.pairStats;
    if (!st) return "";
    const [a, b] = this.pair, weak = Math.abs(st.rho) < PAIR_MIN_RHO;
    const hl = st.hl === null ? "∞" : rulerSpan(Math.round(st.hl * (TF_SECS[this.cfg.tf] || 60)));
    return `<span class="pst" title="${t("Hedge ratio: quanto si muove {a} per l'1% di {b}, sulle ultime {n} candele. Per restare neutrale, ogni dollaro su {a} va contro {beta} dollari su {b}", { a: esc(a.symbol), b: esc(b.symbol), n: st.n, beta: st.beta.toFixed(2) })}">β <em>${st.beta.toFixed(2)}</em></span>` +
      `<span class="pst" title="${t("Correlazione dei rendimenti, da −1 a 1: sotto 0,3 l'hedge ratio dice poco")}">ρ <em class="${weak ? "hot" : ""}">${st.rho.toFixed(2)}</em></span>` +
      `<span class="pst" title="${t("Emivita: quanto ci mette il rapporto a tornare a metà strada verso la sua media; ∞ se non ci torna")}">${t("Emivita")} <em>${hl}</em></span>`;
  }

  // ---------- spread chart: candles of A / B, z-score bands ----------
  async loadPair() {
    const [a, b] = this.pair;
    const token = (this.loadToken = Symbol());
    this.last = null;
    if (this.loadedSym !== this.cfg.symbol) {
      this.loadedSym = this.cfg.symbol;
      this.fitPrices();
      this.data = new Map();
      this.series.setData([]);
      this.vol.setData([]);
      this.fills = [];
      this.fillBars = new Map();
      this.eventBars = new Map();
      this.markers.setMarkers([]);
      this.clearIndicators();
      this.drawings.cancel(true);
      $(".chart-ctx", this.el).innerHTML = "";
      $(".chart-ctx", this.el).dataset.html = "";
      this.drawBreakouts();
    }
    this.loadingAt = Date.now();
    const [ca, cb] = await Promise.all([this.fetchCandles(a), this.fetchCandles(b)]);
    if (token !== this.loadToken) return;
    this.loadingAt = 0;
    if (!ca || !cb) { this.retryLoad(token); return; }
    const candles = ratioCandles(ca, cb);
    this.pairStats = pairStats(ca, cb);
    if (this.idx === activeIdx) updateTicketSummary(); // the ticket's β weight comes from here
    const d = (this.pairDec = candles.length ? ratioDecimals(candles[candles.length - 1].close) : 6);
    this.series.applyOptions({ priceFormat: { type: "price", precision: d, minMove: 1 / 10 ** d } });
    this.data = new Map(candles.map((c) => [c.time, c]));
    this.series.setData(candles);
    this.vol.setData([]);
    this.last = candles[candles.length - 1] || null;
    this.loadedAt = Date.now();
    this.tickAt = this.loadedAt;
    this.loadedBar = barStart(this.cfg.tf, Math.floor(this.loadedAt / 1000));
    this.loadedStale = !!(this.last && this.loadedBar > nextBarStart(this.cfg.tf, this.last.time));
    this.keepGap();
    this.drawZ();
    this.drawIndicators();
    this.drawLines();
    this.renderLegend();
  }

  // the pairs on this spread: their entry ratio and their SL/TP, which can be dragged
  pairsHere() {
    const [a, b] = this.pair;
    return pairs.map((x) => (x.long_id === a.id && x.short_id === b.id ? { x, inv: false } : x.long_id === b.id && x.short_id === a.id ? { x, inv: true } : null)).filter(Boolean);
  }

  drawPairLines() {
    if (posHidden || (!chartEls.position && !chartEls.orders)) return;
    const add = (o) => { const l = this.series.createPriceLine({ lineWidth: 1, lineStyle: 0, ...o, title: lineTitle(o.title) }); this.lines.push(l); return l; };
    const conv = (v, inv) => (inv ? 1 / v : v);
    for (const { x, inv } of this.pairsHere()) {
      const side = inv ? "SHORT" : "LONG"; // long the pair = long this spread, unless the spread is the other way round
      if (chartEls.position) add({ price: conv(x.long_entry / x.short_entry, inv), color: cssVar("--blue"), lineStyle: 2, title: `${side} ${t("coppia")}` });
      if (!chartEls.orders) continue;
      for (const k of ["sl", "tp"]) {
        if (!x[k]) continue;
        const price = conv(x[k], inv);
        const line = add({ price, color: k === "sl" ? C.red : C.green, lineStyle: 2, title: k.toUpperCase() });
        this.dragOrders.push({ line, price, label: k.toUpperCase(), pairStop: { id: x.id, k, inv } });
      }
    }
  }

  // right-click on a spread chart: the pair's SL or TP at that ratio, or removing the one under the pointer
  pairMenuItems(price, y) {
    const items = [], fmtR = (v) => fp(v, { price_decimals: this.pairDec || 6 });
    for (const d of this.dragOrders.filter((z) => z.pairStop)) {
      const ly = this.series.priceToCoordinate(d.price);
      if (ly !== null && Math.abs(ly - y) <= 6) items.push({ line: true, cls: "danger", label: t("Togli il {kind} della coppia", { kind: d.label }), run: () => setPairStop(d.pairStop.id, d.pairStop.k, null) });
    }
    const last = this.last && this.last.close;
    if (!info.trading || !last || autoBlocked()) return items; // ratio SL/TP: with a browser key, the server's automations watch it
    for (const { x, inv } of this.pairsHere()) {
      // the stored ratio is long over short; on an inverted chart, up here is down there
      const up = (price > last) !== inv, k = up ? "tp" : "sl";
      items.push({ label: t(k === "tp" ? "TP della coppia a {price}" : "SL della coppia a {price}", { price: fmtR(price) }), cls: "pos " + k, note: t("subito"),
        run: () => setPairStop(x.id, k, inv ? 1 / price : price) });
    }
    return items;
  }

  // a new market or timeframe opens on the latest candle with the gap on its right; the periodic
  // reload of the same chart keeps wherever it was scrolled
  // The navigation bar, bottom centre, shown while the pointer is over the chart (after a tap on a touch
  // screen, for a few seconds): zoom out / in, back / forward in time, and refresh. Holding a button repeats it.
  wireNav() {
    const nav = $(".chart-nav", this.el), ts = () => this.chart.timeScale();
    // anything the user does to the chart (drag, wheel, these buttons) lets it leave the live edge; see keepGap
    const moved = () => { this.userMoved = true; };
    this.el.addEventListener("pointerdown", moved, true);
    this.el.addEventListener("wheel", moved, { capture: true, passive: true });
    const act = (k) => {
      if (k === "reset") return this.resetView();
      if (k === "in" || k === "out") {
        const sp = ts().options().barSpacing || 8;
        ts().applyOptions({ barSpacing: Math.min(50, Math.max(0.5, k === "in" ? sp * 1.25 : sp / 1.25)) });
        return;
      }
      const bars = Math.max(5, Math.round((this.el.clientWidth / (ts().options().barSpacing || 8)) * 0.15));
      ts().scrollToPosition(ts().scrollPosition() + (k === "left" ? -bars : bars), true);
    };
    let rep = 0, wait = 0;
    const stop = () => { clearTimeout(wait); clearInterval(rep); };
    nav.addEventListener("pointerdown", (e) => {
      e.stopPropagation(); // not a drag of the chart under it
      const b = e.target.closest("[data-nav]");
      if (!b || e.button !== 0) return;
      e.preventDefault();
      act(b.dataset.nav);
      if (b.dataset.nav !== "reset") wait = setTimeout(() => (rep = setInterval(() => act(b.dataset.nav), 90)), 350);
    });
    for (const ev of ["pointerup", "pointerleave", "pointercancel"]) nav.addEventListener(ev, stop);
    nav.addEventListener("click", (e) => { // the keyboard (Enter / space); the mouse already acted on pointerdown
      const b = e.target.closest("[data-nav]");
      if (b && e.detail === 0) act(b.dataset.nav);
    });
    nav.addEventListener("mousedown", (e) => e.stopPropagation());
    // a touch screen has no hover: a tap on the chart shows the bar for a few seconds
    this.el.addEventListener("pointerdown", (e) => {
      if (e.pointerType === "mouse") return;
      this.el.classList.add("nav-show");
      clearTimeout(this.navHide);
      this.navHide = setTimeout(() => this.el.classList.remove("nav-show"), 3500);
    });
    // vertical pan unlock: dragging vertically on the plot area turns autoScale off automatically so the user
    // can pan freely in every direction (double-click the price axis or press reset to re-enable auto-fit)
    const box = $(".chart", this.el);
    let pan = null;
    box.addEventListener("pointerdown", (e) => {
      if (e.button !== 0 || e.pointerType !== "mouse") return;
      if (this.drag || box.classList.contains("draw-cursor") || box.classList.contains("draw-grab")) return;
      const ps = this.chart.priceScale("right");
      const rc = box.getBoundingClientRect();
      const psW = ps.width() || 60, tsH = this.chart.timeScale().height() || 26;
      if (e.clientX > rc.right - psW || e.clientY > rc.bottom - tsH) return; // on an axis
      const unlocked = !ps.options().autoScale;
      const range = unlocked ? ps.getVisibleRange() : null;
      if (unlocked && (!range || !(range.to > range.from))) return;
      pan = { x0: e.clientX, y0: e.clientY, plotH: Math.max(80, rc.height - tsH), unlocked, range, yStart: e.clientY };
    });
    window.addEventListener("pointermove", (e) => {
      if (!pan) return;
      if (this.drag || box.classList.contains("draw-cursor") || box.classList.contains("draw-grab")) { pan = null; return; }
      const ps = this.chart.priceScale("right");
      if (!pan.unlocked) {
        const dy = Math.abs(e.clientY - pan.y0), dx = Math.abs(e.clientX - pan.x0);
        if (dy < 12 || dy < dx * 0.6) return;
        const r = ps.getVisibleRange();
        if (!r || !(r.to > r.from)) { pan = null; return; }
        ps.applyOptions({ autoScale: false });
        pan.unlocked = true;
        pan.range = r;
        pan.yStart = e.clientY;
      }
      const delta = ((e.clientY - pan.yStart) / pan.plotH) * (pan.range.to - pan.range.from);
      ps.setVisibleRange({ from: pan.range.from + delta, to: pan.range.to + delta });
    });
    for (const ev of ["pointerup", "pointercancel"]) window.addEventListener(ev, () => { pan = null; });
  }

  // the refresh: fresh candles and the view a page load gives (normal zoom, the live edge on the right,
  // prices fitted to the candles)
  resetView() {
    const btn = $(".nav-reset", this.el);
    btn.classList.remove("spin");
    void btn.offsetWidth;
    btn.classList.add("spin");
    this.yZoom = 1;
    const ps = this.chart.priceScale("right");
    ps.applyOptions({ autoScale: false });
    ps.applyOptions({ autoScale: true });
    this.chart.timeScale().applyOptions({ barSpacing: 8 });
    this.viewFor = null; // keepGap puts it back at the live edge
    this.keepGap();
    this.load();
  }
  // the bar sits centred over the candles (not the price scale), just above the dates
  placeReset() {
    const w = Math.round(this.chart.priceScale("right").width()), h = Math.round(this.chart.timeScale().height());
    const plot = this.el.clientWidth - w, at = w + ":" + h + ":" + plot;
    if (w && at !== this.navAt) {
      this.navAt = at;
      const nav = $(".chart-nav", this.el);
      nav.style.left = `calc((100% - ${w}px) / 2)`;
      nav.style.bottom = h + 12 + "px";
      // a narrow chart: smaller buttons, and without the scroll arrows when even those don't fit
      nav.classList.toggle("small", plot < 260);
      nav.classList.toggle("tiny", plot < 175);
    }
  }

  keepGap() {
    this.placeReset();
    if (!this.last || !this.el.clientWidth) return; // a hidden chart gets it once shown
    const chart = this.cfg.symbol + this.cfg.tf + ":";
    const gap = Math.max(rightGap(), this.labelGap()), view = chart + gap; // a phone turned wide gets the wider gap
    const ts = this.chart.timeScale();
    if (!ts.width()) return; // not measured yet: the size change does it
    if (this.viewFor === view) {
      // the latest candles stay in view unless the user moved the chart: after a reload, a deploy or a computer
      // waking up the view was sometimes left a few bars short of them, with nothing done to the chart
      const off = ts.scrollPosition() - ts.options().rightOffset;
      if (Math.abs(off) < 1) this.userMoved = false; // back at the edge: it follows the live bars again
      else if (!this.userMoved) { viewLog(this, "snap back"); ts.scrollToPosition(ts.options().rightOffset, false); }
      return;
    }
    if (!(this.viewFor || "").startsWith(chart)) this.userMoved = false; // another market or timeframe
    // a new market or timeframe starts at the live edge; a gap that grows or shrinks moves the view only
    // when it is there, not while you look back in time
    const atEdge = !(this.viewFor || "").startsWith(chart) || Math.abs(ts.scrollPosition() - ts.options().rightOffset) < 2;
    this.viewFor = view;
    ts.applyOptions({ rightOffset: gap });
    if (atEdge) ts.scrollToPosition(gap, false);
  }

  // ---------- the open position's tag, on its entry line at the left: close, side, size and PnL, and TP / SL handles
  // (as TradingView shows a trade). A handle is dragged to a price, or clicked, to open the TP / SL window there.
  renderTag(pos, m) {
    this.tagPos = pos || null;
    if (!pos) { this.tag.classList.add("hidden"); return; }
    const st = positionStops(pos), s = stops[pos.market_id];
    const margin = pos.leverage ? (Math.abs(pos.size) * pos.entry) / pos.leverage : 0;
    const long = pos.size > 0, grip = '<i class="pt-grip"></i>';
    const tab = (k) => `<button type="button" class="pt-tab ${k}" data-psl="${pos.market_id}:${k}" title="${t("Trascina sul prezzo, o clicca")}">${grip}${k.toUpperCase()}</button>`;
    const html = `<button type="button" class="pt-x" data-ck="close:${pos.market_id}" title="${t("Chiudi tutta la posizione")}" aria-label="${t("Chiudi tutta la posizione")}">×</button>`
      + `<span class="pt-side ${long ? "long" : "short"}">${long ? "Long" : "Short"}</span>`
      + `<span class="pt-box"><b>${fsize(pos.size, m)}</b><span class="${cls(pos.upnl)}">${fsigned(pos.upnl)}${margin ? ` · ${fpct((pos.upnl / margin) * 100)}` : ""}</span></span>`
      + (st.tp ? "" : tab("tp")) + (st.sl || (s && s.stop) ? "" : tab("sl"));
    if (this.tag.dataset.html !== html && !this.tagDrag) { this.tag.dataset.html = html; this.tag.innerHTML = html; markConfirm(); }
    this.tag.classList.remove("hidden");
    this.placeTag();
  }
  placeTag() {
    if (!this.tagPos || this.tagDrag) return;
    const y = this.series.priceToCoordinate(this.tagPos.entry), h = this.el.clientHeight;
    const off = y === null || y < 10 || y > h - 40; // off the visible prices: out of the way
    this.tag.classList.toggle("off", off);
    if (!off) this.tag.style.top = y + "px";
  }
  wireTag() {
    const tagEl = this.tag;
    tagEl.addEventListener("pointerdown", (e) => {
      e.stopPropagation(); // not a drag of the chart under it
      const x = e.target.closest(".pt-x");
      if (x) {
        const mid = this.tagPos && this.tagPos.market_id;
        if (!mid || !askConfirm(`close:${mid}`, t("Chiudi tutto"))) return;
        closePosition(mid, 100);
        return;
      }
      const b = e.target.closest(".pt-tab");
      if (!b || e.button !== 0) return;
      e.preventDefault();
      const k = b.classList.contains("tp") ? "tp" : "sl", y0 = e.clientY, top = this.el.getBoundingClientRect().top;
      let moved = false, price = null, line = null;
      this.tagDrag = true;
      b.setPointerCapture(e.pointerId);
      const move = (ev) => {
        if (!moved && Math.abs(ev.clientY - y0) < 4) return;
        moved = true;
        price = this.series.coordinateToPrice(ev.clientY - top);
        if (price === null) return;
        b.style.transform = `translateY(${ev.clientY - y0}px)`;
        const o = { price, color: k === "tp" ? C.green : C.red, lineWidth: 1, lineStyle: 2, title: k.toUpperCase() };
        if (line) line.applyOptions(o); else line = this.series.createPriceLine(o);
      };
      const up = () => {
        b.removeEventListener("pointermove", move);
        b.removeEventListener("pointerup", up);
        b.removeEventListener("pointercancel", up);
        this.tagDrag = false;
        b.style.transform = "";
        this.placeTag();
        // dragged: the TP / SL goes there at once; clicked: the window, to choose with presets
        if (!moved || !price) { if (line) this.series.removePriceLine(line); return openSltpPop(b); }
        this.dropSltp(k, price).finally(() => line && this.series.removePriceLine(line));
      };
      b.addEventListener("pointermove", move);
      b.addEventListener("pointerup", up);
      b.addEventListener("pointercancel", up);
    });
  }

  // a TP / SL handle let go at a price: the order is placed there for the whole position, at market or limit as
  // last chosen in the TP / SL window; one that would trigger at once is refused
  async dropSltp(k, raw) {
    const p = this.tagPos, m = p && byId[p.market_id];
    if (!p || !m) return;
    const price = +raw.toFixed(decimals(m)), long = p.size > 0;
    const mark = prices[p.market_id] ? prices[p.market_id].mark : p.entry;
    if (k === "tp" ? (long ? price <= mark : price >= mark) : (long ? price >= mark : price <= mark))
      return toast(t("{kind} a {price}: si attiverebbe subito, il prezzo è già oltre.", { kind: k.toUpperCase(), price: fp(price, m) }), true);
    if (k === "sl" && slPastLiq(p, price)) return toast(`SL: ${pastLiqText(p.liq, m)}`, true);
    const lim = sltpExecPref[k] === "limit";
    try {
      await api("/position_sltp", { method: "POST", body: JSON.stringify({ market_id: p.market_id, kind: k, price, order_index: null, limit_price: lim ? price : null, replace: false }) });
      toast(t("{kind} a {price}", { kind: k.toUpperCase(), price: fp(price, m) }));
      await fetchOpenOrders(true).catch(() => {});
      renderPositions();
      this.drawLines();
    } catch (err) { toast(err.message, true); }
  }

  // A line's label (LONG 0.5, SL, TP, LIMIT…) is drawn at the right edge, over the latest candles. When one
  // sits within their range, the empty space on the right grows to fit it: bars it needs, or 0.
  // The gap only grows while the chart stays the same: on a short timeframe a line drifts in and out of the
  // latest candles' range every few bars, and a gap that came and went made the whole chart jump sideways.
  // It starts again from nothing with another market or timeframe, or once no line carries a label.
  labelGap() {
    const spacing = this.chart.timeScale().options().barSpacing || 8;
    const ctx = (Panel.measure ||= document.createElement("canvas").getContext("2d"));
    ctx.font = "11px 'JetBrains Mono', monospace"; // the chart's own label font
    let need = 0, labels = 0;
    for (const l of [...(this.lines || []), ...(this.previewLines || [])]) {
      const o = l.options();
      if (!o.title) continue;
      labels++;
      const n = Math.ceil((ctx.measureText(o.title).width + 16) / spacing) + 1;
      if (n <= need) continue;
      const bars = [...this.data.values()].slice(-(n + 10));
      if (bars.length && o.price >= Math.min(...bars.map((b) => b.low)) && o.price <= Math.max(...bars.map((b) => b.high))) need = n;
    }
    const key = `${this.cfg.symbol}:${this.cfg.tf}:${spacing}`;
    if (this.gapKey !== key || (!labels && !posHidden)) { this.gapKey = key; this.gapHeld = 0; }
    this.gapHeld = Math.max(this.gapHeld, need);
    return this.gapHeld;
  }

  clearZ() {
    for (const s of this.zSeries || []) this.chart.removeSeries(s);
    this.zSeries = null;
    this.z = null;
  }

  // mean and ±2 standard deviations of the last Z_LEN closes, at every bar
  drawZ() {
    this.clearZ();
    if (!this.pair || !chartEls.zscore || !this.adv()) return; // Advanced only, with its z-score pane
    const d = this.pairDec || 6, muted = cssVar("--muted");
    const line = (style, title) => this.chart.addSeries(LightweightCharts.LineSeries, { color: muted, lineWidth: 1, lineStyle: style, title, priceLineVisible: false,
      lastValueVisible: false, crosshairMarkerVisible: false, priceFormat: { type: "price", precision: d, minMove: 1 / 10 ** d } });
    this.zSeries = [line(2, ""), line(1, "+2σ"), line(1, "−2σ")];
    const bars = [...this.data.values()], rows = [[], [], []];
    for (let i = Z_LEN - 1; i < bars.length; i++) {
      const { mean, sd } = zStats(bars.slice(i - Z_LEN + 1, i + 1).map((x) => x.close));
      rows[0].push({ time: bars[i].time, value: mean });
      rows[1].push({ time: bars[i].time, value: mean + 2 * sd });
      rows[2].push({ time: bars[i].time, value: mean - 2 * sd });
    }
    this.zSeries.forEach((s, k) => s.setData(rows[k]));
    this.updateZ();
  }

  // the live bar moves the last point of the bands and the z value in the legend
  updateZ() {
    if (!this.zSeries || !this.last) { this.z = null; return; }
    const closes = [...this.data.values()].slice(-Z_LEN).map((x) => x.close);
    if (closes.length < Z_LEN) { this.z = null; return; }
    const { mean, sd } = zStats(closes), time = this.last.time;
    this.zSeries[0].update({ time, value: mean });
    this.zSeries[1].update({ time, value: mean + 2 * sd });
    this.zSeries[2].update({ time, value: mean - 2 * sd });
    this.z = sd ? (this.last.close - mean) / sd : 0;
  }

  // one or more whole candles are missing between the last bar on the chart and the current one:
  // reload the history instead of drawing one giant bar across the gap. When the server itself had no
  // newer bar (a closed market over the weekend), wait a minute before asking again so it doesn't loop.
  hasGap(barTime) {
    if (!this.last || barTime <= nextBarStart(this.cfg.tf, this.last.time)) return false;
    if (this.loadedBar === barTime) return false;
    if (this.loadedStale && Date.now() - (this.loadedAt || 0) < 60000) return false;
    return true;
  }

  tickPair() {
    const [a, b] = this.pair;
    const pa = prices[a.id], pb = prices[b.id];
    const xa = pa && (pa.last || pa.mark), xb = pb && (pb.last || pb.mark);
    if (!xa || !xb || !this.last) return;
    const price = xa / xb;
    const barTime = barStart(this.cfg.tf, Math.floor(Date.now() / 1000));
    if (this.hasGap(barTime)) { viewLog(this, "reload after bar gap"); this.load(); return; }
    if (barTime > this.last.time) {
      const prev = this.last.close; // a new bar opens where the last one closed, as Lighter's candles do
      this.last = { time: barTime, open: prev, high: Math.max(prev, price), low: Math.min(prev, price), close: price };
    } else this.last = { ...this.last, close: price, high: Math.max(this.last.high, price), low: Math.min(this.last.low, price) };
    this.data.set(this.last.time, this.last);
    this.series.update(this.last);
    this.updateZ();
    this.updateIndicators();
    if (!this.hover) this.renderLegend();
  }

  tick() {
    this.keepGap();
    if (!this.last && this.loadingAt && Date.now() - this.loadingAt > 30000) { this.load(); return; }
    if (!this.last) return;
    // no tick for a while: the page was frozen or asleep, and the candles of that time are missing. They are read
    // again in one go, rather than a bar opened now next to the old last one (and everything since put on it)
    const idle = this.tickAt && Date.now() - this.tickAt > 30000;
    this.tickAt = Date.now();
    if (idle) { viewLog(this, "reload after a pause"); this.load(); return; }
    if (this.pair) return this.tickPair();
    const m = this.market;
    const p = m && prices[m.id];
    if (!p) return;
    const price = p.mark || p.last; // the mark moves between trades, as on Lighter's chart (history merges it too)
    if (!price) return;
    const barTime = barStart(this.cfg.tf, Math.floor(Date.now() / 1000));
    if (this.hasGap(barTime)) { viewLog(this, "reload after bar gap"); this.load(); return; }
    if (barTime > this.last.time) {
      // a new bar opens where the last one closed, as Lighter's candles do (no step between them), and the bar
      // just closed is read again from Lighter in a moment: built here from the prices that came in, it can lack
      // a wick or two, and it should look the same as after a reload
      const prev = this.last.close;
      this.last = { time: barTime, open: prev, high: Math.max(prev, price), low: Math.min(prev, price), close: price, volume: 0 };
      this.syncClosed();
    } else this.last = { ...this.last, close: price, high: Math.max(this.last.high, price), low: Math.min(this.last.low, price) };
    this.data.set(this.last.time, this.last);
    this.series.update(this.last);
    this.updateIndicators();
    if (!this.hover) this.renderLegend();
    setBadges($(".chart-ctx", this.el), m, 3);
    const s = stops[m.id];
    if (this.stopLine && s && s.stop) this.stopLine.applyOptions({ title: lineTitle(this.stopTitle(s)) });
    if (this.markLine && p.mark) this.markLine.applyOptions({ price: p.mark });
  }

  // the last closed bars as Lighter has them, a few seconds after a new bar starts
  syncClosed() {
    const m = this.market, tf = this.cfg.tf, token = this.loadToken;
    clearTimeout(this.syncTimer);
    this.syncTimer = setTimeout(async () => {
      const rows = await api(`/candles?market_id=${m.id}&resolution=${tf}&count=4`).catch(() => null);
      if (!rows || token !== this.loadToken || this.market !== m || this.cfg.tf !== tf || !this.last) return;
      let changed = false;
      for (const c of rows) {
        if (c.time >= this.last.time || !this.data.has(c.time)) continue; // the live bar stays the page's own
        const old = this.data.get(c.time);
        if (old.open === c.open && old.high === c.high && old.low === c.low && old.close === c.close && old.volume === c.volume) continue;
        this.data.set(c.time, c);
        changed = true;
      }
      if (!changed) return;
      const prev = [...this.data.values()].filter((b) => b.time < this.last.time).pop();
      if (prev && prev.close !== this.last.open) { // the live bar opens where the corrected one closed
        this.last = { ...this.last, open: prev.close, high: Math.max(this.last.high, prev.close), low: Math.min(this.last.low, prev.close) };
        this.data.set(this.last.time, this.last);
      }
      const bars = [...this.data.values()];
      this.series.setData(bars);
      this.vol.setData(bars.map((c) => ({ time: c.time, value: c.volume, color: c.close >= c.open ? "rgba(43,217,164,.28)" : "rgba(242,84,109,.28)" })));
      this.fillIndicators();
      viewLog(this, "closed bars synced");
    }, 4000);
  }

  // ---------- indicators (indicators.js): overlays on the candles, RSI/MACD/ATR each in a pane under them ----------
  syncCandleMode(lineMode) {
    if (!!this._lineMode === !!lineMode) return;
    this._lineMode = !!lineMode;
    this.series.applyOptions(lineMode
      ? { upColor: "transparent", downColor: "transparent", wickUpColor: "transparent", wickDownColor: "transparent" }
      : { upColor: C.green, downColor: C.red, wickUpColor: C.green, wickDownColor: C.red });
  }

  clearIndicators() {
    for (const x of this.inds || []) for (const s of x.series) this.chart.removeSeries(s);
    this.inds = [];
    this.syncCandleMode(false);
    const panes = this.chart.panes(); // a pane left with nothing in it goes
    for (let i = panes.length - 1; i > 0; i--) if (!panes[i].getSeries().length) this.chart.removePane(i);
    syncBinanceFeed();
  }

  // the user's indicators, after a spread's own z-score pane
  indList() {
    return (this.pair && chartEls.zscore && this.adv() ? [{ type: "zs", len: Z_LEN, hex: cssVar("--blue") }] : []).concat(indicators);
  }

  drawIndicators() {
    this.clearIndicators();
    const list = this.indList();
    const hasBn = (binanceCfg.on || binanceCfg.spread) && this.market && this.adv();
    if (!this.marks() || (!list.length && !hasBn) || !this.data.size) { this.renderIndLegend(); return; }
    const dec = this.pair ? this.pairDec || 6 : decimals(this.market);
    const fmt = (d) => ({ type: "price", precision: d, minMove: 1 / 10 ** d });
    let pane = 0;
    for (const c of list) {
      const ty = indType(c.type);
      if (!ty || (c.type === "funding" && !this.market)) continue; // a spread has no funding of its own
      const at = ty.overlay ? 0 : ++pane, color = indColor(c), d = c.type === "rsi" ? 1 : c.type === "zs" ? 2 : dec;
      const line = (o = {}) => this.chart.addSeries(LightweightCharts.LineSeries, { color, lineWidth: 1, priceLineVisible: false,
        lastValueVisible: !ty.overlay, crosshairMarkerVisible: false, priceFormat: fmt(d),
        // the candles alone set the price scale (as for the order lines): an average far off doesn't squeeze them
        ...(ty.overlay ? { autoscaleInfoProvider: () => null } : {}),
        // RSI on its whole 0–100 scale, so 70 and 30 are always in view
        ...(c.type === "rsi" ? { autoscaleInfoProvider: () => ({ priceRange: { minValue: 0, maxValue: 100 } }) } : {}), ...o }, at);
      const x = { c, series: [], hist: null };
      if (c.type === "funding") {
        // bars: the rate, % an hour (positive: longs pay); line: your payments on this market added up, on a scale of its own
        x.hist = this.chart.addSeries(LightweightCharts.HistogramSeries, { priceLineVisible: false, lastValueVisible: true, priceFormat: fmt(4) }, at);
        x.series.push(x.hist, this.chart.addSeries(LightweightCharts.LineSeries, { color, lineWidth: 1, priceScaleId: "fcost", priceLineVisible: false,
          // named in the pane's own legend (renderIndLegend), so no label covers the bars
          lastValueVisible: false, crosshairMarkerVisible: false,
          priceFormat: { type: "custom", minMove: 0.01, formatter: (v) => `${v < 0 ? "−" : "+"}$${Math.abs(v).toFixed(2)}` } }, at));
        x.hist.createPriceLine({ price: 0, color: cssVar("--line-3"), lineWidth: 1, lineStyle: 2, axisLabelVisible: false });
        x.pane = at;
        this.inds.push(x);
        continue;
      }
      if (c.type === "bb") x.series.push(line({ lineStyle: 2 }), line(), line());
      else if (c.type === "macd") {
        x.hist = this.chart.addSeries(LightweightCharts.HistogramSeries, { priceLineVisible: false, lastValueVisible: false, priceFormat: fmt(d) }, at);
        x.series.push(line(), line({ color: cssVar("--amber") }), x.hist);
      } else x.series.push(line());
      if (ty.levels) for (const v of ty.levels) x.series[0].createPriceLine({ price: v, color: cssVar("--line-3"), lineWidth: 1, lineStyle: 2, axisLabelVisible: false });
      this.inds.push(x);
    }
    if (hasBn) {
      let lighterLine = null, binanceLine = null, spreadLine = null;
      if (binanceCfg.on) {
        lighterLine = this.chart.addSeries(LightweightCharts.LineSeries, {
          color: cssVar("--text") || "#e6edf3", lineWidth: 2, priceLineVisible: false, lastValueVisible: false,
          crosshairMarkerVisible: false, priceFormat: fmt(dec), autoscaleInfoProvider: () => null,
        }, 0);
        binanceLine = this.chart.addSeries(LightweightCharts.LineSeries, {
          color: "#f0b90b", lineWidth: 2, lineStyle: binanceCfg.style === "line" ? 2 : 0, priceLineVisible: true, lastValueVisible: true, title: "BN",
          crosshairMarkerVisible: false, priceFormat: fmt(dec), autoscaleInfoProvider: () => null,
        }, 0);
      }
      if (binanceCfg.spread) {
        const spAt = ++pane;
        spreadLine = this.chart.addSeries(LightweightCharts.BaselineSeries, {
          baseValue: { type: "price", price: 0 },
          topLineColor: C.green, topFillColor1: C.green + "38", topFillColor2: C.green + "06",
          bottomLineColor: C.red, bottomFillColor1: C.red + "06", bottomFillColor2: C.red + "38",
          lineWidth: 1.5, priceLineVisible: false, lastValueVisible: true, crosshairMarkerVisible: false, title: "Spread",
          priceFormat: { type: "custom", minMove: 0.1, formatter: (v) => `${v >= 0 ? "+" : "−"}${Math.abs(v).toFixed(1)} bps` },
        }, spAt);
        spreadLine.createPriceLine({ price: 0, color: cssVar("--line-3"), lineWidth: 1, lineStyle: 2, axisLabelVisible: false });
      }
      const x = {
        c: { type: "binance", hex: "#f0b90b" },
        lighter: lighterLine,
        binance: binanceLine,
        spread: spreadLine,
        series: [lighterLine, binanceLine, spreadLine].filter(Boolean),
        hist: null,
      };
      this.inds.push(x);
    }
    const panes = this.chart.panes();
    if (panes.length > 1) { panes[0].setStretchFactor(panes.length > 2 ? 2.5 : 3); for (let i = 1; i < panes.length; i++) panes[i].setStretchFactor(1); }
    this.fillIndicators();
    this.loadFunding();
    this.loadBinance();
  }

  // client-side Binance Futures reference overlay: historical klines + live WS stream (zero VPS load)
  async loadBinance(force = false) {
    const m = this.market, x = (this.inds || []).find((y) => y.c.type === "binance");
    if (!m || !x || !this.data.size) { syncBinanceFeed(); return; }
    const tf = this.cfg.tf, iv = BINANCE_TF[tf];
    if (!iv) { this.bn = { id: m.id, tf, na: true }; this.renderIndLegend(); syncBinanceFeed(); return; }
    const cur = this.bn;
    if (!force && cur && cur.id === m.id && cur.tf === tf && Date.now() - (cur.at || 0) < 60000) {
      this.applyBinance();
      syncBinanceFeed();
      return;
    }
    const spec = await binanceResolve(m.symbol);
    if (this.market !== m || this.cfg.tf !== tf) return;
    if (!spec) { this.bn = { id: m.id, tf, na: true, at: Date.now() }; this.renderIndLegend(); syncBinanceFeed(); return; }
    const limit = Math.min(1000, Math.max(200, this.data.size + 5));
    const rows = await fetch(`https://fapi.binance.com/fapi/v1/klines?symbol=${spec.pair}&interval=${iv}&limit=${limit}`)
      .then((r) => (r.ok ? r.json() : null)).catch(() => null);
    if (!Array.isArray(rows) || this.market !== m || this.cfg.tf !== tf) return;
    const map = new Map();
    for (const r of rows) {
      const tSec = Math.floor(+r[0] / 1000), v = +r[4] / spec.div;
      if (isFinite(v) && v > 0) map.set(tSec, v);
    }
    this.bn = { id: m.id, tf, pair: spec.pair, div: spec.div, iv, map, at: Date.now() };
    this.applyBinance();
    syncBinanceFeed();
  }

  applyBinance() {
    const x = (this.inds || []).find((y) => y.c.type === "binance");
    const bn = this.bn;
    if (!x || !bn || bn.na || !bn.map || bn.id !== (this.market && this.market.id) || bn.tf !== this.cfg.tf) {
      this.syncCandleMode(false);
      return;
    }
    const pts = [], lPts = [], sPts = [], at = new Map();
    let lastL = null, lastB = null;
    for (const [time, bar] of this.data) {
      lPts.push({ time, value: bar.close });
      const v = bn.map.get(time);
      if (v !== undefined) {
        pts.push({ time, value: v });
        at.set(time, v);
        if (v > 0 && bar.close > 0) {
          sPts.push({ time, value: ((bar.close - v) / v) * 10000 });
          lastL = bar.close; lastB = v;
        }
      }
    }
    // guard against different assets sharing the same ticker (e.g. BB, PRL): >50% price mismatch -> n/a
    if (lastL && lastB && Math.abs(lastL - lastB) / lastB > 0.5) {
      bn.na = true;
      this.syncCandleMode(false);
      if (x.lighter) x.lighter.setData([]);
      if (x.binance) x.binance.setData([]);
      if (x.spread) x.spread.setData([]);
      x.at = [new Map()];
      this.renderIndLegend();
      syncBinanceFeed();
      return;
    }
    const useLine = binanceCfg.on && pts.length > 0 && binanceCfg.style === "line";
    this.syncCandleMode(useLine);
    if (x.lighter) x.lighter.setData(useLine ? lPts : []);
    if (x.binance) x.binance.setData(pts);
    if (x.spread) x.spread.setData(sPts);
    x.at = [at];
    x.lastTime = pts.length ? pts[pts.length - 1].time : 0;
    this.renderIndLegend();
  }

  // the market's hourly funding and the account's payments, for a Funding pane: read again every 5 minutes
  async loadFunding(force = false) {
    const m = this.market;
    if (!m || !(this.inds || []).some((x) => x.c.type === "funding") || !this.data.size) return;
    const first = this.data.keys().next().value, days = Math.min(90, Math.ceil((Date.now() / 1000 - first) / 86400) + 1);
    const f = this.fund;
    if (!force && f && f.id === m.id && f.days >= days && Date.now() - f.at < 300000) return;
    const [rates, pay] = await Promise.all([api(`/funding?market_id=${m.id}&days=${days}`).catch(() => null),
      info.trading ? fundingPayments(first) : null]);
    if (!rates || this.market !== m) return;
    this.fund = { id: m.id, days, at: Date.now(), rates, paid: pay ? pay.rows.filter((r) => r.market_id === m.id) : [], oldest: pay ? pay.oldest : null };
    this.fillIndicators();
  }

  // per bar: the funding an hour (the average over a bar longer than an hour, the hour's own on a shorter one)
  // and your payments on this market added up to the bar's end, from the first one shown
  fundingCalc(bars) {
    const f = this.fund;
    if (!f || f.id !== (this.market && this.market.id) || !bars.length) return { hist: [], cost: [], bar: new Map() };
    const byHour = new Map(f.rates.map((r) => [Math.floor(r.t / 3600) * 3600, r.rate]));
    // with a position open here, the line is its funding: its own payments (back from the latest while the side holds and
    // no hour is missing) ending at the total Lighter keeps for it, which counts the payments older than the ones read too
    const pos = account && !posHidden && account.positions.find((x) => x.market_id === f.id && x.size);
    let rows = f.paid.slice().sort((a, b) => b.ts - a.ts);
    if (pos) {
      const side = pos.size > 0 ? "long" : "short", own = [];
      for (const r of rows) {
        if (r.side !== side || (own.length && own[own.length - 1].ts - r.ts > 2 * 3600000)) break;
        own.push(r);
      }
      rows = own;
    }
    const pays = rows.map((r) => ({ t: r.ts / 1000, v: r.change })).reverse();
    const hist = [], cost = [], bar = new Map(); // bar: your payments within each bar
    let sum = pos ? (pos.funding || 0) - pays.reduce((a, x) => a + x.v, 0) : 0, j = 0;
    for (let i = 0; i < bars.length; i++) {
      const from = bars[i].time, to = i + 1 < bars.length ? bars[i + 1].time : from + Math.max(3600, from - (bars[i - 1] || bars[i]).time);
      let n = 0, tot = 0;
      for (let h = Math.ceil(from / 3600) * 3600; h < to; h += 3600) if (byHour.has(h)) { tot += byHour.get(h); n++; }
      const rate = n ? tot / n : byHour.get(Math.floor(from / 3600) * 3600);
      if (rate !== undefined) hist.push({ time: from, value: rate });
      const before = j;
      while (j < pays.length && pays[j].t < to) { sum += pays[j].v; if (pays[j].t >= from) bar.set(from, (bar.get(from) || 0) + pays[j].v); j++; }
      if (j > before || cost.length) cost.push({ time: from, value: sum });
    }
    return { hist, cost, bar, since: pays.length ? pays[0].t : null, pos: !!pos, unread: f.oldest };
  }

  // every point again from the candles (after they load, or Lighter corrected closed bars)
  fillIndicators() {
    if (!this.inds || !this.inds.length) return this.renderIndLegend();
    const bars = [...this.data.values()];
    for (const x of this.inds) {
      if (x.c.type === "funding") {
        const r = this.fundingCalc(bars);
        x.hist.setData(r.hist.map((p) => this.histPoint(p)));
        x.series[1].setData(r.cost);
        x.at = [new Map(r.hist.map((p) => [p.time, p.value])), new Map(r.cost.map((p) => [p.time, p.value]))];
        x.bar = r.bar;
        x.since = r.since;
        x.pos = r.pos;
        x.unread = r.unread;
        continue;
      }
      if (x.c.type === "binance") { this.applyBinance(); continue; }
      x.r = indCalc(x.c, bars);
      x.r.lines.forEach((pts, k) => x.series[k].setData(pts));
      if (x.hist) x.hist.setData(x.r.hist.map((p) => this.histPoint(p)));
      x.at = x.r.lines.map((pts) => new Map(pts.map((p) => [p.time, p.value])));
    }
    this.renderIndLegend();
  }

  histPoint(p) { return { ...p, color: p.value >= 0 ? C.green + "80" : C.red + "80" }; }

  // the live bar: each indicator's last point moves with it
  updateIndicators() {
    if (!this.inds || !this.inds.length || !this.last) return;
    const bars = [...this.data.values()], time = this.last.time;
    for (const x of this.inds) {
      if (x.c.type === "funding") continue; // hourly: loadFunding brings it
      if (x.c.type === "binance") {
        if (this._lineMode && x.lighter) x.lighter.update({ time, value: this.last.close });
        const bv = x.at && x.at[0] ? x.at[0].get(time) : undefined;
        if (x.spread && bv > 0 && this.last.close > 0 && time >= (x.lastTime || 0)) {
          try { x.spread.update({ time, value: ((this.last.close - bv) / bv) * 10000 }); } catch {}
        }
        continue;
      }
      if (x.c.type === "binance") { this.applyBinance(); continue; }
      x.r = indCalc(x.c, bars);
      x.r.lines.forEach((pts, k) => {
        const p = pts[pts.length - 1];
        if (p && p.time === time) { x.series[k].update(p); x.at[k].set(time, p.value); }
      });
      const h = x.hist && x.r.hist[x.r.hist.length - 1];
      if (h && h.time === time) x.hist.update(this.histPoint(h));
    }
  }

  // name and value of each indicator at the bar under the pointer (or the latest), under the prices
  renderIndLegend() {
    const box = $(".ind-leg", this.el);
    if (!box) return;
    const b = this.hover || this.last;
    this.renderFundLegend(b);
    // a spread's hedge ratio, correlation and half-life lead the line (Advanced), then the indicators
    const stats = this.pair && this.adv() ? this.pairStatsHtml() : "";
    if (!b || (!stats && !(this.inds && this.inds.length))) { if (box.innerHTML) box.innerHTML = ""; return; }
    const m = this.market || { price_decimals: this.pairDec || 6 };
    const v = (x, k) => { const n = x.at && x.at[k] ? x.at[k].get(b.time) : undefined; return n === undefined ? "—" : x.c.type === "rsi" ? n.toFixed(1) : x.c.type === "zs" ? n.toFixed(2) : fp(n, m); };
    const html = stats + (this.inds || []).map((x) => {
      if (x.c.type === "funding") return "";
      if (x.c.type === "binance") {
        if (this.bn && this.bn.na) return `<span><i style="background:${indColor(x.c)}"></i>Binance <em>n/a</em></span>`;
        const bv = x.at && x.at[0] ? x.at[0].get(b.time) : undefined;
        if (bv === undefined) return `<span><i style="background:${indColor(x.c)}"></i>Binance <em>—</em></span>`;
        const pct = b.close > 0 ? ((b.close - bv) / bv) * 100 : 0, bps = pct * 100;
        const sign = pct >= 0 ? "+" : "−";
        const sp = `${sign}${Math.abs(pct).toFixed(2)}% · ${sign}${Math.abs(bps).toFixed(1)} bps`;
        const lt = this._lineMode ? `<span><i style="background:${cssVar("--text") || "#e6edf3"}"></i>Lighter</span>` : "";
        const bnIco = this._lineMode ? `<i class="bn-dash" style="border-color:${indColor(x.c)}"></i>` : `<i style="background:${indColor(x.c)}"></i>`;
        return `${lt}<span>${bnIco}Binance <em>${fp(bv, m)}</em> <em class="${pct >= 0 ? "up" : "down"}">(${sp})</em></span>`;
      }
      const ks = x.c.type === "bb" ? [1, 0, 2] : x.c.type === "macd" ? [0, 1] : [0];
      return `<span><i style="background:${indColor(x.c)}"></i>${esc(indLabel(x.c))} <em>${ks.map((k) => v(x, k)).join(" ")}</em></span>`;
    }).join("");
    if (box.innerHTML !== html) box.innerHTML = html;
  }

  drawMarkers() {
    const now = Date.now() / 1000;
    // events and fills older than the first candle would all pile up on it: only the loaded bars get marks
    const first = this.data.size ? this.data.keys().next().value : Infinity;
    // one discreet dot per bar that had high-impact news for this market
    const bars = new Map();
    const sym = this.market && this.market.symbol;
    for (const e of events) {
      if (!sym || !eventFor(e, sym) || impactFor(e, sym) !== "High" || e.ts > now) continue;
      const t = barStart(this.cfg.tf, e.ts);
      if (t < first) continue;
      bars.set(t, (bars.get(t) || []).concat(e));
    }
    if (!chartEls.events) bars.clear();
    this.eventBars = bars;
    const markers = [...bars.entries()].map(([time]) => ({
      time, position: "belowBar", shape: "circle", size: 0.4, color: "rgba(232,177,74,.8)",
      text: "",
    }));
    // your fills: an arrow under the bar for buys, over it for sells, one per side and bar
    this.fillBars = new Map();
    if (chartEls.fills && info.trading && !posHidden) {
      for (const f of this.fills) {
        const time = barStart(this.cfg.tf, Math.floor(f.ts / 1000));
        if (time < first) continue;
        this.fillBars.set(time, (this.fillBars.get(time) || []).concat(f));
      }
      for (const [time, fs] of this.fillBars) {
        for (const side of ["buy", "sell"]) {
          const n = fs.filter((f) => f.side === side).length;
          if (!n) continue;
          markers.push({ time, position: side === "buy" ? "belowBar" : "aboveBar", shape: side === "buy" ? "arrowUp" : "arrowDown",
            color: side === "buy" ? C.green : C.red, size: 0.8, text: n > 1 ? `${side === "buy" ? "B" : "S"}×${n}` : side === "buy" ? "B" : "S" });
        }
      }
    }
    this.markers.setMarkers(markers.sort((a, b) => a.time - b.time));
  }

  // this market's latest fills (100), merged per order; at most every 20 s unless something just happened
  async loadFills(fresh = false) {
    const m = this.market;
    if (!m || !info.trading || !chartEls.fills) { if (this.fills.length) { this.fills = []; this.drawMarkers(); } return; }
    if (!fresh && this.fillsFor === m.id && Date.now() - (this.fillsAt || 0) < 20000) return;
    this.fillsAt = Date.now();
    this.fillsFor = m.id;
    const list = await api(`/trades?market_id=${m.id}`).catch(() => null);
    if (!list || this.market !== m) return;
    const fills = aggregateTrades(list.filter((f) => f.market_id === m.id));
    if (JSON.stringify(fills) === JSON.stringify(this.fills)) return;
    this.fills = fills;
    this.drawMarkers();
  }

  // box with the events behind a dot, shown while the pointer is on or near it
  // reach: extra room around the mark for a finger
  renderEventTip(p, bar, reach = 0) {
    const tip = $(".ev-tip", this.el);
    const fx = bar && p && p.paneIndex > 0 && (this.inds || []).find((x) => x.c.type === "funding" && x.pane === p.paneIndex);
    if (fx) {
      const top = this.chart.panes()[fx.pane].getHTMLElement().getBoundingClientRect().top - this.el.getBoundingClientRect().top;
      return this.placeTip(tip, { ...p, point: { x: p.point.x, y: p.point.y + top } }, this.fundingTip(fx, bar.time));
    }
    const evs = bar && this.eventBars.get(bar.time);
    const fs = bar && this.fillBars.get(bar.time);
    const lowY = bar && this.series.priceToCoordinate(bar.low), highY = bar && this.series.priceToCoordinate(bar.high);
    const nearLow = lowY !== null && p.point && p.point.y >= lowY - 6 - reach && p.point.y <= lowY + 34 + reach;
    const nearHigh = highY !== null && p.point && p.point.y <= highY + 6 + reach && p.point.y >= highY - 34 - reach;
    const showFills = fs && ((nearLow && fs.some((f) => f.side === "buy")) || (nearHigh && fs.some((f) => f.side === "sell")));
    if (!showFills && (!evs || !nearLow)) {
      const bx = p && p.point && this.breakoutTip(p.point);
      if (bx) return this.placeTip(tip, p, bx);
      tip.classList.add("hidden");
      return;
    }
    // the arrows under the bar are its buys, the ones over it its sells
    if (showFills) return this.placeTip(tip, p, this.fillTip(fs.filter((f) => (f.side === "buy" ? nearLow : nearHigh))));
    const m = this.market;
    let prev = null; // previous bar (bars are not all the same length on 1W / 1M)
    for (const [t, c] of this.data) { if (t >= bar.time) break; prev = c; }
    const before = prev ? prev.close : null, after = bar.close;
    const move = before ? ((after - before) / before) * 100 : null;
    tip.innerHTML = evs.sort((a, b) => a.ts - b.ts).map((e) => `
        <div class="ev">
          <div class="ev-t"><span class="imp ${impactFor(e, m.symbol)}"></span>${evLabel(e)}</div>
          <div class="ev-s">${new Date(e.ts * 1000).toLocaleString(LOCALE, { weekday: "short", day: "numeric", month: "short", ...(e.approx ? {} : { hour: "2-digit", minute: "2-digit" }) })}${e.forecast || e.previous || e.when ? " · " + eventDetail(e) : ""}</div>
        </div>`).join("") +
      (move !== null ? `<div class="ev-move">${t("Candela {tf}: {move} · chiusura {close}", { tf: tfLabel(this.cfg.tf), move: `<b class="${cls(move)}">${fpct(move)}</b>`, close: fp(after, m) })}</div>` : "");
    this.placeTip(tip, p);
  }

  // the Funding pane's own legend, at its top left: the rate and your funding at the bar under the pointer
  renderFundLegend(b) {
    const box = $(".fund-leg", this.el), x = (this.inds || []).find((y) => y.c.type === "funding");
    const pane = x && b && this.chart.panes()[x.pane];
    if (!pane || !pane.getHTMLElement()) { box.classList.add("hidden"); return; }
    const r = x.at && x.at[0].get(b.time), mine = x.at && x.at[1].get(b.time);
    const html = `<span>Funding <em class="${cls(r || 0)}">${r === undefined ? "—" : `${r >= 0 ? "+" : ""}${r.toFixed(4)}%`}</em> ${t("all'ora")}</span>` +
      (mine === undefined ? "" : `<span><i style="background:${indColor(x.c)}"></i>${t(x.pos ? "funding della posizione" : "il tuo funding")} <em class="${cls(mine)}">${mine >= 0 ? "+" : "−"}$${Math.abs(mine).toFixed(2)}</em></span>`);
    if (box.innerHTML !== html) box.innerHTML = html;
    const top = pane.getHTMLElement().getBoundingClientRect().top - this.el.getBoundingClientRect().top;
    box.style.top = Math.round(top + 4) + "px";
    box.classList.remove("hidden");
  }

  // a bar of the Funding pane: the rate and who paid it, then what you paid or received in that bar and in all
  fundingTip(x, time) {
    const r = x.at && x.at[0].get(time), mine = x.bar && x.bar.get(time), total = x.at && x.at[1].get(time);
    const usd = (v) => `<b class="${cls(v)}">${v >= 0 ? "+" : "−"}$${Math.abs(v).toFixed(2)}</b>`;
    const when = new Date(time * 1000).toLocaleString(LOCALE, { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
    const rows = [`<div class="ev-t">Funding <b class="${cls(r || 0)}">${r === undefined ? "—" : `${r >= 0 ? "+" : ""}${r.toFixed(4)}%`}</b> ${t("all'ora")}</div>`,
      `<div class="ev-s">${when} · ${t("candela {tf}", { tf: tfLabel(this.cfg.tf) })}${r ? ` · ${t(r > 0 ? "i long pagano gli short" : "gli short pagano i long")}` : ""}</div>`];
    if (mine !== undefined) rows.push(`<div class="ev-s fill-pnl">${t(mine >= 0 ? "Hai ricevuto" : "Hai pagato")} ${usd(mine)} ${t("in questa candela")}</div>`);
    else if (x.unread && time < x.unread) rows.push(`<div class="ev-s">${t("I tuoi pagamenti così vecchi non sono stati letti")}</div>`);
    else if (info.trading) rows.push(`<div class="ev-s">${t("Nessun pagamento tuo in questa candela")}</div>`);
    if (total !== undefined) rows.push(`<div class="ev-move">${x.pos ? t("Funding della posizione fin qui") : t("Il tuo funding, totale dal {d}", { d: new Date(x.since * 1000).toLocaleDateString(LOCALE, { day: "numeric", month: "short" }) })}: ${usd(total)}</div>`);
    return `<div class="ev">${rows.join("")}</div>`;
  }

  // the fills on a bar: side, size, average price, maker/taker, time and the PnL they realized
  fillTip(fs) {
    const m = this.market;
    return fs.sort((a, b) => a.ts - b.ts).map((f) => `
        <div class="ev fill">
          <div class="ev-t"><b class="${f.side === "buy" ? "up" : "down"}">${f.side === "buy" ? "Buy" : "Sell"}</b> ${fsize(f.size, m)} ${esc(m.symbol)} @ ${fp(f.price, m)}</div>
          <div class="ev-s">${new Date(f.ts).toLocaleString(LOCALE, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })} · ${esc(f.role)}${f.fills > 1 ? ` · ${t("{n} fill", { n: f.fills })}` : ""}</div>
          ${this.fillResult(f)}
        </div>`).join("");
  }

  // a closing fill's result: its PnL, the fee it paid and what is left; an opening one, its fee
  fillResult(f) {
    const fee = f.fee > 0.005 ? f.fee : 0;
    if (!f.pnl) return fee ? `<div class="ev-s">${t("Commissione")} ${fusd(fee)}</div>` : "";
    const net = f.pnl - fee;
    return `<div class="ev-s fill-pnl">PnL <b class="${cls(f.pnl)}">${f.pnl > 0 ? "+" : ""}${fusd(f.pnl)}</b>` +
      (fee ? ` · ${t("commissione")} ${fusd(fee)} · ${t("netto")} <b class="${cls(net)}">${net > 0 ? "+" : ""}${fusd(net)}</b>` : "") + `</div>`;
  }

  placeTip(tip, p, html) {
    if (html !== undefined) tip.innerHTML = html;
    tip.classList.remove("hidden");
    const w = this.el.clientWidth, h = this.el.clientHeight;
    const tw = tip.offsetWidth, th = tip.offsetHeight;
    let x = p.point.x + 14, y = p.point.y + 14;
    if (x + tw > w - 70) x = p.point.x - tw - 14;
    if (y + th > h - 30) y = p.point.y - th - 14;
    tip.style.left = Math.max(6, x) + "px";
    tip.style.top = Math.max(6, y) + "px";
  }

  // ---------- event trades in breakout mode: the range before the event and the window after it ----------
  drawBreakouts() {
    const m = this.market, out = [];
    if (m && !this.pair && chartEls.evbox) {
      for (const r of breakoutsOn(m.id)) {
        const rg = ruleRange(r);
        out.push({ rule: r, from: r.event_ts - (r.range_minutes || 15) * 60, at: r.event_ts, until: r.event_ts + (r.window_minutes || 30) * 60,
          hi: rg ? rg.hi : null, lo: rg ? rg.lo : null, fixed: !!(rg && rg.fixed), done: r.status === "done", buf: (r.buffer_pct ?? 0.05) / 100 });
      }
    }
    const key = JSON.stringify(out.map(({ rule, ...b }) => ({ id: rule.id, ...b })));
    if (key === this.boxesKey) return false;
    this.boxesKey = key;
    this.boxes = out;
    this.breakout.set(out);
    return true;
  }

  // x of a moment, also inside a bar and past the last one (the window after an event is still to come)
  xAt(t) {
    if (!this.last || !this.data.size) return null;
    const ts = this.chart.timeScale(), sec = TF_SECS[this.cfg.tf] || 60;
    const first = this.data.keys().next().value, last = this.last.time, bar = barStart(this.cfg.tf, t);
    const from = t < first ? first : bar <= last && this.data.has(bar) ? bar : last;
    const x = ts.timeToCoordinate(from);
    if (x === null) return null;
    // whole bars only: the library maps a fractional logical index to 0, so the bar width does the rest
    const base = Math.round(ts.coordinateToLogical(x)), step = ts.logicalToCoordinate(base + 1) - ts.logicalToCoordinate(base);
    return x + step * (Math.max(0, (t - from) / sec) - 0.5);
  }

  paintBreakout(c, size, b) {
    const x0 = this.xAt(b.from), x1 = this.xAt(b.at), x2 = this.xAt(b.until);
    if (x0 === null || x1 === null) return;
    const amber = cssVar("--amber") || "#e8b14a", w = Math.max(2, x1 - x0), line = Math.round(x1) + 0.5;
    const y = (v) => this.series.priceToCoordinate(v);
    c.save();
    c.lineWidth = 1;
    if (b.done) c.globalAlpha = 0.5;
    // the event's moment
    c.strokeStyle = amber;
    c.setLineDash([3, 3]);
    c.beginPath(); c.moveTo(line, 0); c.lineTo(line, size.height); c.stroke();
    const yh = b.hi ? y(b.hi) : null, yl = b.lo ? y(b.lo) : null;
    if (yh !== null && yl !== null) {
      // the range: fixed by the engine at the event, or still forming (dashed)
      c.fillStyle = amber;
      c.globalAlpha = (b.done ? 0.5 : 1) * (b.fixed ? 0.16 : 0.09);
      c.fillRect(x1 - w, yh, w, yl - yh);
      c.globalAlpha = b.done ? 0.5 : 1;
      c.setLineDash(b.fixed ? [] : [4, 3]);
      c.strokeRect(Math.round(x1 - w) + 0.5, Math.round(yh) + 0.5, Math.round(w), Math.round(yl - yh));
      if (!b.done && x2 !== null) {
        // the window: where it enters, until it expires
        const yu = y(b.hi * (1 + b.buf)), yd = y(b.lo * (1 - b.buf));
        if (yu !== null && yd !== null) {
          c.fillStyle = amber;
          c.globalAlpha = 0.05;
          c.fillRect(x1, yu, x2 - x1, yd - yu);
          c.globalAlpha = 1;
          c.setLineDash([4, 3]);
          for (const [yy, col] of [[yu, C.green], [yd, C.red]]) {
            c.strokeStyle = col;
            c.beginPath(); c.moveTo(x1, Math.round(yy) + 0.5); c.lineTo(x2, Math.round(yy) + 0.5); c.stroke();
          }
          c.strokeStyle = amber;
          c.setLineDash([1, 3]);
          c.beginPath(); c.moveTo(Math.round(x2) + 0.5, yu); c.lineTo(Math.round(x2) + 0.5, yd); c.stroke();
        }
      }
    } else {
      // not forming yet: the minutes the range will cover
      c.fillStyle = amber;
      c.globalAlpha = 0.06;
      c.fillRect(x1 - w, 0, w, size.height);
    }
    c.globalAlpha = b.done ? 0.5 : 1;
    c.setLineDash([]);
    c.fillStyle = amber;
    c.font = "10px JetBrains Mono, monospace";
    // over the range's top left corner (the top of the chart is the legend's)
    c.fillText("⚡ Breakout", x1 - w, yh !== null && yl !== null ? Math.max(40, yh - 5) : 40);
    c.restore();
  }

  // what a box is, under the pointer: event, range, entry levels and expiry
  breakoutTip(pt) {
    const m = this.market;
    for (const b of this.boxes) {
      const x0 = this.xAt(b.from), x1 = this.xAt(b.at), x2 = this.xAt(b.until);
      if (x0 === null || x1 === null) continue;
      const right = b.hi && !b.done && x2 !== null ? x2 : x1 + 4;
      if (pt.x < Math.min(x0, x1 - 2) - 2 || pt.x > right + 2) continue;
      if (b.hi && b.lo) {
        const top = this.series.priceToCoordinate(b.done ? b.hi : b.hi * (1 + b.buf)), bot = this.series.priceToCoordinate(b.done ? b.lo : b.lo * (1 - b.buf));
        if (top !== null && bot !== null && (pt.y < top - 8 || pt.y > bot + 8)) continue;
      }
      const r = b.rule, hm = (ts) => new Date(ts * 1000).toLocaleTimeString(LOCALE, { hour: "2-digit", minute: "2-digit" });
      const lines = [`${new Date(r.event_ts * 1000).toLocaleString(LOCALE, { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })} · ${t(EV_STATUS[r.status] || r.status)}`];
      if (b.hi && b.lo) {
        lines.push(t(b.fixed ? "Range {lo} – {hi}" : "Range {lo} – {hi} (si sta formando)", { lo: fp(b.lo, m), hi: fp(b.hi, m) }));
        if (!b.done) lines.push(`<b class="up">${t("Long sopra {p}", { p: fp(b.hi * (1 + b.buf), m) })}</b> · <b class="down">${t("Short sotto {p}", { p: fp(b.lo * (1 - b.buf), m) })}</b>`);
      } else lines.push(t("Range dei {n} minuti prima dell'evento", { n: r.range_minutes || 15 }));
      if (!b.done) lines.push(t("Scade alle {t}", { t: hm(b.until) }));
      return `<div class="ev"><div class="ev-t">⚡ Breakout · ${esc(r.event_title || "")}</div>${lines.map((l) => `<div class="ev-s">${l}</div>`).join("")}</div>`;
    }
    return null;
  }

  // price lines picked in the Chart elements menu: position, liquidation, open orders, managed stop, mark
  drawLines() {
    if (this.drag || this.hold) return; // don't pull a line from under the pointer; redrawn when the drag ends
    for (const l of this.lines) this.series.removePriceLine(l);
    this.lines = [];
    this.dragOrders = [];
    this.stopLine = this.markLine = null;
    this.trailPrices = []; // the managed stop's own lines (stop, "trailing from here", BE), for the right-click menu
    const m = this.market;
    if (this.pair || !m) this.renderTag(null);
    if (this.pair) return this.drawPairLines();
    if (!m) return;
    const add = (o) => { const l = this.series.createPriceLine({ lineWidth: 1, lineStyle: 0, ...o, title: lineTitle(o.title) }); this.lines.push(l); return l; };
    const pos = shown().find((p) => p.market_id === m.id);
    const s = pos && stops[m.id];
    this.posPrice = pos && (chartEls.position || chartEls.pnl) ? pos.entry : null;
    const side = pos && `${pos.size > 0 ? "LONG" : "SHORT"} ${fsize(pos.size, m)}`;
    this.renderTag(chartEls.pnl ? pos : null, m);
    if (pos && chartEls.pnl) {
      // the entry line in the PnL's colour; the tag on its left says the rest
      this.lines.push(this.series.createPriceLine({ price: pos.entry, color: pos.upnl >= 0 ? C.green : C.red, lineWidth: 1, lineStyle: 2, title: "" }));
    } else if (pos && chartEls.position) add({ price: pos.entry, color: cssVar("--blue"), lineStyle: 2, title: side });
    if (pos && pos.liq && chartEls.liq) add({ price: pos.liq, color: C.red, lineStyle: 1, title: "LIQ" });
    // Advanced: where closing all of it leaves nothing, after the fees and the funding paid (only when that isn't the entry)
    const be = pos && chartEls.breakeven && this.adv() ? breakEven(pos, m) : null;
    // named even with the lines' text off: a dotted line by the entry says nothing on its own
    if (be && Math.abs(be - pos.entry) >= 10 ** -decimals(m)) this.lines.push(this.series.createPriceLine({ price: be, color: cssVar("--text-2"), lineWidth: 1, lineStyle: 3, title: t("PAREGGIO") }));
    if (chartEls.orders) {
      const tick = 10 ** -decimals(m);
      for (const o of openOrders[m.id] || []) {
        const kind = orderKind(o);
        if (posHidden && o.reduce_only) continue; // a position's SL, TP…
        if (kind === "TWAP") continue; // it has no level on the chart: it fills over time, in the orders table
        // the managed stop's own order is drawn by the stop line below
        if (chartEls.stop && kind === "SL" && isManagedStop(o, s, tick)) continue;
        const price = o.trigger_price || o.price;
        const line = add({ price, color: kind === "SL" ? C.red : kind === "TP" ? C.green : cssVar("--text-2"),
          lineStyle: kind === "LIMIT" ? 0 : 2, title: `${kind} ${fsize(o.remaining, m)}` });
        if (!workingOf(o)) this.dragOrders.push({ line, price, label: kind, order: o }); // those move by themselves
      }
    }
    if (pos && s && chartEls.stop) {
      const dir = Math.sign(pos.size), amber = cssVar("--amber"), lev = pos.leverage || 1;
      // activation and breakeven are PnL % on margin: the price moves that much divided by the leverage
      const at = (pct) => pos.entry * (1 + dir * pct / 100 / lev);
      if (s.stop) this.stopLine = add({ price: s.stop, color: amber, lineWidth: 2, title: this.stopTitle(s) });
      else if (s.trail_activate_pct) add({ price: at(s.trail_activate_pct), color: amber, lineStyle: 2, title: t("trailing da qui") });
      if (s.breakeven_at_pct && (!s.stop || (s.stop - pos.entry) * dir < 0)) add({ price: at(s.breakeven_at_pct), color: amber, lineStyle: 3, title: "BE" });
      this.trailPrices = [s.stop || (s.trail_activate_pct ? at(s.trail_activate_pct) : null), s.breakeven_at_pct ? at(s.breakeven_at_pct) : null].filter(Boolean);
    }
    // a hidden position keeps its levels' room on the price axis, unseen: a liquidation at 105.20 or an SL at
    // 1,020 makes the axis wider than the candles' own prices, and without them it narrowed and the chart shifted
    if (posHidden && account) {
      const hp = account.positions.find((p) => p.market_id === m.id && p.size);
      const ghost = (price) => { if (price) this.lines.push(this.series.createPriceLine({ price, color: "transparent", lineVisible: false, title: "",
        axisLabelColor: "transparent", axisLabelTextColor: "transparent" })); };
      if (hp && (chartEls.position || chartEls.pnl)) ghost(hp.entry);
      if (hp && hp.liq && chartEls.liq) ghost(hp.liq);
      if (hp && stops[m.id] && chartEls.stop) ghost(stops[m.id].stop);
      if (chartEls.orders) for (const o of openOrders[m.id] || []) if (o.reduce_only && orderKind(o) !== "TWAP") ghost(o.trigger_price || o.price);
    }
    if (chartEls.alerts) {
      for (const a of alerts.filter((x) => x.market_id === m.id)) {
        const line = add({ price: a.price, color: cssVar("--blue"), lineStyle: 1, title: `ALERT ${a.dir > 0 ? "≥" : "≤"}` });
        this.dragOrders.push({ line, price: a.price, label: "ALERT", alert: a });
      }
    }
    if (chartEls.evbox) {
      // a breakout waiting in its window: the two prices that open it, on the price scale
      for (const r of breakoutsOn(m.id)) {
        const rg = ruleRange(r), buf = (r.buffer_pct ?? 0.05) / 100;
        if (r.status !== "window" || !rg || !rg.fixed) continue;
        add({ price: rg.hi * (1 + buf), color: C.green, lineStyle: 2, lineVisible: false, title: "Breakout long" });
        add({ price: rg.lo * (1 - buf), color: C.red, lineStyle: 2, lineVisible: false, title: "Breakout short" });
      }
    }
    const q = prices[m.id];
    if (chartEls.mark && q && q.mark) this.markLine = add({ price: q.mark, color: cssVar("--muted"), lineStyle: 3, title: "MARK" });
  }

  // provisional lines from the order ticket, on the selected chart only; faded and dotted to tell them from real orders
  drawPreview() {
    if (this.drag) return;
    for (const l of this.previewLines || []) this.series.removePriceLine(l);
    this.previewLines = [];
    this.dragPreview = [];
    this.previewTrail = [];
    const d = ticketDraft, m = this.market;
    if (!d || !m || d.market !== m.id || this.idx !== activeIdx || !(chartEls.preview || this.adv())) return;
    const colour = { limit: cssVar("--text-2"), sl: C.red, tp: C.green, trail: cssVar("--amber") };
    const add = (price, color, title, style = 1, named = false) => {
      if (!(price > 0)) return null;
      const line = this.series.createPriceLine({ price, color: fade(color), lineWidth: 1, lineStyle: style, title: named ? title : lineTitle(title) });
      this.previewLines.push(line);
      return line;
    };
    for (const l of chartEls.preview ? d.lines : []) {
      const line = add(l.price, colour[l.kind], l.title, l.dashed ? 3 : 1);
      if (line && l.kind !== "trail" && !l.fixed) this.dragPreview.push({ line, price: l.price, label: l.label || l.kind.toUpperCase(), kind: l.kind, input: l.input, preview: true });
      if (line && l.kind === "trail") this.previewTrail.push(l.price);
    }
    // named even with the lines' text off: the margin is in it
    if (d.liq) add(d.liq, C.red, d.margin ? t("LIQ dopo l'ordine · margine {m}", { m: fusd(d.margin) }) : t("LIQ stimata"), 3, !!d.margin);
  }

  // Drag SL/TP/limit lines with the mouse. Ticket preview lines fill the ticket fields; real orders show a
  // small "Move / Cancel" box by the line and only change on Lighter after Move. The trailing stop isn't draggable.
  wireDrag() {
    const box = $(".chart", this.el);
    const yOf = (e) => e.clientY - box.getBoundingClientRect().top;
    const near = (y, reach = 6) => { // closest draggable line within reach of the pointer (wider for a finger)
      let best = null, gap = reach;
      for (const d of [...this.dragOrders, ...this.dragPreview]) {
        const ly = this.series.priceToCoordinate(d.price);
        if (ly !== null && Math.abs(ly - y) < gap) { best = d; gap = Math.abs(ly - y); }
      }
      return best;
    };
    const start = (d) => {
      this.drag = { ...d, from: d.price, to: d.price };
      this.chart.applyOptions({ handleScroll: false, handleScale: false });
      document.body.classList.add("dragging-line");
    };
    const move = (y) => {
      const p = this.series.coordinateToPrice(y);
      if (p === null || p <= 0) return;
      const fm = this.market || { price_decimals: this.pairDec || 6 }; // a spread's ratio has its own decimals
      const price = +p.toFixed(decimals(fm));
      this.drag.to = price;
      this.drag.line.applyOptions({ price, title: lineTitle(`${this.drag.label} → ${fp(price, fm)}`) }); // the axis shows the price anyway
    };
    // capture phase: the chart never sees a press that grabs a line, so it doesn't pan at the same time
    box.addEventListener("mousedown", (e) => {
      if (e.button !== 0 || this.hold) return;
      const d = near(yOf(e));
      if (!d) return;
      e.preventDefault();
      e.stopPropagation();
      start(d);
    }, true);
    box.addEventListener("mousemove", (e) => {
      if (!this.drag) box.style.cursor = !this.hold && near(yOf(e)) ? "ns-resize" : "";
    });
    document.addEventListener("mousemove", (e) => { if (this.drag && !this.touchDrag) move(yOf(e)); });
    document.addEventListener("mouseup", (e) => { if (!this.touchDrag) this.endDrag(yOf(e)); });
    // a finger: a touch on a line drags it; a press held still elsewhere opens the chart's menu
    const finger = (e) => e.touches[0] || e.changedTouches[0];
    box.addEventListener("touchstart", (e) => {
      if (e.touches.length !== 1 || this.hold) return;
      const tch = finger(e), y = tch.clientY - box.getBoundingClientRect().top;
      const d = near(y, 16);
      if (d) {
        e.preventDefault();
        e.stopPropagation();
        this.touchDrag = true;
        start(d);
        return;
      }
      clearTimeout(this.pressTimer);
      this.press = { x: tch.clientX, y: tch.clientY };
      this.pressTimer = setTimeout(() => {
        this.press = null;
        box.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: tch.clientX, clientY: tch.clientY }));
      }, 550);
    }, { capture: true, passive: false });
    document.addEventListener("touchmove", (e) => {
      const tch = finger(e);
      if (this.press && Math.hypot(tch.clientX - this.press.x, tch.clientY - this.press.y) > 10) { clearTimeout(this.pressTimer); this.press = null; }
      if (!this.drag || !this.touchDrag) return;
      e.preventDefault();
      move(tch.clientY - box.getBoundingClientRect().top);
    }, { passive: false });
    document.addEventListener("touchend", (e) => {
      clearTimeout(this.pressTimer);
      this.press = null;
      if (!this.touchDrag) return;
      this.touchDrag = false;
      this.endDrag(finger(e).clientY - box.getBoundingClientRect().top);
    });
    $(".drag-ok", this.el).addEventListener("click", (e) => {
      const b = e.target.closest("[data-mv]");
      if (b) this.endMove(b.dataset.mv === "ok");
    });
  }

  // a line let go: a ticket line fills its field, an alert or pair stop moves at once, an order asks first
  endDrag(y) {
      const d = this.drag;
      if (!d) return;
      this.drag = null;
      this.chart.applyOptions({ handleScroll: true, handleScale: true });
      document.body.classList.remove("dragging-line");
      if (d.to === d.from) { this.drawLines(); this.drawPreview(); return; }
      if (d.alert) { moveAlert(d.alert.id, d.to); return; }
      if (d.pairStop) { setPairStop(d.pairStop.id, d.pairStop.k, d.pairStop.inv ? 1 / d.to : d.to); return; }
      if (d.preview) {
        (d.input || $({ sl: "#tkSl", tp: "#tkTp", limit: "#tkPrice" }[d.kind])).value = d.to;
        this.drawLines();
        updateTicketSummary();
        return;
      }
      const pos = d.order && orderKind(d.order) === "SL" && account && account.positions.find((p) => p.market_id === d.order.market_id);
      if (pos && d.order.is_ask === pos.size > 0 && slPastLiq(pos, d.to)) {
        this.drawLines();
        return toast(`SL: ${pastLiqText(pos.liq, this.market)}`, true);
      }
      this.askMove(d, y);
  }

  askMove(d, y) {
    const m = this.market;
    this.hold = d;
    const chip = $(".drag-ok", this.el);
    chip.innerHTML = `<span>${esc(d.label)} ${fp(d.from, m)} → <b>${fp(d.to, m)}</b></span>
      <button data-mv="ok">${t("Sposta")}</button><button data-mv="no">${t("Annulla")}</button>`;
    chip.style.top = Math.max(4, Math.min(this.el.clientHeight - 40, y - 15)) + "px";
    chip.classList.remove("hidden");
  }

  async endMove(ok) {
    const d = this.hold;
    if (!d) return;
    const chip = $(".drag-ok", this.el);
    if (ok) {
      chip.querySelectorAll("button").forEach((b) => (b.disabled = true));
      try {
        await api("/move_order", { method: "POST", body: JSON.stringify({ market_id: d.order.market_id, order_index: d.order.order_index, price: d.to }) });
        toast(t("{kind} spostato a {price}", { kind: d.label, price: fp(d.to, this.market) }));
      } catch (err) { toast(err.message, true); }
    }
    this.hold = null;
    chip.classList.add("hidden");
    this.drawLines(); // back to where the order really is until the refresh below shows the new level
    if (ok) loadOrders(true);
  }

  // Right-click on the chart: what can go at that price. A limit entry and the ticket's SL/TP fill the
  // ticket (sent from there, with its confirm); the open position's SL/TP is set or moved at once.
  wireOrderMenu() {
    const box = $(".chart", this.el), menu = $(".chart-menu", this.el);
    box.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      if (this.hold || this.drag) return;
      if (Date.now() - (this.menuAt || 0) < 800) return; // a long press can fire it twice
      this.menuAt = Date.now();
      const y = e.clientY - box.getBoundingClientRect().top;
      const raw = this.series.coordinateToPrice(y);
      const m = this.market;
      if (raw !== null && raw > 0 && this.pair) return this.openPairMenu(e, raw, y, e.clientX - box.getBoundingClientRect().left);
      if (raw === null || raw <= 0 || !m) return;
      setActive(this.idx);
      this.menuPrice = +raw.toFixed(decimals(m));
      const x = e.clientX - box.getBoundingClientRect().left;
      const items = [...this.drawings.menuItems(x, y), ...this.lineMenuItems(m, y), ...this.orderMenuItems(m, this.menuPrice)];
      if (!items.length) return;
      menu.innerHTML = `<div class="cm-price">${fp(this.menuPrice, m)}</div>` + items.map((it, i) =>
        `<button data-cm="${i}" class="${it.cls || ""}${it.line && !(items[i + 1] || {}).line ? " line-last" : ""}">${esc(it.label)}${it.note ? `<small>${esc(it.note)}</small>` : ""}</button>`).join("");
      this.menuItems = confirmOnTouch(items);
      menu.classList.remove("hidden");
      const r = this.el.getBoundingClientRect(), w = menu.offsetWidth, h = menu.offsetHeight;
      menu.style.left = Math.max(4, Math.min(r.width - w - 4, e.clientX - r.left + 2)) + "px";
      menu.style.top = Math.max(4, Math.min(r.height - h - 4, e.clientY - r.top + 2)) + "px";
    });
    menu.addEventListener("click", (e) => {
      const b = e.target.closest("[data-cm]");
      if (!b) return;
      const it = this.menuItems[+b.dataset.cm];
      if (it.confirm && !b.classList.contains("armed")) { // a second click on the same item does it
        b.classList.add("armed");
        b.innerHTML = `${esc(it.confirm)}<small>${t("clicca di nuovo")}</small>`;
        return;
      }
      this.closeOrderMenu();
      it.run();
    });
    menu.addEventListener("mousedown", (e) => e.stopPropagation());
    // any press outside it closes it, a finger too: on a chart the touch never becomes a mousedown
    document.addEventListener("pointerdown", (e) => { if (!e.target.closest(".chart-menu")) this.closeOrderMenu(); }, true);
    document.addEventListener("keydown", (e) => { if (e.key === "Escape") this.closeOrderMenu(); });
    box.addEventListener("wheel", () => this.closeOrderMenu(), { passive: true });
  }

  closeOrderMenu() { $(".chart-menu", this.el).classList.add("hidden"); }

  // Mouse wheel over the price scale: up stretches the prices (taller candles), down squeezes them; the
  // chart keeps fitting the price as it moves. A double click on the scale goes back to the normal fit.
  wirePriceZoom() {
    const box = $(".chart", this.el);
    // the scale refits only when its options change: switch the autoscale off and on again
    const refit = () => { const ps = this.chart.priceScale("right"); ps.applyOptions({ autoScale: false }); ps.applyOptions({ autoScale: true }); };
    const onScale = (e) => e.clientX - box.getBoundingClientRect().left > box.clientWidth - this.chart.priceScale("right").width();
    box.addEventListener("wheel", (e) => {
      if (!onScale(e)) return;
      e.preventDefault();
      e.stopPropagation(); // the chart itself would zoom time
      this.yZoom = Math.min(20, Math.max(0.05, this.yZoom * (e.deltaY > 0 ? 1.1 : 1 / 1.1)));
      refit();
    }, { capture: true, passive: false });
    box.addEventListener("dblclick", (e) => { if (onScale(e)) { clearTimeout(pick); this.yZoom = 1; refit(); } }, true);
    // a click on the scale, with a limit price in the ticket: that price. A drag stretches the scale and a double
    // click refits it, so the click waits a moment to be sure it is one
    let down = null, pick = 0;
    box.addEventListener("pointerdown", (e) => {
      clearTimeout(pick);
      down = e.button === 0 && onScale(e) && !this.hold ? { x: e.clientX, y: e.clientY } : null;
    }, true);
    box.addEventListener("pointerup", (e) => {
      const d = down, m = this.market;
      down = null;
      if (!d || !m || this.pair || !info.trading || !hasLimitField() || Math.hypot(e.clientX - d.x, e.clientY - d.y) > 3) return;
      const raw = this.series.coordinateToPrice(e.clientY - box.getBoundingClientRect().top);
      if (!(raw > 0)) return;
      pick = setTimeout(() => {
        if (activeMarket() !== m || !hasLimitField()) return;
        $("#tkPrice").value = raw.toFixed(decimals(m));
        updateTicketSummary();
      }, 280);
    }, true);
  }

  openPairMenu(e, raw, y, x) {
    setActive(this.idx);
    const d = this.pairDec || 6, price = +raw.toFixed(d);
    const items = [...this.drawings.menuItems(x, y), ...this.pairMenuItems(price, y)];
    if (!items.length) return;
    const menu = $(".chart-menu", this.el);
    menu.innerHTML = `<div class="cm-price">${fp(price, { price_decimals: d })}</div>` + items.map((it, i) =>
      `<button data-cm="${i}" class="${it.cls || ""}${it.line && !(items[i + 1] || {}).line ? " line-last" : ""}">${esc(it.label)}${it.note ? `<small>${esc(it.note)}</small>` : ""}</button>`).join("");
    this.menuItems = confirmOnTouch(items);
    menu.classList.remove("hidden");
    const r = this.el.getBoundingClientRect();
    menu.style.left = Math.max(4, Math.min(r.width - menu.offsetWidth - 4, e.clientX - r.left + 2)) + "px";
    menu.style.top = Math.max(4, Math.min(r.height - menu.offsetHeight - 4, e.clientY - r.top + 2)) + "px";
  }

  // the line under the pointer (within 6 px), if any: what can be done to it comes first in the menu
  lineMenuItems(m, y) {
    const near = (price) => { const ly = price > 0 ? this.series.priceToCoordinate(price) : null; return ly !== null && Math.abs(ly - y) <= 6; };
    const items = [];
    for (const d of this.dragOrders.filter((x) => near(x.price))) {
      if (d.alert) {
        items.push({ line: true, cls: "alert", label: t("Togli l'alert a {price}", { price: fp(d.alert.price, m) }), run: () => removeAlert(d.alert.id) });
        continue;
      }
      const o = d.order, kind = orderKind(o);
      const label = kind === "LIMIT" ? t("Annulla il limit {side} {size} a {price}", { side: o.is_ask ? "Sell" : "Buy", size: fsize(o.remaining, m), price: fp(o.price, m) })
        : t("Annulla il {kind} a {price}", { kind, price: fp(o.trigger_price, m) });
      items.push({ line: true, cls: "danger", label, run: () => chartCancelOrder(o) });
    }
    for (const d of this.dragPreview.filter((x) => near(x.price))) {
      items.push({ line: true, label: t("Togli {what} dal ticket", { what: d.label }), run: () => chartClearTicket(d) });
    }
    const s = stops[m.id];
    if (s && (this.trailPrices || []).some(near)) {
      items.push({ line: true, label: s.stop ? t("Ferma il trailing (lo stop resta a {price})", { price: fp(s.stop, m) }) : t("Togli il trailing"), run: () => chartStopTrail(m) });
    }
    if ((this.previewTrail || []).some(near)) {
      items.push({ line: true, label: t("Togli il trailing dal ticket"), run: () => { $("#tkTrail").checked = false; renderTicketTrail(); } });
    }
    const pos = account && account.positions.find((p) => p.market_id === m.id);
    if (pos && info.trading && near(this.posPrice)) {
      const what = `${pos.size > 0 ? "Long" : "Short"} ${fsize(pos.size, m)} ${m.symbol}`;
      items.push({ line: true, cls: "danger", label: t("Chiudi la posizione ({what})", { what }), confirm: t("Conferma: chiudi {what} a mercato", { what }),
        run: () => chartClosePosition(pos) });
    }
    return items;
  }

  orderMenuItems(m, price) {
    const q = prices[m.id], last = (q && (q.last || q.mark)) || (this.last && this.last.close);
    if (!last) return [];
    const above = price > last, at = fp(price, m), items = [];
    if (info.trading) {
      // a limit buys below the price and sells above it (the other way it would fill at once)
      items.push({ label: t(above ? "Sell limit a {price}" : "Buy limit a {price}", { price: at }), cls: above ? "down" : "up", note: t("nel ticket"),
        run: () => chartLimit(above ? "sell" : "buy", price) });
      // the ticket's protection on its own side of the entry
      const ref = ticket.kind === "limit" && +$("#tkPrice").value ? +$("#tkPrice").value : last;
      const side = ticket.side === "buy" ? 1 : -1;
      const isTp = (price - ref) * side > 0;
      const levels = readTpLevels();
      if (isTp && levels) {
        const n = levels.findIndex((l) => !l.price);
        if (n >= 0) items.push({ label: t("TP{n} del ticket a {price}", { n: n + 1, price: at }), note: `${ticket.side === "buy" ? "Long" : "Short"}`, run: () => chartTicketStop("tp", price, n) });
      } else items.push({ label: t(isTp ? "TP del ticket a {price}" : "SL del ticket a {price}", { price: at }), note: `${ticket.side === "buy" ? "Long" : "Short"}`, run: () => chartTicketStop(isTp ? "tp" : "sl", price) });
      // the open position's SL/TP: set now, or moved if it has one
      const pos = shown().find((p) => p.market_id === m.id);
      if (pos) {
        const k = (price - last) * Math.sign(pos.size) > 0 ? "tp" : "sl";
        const cur = positionStops(pos)[k];
        const label = cur ? t(k === "tp" ? "Sposta il TP della posizione a {price}" : "Sposta lo SL della posizione a {price}", { price: at })
          : t(k === "tp" ? "TP della posizione a {price}" : "SL della posizione a {price}", { price: at });
        items.push({ label, cls: "pos " + k, note: t("subito"), run: () => chartPositionStop(pos, k, price, cur) });
      }
    }
    // a price alert, with or without trading
    items.push({ label: t("Alert a {price}", { price: at }), cls: "alert", note: matchMedia("(hover: none)").matches ? "" : "A", run: () => addAlert(m, price) });
    return items;
  }

  // "TRAIL 1% · 0.84%": distance and current gap between the price and the managed stop
  stopTitle(s) {
    const q = prices[this.market.id], px = q && (q.last || q.mark);
    const gap = px ? ` · ${(Math.abs(px - s.stop) / px * 100).toFixed(2)}%` : "";
    return `${!autoOn() || !s.enabled ? "OFF " : ""}TRAIL ${trailLabel(s, this.market)}${gap}`;
  }

  destroy() { this.chart.remove(); this.el.remove(); }
}

function savePanels() { store("panels", panelCfg); }

// ---------- Chart elements menu: which lines and marks every chart draws ----------
// A line's text (SL PnL −$24, LONG 0.5, LIMIT…) is drawn at the chart's right edge, over the latest candles, and
// the chart makes room for it there. Off by default: the line and its price on the price axis are enough, and the
// chart doesn't move. "Text on graph lines" in Elements brings it back.
const lineTitle = (title) => (chartEls.labels ? title || "" : "");
const CHART_ELEMENTS = [
  ["labels", "Testo sulle linee del grafico"], ["orders", "Linee ordini"], ["stop", "Stop gestito"], ["position", "Linea posizione"], ["pnl", "Posizione sul grafico"],
  ["liq", "Prezzo di liquidazione"], ["mark", "Linea prezzo mark"], ["events", "Eventi macro"], ["fills", "I tuoi fill"], ["alerts", "Alert di prezzo"], ["zscore", "Z-score degli spread"], ["bubbles", "Trade grandi e liquidazioni"], ["breakeven", "Linea di pareggio"], ["evbox", "Breakout degli event trade"], ["preview", "Anteprima ticket"],
];
let chartEls = { labels: false, orders: true, stop: true, position: false, pnl: true, liq: true, mark: false, events: true, fills: true, alerts: true, zscore: true, bubbles: true, breakeven: true, evbox: true, preview: true, ...load("chartEls", {}) };
let openOrders = {}; // market id -> open orders on Lighter, shared by the chart lines and the Orders tab
const fade = (c) => (/^#[0-9a-f]{6}$/i.test(c) ? c + "b0" : c); // hex colour at ~70% for provisional lines
// a trigger order that isn't reduce-only opens a position: it is no SL or TP
// orders worked by the engine (chase, iceberg): by client order index; in paper the order says so itself
let working = {};
const workingOf = (o) => o.working || working[o.client_order_index] || null;
const orderKind = (o) => (workingOf(o) ? workingOf(o).kind.toUpperCase() : /twap/i.test(o.type) ? "TWAP" : !/stop|take/i.test(o.type) ? "LIMIT" : !o.reduce_only ? "COND" : /stop/i.test(o.type) ? "SL" : "TP");

function renderChartEls() {
  $("#elMenu").innerHTML = `<div class="caps muted">${t("Elementi del grafico")}</div>` +
    // in alphabetical order in the page's language
    CHART_ELEMENTS.map(([k, name]) => [k, t(name)]).sort((x, y) => x[1].localeCompare(y[1], LOCALE))
      .map(([k, name]) => `<button data-el="${k}" class="${chartEls[k] ? "on" : ""}"><span>${name}</span><i>✓</i></button>`).join("") +
    (info.trading ? "" : `<p class="hint">${t("Ordini e stop gestito compaiono con un'API key collegata.")}</p>`);
}

function toggleChartEl(k) {
  chartEls[k] = !chartEls[k];
  store("chartEls", chartEls);
  renderChartEls();
  panels.forEach((p) => { p.drawLines(); p.drawMarkers(); p.drawBreakouts(); });
  if (k === "zscore") panels.forEach((p) => { p.drawZ(); p.drawIndicators(); p.renderLegend(); });
  if (k === "bubbles") { syncBubbleFeed(); panels.forEach((p) => p.bubbles.update()); }
  if (k === "preview" || k === "labels") updateTicketSummary(); // the ticket's lines are drawn from there
  if (k === "orders" && chartEls.orders) fetchOpenOrders().catch(() => {});
  if (k === "fills") panels.forEach((p) => p.loadFills(true));
}

// ---------- Simple / Advanced charts ----------
// Simple: candles, your orders and positions, nothing else. Advanced: indicators and the drawing tools too.
// Switching back to Simple keeps both: they come back with Advanced.
const rawInds = load("indicators", []) || [];
const hadLegacyBn = rawInds.some((c) => c && c.type === "binance");
let indicators = rawInds.filter((c) => c && IND_TYPES[c.type]);
let binanceCfg = Object.assign({ on: false, style: "line", spread: false }, load("binanceCfg", null) || {});
if (hadLegacyBn && !binanceCfg.on) { binanceCfg.on = true; store("binanceCfg", binanceCfg); store("indicators", indicators); }
if ((qs.get("cmp") || "").toLowerCase() === "binance") { binanceCfg.on = true; binanceCfg.spread = true; }
let chartMode = (load("chartMode", indicators.length || binanceCfg.on || binanceCfg.spread ? "advanced" : "simple") === "advanced" || (qs.get("cmp") || "").toLowerCase() === "binance") ? "advanced" : "simple";
// a phone keeps its charts Simple, without the switch (CSS)
const phoneUI = () => matchMedia("(hover: none), (max-width: 768px)").matches;
function chartsAdvanced() { return chartMode === "advanced" && !phoneUI(); }

function setChartMode(mode, save = true) {
  chartMode = mode === "advanced" ? "advanced" : "simple";
  if (save) store("chartMode", chartMode);
  drawTool = null;
  renderChartMode();
  panels.forEach((p) => { p.drawings.cancel(true); p.drawZ(); p.drawIndicators(); p.renderLegend(); p.bubbles.update(); p.drawLines(); p.drawPreview(); });
  syncBubbleFeed();
}

function renderChartMode() {
  document.body.classList.toggle("charts-adv", chartsAdvanced());
  $$("#chartMode button").forEach((b) => { const on = b.dataset.cm === chartMode; b.classList.toggle("active", on); b.setAttribute("aria-checked", on); });
  if (!chartsAdvanced()) $("#indMenu").classList.add("hidden");
  renderDrawBar();
}

// ---------- Indicators menu: the same indicators on every chart ----------
const IND_COLORS = () => [cssVar("--amber"), cssVar("--blue"), "#b48cff", "#3cc8e0", "#ff7eb6", "#e0c341", "#8fd16a", "#ff9a57"];
const indColor = (c) => { if (c.hex) return c.hex; if (c.type === "binance") return "#f0b90b"; const p = IND_COLORS(); return p[(c.color || 0) % p.length]; };

// ---------- client-side Binance Futures overlay (klines + live combined WS, zero VPS load) ----------
const BINANCE_TF = { "1m": "1m", "3m": "3m", "5m": "5m", "15m": "15m", "30m": "30m", "1h": "1h", "2h": "2h", "4h": "4h", "6h": "6h", "8h": "8h", "12h": "12h", "1d": "1d", "1w": "1w" };
let bnSymsPromise = null;
function binanceSymbols() {
  if (!bnSymsPromise) {
    bnSymsPromise = fetch("https://fapi.binance.com/fapi/v1/exchangeInfo")
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => new Set((d && d.symbols || []).filter((s) => s.status === "TRADING" && s.quoteAsset === "USDT").map((s) => s.symbol)))
      .catch(() => new Set());
  }
  return bnSymsPromise;
}
// Lighter markets that go by another name on Binance, and the ones whose name there belongs to a different asset
const BN_NAMES = { WTI: "CL", BRENTOIL: "BZ", XCU: "COPPER", SKHYNIXUSD: "SKHYNIX", SAMSUNGUSD: "SAMSUNG", HYUNDAIUSD: "HYUNDAI" };
const BN_OTHERS = new Set(["BB", "PRL"]);
async function binanceResolve(sym) {
  let s = String(sym || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (!s || BN_OTHERS.has(s)) return null;
  s = BN_NAMES[s] || s;
  const set = await binanceSymbols();
  if (!set.size) return null;
  if (set.has(s + "USDT")) return { pair: s + "USDT", div: 1 };
  if (set.has("1000" + s + "USDT")) return { pair: "1000" + s + "USDT", div: 1000 };
  if (s.startsWith("1000") && set.has(s.slice(4) + "USDT")) return { pair: s.slice(4) + "USDT", div: 0.001 };
  if (set.has("1000000" + s + "USDT")) return { pair: "1000000" + s + "USDT", div: 1000000 };
  return null;
}
const bnFeed = { ws: null, key: "", timer: null };
function syncBinanceFeed() {
  const streams = new Set();
  for (const p of panels) {
    if (!p.bn || p.bn.na || !p.bn.pair || !p.bn.iv) continue;
    if (!(p.inds || []).some((x) => x.c.type === "binance")) continue;
    streams.add(`${p.bn.pair.toLowerCase()}@kline_${p.bn.iv}`);
  }
  const key = [...streams].sort().join("/");
  if (!key) {
    clearTimeout(bnFeed.timer);
    if (bnFeed.ws) { const ws = bnFeed.ws; bnFeed.ws = null; ws.onclose = ws.onmessage = null; try { ws.close(); } catch {} }
    bnFeed.key = "";
    return;
  }
  if (key === bnFeed.key && bnFeed.ws && bnFeed.ws.readyState <= 1) return;
  if (bnFeed.ws) { const ws = bnFeed.ws; bnFeed.ws = null; ws.onclose = ws.onmessage = null; try { ws.close(); } catch {} }
  bnFeed.key = key;
  // klines live under /market: without it Binance still accepts the socket, but never sends anything
  const ws = new WebSocket(`wss://fstream.binance.com/market/stream?streams=${key}`);
  bnFeed.ws = ws;
  ws.onmessage = (ev) => {
    let msg;
    try { msg = JSON.parse(ev.data); } catch { return; }
    const k = msg && msg.data && msg.data.k;
    if (!k) return;
    const pair = String(msg.data.s || "").toUpperCase(), iv = k.i, tSec = Math.floor(+k.t / 1000), raw = +k.c;
    if (!isFinite(raw) || raw <= 0) return;
    for (const p of panels) {
      if (!p.bn || p.bn.na || p.bn.pair !== pair || p.bn.iv !== iv) continue;
      const x = (p.inds || []).find((y) => y.c.type === "binance");
      if (!x) continue;
      const val = raw / p.bn.div;
      p.bn.map.set(tSec, val);
      if (p.data && p.data.has(tSec) && tSec >= (x.lastTime || 0)) {
        if (x.binance) { try { x.binance.update({ time: tSec, value: val }); } catch {} }
        if (x.at && x.at[0]) x.at[0].set(tSec, val);
        const bar = p.data.get(tSec);
        if (x.spread && bar && bar.close > 0 && val > 0) {
          try { x.spread.update({ time: tSec, value: ((bar.close - val) / val) * 10000 }); } catch {}
        }
        x.lastTime = tSec;
        p.renderIndLegend();
      }
    }
  };
  ws.onclose = () => {
    if (bnFeed.ws !== ws) return;
    bnFeed.ws = null;
    bnFeed.key = "";
    bnFeed.timer = setTimeout(syncBinanceFeed, 3000);
  };
}
const IND_PARAM_NAMES = { len: "Periodo", k: "Deviazioni standard", fast: "Media veloce", slow: "Media lenta", signal: "Segnale" };

function saveIndicators() {
  store("indicators", indicators);
  panels.forEach((p) => { p.drawIndicators(); p.renderLegend(); });
}

function addIndicator(type) {
  if (!IND_TYPES[type] || indicators.length >= IND_MAX) return;
  const used = new Set(indicators.map((c) => c.color));
  let color = 0;
  while (used.has(color) && color < IND_COLORS().length - 1) color++;
  const c = { id: Date.now().toString(36) + Math.random().toString(36).slice(2, 5), type, color };
  for (const [k, v] of IND_TYPES[type].params) c[k] = v;
  indicators.push(c);
  saveIndicators();
  renderIndMenu();
}

function binanceMenuHtml() {
  const c = binanceCfg;
  const seg = [["candles", t("Candele")], ["line", t("Linea")]]
    .map(([v, lbl]) => `<button type="button" data-bnstyle="${v}" class="${c.style === v ? "active" : ""}">${lbl}</button>`).join("");
  return `<div class="caps muted ind-add-h">Binance</div><div class="bn-cfg">`
    + `<div class="ind-row"><label class="bub-on"><input type="checkbox" data-bnspread ${c.spread ? "checked" : ""}><span>${t("Pannello spread (bps)")}</span></label></div>`
    + `<div class="ind-row"><label class="bub-on"><input type="checkbox" data-bnon ${c.on ? "checked" : ""}><span>${t("Grafico Binance")}</span></label></div>`
    + (c.on ? `<div class="ind-row"><span class="ind-name">${t("Grafico Lighter")}</span><div class="seg">${seg}</div></div>` : "")
    + `</div>`;
}
function saveBinanceCfg() {
  store("binanceCfg", binanceCfg);
  panels.forEach((p) => { p.drawIndicators(); p.renderLegend(); });
  renderIndMenu();
}
function binanceMenuEvent(e) {
  if (e.type === "click") {
    const b = e.target.closest("[data-bnstyle]");
    if (!b) return false;
    binanceCfg.style = b.dataset.bnstyle;
    saveBinanceCfg();
    return true;
  }
  if (e.type === "change") {
    const on = e.target.closest("input[data-bnon]");
    if (on) { binanceCfg.on = on.checked; saveBinanceCfg(); return true; }
    const sp = e.target.closest("input[data-bnspread]");
    if (sp) { binanceCfg.spread = sp.checked; saveBinanceCfg(); return true; }
  }
  return false;
}

function renderIndMenu() {
  const rows = indicators.map((c, i) => {
    const ty = IND_TYPES[c.type];
    const inputs = ty.params.map(([k, , min, max]) => `<input data-k="${k}" type="number" inputmode="decimal" min="${min}" max="${max}" step="${k === "k" ? 0.1 : 1}" value="${c[k]}" title="${t(IND_PARAM_NAMES[k])}" aria-label="${esc(ty.name)} · ${t(IND_PARAM_NAMES[k])}">`).join("");
    return `<div class="ind-row${ty.params.length > 1 ? " wide" : ""}" data-i="${i}"><i class="ind-sw" style="background:${indColor(c)}" title="${t("Il colore della sua linea sul grafico")}"></i><span class="ind-name">${esc(ty.name)}</span>${inputs}<button class="ind-del" data-del="${i}" title="${t("Togli")}" aria-label="${t("Togli")} ${esc(indLabel(c))}">✕</button></div>`;
  }).join("");
  const full = indicators.length >= IND_MAX;
  // one already on the charts stands out, with a tick; one without settings (VWAP, Funding) goes away at a click
  const add = Object.entries(IND_TYPES).map(([k, ty]) => {
    const on = indicators.find((c) => c.type === k), toggle = on && !ty.params.length;
    return `<button data-add="${k}" class="${on ? "on" : ""}" ${full && !toggle ? "disabled" : ""}${toggle ? ` title="${t("Togli")}"` : ""}>` +
      `<span>${esc(ty.name)}</span><small>${on ? "✓" : t(ty.overlay ? "sulle candele" : "pannello")}</small></button>`;
  }).join("");
  // which of the charts on screen are Advanced (indicators, drawings, a spread's z-score and stats)
  const ticks = panels.length > 1 || panels.some((p) => p.cfg.adv === false) ? `<div class="caps muted">${t("Grafici avanzati")}</div><div class="ind-charts">` + panels.map((p, i) =>
    `<label title="${t("Indicatori e disegni su questo grafico")}"><input type="checkbox" data-adv="${i}" ${p.cfg.adv !== false ? "checked" : ""}><b>${i + 1}</b> ${esc(p.cfg.symbol)}</label>`).join("") + `</div>` : "";
  $("#indMenu").innerHTML = ticks + `<div class="caps muted">${t("Indicatori")}</div>`
    + (rows ? `<div class="ind-rows">${rows}</div><div class="caps muted ind-add-h">${t("Aggiungi")}</div>` : "")
    + `<div class="ind-add">${add}</div>`
    + (full ? `<p class="hint">${t("Al massimo {n} indicatori", { n: IND_MAX })}</p>` : "")
    + bubbleMenuHtml() // bubbles.js
    + binanceMenuHtml();
}

function wireIndMenu() {
  $("#indBtn").onclick = (e) => {
    e.stopPropagation();
    $("#elMenu").classList.add("hidden");
    $("#layoutMenu").classList.add("hidden");
    const menu = $("#indMenu");
    menu.classList.toggle("hidden");
    if (!menu.classList.contains("hidden")) { renderIndMenu(); fitInView(menu); }
  };
  const menu = $("#indMenu");
  menu.onclick = (e) => {
    e.stopPropagation();
    if (bubbleMenuEvent(e) || binanceMenuEvent(e)) return;
    const add = e.target.closest("[data-add]"), del = e.target.closest("[data-del]");
    const off = add && !IND_TYPES[add.dataset.add].params.length && indicators.findIndex((c) => c.type === add.dataset.add);
    if (add && off >= 0 && off !== false) { indicators.splice(off, 1); saveIndicators(); renderIndMenu(); } // a second VWAP or Funding would be the same
    else if (add) addIndicator(add.dataset.add);
    if (del) { indicators.splice(+del.dataset.del, 1); saveIndicators(); renderIndMenu(); }
  };
  menu.addEventListener("input", (e) => { if (e.target.matches("[data-bc]")) bubbleMenuEvent(e); }); // a colour as it is picked
  menu.addEventListener("change", (e) => {
    if (bubbleMenuEvent(e) || binanceMenuEvent(e)) return;
    const box = e.target.closest("input[data-adv]");
    if (!box) return;
    const p = panels[+box.dataset.adv];
    if (!p) return;
    if (box.checked) delete p.cfg.adv; else p.cfg.adv = false;
    savePanels();
    p.drawings.cancel(true);
    p.drawings.update();
    p.bubbles.update();
    p.drawLines();
    p.drawPreview();
    syncBubbleFeed();
    p.drawZ();
    p.drawIndicators();
    p.renderLegend();
  });
  // a value takes effect when the field is left or Enter is pressed, kept inside its range
  menu.onchange = (e) => {
    const input = e.target.closest("input[data-k]"), row = input && input.closest("[data-i]");
    if (!row) return;
    const c = indicators[+row.dataset.i];
    c[input.dataset.k] = indParam(c.type, input.dataset.k, input.value);
    if (c.type === "macd" && c.fast >= c.slow) c.slow = Math.min(400, c.fast + 1);
    saveIndicators();
    renderIndMenu();
  };
  menu.onkeydown = (e) => { if (e.key === "Enter" && e.target.matches("input[data-k], input[data-bmin]")) e.target.blur(); };
}

// ---------- timeframe toolbar + "More" menu ----------
function setTf(tf) {
  panelCfg[activeIdx].tf = tf;
  savePanels();
  activePanel().load();
  setActive(activeIdx);
}

function renderTfs() {
  const cur = panelCfg[activeIdx].tf;
  $("#tfs").innerHTML = shownTfs.map((t) => `<button data-tf="${t}" class="${t === cur ? "active" : ""}">${tfLabel(t)}</button>`).join("");
  const hidden = ALL_TFS.filter((t) => !shownTfs.includes(t));
  // a selected timeframe that is not in the toolbar shows on the More button
  const more = $("#tfMoreBtn");
  more.classList.toggle("active", !shownTfs.includes(cur));
  $("span", more).textContent = shownTfs.includes(cur) ? t("Altri") : tfLabel(cur);
  $("#tfHidden").innerHTML = hidden.length
    ? hidden.map((t) => `<button data-pick="${t}" class="${t === cur ? "active" : ""}">${tfLabel(t)}</button>`).join("")
    : `<span class="muted">${t("Tutti i timeframe sono nella barra.")}</span>`;
  $("#tfShown").innerHTML = ALL_TFS.map((t) => `<button data-show="${t}" class="${shownTfs.includes(t) ? "on" : ""}">${tfLabel(t)}<i>✓</i></button>`).join("");
}

function toggleTfMenu(open) {
  const menu = $("#tfMenu");
  const show = open === undefined ? menu.classList.contains("hidden") : open;
  menu.classList.toggle("hidden", !show);
  if (show) { renderTfs(); fitInView(menu); }
}

// ---------- drop-down lists in the theme's colours ----------
// A <select>'s own list is drawn by the operating system and ignores the theme. With a mouse, a click on any
// select opens this menu instead; picking sets the select and fires its change, so the code that reads it is the
// same. Phones keep the system's picker, which suits a thumb. The select itself still works from the keyboard.
const selMenu = { el: null, select: null, items: [], at: -1 };
function openSelMenu(select) {
  closeSelMenu();
  const opts = [...select.options];
  if (!opts.length) return;
  const el = (selMenu.el ||= Object.assign(document.createElement("div"), { className: "sel-menu hidden" }));
  if (!el.isConnected) document.body.appendChild(el);
  el.innerHTML = opts.map((o, i) => `<button type="button" data-i="${i}" class="${o.selected ? "active" : ""}"${o.disabled ? " disabled" : ""}>${esc(o.textContent)}</button>`).join("");
  selMenu.select = select;
  selMenu.items = [...el.children];
  selMenu.at = select.selectedIndex;
  el.classList.remove("hidden");
  const r = select.getBoundingClientRect();
  el.style.minWidth = Math.round(r.width) + "px";
  const h = el.offsetHeight, w = el.offsetWidth;
  const below = innerHeight - r.bottom - 8, above = r.top - 8;
  el.style.left = Math.max(8, Math.min(innerWidth - w - 8, r.left)) + "px";
  el.style.top = (h <= below || below >= above ? r.bottom + 4 : Math.max(8, r.top - 4 - Math.min(h, above))) + "px";
  el.style.maxHeight = Math.max(160, Math.min(360, h <= below || below >= above ? below : above)) + "px";
  const cur = selMenu.items[selMenu.at];
  if (cur) cur.scrollIntoView({ block: "nearest" });
  select.classList.add("sel-open");
}
function closeSelMenu() {
  if (!selMenu.select) return;
  selMenu.select.classList.remove("sel-open");
  selMenu.el.classList.add("hidden");
  selMenu.select = null;
}
function pickSelMenu(i) {
  const select = selMenu.select;
  closeSelMenu();
  if (!select || i < 0 || select.options[i].disabled) return;
  select.focus();
  if (select.selectedIndex === i) return;
  select.selectedIndex = i;
  select.dispatchEvent(new Event("input", { bubbles: true }));
  select.dispatchEvent(new Event("change", { bubbles: true }));
}
function moveSelMenu(dir) {
  const n = selMenu.items.length;
  let i = selMenu.at;
  for (let k = 0; k < n; k++) { i = (i + dir + n) % n; if (!selMenu.items[i].disabled) break; }
  selMenu.items.forEach((b, k) => b.classList.toggle("focus", k === i));
  selMenu.at = i;
  selMenu.items[i].scrollIntoView({ block: "nearest" });
}
function wireSelMenus() {
  const mouse = matchMedia("(hover: hover) and (pointer: fine)");
  document.addEventListener("mousedown", (e) => {
    const sel = e.target.closest && e.target.closest("select");
    if (sel && mouse.matches && !sel.multiple && !sel.disabled && e.button === 0) {
      e.preventDefault(); // no system list
      if (selMenu.select === sel) return closeSelMenu();
      sel.focus();
      return openSelMenu(sel);
    }
    if (selMenu.select && !(e.target.closest && e.target.closest(".sel-menu"))) closeSelMenu();
  }, true);
  document.addEventListener("click", (e) => {
    const b = e.target.closest && e.target.closest(".sel-menu [data-i]");
    if (b) pickSelMenu(+b.dataset.i);
  });
  document.addEventListener("keydown", (e) => {
    if (!selMenu.select) return;
    const k = { ArrowDown: 1, ArrowUp: -1 }[e.key];
    if (k) { e.preventDefault(); e.stopPropagation(); return moveSelMenu(k); }
    if (e.key === "Enter" || e.key === " ") { e.preventDefault(); e.stopPropagation(); return pickSelMenu(selMenu.at); }
    if (e.key === "Escape" || e.key === "Tab") { e.stopPropagation(); closeSelMenu(); }
  }, true);
  for (const ev of ["resize", "blur"]) addEventListener(ev, closeSelMenu);
  document.addEventListener("scroll", (e) => { if (selMenu.select && !(e.target.closest && e.target.closest(".sel-menu"))) closeSelMenu(); }, true);
}

// a menu opened next to its button is moved sideways to stay inside the screen (on a phone the button
// can sit anywhere along a wrapped toolbar)
const fitted = new Set(); // what was placed here, to place it again if it's open when the screen changes (a phone turned)
window.addEventListener("resize", () => { for (const el of fitted) if (el.isConnected && !el.classList.contains("hidden")) fitInView(el); });
function fitInView(el) {
  fitted.add(el);
  el.style.transform = "";
  const r = el.getBoundingClientRect(), pad = 8;
  const dx = r.left < pad ? pad - r.left : r.right > innerWidth - pad ? innerWidth - pad - r.right : 0;
  if (dx) el.style.transform = `translateX(${Math.round(dx)}px)`;
}

function buildCharts() {
  panels.forEach((p) => p.destroy());
  panels = [];
  const n = { "1": 1, "2v": 2, "2h": 2, "4": 4 }[layout];
  if (activeIdx >= n) activeIdx = 0;
  const box = $("#charts");
  box.className = "charts l" + layout;
  for (const i of [...Array(n).keys()]) {
    const p = new Panel(i);
    box.appendChild(p.el);
    panels.push(p);
    p.load();
  }
  // the layout menu: the current one ticked, and its icon on the button
  $$("#layoutMenu [data-layout]").forEach((b) => { b.classList.toggle("on", b.dataset.layout === layout); b.setAttribute("aria-checked", b.dataset.layout === layout); });
  const cur = $(`#layoutMenu [data-layout="${layout}"]`);
  if (cur) $("#layoutBtn .layout-ico").innerHTML = cur.querySelector("svg").outerHTML;
  applyKeyHints();
  setActive(activeIdx);
}

const activePanel = () => panels.find((p) => p.idx === activeIdx);

function setActive(i) {
  activeIdx = i;
  store("active", i);
  panels.forEach((p) => p.el.classList.toggle("active", p.idx === i));
  const cfg = panelCfg[i];
  renderTfs();
  renderMarketBar();
  resetTicketFor(cfg.symbol);
  renderTicket();
  renderTicker();
  renderTitle();
  renderDrawBar();
  if (curView === "trade" && activeMarket()) syncUrl(false); // /trade/<market> follows the selected chart
  loadBook();
  renderEcon(); // the calendar follows the selected market
}

// browser tab: last price of the selected chart, like Lighter's own tab
function renderTitle() {
  const pr = activePair();
  if (pr) {
    const pa = prices[pr[0].id], pb = prices[pr[1].id], xa = pa && (pa.last || pa.mark), xb = pb && (pb.last || pb.mark);
    document.title = xa && xb ? `${fp(xa / xb, { price_decimals: ratioDecimals(xa / xb) })} • ${pr[0].symbol}/${pr[1].symbol} • LighterDeck` : "LighterDeck";
    return;
  }
  const m = activeMarket(), q = m && prices[m.id];
  const px = q && (q.last || q.mark);
  document.title = px ? `${fp(px, m)} • ${m.symbol} • LighterDeck` : "LighterDeck";
}

// a spread chart's ticket, order book and calendar follow its first market
const activeMarket = () => { const s = panelCfg[activeIdx].symbol; return bySymbol[s] || (pairOf(s) || [])[0]; };
const activePair = () => pairOf(panelCfg[activeIdx].symbol);

function setSymbol(sym) {
  if (!bySymbol[sym] && !pairOf(sym)) return;
  panelCfg[activeIdx].symbol = sym;
  savePanels();
  activePanel() && activePanel().load();
  setActive(activeIdx);
  if (info.trading) fetchOpenOrders().catch(() => {});
}

// ================= market bar / ticker =================
// the star in the market button: this market or spread in the favourites, or out of them
function renderMkStar(sym) {
  const star = $("#mkStar"), on = favs.includes(sym);
  star.classList.toggle("on", on);
  star.title = t(on ? "Togli dai preferiti" : "Aggiungi ai preferiti");
}
function renderMarketBar() {
  const pr = activePair();
  if (pr) return renderPairBar(pr);
  const m = activeMarket();
  if (!m) return;
  renderMkStar(m.symbol);
  $("#mkSym").textContent = m.symbol;
  if ($("#mkIco").dataset.sym !== m.symbol) {
    $("#mkIco").outerHTML = ico(m.symbol).replace('<i class="mk-ico"', `<i class="mk-ico" id="mkIco" data-sym="${m.symbol}"`);
  }
  const p = prices[m.id];
  if (!p) return;
  $("#stMark").textContent = fp(p.mark, m);
  const ch = $("#stChg");
  ch.textContent = fpct(p.change);
  ch.className = cls(p.change);
  $("#stVol").textContent = fcompact(p.volume);
  $("#stIdx").textContent = fp(p.index, m);
  const f = $("#stFund");
  f.textContent = p.funding.toFixed(4) + "%";
  // plain while normal, amber once high; then, with a position open, what it receives or pays an hour next to it
  const high = Math.abs(p.funding) >= BADGE_FUNDING, fpos = high && shown().find((x) => x.market_id === m.id);
  f.className = high ? "warn" : "";
  $("#stFundPosBox").classList.toggle("hidden", !fpos);
  if (fpos) {
    const usd = -Math.sign(fpos.size) * Math.abs(fpos.size) * (p.mark || fpos.entry) * p.funding / 100;
    $("#stFundPos").textContent = `${usd >= 0 ? "+" : "−"}${fusd(Math.abs(usd))}/h`;
    $("#stFundPos").className = usd >= 0 ? "up" : "down";
  }
  if (fundView.open && $("#fundPop").dataset.mid !== String(m.id)) { $("#fundPop").dataset.mid = m.id; loadFundingHistory(); }
  $("#stOi").textContent = fcompact(p.oi);
}

// a spread in the market bar: the ratio and its 24h change; the rest belongs to each market
function renderPairBar([a, b]) {
  const sym = `${a.symbol}/${b.symbol}`;
  renderMkStar(sym);
  $("#mkSym").textContent = sym;
  if ($("#mkIco").dataset.sym !== sym) {
    $("#mkIco").outerHTML = `<span class="pair-ico" id="mkIco" data-sym="${esc(sym)}">${ico(a.symbol)}${ico(b.symbol)}</span>`;
  }
  const pa = prices[a.id], pb = prices[b.id];
  const xa = pa && (pa.last || pa.mark), xb = pb && (pb.last || pb.mark);
  const r = xa && xb ? xa / xb : null;
  $("#stMark").textContent = r ? fp(r, { price_decimals: ratioDecimals(r) }) : "—";
  const chg = pa && pb ? ((1 + pa.change / 100) / (1 + pb.change / 100) - 1) * 100 : null;
  const ch = $("#stChg");
  ch.textContent = chg !== null ? fpct(chg) : "—";
  ch.className = chg !== null ? cls(chg) : "";
  for (const id of ["#stVol", "#stIdx", "#stFund", "#stOi"]) { $(id).textContent = "—"; $(id).className = ""; }
  $("#stFundPosBox").classList.add("hidden");
}

// ---------- context badges: what matters about a market right now ----------
// Each badge has a stable key (event:<id>, funding, session, liq), so it can later drive an alert too.
const BADGE_EVENT_BEFORE = 3600, BADGE_EVENT_AFTER = 900; // high-impact event: from 1 h before to 15 min after
const BADGE_FUNDING = 0.01;                               // % per hour (about 88% a year)
const BADGE_LIQ = 10;                                     // liquidation within 10% of the mark
// where a stock or ETF trades; anything not listed here or in US_EXTRA has no session badge
const MARKET_EXCHANGE = { XIAOMI: "XHKG", TENCENT: "XHKG", POPMART: "XHKG", BYD: "XHKG", SMIC: "XHKG", KIOXIA: "XTKS" };
const US_EXTRA = ["AVGO", "ARM", "QCOM", "NOK", "AAOI"];
const NO_SESSION = ["SHEIN", "UNITREE", "CXMT", "ZHIPU", "MINIMAX", "STABLECOINX", "WEN", "SPCX", "BOT", "STONK", "TUR30"];
// listed since, though Lighter's tokenlist still tags them PRE_IPO: ANT on Nasdaq since 19 Nov 2026
const LISTED = ["ANT"];

function marketSession(m) {
  const cats = m.categories || [];
  const pre = ["PRE_IPO", "PRE_LAUNCH", "KRW"].filter((c) => !(c === "PRE_IPO" && LISTED.includes(m.symbol)));
  if (NO_SESSION.includes(m.symbol) || cats.some((c) => pre.includes(c))) return null;
  const code = MARKET_EXCHANGE[m.symbol] || ((cats.includes("STOCK") || cats.includes("ETF") || US_EXTRA.includes(m.symbol)) ? "XNYS" : null);
  if (code) return SESSIONS.find((s) => s.code === code);
  // FX and the CME futures behind metals, energy and bonds: Sunday evening to Friday 17:00 New York
  if ((cats.includes("FX") || cats.includes("COMMODITIES") || cats.includes("BONDS")) && m.symbol !== "PAXG") return { weekly: cats.includes("FX") ? 17 : 18 };
  return null;
}

// FX / CME: closed from Friday 17:00 to Sunday 17:00 (FX) or 18:00 (CME) New York time
function weeklyStatus(openHour, now) {
  const z = zoned(now, "America/New_York");
  const closed = z.wd === "Sat" || (z.wd === "Fri" && z.h >= 17) || (z.wd === "Sun" && z.h < openHour);
  if (!closed) return null;
  const add = { Fri: 2, Sat: 1, Sun: 0 }[z.wd];
  const d = new Date(Date.UTC(z.y, z.mo - 1, z.d + add));
  return wallToUtc(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate(), openHour, 0, "America/New_York");
}

function contextBadges(m) {
  const out = [], now = Date.now(), p = prices[m.id];
  // the next high-impact event for this market, or one just out
  const ev = events.filter((e) => eventFor(e, m.symbol) && impactFor(e, m.symbol) === "High" && e.when !== "time not given"
    && e.ts > now / 1000 - BADGE_EVENT_AFTER && e.ts < now / 1000 + BADGE_EVENT_BEFORE).sort((a, b) => a.ts - b.ts)[0];
  if (ev) {
    const left = ev.ts * 1000 - now, name = `${ev.country && !["Nasdaq", "Alpha Vantage"].includes(ev.source) ? ev.country + " " : ""}${ev.title}`;
    // earnings come with the session only, so no countdown to a made-up minute
    const text = ev.approx && WHEN[ev.when] ? `${name} · ${t(WHEN[ev.when])}` : left > 0 ? t("{ev} tra {d}", { ev: name, d: dur(left) }) : t("{ev} {d} fa", { ev: name, d: dur(-left) });
    out.push({ key: `event:${ev.id || ev.ts}`, cls: left > 0 && left < 900000 && !ev.approx ? "warn hot" : "warn", text,
      title: t("Evento ad alto impatto per {sym}", { sym: m.symbol }), go: "calendar" });
  }
  // funding far from the usual
  if (p && Math.abs(p.funding) >= BADGE_FUNDING) {
    const pos = shown().find((x) => x.market_id === m.id);
    const pays = pos && Math.sign(pos.size) === Math.sign(p.funding);
    out.push({ key: "funding", cls: pays ? "bad" : "warn", text: t("Funding {r}/h", { r: fpctf(p.funding) }) + (pays ? " · " + t("lo paghi") : ""),
      title: p.funding > 0 ? t("Funding alto: i long pagano gli short ogni ora") : t("Funding alto: gli short pagano i long ogni ora"), go: "funding" });
  }
  // the underlying market: closed, at lunch, or about to close
  const s = marketSession(m);
  if (s && s.weekly) {
    const opens = weeklyStatus(s.weekly, now);
    if (opens) out.push({ key: "session", cls: "info", text: t("Chiuso · apre tra {d}", { d: dur(opens - now) }), title: t("Il mercato sottostante è chiuso nel weekend: il prezzo può muoversi poco o saltare alla riapertura") });
  } else if (s) {
    const st = sessionStatus(s, now);
    if (st.state === "closed") out.push({ key: "session", cls: "info", text: t("{ex} chiusa · apre tra {d}", { ex: s.ex, d: st.at ? dur(st.at - now) : "—" }),
      title: t("La borsa del sottostante è chiusa: il prezzo può muoversi poco o saltare alla riapertura") });
    else if (st.state === "lunch") out.push({ key: "session", cls: "info", text: t("{ex} in pausa · riprende tra {d}", { ex: s.ex, d: dur(st.at - now) }), title: t("Pausa pranzo della borsa del sottostante") });
    else if (!st.lunchNext && st.at - now < 1800000) out.push({ key: "session", cls: "warn", text: t("{ex} chiude tra {d}", { ex: s.ex, d: dur(st.at - now) }), title: t("La borsa del sottostante sta per chiudere") });
  }
  // your position close to liquidation
  const pos = shown().find((x) => x.market_id === m.id);
  const mark = p && p.mark;
  if (pos && pos.liq && mark) {
    const gap = Math.abs(mark - pos.liq) / mark * 100;
    if (gap < BADGE_LIQ) out.push({ key: "liq", cls: "bad", text: t("Liquidazione a {g}%", { g: gap.toFixed(1) }), title: t("Il prezzo di liquidazione della tua posizione è a {price}", { price: fp(pos.liq, m) }) });
  }
  return out;
}

function setBadges(box, m, max = 6) {
  if (!box || !m) return;
  const list = contextBadges(m).slice(0, max);
  const html = list.map((b) => `<button class="ctx ${b.cls}" data-go="${b.go || ""}" title="${esc(b.title || "")}">${esc(b.text)}</button>`).join("");
  if (box.dataset.html !== html) { box.dataset.html = html; box.innerHTML = html; }
}

function wirePairGroup() {
  const pop = $("#pairGroupPop");
  pop.addEventListener("click", async (e) => {
    const sp = e.target.closest("[data-spreadfrom]");
    if (sp) { pop.classList.add("hidden"); return openSpreadPicker(sp.dataset.spreadfrom); }
    const b = e.target.closest("[data-group]");
    if (!b) return;
    const [l, s] = b.dataset.group.split(":").map(Number);
    pop.classList.add("hidden");
    try { pairs = await api("/pairs", { method: "POST", body: JSON.stringify({ long_id: l, short_id: s }) }); renderPositions(); }
    catch (err) { toast(err.message, true); }
  });
  document.addEventListener("mousedown", (e) => { if (!e.target.closest("#pairGroupPop, [data-pairfrom]")) pop.classList.add("hidden"); });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") pop.classList.add("hidden"); });
}

// On a phone the bottom tables turn into cards (CSS); each cell needs its column's name to show beside the value.
// Every table put into a bottom tab gets them from its header, whatever renders it.
function labelTable(table) {
  const heads = [...table.querySelectorAll("thead th")].map((th) => th.textContent.trim());
  for (const tr of table.querySelectorAll("tbody tr")) {
    let col = 0;
    for (const td of tr.children) {
      td.dataset.label = td.colSpan > 1 ? "" : heads[col] || ""; // a cell over several columns is text of its own
      col += td.colSpan || 1;
    }
  }
}

function wireCardTables() {
  for (const box of $$(".btab")) {
    new MutationObserver(() => box.querySelectorAll("table.table").forEach(labelTable)).observe(box, { childList: true, subtree: true });
  }
}

function wireBadges() {
  document.addEventListener("click", (e) => {
    const b = e.target.closest(".ctx[data-go]");
    if (!b || !b.dataset.go) return;
    const panel = b.closest(".panel");
    if (panel) { const p = panels.find((x) => x.el === panel); if (p) setActive(p.idx); }
    if (b.dataset.go === "funding") toggleFunding(true);
    else if (b.dataset.go === "calendar") switchView("cal");
  });
}

// ---------- funding details ----------
// Lighter pays funding every hour; the estimate in the market bar is the % per hour, positive when longs pay
const fundView = { open: false, days: 7, chart: null, rate: null, cum: null, timer: null, rows: [], bn: null, bnRate: null, bnCum: null };
const fpctf = (v) => `${v >= 0 ? "+" : "−"}${Math.abs(v).toFixed(4)}%`;

function toggleFunding(open = !fundView.open) {
  fundView.open = open;
  $("#fundPop").classList.toggle("hidden", !open);
  if (open) fitInView($("#fundPop"));
  $("#stFundBtn").classList.toggle("open", open);
  clearInterval(fundView.timer);
  if (!open) return;
  fundView.timer = setInterval(renderFundingStats, 1000); // countdown
  renderFundingStats();
  $("#fundPop").dataset.mid = activeMarket() ? activeMarket().id : "";
  loadFundingHistory();
}

function renderFundingStats() {
  const m = activeMarket(), p = m && prices[m.id];
  if (!fundView.open || !m) return;
  $("#fundTitle").textContent = t("Funding {sym}", { sym: m.symbol });
  const left = 3600 - Math.floor(Date.now() / 1000) % 3600;
  $("#fdNext").textContent = `${String(Math.floor(left / 60)).padStart(2, "0")}:${String(left % 60).padStart(2, "0")}`;
  const r = p ? p.funding : null;
  const show = (id, v) => { const el = $(id); el.textContent = r === null ? "—" : fpctf(v); el.className = r === null ? "" : v >= 0 ? "up" : "down"; };
  show("#fdNow", r); show("#fdWeek", r * 24 * 7); show("#fdMonth", r * 24 * 30); show("#fdYear", r * 24 * 365);
  // the legend reads the sign the rate has now
  $("#fundSign").textContent = r < 0 ? t("Negativo: gli short pagano i long") : t("Positivo: i long pagano gli short");
  // what the open position pays (−) or receives (+) at the next funding, at the current estimate
  const pos = shown().find((x) => x.market_id === m.id);
  $("#fdPosRow").classList.toggle("hidden", !pos || r === null);
  if (pos && r !== null) {
    const usd = -Math.sign(pos.size) * Math.abs(pos.size) * (p.mark || pos.entry) * r / 100;
    const el = $("#fdPos");
    el.textContent = `${usd >= 0 ? t("ricevi") : t("paghi")} ${fusd(Math.abs(usd))}/h`;
    el.className = usd >= 0 ? "up" : "down";
  }
  renderFundingBinance(m, r);
}

// Binance Futures' funding beside Lighter's (read by the browser, like the chart overlay). Binance pays every 1, 4 or 8
// hours: its rate is spread over the hours it covers, so both read as % per hour.
const bnFundCache = {}; // "pair|days" -> { at, list: [{ t, rate, h }] }: settlements, % for the whole period of h hours
async function binanceFundingHistory(pair, days) {
  const key = `${pair}|${days}`, hit = bnFundCache[key];
  if (hit && Date.now() - hit.at < 300000) return hit.list;
  const raw = [];
  for (let from = Date.now() - days * 86400000 - 16 * 3600000, page; ; from = page[page.length - 1].fundingTime + 1) {
    const r = await fetch(`https://fapi.binance.com/fapi/v1/fundingRate?symbol=${pair}&startTime=${from}&limit=1000`);
    if (!r.ok) throw new Error(`Binance ${r.status}`);
    page = await r.json();
    raw.push(...page);
    if (page.length < 1000) break;
  }
  const at = raw.map((x) => Math.round(x.fundingTime / 3600000) * 3600); // a few ms past the hour
  const hours = (i) => Math.min(8, Math.max(1, (at[i] - at[i - 1]) / 3600));
  const list = raw.map((x, i) => ({ t: at[i], rate: +x.fundingRate * 100, h: raw.length < 2 ? 8 : hours(i || 1) }));
  bnFundCache[key] = { at: Date.now(), list };
  return list;
}

async function binanceFundingNow(pair) {
  const r = await fetch(`https://fapi.binance.com/fapi/v1/premiumIndex?symbol=${pair}`);
  if (!r.ok) throw new Error(`Binance ${r.status}`);
  const d = await r.json();
  return { rate: +d.lastFundingRate * 100, next: d.nextFundingTime, at: Date.now() };
}

async function loadFundingBinance() {
  const m = activeMarket(), days = fundView.days, on = !!binanceCfg.funding;
  $("#fundBnBtn").classList.toggle("active", on);
  $("#fundBnBtn").setAttribute("aria-pressed", on);
  $("#fundBnLeg").classList.toggle("hidden", !on);
  const clear = () => { fundView.bnRate.setData([]); fundView.bnCum.setData([]); };
  if (!m || !on) { fundView.bn = null; clear(); renderFundingStats(); return; }
  if (!fundView.bn || fundView.bn.id !== m.id) { fundView.bn = { id: m.id }; clear(); renderFundingStats(); }
  const stale = () => !fundView.open || !binanceCfg.funding || activeMarket() !== m || fundView.days !== days;
  let bn, list = [];
  try {
    const spec = await binanceResolve(m.symbol);
    if (!spec) {
      const down = !(await binanceSymbols()).size;
      if (down) bnSymsPromise = null; // the list didn't come: ask again next time
      bn = { id: m.id, err: down ? "down" : "none" };
    } else {
      const [now, hist] = await Promise.all([binanceFundingNow(spec.pair), binanceFundingHistory(spec.pair, days)]);
      const last = hist[hist.length - 1];
      list = hist;
      bn = { id: m.id, pair: spec.pair, now, h: last ? Math.min(8, Math.max(1, Math.round(now.next / 3600000 - last.t / 3600))) : 8 };
    }
  } catch { bn = { id: m.id, err: "down" }; }
  if (stale()) return;
  fundView.bn = bn;
  // on Lighter's own hours: a settlement covers the h hours that end with it. The period still open isn't drawn
  const perHour = new Map();
  for (const x of list) for (let k = 0; k < x.h; k++) perHour.set(x.t - k * 3600, x.rate / x.h);
  const pts = fundView.rows.filter((r) => perHour.has(r.t)).map((r) => ({ time: r.t, value: perHour.get(r.t) }));
  let sum = 0;
  fundView.bnRate.setData(pts);
  fundView.bnCum.setData(pts.map((x) => ({ time: x.time, value: (sum += x.value) })));
  renderFundingStats();
}

function renderFundingBinance(m, r) {
  const bn = binanceCfg.funding && fundView.bn && fundView.bn.id === m.id ? fundView.bn : null;
  $("#fundBn").classList.toggle("hidden", !bn || !!bn.err);
  $("#fundBnNote").classList.toggle("hidden", !bn || !bn.err);
  if (!bn) return;
  if (bn.err) { $("#fundBnNote").textContent = bn.err === "none" ? t("Binance non ha questo mercato") : t("Binance non risponde: riprova tra poco"); return; }
  const show = (id, v) => { const el = $(id); el.textContent = v === null ? "—" : fpctf(v); el.className = v === null ? "" : v >= 0 ? "up" : "down"; };
  const rate = bn.now ? bn.now.rate / bn.h : null;
  show("#fdBnNow", rate);
  show("#fdBnDiff", rate === null || r === null ? null : r - rate);
  $("#fdBnNow").title = bn.now ? t("{r} ogni {h}h", { r: fpctf(bn.now.rate), h: bn.h }) : "";
  $("#fdBnNextL").textContent = t("Prossimo Binance · ogni {h}h", { h: bn.h || "…" });
  const left = bn.now ? Math.max(0, Math.floor((bn.now.next - Date.now()) / 1000)) : null, two = (n) => String(n).padStart(2, "0");
  $("#fdBnNext").textContent = left === null ? "—" : `${left >= 3600 ? Math.floor(left / 3600) + ":" : ""}${two(Math.floor(left / 60) % 60)}:${two(left % 60)}`;
  // the estimate moves: read again every minute
  if (bn.now && !bn.busy && Date.now() - bn.now.at > 60000) {
    bn.busy = true;
    binanceFundingNow(bn.pair).then((now) => { bn.now = now; }).catch(() => { bn.now.at = Date.now(); }).finally(() => { bn.busy = false; });
  }
}

// the hour under the pointer: its rate and the running total, and who paid whom
function fundTip(p) {
  const tip = $("#fundTip"), box = $("#fundChart");
  const rate = p.point && p.time ? p.seriesData.get(fundView.rate) : null, cum = rate ? p.seriesData.get(fundView.cum) : null;
  if (!rate) { tip.classList.add("hidden"); return; }
  const who = (v) => (v > 0 ? t("i long pagano gli short") : v < 0 ? t("gli short pagano i long") : "");
  const line = (label, v) => `<div class="ft-row"><span>${label}</span><b class="${v > 0 ? "up" : v < 0 ? "down" : ""}">${fpctf(v, 4)}</b></div>${v ? `<div class="ft-who">${who(v)}</div>` : ""}`;
  const bn = p.seriesData.get(fundView.bnRate), bnCum = p.seriesData.get(fundView.bnCum);
  const plain = (label, v) => `<div class="ft-row"><span>${label}</span><b class="${v > 0 ? "up" : v < 0 ? "down" : ""}">${fpctf(v)}</b></div>`;
  const bnRows = bn ? `<div class="ft-bn">${plain("Binance · 1h", bn.value)}${bnCum ? plain(t("Binance cumulato"), bnCum.value) : ""}</div>` : "";
  // in local time, like the chart's time axis
  tip.innerHTML = `<div class="ft-time">${new Date(p.time * 1000).toLocaleString(LOCALE, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })}</div>`
    + line(t("Funding dell'ora"), rate.value) + (cum ? line(t("Cumulato"), cum.value) : "")
    + bnRows;
  tip.classList.remove("hidden");
  // at the top, on the half away from the pointer: never over the hour being read
  const plot = fundView.chart.timeScale().width(), left = box.clientWidth - plot - fundView.chart.priceScale("right").width();
  const x = p.point.x > plot / 2 ? left + 8 : left + plot - tip.offsetWidth - 8;
  tip.style.left = Math.max(4, x) + "px";
  tip.style.top = "6px";
}

async function loadFundingHistory() {
  const m = activeMarket();
  if (!m) return;
  const days = fundView.days;
  $$("#fundRange button").forEach((b) => b.classList.toggle("active", +b.dataset.d === days));
  if (!fundView.chart) {
    const pct = { type: "custom", minMove: 0.0001, formatter: (v) => v.toFixed(4) + "%" };
    fundView.chart = LightweightCharts.createChart($("#fundChart"), {
      autoSize: true,
      layout: { background: { color: "transparent" }, fontSize: 10.5, fontFamily: "JetBrains Mono, monospace" },
      rightPriceScale: { scaleMargins: { top: 0.1, bottom: 0.1 } },
      leftPriceScale: { visible: true, scaleMargins: { top: 0.1, bottom: 0.1 } },
      timeScale: { timeVisible: true, secondsVisible: false, minBarSpacing: 0.05 }, // three months of hours fit too
      // no line following the pointer up and down: the dots sit on both curves and the box reads them out
      crosshair: { mode: 0, vertLine: { style: 2 }, horzLine: { visible: false, labelVisible: false } },
      handleScroll: false, handleScale: false,
    });
    fundView.cum = fundView.chart.addSeries(LightweightCharts.LineSeries, { priceScaleId: "left", lineWidth: 1.5, priceFormat: pct, lastValueVisible: false, priceLineVisible: false });
    fundView.chart.applyOptions(LOCAL_TIME);
    fundView.rate = fundView.chart.addSeries(LightweightCharts.BaselineSeries, { baseValue: { type: "price", price: 0 }, lineWidth: 1.5, priceFormat: pct, priceLineVisible: false });
    const bnLine = { color: "#f0b90b", priceFormat: pct, lastValueVisible: false, priceLineVisible: false };
    fundView.bnCum = fundView.chart.addSeries(LightweightCharts.LineSeries, { ...bnLine, priceScaleId: "left", lineWidth: 1, lineStyle: 2 });
    fundView.bnRate = fundView.chart.addSeries(LightweightCharts.LineSeries, { ...bnLine, lineWidth: 1.5, lastValueVisible: true });
    fundView.chart.subscribeCrosshairMove(fundTip);
  }
  fundView.chart.applyOptions({ ...chartTheme(), leftPriceScale: { visible: innerWidth > 640 } }); // phones: room for the chart, cumulative still drawn
  fundView.cum.applyOptions({ color: cssVar("--axis") || cssVar("--muted") });
  fundView.rate.applyOptions({ topLineColor: C.green, bottomLineColor: C.red, topFillColor1: "transparent", topFillColor2: "transparent",
    bottomFillColor1: "transparent", bottomFillColor2: C.red + "22" });
  const rows = await api(`/funding?market_id=${m.id}&days=${days}`).catch(() => null);
  if (!rows || activeMarket() !== m || fundView.days !== days) return;
  let sum = 0;
  fundView.rate.setData(rows.map((r) => ({ time: r.t, value: r.rate })));
  fundView.cum.setData(rows.map((r) => ({ time: r.t, value: (sum += r.rate) })));
  fundView.rows = rows;
  fundView.chart.timeScale().fitContent();
  loadFundingBinance();
}

// the 24h change a favourite shows in the bar (a spread: its ratio's), null when not known yet
function favChange(s) {
  const pr = pairOf(s);
  if (pr) {
    const [pa, pb] = [prices[pr[0].id], prices[pr[1].id]];
    return pa && pb ? ((1 + pa.change / 100) / (1 + pb.change / 100) - 1) * 100 : null;
  }
  const p = bySymbol[s] && prices[bySymbol[s].id];
  return p ? p.change : null;
}
// the sort button: the bar ordered by 24h change, best first (unknown ones last), without touching the user's
// own order, which comes back with a second click. Remembered on this device.
let tickerByChange = load("tickerByChange", false);
// A market whose position has just opened (ticket, limit order filled, automation, another device) joins the favourites,
// first in the bar; one already there keeps its place. The positions found when the page opens, or when the account
// changes, are not new: a star taken off while the position is open stays off.
const opened = { who: null, ids: new Set(), pair: null }; // pair: { ids, until }, legs sent from a spread chart
function favFirst(syms) {
  const add = syms.filter((s) => !favs.includes(s));
  if (!add.length) return;
  favs = [...add, ...favs];
  store("favs", favs);
  renderTicker();
  if (!$("#picker").classList.contains("hidden")) renderPicker();
}
const accountWho = () => (Paper.on ? "paper" : `${Live.on ? "live" : "key"}:${account.index ?? ""}`);
function favTraded() {
  if (!account || tickerDrag) return; // a favourite being dragged: at the next tick
  const who = accountWho();
  const ids = new Set(account.positions.filter((p) => p.size).map((p) => p.market_id));
  const fresh = opened.who === who ? [...ids].filter((id) => !opened.ids.has(id)) : [];
  opened.who = who;
  opened.ids = ids;
  const pair = opened.pair && Date.now() < opened.pair.until ? opened.pair.ids : []; // there the favourite is the spread
  favFirst(fresh.filter((id) => byId[id] && !pair.includes(id)).map((id) => byId[id].symbol));
}
// a pair trade: the spread itself, with its star in the Spread tab too, not its two markets
function favTradedPair(sym) {
  if (!favPairs.includes(sym)) { favPairs = [...favPairs, sym]; store("favPairs", favPairs); }
  favFirst([sym]);
}

// the favourites as the bar shows them: the number keys follow this order (1 is the first, 0 the tenth)
const shownFavs = () => {
  const list = favs.filter((s) => bySymbol[s] || pairOf(s));
  if (!tickerByChange) return list;
  const key = (s) => favChange(s) ?? -Infinity;
  return list.sort((a, b) => key(b) - key(a));
};

function renderTicker() {
  if (tickerDrag) return; // don't rebuild the row under the pointer
  const box = $("#ticker");
  const active = panelCfg[activeIdx].symbol;
  box.innerHTML = shownFavs().map((s, i) => {
    const pr = pairOf(s);
    const key = i < 10 && curView === "trade" ? ` title="${t("Tasto {n}: nel grafico selezionato", { n: (i + 1) % 10 })}"` : ""; // the number key that loads it: it works on the Trade page only
    if (pr) { // a spread: its ratio and the ratio's 24h change, as in the market bar
      const [pa, pb] = [prices[pr[0].id], prices[pr[1].id]];
      const xa = pa && (pa.last || pa.mark), xb = pb && (pb.last || pb.mark), r = xa && xb ? xa / xb : null;
      const chg = favChange(s);
      return `<button class="tk${active === s ? " active" : ""}" data-sym="${esc(s)}"${key}>
        <span class="pair-ico">${ico(pr[0].symbol, "xs")}${ico(pr[1].symbol, "xs")}</span><b>${esc(s)}</b><span class="num">${r ? fp(r, { price_decimals: ratioDecimals(r) }) : "—"}</span>
        <span class="chg ${chg !== null ? cls(chg) : ""}">${chg !== null ? fpct(chg) : ""}</span></button>`;
    }
    const m = bySymbol[s];
    const p = prices[m.id];
    return `<button class="tk${active === s ? " active" : ""}" data-sym="${s}"${key}>
      ${ico(s, "xs")}<b>${s}</b><span class="num">${p ? fp(p.last || p.mark, m) : "—"}</span>
      <span class="chg ${p ? cls(p.change) : ""}">${p ? fpct(p.change) : ""}</span></button>`;
  }).join("");
  updateTickerSort();
  updateTickerArrows();
}

function updateTickerSort() {
  const b = $("#tickerSort");
  b.classList.toggle("hidden", shownFavs().length < 2);
  b.classList.toggle("on", tickerByChange);
  $(".ticker").classList.toggle("has-sort", !b.classList.contains("hidden"));
  const label = t(tickerByChange ? "Torna al tuo ordine" : "Ordina per variazione 24h");
  b.title = label;
  b.setAttribute("aria-label", label);
  b.setAttribute("aria-pressed", tickerByChange);
}

// favourites row wider than the screen: the mouse wheel scrolls it sideways, and an arrow shows on each side
// that has favourites out of view (a click moves it by most of its width)
function updateTickerArrows() {
  updateTickerFold();
  const box = $("#ticker"), end = box.scrollWidth - box.clientWidth;
  $("#tickerLeft").classList.toggle("hidden", box.scrollLeft <= 2);
  $("#tickerRight").classList.toggle("hidden", end <= 2 || box.scrollLeft >= end - 2);
}

// on a computer the favourites wrap onto as many rows as they need; the arrow at the end folds them to one
// scrolling row (remembered) and back. A tablet has the arrow too but starts on one row, to keep the screen for
// the chart; a phone only scrolls the row with the finger. The arrow shows only when there is more than one row's worth.
const tickerMouse = matchMedia("(hover: hover) and (pointer: fine)");
// a touch screen whose short side is at least 600px is a tablet (phones stay under it, also turned sideways)
const tickerTablet = () => !tickerMouse.matches && Math.min(screen.width, screen.height) >= 600;
let tickerOneRow = load("tickerOneRow", null);
function updateTickerFold() {
  const bar = $(".ticker"), box = $("#ticker"), fold = $("#tickerFold");
  const folds = tickerMouse.matches || tickerTablet();
  const wrap = folds && !(tickerOneRow ?? !tickerMouse.matches);
  bar.classList.toggle("wrap", wrap);
  const items = box.children, last = items[items.length - 1];
  const more = folds && !!last && (wrap ? last.offsetTop > items[0].offsetTop : box.scrollWidth > box.clientWidth + 2);
  fold.classList.toggle("hidden", !more);
  bar.classList.toggle("has-fold", more);
  const label = t(wrap ? "Riduci a una riga" : "Mostra tutti i preferiti");
  fold.title = label;
  fold.setAttribute("aria-label", label);
}

function wireTickerScroll() {
  const box = $("#ticker");
  $("#tickerSort").onclick = () => {
    tickerByChange = !tickerByChange;
    store("tickerByChange", tickerByChange);
    renderTicker();
  };
  $("#tickerFold").onclick = () => {
    tickerOneRow = $(".ticker").classList.contains("wrap");
    store("tickerOneRow", tickerOneRow);
    box.scrollLeft = 0;
    updateTickerArrows();
  };
  tickerMouse.addEventListener("change", updateTickerArrows);
  box.addEventListener("wheel", (e) => {
    if (box.scrollWidth <= box.clientWidth || Math.abs(e.deltaX) > Math.abs(e.deltaY)) return; // a sideways swipe scrolls by itself
    e.preventDefault();
    box.scrollLeft += e.deltaY;
  }, { passive: false });
  box.addEventListener("scroll", updateTickerArrows, { passive: true });
  const step = (dir) => box.scrollBy({ left: dir * box.clientWidth * 0.7, behavior: "smooth" });
  $("#tickerLeft").onclick = () => step(-1);
  $("#tickerRight").onclick = () => step(1);
  addEventListener("resize", updateTickerArrows);
}

// the chart toolbar on a narrow column: icons only when it doesn't fit, a second line when even that doesn't
function fitToolbar() {
  const tb = document.querySelector(".toolbar");
  if (!tb || !tb.offsetWidth) return;
  tb.classList.remove("tb-icons", "tb-wrap");
  const over = () => tb.scrollWidth > tb.clientWidth + 1;
  if (over()) tb.classList.add("tb-icons");
  if (over()) tb.classList.add("tb-wrap");
}
function wireToolbarFit() {
  const tb = document.querySelector(".toolbar");
  if (!tb) return;
  let raf = 0;
  new ResizeObserver(() => { cancelAnimationFrame(raf); raf = requestAnimationFrame(fitToolbar); }).observe(tb.parentElement);
  new MutationObserver(() => { cancelAnimationFrame(raf); raf = requestAnimationFrame(fitToolbar); }).observe($("#tfs"), { childList: true });
}

// a spread's candles: the bars both markets have. A ratio's true high and low aren't known, so they come from
// the bar's open, close and the two highs and lows over each other (one market's high over the other's low
// would draw wicks far past anything the ratio reached)
function ratioCandles(ca, cb) {
  const byTime = new Map(cb.map((c) => [c.time, c]));
  const candles = [];
  for (const x of ca) {
    const y = byTime.get(x.time);
    if (!y || !y.open || !y.close || !y.high || !y.low) continue;
    const o = x.open / y.open, c = x.close / y.close, h = x.high / y.high, l = x.low / y.low;
    candles.push({ time: x.time, open: o, close: c, high: Math.max(o, c, h, l), low: Math.min(o, c, h, l) });
  }
  return candles;
}

// ---------- a favourite's chart on hover ----------
// Resting the pointer on a favourite for a moment shows its last 24 hours in 15-minute candles, under it; a spread
// shows its ratio. Candles are kept a minute per market, so moving along the bar doesn't ask Lighter again.
const PEEK_TF = "15m", PEEK_BARS = 96, PEEK_TTL = 60000, PEEK_DELAY = 280;
const peek = { chart: null, series: null, sym: null, timer: 0, cache: new Map() };
const peekMouse = matchMedia("(hover: hover) and (pointer: fine)");
async function peekBars(sym) {
  const hit = peek.cache.get(sym);
  if (hit && Date.now() - hit.at < PEEK_TTL) return hit.bars;
  const get = (m) => api(`/candles?market_id=${m.id}&resolution=${PEEK_TF}&count=${PEEK_BARS}`);
  const pr = pairOf(sym);
  let bars;
  if (pr) { // the ratio of the two markets' candles, as on the main chart
    const [a, b] = await Promise.all([get(pr[0]), get(pr[1])]);
    bars = ratioCandles(a, b);
  } else {
    bars = await get(bySymbol[sym]);
  }
  peek.cache.set(sym, { at: Date.now(), bars });
  return bars;
}
async function showPeek(el) {
  const sym = el.dataset.sym, box = $("#tkPeek");
  peek.sym = sym;
  if (!peek.chart) {
    peek.chart = LightweightCharts.createChart($(".tkp-chart", box), {
      autoSize: true, handleScroll: false, handleScale: false,
      layout: { background: { color: "transparent" }, fontSize: 10, fontFamily: "JetBrains Mono, monospace" },
      rightPriceScale: { scaleMargins: { top: 0.08, bottom: 0.06 } },
      timeScale: { timeVisible: true, secondsVisible: false, fixLeftEdge: true, fixRightEdge: true },
      crosshair: { mode: 0, vertLine: { visible: false, labelVisible: false }, horzLine: { visible: false, labelVisible: false } },
    });
    peek.chart.applyOptions(LOCAL_TIME);
    peek.series = peek.chart.addSeries(LightweightCharts.CandlestickSeries, { borderVisible: false, priceLineStyle: 2, priceLineWidth: 1 });
  }
  peek.chart.applyOptions(chartTheme());
  peek.series.applyOptions({ upColor: C.green, downColor: C.red, wickUpColor: C.green, wickDownColor: C.red });
  // the ticker item above already shows the name, price and change: only the timeframe here
  $(".tkp-head", box).innerHTML = `<span class="tf">24h · ${PEEK_TF}</span>`;
  const r = el.getBoundingClientRect();
  box.style.left = Math.max(8, Math.min(r.left, innerWidth - 328)) + "px";
  box.style.top = r.bottom + 6 + "px";
  box.classList.add("loading");
  box.classList.remove("hidden");
  const bars = await peekBars(sym).catch(() => null);
  if (peek.sym !== sym) return; // the pointer moved on meanwhile
  if (!bars || !bars.length) { hidePeek(); return; }
  const pr = pairOf(sym), m = bySymbol[sym], d = pr ? ratioDecimals(bars[bars.length - 1].close) : decimals(m);
  peek.series.applyOptions({ priceFormat: { type: "price", precision: d, minMove: 1 / 10 ** d } });
  peek.series.setData(bars);
  peek.chart.timeScale().fitContent();
  box.classList.remove("loading");
}
function hidePeek() {
  clearTimeout(peek.timer);
  peek.sym = null;
  $("#tkPeek").classList.add("hidden");
}
function wireTickerPeek() {
  const box = $("#ticker");
  box.addEventListener("pointermove", (e) => {
    if (!peekMouse.matches || e.pointerType !== "mouse" || tickerDrag) return;
    const el = e.target.closest(".tk");
    const sym = el && el.dataset.sym;
    if (sym === (peek.sym || peek.pending)) return;
    clearTimeout(peek.timer);
    peek.pending = sym;
    if (!sym) { hidePeek(); return; }
    if (peek.sym) { showPeek(el); return; } // already open: it follows the pointer along the bar at once
    // the bar is redrawn every second with the prices: the favourite is found again by its name
    peek.timer = setTimeout(() => {
      const now = box.querySelector(`.tk[data-sym="${CSS.escape(sym)}"]`);
      if (peek.pending === sym && now) showPeek(now);
    }, PEEK_DELAY);
  });
  box.addEventListener("pointerleave", () => { peek.pending = null; hidePeek(); });
  box.addEventListener("pointerdown", () => { peek.pending = null; hidePeek(); }); // a click or a drag
  box.addEventListener("scroll", hidePeek, { passive: true });
}

// favourites row: drag an item sideways to reorder (a plain click still selects the market). On a touch screen
// a tap opens the market and a swipe scrolls the row; holding a favourite for a moment picks it up to move.
let tickerDrag = null, tickerDragEnd = 0;
const TICKER_HOLD = 350; // ms
function wireTickerDrag() {
  const box = $("#ticker");
  const lift = (d) => {
    d.lifted = true;
    d.el.classList.add("dragging");
    document.body.classList.add("reordering");
  };
  box.addEventListener("pointerdown", (e) => {
    const el = e.target.closest(".tk");
    if (!el || e.button !== 0 || tickerByChange) return; // sorted by change: the user's order isn't on screen to move
    const d = tickerDrag = { el, x0: e.clientX, y0: e.clientY, left0: el.offsetLeft, top0: el.offsetTop, moved: false, id: e.pointerId,
      touch: e.pointerType !== "mouse", lifted: false };
    if (d.touch) d.timer = setTimeout(() => {
      if (tickerDrag !== d) return;
      lift(d);
      if (navigator.vibrate) navigator.vibrate(10);
    }, TICKER_HOLD);
  });
  // once a favourite is picked up the finger moves it, not the row
  box.addEventListener("touchmove", (e) => { if (tickerDrag && tickerDrag.lifted) e.preventDefault(); }, { passive: false });
  box.addEventListener("contextmenu", (e) => { if (tickerDrag && tickerDrag.touch) e.preventDefault(); });
  box.addEventListener("pointermove", (e) => {
    const d = tickerDrag;
    if (!d || e.pointerId !== d.id) return;
    if (d.touch && !d.lifted) { // moving before the hold: a swipe, the row scrolls
      if (Math.hypot(e.clientX - d.x0, e.clientY - d.y0) > 8) { clearTimeout(d.timer); tickerDrag = null; }
      return;
    }
    if (!d.moved) {
      if (Math.hypot(e.clientX - d.x0, e.clientY - d.y0) < 5) return;
      d.moved = true;
      lift(d);
      try { box.setPointerCapture(e.pointerId); } catch {}
    }
    if ($(".ticker").classList.contains("wrap")) { // rows: move it before or after the favourite under the pointer
      const over = [...box.children].find((b) => {
        if (b === d.el) return false;
        const r = b.getBoundingClientRect();
        return e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom;
      });
      if (over) {
        const kids = [...box.children];
        box.insertBefore(d.el, kids.indexOf(over) < kids.indexOf(d.el) ? over : over.nextSibling);
      }
      d.el.style.transform = `translate(${d.left0 + e.clientX - d.x0 - d.el.offsetLeft}px, ${d.top0 + e.clientY - d.y0 - d.el.offsetTop}px)`;
      return;
    }
    // where the item's left edge would be, then swap with a neighbour once we pass its middle
    const left = d.left0 + e.clientX - d.x0;
    const mid = left + d.el.offsetWidth / 2;
    const prev = d.el.previousElementSibling, next = d.el.nextElementSibling;
    if (prev && mid < prev.offsetLeft + prev.offsetWidth / 2) box.insertBefore(d.el, prev);
    else if (next && mid > next.offsetLeft + next.offsetWidth / 2) box.insertBefore(next, d.el);
    d.el.style.transform = `translateX(${left - d.el.offsetLeft}px)`;
  });
  const finish = (e) => {
    const d = tickerDrag;
    if (!d || e.pointerId !== d.id) return;
    tickerDrag = null;
    clearTimeout(d.timer);
    if (d.lifted && !d.moved) { // held and let go in place: nothing moved, and no tap either
      d.el.classList.remove("dragging");
      document.body.classList.remove("reordering");
      tickerDragEnd = Date.now();
      return;
    }
    if (!d.moved) return;
    d.el.classList.remove("dragging");
    d.el.style.transform = "";
    document.body.classList.remove("reordering");
    const order = [...box.querySelectorAll(".tk")].map((b) => b.dataset.sym);
    favs = [...order, ...favs.filter((s) => !order.includes(s))];
    store("favs", favs);
    tickerDragEnd = Date.now(); // the click that follows a drag doesn't select the market
    renderTicker();
    if (!$("#picker").classList.contains("hidden")) renderPicker();
  };
  box.addEventListener("pointerup", finish);
  box.addEventListener("pointercancel", finish);
}

// ================= order book =================
// ---------- order book: live stream straight from Lighter's websocket ----------
// Snapshot on subscribe, then deltas (size 0 removes a level). Each update's begin_nonce
// must match the previous nonce; on a gap we resubscribe for a fresh snapshot.
const book = { ws: null, market: null, asks: new Map(), bids: new Map(), nonce: null, dirty: false, live: false, trades: [], liqs: [] };

function bookConnect() {
  if (book.ws || !info.ws_url) return;
  const ws = new WebSocket(info.ws_url);
  book.ws = ws;
  ws.onopen = () => bookSubscribe(activeMarket());
  book.lastMsg = Date.now();
  ws.onmessage = (ev) => {
    book.lastMsg = Date.now();
    const msg = JSON.parse(ev.data);
    if (msg.type === "ping") { ws.send(JSON.stringify({ type: "pong" })); return; }
    if (msg.type && msg.type.endsWith("/trade")) return bookTrades(msg);
    if (!msg.type || !msg.type.endsWith("order_book") || !book.market) return;
    if (msg.channel && msg.channel !== `order_book:${book.market.id}`) return;
    const ob = msg.order_book;
    if (msg.type === "subscribed/order_book") { book.asks.clear(); book.bids.clear(); }
    else if (book.nonce !== null && ob.begin_nonce !== book.nonce) { bookSubscribe(book.market, true); return; }
    const m = book.market;
    for (const [side, map] of [["asks", book.asks], ["bids", book.bids]]) {
      for (const lvl of ob[side] || []) {
        const price = +lvl.price / (m.multiplier || 1), size = +lvl.size * (m.multiplier || 1);
        if (size > 0) map.set(price, size); else map.delete(price);
      }
    }
    book.nonce = ob.nonce;
    book.live = true;
    book.dirty = true;
  };
  ws.onclose = () => {
    book.ws = null;
    book.live = false;
    if (showBook || showTape) setTimeout(bookConnect, 2000);
  };
}

// A stream can go quiet without closing (a tablet or phone whose network naps, a tab left in the background):
// the book and the trades would stay frozen at the last update. Nothing heard for a while, or the tab coming
// back into view after one: the stream is dropped and opened again, with a fresh snapshot.
const BOOK_QUIET = 30000;
function bookWatch() {
  const ws = book.ws;
  if (!ws || !(showBook || showTape) || ws.readyState !== 1 || Date.now() - book.lastMsg < BOOK_QUIET) return;
  ws.onclose = ws.onmessage = null;
  try { ws.close(); } catch {}
  book.ws = null;
  book.live = false;
  book.market = null;
  bookConnect();
}
setInterval(bookWatch, 5000);
document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") bookWatch(); });

function bookSubscribe(m, resync = false) {
  if (!book.ws || book.ws.readyState !== 1 || !m) return;
  if (book.market && (book.market.id !== m.id || resync)) {
    book.ws.send(JSON.stringify({ type: "unsubscribe", channel: `order_book/${book.market.id}` }));
    book.ws.send(JSON.stringify({ type: "unsubscribe", channel: `trade/${book.market.id}` }));
  }
  book.market = m;
  book.nonce = null;
  book.asks.clear();
  book.bids.clear();
  book.trades = [];
  book.liqs = [];
  book.ws.send(JSON.stringify({ type: "subscribe", channel: `order_book/${m.id}` }));
  book.ws.send(JSON.stringify({ type: "subscribe", channel: `trade/${m.id}` }));
}

// the stream is open while the book or the trades show
function loadBook() {
  if (!showBook && !showTape) return;
  if (!book.ws) bookConnect();
  else if (!book.market || book.market !== activeMarket()) bookSubscribe(activeMarket());
}

// the book's view (both sides, bids only, asks only), its size unit (the market's coin or dollars) and the price
// grouping (the tick times 1, 10, 100…, kept per market), like Lighter's own book
let bookView = load("bookView", "both"), bookUnit = load("bookUnit", "base"), bookGroups = load("bookGroup", {});
const BOOK_ROW = 20; // a level's height in px (16 line + 4 padding): as many as fit are shown
const bookGroupK = (m) => Math.min(4, Math.max(0, bookGroups[m.symbol] || 0));

// the best n levels of one side, grouped into buckets of g: asks round up, bids down, so a bucket never shows
// a better price than the levels inside it. Each is [price, size, dollars].
function bookLevels(map, asks, g, n) {
  const sorted = [...map].sort((x, y) => (asks ? x[0] - y[0] : y[0] - x[0]));
  const out = [];
  for (const [p, sz] of sorted) {
    const q = g ? (asks ? Math.ceil(p / g - 1e-9) : Math.floor(p / g + 1e-9)) * g : p;
    const last = out[out.length - 1];
    if (last && Math.abs(last[0] - q) < (g || 0) / 2) { last[1] += sz; last[2] += sz * p; continue; }
    if (out.length === n) break;
    out.push([q, sz, sz * p]);
  }
  return out;
}

function renderBook() {
  if (!book.dirty || !book.market) return;
  book.dirty = false;
  if (showTape) renderTape();
  if (showBook) drawBook();
}

function drawBook() {
  const m = book.market, k = bookGroupK(m), d = Math.max(0, decimals(m) - k);
  const g = k ? 10 ** -decimals(m) * 10 ** k : 0;
  const fit = (el) => Math.max(1, Math.floor(el.clientHeight / BOOK_ROW) || 14);
  const asks = bookLevels(book.asks, true, g, fit($("#bookAsks")));
  const bids = bookLevels(book.bids, false, g, fit($("#bookBids")));
  const usd = bookUnit === "usd";
  // short numbers, so the size and total columns never run into each other in the narrow column: dollars
  // 840, 12.5K, 2.35M; a size keeps fewer decimals the bigger it is (1.38K, 299.2, 26.01, 0.0123)
  const sd = m.size_decimals ?? 4;
  const fq = (v) => {
    if (v >= 1e6) return (v / 1e6).toFixed(2) + "M";
    if (v >= 1e4) return (v / 1e3).toFixed(1) + "K";
    if (usd) return v.toLocaleString("en-US", { maximumFractionDigits: v >= 100 ? 0 : 2 });
    if (v >= 1000) return (v / 1e3).toFixed(2) + "K";
    const dd = Math.min(sd, v >= 100 ? 1 : v >= 10 ? 2 : v >= 1 ? 3 : 4);
    return v.toFixed(dd);
  };
  const rows = (lvls, rev) => {
    let tot = 0;
    const withTot = lvls.map(([p, sz, dol]) => { const v = usd ? dol : sz; tot += v; return [p, v, tot]; });
    const max = tot || 1;
    const html = withTot.map(([p, v, t]) => `<div class="lvl"><i style="width:${(t / max) * 100}%"></i><span>${p.toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d })}</span><span>${fq(v)}</span><span>${fq(t)}</span></div>`);
    return (rev ? html.reverse() : html).join("");
  };
  $("#bookAsks").innerHTML = rows(asks, true);
  $("#bookBids").innerHTML = rows(bids, false);
  $("#bookUnit span").textContent = usd ? "USD" : m.symbol;
  $("#bookGroup span").textContent = (10 ** -decimals(m) * 10 ** k).toFixed(d);
  const a = asks[0] && asks[0][0], b = bids[0] && bids[0][0];
  const ra = [...book.asks.keys()].reduce((x, y) => Math.min(x, y), Infinity), rb = [...book.bids.keys()].reduce((x, y) => Math.max(x, y), -Infinity);
  if (a && b && isFinite(ra) && isFinite(rb)) {
    const spread = ((ra - rb) / ((ra + rb) / 2)) * 10000;
    $("#bookMid").innerHTML = `<span>${fp((ra + rb) / 2, m)}</span><small>spread ${spread.toFixed(1)} bps</small>`;
  }
}

// ---------- the latest trades, from the same stream: the snapshot brings the last 50 and the recent
// liquidations, updates bring the new ones. A buy is a taker buying (the maker was the ask).
let tradeView = load("tradeView", "both"), tradeUnit = load("tradeUnit", "base"), tradeMin = load("tradeMin", 0), tradeKind = load("tradeKind", "all");
const TRADE_KEEP = 200;
function bookTrades(msg) {
  const m = book.market;
  if (!m || (msg.channel && msg.channel !== `trade:${m.id}`)) return;
  const conv = (x) => ({ id: x.trade_id, price: +x.price / (m.multiplier || 1), size: +x.size * (m.multiplier || 1),
    usd: +x.usd_amount, buy: !!x.is_maker_ask, liq: x.type === "liquidation" || x.type === "deleverage", at: x.timestamp });
  const add = (list, xs) => {
    const seen = new Set(list.map((x) => x.id));
    const fresh = (xs || []).map(conv).filter((x) => !seen.has(x.id));
    return [...fresh, ...list].sort((x, y) => y.at - x.at || y.id - x.id).slice(0, TRADE_KEEP);
  };
  if (msg.type === "subscribed/trade") { book.trades = []; book.liqs = []; }
  book.trades = add(book.trades, msg.trades);
  book.liqs = add(book.liqs, [...(msg.liquidation_trades || []), ...(msg.trades || []).filter((x) => x.type === "liquidation" || x.type === "deleverage")]);
  book.dirty = true;
}

// the size filter, in the unit the trades show: the market's coin or dollars
const tradeMins = () => (tradeUnit === "usd" ? [0, 100, 1000, 10000, 100000, 1000000] : [0, 0.01, 0.02, 0.05, 0.1, 1, 10, 100]);
const fminLabel = (v) => (!v ? t("Tutti") : "> " + (tradeUnit === "usd" ? "$" + (v >= 1e6 ? v / 1e6 + "M" : v >= 1e3 ? v / 1e3 + "K" : v) : v));

function renderTape() {
  const m = book.market, el = $("#tradeList");
  const usd = tradeUnit === "usd";
  const min = tradeMins().includes(tradeMin) ? tradeMin : 0;
  $("#tradeUnit span").textContent = usd ? "USD" : m.symbol;
  $("#tradeMin span").textContent = fminLabel(min);
  $("#tradeKind span").textContent = tradeKind === "liq" ? t("Liquidazioni") : t("Tutti");
  const n = Math.max(1, Math.floor(el.clientHeight / BOOK_ROW) || 20);
  const today = new Date().toDateString();
  const when = (ms) => {
    const d = new Date(ms), p2 = (v) => String(v).padStart(2, "0");
    return d.toDateString() === today ? `${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}`
      : `${p2(d.getMonth() + 1)}/${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}`;
  };
  const list = (tradeKind === "liq" ? book.liqs : book.trades)
    .filter((x) => (tradeView === "both" || (tradeView === "bids") === x.buy) && (usd ? x.usd : x.size) > min).slice(0, n);
  el.innerHTML = list.length ? list.map((x) => `<div class="lvl tr ${x.buy ? "buy" : "sell"}${x.liq ? " liq" : ""}"><span>${fp(x.price, m)}</span>`
    + `<span>${usd ? x.usd.toLocaleString("en-US", { maximumFractionDigits: x.usd >= 100 ? 0 : 2 }) : fsize(x.size, m)}</span><span>${when(x.at)}</span></div>`).join("")
    : `<div class="trade-none">${book.live ? t("Nessun trade") : "—"}</div>`;
}

// both sides or one, for the book (bids / asks) and for the trades (buys / sells), each remembered
function setBookView(v) {
  bookView = v;
  store("bookView", v);
  markViews("#book", v);
}
function setTapeView(v) {
  tradeView = v;
  store("tradeView", v);
  markViews("#tape", v);
}
function markViews(panel, v) {
  $(panel).dataset.view = v;
  $$(panel + " .book-views button").forEach((b) => { b.classList.toggle("active", b.dataset.view === v); b.setAttribute("aria-checked", String(b.dataset.view === v)); });
  book.dirty = true;
  renderBook();
}

// the small menus under the panels' unit, grouping and filters (each panel has its own)
function openBookMenu(btn, items) {
  const menu = btn.parentElement.querySelector(".book-menu");
  if (!menu.classList.contains("hidden") && menu.dataset.for === btn.id) return closeBookMenu();
  closeBookMenu();
  if (!menu.classList.contains("hidden") && menu.dataset.for === btn.id) return closeBookMenu();
  menu.dataset.for = btn.id;
  menu.innerHTML = items.map(([label, on], i) => `<button type="button" role="menuitemradio" aria-checked="${on}" data-i="${i}"${on ? ' class="on"' : ""}><span>${esc(label)}</span>${on ? "<b>✓</b>" : ""}</button>`).join("");
  menu.style.left = "";
  menu.style.right = `${btn.parentElement.offsetWidth - btn.offsetLeft - btn.offsetWidth}px`;
  menu.classList.remove("hidden");
  menu.onclick = (e) => {
    const b = e.target.closest("[data-i]");
    if (!b) return;
    items[+b.dataset.i][2]();
    closeBookMenu();
    book.dirty = true;
    renderBook();
  };
}
function closeBookMenu() { $$(".book-menu").forEach((x) => x.classList.add("hidden")); }

function wireBook() {
  if (!["both", "bids", "asks"].includes(bookView)) bookView = "both";
  if (!["both", "bids", "asks"].includes(tradeView)) tradeView = "both";
  setBookView(bookView);
  setTapeView(tradeView);
  $("#tapeViews").onclick = (e) => { const b = e.target.closest("[data-view]"); if (b) setTapeView(b.dataset.view); };
  $("#tradeUnit").onclick = (e) => {
    e.stopPropagation();
    const m = book.market || activeMarket();
    const pick = (u) => () => { if (u !== tradeUnit) { tradeUnit = u; tradeMin = 0; store("tradeUnit", u); store("tradeMin", 0); } };
    openBookMenu($("#tradeUnit"), [[m ? m.symbol : "Coin", tradeUnit !== "usd", pick("base")], ["USD", tradeUnit === "usd", pick("usd")]]);
  };
  $("#tradeMin").onclick = (e) => {
    e.stopPropagation();
    openBookMenu($("#tradeMin"), tradeMins().map((v) => [fminLabel(v), v === tradeMin || (!v && !tradeMins().includes(tradeMin)), () => { tradeMin = v; store("tradeMin", v); }]));
  };
  $("#tradeKind").onclick = (e) => {
    e.stopPropagation();
    const pick = (k) => () => { tradeKind = k; store("tradeKind", k); };
    openBookMenu($("#tradeKind"), [[t("Tutti"), tradeKind !== "liq", pick("all")], [t("Liquidazioni"), tradeKind === "liq", pick("liq")]]);
  };
  $("#bookViews").onclick = (e) => { const b = e.target.closest("[data-view]"); if (b) setBookView(b.dataset.view); };
  $("#bookUnit").onclick = (e) => {
    e.stopPropagation();
    const m = book.market || activeMarket();
    const pick = (u) => () => { bookUnit = u; store("bookUnit", u); };
    openBookMenu($("#bookUnit"), [[m ? m.symbol : "Coin", bookUnit !== "usd", pick("base")], ["USD", bookUnit === "usd", pick("usd")]]);
  };
  $("#bookGroup").onclick = (e) => {
    e.stopPropagation();
    const m = book.market || activeMarket();
    if (!m) return;
    const tick = 10 ** -decimals(m), cur = bookGroupK(m);
    openBookMenu($("#bookGroup"), [0, 1, 2, 3, 4].map((k) => [(tick * 10 ** k).toFixed(Math.max(0, decimals(m) - k)), k === cur, () => { bookGroups[m.symbol] = k; store("bookGroup", bookGroups); }]));
  };
  document.addEventListener("click", (e) => { if (!e.target.closest(".book-menu")) closeBookMenu(); });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") closeBookMenu(); });
  // a taller or shorter column shows more or fewer levels
  const ro = new ResizeObserver(() => { book.dirty = true; renderBook(); });
  ro.observe($("#book"));
  ro.observe($("#tape"));
}

function toggleBook(v) {
  showBook = v;
  store("book", v);
  $("#book").classList.toggle("hidden", !v);
  $("#obToggle").classList.toggle("active", v);
  bookStream();
}
function toggleTape(v) {
  showTape = v;
  store("tape", v);
  $("#tape").classList.toggle("hidden", !v);
  $("#tapeToggle").classList.toggle("active", v);
  bookStream();
}
// open the stream while either panel shows, close it when neither does
function bookStream() {
  book.dirty = true;
  if (showBook || showTape) { loadBook(); renderBook(); }
  else if (book.ws) { book.ws.close(); book.market = null; }
}

// ================= confirm with a second click =================
// Instead of the browser's confirm() dialog, a button that needs confirming changes its label on the
// first click (e.g. "Confirm LONG WTI · $10,231") and acts on a second click within 4 seconds.
// Anything else (Esc, a click elsewhere, editing the ticket, the timeout) puts it back.
// Buttons carry data-ck="<key>"; tables that redraw call markConfirm() so the state survives.
let pendingConfirm = null; // { key, text }
const CONFIRM_MS = 4000;

// the chart menu's items that act at once (the position's SL/TP, a pair's SL/TP, cancelling an order or a
// pair stop) ask for a second tap on touch screens; filling the ticket or setting an alert doesn't
function confirmOnTouch(items) {
  if (!touchUI()) return items;
  for (const it of items) if (!it.confirm && (it.note === t("subito") || (it.cls || "").includes("danger"))) it.confirm = `${t("Conferma")}: ${it.label}`;
  return items;
}

// a finger slips more easily than a mouse: on touch screens the actions that trade on one click
// (cancelling an order, the chart menu's "now" items) ask for a second tap too; partial closes ask
// everywhere
const touchUI = () => matchMedia("(hover: none)").matches;

function askConfirm(key, text) {
  if (busyQbtns.has(key)) return false; // already on its way
  if (pendingConfirm && pendingConfirm.key === key) { cancelConfirm(); return true; }
  cancelConfirm();
  pendingConfirm = { key, text };
  markConfirm();
  clearTimeout(askConfirm.timer);
  askConfirm.timer = setTimeout(cancelConfirm, CONFIRM_MS);
  return false;
}

// A close or a reverse on its way: its button, in the table and on the chart's tag, shows a spinner from the
// confirming click until the position changes (the server accepts the order before the fill reaches the page)
const busyQbtns = new Map(); // data-ck -> the table button's width
const BUSY_MS = 6000; // accepted but nothing changed: the button comes back
const SPIN_MS = 650; // b-spin on these buttons
function markBusyQbtns() {
  for (const el of $$(".q-busy")) {
    if (!busyQbtns.has(el.dataset.ck)) { el.classList.remove("q-busy"); el.style.width = ""; }
  }
  for (const [ck, w] of busyQbtns) {
    for (const el of $$(`:is(.qbtn button, .pt-x)[data-ck="${ck}"]`)) {
      if (el.classList.contains("q-busy")) continue;
      if (w && el.closest(".qbtn")) el.style.width = w + "px";
      el.style.setProperty("--spin-at", `-${Math.round(performance.now() % SPIN_MS)}ms`); // a redrawn button goes on turning from where it was
      el.classList.add("q-busy");
    }
  }
}
// fn sends the order and returns true once accepted; mids: the markets whose position it changes
async function runPosBusy(ck, mids, fn) {
  if (busyQbtns.has(ck)) return;
  const sizes = () => mids.map((id) => { const p = account && account.positions.find((x) => x.market_id === id); return p ? p.size : 0; }).join();
  const before = sizes(), el = $(`.qbtn button[data-ck="${ck}"]`);
  busyQbtns.set(ck, el ? el.offsetWidth : 0);
  markBusyQbtns();
  try {
    if (!(await fn())) return;
    for (const end = Date.now() + BUSY_MS; mids.length && sizes() === before && Date.now() < end;) await new Promise((r) => setTimeout(r, 100));
  } finally { busyQbtns.delete(ck); markBusyQbtns(); }
}
// closes f% of a position at market, already confirmed
function closePosition(mid, f) {
  return runPosBusy(f === 100 ? `close:${mid}` : `close:${mid}:${f}`, [mid], async () => {
    try { await api(`/close?market_id=${mid}&fraction=${f / 100}`, { method: "POST" }); toast(t("Chiusura {f}%: ordine accettato", { f }), "ok"); return true; }
    catch (err) { toast(err.message, true); }
  });
}

function markConfirm() {
  markBusyQbtns();
  if (!pendingConfirm) return;
  for (const el of $$(`[data-ck="${pendingConfirm.key}"]`)) {
    if (!el.classList.contains("confirming")) {
      el.dataset.ckText = el.textContent;
      el.dataset.ckTitle = el.title;
      // the position's close buttons keep their width, so the row doesn't move: a short "OK?" instead
      if (el.closest(".qbtn")) el.style.width = el.offsetWidth + "px";
    }
    el.classList.add("confirming");
    el.textContent = el.closest(".qbtn") ? "OK?" : pendingConfirm.text;
    el.title = pendingConfirm.text;
  }
}

function cancelConfirm() {
  if (!pendingConfirm) return;
  for (const el of $$(`[data-ck="${pendingConfirm.key}"]`)) {
    el.classList.remove("confirming");
    el.textContent = el.dataset.ckText;
    el.title = el.dataset.ckTitle || "";
    el.style.width = "";
  }
  pendingConfirm = null;
}

// ================= ticket =================
// The quick sizes: a share of the money available, rounded to the coarsest step that still gives four different
// sizes (dollars to the nearest 50 on an ordinary account, a market's quantity to whole units where it can).
const CHIP_SHARES = [1, 2.5, 5, 10];

function chipSteps(unit, m) {
  if (unit !== "base") return [50, 10, 5, 1];
  return Array.from({ length: m.size_decimals + 1 }, (_, i) => +(10 ** -i).toFixed(m.size_decimals));
}

function quickChips(unit, m) {
  if (unit === "equity_pct") return CHIP_SHARES.map((v) => [v, v + "%"]);
  const dollars = unit !== "base";
  const money = account && account.available > 0 ? account.available : 0;
  const p = prices[m.id], price = dollars ? 1 : p ? ticketRef(m, p) : 0;
  const label = (v) => (dollars ? "$" + v : String(v));
  if (money && price) {
    const raw = CHIP_SHARES.map((share) => (money * share) / 100 / price);
    const decimals = dollars ? 0 : m.size_decimals;
    for (const step of chipSteps(unit, m)) {
      const out = raw.map((v) => +(Math.round(v / step) * step).toFixed(decimals));
      if (out[0] > 0 && new Set(out).size === out.length) return out.map((v) => [v, label(v)]);
    }
    // so little that even the finest step can't tell them apart: the smallest four sizes, still on the account's scale
    const fine = chipSteps(unit, m).at(-1);
    let prev = 0;
    return raw.map((v) => {
      prev = +Math.max(Math.round(v / fine) * fine, prev + fine).toFixed(decimals);
      return [prev, label(prev)];
    });
  }
  // no money to take a share of (read only, or all of it in use): sizes that fit any account
  if (dollars) return [25, 50, 100, 250].map((v) => [v, label(v)]);
  return [1, 5, 10, 50].map((x) => +(x * 10 ** -Math.max(0, m.size_decimals - 2)).toFixed(m.size_decimals)).map((v) => [v, label(v)]);
}

// max: a last button for the largest size the money available opens at this leverage
function renderChips(chips, max = false) {
  const box = $("#tkChips");
  const html = chips.map(([v, label]) => `<button data-v="${v}" title="${t("Aggiunge {v} alla size: clicca più volte per sommare", { v: label })}">${label}</button>`).join("")
    + (max ? `<button data-max title="${t("La size più grande che il disponibile apre a questa leva")}">Max</button>` : "");
  if (box.dataset.html !== html) { box.innerHTML = html; box.dataset.html = html; } // not under a click on the way
}

// what's held on the market in the ticket, among the account's figures
function setAccPos(html) {
  for (const id of ["#accPos", "#accPosDt"]) $(id).classList.toggle("hidden", !html);
  $("#accPos").innerHTML = html;
}

function positionLabel(size, m) {
  return size ? `${size > 0 ? "Long" : "Short"} ${fsize(size, m)} ${m.symbol}` : "—";
}

function renderSizeContext(m, pos) {
  $("#tkSizeContext").classList.toggle("hidden", !account || ticket.kind === "basket");
  $("#tkAvailable").textContent = account ? fusd(account.available) : "—";
  const value = $("#tkPosition");
  value.textContent = positionLabel(pos?.size, m);
  value.className = pos ? cls(pos.size) : "";
}

// Cross / Isolated: Lighter changes a market's margin mode only with nothing on it, neither a position nor an
// open order (checked on its testnet), so the other mode is locked until then
function renderTicketMode() {
  const m = activeMarket();
  if (!m || activePair()) return;
  const set = levSet(m), isolated = !!(set && !set.cross);
  const pos = account && account.positions.some((p) => p.market_id === m.id);
  const resting = (openOrders[m.id] || []).length > 0;
  $$("#tkMode [data-cross]").forEach((b) => {
    const on = (b.dataset.cross === "0") === isolated;
    b.classList.toggle("active", on);
    b.disabled = (pos || resting) && !on;
    b.title = b.disabled ? t(pos ? "Chiudi la posizione per passare tra cross e isolated" : "Annulla gli ordini aperti su questo mercato per passare tra cross e isolated")
      : t(b.dataset.cross === "1" ? "Cross: usa tutto il margine dell'account, e la liquidazione guarda tutto l'account" : "Isolated: rischia solo il margine di questa posizione");
  });
}

// Where something runs, marked only when it isn't Lighter itself: an order on Lighter needs nothing else to work,
// so it carries no mark. A cloud is LighterDeck's server (it goes on with the page closed, and stops if the server
// does); a window is this page (it works only while LighterDeck is open: alerts, and everything in paper).
const RUNS_SVG = {
  server: '<svg viewBox="0 0 16 16" width="11" height="11" aria-hidden="true"><path d="M4.6 12.5a3 3 0 0 1-.5-5.96 4 4 0 0 1 7.8.56 2.75 2.75 0 0 1-.4 5.4z" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/></svg>',
  page: '<svg viewBox="0 0 16 16" width="11" height="11" aria-hidden="true"><rect x="2" y="3" width="12" height="10" rx="1.6" fill="none" stroke="currentColor" stroke-width="1.4"/><path d="M2 6.3h12" stroke="currentColor" stroke-width="1.4"/></svg>',
};
// what: "auto" (an automation), "trail" (an automation whose stop is an order on Lighter), "alert"
function runsWhere(what) { return what === "alert" || Paper.on ? "page" : "server"; }
function runsTitle(what) {
  if (what === "alert") return t("Gira in questa pagina: avvisa solo mentre LighterDeck è aperto");
  if (Paper.on) return t("Paper: gira in questa pagina, solo mentre LighterDeck è aperto");
  if (what === "trail") return t("Il server di LighterDeck sposta lo stop, anche a pagina chiusa.");
  return t("Ci pensa il server di LighterDeck, anche a pagina chiusa. Se il server si ferma, si mette in pausa finché non riparte.");
}
const runsIcon = (what) => `<i class="runs runs-${runsWhere(what)}" title="${esc(runsTitle(what))}">${RUNS_SVG[runsWhere(what)]}</i>`;
// the marks written in the page itself (ticket, menus, tabs) follow paper / live and the language
function renderRuns() {
  for (const el of $$("i[data-runs]")) {
    const where = runsWhere(el.dataset.runs), title = runsTitle(el.dataset.runs);
    if (el.dataset.where === where && el.title === title) continue;
    el.className = `runs runs-${where}`;
    el.dataset.where = where;
    el.title = title;
    el.innerHTML = RUNS_SVG[where];
  }
}

// Another market in the ticket: the prices and the size typed for the old one mean nothing here (ETH kept AUDUSD's
// 0.65 limit). They are cleared, and a limit starts from this market's mid; the kind, side and options stay.
let ticketSym = null;
function resetTicketFor(sym) {
  const before = ticketSym;
  ticketSym = sym;
  if (before === null || before === sym) return;
  if (pendingConfirm?.key === "order") cancelConfirm();
  hideTicketMsg();
  for (const id of ["#tkPrice", "#tkTrig", "#tkTwapPx", "#tkChaseCap", "#tkScaleFrom", "#tkScaleTo"]) $(id).value = "";
  if (ticket.kind !== "basket") $("#tkSize").value = ""; // a basket has its own markets, whatever the chart shows
  for (const id of ["Sl", "Tp"]) {
    for (const x of ["", "Limit", "Move"]) $(`#tk${id}${x}`).value = "";
    $(`#tk${id}Move`).setCustomValidity("");
    exitAnchor[id].on = "price";
  }
  const levels = readTpLevels();
  if (levels) renderTpLevels(levels.map((l) => ({ price: null, pct: l.pct })));
  const trail = $("#tkTrail").checked && readTrail($("#tkTrailBox"));
  if (trail && trail.mode === "price") { $("#tkTrail").checked = false; renderTicketTrail(); } // a distance in the old market's price
  if (hasLimitField() && !activePair()) fillMid();
}

function renderTicket() {
  renderRuns();
  const pr = activePair();
  $(".ticket").classList.toggle("pair", !!pr);
  renderOrderLink(pr ? null : activeMarket());
  if (pr) return renderPairTicket(pr);
  $('#sideSel [data-side="buy"]').textContent = "Buy / Long";
  $('#sideSel [data-side="sell"]').textContent = "Sell / Short";
  $('#sideSel [data-side="buy"]').title = t("Buy / Long · B"); // a pair set its legs here
  $('#sideSel [data-side="sell"]').title = t("Sell / Short · S");
  const m = activeMarket();
  if (!m) return;
  $("#tkSym").textContent = m.symbol;
  const pos = account && account.positions.find((p) => p.market_id === m.id);
  renderSizeContext(m, pos);
  const set = levSet(m);
  const levNow = set ? set.leverage : m.default_leverage;
  $("#tkLev").textContent = levNow ? `${levNow}x` : "—";
  renderTicketMode();
  setAccPos(pos ? `<span class="${pos.size > 0 ? "up" : "down"}">${pos.size > 0 ? "Long" : "Short"} ${fsize(pos.size, m)} ${esc(m.symbol)}</span>` : "");
  const unit = $("#tkUnit").value;
  $('#tkUnit option[value="base"]').textContent = m.symbol; // the menu is the size's unit
  // in the market's own unit its logo sits beside the name: which market the ticket trades, at a glance
  const unitIco = $("#tkUnitIco"), icoSym = unit === "base" ? m.symbol : "";
  if (unitIco.dataset.sym !== icoSym) { unitIco.dataset.sym = icoSym; unitIco.innerHTML = icoSym ? ico(icoSym, "xs") : ""; }
  $("#tkSizeUnit").textContent = { usd: "USD", base: m.symbol, equity_pct: "%", risk_usd: "USD" }[unit];
  syncSizeSlider(m, +$("#tkSize").value ? null : 0, null);
  const showsLimit = hasLimitField(), showsMarket = ticket.kind === "market" || ticket.kind === "rfq" || (ticket.kind === "conditional" && ticketAdv.exec === "market");
  $$(".limit-only").forEach((e) => e.classList.toggle("hidden", !showsLimit));
  $$(".market-only").forEach((e) => e.classList.toggle("hidden", !showsMarket));
  $("#tkPost").closest("label").classList.toggle("hidden", !["limit", "scale", "iceberg"].includes(ticket.kind));
  $(".ticket").dataset.kind = ticket.kind;
  $$("#sideSel [data-side]").forEach((b) => b.classList.toggle("active", b.dataset.side === ticket.side));
  $$("#kindSel [data-kind]").forEach((b) => b.classList.toggle("active", b.dataset.kind === ticket.kind));
  $("#advBtn").classList.toggle("active", !isBasicKind());
  $("#advName").textContent = { conditional: t("Condizionale"), twap: "TWAP", scale: "Scale", chase: "Chase Limit", iceberg: "Iceberg", basket: "Basket", rfq: "RFQ" }[ticket.kind] || t("Avanzati");
  $$("#tkCondExec [data-exec]").forEach((b) => b.classList.toggle("active", b.dataset.exec === ticketAdv.exec));
  $$("#tkScaleDist [data-dist]").forEach((b) => b.classList.toggle("active", b.dataset.dist === ticketAdv.dist));
  $$("#tkTwapStyle [data-style]").forEach((b) => b.classList.toggle("active", b.dataset.style === ticketAdv.twapStyle));
  $("#tkTwapMin").min = twapStyled() ? 1 : 5;
  const ex = $("#tkExec");
  ex.className = "execute" + (!info.trading ? " connect" : ticket.side === "sell" ? " sell" : "");
  ex.textContent = info.trading ? `${ticket.side === "buy" ? "Buy / Long" : "Sell / Short"} ${m.symbol}${Paper.on ? " · Paper" : ""}`
    : (liveFirst() ? t("Collega Lighter per fare trading") : t("Sola lettura · collega un'API key"));
  renderTicketSwitch();
  if (ticket.kind === "basket") {
    $("#tkSym").textContent = "Basket";
    if (info.trading) ex.textContent = `Basket · ${t("{n} mercati", { n: ticketAdv.legs.length })}${Paper.on ? " · Paper" : ""}`;
    ex.className = "execute" + (!info.trading ? " connect" : "");
  }
  ex.disabled = false;
  renderRfq(m, ex);
  ex.dataset.ckText = ex.textContent;
  markConfirm();
  updateTicketSummary();
}

function ticketBody() {
  const m = activeMarket();
  const body = {
    market_id: m.id, side: ticket.side, kind: ticket.kind, size: +$("#tkSize").value, unit: $("#tkUnit").value,
    reduce_only: $("#tkReduce").checked,
  };
  // the advanced kinds carry their own fields; SL, TP and trailing go on the position afterwards
  if (ticket.kind === "rfq") return { ...body, kind: "market", slippage_bps: +$("#tkSlip").value || 50 };
  if (ticket.kind === "conditional") {
    body.trigger_price = +$("#tkTrig").value;
    body.cond_exec = ticketAdv.exec;
    if (ticketAdv.exec === "limit") body.price = +$("#tkPrice").value;
    else body.slippage_bps = +$("#tkSlip").value || 50;
    return body;
  }
  if (ticket.kind === "twap") {
    body.twap_minutes = Math.round(+$("#tkTwapMin").value);
    body.twap_style = ticketAdv.twapStyle;
    if (+$("#tkTwapPx").value) body.price = +$("#tkTwapPx").value;
    return body;
  }
  if (ticket.kind === "chase") {
    if (+$("#tkChaseCap").value) body.chase_cap = +$("#tkChaseCap").value;
    if (+$("#tkChaseMin").value) { body.chase_minutes = +$("#tkChaseMin").value; body.chase_market = $("#tkChaseEnd").checked; }
    if (+$("#tkChaseSlice").value && +$("#tkChaseSlice").value < 100) body.chase_slice = +$("#tkChaseSlice").value;
    return body;
  }
  if (ticket.kind === "iceberg") {
    Object.assign(body, { price: +$("#tkPrice").value, ice_slice: +$("#tkIceSlice").value, post_only: $("#tkPost").checked });
    return body;
  }
  if (ticket.kind === "scale") {
    Object.assign(body, { scale_from: +$("#tkScaleFrom").value, scale_to: +$("#tkScaleTo").value, scale_count: Math.round(+$("#tkScaleN").value), scale_dist: ticketAdv.dist, post_only: $("#tkPost").checked });
    return body;
  }
  if (+$("#tkSl").value) body.sl_price = +$("#tkSl").value;
  const levels = readTpLevels();
  if (levels) {
    body.tp_levels = levels;
    body.be_after_tp1 = $("#tkTpBe").checked;
  } else if (+$("#tkTp").value) body.tp_price = +$("#tkTp").value;
  for (const [id, key] of [["Sl", "sl"], ["Tp", "tp"]]) {
    if ((id !== "Tp" || !levels) && $(`#tk${id}Exec`).value === "limit") {
      body[`${key}_limit_price`] = +$(`#tk${id}Limit`).value;
    }
  }
  if ($("#tkTrail").checked && !body.reduce_only) body.trail = readTrail($("#tkTrailBox"));
  if (ticket.kind === "limit") {
    body.price = +$("#tkPrice").value;
    body.post_only = $("#tkPost").checked;
  } else {
    body.slippage_bps = +$("#tkSlip").value || 50;
  }
  return body;
}

// ---------- pair ticket: on a spread chart, long one market and short the other, same dollar value ----------
// Buy side = long the spread (long the first market, short the second); sell side the other way round.
const pairLegs = () => { const [a, b] = activePair(); return ticket.side === "buy" ? [a, b] : [b, a]; }; // [long, short]

function renderPairTicket([a, b]) {
  $("#tkSym").textContent = `${a.symbol}/${b.symbol}`;
  const held = (m) => { const p = account && account.positions.find((x) => x.market_id === m.id); return p ? `<span class="${p.size > 0 ? "up" : "down"}">${m.symbol} ${p.size > 0 ? "Long" : "Short"} ${fsize(p.size, m)}</span>` : ""; };
  setAccPos([held(a), held(b)].filter(Boolean).join(" · "));
  // two lines, one per leg, so long names fit the button (each line ends in … if it still doesn't)
  const legs = (x, y) => `<span>${x} ${esc(a.symbol)}</span><span>${y} ${esc(b.symbol)}</span>`;
  $('#sideSel [data-side="buy"]').innerHTML = legs("Long", "Short");
  $('#sideSel [data-side="sell"]').innerHTML = legs("Short", "Long");
  $('#sideSel [data-side="buy"]').title = `Long ${a.symbol} / Short ${b.symbol}`;
  $('#sideSel [data-side="sell"]').title = `Short ${a.symbol} / Long ${b.symbol}`;
  $$("#sideSel [data-side]").forEach((x) => x.classList.toggle("active", x.dataset.side === ticket.side));
  $("#tkSizeUnit").textContent = "USD";
  renderChips(quickChips("usd", a));
  $$(".market-only").forEach((e) => e.classList.remove("hidden"));
  const ex = $("#tkExec");
  const [l, s] = pairLegs();
  ex.className = "execute" + (!info.trading ? " connect" : ticket.side === "sell" ? " sell" : "");
  ex.textContent = info.trading ? `Long ${l.symbol} / Short ${s.symbol}${Paper.on ? " · Paper" : ""}` : (liveFirst() ? t("Collega Lighter per fare trading") : t("Sola lettura · collega un'API key"));
  renderTicketSwitch();
  ex.disabled = false;
  ex.dataset.ckText = ex.textContent;
  markConfirm();
  updateTicketSummary();
}

function pairBody() {
  const [l, s] = pairLegs(), sh = pairShares();
  return { long_id: l.id, short_id: s.id, size_usd: +$("#tkSize").value, long_share: +sh[l.id].toFixed(4), slippage_bps: +$("#tkSlip").value || 50 };
}

// How the pair's value splits between the legs: half each, or by the hedge ratio, $1 of the spread's first
// market against $β of the second, so a move of the second alone barely moves the pair. β comes from the spread's
// chart (its timeframe, last 200 candles) and is offered only with a correlation worth hedging on.
let pairWeight = load("pairWeight", "equal") === "beta" ? "beta" : "equal";
const PAIR_BETA_MIN = 0.25, PAIR_BETA_MAX = 4;
function pairHedge() {
  const [a, b] = activePair();
  const p = [panels[activeIdx], ...panels].find((x) => x && x.pair && x.pair[0].id === a.id && x.pair[1].id === b.id && x.pairStats);
  const st = p && p.pairStats;
  if (!st || !(st.beta > 0) || Math.abs(st.rho) < PAIR_MIN_RHO) return null;
  return { ...st, beta: Math.min(PAIR_BETA_MAX, Math.max(PAIR_BETA_MIN, st.beta)), tf: p.cfg.tf };
}
function pairShares() {
  const [a, b] = activePair(), hedge = pairWeight === "beta" ? pairHedge() : null;
  const sa = hedge ? 1 / (1 + hedge.beta) : 0.5;
  return { [a.id]: sa, [b.id]: 1 - sa, hedge };
}
function pairWeightRow(sh) {
  const [a, b] = activePair(), h = pairHedge();
  const why = h ? t("Hedge ratio dal grafico {tf}: ogni dollaro su {a} contro {beta} dollari su {b}", { tf: tfLabel(h.tf), a: esc(a.symbol), b: esc(b.symbol), beta: h.beta.toFixed(2) })
    : t("Serve il grafico dello spread aperto, con una correlazione di almeno {r}", { r: PAIR_MIN_RHO });
  const on = sh.hedge ? "beta" : "equal";
  return `<dt title="${t("Come si divide il valore fra le due gambe")}">${t("Pesi")}</dt><dd class="pair-w">` +
    `<button type="button" data-pw="equal" class="${on === "equal" ? "on" : ""}" title="${t("Lo stesso valore su ogni gamba")}">50/50</button>` +
    `<button type="button" data-pw="beta" class="${on === "beta" ? "on" : ""}" ${h ? "" : "disabled"} title="${why}">β ${h ? h.beta.toFixed(2) : "—"}</button></dd>`;
}

// The pair opens both legs at one leverage: the spread's first market's (BRENTOIL in BRENTOIL/WTI, as its own
// ticket has it). The second market is set to it before sending, or to its own maximum if lower; its mode
// (cross/isolated) stays. Lighter keeps one leverage per market, so a position already open there takes it too.
function pairLeverage() {
  const [a, b] = activePair();
  const now = (m) => { const set = levSet(m); return { lev: (set && set.leverage) || m.default_leverage || 1, cross: !set || set.cross !== false }; };
  const lev = now(a).lev, cur = now(b), to = Math.min(lev, levMax(b));
  return { first: a, second: b, lev, to, from: cur.lev, cross: cur.cross, change: Math.abs(cur.lev - to) > 1e-9,
    held: !!(account && account.positions.some((p) => p.market_id === b.id)) };
}

// the pair's largest total value: split as the weights say, each leg's margin at the pair's leverage plus its taker fee,
// out of what is available (an opposite position the legs would reduce isn't counted: it can only open more)
function pairMaxUsd(pl = pairLeverage()) {
  if (!account || !(account.available > 0)) return 0;
  const [a, b] = activePair(), sh = pairShares();
  const per = sh[a.id] * (1 / pl.lev + (feeRates(a).taker || 0)) + sh[b.id] * (1 / pl.to + (feeRates(b).taker || 0));
  return account.available / per;
}

// the slider as a share of that, following the value typed
function syncPairSlider(size, pl) {
  const row = $("#tkPctRow"), range = $("#tkPct"), box = $("#tkPctIn"), max = pairMaxUsd(pl), off = !(max > 0);
  const label = t("Quota del valore più grande che il disponibile apre, con le due gambe a questa leva");
  row.classList.toggle("hidden", !account);
  row.classList.toggle("sell", ticket.side === "sell");
  row.classList.toggle("off", off);
  row.title = range.title = label;
  for (const input of [range, box]) input.setAttribute("aria-label", label);
  range.disabled = box.disabled = off;
  const pct = !off && size > 0 ? Math.min(100, (size / max) * 100) : 0;
  if (document.activeElement !== range || !range.matches(":active")) range.value = Math.round(pct);
  range.style.setProperty("--p", range.value + "%");
  if (document.activeElement !== box) box.value = size > 0 && !off ? +(pct.toFixed(1)) : "";
}

// each leg's size, value, margin and fees from the book; the server preview checks both legs
function updatePairSummary() {
  const size = +$("#tkSize").value, pl = pairLeverage(), sh = pairShares();
  syncPairSlider(size, pl);
  const legs = pairLegs().map((m, i) => {
    const p = prices[m.id] || {}, ref = (i === 0 ? p.ask : p.bid) || p.mark;
    const lev = m.id === pl.first.id ? pl.lev : pl.to;
    const usd = size > 0 ? size * sh[m.id] : 0, qty = ref && usd ? usd / ref : 0;
    return { m, ref, lev, usd, qty, fee: usd * feeRates(m).taker, margin: usd / lev };
  });
  const levRow = pl.to < pl.lev
    ? `${esc(pl.first.symbol)} ${pl.lev}x · ${esc(pl.second.symbol)} ${pl.to}x (max)`
    : `${pl.lev}x · ${t("entrambe le gambe")}`;
  // the second market's own setting changes silently; it's worth a line only when a position there changes with it
  const levNote = pl.change && pl.held ? `<dd class="pair-lev-note">${t("La posizione {sym} già aperta passa da {from}x a {to}x", { sym: esc(pl.second.symbol), from: pl.from, to: pl.to })}</dd>` : "";
  const row = (x, i) => `<dt><span class="${i === 0 ? "up" : "down"}">${i === 0 ? "Long" : "Short"}</span> ${esc(x.m.symbol)}</dt><dd>${x.qty ? `${x.qty.toFixed(x.m.size_decimals)} · ${fusd(x.usd)}` : "—"}</dd>`;
  const tot = (k) => legs.reduce((s, x) => s + x[k], 0);
  $("#tkPairSum").innerHTML = pairWeightRow(sh) + legs.map(row).join("") +
    `<dt title="${t("La leva di {sym}, come nel suo ticket: la coppia apre le due gambe con la stessa", { sym: esc(pl.first.symbol) })}">${t("Leva")}</dt><dd>${levRow}</dd>${levNote}
     <dt>${t("Margine richiesto")}</dt><dd>${size > 0 ? fusd(tot("margin")) : "—"}</dd>
     <dt>${t("Commissioni stimate")}</dt><dd>${size > 0 ? fusd(tot("fee")) : "—"}</dd>
     <dt>${t("Slippage")}</dt><dd>${slipButton()}</dd>`;
  setTicketDraft({ market: null, lines: [] });
  clearTimeout(updateTicketSummary.t);
  updateTicketSummary.t = setTimeout(previewPair, 350);
}

async function previewPair() {
  const note = $("#tkRisk"), b = pairBody();
  if (!info.trading || !(b.size_usd > 0)) { note.classList.add("hidden"); return; }
  const key = JSON.stringify(b);
  if (key === previewPair.key && Date.now() - previewPair.at < 5000) return;
  previewPair.key = key;
  previewPair.at = Date.now();
  const leg = (id, side) => api("/preview?live=true", { method: "POST", body: JSON.stringify({ market_id: id, side, kind: "market", size: b.size_usd * (side === "buy" ? b.long_share : 1 - b.long_share), unit: "usd", slippage_bps: b.slippage_bps }) })
    .catch((e) => ({ ok: false, error: e.message }));
  const rs = await Promise.all([leg(b.long_id, "buy"), leg(b.short_id, "sell")]);
  if (key !== previewPair.key) return;
  const bad = rs.map((r, i) => (r.ok ? null : `${byId[i ? b.short_id : b.long_id].symbol}: ${r.error}`)).filter(Boolean);
  note.classList.toggle("hidden", !bad.length);
  note.textContent = bad.join(" · ");
}

async function executePair(byMouse) {
  const b = pairBody(), sym = panelCfg[activeIdx].symbol;
  if (!(b.size_usd > 0)) return ticketMsg(t("Inserisci una size valida."), "err");
  const [l, s] = pairLegs();
  if (!(pendingConfirm && pendingConfirm.key === "order")) {
    previewPair.key = null;
    await previewPair();
    if (!$("#tkRisk").classList.contains("hidden")) return ticketMsg($("#tkRisk").textContent, "err");
    $("#tkMsg").className = "ticket-msg hidden";
  }
  const pl = pairLeverage();
  const split = b.long_share === 0.5 ? "" : ` · ${fusd(b.size_usd * b.long_share)} / ${fusd(b.size_usd * (1 - b.long_share))}`;
  if (!askConfirm("order", `${t("Conferma")} Long ${l.symbol} / Short ${s.symbol} · ${fusd(b.size_usd)}${split} · ${pl.lev}x`)) return;
  const btn = $("#tkExec");
  btn.disabled = true;
  try {
    if (pl.change) { // the second market to the first one's leverage, before either leg goes
      await api(`/leverage?market_id=${pl.second.id}&leverage=${pl.to}&cross=${pl.cross}`, { method: "POST" });
      if (account && account.settings) account.settings[pl.second.id] = { ...(account.settings[pl.second.id] || {}), leverage: pl.to, cross: pl.cross };
    }
    opened.pair = { ids: [b.long_id, b.short_id], until: Date.now() + 60000 };
    const r = await api("/pair_order", { method: "POST", body: JSON.stringify(b) });
    opened.pair.until = Date.now() + 15000; // the account may show the legs a few seconds later
    if (r.ok) {
      favTradedPair(sym);
      ticketMsg(t("Eseguito: long {a} {qa} / short {b} {qb}.", { a: r.legs[0].symbol, qa: r.legs[0].size, b: r.legs[1].symbol, qb: r.legs[1].size }), "ok");
      switchBottom("positions");
      if (byMouse) keyboardTip();
    } else pairLegFailed(r);
    loadOrders(true);
  } catch (e) {
    ticketMsg(e.message, "err");
  } finally {
    btn.disabled = !info.trading;
  }
}

// the second leg failed: the first is open on its own, so offer to close exactly what it bought or sold
function pairLegFailed(r) {
  const f = r.filled[0];
  favFirst([f.symbol]);
  ticketMsg(t("{b} non eseguito ({err}). {a} è aperto da solo: la coppia non è coperta.", { b: r.failed.symbol, err: r.error, a: f.symbol }), "err");
  const fix = document.createElement("button");
  fix.className = "pair-fix";
  fix.textContent = t("Chiudi {size} {sym} a mercato", { size: f.size, sym: f.symbol });
  fix.onclick = async () => {
    fix.disabled = true;
    try {
      await api("/order", { method: "POST", body: JSON.stringify({ market_id: f.market_id, side: f.side === "buy" ? "sell" : "buy", kind: "market", size: f.size, unit: "base", reduce_only: true }) });
      ticketMsg(t("{sym} chiuso.", { sym: f.symbol }), "ok");
      loadOrders(true);
    } catch (e) { fix.disabled = false; toast(e.message, true); }
  };
  $("#tkMsg").appendChild(fix);
}

// ---------- RFQ: asks the market makers for liquidity. No price is locked: what it gives is a better book,
// so the ticket shows whether the book really got better since asking, and the trade stays a market order ----------
function renderRfq(m, ex) {
  const q = ticketAdv.rfq, on = ticket.kind === "rfq";
  if (q && !on) closeRfq(); // left the RFQ for another kind of order
  const live = q && on;
  $(".ticket").classList.toggle("rfq-on", !!live);
  $("#tkRfqIdle").classList.toggle("hidden", !!live);
  $("#tkRfqLive").classList.toggle("hidden", !live);
  if (!on || !info.trading) return;
  if (!live) { ex.textContent = `${t("Chiedi liquidità")} · ${ticket.side === "buy" ? "Buy" : "Sell"} ${m.symbol}${Paper.on ? " · Paper" : ""}`; return; }
  ticket.side = q.side;
  if (m.id !== q.market_id) { ex.textContent = t("Torna su {sym} per eseguire", { sym: byId[q.market_id].symbol }); ex.disabled = true; return; }
  ex.textContent = `${q.side === "buy" ? "Buy" : "Sell"} ${m.symbol} · Market${Paper.on ? " · Paper" : ""}`;
  ex.className = "execute" + (q.side === "sell" ? " sell" : "");
}

function renderRfqLive() {
  const q = ticketAdv.rfq;
  if (!q || ticket.kind !== "rfq") return;
  const secs = Math.floor((Date.now() - q.at) / 1000);
  $("#tkRfqState").textContent = t("In attesa da {t}", { t: `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, "0")}` });
  const answered = q.responses.filter((x) => x.status !== "not_interested").length, gave = q.responses.filter((x) => x.status === "liquidity_provided").length;
  $("#tkRfqAnswers").textContent = !q.responses.length ? t("Nessuna risposta per ora. Di solito arrivano in pochi secondi; si chiude da sola in 1 o 2 minuti.")
    : t("Market maker al lavoro: {a}. Con liquidità aggiunta: {g}.", { a: answered, g: gave });
  const now = estBook.last, pct = (x) => (x.deep ? "> " : "") + `${x.est.toFixed(2)}%`;
  $("#tkRfqBetter").textContent = now && q.base && pct(now) !== pct(q.base) ? t("Slippage stimato: {x}", { x: fromTo(q.base, now, pct) }) : ""; // the row below has it when nothing changed
}

async function startRfq() {
  const m = activeMarket(), body = ticketBody();
  if (!m || !(body.size > 0)) return ticketMsg(t("Inserisci una size valida."), "err");
  const btn = $("#tkExec");
  btn.disabled = true;
  try {
    const r = await api("/rfq", { method: "POST", body: JSON.stringify({ market_id: m.id, side: ticket.side, size: body.size, unit: body.unit, reduce_only: body.reduce_only }) });
    // the request is for this quantity: it stays fixed until it's traded or closed
    $("#tkUnit").value = "base";
    $("#tkSize").value = r.size;
    $("#tkUnit").disabled = $("#tkSize").disabled = true;
    ticketAdv.rfq = { id: r.id, market_id: m.id, side: ticket.side, size: r.size, reduce: !!body.reduce_only, responses: r.responses || [], at: Date.now(), base: estBook.last };
    $("#tkMsg").className = "ticket-msg hidden";
    clearInterval(ticketAdv.rfqTimer);
    ticketAdv.rfqTimer = setInterval(pollRfq, 2000);
    renderTicket();
  } catch (e) {
    ticketMsg(e.message, "err");
  } finally {
    btn.disabled = !info.trading;
  }
}

async function pollRfq() {
  const q = ticketAdv.rfq;
  if (!q) return;
  try {
    const r = await api(`/rfq/${q.id}`);
    if (ticketAdv.rfq !== q) return;
    q.responses = r.responses || [];
    if (r.status === "closed") { endRfq(); return ticketMsg(t("La RFQ si è chiusa. Puoi eseguire a market o chiederne un'altra."), "err"); }
  } catch (e) { console.warn("rfq", e.message); }
  updateTicketSummary();
}

function endRfq() {
  clearInterval(ticketAdv.rfqTimer);
  ticketAdv.rfq = null;
  $("#tkUnit").disabled = $("#tkSize").disabled = false;
  renderTicket();
}

function closeRfq() {
  const q = ticketAdv.rfq;
  if (!q) return;
  api(`/rfq/${q.id}/status?status=closed`, { method: "POST" }).catch(() => {});
  endRfq();
}

async function executeRfq(byMouse) {
  const q = ticketAdv.rfq;
  if (!q) return startRfq();
  const m = byId[q.market_id];
  if (!askConfirm("order", `${t("Conferma")} ${q.side === "buy" ? "LONG" : "SHORT"} ${m.symbol} · ${q.size} · market`)) return;
  const btn = $("#tkExec");
  btn.disabled = true;
  try {
    const r = await api("/order", { method: "POST", body: JSON.stringify({ market_id: q.market_id, side: q.side, kind: "market", size: q.size, unit: "base", reduce_only: q.reduce, slippage_bps: +$("#tkSlip").value || 50 }) });
    // these two only tell Lighter how it went: the trade above is what counts, so their failure changes nothing
    api(`/rfq/${q.id}/status?status=order_created`, { method: "POST" }).catch(() => {}).finally(() => api(`/rfq/${q.id}/status?status=closed`, { method: "POST" }).catch(() => {}));
    endRfq();
    $("#tkSize").value = "";
    updateTicketSummary();
    ticketMsg(t("Eseguito: {side} {size} {sym}. Controlla posizioni e ordini per i fill.", { side: q.side, size: r.size, sym: m.symbol }), "ok");
    loadOrders(true);
    if (byMouse) keyboardTip();
  } catch (e) {
    ticketMsg(e.message, "err"); // the RFQ stays open: it can be tried again
  } finally {
    btn.disabled = !info.trading;
  }
}

// a market order the book can't take well: the ticket says so, where the choice is made
function renderRfqNudge(notional) {
  const b = $("#tkRfqNudge"), x = estBook.last;
  const thin = x && ((x.est > 0.1 && notional >= 10000) || x.deep), big = notional >= 500000;
  const show = ticket.kind === "market" && info.trading && (thin || big);
  b.classList.toggle("hidden", !show);
  if (show) b.textContent = t(thin ? "Book sottile per questa size: chiedi liquidità con RFQ →" : "Ordine grande: chiedi liquidità con RFQ →");
}

// ---------- basket: market orders on several markets, one send ----------
const BASKET_MAX = 10;
function renderBasketLegs() {
  const markets = Object.values(byId).sort((a, b) => a.symbol.localeCompare(b.symbol));
  $("#tkBasketLegs").innerHTML = ticketAdv.legs.map((x, i) => `<div class="bk-leg" data-i="${i}">
    <select data-leg="market" autocomplete="off"><option value="">${t("Mercato")}</option>${markets.map((m) => `<option value="${m.id}"${m.id === x.market_id ? " selected" : ""}>${esc(m.symbol)}</option>`).join("")}</select>
    <button type="button" class="bk-side ${x.side === "buy" ? "long" : "short"}" data-leg="side">${x.side === "buy" ? "Long" : "Short"}</button>
    <input data-leg="usd" type="number" min="0" step="any" autocomplete="off" placeholder="USD" value="${x.usd || ""}">
    <button type="button" class="bk-del" data-leg="del" title="${t("Togli")}"${ticketAdv.legs.length <= 2 ? " disabled" : ""}>×</button></div>`).join("");
  $("#tkBasketAdd").classList.toggle("hidden", ticketAdv.legs.length >= BASKET_MAX);
}

function startBasket() {
  if (ticketAdv.legs.length) return renderBasketLegs();
  const m = activeMarket();
  ticketAdv.legs = [{ market_id: m ? m.id : null, side: "buy", usd: 0 }, { market_id: null, side: "sell", usd: 0 }];
  renderBasketLegs();
}

const basketReady = () => ticketAdv.legs.filter((x) => x.market_id != null && x.usd > 0); // market ids start at 0

function basketLegRows() {
  return basketReady().map((x) => {
    const m = byId[x.market_id], p = prices[m.id] || {}, ref = (x.side === "buy" ? p.ask : p.bid) || p.mark;
    const set = levSet(m), lev = (set && set.leverage) || m.default_leverage || 1;
    return { ...x, m, ref, lev, cross: !set || set.cross !== false, qty: ref ? x.usd / ref : 0 };
  });
}

function updateBasketSummary() {
  const rows = basketLegRows();
  const money = (k) => rows.reduce((s, x) => s + k(x), 0);
  const fees = money((x) => x.usd * feeRates(x.m).taker);
  $("#tkBasketSum").innerHTML = rows.map((x) => `<dt><span class="${x.side === "buy" ? "up" : "down"}">${x.side === "buy" ? "Long" : "Short"}</span> ${esc(x.m.symbol)}</dt><dd>${fsize(x.qty, x.m)}</dd>`).join("") +
    (rows.length ? `<dt>${t("Valore ordine")}</dt><dd>${fusd(money((x) => x.usd))}</dd><dt>${t("Margine")}</dt><dd>${fusd(money((x) => x.usd / x.lev))}</dd>${fees ? `<dt>${t("Commissioni stimate")}</dt><dd>${fusd(fees)}</dd>` : ""}<dt>${t("Slippage")}</dt><dd>${slipButton()}</dd>` : "");
  setTicketMargin(rows.length && account ? rows.map((x) => ({ market_id: x.m.id, delta: (x.side === "buy" ? 1 : -1) * x.qty, price: x.ref, leverage: x.lev, cross: x.cross })) : null);
  setTicketDraft({ market: null, lines: [] });
  clearTimeout(updateTicketSummary.t);
  updateTicketSummary.t = setTimeout(previewBasket, 350);
}

// each market's own checks, while it's being filled in
async function previewBasket() {
  const note = $("#tkRisk"), rows = basketReady();
  if (!info.trading || !rows.length) { note.classList.add("hidden"); return; }
  const slip = +$("#tkSlip").value || 50, key = JSON.stringify([rows, slip]);
  previewBasket.key = key;
  const rs = await Promise.all(rows.map((x) => api("/preview?live=true", { method: "POST", body: JSON.stringify({ market_id: x.market_id, side: x.side, kind: "market", size: x.usd, unit: "usd", slippage_bps: slip }) }).catch((e) => ({ ok: false, error: e.message }))));
  if (key !== previewBasket.key) return;
  const bad = rs.map((r, i) => (r.ok ? null : `${byId[rows[i].market_id].symbol}: ${r.error}`)).filter(Boolean);
  note.classList.toggle("hidden", !bad.length);
  note.textContent = bad.join(" · ");
}

async function executeBasket(byMouse) {
  const legs = ticketAdv.legs;
  if (legs.length < 2 || legs.some((x) => x.market_id == null || !(x.usd > 0))) return ticketMsg(t("Ogni riga del basket vuole un mercato e un valore."), "err");
  if (new Set(legs.map((x) => x.market_id)).size !== legs.length) return ticketMsg(t("Il basket vuole da 2 a {n} mercati diversi", { n: BASKET_MAX }), "err");
  const total = legs.reduce((s, x) => s + x.usd, 0);
  if (!askConfirm("order", `${t("Conferma")} ${t("{n} mercati", { n: legs.length })} · ${fusd(total)}`)) return;
  const btn = $("#tkExec");
  btn.disabled = true;
  try {
    const r = await api("/basket", { method: "POST", body: JSON.stringify({ legs: legs.map((x) => ({ market_id: x.market_id, side: x.side, size_usd: x.usd })), slippage_bps: +$("#tkSlip").value || 50 }) });
    basketResult(r);
    switchBottom("positions");
    if (byMouse) keyboardTip();
    loadOrders(true);
  } catch (e) {
    ticketMsg(e.message, "err");
  } finally {
    btn.disabled = !info.trading;
  }
}

// what each market really did; a basket that only partly went through offers to undo what did
function basketResult(r) {
  const short = r.legs.filter((x) => x.filled !== null && x.filled < x.size * 0.99);
  if (r.legs.some((x) => x.filled === null)) return ticketMsg(t("Basket inviato: controlla le posizioni, non sono riuscito a leggerle."), "err");
  if (!short.length) {
    ticketAdv.legs.forEach((x) => { x.usd = 0; });
    renderBasketLegs();
    updateTicketSummary();
    return ticketMsg(t("Eseguito: {list}.", { list: r.legs.map((x) => `${x.side} ${x.filled} ${x.symbol}`).join(", ") }), "ok");
  }
  ticketMsg(t("Basket eseguito solo in parte. Non completi: {list}.", { list: short.map((x) => `${x.symbol} ${x.filled}/${x.size}`).join(", ") }), "err");
  const done = r.legs.filter((x) => x.filled > 0);
  if (!done.length) return;
  const fix = document.createElement("button");
  fix.className = "pair-fix";
  fix.textContent = t("Chiudi quanto eseguito a mercato");
  fix.onclick = async () => {
    fix.disabled = true;
    try {
      for (const x of done) await api("/order", { method: "POST", body: JSON.stringify({ market_id: x.market_id, side: x.side === "buy" ? "sell" : "buy", kind: "market", size: x.filled, unit: "base", reduce_only: true }) });
      ticketMsg(t("Chiuso quanto eseguito."), "ok");
      loadOrders(true);
    } catch (e) { fix.disabled = false; toast(e.message, true); }
  };
  $("#tkMsg").appendChild(fix);
}

// local estimate, refined by the server preview (which also runs every risk check)
// ---------- advanced orders: conditional, TWAP, scale ----------
const ticketAdv = { exec: "market", dist: "even", twapFees: null, legs: [], rfq: null, rfqTimer: null, twapStyle: load("twapStyle", "lighter") };
const twapStyled = () => ticket.kind === "twap" && ticketAdv.twapStyle !== "lighter"; // worked by the engine with limit orders
const isBasicKind = () => ticket.kind === "market" || ticket.kind === "limit";
const hasLimitField = () => ticket.kind === "limit" || ticket.kind === "iceberg" || (ticket.kind === "conditional" && ticketAdv.exec === "limit");

// a scale order's prices and sizes, as the order will have them (paper.js / main.py scale_prices)
function scalePreview(m) {
  const a = +$("#tkScaleFrom").value, b = +$("#tkScaleTo").value, n = Math.round(+$("#tkScaleN").value);
  if (!(a > 0 && b > 0) || a === b || !(n >= 2 && n <= 20)) return null;
  const lo = Math.min(a, b), hi = Math.max(a, b);
  const prices = Array.from({ length: n }, (_, i) => +(lo + (hi - lo) * i / (n - 1)).toFixed(decimals(m)));
  const weights = prices.map((_, i) => (ticketAdv.dist === "low" ? n - i : ticketAdv.dist === "high" ? i + 1 : 1));
  const total = weights.reduce((s, w) => s + w, 0), shares = weights.map((w) => w / total);
  return { prices, shares, avg: prices.reduce((s, x, i) => s + x * shares[i], 0) };
}

// the price the ticket's numbers are worked out at
function ticketRef(m, p) {
  const quote = p ? (ticket.side === "buy" ? p.ask : p.bid) || p.mark : 0;
  if (ticket.kind === "limit" || ticket.kind === "iceberg") return +$("#tkPrice").value || quote;
  if (ticket.kind === "chase") { // it rests at the best price on its own side, up to the cap
    const best = p ? (ticket.side === "buy" ? p.bid : p.ask) || p.mark : 0, cap = +$("#tkChaseCap").value;
    return cap ? (ticket.side === "buy" ? Math.min(best, cap) : Math.max(best, cap)) : best;
  }
  if (ticket.kind === "conditional") return (ticketAdv.exec === "limit" && +$("#tkPrice").value) || +$("#tkTrig").value || quote;
  if (ticket.kind === "scale") { const s = scalePreview(m); return s ? s.avg : quote; }
  return quote;
}

function renderAdvHints(m, p, qty) {
  const mark = p && p.mark, buy = ticket.side === "buy";
  const trig = +$("#tkTrig").value;
  $("#tkCondHint").textContent = ticket.kind === "conditional" && trig > 0 && mark
    ? t(trig > mark ? "Si attiva quando il mark sale a {p}." : "Si attiva quando il mark scende a {p}.", { p: fp(trig, m) }) : "";
  const mins = +$("#tkTwapMin").value;
  if (ticket.kind === "twap") {
    const styled = twapStyled(), end = mins >= (styled ? 1 : 5) ? new Date(Date.now() + mins * 60000).toLocaleString(LOCALE, { weekday: "short", hour: "2-digit", minute: "2-digit" }) : "—";
    const px = +$("#tkTwapPx").value;
    const how = {
      passive: buy ? "Ordini limite sul miglior bid: se resta indietro di oltre il 10% attraversa lo spread." : "Ordini limite sul miglior ask: se resta indietro di oltre il 10% attraversa lo spread.",
      mid: "Ordini limite a metà spread: se resta indietro di oltre il 5% lo attraversa.",
      aggressive: "Ordini limite un tick dentro lo spread: se resta indietro di oltre l'1% lo attraversa.",
    }[ticketAdv.twapStyle];
    $("#tkTwapHint").textContent = [t("Finisce {end}.", { end }),
      styled ? t(how) + " " + t("Fette e tempi variano a caso.") : "",
      px ? t(buy ? "Non compra sopra {p}." : "Non vende sotto {p}.", { p: fp(px, m) }) : styled ? t("Mai oltre il 3% dall'indice.") : t("Senza limite, si ferma al 3% dal prezzo attuale."),
      styled ? workedHint() : ""].filter(Boolean).join(" ");
  }
  if (ticket.kind === "chase") {
    const cap = +$("#tkChaseCap").value, chaseMin = +$("#tkChaseMin").value;
    $("#tkChaseCapLabel").textContent = buy ? "Max" : "Min"; // short beside its twin field; the full name on hover
    $("#tkChaseCapField").title = t(buy ? "Prezzo massimo" : "Prezzo minimo");
    $("#tkChaseEndRow").classList.toggle("hidden", !chaseMin);
    $("#tkChaseHint").textContent = [t(buy ? "Sta sempre sul miglior bid, senza mai pagare da taker." : "Sta sempre sul miglior ask, senza mai pagare da taker."),
      cap ? t(buy ? "Non compra sopra {p}." : "Non vende sotto {p}.", { p: fp(cap, m) }) : "",
      chaseMin ? t($("#tkChaseEnd").checked ? "Dopo {n} minuti il resto va a market." : "Dopo {n} minuti si annulla.", { n: chaseMin }) : "",
      +$("#tkChaseSlice").value > 0 && +$("#tkChaseSlice").value < 100 ? t("Mostra circa il {n}% alla volta.", { n: +$("#tkChaseSlice").value }) : "",
      workedHint()].filter(Boolean).join(" ");
  }
  if (ticket.kind === "iceberg") {
    const pct = +$("#tkIceSlice").value;
    $("#tkIceHint").textContent = qty && pct > 0 ? [t("Circa {n} fette da {q}, una alla volta, ognuna un po' diversa.", { n: Math.ceil(100 / pct), q: fsize(qty * pct / 100, m) }),
      t("Quando una fetta è eseguita per più di metà si ricarica."),
      $("#tkPost").checked ? t(buy ? "Post-only: sta sul miglior bid finché è sotto il tuo prezzo." : "Post-only: sta sul miglior ask finché è sopra il tuo prezzo.") : "",
      workedHint()].filter(Boolean).join(" ") : "";
  }
  if (ticket.kind === "scale") {
    const s = scalePreview(m);
    $("#tkScaleHint").textContent = s && qty ? t("{n} ordini da {a} a {b}, media {avg}.", { n: s.prices.length, a: fp(s.prices[0], m), b: fp(s.prices[s.prices.length - 1], m), avg: fp(s.avg, m) }) : "";
  }
}

// paper runs in the page; the real ones on the engine, so a closed page doesn't stop them
const workedHint = () => (Paper.on ? "" : t("Continua anche a pagina chiusa."));

async function loadTwapFees() {
  if (ticketAdv.twapFees) return;
  ticketAdv.twapFees = await api("/twap_fees").catch(() => null);
  updateTicketSummary();
}

// what a TWAP costs on this account's plan; it has its own fee, even where the rest is free
const twapRate = () => {
  const fees = ticketAdv.twapFees || {}, tier = (account && account.fees && account.fees.tier) || "standard";
  return fees[tier] ?? fees.standard ?? 0;
};

function wireAdvOrders() {
  const menu = $("#advMenu");
  $("#advBtn").onclick = (e) => { e.stopPropagation(); menu.classList.toggle("hidden"); fitInView(menu); };
  menu.onclick = (e) => {
    e.stopPropagation();
    const b = e.target.closest("[data-adv]");
    if (!b) return;
    ticket.kind = b.dataset.adv;
    menu.classList.add("hidden");
    if (ticket.kind === "twap") loadTwapFees();
    if (ticket.kind === "iceberg" && !$("#tkPrice").value) fillMid();
    if (ticket.kind === "basket") startBasket();
    renderTicket();
  };
  document.addEventListener("click", () => menu.classList.add("hidden"));
  $("#tkCondExec").onclick = (e) => {
    const b = e.target.closest("[data-exec]");
    if (!b) return;
    ticketAdv.exec = b.dataset.exec;
    if (ticketAdv.exec === "limit" && !$("#tkPrice").value) fillMid();
    renderTicket();
  };
  $("#tkScaleDist").onclick = (e) => { const b = e.target.closest("[data-dist]"); if (b) { ticketAdv.dist = b.dataset.dist; renderTicket(); } };
  $("#tkTwapStyle").onclick = (e) => { const b = e.target.closest("[data-style]"); if (b) { ticketAdv.twapStyle = b.dataset.style; store("twapStyle", b.dataset.style); renderTicket(); } };
  const legBox = $("#tkBasketLegs");
  legBox.onclick = (e) => {
    const b = e.target.closest('button[data-leg]'), row = e.target.closest(".bk-leg");
    if (!b || !row) return;
    const i = +row.dataset.i, x = ticketAdv.legs[i];
    if (b.dataset.leg === "side") x.side = x.side === "buy" ? "sell" : "buy";
    else if (ticketAdv.legs.length > 2) ticketAdv.legs.splice(i, 1);
    renderBasketLegs();
    renderTicket();
  };
  legBox.onchange = (e) => {
    const row = e.target.closest(".bk-leg");
    if (row && e.target.dataset.leg === "market") { ticketAdv.legs[+row.dataset.i].market_id = e.target.value === "" ? null : +e.target.value; updateTicketSummary(); }
  };
  legBox.oninput = (e) => {
    const row = e.target.closest(".bk-leg");
    if (row && e.target.dataset.leg === "usd") { ticketAdv.legs[+row.dataset.i].usd = +e.target.value || 0; updateTicketSummary(); }
  };
  $("#tkBasketAdd").onclick = () => {
    ticketAdv.legs.push({ market_id: null, side: "buy", usd: 0 });
    renderBasketLegs();
    renderTicket();
  };
  $("#tkRfqCancel").onclick = closeRfq;
  $("#tkRfqNudge").onclick = () => { ticket.kind = "rfq"; $("#tkRfqNudge").classList.add("hidden"); renderTicket(); };
  $("#tkIceChips").onclick = (e) => { const b = e.target.closest("[data-pct]"); if (b) { $("#tkIceSlice").value = b.dataset.pct; updateTicketSummary(); } };
  $("#tkChaseEnd").onchange = updateTicketSummary;
  $("#tkTwapChips").onclick = (e) => { const b = e.target.closest("[data-min]"); if (b) { $("#tkTwapMin").value = b.dataset.min; updateTicketSummary(); } };
  $$(".adv-box input").forEach((el) => {
    el.oninput = updateTicketSummary;
    el.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); $("#tkExec").click(); } });
  });
}

// SL and TP each fold under their own button; the line under the buttons sums up what is set in the folded ones
const protOpen = { sl: false, tp: false };
function renderProtectionSummary(m) {
  const levels = readTpLevels();
  const sl = +$("#tkSl").value, tp = +$("#tkTp").value;
  const parts = [];
  if (!protOpen.sl && sl > 0) parts.push(`SL ${fp(sl, m)}${$("#tkSlExec").value === "limit" ? " · Limit" : ""}`);
  if (!protOpen.sl && $("#tkTrail").checked && !$("#tkReduce").checked) parts.push(t("Trailing SL"));
  if (protOpen.tp) {
  } else if (levels) {
    const set = levels.filter((level) => level.price > 0).length;
    parts.push(`TP ${set}/${levels.length}`);
  } else if (tp > 0) {
    parts.push(`TP ${fp(tp, m)}${$("#tkTpExec").value === "limit" ? " · Limit" : ""}`);
  }
  const summary = $("#tkProtectionSummary");
  summary.textContent = parts.join(" · ");
  summary.classList.toggle("hidden", !parts.length);
}

function toggleTicketProtection(k) {
  protOpen[k] = !protOpen[k];
  $(`#tk${k === "sl" ? "Sl" : "Tp"}Sec`).classList.toggle("hidden", !protOpen[k]);
  $(`.tk-prot-btn[data-prot="${k}"]`).setAttribute("aria-expanded", String(protOpen[k]));
  $("#tkProtection").classList.toggle("hidden", !protOpen.sl && !protOpen.tp);
  renderProtectionSummary(activeMarket());
}

function syncExitEditor(id, m, ref, qty, write = false) {
  const el = (suffix) => $(`#tk${id}${suffix}`);
  const trigger = el(""), move = el("Move"), usd = el("Unit").value === "usd";
  const direction = (ticket.side === "buy" ? 1 : -1) * (id === "Tp" ? 1 : -1);
  // % is of the margin, so the leverage counts: a 1% move at 10x is 10%
  const set = levSet(m), leverage = (set && set.leverage) || m.default_leverage;
  const factor = usd ? qty : 100 * leverage / ref;
  const ready = ref > 0 && Number.isFinite(factor) && factor > 0 && !(usd && $("#tkUnit").value === "risk_usd");
  // Market / Limit on top, then the quick % (chips and slider), the price, and the limit price in Limit;
  // with the TP handed over to scaled exits only the price row is left (disabled)
  el("Tabs").classList.toggle("hidden", trigger.disabled);
  el("Quick").classList.toggle("hidden", trigger.disabled);
  el("Limit").classList.toggle("hidden", el("Exec").value !== "limit"); // the limit price sits on the tabs' row, right of Limit
  for (const b of el("Tabs").querySelectorAll("button")) b.classList.toggle("active", b.dataset.v === el("Exec").value);
  // the quick % is of the margin, leverage included, like the positions' TP / SL window: kept here for the chips and the slider
  const pctOf = 100 * leverage / ref;
  exitQuick[id] = ref > 0 && Number.isFinite(pctOf) ? { ref, direction, pctOf, dec: decimals(m) } : null;
  const qp = exitQuick[id] && +trigger.value > 0 ? (+trigger.value - ref) * direction * pctOf : 0;
  const slider = el("Pct");
  slider.disabled = !exitQuick[id];
  slider.value = Math.max(0, Math.min(100, qp || 0));
  slider.style.setProperty("--p", slider.value + "%");
  for (const b of el("Quick").querySelectorAll("[data-qpct]")) { b.disabled = !exitQuick[id]; b.classList.toggle("on", qp > 0 && Math.abs(+b.dataset.qpct - qp) < 0.05); }
  move.disabled = !ready;
  move.classList.toggle("usd", usd); // in $ red or green, in % white
  move.title = usd && !ready ? t("Per usare USD, imposta la size in USD, quantità o % capitale")
    : usd ? t("Stima lorda sulla quantità dell’ordine al prezzo di trigger") : t("Perdita o guadagno in % del margine, con la leva ({lev}x)", { lev: +(+leverage).toFixed(1) });
  // the distance is shown signed (− a loss, + a gain); typed, its sign is ignored: an SL's distance goes the losing way, a TP's the winning way
  const typed = +move.value.replace(/[+−\-%$\s]/g, "").replace(",", "."); // its sign and its unit (% or $) are only shown
  const show = (value, gain) => { // value: the distance's size; red or green, also while it is being typed
    if (value !== undefined) move.value = value ? `${gain ? "+" : "−"}${usd ? "$" : ""}${Math.abs(value).toLocaleString(undefined, { maximumFractionDigits: 2, useGrouping: false })}${usd ? "" : "%"}` : "";
    move.classList.toggle("up", gain);
    move.classList.toggle("down", !gain);
  };
  // a typed distance holds while the entry moves (the price follows it); a typed or dragged price holds the other way.
  // The price we wrote is remembered: if it is no longer in the field, the price was changed by hand
  const anchor = exitAnchor[id];
  if (anchor.on === "move" && !write && trigger.value !== anchor.price) anchor.on = "price";
  if ((write || anchor.on === "move") && ready) {
    if (write) anchor.on = "move";
    show(undefined, id === "Tp");
    if (!move.value.replace(/[+−\-%$\s]/g, "")) { trigger.value = ""; anchor.price = ""; }
    else {
      const price = +(ref + direction * typed / factor).toFixed(decimals(m));
      if (!(typed > 0 && price > 0 && (price - ref) * direction > 0)) {
        move.setCustomValidity(t("Scegli una distanza che produca un prezzo valido"));
        return;
      }
      trigger.value = price;
      anchor.price = trigger.value;
      if (!write && document.activeElement !== move) show(typed, id === "Tp");
    }
    move.setCustomValidity("");
  } else if (document.activeElement !== move) {
    if (ready && !move.validity.valid) return;
    move.setCustomValidity("");
    const value = (+trigger.value - ref) * direction * factor; // > 0: the exit's own way (a loss for the SL)
    const gain = +trigger.value > 0 && value ? (id === "Tp" ? value > 0 : value < 0) : id === "Tp"; // empty: the exit's own colour
    show(ready && +trigger.value > 0 ? value : 0, gain);
  }
}

// the ticket's SL / TP from a % of the margin (chips, slider): the price, which then holds as if typed
const exitQuick = { Sl: null, Tp: null };
function setExitPct(id, pct) {
  const q = exitQuick[id], trigger = $(`#tk${id}`);
  if (!q) return;
  trigger.value = pct > 0 ? +(q.ref + q.direction * pct / q.pctOf).toFixed(q.dec) : "";
  exitAnchor[id].on = "price";
  $(`#tk${id}Move`).setCustomValidity("");
  updateTicketSummary();
}

// which of an exit's two numbers the trader set: "move" (the distance) or "price"
const exitAnchor = { Sl: { on: "price", price: "" }, Tp: { on: "price", price: "" } };

function ticketQuantity(ref) {
  const size = +$("#tkSize").value, unit = $("#tkUnit").value, sl = +$("#tkSl").value;
  if (!(ref > 0 && size > 0)) return null;
  if (unit === "usd") return size / ref;
  if (unit === "base") return size;
  if (unit === "equity_pct" && account) return account.total_value * size / 100 / ref;
  if (unit === "risk_usd" && sl && sl !== ref) return size / Math.abs(ref - sl);
  return null;
}

function updateTicketSummary() {
  if (activePair()) return updatePairSummary();
  if (ticket.kind === "basket") return updateBasketSummary();
  const m = activeMarket();
  if (m && isBasicKind()) renderProtectionSummary(m);
  const p = m && prices[m.id];
  const unit = $("#tkUnit").value;
  const ref = m ? ticketRef(m, p) : 0;
  const qty = ticketQuantity(ref);
  tpHint();
  $("#tkNotional").textContent = qty ? fusd(qty * ref) : "—";
  $("#tkQty").textContent = qty ? `${qty.toFixed(m.size_decimals)} ${m.symbol}` : "—";
  // the size is already in one of them: no need to repeat it
  $("#tkNotional").classList.toggle("hidden", unit === "usd");
  $("#tkQty").classList.toggle("hidden", unit === "base");
  syncSizeSlider(m, qty, ref);
  if (m && isBasicKind()) {
    for (const id of ["Sl", "Tp"]) syncExitEditor(id, m, ref, qty && +qty.toFixed(m.size_decimals));
  }
  renderTicketEstimates(m, p, qty, ref);
  clearTimeout(updateTicketSummary.t);
  updateTicketSummary.t = setTimeout(previewTicket, 350);
}

// ---------- size slider: a share of what the margin can open at this leverage ----------
// An order against the position first closes it, which frees its margin; reduce-only goes up to the position.
function sizeMax(m, ref) {
  if (!account || !m || !ref) return null;
  const set = levSet(m), lev = (set && set.leverage) || m.default_leverage || 1;
  const side = ticket.side === "buy" ? 1 : -1;
  const pos = account.positions.find((x) => x.market_id === m.id);
  const against = pos && Math.sign(pos.size) !== side;
  if ($("#tkReduce").checked) return against ? Math.abs(pos.size) : 0;
  const fee = feeRates(m)[ticket.kind === "limit" && $("#tkPost").checked ? "maker" : "taker"];
  const posValue = against ? Math.abs(pos.size) * ref : 0, freed = against ? posValue / lev : 0;
  return (posValue + (account.available + freed) / (1 / lev + (fee || 0))) / ref; // in the market's own unit
}

// what this account pays: its plan when known (paper has none), otherwise the market's listing
const feeRates = (m) => (account && account.fees ? account.fees : { taker: m.taker_fee || 0, maker: m.maker_fee || 0 });

const floorTo = (v, d) => Math.floor(v * 10 ** d + 1e-9) / 10 ** d;

// the slider's 100%: what the margin can open; a % of equity also stops at 100% of it, where the field does
function sliderMax(m, ref) {
  const max = sizeMax(m, ref);
  return max && $("#tkUnit").value === "equity_pct" ? Math.min(max, account.total_value / ref) : max;
}

// $ risk needs the stop to be worked out
const riskNeedsStop = (ref) => $("#tkUnit").value === "risk_usd" && !(+$("#tkSl").value > 0 && +$("#tkSl").value !== ref);

// The wheel on a focused stop-loss or take-profit moves it by 0.1% of the order's entry (1% with Shift) and keeps it
// on its own side: below the entry for a long's stop and a short's take-profit, above it for the other two, never
// at or through it and never below zero. An empty field starts one step from the entry.
function wheelStop(e) {
  const input = e.currentTarget, m = activeMarket();
  if (document.activeElement !== input || !m || input.disabled) return;
  const entry = ticketRef(m, prices[m.id]);
  if (!(entry > 0)) return;
  e.preventDefault();
  const dec = m.price_decimals, tick = 10 ** -dec;
  const step = Math.max(tick, +(entry * (e.shiftKey ? 0.01 : 0.001)).toFixed(dec));
  const below = (input.id === "tkSl") === (ticket.side === "buy");
  const delta = e.deltaY || e.deltaX; // Shift turns some wheels sideways
  let v = +input.value;
  if (!(v > 0)) v = below ? entry - step : entry + step;
  else v += delta < 0 ? step : -step;
  v = below ? Math.min(v, entry - tick) : Math.max(v, entry + tick);
  input.value = +Math.max(tick, v).toFixed(dec);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

// the wheel on a focused SL/TP distance: up widens it, down narrows it, never to zero; 1 a notch (% of margin or $),
// 5 with Shift. The price follows, as when the distance is typed
function wheelMove(e) {
  const input = e.currentTarget;
  if (document.activeElement !== input || input.disabled) return;
  e.preventDefault();
  const step = e.shiftKey ? 5 : 1, delta = e.deltaY || e.deltaX; // Shift turns some wheels sideways
  const now = +input.value.replace(/[+−-]/g, "").replace(",", ".").trim() || 0;
  const v = delta < 0 ? now + step : Math.max(step, now - step);
  const sign = input.id === "tkTpMove" ? "+" : "−";
  input.value = sign + (+v.toFixed(2)).toLocaleString(undefined, { maximumFractionDigits: 2, useGrouping: false });
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

// the slider follows the size typed (as a share of the largest size the money available opens at this leverage)
function syncSizeSlider(m, qty, ref) {
  if (activePair()) return; // the pair's slider: syncPairSlider
  const row = $("#tkPctRow");
  if (!m || !row) return;
  ref = ref || ticketRef(m, prices[m.id]);
  const max = ref ? sliderMax(m, ref) : 0;
  const needsStop = ref && riskNeedsStop(ref);
  const off = !(max > 0) || needsStop;
  row.classList.toggle("hidden", !account);
  row.classList.toggle("sell", ticket.side === "sell");
  row.classList.toggle("off", off);
  const reduce = $("#tkReduce").checked;
  const label = t(reduce ? "Percentuale della posizione riducibile" : "Percentuale della size massima");
  row.title = needsStop ? t("Imposta lo stop-loss: il rischio si calcola da lì")
    : off && reduce ? t("Nessuna posizione da ridurre su {sym}", { sym: m.symbol }) : label;
  const range = $("#tkPct"), box = $("#tkPctIn");
  range.title = row.title;
  for (const input of [range, box]) input.setAttribute("aria-label", label);
  range.disabled = box.disabled = off;
  if (qty === null) return; // the summary sets it once the quantity is known
  const pct = !off && qty ? Math.min(100, (qty / max) * 100) : 0;
  if (document.activeElement !== range || !range.matches(":active")) range.value = Math.round(pct);
  range.style.setProperty("--p", range.value + "%");
  if (document.activeElement !== box) box.value = qty && !off ? +(pct.toFixed(1)) : "";
}

function sizeFromPct(pct) {
  if (activePair()) {
    const max = pairMaxUsd(), v = floorTo(max * Math.max(0, Math.min(100, pct)) / 100, 2);
    $("#tkSize").value = v > 0 ? v : "";
    return updateTicketSummary();
  }
  const m = activeMarket(), p = m && prices[m.id], unit = $("#tkUnit").value;
  const ref = ticketRef(m, p);
  const max = sliderMax(m, ref);
  if (!(max > 0) || riskNeedsStop(ref)) return;
  const qty = max * Math.max(0, Math.min(100, pct)) / 100;
  const v = unit === "base" ? floorTo(qty, m.size_decimals)
    : unit === "equity_pct" ? floorTo(qty * ref / account.total_value * 100, 2)
    : unit === "risk_usd" ? floorTo(qty * Math.abs(ref - +$("#tkSl").value), 2)
    : floorTo(qty * ref, 2);
  $("#tkSize").value = v > 0 ? v : "";
  updateTicketSummary();
}

// ---------- estimated price: the order walked through the book ----------
const estBook = { market: null, at: 0, asks: [], bids: [], busy: false };

function renderEstFill(m, qty, entry) {
  const buy = ticket.side === "buy", maxSlip = (+$("#tkSlip").value || 50) / 100;
  const slip = $("#tkEstSlip");
  const levels = estBook.market === m.id ? (buy ? estBook.asks : estBook.bids) : [];
  renderSlipButtons();
  estBook.last = null;
  if (!qty || !levels.length) {
    slip.textContent = "";
    slip.parentElement.classList.remove("down");
    return entry;
  }
  let left = qty, cost = 0;
  for (const [price, size] of levels) {
    const take = Math.min(left, size);
    cost += take * price;
    left -= take;
    if (left <= 1e-12) break;
  }
  const filled = qty - Math.max(0, left), avg = cost / (filled || 1);
  const best = levels[0][0], other = (buy ? estBook.bids : estBook.asks)[0];
  const mid = other ? (best + other[0]) / 2 : best;
  const est = Math.abs(avg - mid) / mid * 100, deep = left > 1e-12; // past the levels we can see
  estBook.last = { est, deep };
  slip.textContent = `${t("stimato {e}%", { e: (deep ? "> " : "") + est.toFixed(2) })} · `;
  slip.parentElement.classList.toggle("down", est >= maxSlip || deep);
  return avg;
}

// ---------- max slippage: shown as "max 0.5%" in the summaries, a click turns it into a field ----------
const slipBps = () => +$("#tkSlip").value || 50;
const slipButton = () => `<button type="button" class="slip-max" data-slip title="${t("Slippage massimo: clicca per cambiarlo")}">${t("max {m}%", { m: +(slipBps() / 100).toFixed(2) })}</button>`;

function renderSlipButtons() {
  for (const b of $$(".ticket .slip-max")) b.textContent = t("max {m}%", { m: +(slipBps() / 100).toFixed(2) });
}

function editSlip(btn) {
  const input = document.createElement("input");
  Object.assign(input, { type: "number", min: "0.01", max: "10", step: "0.05", className: "slip-in", value: +(slipBps() / 100).toFixed(2) });
  input.setAttribute("aria-label", t("Slippage massimo: clicca per cambiarlo"));
  const wrap = document.createElement("span");
  wrap.className = "slip-edit";
  wrap.append(input, "%");
  btn.replaceWith(wrap);
  input.focus();
  input.select();
  let done = false;
  const finish = (save) => {
    if (done) return;
    done = true;
    const pct = +input.value;
    if (save && pct > 0) {
      const bps = Math.min(1000, Math.max(1, Math.round(pct * 100)));
      $("#tkSlip").value = bps;
      store("slipBps", bps);
    }
    btn.textContent = t("max {m}%", { m: +(slipBps() / 100).toFixed(2) });
    wrap.replaceWith(btn);
    updateTicketSummary();
  };
  input.onkeydown = (e) => {
    if (e.key === "Enter") { e.preventDefault(); finish(true); }
    else if (e.key === "Escape") { e.preventDefault(); finish(false); }
  };
  input.onblur = () => finish(true);
}

function refreshEstBook(m, qty, entry) {
  if (!qty || !["market", "rfq"].includes(ticket.kind) || estBook.busy) return;
  if (estBook.market === m.id && Date.now() - estBook.at < 3000) return;
  estBook.busy = true;
  api(`/orderbook?market_id=${m.id}`).then((b) => {
    Object.assign(estBook, { market: m.id, at: Date.now(), asks: b.asks || [], bids: b.bids || [] });
    if (activeMarket() === m) renderTicket(); // not this request's qty: the ticket may have changed while it was out
  }).catch(() => {}).finally(() => { estBook.busy = false; });
}

// A stop past the liquidation never fires: the position is liquidated first. It is refused wherever one is set.
let ticketSlLiq = null; // the ticket's estimated liquidation, when its SL is past it
const slPastLiq = (p, price) => !!p && Formulas.slBeyondLiquidation(Math.sign(p.size), price, p.liq);
const pastLiqText = (liq, m) => t("Oltre la liquidazione ({price}): la posizione verrebbe liquidata prima.", { price: fp(liq, m) });

// margin, fees, liquidation and SL/TP outcome (formulas.js, ported from lighter-ts)
function renderTicketEstimates(m, p, qty, entry) {
  const side = ticket.side === "buy" ? 1 : -1;
  const set = levSet(m);
  const leverage = (set && set.leverage) || m.default_leverage;
  const notional = qty ? qty * entry : 0;
  const isMaker = ticket.kind === "chase" || twapStyled() || ((ticket.kind === "limit" || ticket.kind === "iceberg") && $("#tkPost").checked);
  const rates = feeRates(m), feeRate = isMaker ? rates.maker : rates.taker;
  const feeUsd = Formulas.fee(notional, feeRate);
  const reduce = $("#tkReduce").checked;
  $("#tkMargin").textContent = qty && !reduce ? `${fusd(Formulas.orderMargin(notional, leverage))} · ${leverage}x` : "—";
  const feePct = (r) => +((r || 0) * 100).toFixed(3);
  $("#tkFee").textContent = `${qty ? fusd(feeUsd) + " · " : ""}T ${feePct(rates.taker)}% · M ${feePct(rates.maker)}%`;
  const deckFee = rates.deck ? (isMaker ? rates.deck.maker : rates.deck.taker) : 0; // LighterDeck's own part, on paid plans
  const deckNote = deckFee ? " · " + t("di cui LighterDeck {p}%", { p: feePct(deckFee) }) : "";
  $("#tkFee").textContent += deckNote;
  $("#tkFee").classList.toggle("hidden", !rates.taker && !rates.maker); // no fees, no row
  if (ticket.kind === "twap" && !twapStyled()) { // Lighter's TWAP has its own fee, shown even on a plan with no others
    const rate = twapRate() + deckFee;
    $("#tkFee").textContent = `${qty ? fusd(notional * rate) + " · " : ""}TWAP ${feePct(rate)}%${deckNote}`;
    $("#tkFee").classList.toggle("hidden", !rate);
  }
  renderAdvHints(m, p, qty);
  const fillPx = ticket.kind === "market" || ticket.kind === "rfq" ? renderEstFill(m, qty, entry) || entry : (renderEstFill(m, null, entry), entry);
  renderRfqNudge(notional);
  renderRfqLive();
  refreshEstBook(m, qty, entry);
  // SL/TP fill within the same slippage as the order
  const hasStops = isBasicKind() && !reduce && (
    (+$("#tkSl").value > 0 && $("#tkSlExec").value === "market") ||
    (+$("#tkTp").value > 0 && $("#tkTpExec").value === "market") || !!readTpLevels()
  );
  for (const id of ["#tkTpslSlipDt", "#tkTpslSlip"]) $(id).classList.toggle("hidden", !hasStops);
  $("#tkTpslSlip").textContent = t("max {m}%", { m: +(slipBps() / 100).toFixed(2) });
  const mark = p && p.mark;
  const curPos = account && account.positions.find((x) => x.market_id === m.id);
  const after = $("#tkPositionAfter");
  const current = curPos?.size || 0;
  const orderQty = qty ? +qty.toFixed(m.size_decimals) : 0;
  const impactQty = !reduce ? orderQty : Math.sign(current) === -side ? Math.min(orderQty, Math.abs(current)) : 0;
  const nextSize = +(current + side * impactQty).toFixed(m.size_decimals);
  after.textContent = nextSize ? positionLabel(nextSize, m) : t("Nessuna posizione aperta.");
  after.className = impactQty && account ? (nextSize ? cls(nextSize) : "") : "hidden";
  const liq = set && set.cross === false
    ? (() => { // isolated: the position after the order stands on its own margin
        const size = (curPos ? curPos.size : 0) + side * qty;
        if (!qty || Math.abs(size) < 1e-12) return null;
        const avg = curPos && Math.sign(curPos.size) === side ? (curPos.entry * Math.abs(curPos.size) + entry * qty) / Math.abs(size) : entry;
        return Formulas.isolatedLiquidation(size, avg, Math.abs(size) * avg / leverage, m.mmf);
      })()
    : Formulas.liquidationAfterOrder({
      account, market: m, side, qty, entry, mark, feeUsd,
      markOf: (id) => prices[id] && prices[id].mark, mmfOf: (id) => (byId[id] ? byId[id].mmf : m.mmf),
    });
  const liqEl = $("#tkLiq");
  // with a position: what it is now, and what this order makes of it
  const closes = curPos && qty && Math.abs(curPos.size + side * qty) < 10 ** -m.size_decimals;
  liqEl.textContent = curPos && curPos.liq
    ? (qty ? `${fp(curPos.liq, m)} → ${liq && !closes ? fp(liq, m) : "—"}` : fp(curPos.liq, m))
    : liq ? fp(liq, m) : account ? "—" : t("serve l'account");
  liqEl.className = liq && mark && Math.abs(liq - mark) / mark < 0.05 ? "down" : "";
  const marginOf = (size, price) => Math.abs(size) * price / leverage;
  for (const id of ["#tkPosMarginDt", "#tkPosMargin", "#tkEntryDt", "#tkEntry"]) $(id).classList.toggle("hidden", !curPos);
  if (curPos) {
    // adding moves the average entry; reducing leaves it; going past zero opens at the order's price
    const next = curPos.size + side * (qty || 0), adds = Math.sign(curPos.size) === side;
    const nextEntry = adds ? (Math.abs(curPos.size) * curPos.entry + (qty || 0) * fillPx) / Math.abs(next || 1)
      : Math.sign(next) === Math.sign(curPos.size) ? curPos.entry : fillPx;
    $("#tkPosMargin").textContent = qty ? `${fusd(marginOf(curPos.size, curPos.entry))} → ${closes ? "—" : fusd(marginOf(next, nextEntry))}` : fusd(marginOf(curPos.size, curPos.entry));
    const changes = qty && (closes || fp(nextEntry, m) !== fp(curPos.entry, m));
    $("#tkEntry").textContent = changes ? `${fp(curPos.entry, m)} → ${closes ? "—" : fp(nextEntry, m)}` : fp(curPos.entry, m);
  }
  setTicketMargin(qty && account ? { market_id: m.id, delta: side * qty, price: entry, leverage, cross: !set || set.cross !== false, reduce } : null);
  const draft = { market: m.id, side, entry, liq: qty && !reduce ? liq : null, margin: qty && !reduce ? marginOf(qty, entry) : null, lines: [] };
  const sideWord = side > 0 ? "BUY" : "SELL", sizeWord = qty ? " " + fsize(qty, m) : "";
  if (hasLimitField() && +$("#tkPrice").value) draft.lines.push({ kind: "limit", price: +$("#tkPrice").value, title: `LIMIT ${sideWord}${ticket.kind === "limit" ? sizeWord : ""}` });
  if (ticket.kind === "chase" && +$("#tkChaseCap").value > 0) draft.lines.push({ kind: "limit", label: "MAX", input: $("#tkChaseCap"), price: +$("#tkChaseCap").value, title: `CHASE ${sideWord} MAX` });
  if (ticket.kind === "conditional" && +$("#tkTrig").value > 0) draft.lines.push({ kind: "limit", label: "COND", input: $("#tkTrig"), price: +$("#tkTrig").value, title: `COND ${sideWord}${sizeWord}` });
  if (ticket.kind === "scale") { // one line per order; they move with the two prices in the ticket
    const s = scalePreview(m);
    if (s) s.prices.forEach((price, i) => draft.lines.push({ kind: "limit", fixed: true, price, title: `${i + 1}/${s.prices.length} ${sideWord}${qty ? " " + fsize(qty * s.shares[i], m) : ""}` }));
  }
  // The ticket's SL/TP are position-tied on Lighter (size 0): when they fire they close the whole position.
  // So with a position already open on this side, the outcome is for the position plus this order,
  // at their average entry; the side check still uses this order's price.
  const pos = account && account.positions.find((x) => x.market_id === m.id);
  const held = pos && !reduce && Math.sign(pos.size) === side ? Math.abs(pos.size) : 0;
  const totQty = (qty || 0) + held;
  const avgEntry = totQty ? ((qty || 0) * entry + (held ? held * pos.entry : 0)) / totQty : entry;
  const levels = isBasicKind() ? readTpLevels() : null;
  ticketSlLiq = null;
  for (const id of ["Sl", "Tp"]) for (const x of [`#tk${id}PnlDt`, `#tk${id}Pnl`]) $(x).classList.add("hidden"); // shown again below when set
  for (const [id, isSL] of !isBasicKind() ? [] : levels ? [["Sl", true]] : [["Sl", true], ["Tp", false]]) {
    const trigger = +$("#tk" + id).value;
    const out = $(`#tk${id}Out`);
    const pnlRow = (text, c) => { // the summary's "At take-profit" / "At stop-loss": the result in dollars
      for (const x of [`#tk${id}PnlDt`, `#tk${id}Pnl`]) $(x).classList.toggle("hidden", !text);
      $(`#tk${id}Pnl`).textContent = text || "—";
      $(`#tk${id}Pnl`).className = text ? c : "hidden";
    };
    pnlRow("");
    const check = Formulas.sltpOutcome({ isSL, side, entry, trigger, qty: qty || 1, leverage });
    const res = Formulas.sltpOutcome({ isSL, side, entry: avgEntry, trigger, qty: totQty || null, leverage });
    if (trigger > 0) draft.lines.push({ kind: isSL ? "sl" : "tp", price: trigger, title: isSL ? "SL" : "TP" });
    if (!res || !check) { out.textContent = ""; out.className = "sltp-out"; continue; }
    // a level on the wrong side shows nothing here: the check comes when the trade button is pressed
    if (check.usd < 0) { out.textContent = ""; out.className = "sltp-out"; continue; }
    const beyondLiq = isSL && Formulas.slBeyondLiquidation(side, trigger, liq);
    if (beyondLiq && qty && !reduce) ticketSlLiq = liq;
    const pnl = isSL ? -res.usd : res.usd, roe = isSL ? -res.pct : res.pct; // signed result when it fires
    const sign = (v) => (v >= 0 ? "+" : "−");
    // the estimated result goes on the chart line only; the field keeps just the liquidation warning
    out.textContent = beyondLiq ? t("oltre la liquidazione") : "";
    out.className = "sltp-out" + (beyondLiq ? " warn" : "");
    draft.lines[draft.lines.length - 1].title += " " + (beyondLiq ? out.textContent
      : `PnL ${sign(pnl)}${fusd(Math.abs(pnl))} (${sign(roe)}${Math.abs(roe).toFixed(1)}%)`);
    if (totQty && Number.isFinite(pnl)) pnlRow(beyondLiq ? t("oltre la liquidazione") : `${sign(pnl)}${fusd(Math.abs(pnl))}`, beyondLiq ? "warn" : pnl >= 0 ? "up" : "down");
  }
  if (levels) {
    const inputs = $$("#tkTpBox [data-tp-price]");
    levels.forEach((l, i) => {
      if (!(l.price > 0)) return;
      const res = qty && Formulas.sltpOutcome({ isSL: false, side, entry, trigger: l.price, qty: qty * l.pct / 100, leverage });
      const sign = (v) => (v >= 0 ? "+" : "−");
      const outcome = res && res.usd >= 0 ? ` · PnL ${sign(res.usd)}${fusd(Math.abs(res.usd))} (${sign(res.pct)}${Math.abs(res.pct).toFixed(1)}%)` : "";
      draft.lines.push({ kind: "tp", price: l.price, label: `TP${i + 1}`, input: inputs[i], title: `TP${i + 1} ${+l.pct.toFixed(1)}%${outcome}` });
    });
  }
  if (isBasicKind()) draft.lines.push(...trailDraft(m, side, entry, leverage));
  setTicketDraft(draft);
}

// where the ticket's trailing stop would sit right after the fill (ATR needs candles: start and breakeven only)
function trailDraft(m, side, entry, leverage = 1) {
  const tr = $("#tkTrail").checked && !$("#tkReduce").checked && readTrail($("#tkTrailBox"));
  if (!tr || !entry) return [];
  const out = [];
  const dist = tr.mode === "pnl" ? entry * tr.value / 100 / leverage : tr.mode === "pct" ? entry * tr.value / 100 : tr.mode === "price" ? tr.value : null;
  const label = `TRAIL ${trailLabel(trailToStop(tr), m)}`;
  if (tr.activate_pct) out.push({ kind: "trail", dashed: true, price: entry * (1 + side * tr.activate_pct / 100 / leverage), title: `${label} · ${t("trailing da qui")}` });
  else if (dist) out.push({ kind: "trail", price: entry - side * dist, title: label });
  if (tr.breakeven_at_pct) out.push({ kind: "trail", dashed: true, price: entry * (1 + side * tr.breakeven_at_pct / 100 / leverage), title: "BE" });
  return out;
}

// The price at which closing the whole position leaves it even: the entry, plus the fee paid to open it and the one
// to close it (both at the taker rate, the usual case for a market order) and the funding paid so far (less what
// it received). Solves dir × (P − entry) × size = open fee + size × P × fee − funding for P.
function breakEven(pos, m) {
  const size = Math.abs(pos.size), dir = Math.sign(pos.size), fee = feeRates(m).taker || 0;
  if (!size || !(pos.entry > 0)) return null;
  const cost = size * pos.entry * fee - (pos.funding || 0); // funding: + received, − paid
  const p = (cost + dir * pos.entry * size) / (size * (dir - fee));
  return p > 0 ? p : null;
}

// ticket preview on the chart: provisional lines while the order is being filled in, gone once it is sent
let ticketDraft = null;
function setTicketDraft(d) {
  const sent = previewTicket.sentKey && previewTicket.sentKey === JSON.stringify(ticketBody());
  // size alone draws nothing: the estimated liquidation comes with a price typed in the ticket
  // the lines need Chart elements' "Ticket preview"; the liquidation after the order shows on Advanced charts too
  ticketDraft = !sent && (d.lines.length || d.liq) ? d : null;
  panels.forEach((p) => p.drawPreview());
}

async function previewTicket() {
  const note = $("#tkRisk");
  const m = activeMarket();
  if (!info.trading || !m || !(+$("#tkSize").value > 0)) { note.classList.add("hidden"); return; }
  const key = JSON.stringify(ticketBody());
  if (key === previewTicket.key && Date.now() - previewTicket.at < 5000) return;
  previewTicket.key = key;
  previewTicket.at = Date.now();
  const r = await api("/preview?live=true", { method: "POST", body: key }).catch((e) => ({ ok: false, error: e.message }));
  if (key !== previewTicket.key) return;
  note.classList.toggle("hidden", r.ok);
  if (!r.ok) note.textContent = r.error;
  else {
    $("#tkNotional").textContent = fusd(r.notional);
    $("#tkQty").textContent = `${r.size} ${m.symbol}`;
  }
}

// the ticket's answer under the button: an error stays until the ticket is changed, a success fades by itself
let ticketMsgTimer = 0;
function ticketMsg(text, kind) {
  const el = $("#tkMsg");
  clearTimeout(ticketMsgTimer);
  el.textContent = text;
  el.className = "ticket-msg " + kind;
  if (kind === "ok") ticketMsgTimer = setTimeout(hideTicketMsg, 6000);
}
function hideTicketMsg() {
  clearTimeout(ticketMsgTimer);
  $("#tkMsg").className = "ticket-msg hidden";
}

async function executeTicket(byMouse = false) {
  if (activePair()) return executePair(byMouse);
  if (ticket.kind === "basket") return executeBasket(byMouse);
  if (ticket.kind === "rfq") return executeRfq(byMouse);
  if (isBasicKind() && ["Sl", "Tp"].some((id) => {
    const input = $(`#tk${id}Move`);
    return !input.disabled && !$(`#tk${id}`).disabled && !input.validity.valid;
  })) return ticketMsg(t("Scegli una distanza che produca un prezzo valido"), "err");
  if (!(await levFlush())) return; // the leverage on screen didn't go through: no order on the wrong one
  const m = activeMarket();
  const size = +$("#tkSize").value;
  if (!m || !(size > 0)) return ticketMsg(t("Inserisci una size valida."), "err");
  const body = ticketBody();
  if (ticket.kind === "limit" && !body.price) return ticketMsg(t("Inserisci il prezzo limite."), "err");
  if (body.trail === null) return ticketMsg(t("Inserisci la distanza del trailing."), "err");
  if (ticketSlLiq) return ticketMsg(`SL: ${pastLiqText(ticketSlLiq, m)}`, "err");
  const label = `${ticket.side === "buy" ? "LONG" : "SHORT"} ${m.symbol} · ${$("#tkNotional").textContent} · ${ticket.kind}`
    + (body.tp_levels ? ` · ${body.tp_levels.length} TP` : "") + (body.trail ? ` · trailing ${trailLabel(trailToStop(body.trail), m)}` : "");
  const bodyKey = JSON.stringify(body);
  if (pendingConfirm?.key === "order" && pendingConfirm.body !== bodyKey) cancelConfirm();
  if (!(pendingConfirm && pendingConfirm.key === "order")) { // first click: full check, SL/TP sides included
    const r = await api("/preview", { method: "POST", body: bodyKey }).catch((e) => ({ ok: false, error: e.message }));
    if (!activeMarket() || activePair() || JSON.stringify(ticketBody()) !== bodyKey) return;
    if (!r.ok) return ticketMsg(r.error, "err");
    $("#tkMsg").className = "ticket-msg hidden";
  }
  if (!askConfirm("order", `${t("Conferma")} ${label}`)) {
    pendingConfirm.body = bodyKey;
    return;
  }
  const btn = $("#tkExec");
  btn.disabled = true;
  try {
    const r = await api("/order", { method: "POST", body: JSON.stringify(body) });
    ticketMsg(t("Eseguito: {side} {size} {sym}. Controlla posizioni e ordini per i fill.", { side: ticket.side, size: r.size, sym: m.symbol })
      + (body.trail && !r.armed ? " " + t("Trailing impostato: parte quando attivi Auto.") : "")
      + (body.tp_levels && !r.armed && (body.be_after_tp1 || ticket.kind === "limit") ? " " + t("Uscite scalari: il breakeven dopo TP1 (e i TP di un limit) parte quando attivi Auto.") : ""), "ok");
    previewTicket.sentKey = JSON.stringify(body);
    orderLink = null;
    renderOrderLink(null);
    updateTicketSummary();
    loadOrders(true);
    if (byMouse) keyboardTip();
  } catch (e) {
    ticketMsg(e.message, "err");
  } finally {
    btn.disabled = !info.trading;
  }
}

// ---------- orders from the chart's right-click menu ----------
function chartLimit(side, price) {
  ticket.side = side;
  ticket.kind = "limit";
  $("#tkPrice").value = price;
  renderTicket();
  updateTicketSummary();
  const size = $("#tkSize");
  if (!(+size.value > 0)) { size.focus(); size.select(); }
}

// ---------- an order in the address: /trade/BTC#order?side=buy&kind=limit&price=… ----------
// The MCP server's preview_order makes these links (mcp_server.py _ticket_url). A link comes from outside, so it only
// fills the ticket: the order still takes the trader's two clicks. It never touches what belongs to the account or to
// the trader's own limits: a different leverage is told, not set, and the max slippage stays the one chosen here.
let orderLink = null; // { mid, lev } while its note is shown

// the fields of a link, or null when any of them makes no sense: half an order would be worse than none
function parseOrderLink(hash) {
  if (!hash.startsWith("#order?")) return null;
  const q = new URLSearchParams(hash.slice(7));
  const num = (k) => (q.has(k) ? (+q.get(k) > 0 && Number.isFinite(+q.get(k)) ? +q.get(k) : NaN) : null);
  const o = { side: q.get("side"), kind: q.get("kind") || "market", unit: q.get("unit") || "usd", size: num("size"), price: num("price"), sl: num("sl"), tp: num("tp"),
    lev: num("lev"), from: num("from"), to: num("to"), n: num("n"), dist: q.get("dist") || "even", post: q.get("post") === "1" };
  const scale = o.kind === "scale";
  if (Object.values(o).some((v) => Number.isNaN(v))) return null;
  if (!["buy", "sell"].includes(o.side) || !["market", "limit", "scale"].includes(o.kind) || !["usd", "base", "risk_usd"].includes(o.unit) || !o.size) return null;
  if (o.kind === "limit" && !o.price) return null;
  if (scale && !(o.from && o.to && o.from !== o.to && Number.isInteger(o.n) && o.n >= 2 && o.n <= 20 && ["even", "low", "high"].includes(o.dist))) return null;
  if (scale && (o.sl || o.tp || o.unit === "risk_usd")) return null;
  if (o.unit === "risk_usd" && !o.sl) return null;
  return o;
}

function openOrderLink() {
  if (!location.hash.startsWith("#order?")) return;
  const o = parseOrderLink(location.hash), m = activeMarket(), route = routeFromUrl();
  const forget = () => { if (location.hash.startsWith("#order?")) history.replaceState(null, "", location.pathname + location.search); };
  if (!o || !m || activePair() || route.view !== "trade" || route.sym !== m.symbol) { forget(); return toast(t("Il link non contiene un ordine valido: ticket non compilato"), true); }
  // nothing of an order prepared before stays under the new one
  cancelConfirm();
  hideTicketMsg();
  if ($("#tkTrail").checked) { $("#tkTrail").checked = false; $("#tkTrail").dispatchEvent(new Event("change", { bubbles: true })); }
  if (readTpLevels()) renderTpLevels(null);
  $("#tkReduce").checked = false;
  for (const [id, price] of [["Sl", o.sl], ["Tp", o.tp]]) {
    $(`#tk${id}Exec`).value = "market";
    $(`#tk${id}Limit`).value = $(`#tk${id}Move`).value = "";
    $(`#tk${id}Move`).setCustomValidity("");
    exitAnchor[id].on = "price";
    $(`#tk${id}`).value = price || "";
  }
  ticket.side = o.side;
  ticket.kind = o.kind;
  $("#tkPrice").value = o.kind === "limit" ? o.price : "";
  $("#tkPost").checked = o.kind === "limit" && o.post;
  if (o.kind === "scale") {
    $("#tkScaleFrom").value = o.from;
    $("#tkScaleTo").value = o.to;
    $("#tkScaleN").value = o.n;
    ticketAdv.dist = o.dist;
  }
  $("#tkUnit").value = o.unit;
  $("#tkSize").value = o.size;
  orderLink = { mid: m.id, lev: o.lev };
  renderTicket();
  if (phoneUI()) $(".ticket").scrollIntoView({ block: "start" });
  // a reload before the ticket is touched (preferences arriving from another device do one) fills it again, not after
  for (const ev of ["input", "click"]) $(".ticket").addEventListener(ev, forget, { once: true });
}

function renderOrderLink(m) {
  if (orderLink && (!m || orderLink.mid !== m.id)) orderLink = null; // another market: another order
  $("#tkLink").classList.toggle("hidden", !orderLink);
  if (!orderLink) return;
  const set = levSet(m), now = (set && set.leverage) || m.default_leverage;
  $("#tkLinkText").textContent = t("Ticket compilato da un link: non è stato inviato nulla. Controlla tutto prima di confermare.")
    + (orderLink.lev && now && Math.abs(orderLink.lev - now) > 0.05 ? " " + t("Il calcolo era a leva {a}x, qui è {b}x.", { a: +orderLink.lev.toFixed(1), b: +(+now).toFixed(1) }) : "");
}

function chartTicketStop(k, price, level = null) {
  if (level !== null) $$("#tkTpBox [data-tp-price]")[level].value = price;
  else $(k === "tp" ? "#tkTp" : "#tkSl").value = price;
  updateTicketSummary();
}

async function chartCancelOrder(o) {
  try {
    await api(`/cancel_order?market_id=${o.market_id}&order_index=${o.order_index}`, { method: "POST" });
    toast(t("Ordine annullato"));
    loadOrders(true);
  } catch (err) { toast(err.message, true); }
}

function chartClearTicket(d) {
  if (d.input) d.input.value = "";
  else $({ sl: "#tkSl", tp: "#tkTp", limit: "#tkPrice" }[d.kind]).value = "";
  if (d.kind === "limit") { ticket.kind = "market"; renderTicket(); }
  updateTicketSummary();
}

async function chartStopTrail(m) {
  try {
    const res = await api(`/trail/${m.id}`, { method: "DELETE" });
    stops = res.stops;
    renderPositions();
    panels.forEach((p) => p.drawLines());
    toast(t("Trailing fermato su {sym}", { sym: m.symbol }));
  } catch (err) { toast(err.message, true); }
}

const chartClosePosition = (pos) => closePosition(pos.market_id, 100);

async function chartPositionStop(pos, k, price, cur) {
  if (k === "sl" && slPastLiq(pos, price)) return toast(`SL: ${pastLiqText(pos.liq, byId[pos.market_id])}`, true);
  try {
    await api("/position_sltp", { method: "POST", body: JSON.stringify({ market_id: pos.market_id, kind: k, price, order_index: cur ? cur.order_index : null }) });
    toast(t("{kind} a {price}", { kind: k.toUpperCase(), price: fp(price, byId[pos.market_id]) }));
    await fetchOpenOrders(true).catch(() => {});
  } catch (err) { toast(err.message, true); }
}

// ================= price alerts =================
// Kept in this browser and checked on every price tick while LighterDeck is open: an alert fires when the
// last price reaches its level from the side it was on when set. One-shot; the last 20 stay listed.
let alerts = load("alerts", []);
let alertsFired = load("alertsFired", []);
let hoverPanel = null; // the chart under the pointer, for the A key

function saveAlerts() {
  store("alerts", alerts);
  store("alertsFired", alertsFired);
  $("#alertCount").textContent = alerts.length || "";
  panels.forEach((p) => p.drawLines());
  if (!$("#btab-alerts").classList.contains("hidden")) renderAlerts();
}

const lastPrice = (id) => { const q = prices[id]; return q ? q.last || q.mark : null; };

function addAlert(m, price) {
  const px = lastPrice(m.id);
  if (!m || !px) return toast(t("Nessun prezzo per questo mercato in questo momento"), true);
  price = +(+price).toFixed(decimals(m));
  alerts.push({ id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6), market_id: m.id, symbol: m.symbol,
    price, dir: price >= px ? 1 : -1, created: Date.now() });
  saveAlerts();
  toast(t("Alert su {sym} a {price}", { sym: m.symbol, price: fp(price, m) }));
  if ("Notification" in window && Notification.permission === "default") Notification.requestPermission().catch(() => {});
}

function moveAlert(id, price) {
  const a = alerts.find((x) => x.id === id), px = a && lastPrice(a.market_id);
  if (!a) return;
  a.price = price;
  if (px) a.dir = price >= px ? 1 : -1;
  saveAlerts();
  toast(t("Alert su {sym} spostato a {price}", { sym: a.symbol, price: fp(price, byId[a.market_id]) }));
}

function removeAlert(id) {
  alerts = alerts.filter((x) => x.id !== id);
  saveAlerts();
}

function checkAlerts() {
  const hit = alerts.filter((a) => { const px = lastPrice(a.market_id); return px && (a.dir > 0 ? px >= a.price : px <= a.price); });
  if (!hit.length) return;
  alerts = alerts.filter((a) => !hit.includes(a));
  for (const a of hit) {
    const m = byId[a.market_id], px = lastPrice(a.market_id);
    alertsFired.unshift({ ...a, at: Date.now(), px });
    notify(t("Alert {sym}: {price} raggiunto (ora {px})", { sym: a.symbol, price: m ? fp(a.price, m) : a.price, px: m ? fp(px, m) : px }), a.id);
  }
  alertsFired.length = Math.min(alertsFired.length, 20);
  alertSound();
  saveAlerts();
}

// toast in the page and a system notification (when allowed); the sound is played once by the caller
function notify(msg, tag) {
  toast(msg);
  if (!("Notification" in window) || Notification.permission !== "granted") return;
  const direct = () => { try { new Notification("LighterDeck", { body: msg, tag }); } catch {} };
  if (swReg) swReg.showNotification("LighterDeck", { body: msg, tag, icon: "/favicon.svg" }).catch(direct);
  else direct();
}

// the service worker that shows notifications on phones (frontend/sw.js); without it, the page shows them
let swReg = null;
if ("serviceWorker" in navigator) navigator.serviceWorker.register("/sw.js").then((r) => (swReg = r)).catch(() => {});

// phones keep sound off until the page is touched: the first touch or click unlocks it for the alerts
document.addEventListener("pointerdown", () => {
  try {
    const ctx = alertSound.ctx ||= new (window.AudioContext || window.webkitAudioContext)();
    if (ctx.state === "suspended") ctx.resume();
  } catch {}
}, { once: true });

// ---------- automatic alerts, from the same facts as the context badges ----------
// Each kind is switched on in the Alert tab. A condition fires once, and again only after it has cleared
// (with a margin, so a value hovering on the line doesn't repeat it).
const AUTO_KINDS = [
  ["liq", "Liquidazione vicina", "La tua posizione arriva al 10% e poi al 5% dal prezzo di liquidazione"],
  ["event", "Evento in arrivo", "15 minuti prima di un evento ad alto impatto sui mercati delle tue posizioni e dei tuoi grafici"],
  ["funding", "Funding che paghi", "Il funding supera lo 0,01% all'ora dal lato della tua posizione"],
];
let autoAlertsOn = { liq: true, event: true, funding: false, ...load("autoAlerts", {}) };
// conditions that fired and haven't cleared yet, "account|key": kept on this device, so a reload doesn't repeat them
const autoActive = new Set(load("autoActive", []));
let autoSeen = load("autoSeen", {}); // event alerts already sent (survive a reload), key -> time

function autoFire(key, sym, text) {
  const id = `${accountWho()}|${key}`;
  if (autoActive.has(id)) return false;
  autoActive.add(id);
  alertsFired.unshift({ auto: true, id: key, symbol: sym, text, at: Date.now() });
  notify(text, key);
  return true;
}

function checkAutoAlerts() {
  if (!account) return;
  const now = Date.now();
  let fired = false;
  const who = accountWho() + "|", before = [...autoActive].join();
  const clear = (key) => autoActive.delete(who + key);
  // a position closed: its alerts can fire again on the next one
  const held = new Set(account.positions.map((p) => String(p.market_id)));
  for (const id of [...autoActive]) if (id.startsWith(who) && !held.has(id.slice(who.length).split(":")[1])) autoActive.delete(id);
  for (const p of account.positions) {
    const m = byId[p.market_id], q = prices[p.market_id];
    if (!m || !q) continue;
    // liquidation: at 10% and again at 5%; each clears once the gap is back above 12% / 6%
    if (autoAlertsOn.liq && p.liq && q.mark) {
      const gap = Math.abs(q.mark - p.liq) / q.mark * 100;
      for (const [lvl, back] of [[10, 12], [5, 6]]) {
        const key = `liq:${p.market_id}:${lvl}`;
        if (gap < lvl) fired = autoFire(key, m.symbol, t("{sym}: liquidazione al {g}% (a {price})", { sym: m.symbol, g: gap.toFixed(1), price: fp(p.liq, m) })) || fired;
        else if (gap > back) clear(key);
      }
    }
    // funding the position pays: a long pays a positive rate, a short a negative one
    if (autoAlertsOn.funding) {
      const key = `funding:${p.market_id}`, pays = Math.sign(p.size) === Math.sign(q.funding);
      if (pays && Math.abs(q.funding) >= BADGE_FUNDING)
        fired = autoFire(key, m.symbol, t("{sym}: funding {r}/h, lo paga la tua posizione", { sym: m.symbol, r: fpctf(q.funding) })) || fired;
      else if (!pays || Math.abs(q.funding) < BADGE_FUNDING * 0.8) clear(key);
    }
  }
  // a high-impact event 15 minutes ahead, for the markets of the positions and the charts
  if (autoAlertsOn.event) {
    const syms = new Set([...account.positions.map((p) => p.symbol),
      ...panelCfg.flatMap((c) => (pairOf(c.symbol) ? pairOf(c.symbol).map((m) => m.symbol) : [c.symbol]))].filter((s) => bySymbol[s]));
    for (const e of events) {
      const left = e.ts * 1000 - now;
      if (left <= 0 || left > 15 * 60000 || e.approx || e.when === "time not given") continue;
      const key = `event:${e.id || e.ts + e.title}`;
      if (autoSeen[key]) continue;
      const mine = [...syms].filter((s) => eventFor(e, s) && impactFor(e, s) === "High");
      if (!mine.length) continue;
      autoSeen[key] = now; // an event is remembered here, once and for all
      const name = `${e.country && e.source !== "Nasdaq" ? e.country + " " : ""}${e.title}`;
      fired = autoFire(key, mine.join(", "), t("{ev} tra {d} · {syms}", { ev: name, d: dur(left), syms: mine.join(", ") })) || fired;
      clear(key);
    }
    for (const [k, at] of Object.entries(autoSeen)) if (now - at > 86400000) delete autoSeen[k];
    store("autoSeen", autoSeen);
  }
  if ([...autoActive].join() !== before) store("autoActive", [...autoActive]);
  if (!fired) return;
  alertsFired.length = Math.min(alertsFired.length, 20);
  alertSound();
  saveAlerts();
}

// two short tones
function alertSound() {
  try {
    const ctx = alertSound.ctx ||= new (window.AudioContext || window.webkitAudioContext)();
    [880, 1320].forEach((f, i) => {
      const o = ctx.createOscillator(), g = ctx.createGain(), at = ctx.currentTime + i * 0.18;
      o.frequency.value = f;
      g.gain.setValueAtTime(0.0001, at);
      g.gain.exponentialRampToValueAtTime(0.15, at + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, at + 0.16);
      o.connect(g).connect(ctx.destination);
      o.start(at);
      o.stop(at + 0.17);
    });
  } catch {}
}

function renderAlerts() {
  const box = $("#btab-alerts");
  const autos = `<div class="auto-alerts"><span class="caps muted">${t("Avvisi automatici")}</span>${AUTO_KINDS.map(([k, name, hint]) =>
    `<label title="${t(hint)}"><input type="checkbox" data-auto="${k}" ${autoAlertsOn[k] ? "checked" : ""}> ${t(name)}</label>`).join("")}
    <span class="muted auto-note">${t("Arrivano con LighterDeck aperto, anche in una tab in secondo piano.")}</span></div>`;
  // when: the day and time, and how long ago for the fired ones ("12:26 · 5m ago")
  const when = (ts) => new Date(ts).toLocaleString(LOCALE, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
  const fired = (a) => `<span class="al-fired">${t("Scattato {t}", { t: when(a.at) })}<small>${t("{d} fa", { d: dur(Date.now() - a.at) })}</small></span>`;
  const row = (a, done) => {
    if (a.auto) return `<tr class="auto done"><td class="mk">${a.symbol && bySymbol[a.symbol] ? gotoBtn(a.symbol) : esc(a.symbol || "")}</td><td colspan="4">${esc(a.text)}</td>
      <td class="r muted">—</td><td class="r">${fired(a)}</td></tr>`;
    const m = byId[a.market_id], px = lastPrice(a.market_id);
    const dist = !done && px ? ((a.price - px) / px) * 100 : null;
    return `<tr class="${done ? "done" : ""}"><td class="mk">${gotoBtn(a.symbol)}</td><td>${a.dir > 0 ? t("sale a") : t("scende a")}</td><td class="r main">${m ? fp(a.price, m) : a.price}</td>
      <td class="r">${done ? (m ? fp(a.px, m) : a.px) : px && m ? fp(px, m) : "—"}</td><td class="r ${dist !== null ? cls(dist) : ""}">${dist !== null ? fpct(dist) : "—"}</td>
      <td class="r muted">${a.created ? when(a.created) : "—"}</td>
      <td class="r">${done ? fired(a) : `<span class="al-live">${t("attivo")}</span><button class="xbtn" data-alert-del="${a.id}">${t("Togli")}</button>`}</td></tr>`;
  };
  const head = `<thead><tr><th>${t("Mercato")}</th><th>${t("Quando il prezzo")}</th><th class="r">${t("Livello")}</th><th class="r" title="${t("Il prezzo ora, o quando l'alert è scattato")}">${t("Prezzo")}</th><th class="r">${t("Distanza")}</th><th class="r">${t("Creato")}</th><th class="r">${t("Stato")}</th></tr></thead>`;
  if (!alerts.length && !alertsFired.length) {
    box.innerHTML = autos + `<div class="empty">${t("Nessun alert. Click destro sul grafico → Alert, oppure punta il mouse a un prezzo e premi A.")}</div>`;
    return;
  }
  box.innerHTML = autos + `<table class="table">${head}<tbody>${alerts.map((a) => row(a, false)).join("")}${alertsFired.map((a) => row(a, true)).join("")}</tbody></table>`
    + (alertsFired.length ? `<div class="alerts-foot"><button class="link" data-alert-clear>${t("Svuota gli alert scattati")}</button></div>` : "");
}

// ================= the account's margin: now, and after what you're about to do =================
// One place for these figures, used by the account card, the ticket and the close buttons. `change` is a position
// moving: { market_id, delta (signed size), price, leverage, cross, reduce }. A resting order counts as if it filled.
function marginState(a, change) {
  const levOf = (p) => p.leverage || (byId[p.market_id] && byId[p.market_id].default_leverage) || 1;
  const marginOf = (p) => (p.cross === false ? p.margin : Math.abs(p.value) / levOf(p));
  const mmfOf = (id) => (byId[id] && byId[id].mmf) || 0;
  const iso = a.positions.filter((p) => p.cross === false), cross = a.positions.filter((p) => p.cross !== false);
  const isoMargin = iso.reduce((s, p) => s + p.margin, 0), isoEquity = iso.reduce((s, p) => s + p.margin + p.upnl, 0);
  const eq = a.total_value, parts = a.positions.map((p) => ({ market_id: p.market_id, symbol: p.symbol, long: p.size > 0, margin: marginOf(p) }));
  const known = parts.reduce((s, p) => s + p.margin, 0);
  // what's taken also covers resting orders, which only show in the available balance
  let used = Math.max(a.initial != null ? a.initial + isoMargin : known, eq - a.available, known);
  const orders = Math.max(0, used - known);
  const crossValue = a.cross_value != null ? a.cross_value : eq - isoEquity;
  let maintenance = a.maintenance != null ? a.maintenance : cross.reduce((s, p) => s + Math.abs(p.value) * mmfOf(p.market_id), 0);
  let notional = a.positions.reduce((s, p) => s + Math.abs(p.value), 0);
  let crossNotional = cross.reduce((s, p) => s + Math.abs(p.value), 0);
  let free = a.available, delta = 0;
  for (const c of change ? [].concat(change) : []) { // a basket is several at once
    const pos = a.positions.find((p) => p.market_id === c.market_id);
    const was = pos ? pos.size : 0;
    let move = c.delta;
    // a reduce-only order can only shrink what's there
    if (c.reduce) move = !was || Math.sign(move) === Math.sign(was) ? 0 : Math.sign(move) * Math.min(Math.abs(move), Math.abs(was));
    const next = was + move, wasValue = pos ? Math.abs(pos.value) : 0, wasMargin = pos ? marginOf(pos) : 0;
    const adds = !was || Math.sign(move) === Math.sign(was), shrinks = !adds && Math.sign(next) === Math.sign(was);
    // what's held stays at its value; only the part this order adds, or a flip's new side, is at the order's price
    const nextValue = adds ? wasValue + Math.abs(move) * c.price : shrinks ? wasValue * Math.abs(next) / Math.abs(was) : Math.abs(next) * c.price;
    const nextMargin = shrinks ? wasMargin * Math.abs(next) / Math.abs(was) : nextValue / (c.leverage || 1);
    delta += nextMargin - wasMargin;
    used += nextMargin - wasMargin;
    notional += nextValue - wasValue;
    if (c.cross !== false) {
      maintenance += (nextValue - wasValue) * mmfOf(c.market_id);
      crossNotional += nextValue - wasValue;
    }
    free = eq - used;
  }
  const ratio = crossValue > 0 ? maintenance / crossValue : maintenance > 0 ? 1 : 0;
  return {
    eq, used, usedPct: eq > 0 ? (used / eq) * 100 : 0, free, parts, orders, delta, ratio,
    lev: eq > 0 ? notional / eq : 0,
    // how far every cross position together can go against you before the equity meets the maintenance requirement
    room: crossNotional > 1e-9 ? Math.max(0, crossValue - maintenance) / crossNotional : null,
    level: ratio >= 0.8 ? "danger" : ratio >= 0.5 ? "warn" : "",
  };
}

const marginView = { ticket: null, hover: null, hoverEl: null };
const fromTo = (a, b, f) => (f(a) === f(b) ? f(a) : `${f(a)} → ${f(b)}`);
const fpctUsed = (v) => `${v.toFixed(v > 0 && v < 10 ? 1 : 0)}%`;
const froom = (v) => (v == null ? "—" : v >= 1 ? "> 100%" : `${(v * 100).toFixed(v < 0.1 ? 1 : 0)}%`); // past 100% nothing more to say

function renderMargin() {
  const gauge = $("#accGauge"), pill = $("#modeBtn"); // the margin level colours the top bar's dot
  const show = (id, on) => { $(id).classList.toggle("hidden", !on); $(id + "Dt").classList.toggle("hidden", !on); };
  gauge.classList.toggle("hidden", !account);
  $("#accFunds").classList.toggle("hidden", !account || Paper.on);
  if (!account) {
    $("#accMgLegend").innerHTML = "";
    $("#accMgLegend").dataset.html = "";
    $("#accAvail").textContent = "—";
    for (const id of ["#accUsed", "#accLev", "#accRoom", "#accUpnl"]) show(id, false);
    delete pill.dataset.margin;
    return;
  }
  // a button that was redrawn under the mouse never says the mouse left
  if (marginView.hoverEl && !marginView.hoverEl.isConnected) marginView.hover = marginView.hoverEl = null;
  const change = marginView.hover || marginView.ticket;
  const now = marginState(account), next = change ? marginState(account, change) : now;
  const moved = change && Math.abs(next.delta) > 1e-9;
  const active = account.positions.length > 0 || now.used > 1e-9;
  // the bar: one piece per market, then the orders, then what the change adds or frees
  const scale = Math.max(now.eq, now.used, next.used, 1e-9);
  const width = (v) => `${(Math.max(0, v) / scale) * 100}%`;
  const pieces = [...now.parts].sort((x, y) => (change && x.market_id === change.market_id ? 1 : 0) - (change && y.market_id === change.market_id ? 1 : 0)).map((p) => {
    const shrink = moved && next.delta < 0 && p.market_id === change.market_id ? -next.delta : 0;
    return `<i class="mg-seg ${p.long ? "long" : "short"}" style="width:${width(p.margin - shrink)}"></i>${shrink ? `<i class="mg-seg freed" style="width:${width(shrink)}"></i>` : ""}`;
  });
  if (now.orders > 1e-9) pieces.push(`<i class="mg-seg orders" style="width:${width(now.orders)}"></i>`);
  if (moved && next.delta > 0) pieces.push(`<i class="mg-seg adds${next.used > next.eq ? " over" : ""}" style="width:${width(next.delta)}"></i>`);
  const html = pieces.join("");
  const bar = $("#accMgBar");
  if (bar.dataset.html !== html) { bar.innerHTML = html; bar.dataset.html = html; }
  const tick = $("#accMgTick");
  tick.style.left = `${Math.min(100, next.ratio * 100)}%`;
  tick.className = `mg-tick ${next.level}${next.ratio > 0 ? "" : " hidden"}`;
  tick.title = t("Margine di mantenimento: quando questa linea arriva in fondo, scatta la liquidazione");
  // the legend says which market holds what, and takes you there
  const legend = now.parts.slice().sort((x, y) => y.margin - x.margin).map((p) => `<button class="mg-key ${p.long ? "long" : "short"}" data-sym="${esc(p.symbol)}">${esc(p.symbol)} <b>${fpctUsed(now.eq > 0 ? (p.margin / now.eq) * 100 : 0)}</b></button>`);
  if (now.orders > 1e-9) legend.push(`<span class="mg-key orders">${t("Ordini")} <b>${fpctUsed(now.eq > 0 ? (now.orders / now.eq) * 100 : 0)}</b></span>`);
  const legendHtml = legend.join("");
  const legendEl = $("#accMgLegend");
  if (legendEl.dataset.html !== legendHtml) { legendEl.innerHTML = legendHtml; legendEl.dataset.html = legendHtml; }
  // the rows, before -> after only when something is about to change
  const short = moved && next.free < 0 && next.delta > 0;
  $("#accAvail").textContent = short ? t("Mancano {x}", { x: fusd(-next.free) }) : moved ? fromTo(account.available, Math.max(0, next.free), fusd) : fusd(account.available);
  $("#accAvail").className = short ? "down" : "";
  show("#accUsed", active || moved);
  $("#accUsed").textContent = moved ? fromTo(now.usedPct, next.usedPct, fpctUsed) : fpctUsed(now.usedPct);
  $("#accUsed").classList.toggle("down", (moved ? next : now).usedPct > 100);
  show("#accLev", active || moved);
  $("#accLev").textContent = moved ? fromTo(now.lev, next.lev, (v) => `${v.toFixed(1)}x`) : `${now.lev.toFixed(1)}x`;
  show("#accRoom", now.room != null || (moved && next.room != null));
  $("#accRoom").textContent = moved ? fromTo(now.room, next.room, froom) : froom(now.room);
  const level = (moved ? next : now).level;
  $("#accRoom").classList.toggle("down", level === "danger");
  $("#accRoom").classList.toggle("warn", level === "warn");
  $("#accRoomDt").title = t("Quanto possono muoversi tutte le posizioni cross contro di te prima della liquidazione");
  $("#accLevDt").title = t("Valore delle posizioni diviso il capitale");
  show("#accUpnl", account.positions.length > 0);
  if (now.level) pill.dataset.margin = now.level; else delete pill.dataset.margin;
  renderTicketMargin(now, marginView.ticket ? marginState(account, marginView.ticket) : now);
}

// the same answer inside the ticket, which is where the decision is taken (and on a phone the card is far below)
function renderTicketMargin(now, next) {
  const row = $("#tkAcct"), room = $("#tkRoom");
  const moved = marginView.ticket && Math.abs(next.delta) > 1e-9;
  row.classList.toggle("hidden", !moved);
  room.classList.add("hidden");
  if (!moved) return;
  const short = next.free < 0 && next.delta > 0;
  row.textContent = short ? t("Mancano {x}", { x: fusd(-next.free) }) : fromTo(now.usedPct, next.usedPct, fpctUsed);
  row.className = short || next.usedPct > 100 ? "down" : "";
  // only when it's worth a thought
  if (next.room == null || (next.delta > 0 && !next.level && next.room >= 0.1) || (next.delta <= 0 && !now.level)) return;
  room.classList.remove("hidden");
  room.textContent = fromTo(now.room, next.room, froom);
  room.className = next.level === "danger" ? "down" : next.level === "warn" ? "warn" : "";
}

function setTicketMargin(change) {
  marginView.ticket = change;
  renderMargin();
}

// ================= account / bottom tables =================
function renderAccount() {
  renderNetBadge();
  renderEye();
  renderAccountHead();
  const has = !!account;
  const liveInfo = Live.on && Live.info();
  $("#accEq").textContent = has ? account.total_value.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : "—";
  const upnl = has ? account.positions.reduce((s, p) => s + p.upnl, 0) : null;
  const u = $("#accUpnl");
  u.textContent = has ? fusd(upnl) : "—";
  u.className = has ? cls(upnl) : "";
  const perOrder = info.limits && info.limits.on && info.limits.on.per_order_pct && info.limits.per_order_pct;
  $("#accLimit").classList.toggle("hidden", !perOrder);
  $("#accLimitDt").classList.toggle("hidden", !perOrder);
  $("#accLimit").textContent = perOrder ? `${perOrder}%${has ? " · " + fusd((account.total_value * perOrder) / 100, 0) : ""}` : "—";
  // Paper / Live, in the top bar and, in paper only, on the account card: the whole pill amber in paper and green
  // in live, the dot on the side in use; the two buttons stay, so the mouse never loses them
  const liveAcct = liveInfo ? liveInfo.account_index : info.trading && !Paper.on ? info.account_index : null;
  $("#accSwitch").classList.toggle("hidden", !Paper.on);
  for (const el of $$(".acct-split")) {
    const pb = el.querySelector('[data-acct="paper"]'), lb = el.querySelector('[data-acct="live"]');
    el.classList.toggle("is-paper", Paper.on);
    el.classList.toggle("is-live", !Paper.on && liveAcct != null);
    pb.classList.toggle("active", Paper.on);
    lb.classList.toggle("active", !Paper.on);
    lb.querySelector(".dot").classList.toggle("off", Paper.on || liveAcct == null);
    lb.disabled = paperOnly();
    pb.title = Paper.on ? t("Paper trading: ricomincia o passa al live") : t("Passa al paper trading");
    lb.title = paperOnly() ? t("Il trading reale arriva presto") : liveAcct != null
      ? t("Account #{n}", { n: liveAcct }) + (has ? " · " + fusd(account.total_value, 0) : "") : Paper.on ? t("Passa al live") : t("Collega un'API key");
  }
  const pill = $("#accountPill");
  pill.classList.toggle("muted", !info.trading);
  renderModeMenu();
  if (info.trading && !$("#keyModal").classList.contains("hidden")) renderKeyEquity();
  if (Paper.on && !$("#paperModal").classList.contains("hidden")) renderPaperModal();
  renderPositions();
  renderTicket();
  renderMargin();
  panels.forEach((p) => p.drawLines());
}

// the position's own TP and SL: reduce-only trigger orders that close it, nearest to the price if there
// are several (the managed trailing stop has its own column)
// Is this order the managed stop's own? By its client index: the orders and the server's news of the stop arrive
// at different moments, so while a trailing moves the prices differ, and it showed as a stop of yours for a few
// seconds. By price too, for paper (no client index).
function isManagedStop(o, s, tick) {
  if (!s) return false;
  return (!!s.coi && String(o.client_order_index) === String(s.coi)) || (!!s.stop && Math.abs(o.trigger_price - s.stop) < tick * 1.5);
}
function positionStops(p) {
  const m = byId[p.market_id], s = stops[p.market_id], tick = 10 ** -decimals(m);
  const mark = prices[p.market_id] ? prices[p.market_id].mark : p.entry;
  const out = {};
  for (const o of openOrders[p.market_id] || []) {
    const kind = orderKind(o);
    if ((kind !== "SL" && kind !== "TP") || o.is_ask !== p.size > 0) continue;
    if (kind === "SL" && isManagedStop(o, s, tick)) continue;
    const k = kind.toLowerCase(), cur = out[k];
    out.n = out.n || { tp: 0, sl: 0 };
    out.n[k]++;
    if (!cur || Math.abs(o.trigger_price - mark) < Math.abs(cur.trigger_price - mark)) out[k] = o;
  }
  return out;
}

function sltpCell(p, m) {
  const st = positionStops(p);
  // the nearest order is shown; more of the same kind are counted next to it (they are in Open orders)
  const more = (k) => { const n = st.n ? st.n[k] - 1 : 0; return n > 0 ? `<small class="sltp-more" title="${t("Altri {n} ordini {kind} su questa posizione: li trovi in Ordini aperti", { n, kind: k.toUpperCase() })}">+${n}</small>` : ""; };
  const one = (k) => `<button class="sltp-v ${k}${st[k] ? "" : " none"}" data-psl="${p.market_id}:${k}">${st[k] ? fp(st[k].trigger_price, m) : "—"}</button>${more(k)}`;
  const x = exits[p.market_id];
  const steps = x ? `<small class="tp-step" title="${t("Uscite scalari: livelli eseguiti")}">TP ${x.levels.filter((l) => l.done).length}/${x.levels.length}</small>${runsIcon("auto")}` : "";
  return `${steps}${one("tp")}<span class="sltp-sep">/</span>${one("sl")}`;
}

// TP / SL from the positions table: a small window over the cell with 25 / 50 / 75 / 100% of the initial margin
// (leverage included, as the PnL column counts it), a slider and the price itself; Enter saves, Esc closes,
// Remove (or an empty price) takes the order away
let posEdit = null; // a pair's stop being typed in its row
const sltpPop = { mid: null, k: null, exec: "market", gap: 0 }; // gap: limit minus trigger
// Market or Limit, remembered for TP and SL apart
let sltpExecPref = load("sltpExec", { tp: "market", sl: "market" });
function sltpPos() { return account && sltpPop.mid != null && account.positions.find((x) => x.market_id === sltpPop.mid); }
// what a % of the initial margin means for this position: the price that gives it, and back
function sltpMath(p) {
  const m = byId[p.market_id], lev = p.leverage || (m && m.default_leverage) || 1;
  const dir = (p.size > 0 ? 1 : -1) * (sltpPop.k === "tp" ? 1 : -1);
  return {
    m,
    price: (pct) => +(p.entry * (1 + (dir * pct) / 100 / lev)).toFixed(decimals(m)),
    pct: (price) => ((price / p.entry - 1) * lev * 100) / dir,
  };
}
function openSltpPop(btn) {
  const [mid, k] = btn.dataset.psl.split(":");
  sltpPop.mid = +mid; sltpPop.k = k;
  const p = sltpPos();
  if (!p) return;
  const cur = positionStops(p)[k], m = byId[p.market_id];
  const pop = $("#sltpPop");
  pop.classList.toggle("sl", k === "sl");
  $("#sltpPopTitle").textContent = `${k === "tp" ? "Take profit" : "Stop loss"} · ${m.symbol}`;
  // a TP: +25…+100% of the margin; a SL: −25…−90% (at −100% the position is about at its liquidation)
  $("#sltpChips").innerHTML = (k === "tp" ? [25, 50, 75, 100] : [25, 50, 75, 90]).map((x) => `<button type="button" data-sltppct="${x}">${k === "tp" ? "+" : "−"}${x}%</button>`).join("");
  $("#sltpPrice").value = cur ? cur.trigger_price : "";
  // an existing order keeps its own execution, its limit price too
  sltpPop.exec = cur ? (/limit/i.test(cur.type) ? "limit" : "market") : sltpExecPref[k] || "market";
  sltpPop.gap = cur && sltpPop.exec === "limit" && cur.price ? cur.price - cur.trigger_price : 0;
  $("#sltpLimit").value = cur && sltpPop.exec === "limit" ? cur.price || cur.trigger_price : "";
  sltpExecShow();
  $("#sltpPopRemove").classList.toggle("hidden", !cur);
  $("#sltpPopError").classList.add("hidden");
  sltpFromPrice();
  pop.classList.remove("hidden");
  // above the cell, kept inside the window; centred on what holds both TP and SL (the cell, the chart's tag),
  // so going from one to the other the window doesn't move sideways
  const r = (btn.parentElement || btn).getBoundingClientRect(), w = pop.offsetWidth, h = pop.offsetHeight;
  pop.style.left = Math.max(12, Math.min(r.left + r.width / 2 - w / 2, innerWidth - w - 12)) + "px";
  pop.style.top = Math.max(12, Math.min(r.top - h - 8 < 12 ? r.bottom + 8 : r.top - h - 8, innerHeight - h - 12)) + "px";
}
function closeSltpPop() { $("#sltpPop").classList.add("hidden"); sltpPop.mid = null; }
function sltpExecShow() {
  const lim = sltpPop.exec === "limit";
  $$("#sltpExec button").forEach((b) => b.classList.toggle("active", b.dataset.exec === sltpPop.exec));
  $("#sltpLimitRow").classList.toggle("hidden", !lim);
  $("#sltpPriceLabel").textContent = lim ? "Trigger" : t("Prezzo");
}
// the limit moves with the trigger, keeping the distance the order has or that was typed (none at first)
function sltpLimitFollow() {
  if (sltpPop.exec !== "limit") return;
  const p = sltpPos(), tr = +$("#sltpPrice").value;
  $("#sltpLimit").value = tr > 0 ? +(tr + sltpPop.gap).toFixed(p ? decimals(byId[p.market_id]) : 8) : "";
}
// a % chosen (chip, slider or box): the price from it
function sltpSetPct(pct, fromBox) {
  const p = sltpPos();
  if (!p) return;
  if (!fromBox) $("#sltpPctIn").value = pct ? +pct.toFixed(1) : "";
  $("#sltpPrice").value = pct > 0 ? sltpMath(p).price(pct) : "";
  sltpLimitFollow();
  sltpShow(pct);
}
// a price typed: the % from it (a limit being typed is left as it is)
function sltpFromPrice(follow = true) {
  const p = sltpPos(), price = +$("#sltpPrice").value;
  const pct = p && price > 0 ? sltpMath(p).pct(price) : 0;
  $("#sltpPctIn").value = price > 0 ? +pct.toFixed(1) : "";
  if (follow) sltpLimitFollow();
  sltpShow(pct);
}
function sltpShow(pct) {
  const p = sltpPos();
  if (!p) return;
  const m = byId[p.market_id], k = sltpPop.k, price = +$("#sltpPrice").value;
  const sl = $("#sltpPct");
  sl.value = Math.max(0, Math.min(100, pct || 0));
  sl.style.setProperty("--p", sl.value + "%");
  $$("#sltpChips button").forEach((b) => b.classList.toggle("on", price > 0 && Math.abs(+b.dataset.sltppct - pct) < 0.05));
  const mark = prices[p.market_id] ? prices[p.market_id].mark : p.entry, long = p.size > 0;
  // a TP on the wrong side of the price, or a SL the price has already passed, would trigger at once
  const now = price > 0 && (k === "tp" ? (long ? price <= mark : price >= mark) : (long ? price >= mark : price <= mark));
  const pastLiq = k === "sl" && slPastLiq(p, price);
  const limit = sltpPop.exec === "limit" ? +$("#sltpLimit").value : 0;
  const usd = price > 0 ? ((limit > 0 ? limit : price) - p.entry) * p.size : 0;
  const out = $("#sltpUsd");
  out.textContent = price > 0 ? `${usd >= 0 ? "+" : "−"}${fusd(Math.abs(usd))}` : fusd(0); // no price yet: $0.00, muted
  out.className = "sltp-usd " + (!(price > 0) ? "zero" : usd >= 0 ? "up" : "down");
  // one that would trigger at once can't be saved: Save is off and the slider dims, no warning needed;
  // nor can a SL past the liquidation, which says why
  sltpPop.now = now || pastLiq;
  $("#sltpPopSave").disabled = sltpPop.now;
  $(".sltp-pop .pct-track").classList.toggle("blocked", sltpPop.now);
  $("#sltpInfo").innerHTML = !(price > 0) ? ""
    : (pastLiq ? `<div class="warn">${pastLiqText(p.liq, m)}</div>` : "");
  // the result line and its warnings make it taller: still inside the window
  const pop = $("#sltpPop"), over = pop.getBoundingClientRect().bottom - (innerHeight - 12);
  if (over > 0 && !pop.classList.contains("hidden")) pop.style.top = Math.max(12, parseFloat(pop.style.top) - over) + "px";
}
async function saveSltp(remove) {
  const p = sltpPos();
  if (!p) return closeSltpPop();
  const k = sltpPop.k, cur = positionStops(p)[k], price = remove ? 0 : +$("#sltpPrice").value;
  const lim = sltpPop.exec === "limit", limit = lim ? +$("#sltpLimit").value || price : null;
  const curLim = cur && /limit/i.test(cur.type);
  if (!remove && sltpPop.now) return; // it would trigger at once, or never (Enter too)
  if (!price && !cur) return closeSltpPop();
  if (cur && price && price === cur.trigger_price && lim === curLim && (!lim || limit === cur.price)) return closeSltpPop(); // nothing changed
  const mid = p.market_id;
  $("#sltpPopSave").disabled = true;
  try {
    // a limit one, or a change between market and limit, replaces the order; a market one just moves
    await api("/position_sltp", { method: "POST", body: JSON.stringify({ market_id: mid, kind: k, price: price || null, order_index: cur ? cur.order_index : null,
      limit_price: price && lim ? limit : null, replace: !!(cur && price && (lim || curLim)) }) });
    if (price) { sltpExecPref[k] = sltpPop.exec; store("sltpExec", sltpExecPref); }
    toast(price ? t("{kind} a {price}", { kind: k.toUpperCase(), price: fp(price, byId[mid]) }) : t("{kind} rimosso", { kind: k.toUpperCase() }));
    closeSltpPop();
    await fetchOpenOrders(true).catch(() => {});
    renderPositions();
    // Lighter accepts the cancel at once but applies it a moment later, and can still refuse it then:
    // the old order is looked for again, and a warning says if it's still there
    if (cur) setTimeout(async () => {
      await fetchOpenOrders(true).catch(() => {});
      if ((openOrders[mid] || []).some((o) => String(o.order_index) === String(cur.order_index)))
        toast(t("Lighter non ha annullato il vecchio {kind} a {price}: annullalo da Ordini aperti.", { kind: k.toUpperCase(), price: fp(cur.trigger_price, byId[mid]) }), true);
    }, 5000);
  } catch (err) { $("#sltpPopError").textContent = err.message; $("#sltpPopError").classList.remove("hidden"); }
  $("#sltpPopSave").disabled = !!sltpPop.now;
}
function wireSltpPop() {
  $("#sltpChips").onclick = (e) => { const b = e.target.closest("[data-sltppct]"); if (b) sltpSetPct(+b.dataset.sltppct); };
  $("#sltpPct").oninput = (e) => sltpSetPct(+e.target.value);
  $("#sltpPctIn").oninput = (e) => sltpSetPct(+e.target.value, true);
  $("#sltpPrice").oninput = sltpFromPrice;
  $("#sltpExec").onclick = (e) => {
    const b = e.target.closest("[data-exec]");
    if (!b) return;
    sltpPop.exec = b.dataset.exec;
    sltpPop.gap = 0;
    sltpLimitFollow();
    sltpExecShow();
    sltpFromPrice();
  };
  $("#sltpLimit").oninput = () => {
    const tr = +$("#sltpPrice").value, l = +$("#sltpLimit").value;
    sltpPop.gap = tr > 0 && l > 0 ? l - tr : 0;
    sltpFromPrice(false);
  };
  $("#sltpPopClose").onclick = closeSltpPop;
  $("#sltpPopSave").onclick = () => saveSltp(false);
  $("#sltpPopRemove").onclick = () => saveSltp(true);
  $("#sltpPop").addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); saveSltp(false); } });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") closeSltpPop(); });
  document.addEventListener("mousedown", (e) => { if (!e.target.closest("#sltpPop, [data-psl]")) closeSltpPop(); });
}

// a button pressed in the positions table: the prices redraw the table several times a second, and a button
// swapped between press and release loses its click (a close that asks OK? twice); the redraw waits for it
let posPress = null; // { pending }
function wirePosPress() {
  $("#btab-positions").addEventListener("pointerdown", (e) => { if (e.target.closest("button")) posPress = { pending: false }; });
  const release = () => {
    const p = posPress;
    if (!p) return;
    setTimeout(() => { // after the click that follows the release
      if (posPress !== p) return;
      posPress = null;
      if (p.pending) renderPositions();
    }, 0);
  };
  addEventListener("pointerup", release, true);
  addEventListener("pointercancel", release, true);
}
function renderPositions() {
  if (posEdit) return; // don't rebuild the row under a TP/SL being typed
  if (posPress) { posPress.pending = true; return; }
  const box = $("#btab-positions");
  const list = account ? account.positions : [];
  unfoldOnFirst(list);
  $("#posCount").textContent = (!posHidden && list.length) || ""; // none: no number
  if (posHidden && list.length) { veil(box, t("Nessuna posizione aperta.")); return; }
  if (!list.length) {
    box.innerHTML = `<div class="empty">${info.trading ? t("Nessuna posizione aperta.") : t("Sola lettura: collega un'API key per vedere posizioni e ordini.")}</div>`;
    return;
  }
  const sizeOf = (id) => { const p = list.find((x) => x.market_id === id); return p ? p.size : 0; };
  const live = pairs.filter((x) => sizeOf(x.long_id) > 0 && sizeOf(x.short_id) < 0);
  // how much of each market's position belongs to pairs, shown under its size
  const paired = {};
  for (const x of live) { paired[x.long_id] = (paired[x.long_id] || 0) + x.long_qty; paired[x.short_id] = (paired[x.short_id] || 0) + x.short_qty; }
  // a position wholly inside pairs is shown by them; one partly in pairs stays, with how much is paired
  const whole = (p) => paired[p.market_id] && paired[p.market_id] >= Math.abs(p.size) - 10 ** -(byId[p.market_id] ? byId[p.market_id].size_decimals : 8);
  const rows = [...live.map((x) => pairRow(x)), ...list.filter((p) => !whole(p))];
  box.innerHTML = `<table class="table"><thead><tr><th>${t("Mercato")}</th><th class="r">Size</th><th class="r">${t("Valore")}</th><th class="r" title="${t("Il tuo capitale impegnato: valore all'entrata diviso la leva.")}">${t("Margine")}</th><th class="r">Entry</th><th class="r">Mark</th><th class="r">${t("Liquidazione")}</th><th class="r" title="${t("PnL non realizzato")} · ${t("La percentuale è calcolata sul margine iniziale.")}"><span class="pnl-th">PnL<button type="button" class="pnl-share" data-share-open="positions" title="${t("Condividi PnL card")}" aria-label="${t("Condividi PnL card")}">${SHARE_ICO}</button></span></th><th class="r" title="${t("Funding da quando la posizione è aperta: + incassato, − pagato.")}">Funding</th><th class="r">TP / SL</th><th>${t("Trailing SL")}${runsIcon("trail")}</th><th>${t("Chiudi a mercato")}</th><th>${t("Coppia")}</th></tr></thead><tbody>${
    rows.map((p) => {
      if (typeof p === "string") return p; // a pair's own row
      const m = byId[p.market_id];
      const mark = prices[p.market_id] ? prices[p.market_id].mark : 0;
      // PnL % on the initial margin (entry value / leverage), as Lighter and the ticket show it
      const margin = p.leverage ? (Math.abs(p.size) * p.entry) / p.leverage : 0;
      const pct = margin ? (p.upnl / margin) * 100 : 0;
      return `<tr><td class="mk">${gotoBtn(p.symbol)}${p.leverage ? `<span class="mk-lev">${p.leverage}x</span>` : ""}<small class="${p.size > 0 ? "up" : "down"}">${p.size > 0 ? "Long" : "Short"}${marginTag(p)}</small></td>
        <td class="r ${p.size > 0 ? "up" : "down"}">${fsize(p.size, m)}${paired[p.market_id] ? `<small class="pos-lev">${t("di cui {q} in coppia", { q: fsize(paired[p.market_id], m) })}</small>` : ""}</td><td class="r main">${fusd(p.value)}</td>
        <td class="r">${margin ? fusd(margin) : "—"}</td><td class="r">${fp(p.entry, m)}</td><td class="r main">${fp(mark, m)}</td>
        <td class="r liq" title="${p.cross === false ? t("Isolated: si liquida quando la perdita si mangia il margine di questa posizione.") : t("Cross: si liquida solo quando la perdita si mangia il collaterale di tutto l'account, non solo il margine di questa posizione. Per questo può essere molto lontana.")}">${fp(p.liq, m)}</td><td class="r pnl ${cls(p.upnl)}">${fusd(p.upnl)}<small>${isFinite(pct) ? fpct(pct) : ""}</small></td>
        ${fundCell(p.funding)}
        <td class="r sltp">${sltpCell(p, m)}</td>
        <td>${trailButton(p.market_id, m)}</td>
        <td><span class="qbtn">${[25, 50, 75, 100].map((f) => `<button data-close="${p.market_id}" data-f="${f}"${f === 100 ? ` class="all" data-ck="close:${p.market_id}" title="${t("Chiudi tutto · F")}"` : ` data-ck="close:${p.market_id}:${f}"${f === 50 ? ` title="${t("Chiudi metà · H")}"` : ""}`}>${f === 100 ? "×" : f + "%"}</button>`).join("")}<button class="rev" data-reverse="${p.market_id}" data-ck="reverse:${p.market_id}" data-key="R" title="${t("Reverse: chiude e apre il lato opposto, stessa size · R")}">⇄ Rev<span class="wide-only">erse</span></button></span></td>
        <td class="pair-cell"><button class="pair-add" data-pairfrom="${p.market_id}" title="${t("Fai una coppia con una posizione dal lato opposto")}">+ ${t("Coppia")}</button></td></tr>`;
    }).join("")}</tbody></table>`;
  evenCols(box);
  fitBottomRows();
  markConfirm();
}

// the first position opened with the panel folded opens it on Positions; the arrow folds it again. Only from none
// to some on the same account: not when the page loads with positions, nor when switching between Paper and Live
let posSeen = null; // { acc, n }
function unfoldOnFirst(list) {
  if (!account) return;
  const first = posSeen && posSeen.acc === account.index && !posSeen.n && list.length;
  posSeen = { acc: account.index, n: list.length };
  if (!first || posHidden || !$("#bottom").classList.contains("folded")) return;
  setBottomFold(false);
  switchBottom("positions");
}

// A full table spreads the width it doesn't need in proportion to each column's content, and on the side
// its text isn't aligned to, so a wide column (the close buttons) got a far bigger gap than a narrow one.
// Here the spare width goes evenly between the columns, as space after each one: the gaps stay equal and
// still grow and shrink with the window.
// A table that fits except for the few pixels the horizontal bar takes (its last row's bottom padding)
// would get a vertical bar too: those pixels are hidden instead. Checked whenever a tab is redrawn or resized.
// an empty tab (no positions, no orders…) shrinks the panel to its tabs and that one line, and the charts get the
// rest; it goes back to its own height as soon as the tab has something to show
// the arrow at the end of the bottom tabs folds the panel down to its tab row, so the charts get the room;
// the arrow again, or any tab, opens it
function setBottomFold(on) {
  $("#bottom").classList.toggle("folded", on);
  $("#bottomSplit").classList.toggle("folded", on);
  $("#bottomFold").title = t(on ? "Mostra il pannello" : "Nascondi il pannello");
  store("bottomFold", on);
}
function fitBottomEmpty() {
  const b = $$(".btab").find((x) => !x.classList.contains("hidden"));
  const empty = !!b && b.children.length === 1 && b.firstElementChild.classList.contains("empty");
  $("#bottom").classList.toggle("is-empty", empty);
  $("#bottomSplit").classList.toggle("is-empty", empty);
}
function fitBtabY(b) {
  const over = b.scrollHeight - b.clientHeight;
  b.classList.toggle("fit-y", over > 0 && over <= 10);
}
function wireBtabY() {
  $$(".btab").forEach((b) => {
    new ResizeObserver(() => fitBtabY(b)).observe(b);
    new MutationObserver(() => { fitBtabY(b); fitBottomEmpty(); }).observe(b, { childList: true });
    // a table wider than the panel scrolls sideways with the mouse wheel, unless it has rows to scroll down to
    b.addEventListener("wheel", (e) => {
      if (e.shiftKey || b.scrollWidth <= b.clientWidth || Math.abs(e.deltaX) > Math.abs(e.deltaY)) return; // a sideways swipe scrolls by itself
      if (!b.classList.contains("fit-y") && b.scrollHeight > b.clientHeight) return;
      e.preventDefault();
      b.scrollLeft += e.deltaY;
    }, { passive: false });
  });
}

let evenColsRO = null;
const evenColsMax = {};
const WIDE_SPARE = 12; // the roomier positions layout once every gap still gets this much more
function evenCols(box) {
  if (!evenColsRO) { evenColsRO = new ResizeObserver(() => { evenCols(box); fitBottomRows(); }); evenColsRO.observe(box); }
  const tb = box.querySelector("table");
  if (!tb || !tb.tHead) return;
  const ths = [...tb.tHead.rows[0].cells];
  tb.classList.remove("even", "wide");
  ths.forEach((th) => (th.style.width = ""));
  if (getComputedStyle(tb.tHead).display === "none") return; // the phone's cards have no columns
  // each column's own width, the table as wide as its content
  const measure = () => {
    tb.style.width = "max-content";
    const w = ths.map((th) => th.getBoundingClientRect().width);
    tb.style.width = "";
    return w;
  };
  const room = (w) => box.clientWidth - w.reduce((a, b) => a + b, 0) - 1;
  // with room to spare, the roomier layout: side and margin on the market's line, PnL $ and % on one line,
  // Reverse in full and the shortcut keys on their buttons
  // a column keeps the widest it has been (in each layout), so opening or closing a position, or a price
  // with one more digit, doesn't nudge the titles after it; unless that would no longer fit
  const keep = (w, mode) => {
    const k = (evenColsMax[mode] ||= []);
    if (k.length !== w.length) k.length = 0;
    const kept = w.map((x, i) => Math.max(x, k[i] || 0));
    if (room(kept) < 0) { w.forEach((x, i) => (k[i] = x)); return w; }
    kept.forEach((x, i) => (k[i] = x));
    return kept;
  };
  tb.classList.add("wide");
  let nat = measure();
  if (room(nat) < WIDE_SPARE * (ths.length - 1)) { tb.classList.remove("wide"); nat = keep(measure(), "compact"); }
  else nat = keep(nat, "wide");
  const extra = room(nat);
  if (extra <= 0 || ths.length < 2) return;
  // widths here include the padding (border-box), and the even space is padding too: the columns add up to the
  // whole table, or the browser would share what's missing in proportion and the gaps would differ
  const even = extra / (ths.length - 1);
  ths.forEach((th, i) => (th.style.width = `${nat[i] + (i < ths.length - 1 ? even : 0)}px`));
  tb.style.setProperty("--even", `${even}px`);
  tb.classList.add("even");
}

// Cross or isolated next to the side: with cross, all the account's collateral backs the position, so
// its liquidation price can be far away; easy to misread as an isolated trade
function marginTag(p) {
  if (p.cross === undefined || p.cross === null) return "";
  return p.cross === false
    ? `<span class="mode-tag iso" title="${t("Isolated: si liquida quando la perdita si mangia il margine di questa posizione.")}">${t("Isolated")}</span>`
    : `<span class="mode-tag" title="${t("Cross: si liquida solo quando la perdita si mangia il collaterale di tutto l'account, non solo il margine di questa posizione. Per questo può essere molto lontana.")}">${t("Cross")}</span>`;
}

// ---------- pairs: a long and a short position that go together ----------
let pairs = [];
const pairPrice = (m) => { const q = prices[m.id]; return q ? q.mark || q.last : null; };

// The pair's own row and its two legs: each leg is the pair's quantity at the pair's entry price (the
// market's whole position can be bigger), so PnL, value and margin are the pair's alone. Funding per hour
// for the two together: the long pays a positive rate, the short receives it.
function pairRow(x) {
  const ml = byId[x.long_id], ms = byId[x.short_id];
  if (!ml || !ms) return "";
  const lev = (m) => { const s = account && account.settings && account.settings[m.id]; return (s && s.leverage) || m.default_leverage || 1; };
  const pl = pairPrice(ml), ps = pairPrice(ms);
  const legs = [[ml, x.long_qty, x.long_entry, pl, 1], [ms, x.short_qty, x.short_entry, ps, -1]].map(([m, qty, entry, mark, side]) =>
    ({ m, qty, entry, mark, side, value: qty * (mark || entry), margin: qty * entry / lev(m), upnl: mark ? (mark - entry) * qty * side : 0 }));
  const sum = (k) => legs[0][k] + legs[1][k];
  const margin = sum("margin"), upnl = sum("upnl"), pct = margin ? (upnl / margin) * 100 : 0;
  const entry = x.long_entry / x.short_entry, now = pl && ps ? pl / ps : null;
  const fmt = (r) => (r ? fp(r, { price_decimals: ratioDecimals(r) }) : "—");
  const fl = prices[ml.id] ? prices[ml.id].funding : 0, fs = prices[ms.id] ? prices[ms.id].funding : 0;
  const fundH = (-legs[0].value * fl + legs[1].value * fs) / 100;
  const sym = `${ml.symbol}/${ms.symbol}`;
  // a pair has no liquidation price of its own: each leg's position has one; the row shows the nearer
  const liqOf = (m) => { const p = account && account.positions.find((x) => x.market_id === m.id); return p && p.liq ? p.liq : null; };
  const gap = (g) => { const l = liqOf(g.m); return l && g.mark ? { m: g.m, pct: Math.abs(g.mark - l) / g.mark * 100 } : null; };
  const near = legs.map(gap).filter(Boolean).sort((a, b) => a.pct - b.pct)[0];
  // each leg's share of its position's funding, by the quantity the pair holds
  for (const g of legs) {
    const p = account && account.positions.find((x) => x.market_id === g.m.id);
    g.funding = p && p.funding != null && p.size ? p.funding * Math.min(1, g.qty / Math.abs(p.size)) : null;
  }
  const pairFund = legs[0].funding == null && legs[1].funding == null ? null : (legs[0].funding || 0) + (legs[1].funding || 0);
  const legRow = (g) => `<tr class="leg"><td class="mk">${esc(g.m.symbol)}<small class="${g.side > 0 ? "up" : "down"}">${g.side > 0 ? "Long" : "Short"}</small></td>
    <td class="r ${g.side > 0 ? "up" : "down"}">${fsize(g.qty, g.m)}</td><td class="r">${fusd(g.value)}</td><td class="r">${fusd(g.margin)}</td>
    <td class="r">${fp(g.entry, g.m)}</td><td class="r">${fp(g.mark, g.m)}</td><td class="r liq">${fp(liqOf(g.m), g.m)}</td><td class="r pnl ${cls(g.upnl)}">${fusd(g.upnl)}</td>${fundCell(g.funding)}<td></td><td></td><td></td><td></td></tr>`;
  // with a browser key and no automations nobody watches the ratio with the page closed: the cell says so on a click
  const stop = (k) => autoBlocked() ? `<button class="sltp-v ${k} none na" data-pstopna title="${t("SL/TP sul rapporto: con la chiave nel browser servono le automazioni")}">—</button>`
    : `<button class="sltp-v ${k}${x[k] ? "" : " none"}" data-pstop="${x.id}:${k}" title="${t(k === "tp" ? "Take-profit della coppia sul rapporto" : "Stop-loss della coppia sul rapporto")}">${x[k] ? fmt(x[k]) : "—"}</button>`;
  return `<tr class="pair-row"><td class="mk">${gotoBtn(sym)}<small class="up">${t("Coppia")}</small></td>
    <td class="r"><span class="up">L ${esc(ml.symbol)}</span> / <span class="down">S ${esc(ms.symbol)}</span></td>
    <td class="r main">${fusd(sum("value"))}<small class="pos-lev" title="${t("Funding all'ora delle due gambe insieme")}">funding ${fsmall(fundH)}/h</small></td>
    <td class="r">${margin ? fusd(margin) : "—"}</td><td class="r" title="${t("Rapporto all'entrata")}">${fmt(entry)}</td><td class="r main" title="${t("Rapporto attuale")}">${fmt(now)}</td>
    <td class="r liq" title="${t("La liquidazione più vicina fra le due gambe")}">${near ? `<span class="${near.pct < BADGE_LIQ ? "down" : ""}">${near.pct > 100 ? "> 100%" : near.pct.toFixed(1) + "%"}</span><small class="pos-lev">${esc(near.m.symbol)}</small>` : "—"}</td>
    <td class="r pnl ${cls(upnl)}">${fusd(upnl)}<small>${isFinite(pct) ? fpct(pct) : ""}</small></td>
    ${fundCell(pairFund)}
    <td class="r sltp">${stop("tp")}<span class="sltp-sep">/</span>${stop("sl")}</td><td></td>
    <td><span class="qbtn">${[50, 100].map((f) => `<button data-pclose="${x.id}" data-f="${f}" class="${f === 100 ? "all" : ""}" data-ck="pclose:${x.id}${f === 100 ? "" : ":" + f}"${f === 100 ? ` title="${t("Chiudi la coppia")}"` : ""}>${f === 100 ? "×" : f + "%"}</button>`).join("")}<button class="unpair" data-unpair="${x.id}" title="${t("Separa: le due posizioni restano aperte, non più come coppia")}">${t("Separa")}</button></span></td><td></td></tr>`
    + legs.map(legRow).join("");
}

// "+ Pair" on a position: the positions on the other side it can pair with (a pair is one long and one
// short), each with what it still has outside other pairs; or, with none, a spread to open from its chart
function openPairGroup(anchor, mid) {
  const list = account ? account.positions : [], me = list.find((p) => p.market_id === mid);
  if (!me) return;
  const taken = {};
  for (const x of pairs) { taken[x.long_id] = (taken[x.long_id] || 0) + x.long_qty; taken[x.short_id] = (taken[x.short_id] || 0) + x.short_qty; }
  const free = (p) => Math.abs(p.size) - (taken[p.market_id] || 0) > 10 ** -((byId[p.market_id] || {}).size_decimals || 8);
  const others = free(me) ? list.filter((p) => Math.sign(p.size) === -Math.sign(me.size) && free(p)) : [];
  const pop = $("#pairGroupPop"), long = me.size > 0;
  const label = (o) => (long ? [me, o] : [o, me]);
  pop.innerHTML = `<div class="caps muted">${t("Coppia con {sym} {side}", { sym: esc(me.symbol), side: long ? "Long" : "Short" })}</div>` + (others.length
    ? others.map((o) => { const [l, s] = label(o); return `<button data-group="${l.market_id}:${s.market_id}"><span class="up">Long ${esc(l.symbol)}</span> / <span class="down">Short ${esc(s.symbol)}</span></button>`; }).join("")
    : `<p class="hint">${free(me) ? t("Una coppia è un long e uno short: non hai posizioni {side} da abbinare.", { side: long ? "short" : "long" }) : t("{sym} è già tutta in coppia.", { sym: esc(me.symbol) })}</p>`)
    + `<button class="pair-spread" data-spreadfrom="${esc(me.symbol)}">÷ ${t("Apri uno spread {sym}/…", { sym: esc(me.symbol) })}</button>`;
  pop.classList.remove("hidden");
  const r = anchor.getBoundingClientRect();
  pop.style.left = Math.min(r.left, innerWidth - pop.offsetWidth - 12) + "px";
  pop.style.top = (r.bottom + 6 + pop.offsetHeight > innerHeight ? r.top - pop.offsetHeight - 6 : r.bottom + 6) + "px";
}

// money too small for cents: "<$0.01" with its sign instead of "$0.00"
// the positions' Funding column: under a cent it says nothing worth the room
const fundCell = (v) => (Math.abs(v || 0) < 0.01 ? `<td class="r">—</td>` : `<td class="r ${cls(v)}">${fsigned(v)}</td>`);
const fsmall = (v) => (!v ? "$0" : Math.abs(v) < 0.01 ? `${v < 0 ? "−" : "+"}<$0.01` : fsigned(v));

// SL/TP of a pair on its ratio: typed in the row, dragged on the spread chart or set from its right-click menu
async function setPairStop(id, k, value) {
  const x = pairs.find((p) => p.id === id);
  if (!x) return;
  const body = { sl: x.sl || null, tp: x.tp || null, [k]: value || null };
  try {
    const res = await api(`/pairs/${encodeURIComponent(id)}/stops`, { method: "PUT", body: JSON.stringify(body) });
    pairs = res.pairs;
    toast(value ? t("{kind} della coppia a {r}", { kind: k.toUpperCase(), r: +(+value).toPrecision(6) }) + (res.armed ? "" : " · " + t("parte quando attivi Auto"))
      : t("{kind} della coppia rimosso", { kind: k.toUpperCase() }));
  } catch (err) { toast(err.message, true); }
  renderPositions();
  panels.forEach((p) => p.drawLines());
}

function editPairStop(btn) {
  const [id, k] = btn.dataset.pstop.split(":");
  const x = pairs.find((p) => p.id === id);
  if (!x) return;
  posEdit = { pair: id, k };
  const input = document.createElement("input");
  input.className = "sltp-in " + k;
  input.inputMode = "decimal";
  input.autocomplete = "off";
  input.placeholder = k.toUpperCase();
  input.value = x[k] || "";
  btn.replaceWith(input);
  input.focus();
  input.select();
  const end = () => { posEdit = null; renderPositions(); };
  input.onkeydown = async (e) => {
    if (e.key === "Escape") return end();
    if (e.key !== "Enter") return;
    const v = +input.value.trim();
    input.onblur = null;
    posEdit = null;
    if ((!v && !x[k]) || v === x[k]) return end();
    await setPairStop(id, k, v || null);
  };
  input.onblur = end;
}

async function loadPairs() {
  if (!info.trading) { pairs = []; return; }
  const list = await api("/pairs").catch(() => null);
  if (list && JSON.stringify(list) !== JSON.stringify(pairs)) { pairs = list; renderPositions(); }
}

async function closePair(id, f) {
  const ck = f === 100 ? `pclose:${id}` : `pclose:${id}:${f}`;
  const x = pairs.find((p) => String(p.id) === String(id));
  return runPosBusy(ck, x ? [x.long_id, x.short_id] : [], async () => {
    let ok = false;
    try {
      await api(`/pairs/${encodeURIComponent(id)}/close?fraction=${f / 100}`, { method: "POST" });
      toast(t("Chiusura {f}% della coppia: ordini accettati", { f }), "ok");
      ok = true;
    } catch (err) { toast(err.message, true); }
    loadOrders(true);
    return ok;
  });
}

// the number on the Open orders tab: the rows it lists, no number when there are none
function renderOrdCount() {
  $("#ordCount").textContent = Object.values(openOrders).flat().filter((o) => !(posHidden && o.reduce_only)).length || "";
}

// open orders on the markets in use (positions + charts); fresh skips the server's few-second cache
async function fetchOpenOrders(fresh = false) {
  if (!info.trading) { openOrders = {}; renderOrdCount(); panels.forEach((p) => p.drawLines()); return []; }
  const ids = new Set([...(account ? account.positions.map((p) => p.market_id) : []), ...panelCfg.map((c) => bySymbol[c.symbol] && bySymbol[c.symbol].id)].filter((x) => x !== undefined));
  const list = await api(`/open_orders?market_ids=${[...ids].join(",")}${fresh ? "&fresh=1" : ""}`);
  openOrders = {};
  for (const o of list) (openOrders[o.market_id] ||= []).push(o);
  renderOrdCount();
  renderTicketMode();
  panels.forEach((p) => { p.drawLines(); p.loadFills(fresh); });
  await loadPairs();
  panels.forEach((p) => p.pair && p.drawLines());
  renderPositions();
  return list;
}

async function loadOrders(fresh = false) {
  const box = $("#btab-orders");
  if (!info.trading) { box.innerHTML = `<div class="empty">${t("Sola lettura.")}</div>`; fetchOpenOrders(); return; }
  const all = await fetchOpenOrders(fresh).catch((e) => { box.innerHTML = `<div class="empty">${esc(e.message)}</div>`; return null; });
  if (!all) return;
  const orders = posHidden ? all.filter((o) => !o.reduce_only) : all; // a position's SL, TP… go with it
  if (!orders.length && all.length) return veil(box, t("Nessun ordine aperto sui mercati in uso."));
  if (!orders.length) { box.innerHTML = `<div class="empty">${t("Nessun ordine aperto sui mercati in uso.")}</div>`; return; }
  box.innerHTML = `<table class="table"><thead><tr><th>${t("Mercato")}</th><th>${t("Tipo")}</th><th>${t("Lato")}</th><th class="r">${t("Prezzo")}</th><th class="r">Trigger</th><th class="r">${t("Size residua")}</th><th>Reduce only</th><th></th></tr></thead><tbody>${
    orders.map((o) => {
      const m = byId[o.market_id];
      return `<tr><td class="mk">${gotoBtn(o.symbol)}</td><td>${workingOf(o) ? `${orderKind(o)} · ${+workingOf(o).filled}/${+workingOf(o).qty}${runsIcon("auto")}` : esc(o.type)}</td><td class="${o.is_ask ? "down" : "up"}">${o.is_ask ? "Sell" : "Buy"}</td>
        <td class="r">${fp(o.price, m)}</td><td class="r">${o.trigger_price ? fp(o.trigger_price, m) : "—"}</td><td class="r">${fsize(o.remaining, m)}</td>
        <td>${o.reduce_only ? t("sì") : "—"}</td><td class="r"><button class="xbtn" data-cancel="${o.market_id}:${o.order_index}" data-ck="cancel:${o.market_id}:${o.order_index}">${t("Annulla")}</button></td></tr>`;
    }).join("")}</tbody></table>`;
}

async function loadTrades() {
  const box = $("#btab-trades");
  if (!info.trading) { box.innerHTML = `<div class="empty">${t("Sola lettura.")}</div>`; return; }
  const trades = await api("/trades").catch((e) => { box.innerHTML = `<div class="empty">${esc(e.message)}</div>`; return null; });
  if (!trades) return;
  if (!trades.length) { box.innerHTML = `<div class="empty">${t("Nessun trade recente.")}</div>`; return; }
  loadTrades.last = trades;
  renderTrades();
}

// the account's latest 100 funding payments for the charts' Funding panes, one read for all of them every 5 minutes
// (with the key in the browser it comes from the visitor's IP)
// the newest 100 are read again every 5 minutes; older pages once, as far back as a chart starts (10 more at a time,
// 3,000 payments at most). One read at a time, so several charts don't read the same page twice.
let fundPay = { mode: null, at: 0, rows: new Map(), next: undefined }, fundLock = Promise.resolve();
function fundingPayments(since) {
  const run = fundLock.then(async () => {
    const mode = Live.on ? "live" : Paper.on ? "paper" : "server";
    if (fundPay.mode !== mode) fundPay = { mode, at: 0, rows: new Map(), next: undefined };
    const add = (r) => { for (const x of r.rows) fundPay.rows.set(`${x.market_id}:${x.ts}`, x); };
    const oldest = () => Math.min(...[...fundPay.rows.values()].map((x) => x.ts), Infinity);
    try {
      if (Date.now() - fundPay.at > 300000) {
        const r = await api("/funding_history");
        add(r);
        if (fundPay.next === undefined) fundPay.next = r.next;
        fundPay.at = Date.now();
      }
      for (let i = 0; i < 10 && fundPay.next && fundPay.rows.size < 3000 && oldest() > since * 1000; i++) {
        const r = await api(`/funding_history?cursor=${encodeURIComponent(fundPay.next)}`);
        add(r);
        fundPay.next = r.next;
      }
    } catch {} // what was read so far
    // oldest: before it nothing was read (null when every payment was)
    return { rows: [...fundPay.rows.values()], oldest: fundPay.next ? oldest() / 1000 : null };
  });
  fundLock = run.catch(() => {});
  return run;
}

// what the positions paid (−) or received (+) at each hourly funding: a total per market on top, then the payments
let fundPaid = { rows: [], next: null }; // 100 payments, and 100 more at each click on the button under them
async function loadFundingPaid(more = false) {
  const box = $("#btab-funding");
  if (!info.trading) { box.innerHTML = `<div class="empty">${t("Sola lettura.")}</div>`; return; }
  const page = await api("/funding_history" + (more ? `?cursor=${encodeURIComponent(fundPaid.next)}` : ""))
    .catch((e) => { if (more) toast(e.message, true); else box.innerHTML = `<div class="empty">${esc(e.message)}</div>`; return null; });
  if (!page) return;
  fundPaid = { rows: more ? [...fundPaid.rows, ...page.rows] : page.rows, next: page.next };
  const all = fundPaid.rows, older = page.next ? `<button type="button" class="ghost btab-more" data-fund-more>${t("Carica i 100 precedenti")}</button>` : "";
  // a market that hasn't paid or received a cent in all is left out
  const moved = {};
  for (const r of all) moved[r.symbol] = (moved[r.symbol] || 0) + Math.abs(r.change);
  const rows = all.filter((r) => moved[r.symbol] >= 0.01);
  if (all.length && !rows.length) { box.innerHTML = `<div class="empty">${t("Meno di un centesimo di funding finora.")}</div>${older}`; return; }
  if (!rows.length) { box.innerHTML = `<div class="empty">${t("Nessun pagamento di funding: arriva ogni ora sulle posizioni aperte.")}</div>`; return; }
  const time = (ts) => new Date(ts).toLocaleString(LOCALE, { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
  const per = {};
  for (const r of rows) per[r.symbol] = (per[r.symbol] || 0) + r.change;
  const total = rows.reduce((s, r) => s + r.change, 0);
  const since = time(rows[rows.length - 1].ts);
  const cent = (x) => Math.abs(x[1] || 0) >= 0.01, chip = ([sym, v]) => `<span>${esc(sym)} <b class="${cls(v)}">${fsigned(v)}</b></span>`;
  const several = Object.entries(per).filter(cent).sort((x, y) => x[1] - y[1]);
  // each open position's own total, which Lighter sends with it: the payments listed may not go back that far
  const open = shown().map((p) => [p.symbol, p.funding]).filter(cent);
  box.innerHTML = `<div class="btab-bar"><span class="muted">${rows.length === 1 ? t("1 pagamento dal {t}", { t: since }) : t("{n} pagamenti dal {t}", { n: rows.length, t: since })} · ${t("totale")} <b class="${cls(total)}">${fsigned(total)}</b></span>${
      several.length > 1 ? `<span class="fund-per">${several.map(chip).join("")}</span>` : ""}
    ${open.length ? `<span class="fund-per open"><span class="muted">${t("Da quando è aperta")}</span>${open.map(chip).join("")}</span>` : ""}</div>
    <table class="table"><thead><tr><th>${t("Ora")}</th><th>${t("Mercato")}</th><th>${t("Lato")}</th><th class="r">Size</th><th class="r" title="${t("Tasso dell'ora: positivo quando i long pagano gli short")}">${t("Tasso")}</th><th class="r">${t("Pagato / ricevuto")}</th></tr></thead><tbody>${
    rows.map((r) => {
      const m = byId[r.market_id];
      return `<tr><td>${time(r.ts)}${r.hours > 1 ? ` <span class="fills">× ${r.hours}h</span>` : ""}</td><td class="mk">${gotoBtn(r.symbol)}</td>
        <td class="${r.side === "long" ? "up" : "down"}">${r.side === "long" ? "Long" : "Short"}</td><td class="r">${m ? fsize(r.size, m) : r.size}</td>
        <td class="r">${fpctf(r.rate)}</td><td class="r ${cls(r.change)}">${fsigned(r.change)}</td></tr>`;
    }).join("")}</tbody></table>${older}`;
}

// a market's name in the bottom tables: a click brings up its chart, the one already showing it if any
const gotoBtn = (sym) => `<button class="goto" data-goto="${esc(sym)}" title="${t("Apri il grafico di {sym}", { sym: esc(sym) })}">${esc(sym)}</button>`;

function goToMarket(sym) {
  if (!bySymbol[sym] && !pairOf(sym)) return;
  const shown = panels.find((p) => panelCfg[p.idx].symbol === sym);
  if (shown) setActive(shown.idx);
  else setSymbol(sym);
}

// fills of the same order merged into one row: total size, average price, summed value and PnL
function aggregateTrades(fills) {
  const byOrder = new Map();
  for (const f of fills) {
    const closed = f.pnl == null ? 0 : f.closed ?? f.size; // paper fills from before `closed` was kept have no such field
    const key = `${f.market_id}:${f.side}:${f.order_id ?? f.ts}`;
    const g = byOrder.get(key);
    if (!g) { byOrder.set(key, { ...f, closed, closed_usd: closed * f.price, fills: 1, first: f.ts, roles: new Set([f.role]) }); continue; }
    g.fills += 1;
    g.size += f.size;
    g.usd += f.usd;
    g.pnl += f.pnl;
    g.closed += closed;
    g.closed_usd += closed * f.price;
    g.fee = (g.fee || 0) + (f.fee || 0);
    g.ts = Math.max(g.ts, f.ts);
    g.first = Math.min(g.first, f.ts);
    g.roles.add(f.role);
  }
  return [...byOrder.values()].map((g) => ({ ...g, price: g.size ? g.usd / g.size : g.price, role: g.roles.size > 1 ? "maker + taker" : g.role }));
}

function renderTrades() {
  const box = $("#btab-trades"), fills = loadTrades.last;
  if (!fills) return;
  const split = load("tradesSplit", false);
  const rows = split ? fills : aggregateTrades(fills);
  const time = (ts) => new Date(ts).toLocaleString(LOCALE, { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" });
  renderTrades.rows = rows;
  const hasPnl = rows.some((r) => r.pnl);
  box.innerHTML = `<div class="btab-bar"><span class="muted">${split ? t("{n} fill", { n: fills.length }) : t("{n} ordini da {f} fill", { n: rows.length, f: fills.length })}</span>
    <div class="seg" id="tradesMode"><button data-split="0" class="${split ? "" : "active"}">${t("Aggregati")}</button><button data-split="1" class="${split ? "active" : ""}">${t("Fill singoli")}</button></div></div>
    <table class="table"><thead><tr><th>${t("Ora")}</th><th>${t("Mercato")}</th><th>${t("Lato")}</th><th class="r">Size</th><th class="r">${split ? t("Prezzo") : t("Prezzo medio")}</th><th class="r">${t("Valore")}</th><th>${t("Ruolo")}</th><th class="r" title="${t("Calcolato da LighterDeck dal prezzo medio di entrata: commissioni e funding esclusi. — per i fill che aprono o aumentano la posizione.")}"><span class="pnl-th">${t("PnL realizzato")}${hasPnl ? `<button type="button" class="pnl-share" data-share-open="trades" title="${t("Condividi PnL card")}" aria-label="${t("Condividi PnL card")}">${SHARE_ICO}</button>` : ""}</span></th></tr></thead><tbody>${
    rows.map((r) => {
      const m = byId[r.market_id];
      const count = !split && r.fills > 1 ? `<span class="fills" title="${t("Primo fill: {t}", { t: time(r.first) })}">${t("{n} fill", { n: r.fills })}</span>` : "";
      return `<tr><td>${time(r.ts)}</td>
        <td class="mk">${gotoBtn(r.symbol)}${count}</td><td class="${r.side === "buy" ? "up" : "down"}">${r.side === "buy" ? "Buy" : "Sell"}</td>
        <td class="r main">${fsize(r.size, m)}</td><td class="r">${fp(r.price, m)}</td><td class="r main">${fusd(r.usd)}</td><td>${r.role}</td>
        <td class="r ${r.pnl ? cls(r.pnl) : ""}">${r.pnl ? fusd(r.pnl) : "—"}</td></tr>`;
    }).join("")}</tbody></table>`;
  $("#tradesMode").onclick = (e) => {
    const b = e.target.closest("[data-split]");
    if (b) { store("tradesSplit", b.dataset.split === "1"); renderTrades(); }
  };
}

// ================= calendar =================
// Which events move a market: its own kind of asset (oil reports for WTI) and the currencies it is
// priced in (EUR and USD for EURUSD, USD for everything quoted in dollars).
const MARKET_ASSETS = { WTI: ["oil"], BRENTOIL: ["oil"], NATGAS: ["natgas"],
  // China's data (NBS): its companies and copper (keep in step with MARKET_ASSETS in backend/econ.py)
  ...Object.fromEntries(["BABA", "TENCENT", "XIAOMI", "BYD", "SMIC", "ZHIPU", "MINIMAX", "UNITREE", "CXMT", "POPMART", "XCU"].map((s) => [s, ["china"]])),
  // South Korea's data: its stocks, the EWY ETF and the won
  ...Object.fromEntries(["SAMSUNGUSD", "SKHYNIXUSD", "HYUNDAIUSD", "SKHY", "EWY", "USDKRW"].map((s) => [s, ["korea"]])) };
const CURRENCIES = ["USD", "EUR", "GBP", "JPY", "CHF", "CAD", "AUD", "NZD", "CNY", "HKD", "KRW"];
// stocks: their own earnings; ETF and index markets: the earnings of the largest US companies
function marketFocus(sym) {
  const fx = sym.length === 6 && CURRENCIES.includes(sym.slice(0, 3)) && CURRENCIES.includes(sym.slice(3));
  const cats = (bySymbol[sym] && bySymbol[sym].categories) || [];
  const assets = [`sym:${sym}`, ...(MARKET_ASSETS[sym] || []), ...(cats.includes("STOCK") ? [`stock:${sym}`] : []), ...(cats.includes("ETF") ? ["index"] : [])];
  return { assets, ccy: fx ? [sym.slice(0, 3), sym.slice(3)] : ["USD"] };
}
const eventFor = (e, sym) => {
  const f = marketFocus(sym);
  return e.assets && e.assets.length ? e.assets.some((a) => f.assets.includes(a)) : f.ccy.includes(e.country);
};
// a weekly oil report is "Low" for the dollar but high-impact for the oil markets it is about;
// earnings are high for the stock itself, high or medium for the indices depending on the company's size
const IMPACT_RANK = { Low: 0, Medium: 1, High: 2 };
function impactFor(e, sym) {
  const mine = e.assets && sym ? e.assets.filter((a) => marketFocus(sym).assets.includes(a)) : [];
  // a small economy's top release: high for its own currency pairs, medium elsewhere (backend/econ.py rate())
  if (!mine.length) return (e.impact_ccy && sym && marketFocus(sym).ccy.includes(e.country)) ? e.impact_ccy : e.impact;
  return mine.map((a) => (e.impact_by && e.impact_by[a]) || "High").sort((a, b) => IMPACT_RANK[b] - IMPACT_RANK[a])[0];
}
// earnings come with the session only ("before the open"): the time shown is the usual one
const WHEN = { "before the open": "prima dell'apertura", "after the close": "dopo la chiusura", "time not given": "orario non comunicato" };
// "USD · CPI m/m" for a country's release, the title alone for crypto and your own events
const evLabel = (e) => `${e.country ? esc(e.country) + " · " : ""}${esc(e.title)}${e.source && e.source !== "ff" ? `<span class="src">${esc(SOURCES[e.source] ? t(SOURCES[e.source]) : e.source)}</span>` : ""}`;
const SOURCES = { custom: "tuo" };
const eventTime = (e, d) => (e.when === "time not given" ? "—" : (e.approx ? "≈ " : "") + d.toLocaleTimeString(LOCALE, { hour: "2-digit", minute: "2-digit" }));
// what a share pays and when; the ex-dividend day is the event itself
const dividendDetail = (e) => t("{a} per azione o quota", { a: "$" + e.amount.toLocaleString(LOCALE, { minimumFractionDigits: 2, maximumFractionDigits: 6 }) })
  + (e.pays ? " · " + t("pagamento {d}", { d: new Date(e.pays + "T12:00:00").toLocaleDateString(LOCALE, { day: "numeric", month: "short" }) }) : "")
  + (e.unusual ? " · " + t("molto più alto del solito") : "");
const eventDetail = (e) => (e.source === "custom" ? esc((e.markets || []).join(", "))
  : e.source === "Deribit" ? t("scadenza opzioni BTC ed ETH")
  : e.source === "Alpha Vantage" ? dividendDetail(e)
  : e.source === "Nasdaq"
  ? `${t(WHEN[e.when] || e.when)} · ${t("stima EPS {f} · anno scorso {p}", { f: esc(e.forecast || "—"), p: esc(e.previous || "—") })}`
  : e.forecast || e.previous ? t("prev. {f} · prec. {p}", { f: esc(e.forecast || "—"), p: esc(e.previous || "—") }) : "");

// Real sessions come from exchange_hours.json (holidays, half-days, lunch breaks; made by
// tools/make_exchange_hours.py); past its last date the plain weekday hours below are used.
const SESSIONS = [
  { name: "Stati Uniti", ex: "NYSE", code: "XNYS", ccy: "USD", tz: "America/New_York", open: [9, 30], close: [16, 0] },
  { name: "Regno Unito", ex: "LSE", code: "XLON", ccy: "GBP", tz: "Europe/London", open: [8, 0], close: [16, 30] },
  { name: "Germania", ex: "Xetra", code: "XETR", ccy: "EUR", tz: "Europe/Berlin", open: [9, 0], close: [17, 30] },
  { name: "Giappone", ex: "TSE", code: "XTKS", ccy: "JPY", tz: "Asia/Tokyo", open: [9, 0], close: [15, 30], lunch: [[11, 30], [12, 30]] },
  { name: "Cina", ex: "SSE Shanghai", code: "XSHG", ccy: "CNY", tz: "Asia/Shanghai", open: [9, 30], close: [15, 0], lunch: [[11, 30], [13, 0]] },
  { name: "Hong Kong", ex: "HKEX", code: "XHKG", ccy: "HKD", tz: "Asia/Hong_Kong", open: [9, 30], close: [16, 0], lunch: [[12, 0], [13, 0]] },
  { name: "Corea del Sud", ex: "KRX", code: "XKRX", ccy: "KRW", tz: "Asia/Seoul", open: [9, 0], close: [15, 30] },
  // the Calendar page only: the trade sidebar keeps the exchanges behind Lighter's markets
  { name: "Australia", ex: "ASX", code: "XASX", ccy: "AUD", tz: "Australia/Sydney", open: [10, 0], close: [16, 0], calOnly: true },
];
let exchangeHours = null;
fetch("exchange_hours.json?v=6").then((r) => r.json()).then((d) => { exchangeHours = d.exchanges; renderSessions(); }).catch(() => {});

function zoned(ts, tz) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", weekday: "short" })
    .formatToParts(new Date(ts)).map((p) => [p.type, p.value]));
  return { y: +parts.year, mo: +parts.month, d: +parts.day, h: +parts.hour, mi: +parts.minute, s: +parts.second, wd: parts.weekday };
}
// UTC ms of a wall-clock time in tz
function wallToUtc(y, mo, d, h, mi, tz) {
  let guess = Date.UTC(y, mo - 1, d, h, mi);
  for (let i = 0; i < 2; i++) {
    const z = zoned(guess, tz);
    const asUtc = Date.UTC(z.y, z.mo - 1, z.d, z.h, z.mi, z.s);
    guess += Date.UTC(y, mo - 1, d, h, mi) - asUtc;
  }
  return guess;
}

// state: "open" (until the lunch break or the close), "lunch" (until trading resumes) or "closed"
// (until the next open; holiday when the exchange is shut on a weekday)
function sessionStatus(s, now) {
  const data = exchangeHours && exchangeHours[s.code];
  let days;
  if (data && now / 1000 < data.until) days = data.sessions.map((x) => x.map((v) => v * 1000));
  else { // plain weekday hours
    days = [];
    for (let dayOff = -1; dayOff < 8; dayOff++) {
      const z = zoned(now + dayOff * 86400000, s.tz);
      if (z.wd === "Sat" || z.wd === "Sun") continue;
      const at = (hm) => wallToUtc(z.y, z.mo, z.d, hm[0], hm[1], s.tz);
      days.push([at(s.open), at(s.close), ...(s.lunch ? [at(s.lunch[0]), at(s.lunch[1])] : [])]);
    }
  }
  for (const [open, close, bs, be] of days) {
    if (now >= close) continue;
    if (now < open) {
      const today = zoned(now, s.tz), next = zoned(open, s.tz);
      const weekday = today.wd !== "Sat" && today.wd !== "Sun";
      const holiday = weekday && (today.y !== next.y || today.mo !== next.mo || today.d !== next.d)
        && !days.some(([o]) => { const z = zoned(o, s.tz); return z.y === today.y && z.mo === today.mo && z.d === today.d; });
      const key = `${today.y}-${pad2(today.mo)}-${pad2(today.d)}`;
      return { state: "closed", at: open, holiday, holidayName: holiday && data && data.holidays ? data.holidays[key] || "" : "" };
    }
    if (bs && now >= bs && now < be) return { state: "lunch", at: be };
    return { state: "open", at: bs && now < bs ? bs : close, lunchNext: !!(bs && now < bs), close };
  }
  return { state: "closed", at: null };
}

// a holiday's name with a small picture when there is a fitting one (first match wins)
const HOLIDAY_EMOJI = [
  [/chinese new year|lunar new year|spring festival|seollal/i, "🐉"], [/^thanksgiving/i, "🦃"], [/chuseok|mid-autumn/i, "🥮"],
  [/halloween/i, "🎃"], [/christmas/i, "🎄"], [/boxing day/i, "🎁"], [/new year's eve|end of year/i, "🥂"], [/new year/i, "🎆"],
  [/good friday|easter/i, "🐣"], [/buddha/i, "🪷"], [/dragon boat/i, "🛶"], [/tomb-sweeping|ching ming|qingming/i, "🌿"],
  [/double ninth|mountain/i, "⛰️"], [/juneteenth|martin luther king/i, "✊"], [/july 4th|^independence day/i, "🎆"],
  [/constitution/i, "📜"], [/memorial day|anzac/i, "🎖️"], [/president/i, "🏛️"], [/labou?r/i, "🛠️"], [/bank holiday/i, "🏦"], [/children/i, "🎏"],
  [/coming of age/i, "👘"], [/emperor|king's birthday/i, "👑"], [/equinox/i, "🍂"], [/marine/i, "🌊"], [/respect for the aged/i, "🍵"],
  [/culture/i, "🎨"], [/sports/i, "🏅"], [/greenery|showa/i, "🌳"], [/australia day/i, "🦘"],
  [/hangul/i, "✍️"], [/national|foundation|liberation|independence|establishment/i, "🎉"],
];
function holidayLabel(name) {
  const hit = HOLIDAY_EMOJI.find(([re]) => re.test(name));
  return (hit ? hit[1] + " " : "") + esc(name);
}

function dur(ms) {
  const m = Math.max(0, Math.round(ms / 60000));
  if (m < 1) return "<1m";
  if (m < 60) return m + "m";
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ${m % 60}m`;
  return `${Math.floor(h / 24)}${LANG === "it" ? "g" : "d"} ${h % 24}h`;
}

function renderSessions() {
  const now = Date.now();
  const rank = { open: 0, lunch: 1, closed: 2 };
  const rows = SESSIONS.map((s) => ({ s, st: sessionStatus(s, now) }))
    .sort((a, b) => (rank[a.st.state] - rank[b.st.state]) || (a.st.at - b.st.at));
  const local = (t) => new Date(t).toLocaleString(LOCALE, { weekday: "short", hour: "2-digit", minute: "2-digit" });
  const hm = (t) => new Date(t).toLocaleTimeString(LOCALE, { hour: "2-digit", minute: "2-digit" });
  const line = (st) => st.state === "open"
    ? (st.lunchNext ? t("pausa pranzo alle {t} · chiude {c}", { t: hm(st.at), c: hm(st.close) }) : `${t("chiude")} ${local(st.at)}`)
    : st.state === "lunch" ? t("pausa pranzo · riprende {t}", { t: hm(st.at) })
    : `${st.holiday ? (st.holidayName ? holidayLabel(st.holidayName) : t("festività")) + " · " : ""}${t("apre")} ${st.at ? local(st.at) : ""}`;
  // a country's row filters the Calendar page to its releases (Germany: the euro area's)
  const row = ({ s, st }) => `<div class="cal-row${cp.country === s.ccy ? " on" : ""}" data-cc="${s.ccy}" role="button" tabindex="0" title="${t("Solo gli eventi di {c}", { c: t(s.name) })}">
      <div><div class="t">${t(s.name)}</div><div class="s">${s.ex} · ${line(st)}</div></div>
      <div class="w ${st.state === "open" ? "open" : st.state === "lunch" || st.at - now < 3600000 ? "soon" : ""}">${
        st.state === "open" ? t("aperto · {d}", { d: dur(st.at - now) }) : st.state === "lunch" ? t("pausa · {d}", { d: dur(st.at - now) }) : t("tra {d}", { d: dur(st.at - now) })}</div>
    </div>`;
  $("#ctab-sessions").innerHTML = rows.filter((r) => !r.s.calOnly).map(row).join("");
  $("#cpSessions").innerHTML = rows.map(row).join("");
}

// Trade sidebar: the next events that move the selected market, or all of them (high and medium impact);
// the Calendar page has everything, from the card's title
let econAll = load("econAll", false);
function renderEcon() {
  const m = activeMarket(), mk = m ? m.symbol : null, sym = econAll ? null : mk;
  $("#econSym").textContent = mk || "—";
  $("#econSym").classList.toggle("hidden", !mk);
  for (const b of document.querySelectorAll("#econScope button")) b.classList.toggle("active", (b.dataset.scope === "all") === !sym);
  const now = Date.now() / 1000;
  const keep = (e) => (!sym || eventFor(e, sym)) && ["High", "Medium"].includes(impactFor(e, sym));
  const list = events.filter((e) => e.ts > now - 3 * 3600 && keep(e)).slice(0, sym ? 12 : 20);
  renderCalPage();
  let lastDay = "";
  $("#econList").innerHTML = list.map((e) => {
    const d = new Date(e.ts * 1000);
    const day = d.toLocaleDateString(LOCALE, { weekday: "long", day: "numeric", month: "short" });
    const head = day !== lastDay ? `<div class="group">${day}</div>` : "";
    lastDay = day;
    const left = e.ts - now;
    return `${head}<div class="cal-row${left < 0 ? " past" : ""}">
      <div style="min-width:0"><div class="t"><span class="imp ${impactFor(e, sym)}"></span>${evLabel(e)}</div>
      <div class="s">${eventDetail(e)}</div>${evTradeTags(e)}</div>
      <div class="w ${left > 0 && left < 3600 ? "soon" : ""}">${eventTime(e, d)}<div class="s">${left > 0 ? t("tra {d}", { d: dur(left * 1000) }) : ""}${evTradeBtn(e)}${e.source === "custom" ? ` <button class="ev-del" data-delev="${e.id}" data-ck="delev:${e.id}" title="${t("Elimina")}">✕</button>` : ""}</div></div>
    </div>`;
  }).join("") || `<div class="empty">${t("Nessun evento.")}</div>`;
  markConfirm();
}

// ---------- Account page ----------
// equity and margin from the live account; curve, stats, calendar and per-market figures from
// /api/account_stats (Lighter's daily PnL series, which keeps deposits and withdrawals apart)
const acc = { days: load("acc.days", 30), mode: load("acc.mode", "pnl"), month: null, day: null, data: null, mkt: null, chart: null, line: null, cache: {}, mcache: {} };
const fk = (v) => { // +$1.85K
  const a = Math.abs(v), s = v >= 0 ? "+" : "−";
  return a >= 1000 ? `${s}$${(a / 1000).toFixed(a >= 100000 ? 0 : 2)}K` : `${s}$${a.toFixed(a >= 100 ? 0 : 2)}`;
};
const fkShort = (v) => { const a = Math.abs(v), s = v >= 0 ? "+" : "−"; return a >= 1000 ? `${s}${(a / 1000).toFixed(1)}K` : `${s}${Math.round(a)}`; }; // phone cells
const fsigned = (v) => `${v >= 0 ? "+" : "−"}${fusd(Math.abs(v))}`;
const utcDay = (d) => d.toISOString().slice(0, 10);
const shiftMonth = (ym, n) => { const [y, m] = ym.split("-").map(Number); const d = new Date(Date.UTC(y, m - 1 + n, 1)); return d.toISOString().slice(0, 7); };

// stats come first (fast); per-market figures follow; answers are kept per period, so switching
// period shows what is known at once and refreshes behind it, and the other periods are preloaded
async function fetchAccount(days, kind) {
  const path = kind === "stats" ? `/account_stats?days=${days}` : `/account_markets?days=${days}`;
  const box = kind === "stats" ? acc.cache : acc.mcache;
  const d = await api(path);
  box[days] = { at: Date.now(), d };
  return d;
}

// the deck's own key (on the server): equity curve, PnL calendar, per-market stats. Paper or a key in the browser:
// the account's figures, and the latest fills per market
// paper and a key in the browser answer the same calls in the page (paper.js, live.js), so the page is the same
const accLite = () => !(info.trading && !Paper.on) && !!account;
async function loadAccountPage() {
  const deck = !!info.trading && !Paper.on, lite = accLite();
  $("#acEmpty").classList.toggle("hidden", deck || lite);
  $("#acBody").classList.toggle("hidden", !(deck || lite));
  $("#acLite").classList.toggle("hidden", !lite);
  $("#acLighter").classList.toggle("hidden", Paper.on);
  if (lite) renderAccountMode();
  if (!deck && !lite) return;
  $$("#acDays button").forEach((b) => b.classList.toggle("active", +b.dataset.days === acc.days));
  $$("#acMode button").forEach((b) => b.classList.toggle("active", b.dataset.mode === acc.mode));
  renderAccountHead();
  const days = acc.days, fresh = (x) => x && Date.now() - x.at < 60000;
  const known = acc.cache[days], knownM = acc.mcache[days];
  if (known) showAccountStats(known.d);
  acc.mkt = knownM ? knownM.d : null;
  renderAccountMarkets();
  if (!fresh(known)) {
    $("#acState").textContent = t("Aggiorno…");
    const d = await fetchAccount(days, "stats").catch((e) => { toast(e.message, true); return null; });
    $("#acState").textContent = "";
    if (d && days === acc.days) showAccountStats(d);
  }
  if (!fresh(knownM)) {
    const m = await fetchAccount(days, "markets").catch(() => null);
    if (m && days === acc.days) { acc.mkt = m; renderAccountMarkets(); renderAccountStats(); }
  }
  preloadAccount();
}

// the Account page open while the account arrives or changes (paper, live, another key), and its fills now and then
function accountPageFollow() {
  const key = Paper.on ? "paper" : account ? "live:" + account.index : "none";
  if (key !== acc.pageKey) { // another account: what was read for the last one goes
    acc.pageKey = key;
    acc.cache = {}; acc.mcache = {}; acc.data = null; acc.mkt = null;
    if (curView === "account") loadAccountPage();
    return;
  }
  if (curView === "account" && accLite() && Date.now() - (acc.liteAt || 0) > 60000) { acc.liteAt = Date.now(); loadAccountPage(); }
}

function renderAccountMode() {
  const paper = Paper.on;
  $("#acLiteTitle").textContent = paper ? t("Paper trading") : t("Chiave nel browser");
  $("#acLiteNote").textContent = paper ? t("Soldi simulati sui prezzi veri di Lighter, salvati in questo browser.")
    : t("Conto Lighter #{n}: gli ordini sono firmati in questo browser e vanno direttamente a Lighter.", { n: account.index });
  $("#acReset").classList.toggle("hidden", !paper);
  $("#acLive").classList.toggle("hidden", !paper || (!!info.public && !info.browser_trading));
  $("#acKey").classList.toggle("hidden", paper);
}

function showAccountStats(d) {
  acc.data = d;
  acc.month = acc.month || utcDay(new Date()).slice(0, 7);
  renderAccountHead();
  renderAccountChart();
  renderAccountStats();
  renderPnlCalendar();
}

async function preloadAccount() {
  if (preloadAccount.busy) return;
  preloadAccount.busy = true;
  try {
    for (const kind of ["stats", "markets"]) {
      for (const days of [7, 30, 90, 365]) {
        const box = kind === "stats" ? acc.cache : acc.mcache;
        if (!box[days] || Date.now() - box[days].at > 60000) await fetchAccount(days, kind).catch(() => {});
      }
    }
  } finally { preloadAccount.busy = false; }
}

function renderAccountHead() {
  if (!account || $("#view-account").classList.contains("hidden")) return;
  const eq = account.total_value, avail = account.available;
  const upnl = account.positions.reduce((s, p) => s + p.upnl, 0);
  const notional = account.positions.reduce((s, p) => s + Math.abs(p.value), 0);
  const used = marginState(account).usedPct;
  $("#acIdx").textContent = account.paper ? t("Paper trading") : "#" + account.index;
  $("#acEq").textContent = fusd(eq);
  const today = acc.data && acc.data.days.find((x) => x.day === utcDay(new Date()));
  const td = $("#acToday");
  td.textContent = today ? fsigned(today.pnl) : "—";
  td.className = today ? cls(today.pnl) : "";
  $("#acUpnl").textContent = fsigned(upnl);
  $("#acUpnl").className = cls(upnl);
  $("#acAvail").textContent = fusd(avail);
  $("#acLev").textContent = eq > 0 ? `${(notional / eq).toFixed(1)}x` : "—";
  $("#acUsed").textContent = `${used.toFixed(1)}%`;
  const bar = $("#acUsedBar");
  bar.style.width = Math.min(100, used) + "%";
  bar.className = used >= 85 ? "danger" : used >= 65 ? "warn" : "";
}

function renderAccountChart() {
  const d = acc.data;
  if (!d) return;
  $$("#acMode button").forEach((b) => b.classList.toggle("active", b.dataset.mode === acc.mode));
  if (acc.chart) { acc.chart.remove(); acc.chart = null; }
  const money = { type: "custom", minMove: 0.01, formatter: (v) => fusd(v, 0) };
  acc.chart = LightweightCharts.createChart($("#acChart"), {
    autoSize: true,
    layout: { background: { color: "transparent" }, fontSize: 10.5, fontFamily: "JetBrains Mono, monospace" },
    rightPriceScale: { scaleMargins: { top: 0.12, bottom: 0.1 } },
    timeScale: { timeVisible: acc.days <= 7, secondsVisible: false },
    crosshair: { mode: 0, vertLine: { style: 2 }, horzLine: { style: 2 } },
    handleScroll: false, handleScale: false,
  });
  acc.chart.applyOptions(chartTheme());
  if (acc.days <= 7) acc.chart.applyOptions(LOCAL_TIME); // hours in local time; longer ranges are UTC days, as on Lighter
  const pnl = acc.mode === "pnl";
  // PnL: green above zero, red below; equity: one line
  acc.line = pnl
    ? acc.chart.addSeries(LightweightCharts.BaselineSeries, { baseValue: { type: "price", price: 0 }, lineWidth: 2, priceFormat: money, priceLineVisible: false,
        topLineColor: C.green, topFillColor1: C.green + "33", topFillColor2: C.green + "05",
        bottomLineColor: C.red, bottomFillColor1: C.red + "05", bottomFillColor2: C.red + "33" })
    : acc.chart.addSeries(LightweightCharts.AreaSeries, { lineWidth: 2, priceFormat: money, priceLineVisible: false,
        lineColor: C.green, topColor: C.green + "33", bottomColor: C.green + "03" });
  acc.line.setData(d.series.map((s) => ({ time: s.t, value: pnl ? s.pnl : s.equity })));
  // deposits: blue arrow below the line; withdrawals: amber arrow above; the amount shows on hover
  const flowAt = new Map(d.flows.map((f) => [f.t, f]));
  LightweightCharts.createSeriesMarkers(acc.line, d.flows.map((f) => ({ time: f.t, position: f.usd > 0 ? "belowBar" : "aboveBar",
    shape: f.usd > 0 ? "arrowUp" : "arrowDown", color: f.usd > 0 ? cssVar("--blue") : cssVar("--amber"), size: 0.8 })));
  const tip = $("#acTip");
  acc.chart.subscribeCrosshairMove((p) => {
    const f = p.time !== undefined && flowAt.get(p.time);
    if (!f || !p.point) { tip.classList.add("hidden"); return; }
    tip.className = "ac-tip " + (f.usd > 0 ? "dep" : "wd");
    tip.innerHTML = `<b>${f.usd > 0 ? t("Deposito") : t("Prelievo")} ${fsigned(f.usd)}</b><span>${new Date((acc.days <= 7 ? f.t : f.at) * 1000).toLocaleString(LOCALE, { day: "numeric", month: "short", ...(acc.days <= 7 ? { hour: "2-digit", minute: "2-digit" } : { timeZone: "UTC" }) })}</span>`;
    const w = $("#acChart").clientWidth;
    tip.style.left = Math.min(Math.max(p.point.x - 70, 4), w - 150) + "px";
    tip.style.top = Math.max(p.point.y - 52, 4) + "px";
  });
  acc.chart.timeScale().fitContent();
  const legend = d.flows.length ? `<span class="dep">▲ ${t("depositi")}</span> <span class="wd">▼ ${t("prelievi")}</span> · ${t("passa sopra per l'importo")}` : "";
  $("#acChartHint").innerHTML = (pnl ? t("Solo trading: depositi e prelievi non spostano la curva.") + (legend ? " " : "") : "") + legend;
}

function renderAccountStats() {
  const s = acc.data && acc.data.stats;
  if (!s) { $("#acStats").innerHTML = ""; return; }
  $("#acPeriod").textContent = { 7: t("ultimi 7 giorni"), 30: t("ultimi 30 giorni"), 90: t("ultimi 90 giorni"), 365: t("ultimo anno") }[acc.days];
  const day = (x) => x ? `${fsigned(x.pnl)}<small>${new Date(x.day + "T00:00:00Z").toLocaleDateString(LOCALE, { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" })}</small>` : "—";
  const row = (k, v, c = "") => `<dt>${k}</dt><dd class="${c}">${v}</dd>`;
  $("#acStats").innerHTML =
    row(t("PnL"), fsigned(s.pnl), cls(s.pnl)) +
    row(`<span title="${t("PnL diviso per il capitale medio nell'account durante il periodo")}">${t("Rendimento")}</span>`, s.return_pct === null ? "—" : fpct(s.return_pct), cls(s.return_pct || 0)) +
    row(t("Massimo drawdown"), s.max_drawdown ? "−" + fusd(s.max_drawdown) : "—", s.max_drawdown ? "down" : "") +
    row(t("Giorno migliore"), day(s.best_day), s.best_day && s.best_day.pnl > 0 ? "up" : "") +
    row(t("Giorno peggiore"), day(s.worst_day), s.worst_day && s.worst_day.pnl < 0 ? "down" : "") +
    row(t("Giorni verdi / rossi"), `${s.green_days} / ${s.red_days}`) +
    row(t("Volume"), acc.mkt ? fusd(acc.mkt.volume, 0) : "…") +
    row(t("Depositi − prelievi"), Math.abs(s.net_flows) < 1 ? "—" : fsigned(s.net_flows));
}

function renderPnlCalendar() {
  const d = acc.data;
  if (!d || !acc.month) return;
  const byDay = Object.fromEntries(d.days.map((x) => [x.day, x.pnl]));
  const [y, m] = acc.month.split("-").map(Number);
  const first = new Date(Date.UTC(y, m - 1, 1)), days = new Date(Date.UTC(y, m, 0)).getUTCDate();
  $("#acMonth").textContent = first.toLocaleDateString(LOCALE, { month: "long", year: "numeric", timeZone: "UTC" });
  const lead = (first.getUTCDay() + 6) % 7; // Monday first
  const dows = Array.from({ length: 7 }, (_, i) => new Date(Date.UTC(2024, 0, 1 + i)).toLocaleDateString(LOCALE, { weekday: "short", timeZone: "UTC" }));
  let html = dows.map((w) => `<div class="dow">${w}</div>`).join("") + '<div class="pad"></div>'.repeat(lead);
  let green = 0, red = 0, net = 0;
  for (let n = 1; n <= days; n++) {
    const key = `${acc.month}-${String(n).padStart(2, "0")}`, v = byDay[key];
    if (v !== undefined) { net += v; if (v > 0.005) green++; else if (v < -0.005) red++; }
    const c = v === undefined ? "" : v > 0.005 ? "up" : v < -0.005 ? "down" : "";
    html += `<button data-day="${key}" class="${c}${acc.day === key ? " sel" : ""}"${v === undefined ? " disabled" : ""}><span class="n">${n}</span><span class="v">${v === undefined ? "" : `<span class="vl">${fk(v)}</span><span class="vs">${fkShort(v)}</span>`}</span></button>`;
  }
  $("#acCal").innerHTML = html;
  $("#acMonthSum").innerHTML = `<span>${t("Netto")} <b class="${cls(net)}">${fsigned(net)}</b></span><span>${t("{g} giorni verdi · {r} rossi", { g: green, r: red })}</span><span class="muted">${t("Giorni UTC, come su Lighter")}</span>`;
  const now = utcDay(new Date()).slice(0, 7), oldest = d.days.length ? d.days[0].day.slice(0, 7) : now;
  $("#acPrev").disabled = acc.month <= oldest;
  $("#acNext").disabled = acc.month >= now;
  if (!acc.day) $("#acDayFills").innerHTML = "";
}

async function showDayFills(day) {
  acc.day = day;
  renderPnlCalendar();
  const start = Date.parse(day + "T00:00:00Z") / 1000;
  const box = $("#acDayFills");
  box.innerHTML = `<div class="t">${t("Carico i trade…")}</div>`;
  const rows = await api(`/fills?start=${start}&end=${start + 86400}`).catch(() => null);
  if (acc.day !== day) return;
  const title = new Date(day + "T00:00:00Z").toLocaleDateString(LOCALE, { weekday: "long", day: "numeric", month: "long", timeZone: "UTC" });
  if (!rows || !rows.length) { box.innerHTML = `<div class="t">${title}</div><div class="muted">${t("Nessun trade quel giorno: il PnL viene dalle posizioni aperte e dal funding.")}</div>`; return; }
  const groups = aggregateTrades(rows);
  const time = (ts) => new Date(ts).toLocaleTimeString(LOCALE, { hour: "2-digit", minute: "2-digit" });
  box.innerHTML = `<div class="t">${title} · ${t("{n} ordini", { n: groups.length })}</div><table class="table"><thead><tr><th>${t("Ora")}</th><th>${t("Mercato")}</th><th>${t("Lato")}</th><th class="r">Size</th><th class="r">${t("Prezzo medio")}</th><th class="r">${t("PnL realizzato")}</th></tr></thead><tbody>${
    groups.map((r) => `<tr><td>${time(r.ts)}</td><td class="mk">${esc(r.symbol)}</td><td class="${r.side === "buy" ? "up" : "down"}">${r.side === "buy" ? "Buy" : "Sell"}</td>
      <td class="r">${fsize(r.size, byId[r.market_id])}</td><td class="r">${fp(r.price, byId[r.market_id])}</td><td class="r ${r.pnl ? cls(r.pnl) : ""}">${r.pnl ? fsigned(r.pnl) : "—"}</td></tr>`).join("")}</tbody></table>`;
}

function renderAccountMarkets() {
  const d = acc.mkt;
  if (!d) { $("#acMktNote").textContent = ""; $("#acMarkets").innerHTML = `<div class="empty">${t("Carico trade e funding…")}</div>`; return; }
  $("#acMktNote").textContent = d.funding_complete ? "" : t("funding parziale");
  if (!d.markets.length) { $("#acMarkets").innerHTML = `<div class="empty">${t("Nessun trade nel periodo.")}</div>`; return; }
  $("#acMarkets").innerHTML = `<table class="table"><thead><tr><th>${t("Mercato")}</th><th class="r" title="${t("Dai fill del periodo, al netto del prezzo medio di entrata")}">${t("Realizzato")}</th><th class="r">Funding</th><th class="r">${t("Totale")}</th><th class="r">Fill</th><th class="r">${t("Volume")}</th></tr></thead><tbody>${
    d.markets.map((r) => { const tot = r.realized + r.funding; return `<tr><td class="mk">${esc(r.symbol)}</td>
      <td class="r ${cls(r.realized)}">${r.realized ? fsigned(r.realized) : "—"}</td><td class="r ${cls(r.funding)}">${r.funding ? fsigned(r.funding) : "—"}</td>
      <td class="r ${cls(tot)}">${fsigned(tot)}</td><td class="r">${r.fills}</td><td class="r">${fcompact(r.volume)}</td></tr>`; }).join("")}</tbody></table>
    <p class="hint">${t("Il PnL di un trade si conta quando chiudi: le posizioni ancora aperte sono nel PnL non realizzato in alto.")}</p>`;
}

// ---------- Calendar page ----------
// what kind of event it is, for the filters
const evType = (e) => (e.source === "custom" ? "mine" : e.source === "Deribit" ? "crypto" : e.source === "Nasdaq" ? "earnings" : e.source === "Alpha Vantage" ? "dividends"
  : e.assets && e.assets.some((a) => a === "oil" || a === "natgas") ? "energy" : "macro");
const TYPE_LABEL = { macro: "Macro", energy: "Energia", earnings: "Trimestrali", dividends: "Dividendi", crypto: "Crypto", mine: "Tuoi" };
// impact anywhere: the highest it has for any market (an oil report is high for WTI)
function impactAny(e) {
  if (!e.assets || !e.assets.length) return e.impact;
  const levels = e.impact_by ? Object.values(e.impact_by) : ["High"];
  return levels.sort((a, b) => IMPACT_RANK[b] - IMPACT_RANK[a])[0] || e.impact;
}
// the markets an event moves, as chips: its own symbols, or the currency for a country's release
function evMarkets(e) {
  if (!e.assets || !e.assets.length) return e.country ? [e.country] : [];
  const out = [];
  for (const a of e.assets) {
    if (a.startsWith("sym:") || a.startsWith("stock:")) out.push(a.split(":")[1]);
    else if (a === "oil") out.push("WTI", "BRENTOIL");
    else if (a === "natgas") out.push("NATGAS");
    else if (a === "index") out.push(...["US500", "US100", "SPY", "QQQ"].filter((x) => bySymbol[x]));
  }
  return [...new Set(out)];
}
const cp = { scope: "all", types: ["macro", "energy", "earnings", "dividends", "crypto", "mine"], impacts: ["High", "Medium"], range: "7", ...load("cp", {}) };
// filters saved before dividends existed: shown, until switched off here
if (load("cp", null) && !cp.div && !cp.types.includes("dividends")) cp.types = [...cp.types, "dividends"];
function saveCp() { store("cp", { scope: cp.scope, types: cp.types, impacts: cp.impacts, range: cp.range, market: cp.market, div: true }); }

// The calendar's market panel: the picker's tabs and categories over the markets' names, A to Z in three
// columns; typing in the box searches all of them
const cpPop = { tab: "all", cat: "", typing: false };
// The Calendar's own favourites: the Trade page's until the first star is changed here, then a list of their own
let calFavs = load("calFavs", null);
const calFavList = () => calFavs || favs;
function toggleCalFav(sym) {
  const cur = calFavList();
  calFavs = cur.includes(sym) ? cur.filter((x) => x !== sym) : [...cur, sym];
  store("calFavs", calFavs);
}
function openCpPop() { if (!$("#cpMkPop").classList.contains("hidden")) return; cpPop.typing = false; $("#cpMkPop").classList.remove("hidden"); renderCpPop(); }
function closeCpPop() { $("#cpMkPop").classList.add("hidden"); }
function renderCpPop() {
  const pop = $("#cpMkPop");
  if (pop.classList.contains("hidden")) return;
  const typed = $("#cpMarket").value.trim().toUpperCase();
  const q = cpPop.typing ? typed : ""; // until something is typed, the chosen market's name lists everything
  const inTab = (m) => (cpPop.tab === "favs" ? calFavList().includes(m.symbol) : cpPop.tab === "all" ? true : m.asset_type === cpPop.tab);
  const scope = markets.filter(inTab);
  const cats = CATEGORIES.filter(([k]) => scope.some((m) => (m.categories || []).includes(k)));
  if (cpPop.cat && !cats.some(([k]) => k === cpPop.cat)) cpPop.cat = "";
  const list = (q ? markets.filter((m) => m.symbol.toUpperCase().includes(q) || (m.name || "").toUpperCase().includes(q))
    : scope.filter((m) => !cpPop.cat || (m.categories || []).includes(cpPop.cat)))
    .sort((a, b) => a.symbol.localeCompare(b.symbol));
  // a search: names starting with what was typed first, then those containing it, then matches on the full name
  if (q) { const rank = (m) => (m.symbol.startsWith(q) ? 0 : m.symbol.includes(q) ? 1 : 2); list.sort((a, b) => rank(a) - rank(b)); }
  const on = cp.scope === "mkt" ? cp.market : null;
  pop.innerHTML = `<div class="cp-pop-tabs${q ? " off" : ""}">${TABS.filter(([k]) => k !== "spread").map(([k, label]) => `<button type="button" data-cptab="${k}" class="${cpPop.tab === k ? "active" : ""}">${t(label)}</button>`).join("")}</div>`
    + (q ? "" : `<div class="cp-pop-cats"><button type="button" data-cpcat="" class="${cpPop.cat ? "" : "active"}">${t("Tutte")}</button>${cats.map(([k, label]) => `<button type="button" data-cpcat="${k}" class="${cpPop.cat === k ? "active" : ""}">${t(label)}</button>`).join("")}</div>`)
    + `<div class="cp-pop-list">${list.map((m) => `<div class="cp-mk${m.symbol === on ? " on" : ""}"><button type="button" data-cpmk="${m.symbol}">${ico(m.symbol, "xs")}<b>${esc(m.symbol)}</b></button><button type="button" class="star${calFavList().includes(m.symbol) ? " on" : ""}" data-cpstar="${m.symbol}" title="${t("Preferito")}">★</button></div>`).join("")
      || `<div class="empty">${t(cpPop.tab === "favs" && !q ? "Nessun preferito: tocca la stella accanto a un mercato." : "Nessun mercato trovato.")}</div>`}</div>`;
}

function renderCalPage() {
  if ($("#view-cal").classList.contains("hidden")) return;
  const now = Date.now() / 1000, q = $("#cpSearch").value.trim().toLowerCase();
  const sym = cp.scope === "mkt" ? cp.market || (activeMarket() && activeMarket().symbol) : null;
  $$("#cpScope button").forEach((b) => b.classList.toggle("active", b.dataset.scope === cp.scope));
  $$("#cpTypes button").forEach((b) => b.classList.toggle("active", cp.types.includes(b.dataset.type)));
  $$("#cpImpacts button").forEach((b) => b.classList.toggle("active", cp.impacts.includes(b.dataset.imp)));
  $$("#cpRange button").forEach((b) => b.classList.toggle("active", b.dataset.range === cp.range));
  // the market box shows the chosen market, empty for all of them; not rewritten while being typed in
  const box = $("#cpMarket");
  if (document.activeElement !== box) box.value = sym || "";
  const endOfToday = new Date().setHours(24, 0, 0, 0) / 1000;
  const inRange = (e) => cp.range === "past" ? e.ts < now
    : e.ts >= now - 3 * 3600 && (cp.range === "all" || e.ts < (cp.range === "today" ? endOfToday : now + +cp.range * 86400));
  const list = events.filter((e) => {
    if (!inRange(e) || !cp.types.includes(evType(e))) return false;
    if (cp.country && e.country !== cp.country) return false;
    const imp = sym ? impactFor(e, sym) : impactAny(e);
    if (!cp.impacts.includes(imp === "Holiday" ? "Low" : imp)) return false;
    if (sym && !eventFor(e, sym)) return false;
    return !q || `${e.title} ${e.country} ${e.name || ""} ${evMarkets(e).join(" ")}`.toLowerCase().includes(q);
  });
  if (cp.range === "past") list.reverse();
  const country = cp.country && SESSIONS.find((s) => s.ccy === cp.country);
  $("#cpCount").innerHTML = esc(t("{n} eventi", { n: list.length }) + (sym ? " · " + t("che muovono {sym}", { sym }) : ""))
    + (country ? ` · <button class="cp-country" data-cc="${country.ccy}" title="${t("Mostra tutti i paesi")}">${esc(t(country.name))} · ${country.ccy} ✕</button>` : "");
  $$("#cpSessions [data-cc]").forEach((r) => r.classList.toggle("on", r.dataset.cc === cp.country));
  let lastDay = "";
  $("#cpList").innerHTML = list.map((e) => {
    const d = new Date(e.ts * 1000), left = e.ts - now;
    const day = d.toLocaleDateString(LOCALE, { weekday: "long", day: "numeric", month: "long" });
    const head = day !== lastDay ? `<div class="cp-day">${day}</div>` : "";
    lastDay = day;
    const imp = sym ? impactFor(e, sym) : impactAny(e);
    const chips = evMarkets(e).map((s) => (bySymbol[s] ? `<button data-cpsym="${s}">${s}</button>` : `<span class="muted">${esc(s)}</span>`)).join("");
    return `${head}<div class="cp-row${left < 0 ? " past" : ""}">
      <div class="tm${left > 0 && left < 3600 ? " soon" : ""}">${eventTime(e, d)}<small>${left > 0 ? t("tra {d}", { d: dur(left * 1000) }) : ""}</small></div>
      <span class="imp ${imp}"></span>
      <div class="ti"><b>${evLabel(e)}</b><span class="kind">${t(TYPE_LABEL[evType(e)])}</span><div class="s">${eventDetail(e)}</div>${evTradeTags(e)}</div>
      <div class="mk">${chips}${evTradeBtn(e)}${e.source === "custom" ? `<button class="ev-del" data-delev="${e.id}" data-ck="delev:${e.id}" title="${t("Elimina")}">✕</button>` : ""}</div>
    </div>`;
  }).join("") || `<div class="empty">${t("Nessun evento con questi filtri.")}</div>`;
  markConfirm();
}

// ---------- event trades from the calendar ----------
// A ⚡ button on each upcoming event with a real time opens a small form: market, long/short at the release
// or a breakout of the range before it, size, SL/TP. The trade then shows on the event, where it can be
// cancelled. On the deck the server's engine runs it (Auto ON); in paper, this browser.
let eventRules = [];
const EV_STATUS = { waiting: "in attesa", window: "range pronto", done: "eseguito", expired: "scaduto", blocked: "bloccato", skipped: "saltato" };

async function loadEventRules() {
  if (!info.trading) { eventRules = []; panels.forEach((p) => { if (p.drawBreakouts()) p.drawLines(); }); return; }
  const list = await api("/rules").catch(() => null);
  if (!list) return;
  const ev = list.filter((r) => r.type === "event_trade");
  // the charts also when the list is the same (it may have been emptied to force this reload)
  const redraw = () => panels.forEach((p) => { if (p.drawBreakouts()) p.drawLines(); });
  if (JSON.stringify(ev) === JSON.stringify(eventRules)) return redraw();
  eventRules = ev;
  renderEcon();
  redraw();
  refreshForming();
}

// breakout rules shown on a market's charts: waiting, in their window, or entered (faded, for a few hours)
const evForming = {}; // rule id -> { hi, lo }: the range while it forms, from the 1m candles before the event
function breakoutsOn(mid) {
  const now = Date.now() / 1000;
  return eventRules.filter((r) => r.mode === "breakout" && r.market_id === mid
    && (["waiting", "window"].includes(r.status) || (r.status === "done" && now < r.event_ts + 6 * 3600)));
}
// the engine's range once fixed (the server keeps it in the rule's state, paper on the rule), else the forming one
function ruleRange(r) {
  const st = r.state || {}, hi = r.high ?? st.high, lo = r.low ?? st.low;
  return hi > 0 && lo > 0 ? { hi, lo, fixed: true } : evForming[r.id] || null;
}
async function refreshForming() {
  const now = Date.now() / 1000;
  for (const r of eventRules) {
    if (r.mode !== "breakout" || r.status !== "waiting") continue;
    const span = (r.range_minutes || 15) * 60;
    if (now < r.event_ts - span || now > r.event_ts + 300) { delete evForming[r.id]; continue; }
    const bars = await api(`/candles?market_id=${r.market_id}&resolution=1m&count=${(r.range_minutes || 15) + 3}`).catch(() => null);
    const pre = (bars || []).filter((c) => c.time >= r.event_ts - span && c.time < r.event_ts);
    if (pre.length) evForming[r.id] = { hi: Math.max(...pre.map((c) => c.high)), lo: Math.min(...pre.map((c) => c.low)) };
  }
  panels.forEach((p) => p.drawBreakouts());
}
setInterval(() => { if (eventRules.length) refreshForming(); }, 15000);

const evTradeBtn = (e) => (info.trading && e.ts > Date.now() / 1000 && !e.approx && e.when !== "time not given"
  ? `<button class="ev-trade" data-evtrade="${esc(e.id)}" title="${t("Trade su questo evento")}">⚡</button>` : "");

function evTradeTags(e) {
  const mine = eventRules.filter((r) => r.event_id === e.id);
  return mine.map((r) => {
    const m = byId[r.market_id], mode = { breakout: "Breakout", long: "Long", short: "Short" }[r.mode] || r.mode;
    const live = ["waiting", "window"].includes(r.status);
    return `<div class="ev-rule ${esc(r.status)}">⚡ ${esc(m ? m.symbol : "")} ${mode} ${fusd(r.size_usd, 0)}${r.stop_pct ? ` · SL ${r.stop_pct}%` : ""}${r.tp_pct ? ` · TP ${r.tp_pct}%` : ""}${r.max_spread_pct ? ` · spread ≤ ${r.max_spread_pct}%` : ""} · ${t(EV_STATUS[r.status] || r.status)}${
      live ? `<button data-evrule-del="${r.id}" title="${t("Annulla il trade su evento")}">✕</button>` : ""}</div>`;
  }).join("");
}

function openEventTrade(btn) {
  const e = events.find((x) => x.id === btn.dataset.evtrade);
  if (!e) return;
  const cur = activeMarket(), marketsOf = evMarkets(e).filter((s) => bySymbol[s]);
  const opts = [...new Set([...(cur && eventFor(e, cur.symbol) ? [cur.symbol] : []), ...marketsOf, ...(cur ? [cur.symbol] : [])])];
  const last = load("evTrade", { mode: "breakout", size_usd: 50, stop_pct: 1, tp_pct: "" });
  const pop = $("#evTradePop");
  pop.dataset.ev = e.id;
  pop.innerHTML = `<div class="ev-pop-head"><b>${evLabel(e)}</b><small class="muted">${new Date(e.ts * 1000).toLocaleString(LOCALE, { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })}</small></div>
    <div class="field sm"><label>${t("Mercato")}</label><select name="market">${opts.map((s) => `<option value="${s}">${s}</option>`).join("")}</select></div>
    <div class="seg ev-mode">${[["breakout", "Breakout"], ["long", "Long"], ["short", "Short"]].map(([k, l]) => `<button type="button" data-mode="${k}" class="${last.mode === k ? "active" : ""}">${l}</button>`).join("")}</div>
    <p class="hint ev-mode-hint"></p>
    <div class="three"><div class="field sm"><label>Size · USD</label><input name="size_usd" type="number" min="0" step="any" value="${last.size_usd}"></div>
      <div class="field sm"><label>SL %</label><input name="stop_pct" type="number" min="0" step="0.1" value="${last.stop_pct ?? ""}"></div>
      <div class="field sm"><label>TP %</label><input name="tp_pct" type="number" min="0" step="0.1" value="${last.tp_pct ?? ""}" placeholder="—"></div></div>
    <div class="field sm" title="${t("Se all'entrata lo spread è più largo di così, aspetta fino a 10 secondi che si restringa, poi rinuncia. Vuoto: nessun limite.")}"><label>${t("Spread massimo")} %</label><input name="max_spread_pct" type="number" min="0" step="0.01" value="${last.max_spread_pct ?? ""}" placeholder="—"></div>
    <p class="hint warn ev-auto hidden">${t("Auto è OFF: il trade parte solo se Auto è ON all'orario dell'evento.")}</p>
    <div class="ev-pop-actions"><button type="button" class="ghost" data-evpop="cancel">${t("Annulla")}</button><button type="button" class="primary" data-evpop="ok">${t("Imposta trade")}</button></div>
    <p class="hint err ev-err hidden"></p>`;
  const setMode = (k) => {
    pop.dataset.mode = k;
    pop.querySelectorAll("[data-mode]").forEach((b) => b.classList.toggle("active", b.dataset.mode === k));
    pop.querySelector(".ev-mode-hint").textContent = k === "breakout"
      ? t("Range dei 15 minuti prima: entra nella direzione in cui il prezzo esce, entro 30 minuti.")
      : t("Entra {side} 5 secondi dopo l'uscita del dato.", { side: k === "long" ? "long" : "short" });
  };
  setMode(last.mode);
  pop.querySelectorAll("[data-mode]").forEach((b) => (b.onclick = () => setMode(b.dataset.mode)));
  pop.querySelector(".ev-auto").classList.toggle("hidden", autoOn());
  pop.classList.remove("hidden");
  const r = btn.getBoundingClientRect();
  pop.style.left = Math.max(12, Math.min(r.right - pop.offsetWidth, innerWidth - pop.offsetWidth - 12)) + "px";
  pop.style.top = (r.bottom + 6 + pop.offsetHeight > innerHeight ? Math.max(12, r.top - pop.offsetHeight - 6) : r.bottom + 6) + "px";
}

async function submitEventTrade() {
  const pop = $("#evTradePop"), e = events.find((x) => x.id === pop.dataset.ev);
  if (!e) return;
  const val = (n) => pop.querySelector(`[name="${n}"]`).value;
  const body = { type: "event_trade", event_id: e.id, event_ts: e.ts, event_title: `${e.country ? e.country + " " : ""}${e.title}`,
    market_id: bySymbol[val("market")].id, mode: pop.dataset.mode, size_usd: +val("size_usd") };
  if (+val("stop_pct") > 0) body.stop_pct = +val("stop_pct");
  if (+val("tp_pct") > 0) body.tp_pct = +val("tp_pct");
  if (+val("max_spread_pct") > 0) body.max_spread_pct = +val("max_spread_pct");
  if (body.mode === "breakout") Object.assign(body, { range_minutes: 15, buffer_pct: 0.05, window_minutes: 30 });
  else body.delay_s = 5;
  const err = pop.querySelector(".ev-err");
  if (!(body.size_usd > 0)) { err.textContent = t("Inserisci una size valida."); err.classList.remove("hidden"); return; }
  try {
    await api("/rules", { method: "POST", body: JSON.stringify(body) });
    store("evTrade", { mode: body.mode, size_usd: body.size_usd, stop_pct: body.stop_pct ?? "", tp_pct: body.tp_pct ?? "", max_spread_pct: body.max_spread_pct ?? "" });
    pop.classList.add("hidden");
    toast(t("Trade su evento impostato: {sym} {mode}", { sym: val("market"), mode: body.mode }) + (autoOn() ? "" : " · " + t("parte quando attivi Auto")));
    eventRules = [];
    await loadEventRules();
    renderEcon();
  } catch (x) { err.textContent = x.message; err.classList.remove("hidden"); }
}

function wireEventTrades() {
  const onList = async (e) => {
    const b = e.target.closest("[data-evtrade]");
    if (b) { e.stopPropagation(); if (autoBlocked()) return openAutoPitch(b, "event"); return openEventTrade(b); }
    const d = e.target.closest("[data-evrule-del]");
    if (d) {
      e.stopPropagation();
      await api(`/rules/${encodeURIComponent(d.dataset.evruleDel)}`, { method: "DELETE" }).catch((x) => toast(x.message, true));
      eventRules = [];
      await loadEventRules();
      renderEcon();
    }
  };
  for (const id of ["#cpList", "#econList"]) $(id).addEventListener("click", onList, true);
  const pop = $("#evTradePop");
  pop.addEventListener("click", (e) => {
    const a = e.target.closest("[data-evpop]");
    if (a) a.dataset.evpop === "ok" ? submitEventTrade() : pop.classList.add("hidden");
  });
  document.addEventListener("mousedown", (e) => { if (!e.target.closest("#evTradePop, [data-evtrade]")) pop.classList.add("hidden"); });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") pop.classList.add("hidden"); });
}

// ---------- public site ----------
// lighterdeck.xyz runs read-only: a welcome bar, a residence check, and your own events kept in this browser
function applyPublic() {
  document.body.classList.toggle("public", !!info.public);
  document.body.classList.toggle("no-auto", !!info.public && !info.browser_automations);
  if (!info.public) return;
  // the visitor's country, from Cloudflare (the server's answer is the same for everyone so it can be kept)
  if ((info.blocked_countries || []).length) {
    fetch("/cdn-cgi/trace").then((r) => (r.ok ? r.text() : "")).then((txt) => {
      const loc = (txt.match(/^loc=(\w+)/m) || [])[1];
      if (loc && info.blocked_countries.includes(loc)) $("#geoPage").classList.remove("hidden");
    }).catch(() => {});
  }
  $("#pubGithub").href = info.github_url;
  $("#pubReferral").href = info.referral_url;
  $("#pubTour").onclick = (e) => { e.preventDefault(); startTour(); };
  $("#pubTourAdv").onclick = (e) => { e.preventDefault(); startTour(ADV_TOUR_STEPS); };
  $("#pubBar").classList.toggle("hidden", !!load("pubbarClosed", false));
  $("#pubClose").onclick = () => { store("pubbarClosed", true); $("#pubBar").classList.add("hidden"); };
  if (!load("residence", false)) { $("#resVeil").classList.remove("hidden"); $("#resModal").classList.remove("hidden"); }
  $("#resYes").onclick = () => { store("residence", true); $("#resVeil").classList.add("hidden"); $("#resModal").classList.add("hidden"); };
  if (info.browser_trading) {
    $("#pubLong").textContent = t("Terminale per i perpetual di Lighter: gli ordini si firmano in questo browser e vanno dritti a Lighter. Per provare senza rischi c'è il paper trading.");
    $("#pubShort").textContent = t("Trading su Lighter · chiave nel tuo browser");
  }
  $("#resNo").onclick = () => { $("#resVeil").classList.add("hidden"); $("#resModal").classList.add("hidden"); $("#geoPage").classList.remove("hidden"); };
}
const myEvents = () => (info && info.public ? load("myEvents", []) : []);

async function loadCalendar() {
  events = await api("/calendar").catch(() => events);
  events = [...events.filter((e) => !String(e.id).startsWith("my")), ...myEvents()].sort((a, b) => a.ts - b.ts);
  if (Paper.on && Paper.followEvents(events)) await loadEventRules(); // the server's engine does it on its own
  renderEcon();
  renderEventSelect();
  renderCalPage(); // the Calendar page opened before the events arrived
  panels.forEach((p) => p.drawMarkers());
}

// ================= markets page =================
let mktSort = { key: "volume", dir: -1 };
// the market picker's tabs (all, favourites, crypto, RWA) and categories, remembered; a search looks in every market
let mktTab = load("mktTab", "all"), mktCat = load("mktCat", "");
const mktInTab = (m) => (mktTab === "favs" ? favs.includes(m.symbol) : mktTab === "all" ? true : m.asset_type === mktTab);
function renderMarketFilters(q) {
  const scope = markets.filter(mktInTab);
  const cats = CATEGORIES.filter(([k]) => scope.some((m) => (m.categories || []).includes(k)));
  if (mktCat && !cats.some(([k]) => k === mktCat)) mktCat = "";
  $("#mktTabs").classList.toggle("off", !!q);
  $("#mktTabs").innerHTML = TABS.filter(([k]) => k !== "spread").map(([k, label]) => {
    const n = k === "all" ? markets.length : k === "favs" ? favs.filter((x) => bySymbol[x]).length : markets.filter((m) => m.asset_type === k).length;
    return `<button data-mtab="${k}" class="${mktTab === k ? "active" : ""}">${t(label)}<span>${n}</span></button>`;
  }).join("");
  $("#mktCats").innerHTML = `<button data-mcat="" class="${mktCat ? "" : "active"}">${t("Tutte")}</button>` +
    cats.map(([k, label, group], i) => (i && group !== cats[i - 1][2] ? '<i class="pk-cat-sep" aria-hidden="true"></i>' : "")
      + `<button data-mcat="${k}" class="${mktCat === k ? "active" : ""}">${t(label)}</button>`).join("");
}
function renderMarkets() {
  loadFarmRecent(); // the last 6 hours' funding
  const q = $("#mktSearch").value.trim().toUpperCase();
  renderMarketFilters(q);
  const rows = markets.filter((m) => (q ? m.symbol.includes(q) : mktInTab(m) && (!mktCat || (m.categories || []).includes(mktCat)))).map((m) => {
    const p = prices[m.id] || {};
    const x = farmOf(m);
    return { m, symbol: m.symbol, price: p.last || p.mark || 0, change: p.change || 0, volume: p.volume || m.volume_usd, oi: p.oi || 0, funding: p.funding || 0,
      past: x.past, hot: x.hot, x, day: farmDay(x.earn) };
  });
  rows.sort((a, b) => (a[mktSort.key] > b[mktSort.key] ? 1 : -1) * mktSort.dir);
  $("#mktTable tbody").innerHTML = rows.slice(0, 250).map((r) => `<tr data-sym="${r.symbol}">
      <td><button class="star${favs.includes(r.symbol) ? " on" : ""}" data-star="${r.symbol}">★</button></td>
      <td class="mk"><span class="sym">${ico(r.symbol)}${r.symbol}</span></td><td class="r">${fp(r.price, r.m)}</td><td class="r ${cls(r.change)}">${fpct(r.change)}</td>
      <td class="r">${fcompact(r.volume)}</td><td class="r">${fcompact(r.oi)}</td><td class="r ${r.funding < 0 ? "down" : ""}">${r.funding.toFixed(4)}%</td>
      <td class="r">${farmHours(r.past, r.hot)}</td>${farmDayCell(r.x)}
      <td class="r"><span class="open-btn">${t("Apri nel grafico →")}</span></td></tr>`).join("");
}

// ================= funding over the last 6 hours (the Markets page's columns) =================
// Lighter's funding is a % per hour, paid every hour: positive, longs pay shorts; negative, shorts pay longs.
// Besides the rate now, Markets shows the last 6 hours (from the server, read once an hour): how many of them
// were past FARM_MIN, and what the side that collects got a day on $1,000 on their average (the rate now
// until they arrive): a steadier guess than one hour, and below zero when the side mostly paid.
const FARM_MIN = 0.01; // % per hour
let farmRecent = { at: 0, hours: 6, rates: {} }, farmRecentAt = 0;

function loadFarmRecent() {
  if (Date.now() - farmRecentAt < 5 * 60000) return;
  farmRecentAt = Date.now();
  api("/funding_recent").then((r) => { farmRecent = r; if (curView === "markets") renderMarkets(); }).catch(() => { farmRecentAt = 0; });
}

// one mark per past hour, oldest first: filled when past FARM_MIN, in the colour of who collected it; then how many
function farmHours(past, hot) {
  const marks = past.map((x) => `<i class="${Math.abs(x) >= FARM_MIN ? (x > 0 ? "hot dn" : "hot up") : ""}" title="${x >= 0 ? "+" : "−"}${Math.abs(x).toFixed(4)}%"></i>`).join("");
  return `<span class="farm-hours">${marks}</span><span class="farm-hot">${past.length ? `${hot}/${past.length}` : "—"}</span>`;
}

// a market's funding now and in the last 6 hours: which side collects and what it got on average (% per hour)
function farmOf(m) {
  const p = prices[m.id] || {}, f = p.funding || 0, past = farmRecent.rates[m.id] || [];
  const hot = past.filter((x) => Math.abs(x) >= FARM_MIN).length;
  const avg = past.length ? past.reduce((s, x) => s + x, 0) / past.length : f;
  // positive funding: the shorts collect. Below FARM_MIN now, the rate now is too small to tell: the hours' average says
  const short = Math.abs(f) >= FARM_MIN || !past.length ? f > 0 : avg > 0;
  return { f, past, hot, short, earn: short ? avg : -avg };
}
// what the collecting side gets in a day on $1,000 (before fees)
const farmDay = (earn) => (1000 * earn / 100) * 24;
const farmDayCell = (x) => { const day = farmDay(x.earn);
  return `<td class="r ${day < 0 ? "down" : "up"}" title="${t("Lato che incassa")}: ${x.short ? "Short" : "Long"}">${day < 0 ? "−" : "+"}${fusd(Math.abs(day))}</td>`; };

// ================= automations =================
// events of the market chosen in the event-trade form, high impact for it first among those of the same day
function renderEventSelect() {
  const sel = $("#eventSelect");
  const keep = sel.value;
  const now = Date.now() / 1000;
  const m = byId[+$("#eventForm").elements.market_id.value];
  const sym = m && m.symbol;
  // an event trade fires at the event's time: earnings without a time can't be used
  sel.innerHTML = events.filter((e) => e.ts > now && e.impact !== "Holiday" && e.when !== "time not given" && (!sym || eventFor(e, sym))).map((e) =>
    `<option value="${e.id}">${new Date(e.ts * 1000).toLocaleString(LOCALE, { weekday: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })} · ${e.country ? e.country + " " : ""}${esc(e.title)} (${impactFor(e, sym)})${e.approx ? " · " + t("orario indicativo") : ""}</option>`).join("");
  if (keep && [...sel.options].some((o) => o.value === keep)) sel.value = keep;
}

function formToRule(form) {
  const out = {};
  for (const [k, v] of new FormData(form).entries()) {
    if (v === "" || form.querySelector(`[name="${k}"]`).closest(".hidden")) continue;
    out[k] = ["event_id", "mode"].includes(k) ? v : +v;
  }
  return out;
}

// every rule from /rules: on the server (the deck's own, or a visitor's with automations there) all kinds;
// in paper, the event trades (stops and exits come from the paper account itself)
let allRules = [];
async function loadRules() {
  const rules = info.trading ? await api("/rules").catch(() => null) : [];
  if (!rules) return;
  allRules = rules;
  renderMyAuto();
}

async function loadLimits() {
  const r = await api("/limits").catch(() => null);
  if (!r) return;
  loadLimits.last = r;
  const f = $("#limitsForm");
  for (const [k, v] of Object.entries(r.limits)) if (f.elements[k]) f.elements[k].value = v;
  for (const box of $$("[data-on]", f)) box.checked = !!r.limits.on[box.dataset.on];
  $("#hardCap").classList.toggle("hidden", !r.hard_cap_usd);
  if (r.hard_cap_usd) $("#hardCap").textContent = t("Tetto fisso del server: ${cap} per ordine (MAX_NOTIONAL_USD).", { cap: r.hard_cap_usd.toLocaleString("en-US") });
  $("#dailyPnl").textContent = info.trading && r.limits.on.daily_loss_pct && r.daily_pnl !== null ? t("PnL di oggi {pnl}", { pnl: fusd(r.daily_pnl) }) : t("facoltativi");
  info.limits = { ...info.limits, ...r.limits };
  renderLimitValues();
  renderAccount();
}

// next to each % limit: what it is worth in dollars right now; limits switched off are dimmed
function renderLimitValues() {
  const r = loadLimits.last;
  for (const box of $$("#limitsForm .field [data-on]")) box.closest(".field").classList.toggle("off", !box.checked);
  for (const el of $$("#limitsForm [data-eq]")) {
    const base = r && (el.dataset.eq === "daily_loss_pct" ? r.day_start_equity : r.equity);
    const pct = +$("#limitsForm").elements[el.dataset.eq].value;
    el.textContent = base && pct > 0 ? ` ≈ ${fusd((base * pct) / 100, 0)}` : "";
  }
}

// ---------- leverage: a wheel on the ticket's button ----------
// Mouse wheel or finger on the button turn a drum right there, no window to open: whole numbers and, beside them,
// tenths, like a date picker. Down towards the maximum, up towards 1x, and it stops dead at both ends; the tenths go
// round without end (.9 then .0, the whole number stays). A change is sent once the drum has rested for a moment, because on Lighter each one is a transaction; an order about to go
// out sends a waiting one first. Cross or isolated is a separate choice, always on the ticket's first row.
const LEV_ROW = 26, LEV_STEP_DEG = 20, LEV_SEND_MS = 800, LEV_IDLE_CLOSE_MS = 1400;
const LEV_RADIUS = LEV_ROW / (2 * Math.tan((LEV_STEP_DEG / 2) * Math.PI / 180));
const lev = { open: false, pinned: false, market: null, max: 1, cols: [{ pos: 0, target: 0, n: 1 }, { pos: 0, target: 0, n: 10 }], cross: true, raf: 0, last: 0,
  drag: null, sendTimer: 0, closeTimer: 0, snapTimer: 0, pending: null, sending: null, notice: null };
const levTenth = (v) => ((Math.round(v) % 10) + 10) % 10; // the tenths' column turns freely: its position can be any number
// how far row i is from the column's position: on the tenths, the short way round
const levGap = (k, pos, i) => (k ? ((((pos - i + 5) % 10) + 10) % 10) - 5 : pos - i);

// the market's settings, with a change that is on its way counted as made
function levSet(m) {
  const set = account && account.settings && account.settings[m.id];
  const p = lev.pending;
  if (!p || p.id !== m.id) return set;
  // the account showing it ends the wait, but not while an earlier change of ours may still be on its way over it
  const settled = !lev.lastSent || lev.lastSent.id !== p.id || (lev.lastSent.leverage === p.leverage && lev.lastSent.cross === p.cross);
  if ((settled && !lev.sendTimer && set && set.leverage === p.leverage && set.cross === p.cross) || Date.now() - p.at > 15000) { lev.pending = null; return set; }
  return { leverage: p.leverage, cross: p.cross };
}

function levMax(m) {
  const cap = info.limits && info.limits.on && info.limits.on.leverage_cap ? info.limits.leverage_cap : Infinity;
  return Math.max(1, Math.floor(Math.min(m.max_leverage || 50, cap)));
}

function levPlace() {
  const r = $("#tkLev").getBoundingClientRect(), box = $("#levDrum");
  // the drum's centre row sits on the button, as if the button had become the wheel
  const top = r.top + r.height / 2 - box.offsetHeight / 2;
  box.style.top = Math.max(4, Math.min(innerHeight - box.offsetHeight - 4, top)) + "px";
  // between Long and Short: it opens centred on the button
  const left = r.left + r.width / 2 - box.offsetWidth / 2;
  box.style.left = Math.max(4, Math.min(innerWidth - box.offsetWidth - 4, left)) + "px";
}

// what the two columns read; at the maximum there are no tenths left
const levAtMax = () => Math.round(lev.cols[0].pos) + 1 >= lev.max;
const levValue = () => +(Math.round(lev.cols[0].pos) + 1 + (levAtMax() ? 0 : levTenth(lev.cols[1].pos) / 10)).toFixed(1);

function levLoad(value) {
  const tenths = Math.round(Math.max(1, Math.min(lev.max, value)) * 10);
  lev.cols[0].pos = lev.cols[0].target = Math.floor(tenths / 10) - 1;
  lev.cols[1].pos = lev.cols[1].target = tenths % 10;
  lev.last = levValue();
}

function levOpen(pinned) {
  const m = activeMarket();
  if (!m || activePair()) return false;
  if (!info.trading) { toast(t("Sola lettura: nessuna API key"), true); return false; }
  if (lev.open) { lev.pinned = lev.pinned || pinned; return true; }
  const set = levSet(m);
  lev.market = m;
  lev.max = levMax(m);
  lev.cols[0].n = lev.max;
  lev.cross = set ? set.cross !== false : true;
  levLoad(set ? set.leverage : Math.min(m.default_leverage || 5, lev.max));
  lev.open = true;
  lev.pinned = pinned;
  $("#levCyl").innerHTML = lev.cols.map((c, k) => `<div class="lev-col" data-col="${k}">${Array.from({ length: c.n }, (_, i) => `<div class="lev-row" data-row="${i}">${k ? `.${i}x` : i + 1}</div>`).join("")}</div>`).join("");
  $("#levDrum").classList.remove("hidden");
  levPlace();
  levDraw();
  return true;
}

// the drum on the value it is heading for, at once
function levSettle() {
  if (!lev.open) return;
  lev.drag = null;
  for (const c of lev.cols) c.target = c.pos = Math.round(c.target);
  levDraw();
}

function levClose() {
  if (!lev.open) return;
  levSettle();
  lev.open = lev.pinned = false;
  cancelAnimationFrame(lev.raf);
  lev.raf = 0;
  clearTimeout(lev.closeTimer);
  clearTimeout(lev.snapTimer);
  $("#levDrum").classList.add("hidden");
  if (lev.sendTimer) levSend(); // what is showing is what gets set
  // the change made while it was open is told now, unless a newer one is on its way and will tell its own
  if (lev.notice && !lev.sending) toast(lev.notice, "ok");
  lev.notice = null;
}

function levDraw() {
  // at the maximum the tenths go back to .0 by themselves, the short way
  if (levAtMax() && lev.cols[1].target % 10 !== 0) { lev.cols[1].target = Math.round(lev.cols[1].target / 10) * 10; levAnimate(); }
  lev.cols.forEach((c, k) => {
    $$(`#levCyl .lev-col[data-col="${k}"] .lev-row`).forEach((el, i) => {
      const gap = levGap(k, c.pos, i), angle = gap * LEV_STEP_DEG;
      const seen = Math.abs(angle) < 80;
      el.style.visibility = seen ? "visible" : "hidden";
      if (!seen) return;
      el.style.transform = `translateZ(${-LEV_RADIUS}px) rotateX(${angle}deg) translateZ(${LEV_RADIUS}px)`;
      el.style.opacity = Math.max(0.12, Math.cos(angle * Math.PI / 180) ** 2);
      el.classList.toggle("on", Math.abs(gap) < 0.5);
    });
  });
  const value = levValue();
  if (value !== lev.last) {
    lev.last = value;
    levChanged();
    if (touchUI() && navigator.vibrate) navigator.vibrate(4); // a tick under the finger
  }
}

// the button and the ticket follow at once; the change goes out when the drum rests
function levChanged() {
  lev.pending = { id: lev.market.id, leverage: lev.last, cross: lev.cross, at: Date.now() };
  renderTicket();
  updateTicketSummary();
  clearTimeout(lev.sendTimer);
  lev.sendTimer = setTimeout(levSend, LEV_SEND_MS);
}

// cross or isolated: one click, one transaction, so it goes out at once at the leverage already set
function levMode(cross) {
  const m = activeMarket();
  if (!m || activePair()) return;
  if (!info.trading) return toast(t("Sola lettura: nessuna API key"), true);
  const set = levSet(m);
  if ((set ? set.cross !== false : true) === cross) return;
  lev.cross = cross;
  lev.market = m;
  const value = lev.open ? lev.last : set ? set.leverage : Math.min(m.default_leverage || 5, levMax(m));
  lev.pending = { id: m.id, leverage: value, cross, at: Date.now() };
  renderTicket();
  updateTicketSummary();
  levSend();
}

const levMoving = () => lev.cols.some((c) => c.pos !== c.target);

function levAnimate() {
  if (lev.raf || !lev.open) return;
  const step = () => {
    lev.raf = 0;
    if (!lev.open) return;
    for (const c of lev.cols) {
      c.pos += (c.target - c.pos) * 0.3;
      if (Math.abs(c.target - c.pos) < 0.004) c.pos = c.target;
    }
    levDraw();
    if (levMoving()) lev.raf = requestAnimationFrame(step);
  };
  lev.raf = requestAnimationFrame(step);
}

// whole numbers: a hard stop at both ends, nothing goes past them and nothing springs back. Tenths: no ends, but
// they stay on .0 at the maximum
const levClamp = (k, v) => (!k ? Math.max(0, Math.min(lev.cols[0].n - 1, v)) : levAtMax() ? Math.round(lev.cols[1].pos / 10) * 10 : v);

function levRest() {
  clearTimeout(lev.closeTimer);
  if (!lev.pinned) lev.closeTimer = setTimeout(levClose, LEV_IDLE_CLOSE_MS);
}

async function levSend() {
  clearTimeout(lev.sendTimer);
  // still turning, or held by a finger: only the value it comes to rest on goes out
  if (lev.open && (lev.drag || levMoving())) { lev.sendTimer = setTimeout(levSend, 200); return; }
  lev.sendTimer = 0;
  const p = lev.pending;
  if (!p) return;
  const m = byId[p.id], set = account && account.settings && account.settings[p.id];
  // compared with what was sent last, if it's so recent the account may not show it yet: going straight back still counts
  const sent = lev.lastSent && lev.lastSent.id === p.id && Date.now() - lev.lastSent.at < 15000 ? lev.lastSent : set;
  if (sent && sent.leverage === p.leverage && sent.cross === p.cross) { lev.pending = null; return; }
  lev.lastSent = { id: p.id, leverage: p.leverage, cross: p.cross, at: Date.now() };
  const run = api(`/leverage?market_id=${p.id}&leverage=${p.leverage}&cross=${p.cross}`, { method: "POST" }).then(() => {
    const said = t("{sym}: leva impostata a {lev}x {mode}", { sym: m.symbol, lev: p.leverage, mode: p.cross ? "cross" : "isolated" });
    if (lev.open) lev.notice = said; else toast(said, "ok"); // with the drum still open, only once it closes
    return true;
  }).catch((e) => {
    toast(e.message, true);
    if (lev.pending === p) lev.pending = null;
    lev.lastSent = null;
    const now = levSet(m);
    lev.cross = now ? now.cross !== false : true;
    if (lev.open && lev.market.id === p.id) { // back to what the account really has
      levLoad(now ? now.leverage : Math.min(m.default_leverage || 5, lev.max));
      levDraw();
    }
    renderTicket();
    updateTicketSummary();
    return false;
  });
  lev.sending = run;
  const ok = await run;
  if (lev.sending === run) lev.sending = null;
  return ok;
}

// before an order: a change still waiting or on its way has to land first. False when it failed.
async function levFlush() {
  levSettle();
  if (lev.sendTimer) return (await levSend()) !== false;
  if (lev.sending) return (await lev.sending) !== false;
  return true;
}

function wireLevWheel() {
  const btn = $("#tkLev"), box = $("#levDrum");
  const colOf = (el) => { const c = el && el.closest && el.closest(".lev-col"); return c ? +c.dataset.col : 0; }; // on the button: whole numbers
  const onWheel = (e) => {
    if (!levOpen(lev.pinned)) return;
    e.preventDefault();
    const k = colOf(e.target), c = lev.cols[k];
    const px = e.deltaMode === 1 ? e.deltaY * 33 : e.deltaMode === 2 ? e.deltaY * 300 : e.deltaY;
    c.target = levClamp(k, c.target + px / 100); // one notch of a mouse wheel is one step
    levAnimate();
    clearTimeout(lev.snapTimer);
    lev.snapTimer = setTimeout(() => { for (const x of lev.cols) x.target = Math.round(x.target); levAnimate(); }, 120); // a trackpad rests on a value
    levRest();
  };
  btn.addEventListener("wheel", onWheel, { passive: false });
  box.addEventListener("wheel", onWheel, { passive: false });

  // a finger, or the mouse held down: the drum follows it; a short flick carries on (whole numbers stop at the ends)
  const down = (e) => {
    if (e.button) return;
    const k = colOf(e.target);
    lev.drag = { k, y: e.clientY, from: lev.open ? lev.cols[k].target : null, moved: false, lastY: e.clientY, lastT: e.timeStamp, v: 0, target: e.target, onBtn: e.currentTarget === btn };
    e.currentTarget.setPointerCapture(e.pointerId);
  };
  const move = (e) => {
    const d = lev.drag;
    if (!d) return;
    if (!d.moved) {
      if (Math.abs(e.clientY - d.y) < 4) return;
      if (!levOpen(lev.pinned)) { lev.drag = null; return; }
      d.moved = true;
      if (d.from === null) d.from = lev.cols[d.k].target;
      clearTimeout(lev.closeTimer);
    }
    e.preventDefault();
    const c = lev.cols[d.k];
    c.target = c.pos = levClamp(d.k, d.from + (d.y - e.clientY) / LEV_ROW); // finger up: the rows go up, towards the maximum
    const dt = e.timeStamp - d.lastT;
    if (dt > 0) d.v = (d.lastY - e.clientY) / LEV_ROW / dt;
    d.lastY = e.clientY;
    d.lastT = e.timeStamp;
    levDraw();
  };
  const up = (e) => {
    const d = lev.drag;
    if (!d) return;
    lev.drag = null;
    if (!d.moved) { // a tap: on the button it opens or closes the drum, on a row it picks that row
      if (d.onBtn) { if (lev.open) levClose(); else levOpen(true); return; }
      const row = d.target.closest && d.target.closest("[data-row]");
      if (row) { const c = lev.cols[d.k], at = Math.round(c.pos); c.target = levClamp(d.k, at - levGap(d.k, at, +row.dataset.row)); levAnimate(); }
      return;
    }
    const flick = e.timeStamp - d.lastT < 80 ? d.v * 220 : 0, c = lev.cols[d.k];
    c.target = Math.round(levClamp(d.k, c.target + flick));
    levAnimate();
    levRest();
  };
  for (const el of [btn, box]) {
    el.addEventListener("pointerdown", down);
    el.addEventListener("pointermove", move);
    el.addEventListener("pointerup", up);
    el.addEventListener("pointercancel", () => { lev.drag = null; });
  }
  $("#tkMode").onclick = (e) => { const b = e.target.closest("[data-cross]"); if (b) levMode(b.dataset.cross === "1"); };
  btn.addEventListener("click", (e) => { if (e.detail === 0) { if (lev.open) levClose(); else levOpen(true); } }); // from the keyboard
  document.addEventListener("pointerdown", (e) => { if (lev.open && !e.target.closest("#levDrum, #tkLev")) levClose(); });
  document.addEventListener("keydown", (e) => {
    if (!lev.open) return;
    if (e.key === "Escape" || e.key === "Enter") { e.preventDefault(); e.stopPropagation(); levClose(); }
    else if (e.key === "ArrowUp" || e.key === "ArrowDown") {
      e.preventDefault();
      e.stopPropagation();
      lev.cols[0].target = levClamp(0, Math.round(lev.cols[0].target) + (e.key === "ArrowDown" ? 1 : -1));
      levAnimate();
      levRest();
    }
  }, true);
  window.addEventListener("resize", () => { if (lev.open) levPlace(); });
  document.addEventListener("scroll", () => { if (lev.open && !lev.drag) levPlace(); }, true);
}

async function toggleArmed(quiet = false) { // quiet: the switch in the top bar's panel, which already shows the new state
  if (autoBlocked()) { closeModeMenu(); return openAutoPitch($("#modeBtn"), "auto"); } // a browser key with no automations yet: what they bring
  if (toggleArmed.busy) return;
  const next = !info.armed;
  if (next && !askConfirm("armed", t("Conferma"))) return;
  // the click shows at once: the switches say what is happening until the server answers, then a toast says it's done
  const btns = $$('#armedBtn, [data-ax="armed"], #autoDoneArm, #keyAutoArm');
  toggleArmed.busy = true;
  for (const b of btns) {
    b.classList.add("b-busy");
    b.setAttribute("aria-busy", "true");
    ($("span", b) || b).textContent = next ? t("Accendo…") : t("Spengo…");
  }
  try {
    const r = await api(`/armed?armed=${next}`, { method: "POST" });
    renderArmed(r.armed);
    // the same words as the panel's; from the panel itself only into the bell's list, the panel already shows it
    const said = r.armed ? t("Automazioni accese. Le regole lavorano 24/7, anche a pagina chiusa.") : t("Automazioni spente. Regole in pausa. I tuoi ordini e gli stop su Lighter funzionano.");
    if (quiet) logNotice(said, ""); else toast(said);
  } catch (e) { renderArmed(info.armed); toast(e.message, true); }
  finally {
    toggleArmed.busy = false;
    for (const b of btns) { b.classList.remove("b-busy"); b.removeAttribute("aria-busy"); }
  }
}

function renderArmed(armed) {
  info.armed = armed;
  const b = $("#armedBtn");
  b.classList.toggle("on", armed);
  b.classList.toggle("b-brake", armed); // the rules for buttons that touch keys, Auto and real money: style.css, "b-"
  b.classList.toggle("b-arm", !armed);
  $("span", b).textContent = armed ? t("Spegni") : t("Accendi"); // in the panel, beside "Auto on / off": the action
  $("span", b).dataset.ck = "armed";
  renderKeyAutoArm();
  markConfirm();
  $("#autoState").textContent = armed ? t("Le automazioni sono attive: il server può inviare ordini.") : t("Interruttore generale spento: nessuna regola invia ordini.");
  // trailing controls say whether they're running
  if (account) renderPositions();
  if ($("#tkTrailBox").children.length) trailHint($("#tkTrailBox"));
  if (curView === "auto") renderAutoPage();
  renderModeMenu();
}

// ---------- one button for the mode, the keys and Auto ----------
// The top bar says how you are trading (Paper, Live, Live with Auto on); a click opens the panel with the
// Paper / Live switch, the browser key, the server key and the Auto switch first, the emergency brake.
const autoAvail = () => !document.body.classList.contains("no-auto") && (!info.public || browserKey()) && !autoBlocked();
function renderModeMenu() {
  const btn = $("#modeBtn");
  if (!btn) return;
  const pub = !!info.public, k = pub ? (Live.on && Live.info()) : info.trading && !Paper.on ? info : null;
  const live = !Paper.on && (pub ? Live.on : info.trading), auto = autoAvail() && !Paper.on;
  btn.classList.toggle("is-paper", Paper.on);
  btn.classList.toggle("is-live", live);
  btn.classList.toggle("is-auto", auto && !!info.armed);
  $(".dot", btn).className = "dot" + (Paper.on ? " paper" : live ? "" : " off");
  $("#modeText").innerHTML = Paper.on ? t("Paper") : !live ? t("Non collegato")
    : "Live" + (auto ? ` · Auto <span class="mb-auto">${info.armed ? "ON" : "OFF"}</span>` : "");
  btn.title = Paper.on ? t("Paper trading: prezzi veri, soldi finti") : live ? t("Modalità, chiavi e Auto") : t("Collega un'API key");
  // Auto, first: the switch itself is the old top-bar button, with its confirm
  $("#mmAuto").classList.toggle("hidden", !autoAvail());
  $("#mmAutoState").textContent = info.armed ? t("acceso") : t("spento");
  $("#mmAutoState").className = "mm-state " + (info.armed ? "up" : "muted");
  $("#mmAutoSub").textContent = info.armed ? t("Le regole lavorano 24/7, anche a pagina chiusa.") : t("Regole in pausa. I tuoi ordini e gli stop su Lighter funzionano.");
  // the mode
  $("#mmModeSub").textContent = paperOnly() ? t("Il trading reale arriva presto")
    : Paper.on ? t("Prezzi veri, soldi finti · {eq}", { eq: fusd(Paper.summary().equity, 0) })
    : live ? t("Ordini veri su Lighter") : t("Paper per provare, Live con una chiave del tuo conto.");
  $("#mmModeBtns").innerHTML = Paper.on ? `<button type="button" class="ghost b-manage" data-mm="paper">${t("Ricomincia o cambia saldo")}</button>` : "";
  // the key that trades: in this browser on the public site, on the server on your own deck
  const keyShow = pub ? !!info.browser_trading : true;
  $("#mmKey").classList.toggle("hidden", !keyShow);
  $("#mmKeyLab").textContent = pub ? t("Chiave del browser") : t("Chiave API");
  const kk = pub ? (Live.on && Live.info()) : info.account_index != null ? info : null;
  // the key in white, the account (once, the server key below is on the same one) and what the key does in grey
  $("#mmKeyText").textContent = kk ? (kk.api_key_index != null ? `API key #${kk.api_key_index}` : t("Account #{n}", { n: kk.account_index })) : t("Nessuna chiave collegata");
  $("#mmKeySub").textContent = kk ? (kk.api_key_index != null ? t("Account #{n}", { n: kk.account_index }) + " · " : "") + (pub ? t("Salvata in questo browser.") : t("Sul server di questo deck."))
    : pub ? t("Serve per fare trading sul tuo conto Lighter. Resta solo in questo browser.") : "";
  // on the public site Disconnect is right here (two clicks, the second confirms), beside the one Manage
  $("#mmKeyBtns").innerHTML = kk ? `<button type="button" class="ghost b-manage" data-mm="key">${t(pub && info.browser_automations ? "Gestisci le chiavi" : "Gestisci")}</button>`
      + (pub ? `<button type="button" class="ghost danger b-destroy" data-mm="disconnect" data-ck="disconnect">${t("Scollega")}</button>` : "")
    : `<button type="button" class="primary b-arm" data-mm="key">${t("Collega una chiave")}</button>`;
  // the second key, for the automations on the server (public site, with a browser key)
  const srv = pub && !!info.browser_automations && Live.on, a = srv ? Live.auto() : {};
  $("#mmSrv").classList.toggle("hidden", !srv);
  // with the server key in place, show API key #N in the same white style as the browser key, then the Auto switch
  const inSrv = srv && !!a.on, sw = $("#mmAuto");
  if (inSrv && sw.parentElement !== $("#mmSrv")) $("#mmSrv").appendChild(sw);
  if (!inSrv && sw.parentElement !== $("#modeMenu")) $("#modeMenu").appendChild(sw);
  sw.classList.toggle("mm-in", inSrv);
  $("#mmSrvText").classList.remove("hidden");
  if (srv) {
    $("#mmSrvText").textContent = a.on ? `API key #${a.api_key_index}` : t("Non attive");
    const enc = t("cifrata sul server");
    $("#mmSrvSub").textContent = a.on ? enc[0].toUpperCase() + enc.slice(1) + "." : t("Una seconda chiave, cifrata sul server: trailing, uscite a più livelli, Chase e Iceberg girano anche a pagina chiusa.");
    $("#mmSrvBtns").innerHTML = a.on ? "" : `<button type="button" class="primary b-arm" data-mm="srv">${t("Attiva le automazioni")}</button>`;
  }
  markConfirm();
}
function closeModeMenu() { $("#modeMenu").classList.add("hidden"); $("#modeBtn").setAttribute("aria-expanded", "false"); }
function openModeMenu() {
  for (const id of ["#themeMenu", "#langMenu", "#notifMenu", "#netMenu"]) $(id)?.classList.add("hidden");
  renderModeMenu();
  $("#modeMenu").classList.remove("hidden");
  $("#modeBtn").setAttribute("aria-expanded", "true");
  fitInView($("#modeMenu"));
}
function wireModeMenu() {
  $("#modeBtn").onclick = (e) => { e.stopPropagation(); $("#modeMenu").classList.contains("hidden") ? openModeMenu() : closeModeMenu(); };
  $("#modeMenu").addEventListener("click", (e) => {
    e.stopPropagation(); // stays open for the Auto switch and its confirm; the rest opens something else
    const b = e.target.closest("[data-mm], [data-acct]");
    if (!b) return;
    if (b.dataset.mm === "disconnect") { // stays open for the confirm; the second click disconnects
      if (askConfirm("disconnect", t("Conferma: scollega"))) { closeModeMenu(); disconnectBrowserKey(); }
      return;
    }
    closeModeMenu();
    if (b.dataset.mm === "paper") openPaperModal();
    if (b.dataset.mm === "key") openKeyDialog();
    if (b.dataset.mm === "srv") { openKeyDialog(); $("#keyAuto").scrollIntoView({ block: "nearest" }); }
  });
  document.addEventListener("click", (e) => { if (!e.target.closest("#modeMenu")) closeModeMenu(); });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !$("#modeMenu").classList.contains("hidden")) { closeModeMenu(); $("#modeBtn").focus(); } });
}

// ================= activity log =================
let logSeq = 0;
// The engine's and the browser key's notes are written for a log file; here the usual ones become a market and a
// plain sentence. Anything else shows as it was written. null: a line that only repeats the next one.
const LOG_NOT_MARKETS = new Set(["SL", "TP", "BE", "LONG", "SHORT", "RFQ", "API", "PNL", "ATR", "TWAP", "AUTO", "STOP", "ON", "OFF"]);
const LOG_LINES = [
  [/^rule \w+ added: \S+ managed stop: /, () => null],
  [/^(\S+) managed stop: (.+): position closed$/, (m) => ({ sym: m[1], text: t("Posizione chiusa, trailing SL finito") })],
  [/^(\S+) managed stop: (.+?)(?: \(from the \w+\))?$/, (m) => ({ sym: m[1], text: t("Trailing SL impostato: {d}", { d: logTrail(m[2]) }) })],
  [/^(\S+) managed stop removed/, (m) => ({ sym: m[1], text: t("Trailing SL tolto: lo stop già piazzato resta su Lighter") })],
  [/^(\S+) stop placed @ ([\d.]+) for -?([\d.]+)$/, (m) => ({ sym: m[1], text: t("Stop piazzato a {p}", { p: logPx(m[2], m[1]) }) })],
  [/^(\S+) stop -> ([\d.]+) \(best/, (m) => ({ sym: m[1], text: t("Stop spostato a {p}", { p: logPx(m[2], m[1]) }), group: "move:" + m[1] })],
  [/^(\S+) TP(\d+) placed @ ([\d.]+) for/, (m) => ({ sym: m[1], text: t("TP{n} piazzato a {p}", { n: m[2], p: logPx(m[3], m[1]) }) })],
  [/^(\S+) TP1 filled: stop to breakeven$/, (m) => ({ sym: m[1], text: t("TP1 eseguito: stop a breakeven") })],
  [/^automations ARMED$/, () => ({ text: t("Auto acceso") })],
  [/^automations DISARMED/, () => ({ text: t("Auto spento") })],
  [/^automations turned on with API key #(\d+)$/, (m) => ({ text: t("Automazioni attivate con l'API key #{n}", { n: m[1] }) })],
  [/^browser key #(\d+) connected to account #(\d+)$/, (m) => ({ text: t("API key #{n} collegata al conto #{a}", { n: m[1], a: m[2] }) })],
  [/^(?:manual )?(market|limit) (buy|sell) ([\d.]+) (\S+) @ ~?([\d.]+)(.*)$/, (m) => ({ sym: m[4], text: `${m[2] === "buy" ? "Buy" : "Sell"} ${m[3]} · ${m[1]} @ ${logPx(m[5], m[4])}${m[6]}` })],
  [/^(?:manual )?close (\d+)% (\S+) \(-?([\d.]+)\)$/, (m) => ({ sym: m[2], text: t("Chiuso il {f}% della posizione", { f: m[1] }) })],
  [/^cancel (\S+) order \S+: Lighter status \d+$/, (m) => ({ sym: m[1], text: t("Ordine annullato") })],
  [/^(\S+) filled in (\d+) ms$/, (m) => ({ sym: m[1], text: t("Eseguito in {n} ms", { n: m[2] }) })],
  [/^cancelled all open orders$/, () => ({ text: t("Annullati tutti gli ordini aperti") })],
];
const logPx = (v, sym) => fp(+v, bySymbol[sym]);
const logTrail = (d) => d.replace(/\btrail /, "").replace(" from PnL +0%", "").replace(/ from PnL \+([\d.]+)%/, (_, p) => " " + t("da PnL +{p}%", { p }));
function logLine(msg) {
  for (const [re, make] of LOG_LINES) { const m = msg.match(re); if (m) return make(m); }
  const text = msg.replace(/^Paper: /, "");
  const sym = (text.match(/\b[A-Z0-9]{2,}(?:\/[A-Z0-9]{2,})?\b/g) || []).find((s) => !LOG_NOT_MARKETS.has(s) && (bySymbol[s] || pairOf(s)));
  return { sym, text: text.charAt(0).toUpperCase() + text.slice(1) };
}
function logTime(ts) {
  const d = new Date(ts * 1000), today = d.toDateString() === new Date().toDateString();
  return (today ? "" : d.toLocaleDateString(LOCALE, { day: "numeric", month: "short" }) + " ") + d.toLocaleTimeString(LOCALE);
}
function addLogs(entries) {
  entries = entries.filter((l) => l.seq > logSeq);
  if (!entries.length) return;
  logSeq = entries[entries.length - 1].seq;
  for (const box of [$("#btab-log"), $("#activityLog")]) {
    if (!box.querySelector(".xl-head")) box.innerHTML = `<div class="xl xl-head"><span>${t("Ora")}</span><span>${t("Mercato")}</span><span>${t("Evento")}</span></div>`;
    const head = box.firstElementChild;
    for (const l of entries) {
      const x = logLine(l.msg);
      if (!x) continue;
      // a trailing stop on the move: one row that follows it, with how many times it moved
      const prev = head.nextElementSibling, same = x.group && prev && prev.dataset.group === x.group;
      const n = same ? +prev.dataset.n + 1 : 1, row = same ? prev : document.createElement("div");
      row.className = "xl" + (l.level === "error" ? " error" : "");
      Object.assign(row.dataset, { group: x.group || "", n });
      const pr = x.sym && pairOf(x.sym);
      const icon = !x.sym ? "" : pr ? `<span class="pair-ico">${ico(pr[0].symbol, "xs")}${ico(pr[1].symbol, "xs")}</span>` : ico(x.sym, "xs");
      row.innerHTML = `<time>${logTime(l.ts)}</time><span class="xl-mk">${x.sym ? icon + esc(x.sym) : ""}</span><span title="${esc(l.msg)}">${esc(x.text)}${n > 1 ? ` <small>×${n}</small>` : ""}</span>`;
      if (!same) head.after(row);
    }
    while (box.children.length > 300) box.lastChild.remove();
  }
  loadRules();
  loadEventRules();
}

// ================= live socket =================
let wsDownAt = 0, onWake = null;
function connect() {
  const ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws?token=${encodeURIComponent(TOKEN)}`);
  ws.onopen = () => {
    setStatus(true);
    if (wsDownAt && Date.now() - wsDownAt > 15000 && onWake) onWake();
    wsDownAt = 0;
  };
  // ticks that piled up while the page was frozen (a background tab, a computer asleep) come in all at once:
  // only the newest is applied, with the log lines of all of them, instead of playing them back one by one
  let queued = null;
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.type !== "tick") return;
    if (queued) { msg.logs = [...(queued.logs || []), ...(msg.logs || [])]; queued = msg; return; }
    queued = msg;
    setTimeout(() => { const m = queued; queued = null; onTick(m); }, 0);
  };
  ws.onclose = () => { if (!wsDownAt) wsDownAt = Date.now(); setStatus(false); setTimeout(connect, 2000); };
}
// a tick: from the live socket every second, or the snapshot the page asked for while it opened
function onTick(msg) {
    prices = msg.prices;
    lastTick = Date.now();
    if (Live.on) {
      const a = Live.auto();
      msg.account = Live.account();
      msg.stops = a.stops || {};
      msg.exits = a.exits || {};
      msg.working = a.working || {};
      msg.logs = Live.logs(logSeq);
      msg.armed = !!a.armed;
      document.body.classList.toggle("browser-auto", !!a.on);
      renderOldKeys();
      if (Live.tick()) { fetchOpenOrders(true).catch(() => {}); if (!$("#btab-trades").classList.contains("hidden")) loadTrades(); }
    } else if (Paper.on) {
      const moved = Paper.tick();
      msg.account = Paper.account();
      msg.stops = Paper.stops();
      msg.exits = Paper.exits();
      msg.logs = Paper.logs(logSeq);
      if (moved) { fetchOpenOrders(true).catch(() => {}); if (!$("#btab-trades").classList.contains("hidden")) loadTrades(); }
    }
    const stopsChanged = JSON.stringify(msg.stops || {}) !== JSON.stringify(stops) || JSON.stringify(msg.exits || {}) !== JSON.stringify(exits);
    stops = msg.stops || {};
    exits = msg.exits || {};
    working = msg.working || {};
    const accChanged = stopsChanged || JSON.stringify(msg.account) !== JSON.stringify(account);
    account = msg.account;
    accountPageFollow();
    favTraded();
    panels.forEach((p) => p.tick());
    renderMarketBar();
    renderTicker();
    renderTitle();
    updateTicketSummary();
    if (accChanged) renderAccount();
    if (stopsChanged && curView === "auto") renderMyAuto();
    else if (account) renderPositions();
    if (msg.armed !== info.armed) renderArmed(msg.armed);
    if (msg.logs.length) addLogs(msg.logs);
    checkAlerts();
    checkAutoAlerts();
    if (!$("#view-markets").classList.contains("hidden") && Date.now() - (renderMarkets.at || 0) > 2000) {
      renderMarkets.at = Date.now();
      renderMarkets();
    }
}

let feedOk = false;
function setStatus(ok) {
  feedOk = ok;
  // shown only while the live prices are cut off (the footer already says they're live)
  $("#statusPill").innerHTML = `<i class="dot warn"></i><span>${t("Riconnessione…")}</span>`;
  $("#statusPill").classList.toggle("hidden", ok);
}

// ================= automations page =================
// What the automations are, and how far they run from Lighter: the server's round trip to Lighter (its price
// feed's keepalive ping and Lighter's recent answer times), next to this browser's own trip to Lighter and
// to LighterDeck, measured when the page opens. The rules and limits forms are the personal deck's, live only.
const autoOpsShown = () => !info.public && !Paper.on;
const lat = { ws: null, api: null, you: null, deck: null, loc: "", at: 0 };
const fmtMs = (v) => (v === null || v === undefined ? "—" : `${v < 10 ? v.toFixed(1) : Math.round(v)}<small>ms</small>`);
function renderLatency() {
  $("#latWs").innerHTML = fmtMs(lat.ws);
  $("#latApi").innerHTML = fmtMs(lat.api);
  $("#latYou").innerHTML = fmtMs(lat.you);
  $("#latDeck").innerHTML = fmtMs(lat.deck);
  // the median of your last market orders
  const took = Live.fillTimes().sort((a, b) => a - b);
  $("#latFill").innerHTML = fmtMs(took.length ? took[took.length >> 1] : null);
  $("#latFillNote").textContent = took.length ? t("dall'invio all'esecuzione, mediana degli ultimi {n}: comprende il ritardo che Lighter dà al tuo tipo di conto", { n: took.length })
    : t("compare dopo il primo ordine market con la chiave in questo browser");
  if (lat.fast) $("#axNote").textContent = t("Il motore reagisce a ogni cambio del miglior prezzo nel book dei mercati con una regola attiva, cioè ogni pochi millisecondi; il conto si rilegge ogni 3 secondi e uno stop si sposta al massimo una volta al secondo.");
  renderWhere();
}
// where the automations run, measured: the badge next to the title, and the hero's two trips to Lighter
const msTxt = (v) => (v < 10 ? v.toFixed(1) : String(Math.round(v)));
const nearLighter = () => lat.ws !== null && lat.ws < 50; // a deck run far from Lighter makes no "next door" claim
// the place with its country's flag, drawn (Windows shows a flag emoji as two letters)
const FLAGS = { jp: '<svg class="flag" viewBox="0 0 30 20" aria-label="Japan" role="img"><rect width="30" height="20" fill="#fff"/><circle cx="15" cy="10" r="6" fill="#bc002d"/></svg>' };
const placeHtml = (loc) => esc(loc) + (/tokyo|osaka|japan|giappone/i.test(loc) ? FLAGS.jp : "");
function renderWhere() {
  const where = $("#axWhere");
  where.classList.toggle("hidden", lat.ws === null);
  if (lat.ws !== null) where.innerHTML = (lat.loc ? placeHtml(lat.loc) + " · " : "") + esc(t("{ms} ms da Lighter", { ms: msTxt(lat.ws) }));
  $("#axHeroTitle").innerHTML = lat.ws !== null && !nearLighter() ? esc(t("Le tue automazioni girano sul server di LighterDeck."))
    : lat.loc ? esc(t("Le tue automazioni girano a {loc}, accanto a Lighter.")).split("{loc}").join(placeHtml(lat.loc)) : esc(t("Le tue automazioni girano accanto a Lighter."));
  $("#axFromDeck").innerHTML = lat.loc ? `LighterDeck · ${placeHtml(lat.loc)}` : "LighterDeck";
  $("#axMsDeck").innerHTML = fmtMs(lat.ws);
  $("#axMsYou").innerHTML = fmtMs(lat.you);
  // bars to scale against the longer trip, with a sliver left so the short one still shows
  const top = Math.max(lat.ws || 0, lat.you || 0) || 1;
  $("#axBarDeck").style.width = lat.ws === null ? "0" : Math.max(2, (lat.ws / top) * 100) + "%";
  $("#axBarYou").style.width = lat.you === null ? "0" : Math.max(2, (lat.you / top) * 100) + "%";
  const x = lat.ws && lat.you !== null && nearLighter() ? Math.round(lat.you / lat.ws) : 0;
  $("#axX").innerHTML = x >= 2 ? t("<b>{x}×</b> più vicino a Lighter di te", { x }) : "";
}
// the fastest of a few back-to-back requests: the first one also pays for opening the connection
async function timeFetch(url, n = 4) {
  let best = null;
  for (let i = 0; i < n; i++) {
    const t0 = performance.now();
    try { await fetch(url, { cache: "no-store", signal: AbortSignal.timeout(8000) }); } catch { continue; }
    const d = performance.now() - t0;
    if (i > 0 || n === 1) best = best === null ? d : Math.min(best, d);
  }
  return best;
}
// the Automations page's MCP band: this site's own endpoint (Core or Robinhood), copied with a click
{
  const el = $("#axMcpUrl"), url = `${location.origin}/mcp`;
  if (el) {
    el.textContent = url;
    $("#axMcpCopy").addEventListener("click", () => navigator.clipboard.writeText(url)
      .then(() => toast(t("Indirizzo copiato"), "ok")).catch(() => toast(url)));
  }
}
async function loadServerLatency() {
  const r = await api("/latency").catch(() => null);
  if (!r) return;
  Object.assign(lat, { ws: r.ws_ms, api: r.api_ms, loc: r.location || "", fast: !!r.engine_fast, at: Date.now() });
  renderLatency();
  renderFooterLatency();
}
// the status bar: the server's round trip to Lighter, on every page
function renderFooterLatency() {
  const el = $("#sbLat");
  el.classList.toggle("hidden", lat.ws === null);
  if (lat.ws === null) return;
  const ms = msTxt(lat.ws);
  el.textContent = lat.loc && nearLighter() ? `${lat.loc} · ` + t("{ms} ms da Lighter", { ms }) : t("Server → Lighter {ms} ms", { ms });
}
let latBusy = false;
async function measureLatency() {
  if (latBusy) return;
  latBusy = true;
  try {
    await loadServerLatency();
    lat.deck = await timeFetch("/api/latency");
    renderLatency();
    // a tiny call Lighter always answers itself: its root page comes from the nearest CDN cache instead
    if (info.lighter_url) lat.you = await timeFetch(info.lighter_url + "/api/v1/nextNonce?account_index=0&api_key_index=0");
    lat.at = Date.now();
    renderLatency();
  } finally {
    latBusy = false;
  }
}
function renderAutoPage() {
  $("#autoOps").classList.toggle("hidden", !autoOpsShown());
  $$("#view-auto .deck-card").forEach((c) => c.classList.toggle("hidden", !!info.public)); // pairs: the deck only
  const a = Live.on ? Live.auto() : {};
  const autoBtn = () => `<button type="button" class="${info.armed ? "ghost b-brake" : "primary b-arm"}" data-ax="armed" data-ck="armed"${info.armed ? ` title="${t("Nessuna regola invia ordini. Gli stop già su Lighter restano.")}"` : ""}>${info.armed ? t("Spegni Auto") : t("Accendi Auto")}</button>`;
  let title, text, btns = "";
  if (Paper.on) {
    title = t("Paper trading: le automazioni girano in questa pagina");
    text = t("Con soldi simulati, solo mentre LighterDeck è aperto.") + (info.public ? " " + (info.browser_automations
      ? t("Con una chiave collegata girano sul server di LighterDeck, anche a pagina chiusa.") : t("Collega una chiave per usarle con il tuo conto Lighter.")) : "");
    if (info.public) btns = `<button class="primary b-arm" type="button" data-ax="key">${t("Collega una chiave")}</button>`;
  } else if (!info.public) {
    title = info.armed ? `<span class="on">${t("Auto acceso")}</span>` : t("Auto spento");
    text = t("Il motore di questo deck gira sul server: le regole partono anche a pagina chiusa, quando Auto è acceso.");
    btns = autoBtn();
  } else if (!Live.on) {
    title = t("Prova le automazioni");
    text = t("Collega una chiave per usarle con il tuo conto Lighter, oppure provale in paper.");
    btns = `<button class="primary b-arm" type="button" data-ax="key">${t("Collega una chiave")}</button>`;
  } else if (!info.browser_automations) {
    title = t("Automazioni sul server non disponibili");
    text = t("Su questo sito le automazioni sul server non sono attive: ordini, SL e TP restano su Lighter.");
  } else if (!a.on) {
    title = t("Porta le automazioni sul server");
    text = t("Affida al server una seconda chiave API, cifrata: le automazioni partono da lì, a pochi millisecondi da Lighter, anche a pagina chiusa. Puoi cancellarla quando vuoi.");
    btns = `<button class="primary b-arm" type="button" data-ax="key">${t("Attiva le automazioni")}</button>`;
  } else {
    title = info.armed ? `<span class="on">${t("Attive sul server, Auto acceso")}</span>` : t("Attive sul server, Auto spento");
    text = t("La tua chiave per le automazioni (API key #{n}) è sul server, cifrata. Con Auto spento nessuna regola invia ordini.", { n: a.api_key_index });
    btns = autoBtn() + `<button class="ghost b-manage" type="button" data-ax="panel">${t("Gestisci la chiave")}</button>`;
  }
  $("#axCta").innerHTML = `<div class="ax-cta-text"><b>${title}</b><p>${text}</p></div>${btns ? `<div class="ax-cta-btns">${btns}</div>` : ""}`;
  // one head for everyone (where they run, the trips to Lighter); whoever could bring the automations to the
  // server and hasn't yet gets the way in and the VPS comparison, the others the server's state and its switch
  const pitch = !!info.public && !!info.browser_automations && !(Live.on && a.on);
  $("#axPitch").classList.toggle("hidden", !pitch);
  $("#view-auto").classList.toggle("pitch", pitch);
  $("#view-auto").classList.toggle("no-server", !!info.public && !info.browser_automations); // nothing runs there
  $("#axCta").classList.toggle("hidden", pitch);
  { const tiles = $$("#axHeroLat .ax-tile"); if (tiles[0] && !tiles[0].title) tiles.forEach((x) => { x.title = $("small", x)?.textContent || ""; }); }
  $("#axMine").classList.toggle("hidden", pitch && !myAutomations().length);
  if (pitch) $("#axHeroBtns").innerHTML = `<button class="primary b-arm" type="button" data-ax="key">${Live.on ? t("Attiva le automazioni") : t("Collega una chiave")}</button>`
    + (!Live.on && !Paper.on ? `<button class="ghost" type="button" data-ax="paper">${t("Provale in paper")}</button>` : "");
  markConfirm();
  renderMyAuto();
  renderLatency();
}

// ---------- the list of the automations at work: one row each, with pause and remove where they apply ----------
const WORK_NAME = { chase: "Chase Limit", iceberg: "Iceberg" };
function myAutomations() {
  const rows = [], onServer = !Paper.on;
  const ruleOf = (type, mid) => allRules.find((r) => r.type === type && r.market_id === mid);
  // managed stops and trailing: from the account's stops, with their level now
  for (const [id, s] of Object.entries(stops)) {
    const m = byId[id];
    if (!m) continue;
    const trail = s.trail_pnl || s.trail_pct || s.trail_price || s.trail_atr;
    const parts = [];
    if (s.initial_stop_pct) parts.push(t("stop iniziale {p}%", { p: s.initial_stop_pct }));
    if (trail) parts.push(t("trailing {d}", { d: trailLabel(s, m) }) + (s.trail_activate_pct ? " " + t("da PnL +{p}%", { p: s.trail_activate_pct }) : ""));
    if (s.breakeven_at_pct) parts.push(t("breakeven a PnL +{p}%", { p: s.breakeven_at_pct }));
    if (s.be_now) parts.push(t("a breakeven dopo il TP1"));
    const rule = onServer && s.id ? s.id : null;
    rows.push({ key: "stop:" + id, m, name: trail ? t("Trailing SL") : t("Stop gestito"), detail: parts.join(" · "),
      status: s.stop ? t("stop a {p}", { p: fp(s.stop, m) }) : t("in attesa"), enabled: s.enabled !== false, rule, remove: { stop: id } });
  }
  // scaled exits
  for (const [id, x] of Object.entries(exits)) {
    const m = byId[id];
    if (!m) continue;
    const done = x.levels.filter((l) => l.done).length, rule = onServer ? ruleOf("exit_plan", +id) : null;
    rows.push({ key: "exit:" + id, m, name: t("Uscite scalari"),
      detail: x.levels.map((l, i) => `TP${i + 1} ${fsize(l.qty, m)} @ ${fp(l.price, m)}${l.done ? " ✓" : ""}`).join(" · ") + (x.be_after_tp1 ? " · " + t("breakeven dopo il TP1") : ""),
      status: t("{d} di {n} eseguiti", { d: done, n: x.levels.length }), enabled: rule ? rule.enabled !== false : true, rule: rule && rule.id,
      remove: rule ? { rule: rule.id } : null, keepNote: !rule });
  }
  // event trades and the worked orders the server keeps as rules
  for (const r of allRules) {
    const m = byId[r.market_id];
    if (!m) continue;
    if (r.type === "event_trade") {
      const live = ["waiting", "window"].includes(r.status);
      const when = new Date(r.event_ts * 1000).toLocaleString(LOCALE, { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
      const mode = { breakout: "Breakout", long: "Long", short: "Short" }[r.mode] || r.mode;
      rows.push({ key: "rule:" + r.id, m, name: t("Trade su evento"),
        detail: `${mode} ${fusd(r.size_usd, 0)} · ${esc(r.event_title || "")} · ${when}${r.stop_pct ? ` · SL ${r.stop_pct}%` : ""}${r.tp_pct ? ` · TP ${r.tp_pct}%` : ""}${r.max_spread_pct ? ` · spread ≤ ${r.max_spread_pct}%` : ""}`,
        status: t(EV_STATUS[r.status] || r.status), enabled: r.enabled !== false, rule: live ? r.id : null, remove: { rule: r.id }, past: !live });
    } else if (WORK_NAME[r.type]) {
      const side = r.side > 0 ? "Buy" : "Sell", st = r.state || {};
      rows.push({ key: "rule:" + r.id, m, name: WORK_NAME[r.type],
        detail: `${side} ${fsize(r.qty, m)}${r.type === "iceberg" ? ` @ ${fp(r.price, m)} · ${t("{p}% alla volta", { p: r.slice_pct })}` : r.cap ? ` · ${t("fino a {p}", { p: fp(r.cap, m) })}` : ""}`,
        status: t("{f} di {q} eseguiti", { f: fsize(st.filled || 0, m), q: fsize(r.qty, m) }), enabled: r.enabled !== false, rule: r.id,
        remove: { rule: r.id, order: st.order_index != null ? { market_id: r.market_id, order_index: st.order_index } : null } });
    }
  }
  // in paper the worked orders are orders of the paper account
  if (Paper.on) {
    for (const o of Object.values(openOrders).flat()) {
      const w = o.working, m = byId[o.market_id];
      if (!w || !m) continue;
      rows.push({ key: `work:${o.market_id}:${o.order_index}`, m, name: WORK_NAME[w.kind] || w.kind,
        detail: `${o.is_ask ? "Sell" : "Buy"} ${fsize(w.qty, m)} @ ${fp(o.price, m)}`, status: t("{f} di {q} eseguiti", { f: fsize(w.filled || 0, m), q: fsize(w.qty, m) }),
        enabled: true, remove: { order: { market_id: o.market_id, order_index: o.order_index } } });
    }
  }
  return rows;
}

function renderMyAuto() {
  const box = $("#myAuto");
  if (!box) return;
  const rows = myAutomations(), active = rows.filter((r) => !r.past).length;
  $("#myAutoCount").textContent = active ? t(active === 1 ? "{n} attiva" : "{n} attive", { n: active }) : "";
  if (!info.trading) { box.innerHTML = `<div class="ma-empty">${t("Collega una chiave o passa al paper trading per impostare automazioni.")}</div>`; return; }
  if (!rows.length) {
    box.innerHTML = `<div class="ma-empty"><span>${t("Nessuna automazione attiva: le imposti dal ticket o dal calendario.")}</span>
      <div class="ma-go"><button class="ghost" type="button" data-ma-go="trade">${t("Vai al Trade")}</button><button class="ghost" type="button" data-ma-go="cal">${t("Apri il calendario")}</button></div></div>`;
    return;
  }
  const html = rows.map((r) => `<div class="ma-row${r.enabled ? "" : " paused"}${r.past ? " past" : ""}">
      <span class="ma-where">${r.past ? "" : runsIcon("auto")}</span>
      <div class="ma-main">
        <div class="ma-t"><b>${esc(r.name)}</b><span class="ma-mk">${ico(r.m.symbol, "sm")}${esc(r.m.symbol)}</span><span class="ma-st">${r.enabled ? esc(r.status) : t("in pausa")}</span></div>
        <div class="ma-d">${r.detail}${r.keepNote ? ` · <span class="muted">${t("si tolgono annullando i TP in Ordini")}</span>` : ""}</div>
      </div>
      <div class="ma-act">${r.rule && !r.past ? `<button class="ghost" type="button" data-ma-pause="${esc(r.key)}">${r.enabled ? t("Pausa") : t("Riattiva")}</button>` : ""}${
        r.remove ? `<button class="ghost danger" type="button" data-ma-del="${esc(r.key)}" data-ck="ma:${esc(r.key)}">${r.past ? t("Togli") : t("Rimuovi")}</button>` : ""}</div>
    </div>`).join("");
  if (box.dataset.html === html) return;
  box.dataset.html = html;
  box.innerHTML = html;
  markConfirm();
}

async function onMyAuto(e) {
  const go = e.target.closest("[data-ma-go]");
  if (go) return switchView(go.dataset.maGo);
  const p = e.target.closest("[data-ma-pause]"), d = e.target.closest("[data-ma-del]");
  const row = (p || d) && myAutomations().find((r) => r.key === (p || d).dataset[p ? "maPause" : "maDel"]);
  if (!row) return;
  try {
    if (p) {
      await api(`/rules/${encodeURIComponent(row.rule)}`, { method: "PATCH", body: JSON.stringify({ enabled: !row.enabled }) });
    } else {
      if (!askConfirm(`ma:${row.key}`, t("Conferma"))) return;
      const rm = row.remove;
      if (rm.order) await api(`/cancel_order?market_id=${rm.order.market_id}&order_index=${rm.order.order_index}`, { method: "POST" }).catch(() => {});
      if (rm.stop) await api(`/trail/${rm.stop}`, { method: "DELETE" });
      else if (rm.rule) await api(`/rules/${encodeURIComponent(rm.rule)}`, { method: "DELETE" });
      toast(rm.stop ? t("Automazione rimossa: lo stop già su Lighter resta all'ultimo livello.") : rm.order ? t("Automazione rimossa e ordine annullato.") : t("Automazione rimossa."));
    }
  } catch (x) { toast(x.message, true); }
  eventRules = [];
  await Promise.all([loadRules(), loadEventRules(), fetchOpenOrders(true).catch(() => {})]);
  if (Paper.on) { stops = Paper.stops(); exits = Paper.exits(); }
  renderMyAuto();
  renderPositions();
}

function wireAutoPage() {
  $("#axHeroBtns").addEventListener("click", (e) => {
    if (e.target.closest('[data-ax="key"]')) openKeyDialog();
    if (e.target.closest('[data-ax="paper"]')) { setPaper(true); toast(t("Paper trading"), false, "ON", "tb-paper"); renderAutoPage(); }
  });
  $("#axCta").addEventListener("click", (e) => {
    if (e.target.closest('[data-ax="key"]')) openKeyDialog();
    if (e.target.closest('[data-ax="panel"]')) { e.stopPropagation(); openModeMenu(); } // the top bar's panel: mode, keys and Auto
    if (e.target.closest('[data-ax="armed"]')) toggleArmed();
  });
  $("#myAuto").addEventListener("click", onMyAuto);
  loadServerLatency();
  setInterval(() => { if (!document.hidden) loadServerLatency(); }, 10000); // the server's figures move on (status bar too)
}

// ================= changelog page =================
// The story so far, from changelog.json (written in English, newest first): a numbers strip, a timeline
// of the releases with their groups of changes, and an index on the left that follows the scroll.
let changelog = null;
function loadChangelog() {
  if (changelog) { renderChangelog(); return; }
  fetch("changelog.json?v=8").then((r) => r.json()).then((d) => { changelog = d; renderChangelog(); }).catch(() => {});
}
// **bold**, *highlight*, `code`
const logMd = (s) => esc(s).replace(/\*\*(.+?)\*\*/g, "<b>$1</b>").replace(/\*(.+?)\*/g, "<i>$1</i>").replace(/`(.+?)`/g, "<code>$1</code>");
const logDay = (d) => new Date(d + "T12:00:00Z");
const logDate = (d, o = { day: "numeric", month: "short", year: "numeric" }) => logDay(d).toLocaleDateString(LOCALE, o);
function logItems(items) {
  return `<ul>${items.map((it) => {
    if (typeof it === "string") return `<li>${logMd(it)}</li>`;
    const table = it.table ? `<table class="log-table"><thead><tr>${it.table.head.map((h) => `<th>${esc(h)}</th>`).join("")}</tr></thead>
      <tbody>${it.table.rows.map((r) => `<tr>${r.map((c) => `<td>${esc(c)}</td>`).join("")}</tr>`).join("")}</tbody></table>` : "";
    return `<li>${logMd(it.t)}${it.sub ? logItems(it.sub) : ""}${table}</li>`;
  }).join("")}</ul>`;
}
function renderChangelog() {
  const d = changelog;
  if (!d) return;
  const rels = d.releases, shipped = rels.filter((r) => r.v), latest = shipped[0], next = rels.find((r) => !r.v);
  const count = (items) => items.reduce((n, it) => n + 1 + (typeof it === "object" && it.sub ? count(it.sub) : 0), 0);
  const nextCount = typeof info.commits_since_release === "number"
    ? info.commits_since_release
    : (next ? next.groups.reduce((n, g) => n + count(g.items), 0) : 0);
  $("#logLang").classList.toggle("hidden", LANG === "en");
  $("#logStats").innerHTML = [
    [t("Ultima versione"), "v" + latest.v, logDate(latest.date)],
    [t("In arrivo"), nextCount, t("modifiche dopo la {v}", { v: latest.v })],
  ].map(([k, v, s]) => `<div><span class="k">${esc(k)}</span><b>${esc(v)}</b><small>${esc(s)}</small></div>`).join("");
  const id = (r) => "log-" + (r.v ? r.v.replace(/\./g, "-") : "next");
  $("#logNav").innerHTML = rels.map((r) => `<a href="#${id(r)}" data-to="${id(r)}"${r === latest ? ' class="on"' : ""}>${r.v ? "v" + esc(r.v) : esc(t("Prossima"))}<span>${esc(logDate(r.date, { day: "numeric", month: "short" }))}</span></a>`).join("")
    + `<a href="#log-origin" data-to="log-origin">${esc(t("Giorno uno"))}<span>${esc(logDate(d.origin.date, { day: "numeric", month: "short" }))}</span></a>`;
  $("#logList").innerHTML = rels.map((r) => {
    const when = r.v ? logDate(r.date)
      : t("dal {a} al {b}", { a: logDate(r.from, { day: "numeric", month: "short" }), b: logDate(r.date, { day: "numeric", month: "short" }) });
    return `<section class="log-rel${r.v ? (r === latest ? " latest" : "") : " next"}" id="${id(r)}">
      <header><span class="log-v">${r.v ? "v" + esc(r.v) : esc(t("Prossima versione"))}</span><span class="log-date">${esc(when)}</span></header>
      <p class="log-intro">${logMd(r.intro)}</p>
      <div class="log-tags">${r.tags.map((x) => `<span>${esc(x)}</span>`).join("")}</div>
      <div class="log-groups">${r.groups.map((g) => `<div class="log-group"><h3>${esc(g.h)}</h3>${logItems(g.items)}</div>`).join("")}</div>
    </section>`;
  }).join("") + `<section class="log-origin" id="log-origin"><header><span class="log-v">${esc(t("Giorno uno"))}</span><span class="log-date">${esc(logDate(d.origin.date))}</span></header>
      <p>${logMd(d.origin.text)}</p></section>`;
}
function wireChangelog() {
  $("#sbLog").onclick = (e) => { e.preventDefault(); switchView("log"); }; // from the status bar, in place
  $("#logNav").addEventListener("click", (e) => {
    const a = e.target.closest("a[data-to]");
    if (!a) return;
    e.preventDefault();
    const el = document.getElementById(a.dataset.to);
    if (el) el.scrollIntoView({ behavior: "smooth", block: "start" });
  });
}

// ================= ui wiring =================
// ---------- addresses ----------
// every page has its own path and the trade page names its market (/trade/WTI), so a link opens the
// same view, the browser's back button walks between pages, and a market can be shared directly
const ROUTES = { trade: "trade", markets: "markets", calendar: "cal", changelog: "log", account: "account", automations: "auto", activity: "activity" };
const PATH_OF = Object.fromEntries(Object.entries(ROUTES).map(([path, view]) => [view, path]));
let curView = "trade";
function routeFromUrl() {
  const [, page, sym] = location.pathname.split("/");
  return { view: ROUTES[page] || (page === "farming" ? "markets" : null), sym: sym ? symFromUrl(decodeURIComponent(sym).toUpperCase()) : null };
}
// the market in the address: a symbol, or "ETH-BTC" for a spread
const symFromUrl = (s) => (s && s.includes("-") && pairOf(s.replace("-", "/")) ? s.replace("-", "/") : s);
function syncUrl(push) {
  const m = activeMarket(), pr = activePair();
  const name = pr ? `${pr[0].symbol}-${pr[1].symbol}` : m && m.symbol;
  const path = "/" + PATH_OF[curView] + (curView === "trade" && name ? "/" + encodeURIComponent(name) : "");
  if (location.pathname !== path) history[push ? "pushState" : "replaceState"](null, "", path + location.search);
}

function switchView(v, opts = {}) {
  if ((info.public || Paper.on) && v === "activity") v = "trade"; // live account only
  $$("#views button").forEach((b) => b.classList.toggle("active", b.dataset.view === v));
  $$(".view").forEach((s) => s.classList.toggle("hidden", s.id !== "view-" + v));
  document.documentElement.removeAttribute("data-boot-view"); // the head's first guess, now the real page
  if (v === "markets") renderMarkets();
  if (v === "cal") renderCalPage();
  if (v === "log") loadChangelog();
  if (v === "account") loadAccountPage();
  if (v === "auto") { renderAutoPage(); measureLatency(); loadRules(); fetchOpenOrders(true).catch(() => {}); if (autoOpsShown()) loadLimits(); }
  store("view", v);
  curView = v;
  renderTicker(); // the number keys' hint is only for Trade
  if (!opts.fromUrl) syncUrl(true);
}

function switchBottom(t) {
  $$("#bottomTabs [data-btab]").forEach((b) => b.classList.toggle("active", b.dataset.btab === t));
  $$(".btab").forEach((s) => s.classList.toggle("hidden", s.id !== "btab-" + t));
  fitBottomEmpty();
  if (t === "orders") loadOrders();
  if (t === "trades") loadTrades();
  if (t === "funding") loadFundingPaid();
  if (t === "alerts") renderAlerts();
}

function wire() {
  $$("#views button").forEach((b) => (b.onclick = () => switchView(b.dataset.view)));
  // the logo goes back to Trade without reloading (a real link, so a new tab still works)
  $("#logoHome").onclick = (e) => { if (e.ctrlKey || e.metaKey || e.shiftKey || e.button) return; e.preventDefault(); switchView("trade"); };
  $("#tfs").onclick = (e) => { const b = e.target.closest("[data-tf]"); if (b) setTf(b.dataset.tf); };
  $("#tfMoreBtn").onclick = (e) => { e.stopPropagation(); toggleTfMenu(); };
  $("#tfMenu").onclick = (e) => {
    e.stopPropagation();
    const pick = e.target.closest("[data-pick]"), show = e.target.closest("[data-show]");
    if (pick) { setTf(pick.dataset.pick); toggleTfMenu(false); }
    if (show) {
      const t = show.dataset.show;
      if (shownTfs.includes(t)) { if (shownTfs.length > 1) shownTfs = shownTfs.filter((x) => x !== t); }
      else shownTfs = ALL_TFS.filter((x) => x === t || shownTfs.includes(x)); // keep natural order
      store("tfs", shownTfs);
      renderTfs();
    }
  };
  $("#tfReset").onclick = (e) => { e.stopPropagation(); shownTfs = [...DEFAULT_TFS]; store("tfs", shownTfs); renderTfs(); };
  document.addEventListener("click", () => { toggleTfMenu(false); $("#elMenu").classList.add("hidden"); $("#indMenu").classList.add("hidden"); $("#layoutMenu").classList.add("hidden"); });
  wireIndMenu();
  wireDrawBar();
  $("#tkPairSum").addEventListener("click", (e) => {
    const b = e.target.closest("[data-pw]");
    if (!b || b.disabled) return;
    pairWeight = b.dataset.pw;
    store("pairWeight", pairWeight);
    updateTicketSummary();
  });
  $("#chartMode").onclick = (e) => { const b = e.target.closest("[data-cm]"); if (b) setChartMode(b.dataset.cm); };
  renderChartMode();
  $("#stFundBtn").onclick = (e) => { e.stopPropagation(); toggleFunding(); };
  $("#fundClose").onclick = () => toggleFunding(false);
  $("#fundPop").onclick = (e) => {
    e.stopPropagation();
    const b = e.target.closest("[data-d]");
    if (b) { fundView.days = +b.dataset.d; loadFundingHistory(); }
    if (e.target.closest("#fundBnBtn")) { binanceCfg.funding = !binanceCfg.funding; store("binanceCfg", binanceCfg); loadFundingBinance(); }
  };
  document.addEventListener("click", () => fundView.open && toggleFunding(false));
  // a dot on Elements until it is first opened: a first visit finds it
  $("#elBtn").classList.toggle("new", !load("elSeen", false));
  $("#elBtn").onclick = (e) => {
    e.stopPropagation();
    if ($("#elBtn").classList.contains("new")) { $("#elBtn").classList.remove("new"); store("elSeen", true); }
    const menu = $("#elMenu");
    $("#indMenu").classList.add("hidden");
    $("#layoutMenu").classList.add("hidden");
    menu.classList.toggle("hidden");
    if (!menu.classList.contains("hidden")) { renderChartEls(); fitInView(menu); }
  };
  $("#elMenu").onclick = (e) => { e.stopPropagation(); const b = e.target.closest("[data-el]"); if (b) toggleChartEl(b.dataset.el); };
  $("#layoutBtn").onclick = (e) => {
    e.stopPropagation();
    $("#elMenu").classList.add("hidden");
    $("#indMenu").classList.add("hidden");
    const menu = $("#layoutMenu"), open = menu.classList.toggle("hidden") === false;
    $("#layoutBtn").setAttribute("aria-expanded", open);
    if (open) fitInView(menu);
  };
  $("#layoutMenu").onclick = (e) => {
    e.stopPropagation();
    const b = e.target.closest("[data-layout]");
    $("#layoutMenu").classList.add("hidden");
    $("#layoutBtn").setAttribute("aria-expanded", false);
    if (b && b.dataset.layout !== layout) { layout = b.dataset.layout; store("layout", layout); buildCharts(); }
  };
  $("#obToggle").onclick = () => toggleBook(!showBook);
  $("#tapeToggle").onclick = () => toggleTape(!showTape);
  $("#mktSelect").onclick = (e) => {
    if (e.target.closest("#mkStar")) { // the star: in or out of the favourites, without opening the list
      const pr = activePair(), sym = pr ? `${pr[0].symbol}/${pr[1].symbol}` : activeMarket().symbol;
      toggleFav(sym);
      renderMkStar(sym);
      return;
    }
    $("#picker").classList.contains("hidden") ? openPalette() : closePalette();
  };
  wireTickerDrag();
  wireTickerScroll();
  wireTickerPeek();
  wireChangelog();
  wireAutoPage();
  wireToolbarFit();
  $("#ticker").onclick = (e) => { // from Markets or Calendar too: it opens Trade on that chart
    if (Date.now() - tickerDragEnd < 300) return;
    const b = e.target.closest("[data-sym]");
    if (!b) return;
    setSymbol(b.dataset.sym);
    if (curView !== "trade") switchView("trade");
  };

  // market picker lives in picker.js
  document.addEventListener("keydown", (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") { e.preventDefault(); openPalette(); }
    else if (e.key === "Escape") closePalette();
  });

  // ticket
  $$("#sideSel [data-side]").forEach((b) => (b.onclick = () => { ticket.side = b.dataset.side; renderTicket(); }));
  $$("#kindSel button").forEach((b) => (b.onclick = () => {
    ticket.kind = b.dataset.kind;
    if (ticket.kind === "limit" && !$("#tkPrice").value) fillMid();
    renderTicket();
  }));
  $("#tkUnit").value = load("sizeUnit", "base"); // the market's own unit until another is picked
  if (!$("#tkUnit").value) $("#tkUnit").value = "base";
  $("#tkUnit").onchange = () => {
    store("sizeUnit", $("#tkUnit").value);
    renderTicket();
    $("#tkSize").value = ""; // the old number means something else in the new unit
    updateTicketSummary();
  };
  ["#tkSize", "#tkPrice"].forEach((s) => ($(s).oninput = updateTicketSummary));
  $("#tkPct").oninput = (e) => sizeFromPct(+e.target.value);
  $("#tkPctIn").oninput = (e) => { if (e.target.value === "") { $("#tkSize").value = ""; updateTicketSummary(); } else sizeFromPct(+e.target.value); };
  $("#tkPct").onchange = (e) => e.target.blur(); // let go: it follows the size again
  // each click adds to the size (4 × $100 = $400); clear the field to start again
  $("#tkChips").onclick = (e) => {
    if (e.target.closest("[data-max]")) {
      const m = activeMarket(), ref = m && ticketRef(m, prices[m.id]);
      if (m && riskNeedsStop(ref)) return ticketMsg(t("Imposta lo stop-loss: il rischio si calcola da lì"), "err");
      return sizeFromPct(100);
    }
    const b = e.target.closest("[data-v]");
    if (!b) return;
    const m = activeMarket(), unit = $("#tkUnit").value;
    let v = (+$("#tkSize").value || 0) + +b.dataset.v;
    v = unit === "base" && m ? +v.toFixed(m.size_decimals) : +v.toFixed(2);
    if (unit === "equity_pct") v = Math.min(100, v);
    $("#tkSize").value = v;
    updateTicketSummary();
  };
  $("#tkMid").onclick = fillMid;
  $("#tkLinkX").onclick = () => { orderLink = null; renderOrderLink(null); };
  $$(".tk-prot-btn").forEach((b) => (b.onclick = () => toggleTicketProtection(b.dataset.prot)));
  // % / $ beside the SL and TP distances: a click picks one (the hidden select keeps the value the code reads)
  const syncUnitSeg = (seg) => {
    const v = $("#" + seg.dataset.unitFor).value;
    seg.querySelectorAll("[data-u]").forEach((b) => { b.classList.toggle("active", b.dataset.u === v); b.setAttribute("aria-checked", String(b.dataset.u === v)); });
  };
  $$(".unit-seg").forEach((seg) => {
    syncUnitSeg(seg);
    seg.onclick = (e) => {
      const b = e.target.closest("[data-u]"), sel = $("#" + seg.dataset.unitFor);
      if (!b || sel.value === b.dataset.u) return;
      sel.value = b.dataset.u;
      sel.dispatchEvent(new Event("change"));
      syncUnitSeg(seg);
    };
  });
  for (const id of ["Sl", "Tp"]) {
    const move = $(`#tk${id}Move`);
    move.oninput = () => {
      const m = activeMarket();
      if (!m) return;
      const ref = ticketRef(m, prices[m.id]), qty = ticketQuantity(ref);
      syncExitEditor(id, m, ref, qty && +qty.toFixed(m.size_decimals), true);
      updateTicketSummary();
    };
    move.onblur = updateTicketSummary;
    $(`#tk${id}Unit`).onchange = () => {
      move.setCustomValidity("");
      exitAnchor[id].on = "price"; // the old number means something else in the new unit: keep the price, show its distance
      updateTicketSummary();
    };
    $(`#tk${id}Exec`).onchange = updateTicketSummary;
    // Market / Limit: tabs in place of the menu, which stays (hidden) as the value the rest reads
    $(`#tk${id}Quick`).onclick = (e) => { const b = e.target.closest("[data-qpct]"); if (b) setExitPct(id, +b.dataset.qpct); };
    $(`#tk${id}Pct`).oninput = (e) => setExitPct(id, +e.target.value);
    $(`#tk${id}Tabs`).onclick = (e) => {
      const b = e.target.closest("[data-v]"), sel = $(`#tk${id}Exec`);
      if (!b || sel.value === b.dataset.v) return;
      sel.value = b.dataset.v;
      sel.dispatchEvent(new Event("change"));
      if (b.dataset.v === "limit") $(`#tk${id}Limit`).focus();
    };
    $(`#tk${id}Limit`).oninput = updateTicketSummary;
    $(`#tk${id}`).oninput = () => {
      move.setCustomValidity("");
      exitAnchor[id].on = "price";
      updateTicketSummary();
    };
  }
  $("#tkExec").onclick = (e) => (info.trading ? executeTicket(e.detail > 0) : openKeyDialog());
  $("#tkSlip").value = load("slipBps", 50);
  $(".ticket").addEventListener("click", (e) => { const b = e.target.closest("[data-slip]"); if (b) editSlip(b); });
  ["#tkSl", "#tkTp"].forEach((s) => $(s).addEventListener("wheel", wheelStop, { passive: false }));
  ["#tkSlMove", "#tkTpMove"].forEach((s) => $(s).addEventListener("wheel", wheelMove, { passive: false }));
  ["#tkReduce", "#tkPost"].forEach((s) => ($(s).onchange = updateTicketSummary));
  wireLevWheel();
  $("#limitsForm").oninput = renderLimitValues;
  $("#limitsForm").onsubmit = async (e) => {
    e.preventDefault();
    const patch = { on: {} };
    for (const el of e.target.elements) {
      if (el.dataset.on) patch.on[el.dataset.on] = el.checked;
      else if (el.name) patch[el.name] = +el.value;
    }
    try { await api("/limits", { method: "PATCH", body: JSON.stringify(patch) }); toast(t("Limiti salvati")); loadLimits(); }
    catch (err) { toast(err.message, true); }
  };

  // bottom tables
  $$("#bottomTabs [data-btab]").forEach((b) => (b.onclick = () => { setBottomFold(false); switchBottom(b.dataset.btab); }));
  $("#bottomFold").onclick = () => setBottomFold(!$("#bottom").classList.contains("folded"));
  setBottomFold(load("bottomFold", false));
  // resting on a close button shows what it would give back (on phones there's no hover, and it takes two taps anyway)
  $("#btab-positions").addEventListener("mouseover", (e) => {
    const b = e.target.closest("[data-close]");
    const pos = b && account && account.positions.find((p) => p.market_id === +b.dataset.close);
    if (!pos) return;
    const mark = prices[pos.market_id] && prices[pos.market_id].mark;
    marginView.hover = { market_id: pos.market_id, delta: (-pos.size * +b.dataset.f) / 100, price: mark || Math.abs(pos.value / pos.size), leverage: pos.leverage, cross: pos.cross };
    marginView.hoverEl = b;
    renderMargin();
  });
  $("#btab-positions").addEventListener("mouseout", (e) => {
    if (!marginView.hoverEl || !e.target.closest("[data-close]")) return;
    marginView.hover = marginView.hoverEl = null;
    renderMargin();
  });
  $("#accMgLegend").onclick = (e) => { const b = e.target.closest("[data-sym]"); if (b) setSymbol(b.dataset.sym); };
  $("#btab-positions").onclick = async (e) => {
    const so = e.target.closest("[data-share-open]");
    if (so) { e.stopPropagation(); openPnlCardPositions(); return; }
    const ps = e.target.closest("[data-pstop]");
    if (ps && info.trading) return editPairStop(ps);
    const na = e.target.closest("[data-pstopna]");
    if (na) { e.stopPropagation(); return openAutoPitch(na, "pairstop"); }
    const pc = e.target.closest("[data-pclose]");
    if (pc) {
      const f = +pc.dataset.f;
      if (f === 100 && !askConfirm(`pclose:${pc.dataset.pclose}`, t("Chiudi la coppia"))) return;
      if (f < 100 && !askConfirm(`pclose:${pc.dataset.pclose}:${f}`, t("Conferma {f}%", { f }))) return;
      return closePair(pc.dataset.pclose, f);
    }
    const up = e.target.closest("[data-unpair]");
    if (up) { pairs = await api(`/pairs/${encodeURIComponent(up.dataset.unpair)}`, { method: "DELETE" }).catch((err) => { toast(err.message, true); return pairs; }); return renderPositions(); }
    const gb = e.target.closest("[data-pairfrom]");
    if (gb) { e.stopPropagation(); return openPairGroup(gb, +gb.dataset.pairfrom); }
    const v = e.target.closest("[data-psl]");
    if (v && info.trading) { e.stopPropagation(); return openSltpPop(v); }
    const r = e.target.closest("[data-reverse]");
    if (r) return reversePosition(+r.dataset.reverse);
    const b = e.target.closest("[data-close]");
    if (!b) return;
    const mid = +b.dataset.close, f = +b.dataset.f;
    const ck = f === 100 ? `close:${mid}` : `close:${mid}:${f}`;
    if (f === 100 && !askConfirm(ck, t("Chiudi tutto"))) return;
    if (f < 100 && !askConfirm(ck, t("Conferma {f}%", { f }))) return;
    return closePosition(mid, f);
  };
  $("#btab-alerts").onchange = (e) => {
    const c = e.target.closest("[data-auto]");
    if (!c) return;
    autoAlertsOn[c.dataset.auto] = c.checked;
    store("autoAlerts", autoAlertsOn);
    if (c.checked && "Notification" in window && Notification.permission === "default") Notification.requestPermission().catch(() => {});
  };
  $("#btab-alerts").onclick = (e) => {
    const x = e.target.closest("[data-alert-del]");
    if (x) removeAlert(x.dataset.alertDel);
    if (e.target.closest("[data-alert-clear]")) { alertsFired = []; store("alertsFired", alertsFired); renderAlerts(); }
  };
  $("#btab-orders").onclick = async (e) => {
    const b = e.target.closest("[data-cancel]");
    if (!b) return;
    const [mid, oi] = b.dataset.cancel.split(":");
    if (touchUI() && !askConfirm(`cancel:${mid}:${oi}`, t("Conferma"))) return;
    try { await api(`/cancel_order?market_id=${mid}&order_index=${oi}`, { method: "POST" }); toast(t("Ordine annullato")); loadOrders(true); } catch (err) { toast(err.message, true); }
  };

  // calendar
  $("#calOpen").onclick = () => switchView("cal");
  $("#accOpen").onclick = () => switchView("account");
  $("#acKey").onclick = () => openKeyDialog();
  $("#acLive").onclick = () => $("#paperLive").onclick();
  $("#acReset").onclick = () => { // the same start over as the paper dialog, with the balance it began with
    const bal = Paper.summary().balance;
    if (!askConfirm("acReset", t("Conferma: ricomincia con {bal}", { bal: fusd(bal, 0) }))) return;
    Paper.reset(bal);
    setPaper(true);
    acc.cache = {}; acc.mcache = {}; acc.data = null; acc.mkt = null;
    loadAccountPage();
    toast(t("Paper trading ripartito con {bal}", { bal: fusd(bal, 0) }));
  };
  $("#acDays").onclick = (e) => { const b = e.target.closest("[data-days]"); if (b) { acc.days = +b.dataset.days; store("acc.days", acc.days); loadAccountPage(); } };
  $("#acMode").onclick = (e) => { const b = e.target.closest("[data-mode]"); if (b) { acc.mode = b.dataset.mode; store("acc.mode", acc.mode); renderAccountChart(); } };
  $("#acPrev").onclick = () => { acc.month = shiftMonth(acc.month, -1); acc.day = null; renderPnlCalendar(); };
  $("#acNext").onclick = () => { acc.month = shiftMonth(acc.month, 1); acc.day = null; renderPnlCalendar(); };
  $("#acCal").onclick = (e) => { const b = e.target.closest("[data-day]"); if (b) showDayFills(b.dataset.day); };
  $("#econScope").onclick = (e) => {
    const b = e.target.closest("[data-scope]");
    if (!b) return;
    econAll = b.dataset.scope === "all";
    store("econAll", econAll);
    renderEcon();
  };
  // a country in the market hours: only its events (again: all of them)
  const pickCountry = (e) => {
    const r = e.target.closest("[data-cc]");
    if (!r) return false;
    cp.country = cp.country === r.dataset.cc ? null : r.dataset.cc;
    renderCalPage();
    return true;
  };
  $("#cpCount").onclick = pickCountry;
  // the same rows on the Trade page open the Calendar on that country
  $("#ctab-sessions").onclick = (e) => {
    const r = e.target.closest("[data-cc]");
    if (r) { cp.country = r.dataset.cc; switchView("cal"); }
  };
  $("#ctab-sessions").onkeydown = (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); $("#ctab-sessions").onclick(e); } };
  $("#cpSessions").onkeydown = (e) => { if ((e.key === "Enter" || e.key === " ") && pickCountry(e)) e.preventDefault(); };
  $("#cpFilters").onclick = (e) => {
    if (pickCountry(e)) return;
    const b = e.target.closest("button");
    if (!b) return;
    const flip = (arr, v) => (arr.includes(v) ? arr.filter((x) => x !== v) : [...arr, v]);
    if (b.dataset.scope) cp.scope = b.dataset.scope;
    if (b.dataset.type) cp.types = flip(cp.types, b.dataset.type);
    if (b.dataset.imp) cp.impacts = flip(cp.impacts, b.dataset.imp);
    if (b.dataset.range) cp.range = b.dataset.range;
    saveCp();
    renderCalPage();
  };
  // typing a market's name picks it (and the "One" filter); emptying the box goes back to all markets
  const cpPick = (v, final) => {
    v = v.trim().toUpperCase();
    if (!v) { if (final || cp.scope === "mkt") { cp.scope = "all"; saveCp(); renderCalPage(); } return; }
    if (bySymbol[v]) { cp.scope = "mkt"; cp.market = v; saveCp(); renderCalPage(); }
    else if (final) { $("#cpMarket").value = cp.scope === "mkt" ? cp.market || "" : ""; } // not a market: back to the chosen one
  };
  const mbox = $("#cpMarket"), pop = $("#cpMkPop");
  const cpChoose = (sym) => { cp.scope = "mkt"; cp.market = sym; saveCp(); mbox.value = sym; closeCpPop(); mbox.blur(); renderCalPage(); };
  mbox.onfocus = () => { mbox.select(); openCpPop(); };
  mbox.onclick = () => openCpPop();
  mbox.oninput = (e) => { cpPop.typing = true; cpPick(e.target.value, false); openCpPop(); renderCpPop(); };
  mbox.onchange = (e) => cpPick(e.target.value, true);
  mbox.onkeydown = (e) => {
    if (e.key === "Enter") { const first = $("#cpMkPop [data-cpmk]"); if (first && !bySymbol[mbox.value.trim().toUpperCase()]) cpChoose(first.dataset.cpmk); else { closeCpPop(); mbox.blur(); } }
    if (e.key === "Escape") { mbox.value = ""; cpPick("", true); closeCpPop(); mbox.blur(); }
  };
  pop.onmousedown = (e) => e.preventDefault(); // the box keeps the focus while the panel is used
  pop.onclick = (e) => {
    e.stopPropagation();
    const b = e.target.closest("button");
    if (!b) return;
    if (b.dataset.cpstar) { toggleCalFav(b.dataset.cpstar); return renderCpPop(); } // the panel stays open
    if (b.dataset.cpmk) return cpChoose(b.dataset.cpmk);
    if (b.dataset.cptab !== undefined) { cpPop.tab = b.dataset.cptab; cpPop.cat = ""; }
    if (b.dataset.cpcat !== undefined) cpPop.cat = b.dataset.cpcat;
    renderCpPop();
  };
  document.addEventListener("mousedown", (e) => { if (!e.target.closest("#cpMkPop, #cpMarket")) closeCpPop(); });
  $("#cpSearch").oninput = renderCalPage;
  $("#cpList").onclick = (e) => {
    const s = e.target.closest("[data-cpsym]");
    if (s) { cp.scope = "mkt"; cp.market = s.dataset.cpsym; saveCp(); renderCalPage(); }
  };
  $("#cpTz").textContent = Intl.DateTimeFormat().resolvedOptions().timeZone.split("/").pop().replace("_", " ") + " · " + utcOffset();
  $$("#calTabs button").forEach((b) => (b.onclick = () => {
    $$("#calTabs button").forEach((x) => x.classList.toggle("active", x === b));
    $$(".ctab").forEach((c) => c.classList.toggle("hidden", c.id !== "ctab-" + b.dataset.ctab));
  }));
  $("#eventForm").elements.market_id.addEventListener("change", renderEventSelect);
  // your own events: anything no feed covers (a token unlock, a network upgrade, a listing)
  $("#evAddBtn").onclick = () => {
    const f = $("#evForm");
    f.classList.toggle("hidden");
    if (f.classList.contains("hidden")) return;
    f.reset();
    const m = cp.scope === "mkt" && cp.market ? bySymbol[cp.market] : activeMarket();
    f.elements.markets.value = m ? m.symbol : "";
    f.elements.title.focus();
  };
  $("#evCancel").onclick = () => $("#evForm").classList.add("hidden");
  $("#evForm").onsubmit = async (e) => {
    e.preventDefault();
    const f = e.target;
    const ts = Math.floor(new Date(f.elements.when.value).getTime() / 1000);
    const body = { title: f.elements.title.value, ts, impact: f.elements.impact.value,
      markets: f.elements.markets.value.split(/[\s,]+/).filter(Boolean).map((s) => s.toUpperCase()) };
    try {
      if (info.public) { // the public site keeps your events in this browser only
        if (!body.title.trim() || !body.markets.length || body.markets.some((s) => !bySymbol[s]) || !ts) throw new Error(t("Controlla titolo, data e mercati."));
        const assets = body.markets.map((s) => `sym:${s}`);
        store("myEvents", [...myEvents(), { id: "my" + Date.now().toString(36), title: body.title.trim().slice(0, 80), country: "", ts, impact: body.impact,
          source: "custom", assets, impact_by: Object.fromEntries(assets.map((a) => [a, body.impact])), markets: body.markets }]);
      } else await api("/custom_events", { method: "POST", body: JSON.stringify(body) });
      f.classList.add("hidden");
      toast(t("Evento aggiunto"));
      loadCalendar();
    } catch (err) { toast(err.message, true); }
  };
  const deleteEvent = async (e) => {
    const b = e.target.closest("[data-delev]");
    if (!b || !askConfirm(`delev:${b.dataset.delev}`, t("Elimina"))) return;
    try {
      if (info.public) store("myEvents", myEvents().filter((x) => x.id !== b.dataset.delev));
      else await api(`/custom_events/${b.dataset.delev}`, { method: "DELETE" });
      toast(t("Evento eliminato"));
      loadCalendar();
    }
    catch (err) { toast(err.message, true); }
  };
  $("#econList").addEventListener("click", deleteEvent);
  $("#cpList").addEventListener("click", deleteEvent);
  $("#calTz").textContent = Intl.DateTimeFormat().resolvedOptions().timeZone.split("/").pop().replace("_", " ") + " · " + utcOffset();

  // markets page
  $("#mktSearch").oninput = renderMarkets;
  $(".mkt-filters").onclick = (e) => {
    const b = e.target.closest("[data-mtab], [data-mcat]");
    if (!b) return;
    if (b.dataset.mtab) { mktTab = b.dataset.mtab; mktCat = ""; store("mktTab", mktTab); }
    if (b.dataset.mcat !== undefined) mktCat = b.dataset.mcat;
    store("mktCat", mktCat);
    renderMarkets();
  };
  $$("#mktTable th[data-sort]").forEach((th) => (th.onclick = () => {
    const k = th.dataset.sort;
    mktSort = { key: k, dir: mktSort.key === k ? -mktSort.dir : k === "symbol" ? 1 : -1 };
    renderMarkets();
  }));
  $("#mktTable tbody").onclick = (e) => {
    const star = e.target.closest("[data-star]");
    if (star) {
      const s = star.dataset.star;
      favs = favs.includes(s) ? favs.filter((x) => x !== s) : [...favs, s];
      store("favs", favs);
      renderMarkets();
      renderTicker();
      return;
    }
    const tr = e.target.closest("tr[data-sym]");
    if (tr) { setSymbol(tr.dataset.sym); switchView("trade"); }
  };

  // a pending confirm goes away with Esc, a click on anything else, or a change in the ticket
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") { cancelConfirm(); panels.forEach((p) => p.hold && p.endMove(false)); if (fundView.open) toggleFunding(false); } });
  document.addEventListener("mousedown", (e) => {
    if (pendingConfirm && !e.target.closest(`[data-ck="${pendingConfirm.key}"], #armedBtn, [data-ax="armed"]`)) cancelConfirm();
  });
  for (const ev of ["input", "change"]) $(".ticket").addEventListener(ev, () => { if (pendingConfirm && pendingConfirm.key === "order") cancelConfirm(); });
  // changing the ticket (size, slider, price, side, type…) makes the last answer stale
  for (const ev of ["input", "change"]) $(".ticket").addEventListener(ev, (e) => { if (!e.target.closest("#tkMsg")) hideTicketMsg(); });
  $(".ticket").addEventListener("click", (e) => {
    const b = e.target.closest("button");
    if (b && !b.closest("#tkMsg") && b.id !== "tkExec" && !b.classList.contains("execute")) hideTicketMsg();
  });

  // automations
  $("#armedBtn").onclick = () => toggleArmed(true);
  wireModeMenu();
  $("#modeSelect").onchange = (e) => {
    const br = e.target.value === "breakout";
    $$(".m-breakout").forEach((x) => x.classList.toggle("hidden", !br));
    $$(".m-fixed").forEach((x) => x.classList.toggle("hidden", br));
  };
  for (const [sel, type] of [["#stopForm", "managed_stop"], ["#eventForm", "event_trade"]]) {
    $(sel).onsubmit = async (e) => {
      e.preventDefault();
      try { await api("/rules", { method: "POST", body: JSON.stringify({ type, ...formToRule(e.target) }) }); toast(t("Regola aggiunta")); loadRules(); }
      catch (err) { toast(err.message, true); }
    };
  }
}

function fillMid() {
  const m = activeMarket();
  const p = m && prices[m.id];
  if (p && p.bid && p.ask) $("#tkPrice").value = ((p.bid + p.ask) / 2).toFixed(decimals(m));
  updateTicketSummary();
}

function utcOffset() {
  const o = -new Date().getTimezoneOffset() / 60;
  return "UTC" + (o >= 0 ? "+" : "") + o;
}

function clock() {
  const d = new Date();
  $("#sbClock").textContent = `${hhmm(d, true)} ${utcOffset()}`;
  // "Live data" turns amber when no prices have come for a few seconds (the server sends them every second)
  const stale = !lastTick || Date.now() - lastTick > 5000, live = $(".statusbar .live");
  live.classList.toggle("stale", stale);
  live.title = stale ? t("Nessun prezzo da più di 5 secondi") : "";
}

// ================= scaled exits: TP1, TP2... each closing a share of the order =================
// One plan per market on the server (or the paper engine): sized reduce-only take-profits, and the
// stop to breakeven once TP1 fills. Two to five levels; what the shares leave open stays in the position.
let exits = {};
const TP_SPLITS = { 2: [50, 50], 3: [33, 33, 34], 4: [25, 25, 25, 25], 5: [20, 20, 20, 20, 20] };

function readTpLevels() {
  const box = $("#tkTpBox");
  if (box.classList.contains("hidden")) return null;
  const rows = [...box.querySelectorAll(".tp-row")];
  return rows.map((r) => ({ price: +r.querySelector("[data-tp-price]").value || null, pct: +r.querySelector("[data-tp-pct]").value || 0 }));
}

function renderTpLevels(levels) {
  const on = !!levels, box = $("#tkTpBox"), tp = $("#tkTp");
  $("#tkScaled").checked = on;
  // the single take-profit stays where it is, handing over to the levels below
  tp.disabled = on;
  tp.placeholder = "—"; // ticked or not, the box under it says which
  if (on) { tp.value = ""; $("#tkTpOut").textContent = ""; $("#tkTpOut").className = "sltp-out"; $("#tkTpMove").value = ""; }
  box.classList.toggle("hidden", !on);
  if (!on) { box.innerHTML = ""; updateTicketSummary(); return; }
  const be = $("#tkTpBe") ? $("#tkTpBe").checked : load("tpBe", true);
  box.innerHTML = `<div class="tp-head"><span>${t("Livelli")}</span><div class="tk-mode tp-count">${[2, 3, 4, 5].map((n) =>
      `<button type="button" data-tp-split="${n}" class="${levels.length === n ? "active" : ""}">${n}</button>`).join("")}</div></div>
    ${levels.map((l, i) => `<div class="tp-row"><b>TP${i + 1}</b><input data-tp-price type="number" step="any" autocomplete="off" placeholder="${t("prezzo")}" value="${l.price || ""}">
      <label class="tp-share"><input data-tp-pct type="number" min="0" max="100" step="any" autocomplete="off" title="${t("Quota %")}" value="${l.pct}"><span>%</span></label>
      ${levels.length > 2 ? `<button type="button" class="tp-x" data-tp-del="${i}" title="${t("Togli il livello")}">×</button>` : "<span></span>"}</div>`).join("")}
    <div class="checks tp-foot"><label><input type="checkbox" id="tkTpBe" ${be ? "checked" : ""}> ${t("Dopo TP1 stop a breakeven")}</label></div>
    <p class="trail-hint" id="tkTpHint"></p>`;
  tpHint();
  updateTicketSummary();
}

// equal shares for n levels, keeping the prices already typed
function splitTpLevels(n) {
  const cur = readTpLevels() || [{ price: +$("#tkTp").value || null }];
  renderTpLevels(TP_SPLITS[n].map((pct, i) => ({ price: cur[i] ? cur[i].price : null, pct })));
}

function tpHint() {
  const levels = readTpLevels(), hint = $("#tkTpHint");
  if (!levels || !hint) return;
  const rest = 100 - levels.reduce((s, l) => s + l.pct, 0);
  const parts = [];
  if (rest > 0.05) parts.push(t("Il {pct}% resta aperto", { pct: +rest.toFixed(1) }) + ($("#tkTrail").checked ? " " + t("con il trailing.") : "."));
  else if (rest < -0.05) parts.push(t("Le quote superano il 100%."));
  const needsAuto = $("#tkTpBe").checked || ticket.kind === "limit";
  if (!autoOn() && needsAuto) parts.push(t("Auto è OFF: il breakeven dopo TP1 (e i TP di un limit) parte quando lo attivi."));
  hint.textContent = parts.join(" ");
  hint.classList.toggle("warn", rest < -0.05 || (!autoOn() && needsAuto));
}

function wireTpLevels() {
  $("#tkScaled").onchange = (e) => {
    if (e.target.checked) return splitTpLevels(2);
    const first = (readTpLevels() || [])[0]; // back to one take-profit, at the first level's price
    renderTpLevels(null);
    $("#tkTp").value = first && first.price ? first.price : "";
    updateTicketSummary();
  };
  const box = $("#tkTpBox");
  box.addEventListener("click", (e) => {
    const b = e.target.closest("button");
    if (!b) return;
    if (b.dataset.tpSplit) splitTpLevels(+b.dataset.tpSplit);
    else if (b.dataset.tpDel !== undefined) {
      const lv = readTpLevels().filter((_, i) => i !== +b.dataset.tpDel);
      renderTpLevels(TP_SPLITS[lv.length].map((pct, i) => ({ price: lv[i].price, pct })));
    }
  });
  box.addEventListener("input", () => { tpHint(); updateTicketSummary(); });
  // Enter in a level's fields sends the order, like the other ticket fields
  box.addEventListener("keydown", (e) => { if (e.key === "Enter" && e.target.matches("input[type=number]")) { e.preventDefault(); $("#tkExec").click(); } });
  box.addEventListener("change", (e) => { if (e.target.id === "tkTpBe") { store("tpBe", e.target.checked); tpHint(); updateTicketSummary(); } });
  $("#tkTrail").addEventListener("change", tpHint);
}

// ================= trailing stop (ticket + open positions) =================
// The server keeps one managed stop per market; it trails while automations are ON (Auto).
let stops = {};
const TRAIL_UNITS = [["pnl", "% PnL"], ["pct", "% prezzo"], ["price", "$"], ["atr", "× ATR"]];
const TRAIL_DEFAULT = { mode: "pnl", value: 10 };

function trailToStop(tr) { // ticket/editor values -> the server's field names
  return { [`trail_${tr.mode}`]: tr.value, trail_activate_pct: tr.activate_pct, breakeven_at_pct: tr.breakeven_at_pct };
}

function trailLabel(s, m) {
  return s.trail_pnl ? `${s.trail_pnl}% PnL` : s.trail_pct ? `${s.trail_pct}%` : s.trail_price ? `$${fp(s.trail_price, m)}` : s.trail_atr ? `${s.trail_atr}× ATR` : "BE";
}

function trailForm(v) {
  const unit = TRAIL_UNITS.map(([k, u]) => `<option value="${k}" ${v.mode === k ? "selected" : ""}>${t(u)}</option>`).join("");
  return `<div class="trail-dist"><div class="field sm"><label title="${t("Distanza dal prezzo migliore")}">${t("Distanza")}</label><input data-tr="value" type="number" min="0" step="any" value="${v.value ?? ""}" placeholder="${v.mode === "atr" ? "1.5" : v.mode === "price" ? "" : "1"}"></div>
      <select data-tr="mode">${unit}</select></div>
    <div class="two"><div class="field sm"><label>${t("Parte da PnL +%")}</label><input data-tr="activate_pct" type="number" min="0" step="any" value="${v.activate_pct || ""}" placeholder="0"></div>
      <div class="field sm"><label>${t("Breakeven a PnL +%")}</label><input data-tr="breakeven_at_pct" type="number" min="0" step="any" value="${v.breakeven_at_pct ?? ""}" placeholder="${t("Opzionale")}"></div></div>
    <p class="trail-hint" data-tr="hint"></p>`;
}

function trailHint(box) {
  const mode = box.querySelector('[data-tr="mode"]').value;
  const parts = [mode === "atr" ? t("ATR(14) su candele da 15 minuti: la distanza si adatta alla volatilità.") : mode === "price" ? t("Distanza fissa in dollari dal prezzo migliore.")
    : mode === "pnl" ? t("Quanto PnL cedi dal punto migliore, con la leva della posizione.") : t("Distanza in % dal prezzo migliore raggiunto.")];
  parts.push(t("Lo stop si muove solo a tuo favore."));
  const hint = box.querySelector('[data-tr="hint"]');
  hint.textContent = parts.join(" ") + (autoOn() ? "" : " " + t("Auto è OFF: il trailing parte quando lo attivi."));
  hint.classList.toggle("warn", !autoOn());
}

function readTrail(box) {
  const val = (k) => box.querySelector(`[data-tr="${k}"]`).value;
  const tr = { mode: val("mode"), value: +val("value"), activate_pct: +val("activate_pct") || 0 };
  if (+val("breakeven_at_pct") > 0) tr.breakeven_at_pct = +val("breakeven_at_pct");
  return tr.value > 0 ? tr : null;
}

function mountTrailForm(box, values, onChange) {
  box.innerHTML = trailForm(values);
  trailHint(box);
  box.oninput = box.onchange = () => { trailHint(box); onChange && onChange(); };
}

function renderTicketTrail() {
  const on = $("#tkTrail").checked && !$("#tkReduce").checked;
  $$("#tkProtection .trail-check").forEach((c) => c.classList.toggle("hidden", $("#tkReduce").checked)); // trailing and scaled exits: not on reduce-only
  $("#tkTrailBox").classList.toggle("hidden", !on);
  if (on && !$("#tkTrailBox").children.length) {
    mountTrailForm($("#tkTrailBox"), load("trailPrefs", TRAIL_DEFAULT), () => {
      const tr = readTrail($("#tkTrailBox"));
      if (tr) store("trailPrefs", tr);
      updateTicketSummary();
    });
    // in the ticket the unit sits inside the distance field, like the SL/TP %/USD menus
    const box = $("#tkTrailBox");
    box.querySelector(".trail-dist .field").append(box.querySelector('[data-tr="mode"]'));
  }
  updateTicketSummary();
}

// ---------- what the automations add, shown from a button they need ----------
// With the key in the browser, Trailing and the event trades need the automations on the server; their
// buttons stay in view and a click explains what turning them on brings. Pairs aren't there yet with a
// browser key: the button says so.
function browserKey() { return document.body.classList.contains("browser-key"); }
function autoBlocked() { return browserKey() && !document.body.classList.contains("browser-auto"); }
function openAutoPitch(anchor, kind) {
  let pop = $("#autoPitch");
  if (!pop) {
    pop = document.createElement("div");
    pop.id = "autoPitch";
    pop.className = "trail-pop auto-pitch-pop hidden";
    pop.setAttribute("role", "dialog");
    document.body.append(pop);
    pop.addEventListener("click", (e) => {
      if (e.target.closest("[data-pitch-close]")) pop.classList.add("hidden");
      if (e.target.closest("[data-pitch-key]")) { pop.classList.add("hidden"); openKeyDialog(); }
      if (e.target.closest("[data-pitch-page]")) { pop.classList.add("hidden"); switchView("auto"); }
    });
    document.addEventListener("mousedown", (e) => { if (!e.target.closest("#autoPitch, #armedBtn, #modeBtn, [data-trail], [data-evtrade], [data-pstopna]")) pop.classList.add("hidden"); });
    document.addEventListener("keydown", (e) => { if (e.key === "Escape") pop.classList.add("hidden"); });
  }
  const pair = kind === "pairstop";
  const head = pair ? t("SL/TP della coppia") : kind === "event" ? t("Event trade") : kind === "auto" ? t("Automazioni") : t("Trailing SL");
  const lead = pair
    ? info.browser_automations
      ? t("SL e TP sul rapporto della coppia li segue il server, anche a pagina chiusa: attiva le automazioni e affida al server una seconda chiave API, cifrata, che puoi cancellare quando vuoi.")
      : t("Su questo sito le automazioni sul server non sono attive: SL e TP sul rapporto della coppia non ci sono. Puoi mettere SL e TP su ciascuna gamba.")
    : info.browser_automations
      ? t("Con la chiave nel browser gli ordini partono solo da questa pagina. Questo lavora da solo: attiva le automazioni e affida al server una seconda chiave API, cifrata, che puoi cancellare quando vuoi.")
      : t("Su questo sito le automazioni sul server non sono attive: con la chiave nel browser restano ordini, SL e TP su Lighter.");
  const items = ["Trailing stop che segue il prezzo, anche a pagina chiusa", "Breakeven dopo il primo take-profit", "Uscite a più livelli (TP1, TP2…)",
    "Event trade: entra sul breakout di un dato macro", "Chase Limit e Iceberg", "SL e TP sul rapporto delle coppie"];
  const can = info.browser_automations;
  pop.innerHTML = `<div class="modal-head"><h3>${esc(head)}</h3><button class="xbtn" data-pitch-close title="${t("Chiudi")}">✕</button></div>
    <p class="ap-lead">${esc(lead)}</p>
    ${can ? `<div class="caps muted">${t("Con le automazioni")}</div><ul class="ap-list">${items.map((x) => `<li>${esc(t(x))}</li>`).join("")}</ul>` : ""}
    <div class="ap-btns">${can ? `<button type="button" class="primary" data-pitch-key>${t("Attiva le automazioni")}</button><button type="button" class="ghost" data-pitch-page>${t("Scopri di più")}</button>` : `<button type="button" class="ghost" data-pitch-close>OK</button>`}</div>`;
  pop.classList.remove("hidden");
  const r = anchor.getBoundingClientRect(), w = pop.offsetWidth, h = pop.offsetHeight;
  pop.style.left = Math.max(12, Math.min(r.left + r.width / 2 - w / 2, innerWidth - w - 12)) + "px";
  pop.style.top = Math.max(12, Math.min(r.top - h - 8 < 12 ? r.bottom + 8 : r.top - h - 8, innerHeight - h - 12)) + "px";
}

function trailButton(marketId, m) {
  const s = stops[marketId];
  if (!s) return `<button class="trail-btn" data-trail="${marketId}">+ ${t("Trailing")}</button>`;
  const paused = !autoOn() || !s.enabled;
  const d = trailLabel(s, m), be = d === "BE";
  const title = paused ? t("Auto è OFF: il trailing è fermo") : be ? t("Stop gestito attivo") : t("Segue il prezzo migliore a {d} di distanza", { d });
  // the distance with a minus, as the stop-loss chips have it, and the stop's price in their red
  return `<button class="trail-btn on${paused ? " paused" : ""}" data-trail="${marketId}" title="${title}">${be ? "" : "−"}${d}${s.stop ? ` · <span class="stop-px">${fp(s.stop, m)}</span>` : ""}</button>`;
}

function openTrailPop(marketId, anchor) {
  const m = byId[marketId], s = stops[marketId];
  const pop = $("#trailPop");
  pop.dataset.market = marketId;
  $("#trailPopTitle").textContent = t("Trailing SL · {sym}", { sym: m.symbol });
  const v = s ? { mode: s.trail_pnl ? "pnl" : s.trail_pct ? "pct" : s.trail_price ? "price" : "atr", value: s.trail_pnl || s.trail_pct || s.trail_price || s.trail_atr,
    activate_pct: s.trail_activate_pct, breakeven_at_pct: s.breakeven_at_pct } : load("trailPrefs", TRAIL_DEFAULT);
  $("#trailPopBody").innerHTML = `<div class="trail-box"></div>`;
  mountTrailForm($("#trailPopBody .trail-box"), v);
  $("#trailPopRemove").classList.toggle("hidden", !s);
  $("#trailPopError").classList.add("hidden");
  pop.classList.remove("hidden");
  // open above the button, kept inside the window
  const r = anchor.getBoundingClientRect(), w = pop.offsetWidth, h = pop.offsetHeight;
  pop.style.left = Math.max(12, Math.min(r.right - w, innerWidth - w - 12)) + "px";
  pop.style.top = Math.max(12, r.top - h - 8 < 12 ? r.bottom + 8 : r.top - h - 8) + "px";
  pop.querySelector('[data-tr="value"]').focus();
}

function closeTrailPop() { $("#trailPop").classList.add("hidden"); }

function wireTrail() {
  $("#tkTrail").onchange = renderTicketTrail;
  wireTpLevels();
  wireBadges();
  wireSltpPop();
  wireCardTables();
  wireAdvOrders();
  wirePairGroup();
  wireEventTrades();
  $("#mktSpread").onclick = openSpreadPicker;
  $("#alertCount").textContent = alerts.length || "";
  $("#tkReduce").addEventListener("change", renderTicketTrail);
  $("#btab-positions").addEventListener("click", (e) => {
    const b = e.target.closest("[data-trail]");
    if (b) { e.stopPropagation(); if (autoBlocked()) return openAutoPitch(b, "trail"); openTrailPop(+b.dataset.trail, b); }
  });
  $("#btab-funding").addEventListener("click", async (e) => {
    const b = e.target.closest("[data-fund-more]");
    if (!b) return;
    b.disabled = true;
    await loadFundingPaid(true);
    b.disabled = false; // still there only if the request failed
  });
  $("#trailPopClose").onclick = $("#trailPopCancel").onclick = closeTrailPop;
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") closeTrailPop(); });
  document.addEventListener("mousedown", (e) => { if (!e.target.closest("#trailPop, [data-trail]")) closeTrailPop(); });
  const done = (res) => { stops = res.stops; closeTrailPop(); renderPositions(); };
  const fail = (err) => { $("#trailPopError").textContent = err.message; $("#trailPopError").classList.remove("hidden"); };
  $("#trailPopSave").onclick = async () => {
    const id = $("#trailPop").dataset.market, tr = readTrail($("#trailPopBody .trail-box"));
    if (!tr) return fail(new Error(t("Inserisci la distanza del trailing.")));
    try {
      const res = await api(`/trail/${id}`, { method: "PUT", body: JSON.stringify(tr) });
      store("trailPrefs", tr);
      done(res);
      toast(res.armed ? t("Trailing attivo su {sym}", { sym: byId[id].symbol }) : t("Trailing salvato: parte quando attivi Auto."));
    } catch (err) { fail(err); }
  };
  $("#trailPopRemove").onclick = async () => {
    const id = $("#trailPop").dataset.market;
    try {
      done(await api(`/trail/${id}`, { method: "DELETE" }));
      toast(t("Trailing rimosso: lo stop già piazzato resta su Lighter."));
    } catch (err) { fail(err); }
  };
}

// ================= resizable bottom panel =================
const BOTTOM_DEFAULT = 160; // the tabs, the column titles and two positions; drag the bar for more
const BOTTOM_ROWS = 3; // up to this many rows of positions always show whole, however low the bar was dragged
let bottomNeed = 0;
function fitBottomRows() {
  const box = $("#btab-positions"), tb = box.querySelector("table");
  if (tb && !box.offsetHeight) return; // folded, or another tab: what it needed last
  let need = 0;
  if (tb) {
    const rows = tb.tBodies[0].rows, last = rows[Math.min(BOTTOM_ROWS, rows.length) - 1];
    // what is above the table, the rows, and the sideways bar when there is one
    need = Math.ceil(box.getBoundingClientRect().top - $("#bottom").getBoundingClientRect().top
      + last.getBoundingClientRect().bottom - tb.getBoundingClientRect().top + box.offsetHeight - box.clientHeight);
  }
  if (need === bottomNeed) return;
  bottomNeed = need;
  setBottomHeight(load("bottomH", BOTTOM_DEFAULT));
}
function setBottomHeight(h) {
  h = Math.max(h, bottomNeed);
  const room = $("#bottom").parentElement.clientHeight; // 0 while the trade view is hidden
  if (room) h = Math.min(h, room - 220); // keep room for the charts
  h = Math.round(Math.max(90, h));
  $("#bottom").style.setProperty("--bottom-h", h + "px");
  return h;
}

function wireBottomSplit() {
  const bar = $("#bottomSplit");
  setBottomHeight(load("bottomH", BOTTOM_DEFAULT));
  bar.onpointerdown = (e) => {
    e.preventDefault();
    bar.setPointerCapture(e.pointerId);
    bar.classList.add("drag");
    document.body.classList.add("resizing");
    const bottomEdge = $("#bottom").getBoundingClientRect().bottom;
    let h = 0; // a press that doesn't move keeps the height chosen before
    bar.onpointermove = (ev) => { h = setBottomHeight(bottomEdge - ev.clientY); };
    bar.onpointerup = () => {
      bar.onpointermove = bar.onpointerup = null;
      bar.classList.remove("drag");
      document.body.classList.remove("resizing");
      if (h) store("bottomH", h);
    };
  };
  bar.ondblclick = () => store("bottomH", setBottomHeight(BOTTOM_DEFAULT));
  window.addEventListener("resize", () => setBottomHeight(load("bottomH", BOTTOM_DEFAULT)));
}

// ================= API key dialog =================
let keyFindTimer = 0;
const walletProviders = new Map(); // uuid -> { info, provider }
window.addEventListener("eip6963:announceProvider", (e) => {
  walletProviders.set(e.detail.info.uuid, e.detail);
  $("#keyWallet").classList.remove("hidden");
  $("#keyCreate").classList.remove("hidden");
  $("#keyNoWallet").classList.add("hidden");
});
window.dispatchEvent(new Event("eip6963:requestProvider"));
setTimeout(() => { // older wallets only inject window.ethereum
  if (!walletProviders.size && window.ethereum) {
    walletProviders.set("injected", { info: { name: "Browser wallet" }, provider: window.ethereum });
    $("#keyWallet").classList.remove("hidden");
    $("#keyCreate").classList.remove("hidden");
    $("#keyNoWallet").classList.add("hidden");
  }
}, 500);

// "Create a key with my wallet": the wallet's account, a free key index (3 and up: 0-2 belong to Lighter's
// app), a key made in this browser and registered with one signature, then connected like a pasted one
async function createWithWallet(provider) {
  keyError("");
  if (info.public && !$("#keyTerms").checked) return keyError(t("Spunta i Termini d'uso qui sotto per continuare"));
  const btn = $("#keyCreateBtn"), label = btn.textContent;
  btn.disabled = true;
  try {
    btn.textContent = t("Collegamento al wallet…");
    const [address] = await provider.request({ method: "eth_requestAccounts" });
    if (!address) throw new Error(t("Il wallet non ha condiviso nessun indirizzo"));
    $("#keyAddress").value = address;
    $("#keyAccount").value = "";
    await $("#keyFind").onclick();
    if ($("#keyAccount").value === "") throw new Error(t("Nessun account Lighter per questo wallet"));
    if (replacingKey) { // the new key is for the account connected now, not for the wallet's richest one
      const mine = Live.info().account_index, list = await api("/accounts_for_address?address=" + encodeURIComponent(address));
      if (!list.some((a) => a.index === mine)) throw new Error(t("Questo wallet non è quello del conto #{acc}: scegli l'altro nel wallet", { acc: mine }));
      $("#keyAccount").value = mine;
    }
    const account_index = +$("#keyAccount").value;
    const used = await api("/api_keys?account_index=" + account_index).catch(() => []);
    let api_key_index = 3;
    while (used.includes(api_key_index)) api_key_index++;
    if (api_key_index > 254) throw new Error(t("Nessun indice libero per una nuova chiave"));
    btn.textContent = t("Preparazione…");
    const made = await Live.createKey({ account_index, api_key_index, provider, address,
      step: (s) => { btn.textContent = s === "sign" ? t("Firma nel wallet…") : t("Registrazione su Lighter…"); } });
    btn.textContent = t("Collegamento…");
    $("#keyIndex").value = made.api_key_index;
    $("#keyPrivate").value = made.key;
    $("#keyForm").requestSubmit(); // checked and kept like a pasted key
  } catch (e) {
    keyError(e && e.code === 4001 ? t("Richiesta rifiutata nel wallet") : (e && e.message) || String(e));
  } finally {
    btn.disabled = false;
    btn.textContent = label;
  }
}

async function useWallet(provider) {
  keyError("");
  try {
    const [address] = await provider.request({ method: "eth_requestAccounts" });
    if (!address) return keyError(t("Il wallet non ha condiviso nessun indirizzo"));
    $("#keyAddress").value = address;
    $("#keyFind").onclick().catch(() => {}); // shown in the dialog already
  } catch (e) {
    keyError(e.code === 4001 ? t("Richiesta rifiutata nel wallet") : e.message);
  }
}

// ---------- API keys of Lighter's old type (Schnorr) ----------
// A strip under the welcome bar (closed, it comes back after a week) and a note in the key dialog. The new key takes
// the old one's place without disconnecting, so trailing stops and rules stay; only then is the old one to delete.
let replacingKey = false, keysToDelete = [], oldKeysShown = "";
function renderOldKeys(force = false) {
  const old = Live.on ? Live.oldKeys() : {}, list = [old.browser, old.auto].filter((n) => n != null);
  const open = list.length > 0 && Date.now() - load("oldKeyLater", 0) > 7 * 86400000;
  const now = JSON.stringify([list, open, LANG, keysToDelete]);
  if (!force && now === oldKeysShown) return;
  oldKeysShown = now;
  const keys = list.map((n) => "#" + n).join(", ");
  $("#oldKeyBar").classList.toggle("hidden", !open);
  $("#oldKeyBarText").textContent = t("Lighter sta abbandonando le chiavi Schnorr, come la tua API key {keys}: creane una nuova, poi elimina la vecchia.", { keys });
  // the browser's key first; the automations' has its own button, in its box
  $("#keyOld").classList.toggle("hidden", old.browser == null);
  $("#keyOldText").textContent = t("La chiave #{n} è di tipo Schnorr, che Lighter sta abbandonando. Creane una nuova: prende il suo posto qui, poi elimini la vecchia su Lighter.", { n: old.browser });
  $("#keyOldDone").classList.toggle("hidden", !keysToDelete.length);
  $("#keyOldDoneText").textContent = t("La nuova chiave è al suo posto. Ora elimina la vecchia ({keys}) su Lighter.", { keys: keysToDelete.map((n) => "#" + n).join(", ") });
}
function keyReplaced(n) {
  if (!keysToDelete.includes(n)) keysToDelete.push(n);
  toast(t("Nuova chiave attiva: ora elimina la vecchia #{n} dalla pagina API keys di Lighter", { n }), "ok"); // stays in the bell
  renderOldKeys(true);
}
// the form for a new key while the old one stays connected, until the new one is accepted
function replaceBrowserKey() {
  replacingKey = true;
  $("#keyConnected").classList.add("hidden");
  $("#keyForm").classList.remove("hidden");
  $("#keyTitle").textContent = t("Nuova API key");
  $("#keyAccount").value = Live.info().account_index;
  $("#keyIndex").value = $("#keyPrivate").value = "";
  $("#keyRemember").checked = Live.remembered();
  keyReady();
}

function openKeyDialog(justConnected = false) {
  replacingKey = false;
  const browser = !!info.public, on = browser ? Live.on : info.trading;
  $("#keyModal").classList.toggle("browser", browser);
  $("#keyTerms").required = browser;
  $("#keyTerms").checked = load("termsAccepted", null) === TERMS_VERSION;
  $("#keyConnected").classList.toggle("hidden", !on);
  $("#keyForm").classList.toggle("hidden", on);
  $("#autoDone").classList.add("hidden");
  $("#keyTitle").textContent = on ? t("API key collegata") : t("Collega un'API key");
  if (on) {
    $("#keyOk").classList.toggle("hidden", justConnected !== true);
    const k = browser ? Live.info() : info;
    $("#keyFactAcc").textContent = "#" + k.account_index;
    $("#keyFactIdx").textContent = k.api_key_index == null ? "—" : "#" + k.api_key_index;
    $("#keyFactWhere").textContent = browser ? t("questo browser") : info.credentials === "env" ? t("file env del server") : "data/credentials.json";
    renderKeyEquity();
    $("#keyEnvNote").classList.toggle("hidden", browser || info.credentials !== "env");
    renderKeyAuto();
    renderKeyDevices();
    renderOldKeys(true);
    // on the public site the browser key has its own section, with its own Disconnect
    $("#keyBrowser").classList.toggle("hidden", !browser);
    $("#keyBrowserState").textContent = t("collegata");
    $("#keyRemove").classList.toggle("hidden", browser || info.credentials === "env");
    $("#keyConfirmText").textContent = browser ? t("Scollegare la chiave da questo browser? Torni al paper trading. Le automazioni sul server restano come sono.") : t(KEY_CONFIRM_TEXT);
    showKeyConfirm(false);
  }
  $("#keyError").classList.add("hidden");
  $("#keyAccounts").innerHTML = "";
  pasteOpen($("#keyPrivate").value.trim() !== "" || $("#keyAddress").value.trim() !== "");
  const mobileHint = browser && !walletProviders.size && matchMedia("(pointer: coarse)").matches;
  $("#keyMobileHint").classList.toggle("hidden", !mobileHint);
  // on the public site the wallet button shows even without a wallet, so the way exists: a line says what it needs
  if (browser) $("#keyCreate").classList.remove("hidden");
  $("#keyNoWallet").classList.toggle("hidden", walletProviders.size > 0 || mobileHint);
  keyReady();
  $("#keyShade").classList.remove("hidden");
  $("#keyModal").classList.remove("hidden");
  // the cursor in the first field, but not on a phone or tablet, where it would pop the keyboard over the dialog
  if (!on && !touchUI()) $(browser || info.account_index == null ? "#keyAddress" : "#keyIndex").focus();
}

// with a wallet, "or paste a key you already have" opens the paste fields (folded until then)
function pasteOpen(open) {
  $("#keyForm").classList.toggle("paste-closed", !open);
  $("#keyPasteBtn").setAttribute("aria-expanded", String(open));
}
$("#keyPasteBtn").onclick = () => {
  const open = $("#keyForm").classList.contains("paste-closed");
  pasteOpen(open);
  if (open && !touchUI()) $("#keyAddress").focus();
};

// Verify and connect lights up once it has what it needs: the key, an account (or an address to find it) and,
// on the public site, the terms ticked
function keyReady() {
  const addr = /^0x[0-9a-fA-F]{40}$/.test($("#keyAddress").value.trim()), acc = $("#keyAccount").value !== "";
  const ready = $("#keyPrivate").value.trim().length > 20 && (addr || acc) && (!info.public || $("#keyTerms").checked);
  $("#keySubmit").classList.toggle("ready", ready);
}

// the terms accepted when a key was connected (terms.html); a new date asks again
const TERMS_VERSION = "2026-11-03";

const KEY_AUTO_NOTE = $("#keyAutoNote").textContent; // as written in index.html
const KEY_CONFIRM_TEXT = $("#keyConfirmText").textContent; // the self-hosted wording, likewise
// automations on the server for a browser key: on with key #N, or the form to hand one over
function renderKeyAuto() {
  const show = !!info.public && !!info.browser_automations && Live.on, a = Live.auto();
  $("#keyAuto").classList.toggle("hidden", !show);
  // the top facts list both keys: "API key browser" and "API key automazioni" once the second exists
  const two = show && !!a.on;
  $("#keyFactIdxLab").textContent = two ? t("API key browser") : "API key";
  $("#keyFactAutoLab").classList.toggle("hidden", !two);
  $("#keyFactAuto").classList.toggle("hidden", !two);
  if (two) $("#keyFactAuto").textContent = "#" + a.api_key_index;
  if (!$("#keyConnected").classList.contains("hidden")) $("#keyTitle").textContent = two ? t("API key collegate") : t("API key collegata");
  if (!show) return;
  renderKeyAutoState(a); // the key's number is in the facts above
  const old = a.on && Live.oldKeys().auto != null; // on with a key to replace: the same form, for the new one
  $("#keyAutoForm").classList.toggle("hidden", !!a.on && !old);
  // with a wallet in the browser the key is made with it, and pasting one is folded; without, pasting is the way
  const wallet = (!a.on || old) && walletProviders.size > 0;
  $("#keyAutoCreate").classList.toggle("hidden", !wallet);
  $("#keyAutoWallets").classList.add("hidden");
  autoPasteOpen(!wallet);
  $("#keyAutoBtns").classList.toggle("hidden", !a.on); // Auto on / off, and deleting the key: two things, two buttons
  renderKeyAutoArm();
  $("#keyAutoNote").classList.toggle("hidden", !!a.on && !old); // why a second key is needed: only until there is one
  $("#keyAutoNote").textContent = old ? t("Questa chiave è di tipo Schnorr, che Lighter sta abbandonando. Sostituiscila qui: trailing, regole e Auto restano come sono.") : t(KEY_AUTO_NOTE);
  $("#keyAutoCreateBtn").textContent = t(old ? "Sostituisci con il wallet" : "Attiva con il wallet");
  $("#keyAutoSubmit").textContent = t(old ? "Sostituisci la chiave" : "Attiva le automazioni");
  $("#keyAutoError").classList.add("hidden");
}

// the dialog's Auto switch: brake when on, arm when off, like the panel's
// on with Auto armed, paused with the key on the server but Auto off, off without the key
function renderKeyAutoState(a = Live.auto()) {
  const st = !a.on ? "off" : info.armed ? "on" : "paused";
  $("#keyAutoState").textContent = t({ on: "attive", paused: "in pausa", off: "spente" }[st]);
  $("#keyAutoState").className = st === "on" ? "up" : "muted";
}

function renderKeyAutoArm() {
  const b = $("#keyAutoArm");
  if (!b) return;
  if (info.public) renderKeyAutoState();
  b.classList.toggle("b-brake", !!info.armed);
  b.classList.toggle("b-arm", !info.armed);
  // the confirm writes on the span (data-ck), never over it: the text always goes back into the span
  const sp = $("span", b) || b.appendChild(Object.assign(document.createElement("span"), { textContent: "" }));
  if (!b.contains(sp) || b.childNodes.length > 1) { b.textContent = ""; b.appendChild(sp); }
  sp.dataset.ck = "armed";
  sp.textContent = info.armed ? t("Spegni Auto") : t("Accendi Auto");
}

function autoPasteOpen(open) {
  $("#keyAutoForm").classList.toggle("folded", !open);
  $("#keyAutoPasteBtn").setAttribute("aria-expanded", String(open));
}

let devReqSeq = 0;
function devSeenText(ts) {
  const s = Math.max(0, Math.floor(Date.now() / 1000) - Number(ts || 0));
  if (s < 300) return t("attiva ora");
  if (s < 3600) return t("vista {n}m fa", { n: Math.floor(s / 60) });
  if (s < 86400) return t("vista {n}h fa", { n: Math.floor(s / 3600) });
  return t("vista {n}g fa", { n: Math.floor(s / 86400) });
}

function setDevExpanded(open) {
  const box = $("#keyDevices");
  if (!box) return;
  box.classList.toggle("collapsed", !open);
  $("#keyDevToggle")?.setAttribute("aria-expanded", String(open));
}

async function renderKeyDevices() {
  const box = $("#keyDevices"), list = $("#keyDevList"), cnt = $("#keyDevCount");
  if (!box || !list) return;
  if (!info.public || !Live.on) { box.classList.add("hidden"); return; }
  const mySeq = ++devReqSeq;
  const data = await Live.listKeys().catch(() => null);
  if (mySeq !== devReqSeq || !data || !data.keys.length) { box.classList.add("hidden"); return; }
  const { keys, devices, auto_key, current, can_rename } = data;
  const rank = (k) => {
    const i = k.api_key_index, d = devices[String(i)];
    if (i === current) return 0;
    if (i === auto_key) return 1;
    if (d && d.last_seen) return 2;
    if (d && d.label) return 3;
    return i <= 3 ? 5 : 4;
  };
  const sorted = keys.slice().sort((a, b) => {
    const ra = rank(a), rb = rank(b);
    if (ra !== rb) return ra - rb;
    if (ra === 2) return (devices[String(b.api_key_index)]?.last_seen || 0) - (devices[String(a.api_key_index)]?.last_seen || 0);
    return a.api_key_index - b.api_key_index;
  });

  const customCount = sorted.filter((k) => k.api_key_index > 3).length;
  const collapsible = customCount > 4;
  box.classList.remove("hidden");
  box.classList.toggle("collapsible", collapsible);
  cnt.textContent = String(sorted.length);
  setDevExpanded(!collapsible);
  $("#keyDevToggle").onclick = () => {
    if (!box.classList.contains("collapsible")) return;
    setDevExpanded(box.classList.contains("collapsed"));
  };

  list.textContent = "";
  for (const k of sorted) {
    const idx = k.api_key_index;
    const dev = devices[String(idx)] || {};
    const isCur = idx === current, isAuto = idx === auto_key;
    const defLabel = isAuto ? t("Automazioni") : idx <= 3 ? "Lighter app" : t("Chiave esterna");
    let label = dev.label || defLabel;

    const row = document.createElement("div");
    row.className = "key-dev-row";

    const idEl = document.createElement("span");
    idEl.className = "key-dev-idx";
    idEl.textContent = `#${idx}`;

    const infoEl = document.createElement("div");
    infoEl.className = "key-dev-info";

    const nameEl = document.createElement("span");
    nameEl.className = "key-dev-name";
    nameEl.textContent = label;

    const subEl = document.createElement("span");
    subEl.className = "key-dev-sub" + (isCur || (isAuto && info.armed) ? " up" : "");
    subEl.textContent = isCur ? t("questo browser")
      : isAuto ? (info.armed ? t("server · attive") : t("server · in pausa"))
      : dev.last_seen ? devSeenText(dev.last_seen)
      : idx <= 3 ? t("app di Lighter") : t("non usata su LighterDeck");

    infoEl.append(nameEl, subEl);
    if (dev.conflict) {
      row.classList.add("conflict");
      const warnEl = document.createElement("span");
      warnEl.className = "key-dev-warn";
      const agents = Array.isArray(dev.conflict_agents) && dev.conflict_agents.length ? dev.conflict_agents.join(", ") : "";
      warnEl.textContent = agents
        ? t("Usata su più dispositivi ({list}) — meglio una chiave per dispositivo", { list: agents })
        : t("Usata su più dispositivi — meglio una chiave per dispositivo");
      infoEl.append(warnEl);
    }
    row.append(idEl, infoEl);

    if (can_rename && !isAuto) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "key-dev-edit";
      btn.title = t("Rinomina dispositivo");
      btn.setAttribute("aria-label", t("Rinomina dispositivo"));
      btn.textContent = "✎";
      btn.onclick = () => {
        if (infoEl.querySelector("input")) return;
        const inp = document.createElement("input");
        inp.type = "text";
        inp.className = "key-dev-inp";
        inp.maxLength = 32;
        inp.value = dev.label || "";
        inp.placeholder = defLabel;
        nameEl.replaceWith(inp);
        btn.classList.add("hidden");
        inp.focus({ preventScroll: true });
        inp.select();
        let done = false;
        const finish = async (save) => {
          if (done) return;
          done = true;
          const next = inp.value.trim();
          inp.replaceWith(nameEl);
          btn.classList.remove("hidden");
          if (!save || next === (dev.label || "")) return;
          nameEl.textContent = next || dev.agent || defLabel;
          try {
            const res = await Live.renameDevice(idx, next);
            const updated = res && res.devices && res.devices[String(idx)];
            dev.label = updated && updated.label ? updated.label : "";
            nameEl.textContent = dev.label || defLabel;
          } catch (e) {
            nameEl.textContent = label;
            toast(e.message || String(e), true);
          }
          label = nameEl.textContent;
        };
        inp.onkeydown = (e) => {
          if (e.key === "Enter") { e.preventDefault(); finish(true); }
          else if (e.key === "Escape") { e.preventDefault(); finish(false); }
        };
        inp.onblur = () => finish(true);
      };
      row.append(btn);
    }
    list.append(row);
  }
}
function autoTurnedOn(replaced = null) {
  $("#keyAutoPrivate").value = "";
  if (replaced != null) { renderKeyAuto(); return keyReplaced(replaced); }
  document.body.classList.add("browser-auto");
  renderKeyAuto();
  if ($("#keyModal").classList.contains("hidden")) return toast(t("Automazioni attive: accendi Auto per farle partire"));
  // the dialog becomes one good screen: it worked, and the next step is right there
  renderArmed(!!Live.auto().armed);
  const armed = info.armed;
  $("#keyConnected").classList.add("hidden");
  $("#keyTitle").textContent = t("Automazioni");
  $("#autoDoneText").textContent = armed ? t("Auto è già acceso: trailing SL, breakeven ed event trade lavorano per te anche a browser chiuso.")
    : t("Accendi Auto e trailing SL, breakeven ed event trade lavorano per te anche a browser chiuso.");
  $("#autoDoneArm").classList.toggle("hidden", armed);
  $("#autoDoneClose").textContent = t(armed ? "Fatto" : "Non ora");
  $("#autoDone").classList.remove("hidden");
  $(armed ? "#autoDoneClose" : "#autoDoneArm").focus();
}
// the automations' key made with the wallet: one signature, nothing to copy
async function autoWithWallet(provider) {
  const btn = $("#keyAutoCreateBtn"), box = $("#keyAutoError"), replaced = Live.oldKeys().auto, label = btn.textContent;
  box.classList.add("hidden");
  btn.disabled = true;
  btn.textContent = t("Collegamento al wallet…");
  try {
    await Live.autoCreate({ provider, step: (s) => { btn.textContent = t(s === "sign" ? "Firma nel wallet…" : s === "auto" ? "Verifica in corso…" : "Registrazione su Lighter…"); } });
    btn.textContent = label;
    autoTurnedOn(replaced);
  } catch (e) {
    btn.textContent = label;
    box.textContent = e && e.code === 4001 ? t("Richiesta rifiutata nel wallet") : (e && e.message) || String(e);
    box.classList.remove("hidden");
  } finally {
    btn.disabled = false;
  }
}

function renderKeyEquity() {
  $("#keyFactEq").textContent = account ? fusd(account.total_value) : t("caricamento…");
}

// the browser key forgotten by this browser; the automations on the server keep their own key and go on
function disconnectBrowserKey() {
  Live.disconnect();
  browserKeyChanged();
  toast(t("API key scollegata: torni al paper trading"));
}

function showKeyConfirm(show) {
  $("#keyConfirm").classList.toggle("hidden", !show);
  $("#keyActions").classList.toggle("hidden", show);
}

// closing the dialog without connecting: back to paper on a live site (its default)
function dismissKeyDialog() {
  closeKeyDialog();
  if (liveFirst() && !Live.on && !Paper.on) setPaper(true);
}

function closeKeyDialog() {
  $("#keyShade").classList.add("hidden");
  $("#keyModal").classList.add("hidden");
  $("#keyPrivate").value = $("#keyAutoPrivate").value = ""; // never keep a key in the page longer than needed
}

function keyError(msg) {
  const box = $("#keyError");
  box.textContent = msg;
  box.classList.toggle("hidden", !msg);
}

// the browser key connected or removed: live with it; without it, paper where the site has no live trading
function browserKeyChanged() {
  document.body.classList.toggle("browser-key", Live.on);
  if (!Live.on) keysToDelete = [];
  renderOldKeys(true);
  setPaper(!Live.on && !liveFirst());
}

function credentialsChanged(newInfo) {
  info = { ...info, ...newInfo };
  liveTrading = info.trading;
  info.trading = Paper.on || liveTrading;
  account = null;
  renderArmed(info.armed);
  renderAccount();
  loadOrders(true);
}

// the network badge: its logo and name, as in the menu; blue on the testnet. Paper / Live says whether orders are real
// the same LighterDeck on Lighter's other networks: the badge opens them, on the same page and market
// the exchanges the menu switches between, each a LighterDeck site of its own (info.network_sites); the testnet
// still runs for the tests but isn't offered
const NETWORKS = { mainnet: ["Lighter Core", "L'exchange principale di Lighter"],
  robinhood: ["Lighter Robinhood", "Lighter su Robinhood Chain: mercati, conti e chiavi propri"] };
const NET_ICONS = { mainnet: "net-lighter.svg?v=1", robinhood: "net-robinhood.png?v=1" };
const NET_NAMES = { ...Object.fromEntries(Object.entries(NETWORKS).map(([k, v]) => [k, v[0]])), testnet: "Testnet" };
function renderNetMenu() {
  const sites = (info && info.network_sites) || {};
  const ids = Object.keys(NETWORKS).filter((id) => sites[id]);
  const on = ids.length > 1;
  $(".net-pick").classList.toggle("switch", on);
  if (!on) return;
  $("#netMenu").innerHTML = ids.map((id) => `<button type="button" data-net="${id}" class="${id === info.network ? "active" : ""}">
      ${NET_ICONS[id] ? `<img class="net-ico" src="${NET_ICONS[id]}" alt="">` : ""}<span>${NETWORKS[id][0]}</span><span class="check">✓</span></button>`).join("");
  $("#netBadge").onclick = (e) => {
    e.stopPropagation();
    $("#themeMenu").classList.add("hidden"); $("#langMenu").classList.add("hidden"); $("#notifMenu").classList.add("hidden");
    $("#netMenu").classList.toggle("hidden");
    fitInView($("#netMenu"));
  };
  $("#netMenu").onclick = (e) => {
    e.stopPropagation();
    const b = e.target.closest("[data-net]");
    if (!b) return;
    $("#netMenu").classList.add("hidden");
    if (b.dataset.net !== info.network) location.href = sites[b.dataset.net] + location.pathname + location.search;
  };
  if (!renderNetMenu.wired) document.addEventListener("click", () => $("#netMenu").classList.add("hidden"));
  renderNetMenu.wired = true;
}

function renderNetBadge() {
  if (!info) return;
  const real = !Paper.on && (Live.on || (!info.public && liveTrading));
  const cls = info.network === "testnet" ? "testnet" : "";
  for (const el of [$("#netBadge")]) el.className = "net" + (cls ? " " + cls : "");
  $("#netBadge").title = info.network === "testnet" ? t("Rete di prova di Lighter: niente soldi veri")
    : real ? t("Rete vera di Lighter: gli ordini sono reali") : t("Prezzi dalla rete vera di Lighter; qui non si muovono soldi veri");
}

// ================= paper trading =================
// live prices, simulated money (paper.js). A public site without live trading always runs it; one with
// live trading (BROWSER_TRADING) puts the visitor's own Lighter account first and keeps paper as a choice.
let liveTrading = false;
const autoOn = () => Paper.on || info.armed;
const liveFirst = () => !!(info && info.public && info.browser_trading);
const paperOnly = () => !!info.public && !info.browser_trading;

// paper at start: the choice made last time; on a live site a visitor who already has a paper account keeps it
function paperAtStart() {
  if (paperOnly()) return true;
  const chosen = load("paper", null);
  if (chosen !== null) return chosen;
  return liveFirst();
}

function setPaper(on) {
  Paper.on = !Live.on && (paperOnly() || on);
  if (!paperOnly()) store("paper", Paper.on);
  info.trading = Paper.on || liveTrading || Live.on;
  document.body.classList.toggle("paper", Paper.on);
  account = Paper.on ? Paper.account() : Live.on ? Live.account() : null;
  stops = Paper.on ? Paper.stops() : {};
  exits = Paper.on ? Paper.exits() : {};
  pairs = [];
  eventRules = [];
  loadEventRules();
  openOrders = {};
  renderOrdCount();
  logSeq = 0;
  for (const box of [$("#btab-log"), $("#activityLog")]) box.innerHTML = `<div class="empty">${t("Nessuna attività.")}</div>`;
  if (Paper.on) addLogs(Paper.logs(0));
  else api("/logs").then(addLogs).catch(() => {});
  if ((Paper.on || Live.on) && ["auto", "activity", "account"].includes(curView)) switchView("trade");
  renderAccount();
  loadOrders(true);
  if (!$("#btab-trades").classList.contains("hidden")) loadTrades();
  if (!$("#btab-funding").classList.contains("hidden")) loadFundingPaid();
}

// under the ticket's button, on a live site: the way to paper when nothing is connected
function renderTicketSwitch() {
  const el = $("#tkSwitch");
  const show = liveFirst() && !Live.on && !Paper.on && !info.trading; // from paper, Paper / Live does it
  el.classList.toggle("hidden", !show);
  if (show) el.textContent = t("Oppure prova in paper trading");
}

function renderPaperModal() {
  const s = Paper.summary(), pnl = s.equity - s.balance;
  $("#paperEq").textContent = fusd(s.equity);
  $("#paperPnl").textContent = `${fusd(pnl)} · ${fpct(pnl / s.balance * 100)}`;
  $("#paperPnl").className = cls(pnl);
  $("#paperCount").textContent = s.trades;
  $("#paperSince").textContent = new Date(s.start).toLocaleDateString(LOCALE, { day: "numeric", month: "short", year: "numeric" });
  $$("#paperBal button").forEach((b) => b.classList.toggle("active", +b.dataset.bal === (renderPaperModal.bal || s.balance)));
  $("#paperLive").classList.toggle("hidden", !!info.public && !info.browser_trading);
}

function openPaperModal() {
  renderPaperModal.bal = null;
  renderPaperModal();
  $("#paperVeil").classList.remove("hidden");
  $("#paperModal").classList.remove("hidden");
}

function closePaperModal() {
  $("#paperVeil").classList.add("hidden");
  $("#paperModal").classList.add("hidden");
  cancelConfirm();
}

function wirePaper() {
  $("#paperClose").onclick = $("#paperVeil").onmousedown = closePaperModal;
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !$("#paperModal").classList.contains("hidden")) closePaperModal(); });
  $("#paperBal").onclick = (e) => {
    const b = e.target.closest("[data-bal]");
    if (b) { renderPaperModal.bal = +b.dataset.bal; renderPaperModal(); }
  };
  $("#paperReset").onclick = () => {
    const bal = renderPaperModal.bal || Paper.summary().balance;
    if (!askConfirm("paperReset", t("Conferma: ricomincia con {bal}", { bal: fusd(bal, 0) }))) return;
    Paper.reset(bal);
    setPaper(true);
    renderPaperModal();
    toast(t("Paper trading ripartito con {bal}", { bal: fusd(bal, 0) }));
  };
  async function goLive() {
    if (info.public) {
      if (Live.saved()) {
        try {
          if (await Live.restore()) {
            browserKeyChanged();
            toast(t("Trading live"), false, "ON", "tb-live");
            return;
          }
        } catch {}
      }
      return openKeyDialog(); // live needs a key, kept in this browser
    }
    setPaper(false);
    if (liveTrading) toast(t("Trading live"), false, "ON", "tb-live");
    else toast(t("Sola lettura"));
  }
  $("#paperLive").onclick = () => {
    closePaperModal();
    goLive();
  };
  $("#tkSwitch").onclick = () => {
    if (Paper.on) return goLive();
    if (Live.on) { Live.pause(); document.body.classList.remove("browser-key"); }
    setPaper(true);
    toast(t("Paper trading"), false, "ON", "tb-paper");
  };
  $("#keyPaper").onclick = () => {
    closeKeyDialog();
    if (Live.on) { Live.pause(); document.body.classList.remove("browser-key"); } // keep the saved key when switching to paper
    setPaper(true);
    toast(t("Paper trading"), false, "ON", "tb-paper");
  };
}

// ================= guided tour of the Trade page =================
// a spotlight on one part of the page at a time, with a card beside it; steps whose part isn't on screen
// (a phone's layout, a closed panel) are skipped
const TOUR_STEPS = () => [
  { title: "Benvenuto su LighterDeck", text: liveFirst()
    ? "Un terminale per i perpetual di Lighter. Parti in paper trading, con soldi virtuali e prezzi veri: nessun rischio finché non colleghi una chiave. Ecco la pagina Trade in un minuto."
    : "Un terminale per i perpetual di Lighter, con paper trading: soldi virtuali e prezzi veri, senza rischi. Ecco la pagina Trade in un minuto." },
  { sel: "#ticker", title: "I tuoi preferiti", text: "Prezzo e variazione 24h dei mercati che segui. Passa il mouse per un grafico rapido, clicca per aprirlo, trascina per riordinarli. Ci sono anche i pair, come LIT/HYPE." },
  { sel: ".marketbar", title: "Mercato e statistiche", text: "Clicca il nome per scegliere fra cripto, azioni, indici, materie prime e valute; ★ lo mette nei preferiti. ÷ Spread divide il mercato per un altro, per il pair trading. Clicca il funding per il suo storico." },
  { sel: "#view-trade .toolbar", title: "Timeframe e layout", text: "Timeframe, uno, due o quattro grafici, gli elementi da mostrare sul grafico, order book e trades." },
  { sel: "#charts", title: "Grafici", text: "Clicca un grafico per renderlo attivo: ticket e statistiche seguono quello. Clic destro su un prezzo per un limit o un alert; le linee di ordini, SL e TP si trascinano col mouse." },
  { sel: "#view-trade .ticket", title: "Ticket", text: "Market, limit e ordini avanzati: condizionale, TWAP, scale, chase, iceberg ed event trade. Leva, stop-loss, più take-profit e trailing stop si impostano prima di inviare." },
  { sel: "#modeBtn", title: liveFirst() ? "Paper o Live" : "Paper trading", text: liveFirst()
    ? "Qui scegli Paper o Live, colleghi la tua API key di Lighter e accendi o spegni Auto. Paper usa soldi virtuali; la chiave resta in questo browser."
    : "Qui vedi il conto paper: saldo, PnL e la possibilità di ripartire da zero." },
  { sel: "#bottom", title: "Posizioni e ordini", text: "Posizioni aperte, ordini, storico di trade e funding, esecuzioni e alert di prezzo." },
  { sel: "#view-trade .card.cal", title: "Calendario", text: "Aperture dei mercati ed eventi macro del mercato che guardi: sul grafico compaiono come segni, per non farti sorprendere." },
  { sel: "#views", title: "Le altre pagine", text: "Mercati per confrontarli tutti, il Calendario completo, Automazioni per ciò che lavora da solo (stop che seguono il prezzo, event trade…) e Account per equity e PnL." },
  { sel: "#hkOpen", title: "Scorciatoie", text: "Premi ? per vedere le scorciatoie da tastiera. Buon trading!" },
];
// the advanced tour: what LighterDeck adds to Lighter. A step can open its own page (view) and menu (enter), and
// puts back what it opened (leave); nothing it does is stored, and no step touches what is typed in the ticket
const tourProt = (k) => {
  let opened = false;
  return { when: () => !activePair() && !!tourTarget({ sel: ".tk-prot-btns" }),
    enter: () => { if (!protOpen[k]) { toggleTicketProtection(k); opened = true; } },
    leave: () => { if (opened) { toggleTicketProtection(k); opened = false; } } };
};
const tourAuto = () => !document.body.classList.contains("no-auto");
const ADV_TOUR_STEPS = () => [
  { title: "Oltre il ticket", text: "Cosa aggiunge LighterDeck ai mercati di Lighter: pair trading, automazioni, calendario e altre chicche. Il tour apre menu e pagine da solo e alla fine rimette tutto com'era: non invia nessun ordine." },
  { sel: "#mktSpread", title: "Un mercato contro un altro", text: "÷ Spread apre il grafico di un rapporto, come ETH/BTC, con bande z-score, correlazione e half-life. Il ticket compra un mercato e vende l'altro con un clic, e puoi mettere SL e TP sul rapporto." },
  { sel: "#indMenu", title: "Trade grandi, liquidazioni e Binance", text: "In Avanzato, oltre a indicatori e disegni, i trade grandi e le liquidazioni diventano cerchi sulle candele. Più in basso nel menu c'è il prezzo di Binance Futures, con lo spread da Lighter in punti base.",
    when: () => !phoneUI(),
    enter() { this.was = chartMode; setChartMode("advanced", false); renderIndMenu(); $("#indMenu").classList.remove("hidden"); fitInView($("#indMenu")); },
    leave() { $("#indMenu").classList.add("hidden"); setChartMode(this.was, false); } },
  { sel: "#fundPop", title: "Il funding, per esteso", text: "Il tasso su settimana, mese e anno, il conto alla rovescia al prossimo e lo storico fino a 3 mesi. Il pulsante Binance mette accanto il funding di Binance, per vedere dove costa meno.",
    when: () => !activePair() && !!tourTarget({ sel: "#stFundBtn" }), enter: () => toggleFunding(true), leave: () => toggleFunding(false) },
  { sel: "#advMenu", title: "Ordini che lavorano da soli", text: "Chase Limit insegue il miglior prezzo restando maker, Iceberg mostra solo una fetta alla volta, Scale distribuisce i limit su una fascia e Basket apre più mercati in un solo invio.",
    when: () => !!tourTarget({ sel: "#advBtn" }),
    enter: () => { $("#advMenu").classList.remove("hidden"); fitInView($("#advMenu")); }, leave: () => $("#advMenu").classList.add("hidden") },
  { sel: "#tkSlSec", title: "Uno stop che segue il prezzo", text: "Sotto SL c'è il Trailing SL: lo stop avanza mentre la posizione guadagna e non torna mai indietro. La distanza può essere in % di PnL, % di prezzo, $ o ATR, e può passare prima a breakeven.", ...tourProt("sl") },
  { sel: "#tkTpSec", title: "Uscire a pezzi", text: "Uscite scalari divide il take-profit in 2–5 livelli, ognuno con la sua quota della posizione. Dopo il TP1 lo stop può passare a breakeven.", ...tourProt("tp") },
  { view: "markets", sel: "#mktTable", title: "Tutti i mercati a confronto", text: "Clicca una colonna per ordinare. Per il funding vedi quante delle ultime 6 ore sono state calde e quanto incassa al giorno, su $1.000, il lato che lo riceve." },
  { view: "cal", sel: "#view-cal .cp-main", title: tourAuto() ? "Il calendario che si può tradare" : "Calendario", text: tourAuto()
    ? "Dati macro, scorte di energia, trimestrali e scadenze delle opzioni, filtrati per mercato. Con ⚡ prepari un trade sull'evento: entra all'uscita del dato o sulla rottura del range, con stop e target."
    : "Dati macro, scorte di energia, trimestrali e scadenze delle opzioni, filtrati per mercato. Puoi aggiungere anche eventi tuoi, come uno sblocco di token." },
  { view: "auto", sel: "#axHero", title: "Il motore accanto a Lighter", text: "Le automazioni girano su un server vicino a Lighter, anche a pagina chiusa. Qui vedi la latenza misurata adesso, la tua e la nostra. Le accendi tu, con una chiave separata.", when: tourAuto },
  { view: "auto", sel: ".ax-mcp", title: "Chiedi al tuo agente AI", text: "Collega Claude, ChatGPT o un altro client MCP a questo indirizzo: legge mercati, funding, book e calendario e calcola l'anteprima di un ordine. Non serve una chiave e non può inviare ordini." },
  { sel: "#hkOpen", title: "Tutto da tastiera", text: "B e S per il lato, M e L per il tipo, Invio per inviare, F chiude, R inverte, A mette un alert sotto il mouse, 1–9 aprono i preferiti. Premi ? per l'elenco completo.", when: () => !!tourTarget({ sel: "#hkOpen" }) },
];
const tour = { steps: [], i: 0, el: null, view: null, on: null }; // view: the page to go back to; on: the step whose menu is open
const tourTarget = (s) => {
  const el = s.sel && $(s.sel);
  if (!el) return null;
  const r = el.getBoundingClientRect();
  return r.width > 4 && r.height > 4 && getComputedStyle(el).visibility !== "hidden" ? el : null;
};
function startTour(steps = TOUR_STEPS) {
  tour.view = curView;
  if (curView !== "trade") switchView("trade", { fromUrl: steps !== TOUR_STEPS });
  hidePeek();
  if (!tour.el) {
    tour.el = document.createElement("div");
    tour.el.className = "tour hidden";
    tour.el.innerHTML = `<div class="tour-block"></div><div class="tour-spot"></div>
      <div class="tour-card" role="dialog" aria-live="polite"><div class="tour-head"><b></b><button type="button" class="xbtn" data-tour="end" aria-label="${esc(t("Chiudi"))}">✕</button></div>
      <p></p><div class="tour-foot"><span class="muted"></span><div class="grow"></div>
      <button type="button" class="tool" data-tour="back"></button><button type="button" class="primary" data-tour="next"></button></div></div>`;
    document.body.append(tour.el);
    tour.el.onclick = (e) => {
      e.stopPropagation(); // a click on the page closes the menus, the one just opened by a step too
      const b = e.target.closest("[data-tour]");
      if (b) tourGo(b.dataset.tour);
    };
    document.addEventListener("keydown", (e) => {
      if (tour.el.classList.contains("hidden")) return;
      if (e.key === "Escape") tourGo("end");
      else if (e.key === "ArrowRight" || e.key === "Enter") tourGo("next");
      else if (e.key === "ArrowLeft") tourGo("back");
      else return;
      e.preventDefault();
      e.stopImmediatePropagation();
    }, true);
    window.addEventListener("resize", () => { if (!tour.el.classList.contains("hidden")) tourPlace(); });
    window.addEventListener("scroll", () => { if (!tour.el.classList.contains("hidden")) tourPlace(); }, true);
  }
  // once the page has settled into the Trade view
  requestAnimationFrame(() => {
    tour.adv = steps !== TOUR_STEPS;
    tour.steps = steps().filter((s) => (s.when ? s.when() : !s.sel || s.view || tourTarget(s)));
    tour.i = 0;
    tour.el.classList.remove("hidden");
    tourShow();
  });
}
function tourGo(dir) {
  if (dir === "end" || (dir === "next" && tour.i === tour.steps.length - 1)) {
    tour.el.classList.add("hidden");
    tourLeave();
    if (tour.adv && curView !== tour.view) switchView(tour.view, { fromUrl: true });
    return;
  }
  tour.i = Math.max(0, Math.min(tour.steps.length - 1, tour.i + (dir === "next" ? 1 : -1)));
  tourShow();
}
function tourLeave() {
  if (tour.on && tour.on.leave) tour.on.leave();
  tour.on = null;
}
function tourShow() {
  tourLeave();
  const s = tour.steps[tour.i];
  if (curView !== (s.view || "trade")) switchView(s.view || "trade", { fromUrl: true }); // the address stays: the tour comes back to it
  tour.on = s;
  if (s.enter) s.enter();
  const card = $(".tour-card", tour.el);
  $(".tour-head b", card).textContent = t(s.title);
  $("p", card).textContent = t(s.text);
  $(".tour-foot .muted", card).textContent = `${tour.i + 1} / ${tour.steps.length}`;
  const back = $('[data-tour="back"]', card), next = $('[data-tour="next"]', card);
  back.textContent = t("Indietro");
  back.classList.toggle("hidden", tour.i === 0);
  next.textContent = tour.i === tour.steps.length - 1 ? t("Fine") : tour.i === 0 ? t("Inizia") : t("Avanti");
  // a part off the screen (a phone scrolls the page) is brought into view first: centred when the card
  // still fits above or below it, else at the top, so the card goes underneath
  const el = tourTarget(s);
  if (el) {
    const r = el.getBoundingClientRect(), need = card.offsetHeight + 18;
    if (r.top < 0 || r.bottom > innerHeight) el.scrollIntoView({ block: (innerHeight - r.height) / 2 >= need ? "center" : "start" });
  }
  tourPlace();
  setTimeout(() => { if (tour.on === s) tourPlace(); }, 400); // what loads late (funding history, latency) changes the part's size
  next.focus({ preventScroll: true });
}
function tourPlace() {
  const el = tourTarget(tour.steps[tour.i]), spot = $(".tour-spot", tour.el), card = $(".tour-card", tour.el);
  const W = innerWidth, H = innerHeight, gap = 10, pad = 4;
  card.style.left = card.style.top = "0px";
  const cw = card.offsetWidth, ch = card.offsetHeight;
  if (!el) { // no target: the card in the middle of the dimmed page
    spot.classList.add("none");
    card.style.left = (W - cw) / 2 + "px";
    card.style.top = (H - ch) / 2 + "px";
  } else {
    spot.classList.remove("none");
    const r = el.getBoundingClientRect();
    const x = Math.max(2, r.left - pad), y = Math.max(2, r.top - pad);
    const w = Math.min(W - 2, r.right + pad) - x, h = Math.min(H - 2, r.bottom + pad) - y;
    Object.assign(spot.style, { left: x + "px", top: y + "px", width: w + "px", height: h + "px" });
    // the card where it fits: below, above, right, left, else over the target's lower part
    const clampX = (v) => Math.max(8, Math.min(W - cw - 8, v)), clampY = (v) => Math.max(8, Math.min(H - ch - 8, v));
    let L, T;
    if (y + h + gap + ch <= H - 8) [L, T] = [clampX(x), y + h + gap];
    else if (y - gap - ch >= 8) [L, T] = [clampX(x), y - gap - ch];
    else if (x + w + gap + cw <= W - 8) [L, T] = [x + w + gap, clampY(y)];
    else if (x - gap - cw >= 8) [L, T] = [x - gap - cw, clampY(y)];
    else if (H - 8 - ch - gap - y >= 80) { // a part taller than the room left: its top lit, the card under it
      const hh = H - 8 - ch - gap - y;
      spot.style.height = hh + "px";
      [L, T] = [clampX(x), y + hh + gap];
    } else [L, T] = [clampX(x + (w - cw) / 2), clampY(y + h - ch - 16)];
    card.style.left = L + "px";
    card.style.top = T + "px";
  }
}

// ================= keyboard shortcuts =================
// single keys, off while typing or with a dialog open; closing and cancelling ask for a second press
// with the mouse, on a chart
const CHART_MOVES = [
  ["Clic sulla scala", "Usa quel prezzo nel ticket, quando è su Limit"],
  ["Tasto destro", "Limit, SL, TP o alert a quel prezzo"],
  ["Trascina una linea", "Sposta un ordine limit, uno SL o un TP"],
];
const HOTKEYS = [
  ["B", "Buy / Long: lato acquisto e cursore sulla size"],
  ["S", "Sell / Short: lato vendita e cursore sulla size"],
  ["M", "Ordine market"],
  ["L", "Ordine limit al prezzo medio"],
  ["Enter", "Invia l'ordine dal ticket (di nuovo per confermare)"],
  ["F", "Chiudi la posizione del mercato (due volte)"],
  ["H", "Chiudi metà posizione (due volte)"],
  ["R", "Reverse della posizione (due volte)"],
  ["C", "Annulla i limit del mercato (due volte)"],
  ["A", "Alert al prezzo sotto il mouse"],
  ["U", "Apri e chiudi i dettagli del funding"],
  ["1–9 0", "Il preferito n. 1–10 nel grafico selezionato"],
  ["Shift 1–4", "Seleziona il grafico"],
  ["[ ]", "Timeframe precedente / successivo"],
  ["Ctrl ↑ →", "Timeframe più grande, tra quelli nella barra"],
  ["Ctrl ↓ ←", "Timeframe più piccolo, tra quelli nella barra"],
  ["/", "Cerca mercato"],
  ["?", "Questo elenco"],
];

// the key next to the control it drives: a small badge (desktop only, via CSS) and the tooltip
function applyKeyHints() {
  const hint = (el, key, title) => { if (!el) return; if (key) el.dataset.key = key; if (title) el.title = title; };
  hint($('#sideSel [data-side="buy"]'), null, t("Buy / Long · B"));
  hint($('#sideSel [data-side="sell"]'), null, t("Sell / Short · S"));
  hint($('#kindSel [data-kind="market"]'), null, t("Market · M"));
  hint($('#kindSel [data-kind="limit"]'), null, t("Limit al prezzo medio · L"));
  hint($("#tkExec"), null, t("Invia · Enter"));
  hint($("#mktSelect"), null, t("Cerca mercato · / o Ctrl+K"));
  hint($("#tfs"), null, t("Timeframe · [ e ] · Ctrl con le frecce"));
  panels.forEach((p) => hint($(".ttl", p.el), null, t("Grafico {n} · Shift+{n} · clic per cambiare mercato", { n: p.idx + 1 })));
  hint($("#hkOpen"), null, t("Scorciatoie") + " · ?");
  hint($("#stFundBtn"), null, t("Dettagli funding · U"));
}

// once, after the first order sent with the mouse on a computer
function keyboardTip() {
  if (load("kbdTip", false) || !matchMedia("(hover: hover) and (pointer: fine)").matches) return;
  store("kbdTip", true);
  setTimeout(() => toast(t("Puoi farlo da tastiera: premi ? per le scorciatoie")), 1500);
}

function renderHotkeys() {
  $("#hkList").innerHTML = `<dt class="hk-head">${t("Sul grafico")}</dt>` + CHART_MOVES.map(([k, d]) => `<dt><kbd>${esc(t(k))}</kbd></dt><dd>${esc(t(d))}</dd>`).join("")
    + `<dt class="hk-head">${t("Tastiera")}</dt>` + HOTKEYS.map(([k, d]) => `<dt>${k.split(" ").map((x) => `<kbd>${esc(x)}</kbd>`).join(" ")}</dt><dd>${esc(t(d))}</dd>`).join("");
}

function toggleHotkeys(open) {
  const show = open ?? $("#hkModal").classList.contains("hidden");
  if (show) renderHotkeys();
  $("#hkVeil").classList.toggle("hidden", !show);
  $("#hkModal").classList.toggle("hidden", !show);
}

// first press arms the action (and lights the matching button), a second within a few seconds runs it
function hotkeyConfirm(key, text) {
  if (askConfirm(key, text)) return true;
  toast(text);
  return false;
}

async function hotkeyClose(m, fraction) {
  const pos = account && account.positions.find((p) => p.market_id === m.id);
  if (!pos) return toast(t("Nessuna posizione su {sym}", { sym: m.symbol }), true);
  const key = fraction >= 1 ? `close:${m.id}` : `hk:half:${m.id}`;
  if (!hotkeyConfirm(key, t(fraction >= 1 ? "Premi di nuovo F: chiudi {sym}" : "Premi di nuovo H: chiudi metà {sym}", { sym: m.symbol }))) return;
  return closePosition(m.id, Math.round(fraction * 100));
}

// one market order for twice the size: the other side, same size; a second click or press confirms
async function reversePosition(mid, viaKey = false) {
  const m = byId[mid], pos = account && account.positions.find((p) => p.market_id === mid);
  if (!pos) return toast(t("Nessuna posizione su {sym}", { sym: m.symbol }), true);
  const to = pos.size > 0 ? "Short" : "Long";
  const ok = viaKey ? hotkeyConfirm(`reverse:${mid}`, t("Premi di nuovo R: reverse {sym} a {side}", { sym: m.symbol, side: to }))
    : askConfirm(`reverse:${mid}`, t("Conferma → {side}", { side: to }));
  if (!ok) return;
  return runPosBusy(`reverse:${mid}`, [mid], async () => {
    try { await api(`/reverse?market_id=${mid}`, { method: "POST" }); toast(t("Reverse accettato: {sym} {side}", { sym: m.symbol, side: to }), "ok"); loadOrders(true); return true; }
    catch (err) { toast(err.message, true); }
  });
}

async function hotkeyCancel(m) {
  const armed = pendingConfirm && pendingConfirm.key === `hk:cancel:${m.id}`;
  if (!armed) await fetchOpenOrders(true).catch(() => {});
  const limits = (openOrders[m.id] || []).filter((o) => orderKind(o) === "LIMIT");
  if (!limits.length) return toast(t("Nessun limit aperto su {sym}", { sym: m.symbol }), true);
  if (!hotkeyConfirm(`hk:cancel:${m.id}`, t("Premi di nuovo C: annulla {n} limit su {sym}", { n: limits.length, sym: m.symbol }))) return;
  let done = 0;
  for (const o of limits) {
    try { await api(`/cancel_order?market_id=${m.id}&order_index=${o.order_index}`, { method: "POST" }); done++; }
    catch (err) { toast(err.message, true); }
  }
  if (done) toast(t("{n} limit annullati su {sym}", { n: done, sym: m.symbol }));
  loadOrders(true);
}

// to the next timeframe shown in the toolbar, larger (dir 1) or smaller (-1), by duration; from one that isn't
// shown (picked in More) it goes to the nearest shown one on that side
function stepTf(dir) {
  const at = ALL_TFS.indexOf(panelCfg[activeIdx].tf);
  const shown = ALL_TFS.filter((x) => shownTfs.includes(x));
  const next = dir > 0 ? shown.find((x) => ALL_TFS.indexOf(x) > at) : shown.reverse().find((x) => ALL_TFS.indexOf(x) < at);
  if (next) setTf(next);
}

function wireHotkeys() {
  $("#hkOpen").onclick = () => toggleHotkeys(true);
  wireBugReport();
  $("#hkClose").onclick = $("#hkVeil").onmousedown = () => toggleHotkeys(false);
  // Enter in the ticket's fields sends the order, like the button (which asks to confirm)
  for (const id of ["#tkSize", "#tkPctIn", "#tkPrice", "#tkSl", "#tkTp"]) {
    $(id).addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); $("#tkExec").click(); } });
  }
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !$("#hkModal").classList.contains("hidden")) return toggleHotkeys(false);
    if (e.key === "Escape" && !$("#bugModal").classList.contains("hidden")) return toggleBugReport(false);
    const typing = e.target.closest && e.target.closest("input, textarea, select, [contenteditable]");
    const dialog = $$(".modal, .picker, #trailPop, #sltpPop").some((x) => !x.classList.contains("hidden"));
    // Ctrl (Cmd on a Mac) with the arrows: through the timeframes shown in the toolbar, up or right to a larger one.
    // Held down it keeps stepping; in a field the arrows keep moving the cursor by word.
    const step = { ArrowUp: 1, ArrowRight: 1, ArrowDown: -1, ArrowLeft: -1 }[e.key];
    if (step && (e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && !typing && !dialog && curView === "trade") {
      e.preventDefault();
      return stepTf(step);
    }
    if (e.ctrlKey || e.metaKey || e.altKey || e.repeat) return;
    if (typing) return;
    if (dialog) return;
    if (curView !== "trade" && e.key !== "?") return;
    const m = activeMarket(), k = e.key;
    const focusSize = () => { $("#tkSize").focus(); $("#tkSize").select(); };
    const act = {
      b: () => { ticket.side = "buy"; renderTicket(); focusSize(); },
      s: () => { ticket.side = "sell"; renderTicket(); focusSize(); },
      m: () => { ticket.kind = "market"; renderTicket(); },
      l: () => { ticket.kind = "limit"; fillMid(); renderTicket(); },
      f: () => m && hotkeyClose(m, 1),
      h: () => m && hotkeyClose(m, 0.5),
      r: () => m && reversePosition(m.id, true),
      c: () => m && hotkeyCancel(m),
      a: () => (hoverPanel && hoverPanel.pointerPrice ? addAlert(hoverPanel.market, hoverPanel.pointerPrice) : toast(t("Punta il mouse sul grafico, al prezzo dell'alert, e premi A."))),
      u: () => toggleFunding(),
      "/": openPalette,
      "?": () => toggleHotkeys(),
      "[": () => stepTf(-1),
      "]": () => stepTf(1),
    }[k.length === 1 ? k.toLowerCase() : k];
    if (act) { e.preventDefault(); act(); return; }
    // Shift + 1–4: the chart (by the key's place, whatever symbol Shift gives it on this keyboard);
    // 1–9 and 0: that favourite into the chart selected now
    const digit = /^Digit[0-9]$/.test(e.code) ? +e.code.slice(5) : /^[0-9]$/.test(k) ? +k : null;
    if (digit === null) return;
    if (e.shiftKey) {
      if (digit >= 1 && digit <= panels.length) { e.preventDefault(); setActive(digit - 1); }
      return;
    }
    const sym = shownFavs()[(digit + 9) % 10];
    if (sym) { e.preventDefault(); setSymbol(sym); }
  });
}

function wireKeyDialog() {
  $("#accountPill").onclick = $("#accSwitch").onclick = (e) => {
    const b = e.target.closest("[data-acct]");
    if (!b || b.disabled) return;
    if (b.dataset.acct === "paper") return Paper.on ? openPaperModal() : $("#keyPaper").onclick();
    if (Paper.on) return $("#paperLive").onclick();
    if (!info.public || Live.on || liveFirst()) openKeyDialog();
  };
  $("#keyClose").onclick = dismissKeyDialog;
  $("#keyShade").onmousedown = dismissKeyDialog;
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !$("#keyModal").classList.contains("hidden")) dismissKeyDialog(); });
  // browser wallets (EIP-6963, with window.ethereum as fallback): only the address is read
  $("#keyWallet").onclick = () => {
    const list = [...walletProviders.values()];
    if (list.length === 1) return useWallet(list[0].provider);
    $("#keyWallets").innerHTML = list.map((w, i) =>
      `<button type="button" class="chip" data-wallet="${i}">${w.info.icon ? `<img src="${esc(w.info.icon)}" alt="">` : ""}${esc(w.info.name)}</button>`).join("");
    $("#keyWallets").classList.toggle("hidden");
  };
  $("#oldKeyBarBtn").onclick = () => openKeyDialog();
  $("#oldKeyBarClose").onclick = () => { store("oldKeyLater", Date.now()); renderOldKeys(true); };
  $("#keyOldBtn").onclick = replaceBrowserKey;
  $("#keyCreateBtn").onclick = () => {
    const list = [...walletProviders.values()];
    if (!list.length) { // no wallet: the line under the button says so; the paste fields are the way left
      pasteOpen(true);
      if (!touchUI()) $("#keyAddress").focus();
      return;
    }
    if (list.length === 1) return createWithWallet(list[0].provider);
    $("#keyCreateWallets").innerHTML = list.map((w, i) =>
      `<button type="button" class="chip" data-wallet="${i}">${w.info.icon ? `<img src="${esc(w.info.icon)}" alt="">` : ""}${esc(w.info.name)}</button>`).join("");
    $("#keyCreateWallets").classList.toggle("hidden");
  };
  $("#keyCreateWallets").onclick = (e) => {
    const b = e.target.closest("[data-wallet]");
    if (!b) return;
    $("#keyCreateWallets").classList.add("hidden");
    createWithWallet([...walletProviders.values()][+b.dataset.wallet].provider);
  };
  $("#keyWallets").onclick = (e) => {
    const b = e.target.closest("[data-wallet]");
    if (!b) return;
    $("#keyWallets").classList.add("hidden");
    useWallet([...walletProviders.values()][+b.dataset.wallet].provider);
  };
  $("#keyFind").onclick = async () => {
    keyError("");
    $("#keyAccounts").innerHTML = "";
    try {
      const list = await api("/accounts_for_address?address=" + encodeURIComponent($("#keyAddress").value.trim()));
      // the account picked for you: the one with the most money, the main one (lowest index) on a tie
      const pick = list.slice().sort((a, b) => b.collateral - a.collateral || a.index - b.index)[0];
      if (pick) $("#keyAccount").value = pick.index;
      const main = Math.min(...list.map((a) => a.index));
      $("#keyAccounts").innerHTML = list.length < 2 ? "" : list.map((a) =>
        `<button type="button" class="chip${a === pick ? " active" : ""}" data-acc="${a.index}">#${a.index} · ${fusd(a.collateral, 0)}${a.index === main ? "" : " · " + t("subaccount")}</button>`).join("");
    } catch (e) { keyError(e.message); throw e; }
  };
  $("#keyAccounts").onclick = (e) => {
    const b = e.target.closest("[data-acc]");
    if (!b) return;
    $("#keyAccount").value = b.dataset.acc;
    $$("#keyAccounts [data-acc]").forEach((x) => x.classList.toggle("active", x === b));
  };
  $("#keyAccount").addEventListener("input", () => $$("#keyAccounts [data-acc]").forEach((x) => x.classList.toggle("active", x.dataset.acc === $("#keyAccount").value)));
  // a pasted (or typed) wallet address looks for its accounts by itself
  $("#keyAddress").addEventListener("input", () => {
    clearTimeout(keyFindTimer);
    if (/^0x[0-9a-fA-F]{40}$/.test($("#keyAddress").value.trim())) keyFindTimer = setTimeout(() => $("#keyFind").onclick().catch(() => {}), 300);
  });
  for (const ev of ["input", "change"]) $("#keyForm").addEventListener(ev, keyReady);
  $("#keyForm").onsubmit = async (e) => {
    e.preventDefault();
    keyError("");
    const btn = $("#keySubmit"), replaced = replacingKey ? Live.oldKeys().browser : null;
    btn.disabled = true;
    btn.textContent = t("Verifica in corso…");
    // one try: the key stays in this browser (checked with Lighter from here) or goes to this deck's server
    const tryKey = async (cred) => {
      if (info.public) {
        await Live.connect({ ...cred, key: $("#keyPrivate").value }, $("#keyRemember").checked);
        store("termsAccepted", TERMS_VERSION);
        browserKeyChanged();
        return;
      }
      credentialsChanged(await api("/credentials", { method: "POST", body: JSON.stringify({ ...cred, private_key: $("#keyPrivate").value }) }));
    };
    try {
      if ($("#keyAccount").value === "") { // the account from the wallet address, if it wasn't looked up yet
        if (!/^0x[0-9a-fA-F]{40}$/.test($("#keyAddress").value.trim())) {
          throw new Error(t("Inserisci l'indirizzo del wallet o l'indice dell'account"));
        }
        clearTimeout(keyFindTimer);
        btn.textContent = t("Cerco l'account…");
        await $("#keyFind").onclick();
        if ($("#keyAccount").value === "") throw new Error(t("Nessun account Lighter per questo wallet"));
      }
      const account_index = +$("#keyAccount").value;
      btn.textContent = t("Controllo la chiave con Lighter…");
      if ($("#keyIndex").value !== "") await tryKey({ account_index, api_key_index: +$("#keyIndex").value });
      else { // no index given: the account's keys, newest first, until one takes this private key
        btn.textContent = t("Cerco l'indice della chiave…");
        const indexes = await api("/api_keys?account_index=" + account_index);
        let found = null;
        for (const api_key_index of indexes) {
          try { await tryKey({ account_index, api_key_index }); found = api_key_index; break; } catch {}
        }
        if (found === null) throw new Error(t("Nessuna API key dell'account #{acc} accetta questa chiave privata: controlla di averla copiata per intero", { acc: account_index }));
        $("#keyIndex").value = found;
      }
      $("#keyPrivate").value = "";
      openKeyDialog(true);
      if (replaced != null && Live.oldKeys().browser == null) keyReplaced(replaced);
    } catch (err) {
      keyError(err.message);
    } finally {
      btn.disabled = false;
      btn.textContent = t("Verifica e collega");
    }
  };
  $("#keyDone").onclick = $("#autoDoneClose").onclick = dismissKeyDialog;
  $("#autoDoneArm").onclick = async () => {
    await toggleArmed(); // the first click asks to confirm, as everywhere
    if (info.armed) { closeKeyDialog(); toast(t("Auto acceso"), "ok"); }
  };
  $("#keyAutoPasteBtn").onclick = () => {
    const open = $("#keyAutoForm").classList.contains("folded");
    autoPasteOpen(open);
    if (open && !touchUI()) $("#keyAutoIndex").focus();
  };
  $("#keyAutoCreateBtn").onclick = () => {
    const list = [...walletProviders.values()];
    if (list.length === 1) return autoWithWallet(list[0].provider);
    $("#keyAutoWallets").innerHTML = list.map((w, i) =>
      `<button type="button" class="chip" data-wallet="${i}">${w.info.icon ? `<img src="${esc(w.info.icon)}" alt="">` : ""}${esc(w.info.name)}</button>`).join("");
    $("#keyAutoWallets").classList.toggle("hidden");
  };
  $("#keyAutoWallets").onclick = (e) => {
    const b = e.target.closest("[data-wallet]");
    if (!b) return;
    $("#keyAutoWallets").classList.add("hidden");
    autoWithWallet([...walletProviders.values()][+b.dataset.wallet].provider);
  };
  $("#keyAutoForm").onsubmit = async (e) => {
    e.preventDefault();
    const btn = $("#keyAutoSubmit"), box = $("#keyAutoError"), replaced = Live.oldKeys().auto, label = btn.textContent;
    btn.disabled = true;
    btn.textContent = t("Verifica in corso…");
    try {
      await Live.autoOn(+$("#keyAutoIndex").value, $("#keyAutoPrivate").value.trim());
      btn.textContent = label;
      autoTurnedOn(replaced);
    } catch (err) {
      btn.textContent = label;
      box.textContent = err.message;
      box.classList.remove("hidden");
    } finally {
      btn.disabled = false;
    }
  };
  $("#keyAutoArm").onclick = () => toggleArmed(true); // the dialog shows the new state: no toast over it
  $("#keyAutoOff").onclick = async (e) => {
    if (!askConfirm("autoOff", t("Conferma: cancella la chiave"))) return;
    try {
      const res = await Live.autoOff();
      document.body.classList.remove("browser-auto");
      renderKeyAuto();
      renderKeyDevices();
      toast(res && res.revoked
        ? t("Automazioni disattivate: chiave revocata su Lighter e cancellata dal server")
        : t("Automazioni disattivate e chiave cancellata dal server, ma la revoca su Lighter non è confermata: controlla l'API key {k} su Lighter e revocala lì", { k: res && res.api_key_index != null ? "#" + res.api_key_index : "" }), !(res && res.revoked));
    } catch (err) { toast(err.message, true); }
  };
  // one-time Lighter Partner Attribution / integrator fee approval modal (Plus/Advanced accounts)
  Live.setApprovalPrompt((cfg) => new Promise((resolve) => {
    const veil = $("#intVeil"), modal = $("#intModal"), errBox = $("#intError"), btn = $("#intApprove"), wlist = $("#intWallets");
    const feeParts = [];
    if (cfg.taker_bps > 0) feeParts.push(`${cfg.taker_bps} bp taker`);
    if (cfg.maker_bps > 0) feeParts.push(`${cfg.maker_bps} bp maker`);
    $("#intDesc").textContent = t(
      "Sugli account Plus e Advanced LighterDeck applica una sua fee ({fees}), in aggiunta alle commissioni di Lighter. Per autorizzarla, Lighter chiede una firma del wallet, senza gas. Vale un anno e si può revocare. Gli account Standard non la pagano. Senza approvazione puoi comunque chiudere le posizioni.",
      { fees: feeParts.join(" · ") }
    );
    errBox.classList.add("hidden");
    wlist.classList.add("hidden");
    btn.disabled = false;
    btn.textContent = t("Approva con wallet");
    veil.classList.remove("hidden");
    modal.classList.remove("hidden");
    const finish = (ok) => {
      veil.classList.add("hidden");
      modal.classList.add("hidden");
      resolve(ok);
    };
    const run = async (provider) => {
      errBox.classList.add("hidden");
      btn.disabled = true;
      btn.textContent = t("Collegamento al wallet…");
      try {
        await Live.approveIntegrator({
          provider,
          step: (s) => { btn.textContent = t(s === "sign" ? "Firma nel wallet…" : "Registrazione su Lighter…"); },
        });
        toast(t("Fee integratore approvata"));
        finish(true);
      } catch (e) {
        errBox.textContent = e && e.code === 4001 ? t("Firma rifiutata nel wallet") : (e && e.message) || String(e);
        errBox.classList.remove("hidden");
        btn.disabled = false;
        btn.textContent = t("Approva con wallet");
      }
    };
    $("#intClose").onclick = $("#intCancel").onclick = veil.onclick = () => finish(false);
    btn.onclick = () => {
      const list = [...walletProviders.values()];
      if (list.length === 0) return run(null); // same-account L2 or shows helpful error
      if (list.length === 1) return run(list[0].provider);
      wlist.innerHTML = list.map((w, i) =>
        `<button type="button" class="chip" data-wallet="${i}">${w.info.icon ? `<img src="${esc(w.info.icon)}" alt="">` : ""}${esc(w.info.name)}</button>`).join("");
      wlist.classList.toggle("hidden");
    };
    wlist.onclick = (e) => {
      const b = e.target.closest("[data-wallet]");
      if (!b) return;
      wlist.classList.add("hidden");
      run([...walletProviders.values()][+b.dataset.wallet].provider);
    };
  }));
  $("#keyRemove").onclick = () => showKeyConfirm(true);
  $("#keyBrowserOff").onclick = () => showKeyConfirm(true);
  $("#keyCancel").onclick = () => showKeyConfirm(false);
  $("#keyConfirmBtn").onclick = async () => {
    if (info.public) { closeKeyDialog(); disconnectBrowserKey(); return; }
    try {
      const res = await api("/credentials", { method: "DELETE" });
      closeKeyDialog();
      credentialsChanged(res);
      toast(t("API key scollegata: sola lettura"));
    } catch (err) { toast(err.message, true); }
  };
}

// ================= init =================
// the language button: the usual "translate" sign (Material Symbols, Apache 2.0) and the current language;
// the menu lists every language in its own name, with the English one under it
const TRANSLATE_ICON = '<svg class="lang-ico" viewBox="0 0 24 24" width="15" height="15"><path fill="currentColor" d="M12.87 15.07l-2.54-2.51.03-.03c1.74-1.94 2.98-4.17 3.71-6.53H17V4h-7V2H8v2H1v1.99h11.17C11.5 7.92 10.44 9.75 9 11.35 8.07 10.32 7.3 9.19 6.69 8h-2c.73 1.63 1.73 3.17 2.98 4.56l-5.09 5.02L4 19l5-5 3.11 3.11.76-2.04zM18.5 10h-2L12 22h2l1.12-3h4.75L21 22h2l-4.5-12zm-2.62 7l1.62-4.33L19.12 17h-3.24z"/></svg>';

function renderLangBtn() {
  const cur = LANGS.find((l) => l.id === LANG) || LANGS[0];
  $("#langBtn").innerHTML = TRANSLATE_ICON;
  $("#langBtn").title = t("Lingua") + " · " + cur.name;
  $("#langMenu").innerHTML = LANGS.map((l) => `<button data-lang="${l.id}" class="${l.id === LANG ? "active" : ""}">
      <span class="lang-code">${l.short}</span><span>${l.name}</span><span class="check">✓</span></button>`).join("");
}

// redraw every piece of text built in JavaScript; charts, prices and the book keep running
function rerenderLanguage() {
  renderLangBtn();
  renderNotices();
  renderNetMenu();
  applyTheme(document.documentElement.dataset.theme);
  setStatus(feedOk);
  renderArmed(info.armed);
  renderTfs();
  renderTicket();
  renderAccount();
  applyKeyHints();
  renderSessions();
  renderEcon();
  renderChangelog();
  if (curView === "auto") renderAutoPage();
  renderEventSelect();
  loadRules();
  renderMarkets();
  panels.forEach((p) => { p.ttlFor = null; p.renderLegend(); p.drawLines(); });
  if (!$("#elMenu").classList.contains("hidden")) renderChartEls();
  fillPickerSorts();
  if (!$("#picker").classList.contains("hidden")) renderPicker();
  if (!$("#btab-orders").classList.contains("hidden")) loadOrders();
  if (!$("#btab-trades").classList.contains("hidden")) loadTrades();
  if (!$("#view-auto").classList.contains("hidden")) loadLimits();
  for (const box of [$("#btab-log"), $("#activityLog")]) {
    const empty = box.querySelector(".empty");
    if (empty) empty.textContent = t("Nessuna attività.");
  }
}

async function init() {
  translateDom();
  renderLangBtn();
  $("#langBtn").onclick = (e) => { e.stopPropagation(); $("#themeMenu").classList.add("hidden"); $("#notifMenu").classList.add("hidden"); $("#langMenu").classList.toggle("hidden"); fitInView($("#langMenu")); };
  $("#langMenu").onclick = (e) => {
    e.stopPropagation();
    const b = e.target.closest("[data-lang]");
    if (b) { $("#langMenu").classList.add("hidden"); setLang(b.dataset.lang); }
  };
  document.addEventListener("click", () => $("#langMenu").classList.add("hidden"));
  initNotices();
  onLangChange = rerenderLanguage;
  // while the server restarts (a deploy) it doesn't answer for a few seconds: wait for it instead of asking
  // for a token, which is only for one our server refused. A request that hangs (a slow or flaky network far
  // away) is dropped after a while and tried again, and after a few tries the page says what went wrong
  // instead of spinning forever.
  for (let i = 0; ; i++) {
    const ac = new AbortController(), tm = setTimeout(() => ac.abort(), 12000);
    try {
      info = await api("/info", { signal: ac.signal });
      break;
    } catch (e) {
      if (e.status === 401 && e.message === "bad token") {
        const token = prompt(t("Token di accesso LighterDeck:"));
        if (token) { store("token", token); location.reload(); }
        return;
      }
      const why = e.name === "AbortError" ? t("nessuna risposta")
        : e.status ? `HTTP ${e.status}` : t("rete non raggiungibile");
      if (i >= 2) toast(t("Non riesco a raggiungere il server ({why}): riprovo…").replace("{why}", why), true);
      else if (i === 1) toast(t("Il server si sta riavviando, riprovo…"));
      await new Promise((ok) => setTimeout(ok, 2000));
    } finally { clearTimeout(tm); }
  }
  // the market list may already be here (index.html started it early): the scripts after this one
  // (picker.js) must have run before the page is wired
  if (document.readyState === "loading") await new Promise((ok) => document.addEventListener("DOMContentLoaded", ok, { once: true }));
  markets = info.markets;
  liveTrading = info.trading;
  if (info.public && info.browser_trading && Live.saved()) {
    // the saved key needs Lighter's signer from the server: if it can't be loaded (the server restarting), try
    // again for about half a minute rather than falling back to paper. The key stays saved either way.
    for (let i = 0; ; i++) {
      try { await Live.restore(); break; } catch {
        if (i >= 15) { toast(t("Non riesco a ricollegare la chiave: ricarica la pagina tra poco"), true); break; }
        if (i === 0) toast(t("Ricollego la chiave…"));
        await new Promise((ok) => setTimeout(ok, 2000));
      }
    }
    document.body.classList.toggle("browser-key", Live.on);
  }
  Paper.on = !Live.on && paperAtStart();
  info.trading = Paper.on || liveTrading || Live.on;
  document.body.classList.toggle("live-first", liveFirst());
  document.body.classList.toggle("paper", Paper.on);
  applyPublic();
  bySymbol = Object.fromEntries(markets.map((m) => [m.symbol, m]));
  byId = Object.fromEntries(markets.map((m) => [m.id, m]));
  panelCfg = panelCfg.map((c) => (bySymbol[c.symbol] ? c : { ...c, symbol: "BTC" }));
  const opts = markets.map((m) => `<option value="${m.id}">${m.symbol}</option>`).join("");
  $$(".marketSelect").forEach((s) => (s.innerHTML = opts));
  renderEventSelect();
  const net = NET_NAMES[info.network] || "Lighter Core";
  // as its row in the menu: logo and name
  $("#netBadge").innerHTML = `${NET_ICONS[info.network] ? `<img class="net-ico" src="${NET_ICONS[info.network]}" alt="">` : ""}<span>${esc(net)}</span>`;
  $("#sbNet").textContent = net;
  renderNetMenu();
  renderArmed(info.armed);

  try { localStorage.removeItem("ld.mode"); } catch {} // left by the old Simple / Pro switch
  wire();
  wireKeyDialog();
  wirePaper();
  wireHotkeys();
  wireSelMenus();
  applyKeyHints();
  $("#bottom").addEventListener("click", (e) => {
    const b = e.target.closest("[data-goto]");
    if (b) goToMarket(b.dataset.goto);
    const tag = e.target.closest(".mode-tag"); // a phone has no hover: the tag explains itself on a tap
    if (tag) toast(tag.title);
  });
  wireBottomSplit();
  wireTrail();
  wirePosPress();
  applyTheme(load("theme", "ghiaccio")); // first visit: Ice (Ghiaccio)
  $("#eyeBtn").onclick = toggleEye;
  $("#themeBtn").onclick = (e) => { e.stopPropagation(); $("#langMenu").classList.add("hidden"); $("#notifMenu").classList.add("hidden"); $("#themeMenu").classList.toggle("hidden"); fitInView($("#themeMenu")); };
  $("#themeMenu").onclick = (e) => {
    e.stopPropagation();
    const b = e.target.closest("[data-theme]");
    if (b) { applyTheme(b.dataset.theme); $("#themeMenu").classList.add("hidden"); }
  };
  document.addEventListener("click", () => $("#themeMenu").classList.add("hidden"));
  // the address decides the page and the market: /trade/WTI opens WTI on the selected chart
  const route = routeFromUrl();
  if (route.sym && (bySymbol[route.sym] || pairOf(route.sym))) panelCfg[activeIdx].symbol = route.sym;
  buildCharts();
  document.documentElement.classList.remove("booting");
  toggleBook(showBook);
  toggleTape(showTape);
  renderAccount();
  const lastView = load("view", "trade");
  switchView(route.view || (location.pathname === "/" && $("#view-" + lastView) ? lastView : "trade"), { fromUrl: true }); // a page since removed: trade
  openOrderLink();
  syncUrl(false);
  window.addEventListener("hashchange", () => { // a link pasted in this tab
    const r = routeFromUrl();
    if (location.hash.startsWith("#order?") && r.sym && bySymbol[r.sym] && activeMarket()?.symbol !== r.sym) setSymbol(r.sym);
    openOrderLink();
  });
  window.addEventListener("popstate", () => {
    const r = routeFromUrl();
    if (r.sym && (bySymbol[r.sym] || pairOf(r.sym)) && panelCfg[activeIdx].symbol !== r.sym) setSymbol(r.sym);
    switchView(r.view || "trade", { fromUrl: true });
  });
  renderSessions();
  const calendarLoaded = loadCalendar();
  loadRules();
  if (Live.on) account = Live.account();
  if (Paper.on) {
    addLogs(Paper.logs(0));
    // orders that would have filled while the page was closed, from the candles of the time away
    Paper.catchUp().then((n) => {
      if (n) toast(t("Paper: {n} esecuzioni mentre eri via", { n }));
      account = Paper.account();
      stops = Paper.stops();
      exits = Paper.exits();
      addLogs(Paper.logs(logSeq));
      renderAccount();
      fetchOpenOrders(true).catch(() => {});
    }).catch(() => {});
  } else api("/logs").then(addLogs).catch(() => {});
  for (const box of [$("#btab-log"), $("#activityLog")]) if (!box.children.length) box.innerHTML = `<div class="empty">${t("Nessuna attività.")}</div>`;
  // prices at once: the snapshot index.html already asked for, until the live socket's first tick
  api("/tick").then((m) => { if (!lastTick) onTick(m); }).catch(() => {});
  connect();
  await calendarLoaded;
  fetchOpenOrders().catch(() => {});

  setInterval(clock, 250);
  setInterval(renderSessions, 30 * 1000);
  setInterval(renderEcon, 60 * 1000);
  wireBook();
  wireBtabY();
  setInterval(renderBook, 200); // the stream updates ~20x/s; redraw at most 5x/s
  // the Orders tab refreshes every 5 s; with the tab closed its count and the chart lines refresh every 10 s, or every 60 s
  // with the key in the browser: there every read comes from the visitor's IP, and the orders sent from this page
  // and every fill already refresh them at once, so the poll is only for orders placed elsewhere (Lighter's own site)
  let orderPolls = 0;
  setInterval(() => {
    if (!$("#btab-orders").classList.contains("hidden")) loadOrders();
    else if (info.trading && ++orderPolls % (Live.on ? 12 : 2) === 0) fetchOpenOrders().catch(() => {});
  }, 5000);
  setInterval(loadCalendar, 10 * 60 * 1000);
  setInterval(() => { if (!$("#btab-alerts").classList.contains("hidden")) renderAlerts(); }, 30000); // "5m ago" moves on
  setInterval(() => panels.forEach((p) => p.load()), 15 * 60 * 1000);
  setInterval(() => panels.forEach((p) => p.loadFunding()), 60 * 1000); // each pane reads again when 5 minutes old
  // after a sleep the charts missed the candles in between: they would join the old ones to the new price,
  // or stay frozen behind a request the sleep cut. Coming back reloads them, whichever way the sleep shows:
  // - a phone or a background tab: the page was hidden for a while;
  // - a computer that slept with the page in view: the timers stopped, so a 5-second beat comes late;
  // - a page the browser froze or kept in its back/forward cache and brings back as it was.
  let wakeAt = 0;
  const wake = (force = false) => {
    if (!force && Date.now() - wakeAt < 1000) return;
    wakeAt = Date.now();
    panels.forEach((p) => p.load());
    if (info.trading) fetchOpenOrders(true).catch(() => {});
    loadCalendar().catch(() => {});
  };
  onWake = () => wake(true);
  let hiddenAt = document.hidden ? Date.now() : 0, beat = Date.now();
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) { hiddenAt ||= Date.now(); return; }
    if (!hiddenAt || Date.now() - hiddenAt < 15000) { hiddenAt = 0; return; }
    hiddenAt = 0;
    beat = Date.now();
    wake();
  });
  setInterval(() => {
    const gap = Date.now() - beat;
    beat = Date.now();
    if (gap > 30000) {
      if (document.hidden) hiddenAt ||= Date.now() - gap;
      else wake();
    }
  }, 5000);
  addEventListener("online", () => { beat = Date.now(); wake(true); });
  addEventListener("pageshow", (e) => { if (e.persisted) { beat = Date.now(); wake(); } });
  document.addEventListener("resume", () => { beat = Date.now(); wake(); }); // Chromium: a frozen page thawed
}

// ================= PnL share card (100% client-side canvas) =================
const SHARE_ICO = `<svg viewBox="0 0 14 14" width="10" height="10" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5.5 2.5H3a1 1 0 0 0-1 1v7.5a1 1 0 0 0 1 1h7.5a1 1 0 0 0 1-1V8.5M8.5 2h3.5v3.5M6 8l6-6"/></svg>`;
let pnlCardData = null;
let pnlItems = [];
let pnlSel = new Set();

function buildPosCardItem(p) {
  const m = byId[p.market_id];
  const mark = prices[p.market_id] ? prices[p.market_id].mark : 0;
  const margin = p.leverage ? (Math.abs(p.size) * p.entry) / p.leverage : 0;
  const pct = margin ? (p.upnl / margin) * 100 : null;
  return {
    marketId: p.market_id,
    symbol: p.symbol,
    side: p.size > 0 ? "LONG" : "SHORT",
    leverage: p.leverage || null,
    status: "OPEN",
    pnl: p.upnl,
    funding: p.funding != null ? p.funding : null,
    margin,
    pct,
    entryLabel: "ENTRY PRICE",
    entryVal: fp(p.entry, m),
    entryNum: p.entry,
    exitLabel: "MARK PRICE",
    exitVal: fp(mark, m),
    exitNum: mark,
    ts: Date.now(),
    paper: Paper.on,
  };
}

function buildPairCardItem(x) {
  const ml = byId[x.long_id], ms = byId[x.short_id];
  if (!ml || !ms) return null;
  const lev = (m) => { const s = account && account.settings && account.settings[m.id]; return (s && s.leverage) || m.default_leverage || 1; };
  const pl = pairPrice(ml), ps = pairPrice(ms);
  const legs = [[ml, x.long_qty, x.long_entry, pl, 1], [ms, x.short_qty, x.short_entry, ps, -1]].map(([m, qty, entry, mark, side]) => {
    const posObj = account && (account.positions || []).find((p) => p.market_id === m.id);
    const funding = posObj && posObj.funding != null && posObj.size ? posObj.funding * Math.min(1, qty / Math.abs(posObj.size)) : null;
    return { margin: qty * entry / lev(m), upnl: mark ? (mark - entry) * qty * side : 0, funding };
  });
  const margin = legs[0].margin + legs[1].margin, upnl = legs[0].upnl + legs[1].upnl;
  const pairFund = legs[0].funding == null && legs[1].funding == null ? null : (legs[0].funding || 0) + (legs[1].funding || 0);
  const pct = margin ? (upnl / margin) * 100 : null;
  const entry = x.long_entry / x.short_entry, now = pl && ps ? pl / ps : null;
  const fmt = (r) => (r ? fp(r, { price_decimals: ratioDecimals(r) }) : "—");
  return {
    pairIds: [ml.id, ms.id],
    symbol: `${ml.symbol}/${ms.symbol}`,
    side: "PAIR",
    leverage: null,
    status: "OPEN",
    pnl: upnl,
    funding: pairFund,
    margin,
    pct,
    entryLabel: "ENTRY RATIO",
    entryVal: fmt(entry),
    entryNum: entry,
    exitLabel: "MARK RATIO",
    exitVal: fmt(now),
    exitNum: now,
    ts: Date.now(),
    paper: Paper.on,
  };
}

function buildTradeCardItem(r) {
  const m = byId[r.market_id];
  const wasLong = r.side === "sell";
  // only the part that closed the position made this PnL: a reverse is one order for twice the size
  const size = Math.abs(r.closed ?? r.size ?? 0);
  const exit = r.closed_usd && size ? r.closed_usd / size : r.price;
  const entry = size > 0 ? (wasLong ? exit - r.pnl / size : exit + r.pnl / size) : null;
  const pct = entry && entry > 0 ? ((wasLong ? exit - entry : entry - exit) / entry) * 100 : null;
  return {
    marketId: r.market_id,
    symbol: r.symbol,
    side: wasLong ? "LONG" : "SHORT",
    leverage: null,
    status: "CLOSED",
    pnl: r.pnl,
    funding: null,
    margin: entry && entry > 0 ? entry * size : 0, // no leverage known: the % is on the value at entry
    pct,
    entryLabel: "AVG ENTRY",
    entryVal: entry && entry > 0 ? fp(entry, m) : "—",
    entryNum: entry && entry > 0 ? entry : null,
    exitLabel: "EXIT PRICE",
    exitVal: fp(exit, m),
    exitNum: exit,
    ts: r.ts || Date.now(),
    paper: Paper.on,
  };
}

function openPnlCardPositions() {
  const list = (account && account.positions) || [];
  if (!list.length) return;
  const sizeOf = (id) => { const p = list.find((x) => x.market_id === id); return p ? p.size : 0; };
  const live = pairs.filter((x) => sizeOf(x.long_id) > 0 && sizeOf(x.short_id) < 0);
  const paired = {};
  for (const x of live) { paired[x.long_id] = (paired[x.long_id] || 0) + x.long_qty; paired[x.short_id] = (paired[x.short_id] || 0) + x.short_qty; }
  const whole = (p) => paired[p.market_id] && paired[p.market_id] >= Math.abs(p.size) - 10 ** -(byId[p.market_id] ? byId[p.market_id].size_decimals : 8);
  const items = [
    ...live.map(buildPairCardItem).filter(Boolean),
    ...list.filter((p) => !whole(p)).map(buildPosCardItem),
  ];
  if (items.length) openPnlCardList(items);
}

function openPnlCardTrades() {
  const rows = (renderTrades.rows || []).filter((r) => r && r.pnl).slice(0, 12);
  if (!rows.length) return;
  openPnlCardList(rows.map(buildTradeCardItem));
}

function pnlActiveItems() {
  const out = pnlItems.filter((_, i) => pnlSel.has(i));
  return out.length ? out : (pnlCardData ? [pnlCardData] : []);
}

function ensurePnlCandles(data) {
  if (!data || data.candles || data._candlesReq) return;
  const closed = data.status === "CLOSED";
  const match = !closed && (panels || []).find((p) => p && p.cfg && p.cfg.symbol === data.symbol && p.data && p.data.size >= 8);
  if (match) {
    data.candles = [...match.data.values()].slice(-28);
    data.tf = match.cfg.tf || "1h";
    return;
  }
  data._candlesReq = true;
  // a closed trade shows the candles up to its close: asked back to that time, in hundreds so requests are shared
  const back = closed ? (Date.now() - data.ts) / 3600e3 : 0;
  const tf = back + 30 > 1000 ? "1d" : "1h", secs = tf === "1d" ? 86400 : 3600;
  const count = closed ? Math.min(1000, Math.ceil((back * 3600 / secs + 30) / 100) * 100) : 28;
  const req = data.pairIds
    ? Promise.all(data.pairIds.map((id) => api(`/candles?market_id=${id}&resolution=${tf}&count=${count}`))).then(([a, b]) => ratioCandles(a, b))
    : data.marketId != null
      ? api(`/candles?market_id=${data.marketId}&resolution=${tf}&count=${count}`)
      : Promise.resolve(null);
  req.then((bars) => {
    if (bars && closed) bars = bars.filter((b) => b.time * 1000 <= data.ts);
    if (!bars || bars.length < 4) return;
    data.candles = bars.slice(-28);
    data.tf = tf;
    if (pnlActiveItems().length === 1 && pnlActiveItems()[0] === data) drawPnlCard();
  }).catch(() => { data._candlesReq = false; }); // asked again when the card is next picked
}

function syncPnlOpts() {
  const active = pnlActiveItems();
  const multi = active.length > 1;
  $("#pnlOptPricesWrap").classList.toggle("hidden", multi);
  $("#pnlOptChartWrap").classList.toggle("hidden", multi);
  $("#pnlOptFundWrap").classList.toggle("hidden", !active.some((x) => x.funding != null));
}

function renderPnlPick() {
  const box = $("#pnlPick");
  if (!box) return;
  if (pnlItems.length <= 1) { box.classList.add("hidden"); box.innerHTML = ""; return; }
  box.classList.remove("hidden");
  const allOn = pnlSel.size === pnlItems.length;
  const allBtn = `<button type="button" class="pnl-chip${allOn ? " on" : ""}" data-pnl-all>${t("Tutte")} (${pnlItems.length})</button>`;
  const chips = pnlItems.map((it, i) => {
    const on = pnlSel.has(i);
    const pos = (it.pnl || 0) >= 0;
    const tag = it.pct != null && isFinite(it.pct)
      ? `${it.pct >= 0 ? "+" : "−"}${Math.abs(it.pct).toFixed(1)}%`
      : `${pos ? "+" : "−"}$${Math.abs(it.pnl || 0).toFixed(0)}`;
    return `<button type="button" class="pnl-chip${on ? " on" : ""}${!pos ? " down" : ""}" data-pnl-idx="${i}"><b>${esc(it.symbol)}</b><small class="${pos ? "up" : "down"}">${tag}</small></button>`;
  }).join("");
  box.innerHTML = allBtn + chips;
}

function openPnlCardList(items) {
  pnlItems = items;
  pnlSel = new Set(items.slice(0, 6).map((_, i) => i));
  pnlCardData = items[0] || null;
  if (pnlSel.size === 1 && items[0]) ensurePnlCandles(items[0]);
  renderPnlPick();
  syncPnlOpts();
  $("#pnlShade").classList.remove("hidden");
  $("#pnlModal").classList.remove("hidden");
  drawPnlCard();
}

function closePnlCard() {
  $("#pnlShade").classList.add("hidden");
  $("#pnlModal").classList.add("hidden");
}

function drawPnlDefaultChart(c, d, pos, accent, phase) {
  const x = 656, y = 104, w = 504, h = 484, r = 16;
  const dir = d.side === "SHORT" ? (pos ? -1 : 1) : (pos ? 1 : -1);

  let candles = [], entryNorm = null, hasVol = true;
  if (d.candles && d.candles.length >= 4) {
    // Use real asset candles from Lighter (cloned; the last bar ends at the mark price, or at the exit of a closed trade)
    const raw = d.candles.map((b) => ({ o: +b.open, h: +b.high, l: +b.low, cl: +b.close, vol: +(b.volume || 0) }));
    if (d.exitNum > 0 && isFinite(d.exitNum)) {
      const last = raw[raw.length - 1];
      last.cl = d.exitNum;
      if (d.exitNum > last.h) last.h = d.exitNum;
      if (d.exitNum < last.l) last.l = d.exitNum;
    }
    let lo = Infinity, hi = -Infinity, maxVol = 0;
    for (const b of raw) {
      if (b.l < lo) lo = b.l;
      if (b.h > hi) hi = b.h;
      if (b.vol > maxVol) maxVol = b.vol;
    }
    hasVol = maxVol > 0;
    const rawSpan = Math.max(hi - lo, hi * 1e-6 || 1e-6);
    // Include real Entry level on the chart if it doesn't squash the candles too much
    let showEntry = false;
    if (d.entryNum > 0 && isFinite(d.entryNum)) {
      const nLo = Math.min(lo, d.entryNum), nHi = Math.max(hi, d.entryNum);
      if (rawSpan / Math.max(nHi - nLo, rawSpan) >= 0.28) {
        lo = nLo; hi = nHi; showEntry = true;
      }
    }
    const span = Math.max(hi - lo, hi * 1e-6 || 1e-6);
    const norm = (v) => 0.08 + ((v - lo) / span) * 0.84;
    candles = raw.map((b) => ({
      o: norm(b.o), h: norm(b.h), l: norm(b.l), cl: norm(b.cl),
      vol: maxVol > 0 ? b.vol / maxVol : 0,
    }));
    if (showEntry) entryNorm = norm(d.entryNum);
  } else {
    // Fallback stylized candles while real candles are loading
    const seedStr = `${d.symbol}|${d.entryVal || ""}|${d.ts || 0}`;
    let seed = 2166136261;
    for (let i = 0; i < seedStr.length; i++) {
      seed ^= seedStr.charCodeAt(i);
      seed = Math.imul(seed, 16777619) >>> 0;
    }
    const rnd = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 4294967296;
    };
    const N = 18;
    const startV = dir > 0 ? 0.24 : 0.76;
    const endV = dir > 0 ? 0.80 : 0.20;
    let prev = startV;
    for (let i = 0; i < N; i++) {
      const t = i / (N - 1);
      const base = startV + (endV - startV) * Math.pow(t, 1.08);
      const wave = Math.sin(t * Math.PI * 2.5) * 0.055 + (rnd() - 0.5) * 0.095;
      const cl = i === 0 ? startV : i === N - 1 ? endV : Math.max(0.08, Math.min(0.92, base + wave));
      const o = i === 0 ? startV - dir * 0.025 : prev;
      const hi = Math.min(0.96, Math.max(o, cl) + 0.025 + rnd() * 0.055);
      const lo = Math.max(0.04, Math.min(o, cl) - 0.025 - rnd() * 0.055);
      candles.push({ o, h: hi, l: lo, cl, vol: 0.25 + rnd() * 0.75 });
      prev = cl;
    }
    entryNorm = startV;
  }
  const N = candles.length;

  c.save();
  // Glass card panel
  const panelBg = c.createLinearGradient(x, y, x, y + h);
  panelBg.addColorStop(0, "rgba(15, 23, 36, 0.86)");
  panelBg.addColorStop(1, "rgba(9, 14, 22, 0.94)");
  c.fillStyle = panelBg;
  c.beginPath();
  c.roundRect(x, y, w, h, r);
  c.fill();
  c.clip();

  // Internal subtle chart grid
  c.strokeStyle = "rgba(197, 208, 220, 0.06)";
  c.lineWidth = 1;
  for (let i = 1; i <= 4; i++) {
    const gy = y + Math.round((h * i) / 5) + 0.5;
    c.beginPath(); c.moveTo(x, gy); c.lineTo(x + w, gy); c.stroke();
  }
  for (let i = 1; i <= 4; i++) {
    const gx = x + Math.round((w * i) / 5) + 0.5;
    c.beginPath(); c.moveTo(gx, y); c.lineTo(gx, y + h); c.stroke();
  }

  const padL = 26, padR = 26, padT = 44, padB = hasVol ? 68 : 34;
  const plotW = w - padL - padR, plotH = h - padT - padB;
  const xOf = (i) => x + padL + (i / Math.max(1, N - 1)) * plotW;
  const yOf = (v) => y + padT + (1 - v) * plotH;
  const barW = Math.max(6, Math.min(13, Math.floor((plotW / Math.max(1, N - 1)) * 0.56)));

  // Reveal progress for animated GIF (draws smoothly over 0..0.65, holds + pulses 0.65..1.0)
  const rawU = phase === null ? 1 : Math.min(1, phase / 0.65);
  const reveal = phase === null ? 1 : 0.08 + 0.92 * (1 - Math.pow(1 - rawU, 2));
  const fIdx = reveal * (N - 1);
  const lastFull = Math.floor(fIdx);
  const frac = fIdx - lastFull;
  const tipX = lastFull < N - 1 ? xOf(lastFull) + (xOf(lastFull + 1) - xOf(lastFull)) * frac : xOf(N - 1);
  const tipY = lastFull < N - 1 ? yOf(candles[lastFull].cl) + (yOf(candles[lastFull + 1].cl) - yOf(candles[lastFull].cl)) * frac : yOf(candles[N - 1].cl);

  // Horizontal dashed ENTRY reference line
  const entryY = entryNorm != null ? Math.round(yOf(entryNorm)) + 0.5 : null;
  if (entryY != null) {
    c.save();
    c.strokeStyle = "rgba(197, 208, 220, 0.34)";
    c.lineWidth = 1.5;
    c.setLineDash([6, 6]);
    c.beginPath(); c.moveTo(x + 14, entryY); c.lineTo(x + w - 14, entryY); c.stroke();
    c.restore();
  }

  // Subtle volume bars along the bottom
  if (hasVol) {
    const volBaseY = y + h - 14;
    for (let i = 0; i <= lastFull; i++) {
      const cd = candles[i], up = cd.cl >= cd.o;
      const vh = Math.max(2, Math.round(cd.vol * 42));
      c.fillStyle = up ? "rgba(43, 217, 164, 0.22)" : "rgba(242, 84, 109, 0.22)";
      c.fillRect(Math.round(xOf(i) - barW / 2), volBaseY - vh, barW, vh);
    }
  }

  // Crisp OHLC candlesticks
  for (let i = 0; i <= lastFull; i++) {
    const cd = candles[i], up = cd.cl >= cd.o;
    const cx = Math.round(xOf(i));
    const yHi = yOf(cd.h), yLo = yOf(cd.l);
    const yTop = Math.min(yOf(cd.o), yOf(cd.cl));
    const bodyH = Math.max(3, Math.abs(yOf(cd.cl) - yOf(cd.o)));
    c.strokeStyle = up ? "rgba(43, 217, 164, 0.92)" : "rgba(242, 84, 109, 0.92)";
    c.lineWidth = 2;
    c.beginPath(); c.moveTo(cx + 0.5, yHi); c.lineTo(cx + 0.5, yLo); c.stroke();
    c.fillStyle = up ? "rgba(43, 217, 164, 0.86)" : "rgba(242, 84, 109, 0.84)";
    c.beginPath(); c.roundRect(cx - barW / 2, yTop, barW, bodyH, 2); c.fill();
  }

  // ENTRY pill badge on the reference line
  if (entryY != null) {
    const ew = 68, eh = 24, ex = x + 16, ey = entryY - eh / 2;
    c.fillStyle = "#0c131d";
    c.strokeStyle = "rgba(197, 208, 220, 0.32)";
    c.lineWidth = 1.25;
    c.beginPath(); c.roundRect(ex, ey, ew, eh, 6); c.fill(); c.stroke();
    c.fillStyle = "#c5d0dc";
    c.font = "600 13px JetBrains Mono, monospace";
    c.textAlign = "center";
    c.textBaseline = "middle";
    c.fillText("ENTRY", ex + ew / 2, entryY + 0.5);
    c.textAlign = "left";
  }

  // Subtle timeframe label in top-right corner when showing real candles
  if (d.tf) {
    c.fillStyle = "#c5d0dc";
    c.font = "500 13px JetBrains Mono, monospace";
    c.textAlign = "right";
    c.textBaseline = "top";
    c.fillText(`${d.symbol} · ${d.tf}`, x + w - 16, y + 14);
    c.textAlign = "left";
    c.textBaseline = "middle";
  }
  c.restore();

  // Crisp outer panel border
  c.strokeStyle = "rgba(197, 208, 220, 0.14)";
  c.lineWidth = 1.5;
  c.beginPath();
  c.roundRect(x, y, w, h, r);
  c.stroke();
}

function pnlCardDims() {
  const multi = pnlActiveItems().length > 1;
  const showChart = multi || !$("#pnlOptChart") || $("#pnlOptChart").checked;
  return { W: showChart ? 1200 : 780, H: 675, showChart, multi };
}

function drawPnlMultiPanel(c, items, incFund, showUsd, fmtSignedUsd, phase) {
  const x = 606, w = 554, r = 16;
  const maxRows = 6;
  const overflow = items.length > maxRows;
  const shown = overflow ? items.slice(0, maxRows - 1) : items;
  const rowCount = overflow ? maxRows : shown.length;

  // Progressive sizing: 2 positions get large, bold rows; smoothly scales down as rows increase up to 6
  const spec = rowCount <= 2
    ? { rowH: 172, padY: 16, padX: 32, sym: 38, val: 38, sub: 23, pill: 17, pillH: 32, gapY: 19 }
    : rowCount === 3
      ? { rowH: 136, padY: 14, padX: 30, sym: 32, val: 32, sub: 20, pill: 15, pillH: 28, gapY: 16 }
      : rowCount === 4
        ? { rowH: 110, padY: 14, padX: 28, sym: 27, val: 27, sub: 18, pill: 14, pillH: 26, gapY: 14 }
        : rowCount === 5
          ? { rowH: 91, padY: 14, padX: 26, sym: 24, val: 24, sub: 16, pill: 13, pillH: 24, gapY: 12 }
          : { rowH: 76, padY: 14, padX: 24, sym: 21, val: 22, sub: 15, pill: 12.5, pillH: 23, gapY: 11 };

  const h = Math.min(484, rowCount * spec.rowH + spec.padY * 2);
  const y = Math.round(104 + (484 - h) / 2);

  c.save();
  const panelBg = c.createLinearGradient(x, y, x, y + h);
  panelBg.addColorStop(0, "rgba(15, 23, 36, 0.86)");
  panelBg.addColorStop(1, "rgba(9, 14, 22, 0.94)");
  c.fillStyle = panelBg;
  c.beginPath();
  c.roundRect(x, y, w, h, r);
  c.fill();
  c.clip();

  shown.forEach((it, idx) => {
    const ry = y + spec.padY + idx * spec.rowH;
    const midY = ry + spec.rowH / 2;
    const alpha = phase === null ? 1 : Math.max(0, Math.min(1, (phase - idx * 0.06) / 0.16));
    c.save();
    c.globalAlpha = alpha;
    if (idx > 0) {
      c.strokeStyle = "rgba(197, 208, 220, 0.11)";
      c.lineWidth = 1;
      c.beginPath(); c.moveTo(x + spec.padX, Math.round(ry) + 0.5); c.lineTo(x + w - spec.padX, Math.round(ry) + 0.5); c.stroke();
    }

    // Left: Symbol + Side/Leverage pill
    const symPx = String(it.symbol).length >= 8 ? Math.round(spec.sym * 0.88) : spec.sym;
    c.fillStyle = "#e6edf3";
    c.font = `600 ${symPx}px Inter, system-ui, sans-serif`;
    c.textBaseline = "middle";
    c.textAlign = "left";
    c.fillText(it.symbol, x + spec.padX, midY);
    const pillX = x + spec.padX + c.measureText(it.symbol).width + (rowCount <= 2 ? 14 : 12);

    const sideTxt = it.leverage ? `${it.side} ${it.leverage}x` : it.side;
    const sideCol = it.side === "SHORT" ? "#f2546d" : it.side === "PAIR" ? "#58a6ff" : "#2bd9a4";
    const sideBg = it.side === "SHORT" ? "rgba(242,84,109,0.14)" : it.side === "PAIR" ? "rgba(88,166,255,0.14)" : "rgba(43,217,164,0.14)";
    c.font = `600 ${spec.pill}px JetBrains Mono, monospace`;
    const pw = c.measureText(sideTxt).width + (rowCount <= 2 ? 20 : 16);
    c.fillStyle = sideBg;
    c.strokeStyle = sideCol;
    c.lineWidth = 1.3;
    c.beginPath(); c.roundRect(pillX, midY - spec.pillH / 2, pw, spec.pillH, 7); c.fill(); c.stroke();
    c.fillStyle = sideCol;
    c.fillText(sideTxt, pillX + (rowCount <= 2 ? 10 : 8), midY + 0.5);

    // Right: % and optional $
    const effPnl = (it.pnl || 0) + (incFund && it.funding != null ? it.funding : 0);
    const effPct = incFund && it.funding != null && it.margin ? (effPnl / it.margin) * 100 : it.pct;
    const pos = effPnl >= 0;
    const col = pos ? "#2bd9a4" : "#f2546d";
    const hasPct = effPct != null && isFinite(effPct);
    const pctTxt = hasPct ? `${effPct >= 0 ? "+" : "−"}${Math.abs(effPct).toFixed(2)}%` : null;
    const usdTxt = fmtSignedUsd(effPnl);

    c.textAlign = "right";
    if (pctTxt && showUsd) {
      c.fillStyle = col;
      c.font = `700 ${spec.val}px JetBrains Mono, monospace`;
      c.fillText(pctTxt, x + w - spec.padX, midY - spec.gapY);
      c.fillStyle = "#c5d0dc";
      c.font = `500 ${spec.sub}px JetBrains Mono, monospace`;
      c.fillText(usdTxt, x + w - spec.padX, midY + spec.gapY + 1);
    } else if (pctTxt) {
      c.fillStyle = col;
      c.font = `700 ${spec.val}px JetBrains Mono, monospace`;
      c.fillText(pctTxt, x + w - spec.padX, midY);
    } else {
      c.fillStyle = col;
      c.font = `700 ${spec.val}px JetBrains Mono, monospace`;
      c.fillText(showUsd ? usdTxt : "—", x + w - spec.padX, midY);
    }
    c.textAlign = "left";
    c.restore();
  });

  if (overflow) {
    const rest = items.slice(maxRows - 1);
    const ry = y + spec.padY + (maxRows - 1) * spec.rowH;
    const midY = ry + spec.rowH / 2;
    const restPnl = rest.reduce((s, it) => s + (it.pnl || 0) + (incFund && it.funding != null ? it.funding : 0), 0);
    c.strokeStyle = "rgba(197, 208, 220, 0.11)";
    c.lineWidth = 1;
    c.beginPath(); c.moveTo(x + spec.padX, Math.round(ry) + 0.5); c.lineTo(x + w - spec.padX, Math.round(ry) + 0.5); c.stroke();
    c.fillStyle = "#c5d0dc";
    c.font = "500 18px Inter, system-ui, sans-serif";
    c.textBaseline = "middle";
    c.fillText(`+${rest.length} more`, x + spec.padX, midY);
    if (showUsd) {
      c.textAlign = "right";
      c.fillStyle = restPnl >= 0 ? "#2bd9a4" : "#f2546d";
      c.font = "600 20px JetBrains Mono, monospace";
      c.fillText(fmtSignedUsd(restPnl), x + w - spec.padX, midY);
      c.textAlign = "left";
    }
  }
  c.restore();

  c.strokeStyle = "rgba(197, 208, 220, 0.14)";
  c.lineWidth = 1.5;
  c.beginPath();
  c.roundRect(x, y, w, h, r);
  c.stroke();
}

function drawPnlCard(targetCv = $("#pnlCanvas"), phase = null) {
  const active = pnlActiveItems();
  const cv = targetCv;
  if (!active.length || !cv) return;
  const d = active[0];
  const { W, H, showChart, multi } = pnlCardDims();
  if (cv.id === "pnlCanvas") {
    if (cv.width !== W || cv.height !== H) { cv.width = W; cv.height = H; }
    cv.style.aspectRatio = `${W} / ${H}`;
    cv.classList.toggle("compact", !showChart);
  }
  const c = cv.getContext("2d", { willReadFrequently: phase !== null });
  c.save();
  c.setTransform(cv.width / W, 0, 0, cv.height / H, 0, 0);
  c.imageSmoothingEnabled = true;
  c.imageSmoothingQuality = "high";
  const showUsd = $("#pnlOptUsd").checked, showPrices = $("#pnlOptPrices").checked;
  const padX = showChart ? 40 : 48;
  const bodyX = showChart ? 40 : 76;
  const incFund = active.some((x) => x.funding != null) && $("#pnlOptFund").checked;
  const fmtSignedUsd = (v) => `${v >= 0 ? "+" : "−"}$${Math.abs(v).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

  const totalFund = active.reduce((s, x) => s + (x.funding || 0), 0);
  const effPnl = multi
    ? active.reduce((s, x) => s + (x.pnl || 0) + (incFund && x.funding != null ? x.funding : 0), 0)
    : (d.pnl || 0) + (incFund && d.funding != null ? d.funding : 0);
  const totalMargin = active.reduce((s, x) => s + (x.margin || 0), 0);
  const effPct = multi
    ? (totalMargin > 0 ? (effPnl / totalMargin) * 100 : null)
    : (incFund && d.funding != null && d.margin ? (effPnl / d.margin) * 100 : d.pct);
  const pos = effPnl >= 0;
  const accent = pos ? "#2bd9a4" : "#f2546d";
  const pulse = phase === null ? 0.16 : 0.13 + 0.08 * (0.5 + 0.5 * Math.sin(phase * Math.PI * 2));
  const accentGlow = pos ? `rgba(43,217,164,${pulse.toFixed(3)})` : `rgba(242,84,109,${pulse.toFixed(3)})`;

  // 1. Background gradient
  const bg = c.createLinearGradient(0, 0, 0, H);
  bg.addColorStop(0, "#080b10");
  bg.addColorStop(1, "#0d131d");
  c.fillStyle = bg;
  c.fillRect(0, 0, W, H);

  // 2. Subtle grid
  c.strokeStyle = "rgba(190,210,230,0.045)";
  c.lineWidth = 1;
  for (let x = 75; x < W; x += 75) { c.beginPath(); c.moveTo(x + 0.5, 0); c.lineTo(x + 0.5, H); c.stroke(); }
  for (let y = 75; y < H; y += 75) { c.beginPath(); c.moveTo(0, y + 0.5); c.lineTo(W, y + 0.5); c.stroke(); }

  // 3. Soft radial glow behind hero PnL
  const radX = showChart ? 310 : Math.round(W / 2);
  const rad = c.createRadialGradient(radX, 305, 20, radX, 305, 430);
  rad.addColorStop(0, accentGlow);
  rad.addColorStop(1, "rgba(0,0,0,0)");
  c.fillStyle = rad;
  c.fillRect(0, 0, W, H);

  // 4. Right visual: multi-position table OR single-position candlestick chart
  if (multi) drawPnlMultiPanel(c, active, incFund, showUsd, fmtSignedUsd, phase);
  else if (showChart) drawPnlDefaultChart(c, d, pos, accent, phase);

  // 5. Official LighterDeck square-L logo (top-left)
  const ox = padX, oy = 26, k = 52 / 64;
  const sw = 7.5 * k, half = sw / 2;
  c.fillStyle = "#e4e6ea";
  c.fillRect(ox + 17 * k - half, oy + 13 * k - half, sw, (49 - 13) * k + sw);
  c.fillRect(ox + 17 * k - half, oy + 49 * k - half, (49 - 17) * k + sw, sw);
  c.fillStyle = "#2bd9a4";
  const ww = 2.6 * k;
  c.beginPath();
  c.roundRect(ox + 38 * k - ww / 2, oy + 13 * k - ww / 2, ww, (41 - 13) * k + ww, ww / 2);
  c.fill();
  c.beginPath();
  c.roundRect(ox + 33.2 * k, oy + 19 * k, 9.6 * k, 16 * k, 1.6 * k);
  c.fill();

  c.fillStyle = "#e6edf3";
  c.font = "600 34px Inter, system-ui, sans-serif";
  c.textBaseline = "middle";
  c.fillText("LighterDeck", ox + 66, oy + 28);

  // Top-right: timestamp + optional PAPER pill
  const dt = new Date(d.ts).toLocaleString("en-GB", { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" });
  c.font = "500 22px JetBrains Mono, monospace";
  c.textAlign = "right";
  c.fillStyle = "#c5d0dc";
  let rx = W - padX;
  c.fillText(dt, rx, oy + 28);
  if (d.paper) {
    rx -= c.measureText(dt).width + 18;
    const pw = 98, ph = 34;
    c.fillStyle = "rgba(232,177,74,0.16)";
    c.strokeStyle = "rgba(232,177,74,0.6)";
    c.lineWidth = 1.5;
    c.beginPath(); c.roundRect(rx - pw, oy + 11, pw, ph, 7); c.fill(); c.stroke();
    c.fillStyle = "#e8b14a";
    c.font = "600 17px JetBrains Mono, monospace";
    c.textAlign = "center";
    c.fillText("PAPER", rx - pw / 2, oy + 28.5);
  }
  c.textAlign = "left";

  // 6. Title + Pills (single symbol OR multi-position summary)
  const symY = 156;
  if (multi) {
    const isClosed = active.every((x) => x.status === "CLOSED");
    const title = isClosed ? `${active.length} TRADES` : `${active.length} POSITIONS`;
    c.fillStyle = "#e6edf3";
    c.font = "600 46px Inter, system-ui, sans-serif";
    c.fillText(title, bodyX, symY);
    const px = bodyX + c.measureText(title).width + 16;
    const stTxt = isClosed ? "CLOSED" : "OPEN";
    c.font = "600 19px JetBrains Mono, monospace";
    const sw2 = c.measureText(stTxt).width + 22;
    c.fillStyle = "rgba(197,208,220,0.08)";
    c.strokeStyle = "rgba(197,208,220,0.28)";
    c.lineWidth = 1.5;
    c.beginPath(); c.roundRect(px, symY - 18, sw2, 36, 8); c.fill(); c.stroke();
    c.fillStyle = "#c5d0dc";
    c.fillText(stTxt, px + 11, symY + 1);
  } else {
    c.fillStyle = "#e6edf3";
    c.font = `600 ${String(d.symbol).length > 9 ? 46 : 52}px Inter, system-ui, sans-serif`;
    c.fillText(d.symbol, bodyX, symY);
    let px = bodyX + c.measureText(d.symbol).width + 16;

    const sideTxt = d.leverage ? `${d.side} · ${d.leverage}x` : d.side;
    const sideCol = d.side === "SHORT" ? "#f2546d" : d.side === "PAIR" ? "#58a6ff" : "#2bd9a4";
    const sideBg = d.side === "SHORT" ? "rgba(242,84,109,0.14)" : d.side === "PAIR" ? "rgba(88,166,255,0.14)" : "rgba(43,217,164,0.14)";
    c.font = "600 19px JetBrains Mono, monospace";
    const sw1 = c.measureText(sideTxt).width + 24;
    c.fillStyle = sideBg;
    c.strokeStyle = sideCol;
    c.lineWidth = 1.5;
    c.beginPath(); c.roundRect(px, symY - 18, sw1, 36, 8); c.fill(); c.stroke();
    c.fillStyle = sideCol;
    c.fillText(sideTxt, px + 12, symY + 1);
    px += sw1 + 10;

    const stTxt = d.status;
    const sw2 = c.measureText(stTxt).width + 22;
    c.fillStyle = "rgba(197,208,220,0.08)";
    c.strokeStyle = "rgba(197,208,220,0.28)";
    c.beginPath(); c.roundRect(px, symY - 18, sw2, 36, 8); c.fill(); c.stroke();
    c.fillStyle = "#c5d0dc";
    c.fillText(stTxt, px + 11, symY + 1);
  }

  // 7. Hero PnL
  const usdStr = fmtSignedUsd(effPnl);
  const pctStr = effPct != null && isFinite(effPct) ? `${effPct >= 0 ? "+" : "−"}${Math.abs(effPct).toFixed(2)}%` : null;

  c.fillStyle = accent;
  if (pctStr) {
    const heroPx = pctStr.length >= 9 ? 82 : pctStr.length >= 8 ? 92 : 102;
    c.font = `700 ${heroPx}px JetBrains Mono, monospace`;
    c.fillText(pctStr, bodyX, 294);
    if (showUsd) {
      c.fillStyle = "#e6edf3";
      c.font = "600 38px JetBrains Mono, monospace";
      c.fillText(usdStr, bodyX + 4, 382);
    } else if (incFund) {
      c.fillStyle = "#c5d0dc";
      c.font = "500 22px Inter, system-ui, sans-serif";
      c.fillText("incl. funding", bodyX + 4, 376);
    }
  } else {
    const heroPx = usdStr.length >= 11 ? 64 : usdStr.length >= 9 ? 76 : 88;
    c.font = `700 ${heroPx}px JetBrains Mono, monospace`;
    c.fillText(showUsd ? usdStr : "—", bodyX, 306);
  }

  // 8. Bottom-left metrics: Entry/Mark/Funding (single) OR Winners/Total Funding (multi)
  const py = 502;
  if (multi) {
    const wins = active.filter((x) => ((x.pnl || 0) + (incFund && x.funding != null ? x.funding : 0)) >= 0).length;
    c.font = "600 19px Inter, system-ui, sans-serif";
    c.fillStyle = "#c5d0dc";
    c.fillText("WINNERS", bodyX, py);
    c.font = "600 36px JetBrains Mono, monospace";
    c.fillStyle = "#e6edf3";
    c.fillText(`${wins} / ${active.length}`, bodyX, py + 44);
    if (incFund && showUsd) {
      c.font = "600 19px Inter, system-ui, sans-serif";
      c.fillStyle = "#c5d0dc";
      c.fillText("FUNDING", bodyX + 240, py);
      c.font = "600 36px JetBrains Mono, monospace";
      c.fillStyle = totalFund >= 0 ? "#2bd9a4" : "#f2546d";
      c.fillText(fmtSignedUsd(totalFund), bodyX + 240, py + 44);
    }
  } else if (showPrices || (incFund && showUsd)) {
    const three = showPrices && incFund && showUsd;
    const step = three ? (showChart ? 202 : 210) : 295;
    const valFont = three ? "600 29px JetBrains Mono, monospace" : "600 36px JetBrains Mono, monospace";
    let cx = bodyX;
    if (showPrices) {
      c.font = "600 19px Inter, system-ui, sans-serif";
      c.fillStyle = "#c5d0dc";
      c.fillText(d.entryLabel, cx, py);
      c.fillText(d.exitLabel, cx + step, py);
      c.font = valFont;
      c.fillStyle = "#e6edf3";
      c.fillText(d.entryVal || "—", cx, py + 44);
      c.fillText(d.exitVal || "—", cx + step, py + 44);
      cx += step * 2;
    }
    if (incFund && showUsd) {
      c.font = "600 19px Inter, system-ui, sans-serif";
      c.fillStyle = "#c5d0dc";
      c.fillText("FUNDING", cx, py);
      c.font = valFont;
      c.fillStyle = d.funding >= 0 ? "#2bd9a4" : "#f2546d";
      c.fillText(fmtSignedUsd(d.funding), cx, py + 44);
    }
  }

  // 9. Footer
  c.strokeStyle = "rgba(255,255,255,0.09)";
  c.lineWidth = 1;
  c.beginPath(); c.moveTo(padX, H - 62); c.lineTo(W - padX, H - 62); c.stroke();
  c.font = "500 24px JetBrains Mono, monospace";
  c.fillStyle = "#2bd9a4";
  c.fillText("lighterdeck.xyz", padX, H - 30);
  c.font = "400 22px Inter, system-ui, sans-serif";
  c.fillStyle = "#c5d0dc";
  c.textAlign = "right";
  c.fillText("Trading terminal for Lighter perpetuals", W - padX, H - 30);
  c.textAlign = "left";
  c.restore();
}

function wirePnlModal() {
  $("#btab-trades").addEventListener("click", (e) => {
    const b = e.target.closest("[data-share-open]");
    if (b) { e.stopPropagation(); openPnlCardTrades(); }
  });
  $("#pnlPick").onclick = (e) => {
    const all = e.target.closest("[data-pnl-all]");
    if (all) {
      pnlSel = pnlSel.size === pnlItems.length ? new Set([0]) : new Set(pnlItems.map((_, i) => i));
    } else {
      const chip = e.target.closest("[data-pnl-idx]");
      if (!chip) return;
      const idx = +chip.dataset.pnlIdx;
      if (pnlSel.has(idx)) {
        if (pnlSel.size === 1) return; // keep at least 1 selected
        pnlSel.delete(idx);
      } else {
        pnlSel.add(idx);
      }
    }
    const active = pnlActiveItems();
    if (active.length === 1) ensurePnlCandles(active[0]);
    renderPnlPick();
    syncPnlOpts();
    drawPnlCard();
  };
  $("#pnlClose").onclick = closePnlCard;
  $("#pnlShade").onclick = closePnlCard;
  $("#pnlOptUsd").onchange = () => drawPnlCard();
  $("#pnlOptPrices").onchange = () => drawPnlCard();
  $("#pnlOptChart").onchange = () => drawPnlCard();
  $("#pnlOptFund").onchange = () => drawPnlCard();
  const pnlFileSlug = () => {
    const active = pnlActiveItems();
    if (active.length > 1) return `${active.length}-${active.every((x) => x.status === "CLOSED") ? "trades" : "positions"}`;
    return String(active[0].symbol).replace(/[^a-z0-9]/gi, "-");
  };
  const renderStaticExport = () => {
    const { W, H } = pnlCardDims();
    const off = document.createElement("canvas");
    off.width = W * 2; off.height = H * 2;
    drawPnlCard(off, null);
    return off;
  };
  $("#pnlDownload").onclick = () => {
    if (!pnlActiveItems().length) return;
    const off = renderStaticExport();
    const a = document.createElement("a");
    a.download = `lighterdeck-${pnlFileSlug()}-pnl.png`.toLowerCase();
    a.href = off.toDataURL("image/png");
    a.click();
  };
  $("#pnlGif").onclick = async () => {
    const btn = $("#pnlGif");
    if (!pnlActiveItems().length) return;
    btn.classList.add("b-busy");
    try {
      if (typeof PnlGif === "undefined") {
        await new Promise((ok, no) => {
          const s = document.createElement("script");
          s.src = "pnl_gif.js?v=3";
          s.onload = ok; s.onerror = no;
          document.head.appendChild(s);
        }).catch(() => {});
        if (typeof PnlGif === "undefined") return;
      }
      await new Promise((r) => setTimeout(r, 20)); // let button paint busy state
      const { W: w, H: h } = pnlCardDims();
      const off = document.createElement("canvas");
      off.width = w; off.height = h;
      const ctx = off.getContext("2d", { willReadFrequently: true });
      const frames = [];
      const nFrames = 24;
      for (let i = 0; i < nFrames; i++) {
        drawPnlCard(off, i / nFrames);
        frames.push(ctx.getImageData(0, 0, w, h).data);
      }
      const bytes = PnlGif.encode(w, h, frames, 8);
      const url = URL.createObjectURL(new Blob([bytes], { type: "image/gif" }));
      const a = document.createElement("a");
      a.download = `lighterdeck-${pnlFileSlug()}-pnl.gif`.toLowerCase();
      a.href = url;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
    } finally {
      btn.classList.remove("b-busy");
    }
  };
  $("#pnlCopy").onclick = () => {
    if (!pnlActiveItems().length) return;
    const off = renderStaticExport();
    off.toBlob(async (blob) => {
      if (!blob) return;
      try {
        await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
        toast(t("PnL card copiata negli appunti"), "ok");
      } catch {
        toast(t("Copia non supportata dal browser: usa Scarica PNG"), true);
      }
    }, "image/png");
  };
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !$("#pnlModal").classList.contains("hidden")) closePnlCard();
  });
}

// ================= report a bug =================
// Written here, posted by the user: a GitHub issue filled in, or the text copied for Discord. Nothing goes through
// LighterDeck's server, and the details name no account, key, position or size.
function bugDetails() {
  const script = [...document.scripts].map((s) => s.src).find((s) => /\/app\.js\?v=/.test(s)) || "", m = activeMarket();
  return [
    `Page: ${location.host}${location.pathname}`,
    `Version: ${script.split("v=")[1] || "?"} · ${$("#sbNet").textContent} · ${Paper.on ? "Paper" : info.trading ? (Live.on ? "Live, key in the browser" : "Live, key on the server") : "read only"}`,
    `Market: ${m ? m.symbol : "-"} · charts: ${chartMode} · language: ${LANG}`,
    `Window: ${innerWidth}x${innerHeight} · ${navigator.userAgent}`,
    `Time: ${new Date().toISOString().slice(0, 16)}Z`,
    ...pageErrors.map((x) => `Error: ${x}`),
  ].join("\n");
}
function toggleBugReport(show) {
  if (show) { $("#bugInfo").textContent = bugDetails(); $("#bugErr").classList.add("hidden"); }
  $("#bugVeil").classList.toggle("hidden", !show);
  $("#bugModal").classList.toggle("hidden", !show);
  if (show) $("#bugText").focus();
}
function wireBugReport() {
  const DISCORD = $(".sb-discord").href, ISSUES = "https://github.com/telcoray/LighterDeck/issues/new";
  const fail = (msg) => { $("#bugErr").textContent = msg; $("#bugErr").classList.remove("hidden"); };
  // the copy starts before the new tab takes the focus, or the browser refuses it
  const copyAndOpen = (text, url, done) => {
    const copied = navigator.clipboard ? navigator.clipboard.writeText(text) : Promise.reject();
    copied.then(() => { window.open(url, "_blank", "noopener"); toast(done); toggleBugReport(false); }, () => fail(t("Copia non riuscita: copia il testo a mano")));
  };
  const send = (where) => {
    const said = $("#bugText").value.trim(), info = $("#bugInfo").textContent;
    if (!said) { fail(t("Scrivi prima cosa è successo.")); $("#bugText").focus(); return; }
    const text = `${said}\n\n\`\`\`\n${info}\n\`\`\``;
    if (where === "discord") return copyAndOpen(text, DISCORD, t("Segnalazione copiata: incollala su Discord"));
    const title = said.split("\n")[0].slice(0, 80), url = `${ISSUES}?${new URLSearchParams({ title, body: text })}`;
    if (url.length > 7000) return copyAndOpen(text, `${ISSUES}?${new URLSearchParams({ title })}`, t("Segnalazione copiata: incollala su GitHub")); // too long for a link
    window.open(url, "_blank", "noopener");
    toggleBugReport(false);
  };
  $("#bugOpen").onclick = () => toggleBugReport(true);
  $("#bugClose").onclick = $("#bugVeil").onmousedown = () => toggleBugReport(false);
  $("#bugGithub").onclick = () => send("github");
  $("#bugDiscord").onclick = () => send("discord");
}

wirePnlModal();
init();
