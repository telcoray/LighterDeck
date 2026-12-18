"use strict";
// Big trades and liquidations on the charts (Advanced): a circle at the trade's price on its bar, as big as its
// dollars, green for a buy and red for a sell (the taker's side); a liquidation is an amber ring with a cross.
// How much makes a trade big, the colours, the size and the amounts are set in the Indicators menu.
// They come from Lighter's trade stream for each chart's market, on a websocket of their own (the book's follows
// the selected market only), so they start when the page opens: the snapshot brings the last 50 trades and the
// recent liquidations. One taker order filled against several makers is one circle. The stream sends that snapshot
// again at every reconnect (a laptop waking up reconnects many times in a night): a trade already in is not added again.

const BUBBLE_KEEP = 400;          // per market, the newest
const BUBBLE_MERGE_MS = 5000;     // fills of one order share a timestamp; they are put together for this long
const bubbleStore = new Map();    // market id -> [{ at (ms), price, usd, buy, liq, ids: [trade ids] }]
const bubbleIds = new Map();      // market id -> Set of the trade ids in its circles
const bubbleFeed = { ws: null, subs: new Set(), lastMsg: 0, recent: new Map() };

// what is shown and how, from the Indicators menu: a minimum of 0 is automatic, a colour "" is the theme's
const BUBBLE_DEF = { trades: true, liqs: true, min: 0, liqMin: 0, buy: "", sell: "", liq: "", size: 1, labels: true };
let bubbleCfg = { ...BUBBLE_DEF, ...(() => { try { return JSON.parse(localStorage.getItem("ld.bubbleCfg")) || {}; } catch { return {}; } })() };
const BUBBLE_SIZES = [[0.7, "S"], [1, "M"], [1.4, "L"]];

// a big trade on this market, automatic: 1/20,000 of its 24h volume, from $5k to $250k
function bubbleAuto(m) {
  const vol = (prices[m.id] && prices[m.id].volume) || m.volume_usd || 0;
  return Math.min(250000, Math.max(5000, vol / 20000));
}
const bubbleMin = (m) => bubbleCfg.min || bubbleAuto(m);
// a liquidation from a quarter of a big trade, or its own minimum
const bubbleLiqMin = (min) => bubbleCfg.liqMin || min / 4;
const bubbleShown = (e, min) => (e.liq ? bubbleCfg.liqs && e.usd >= bubbleLiqMin(min) : bubbleCfg.trades && e.usd >= min);
// kept from half the minimum, so a lower one set later still finds the recent ones
const bubbleKept = (e, min) => e.usd >= (e.liq ? Math.min(bubbleLiqMin(min), min / 4) : min) * 0.5;

// "10k", "2.5m", "$50,000" -> dollars; empty or 0 -> automatic
function bubbleUsd(v) {
  const s = String(v || "").trim().toLowerCase().replace(/[$,\s]/g, "");
  const n = parseFloat(s), k = /m$/.test(s) ? 1e6 : /k$/.test(s) ? 1e3 : 1;
  return isFinite(n) && n > 0 ? Math.round(n * k) : 0;
}
const bubbleDefColors = () => ({ buy: C.green, sell: C.red, liq: cssVar("--amber") || "#e8b14a" });
const bubbleColors = () => { const d = bubbleDefColors(); return { buy: bubbleCfg.buy || d.buy, sell: bubbleCfg.sell || d.sell, liq: bubbleCfg.liq || d.liq }; };
const hex6 = (c) => (/^#[0-9a-f]{6}$/i.test(c) ? c : /^#[0-9a-f]{3}$/i.test(c) ? "#" + [...c.slice(1)].map((x) => x + x).join("") : "#888888");
const bubbleAmt = (v) => fcompact(v).slice(1).replace(/(\.\d*?)0+(?=[KMB])/, "$1").replace(/\.(?=[KMB])/, ""); // without the $, which the field has in front

function saveBubbleCfg() {
  try { localStorage.setItem("ld.bubbleCfg", JSON.stringify(bubbleCfg)); } catch {}
  for (const p of panels) if (p.bubbles) p.bubbles.update();
}

// the section in the Indicators menu; the automatic minimum shown is that of the first Advanced chart's market
function bubbleMenuHtml() {
  const c = bubbleCfg, col = bubbleColors(), p = panels.find((x) => x.market && !x.pair && x.adv()), m = p && p.market;
  const auto = m ? bubbleAuto(m) : 0, tip = t("Minimo in dollari: vuoto è automatico");
  const sw = (k, title) => `<label class="bub-sw" title="${t(title)}" style="background:${hex6(col[k])}"><input type="color" data-bc="${k}" value="${hex6(col[k])}" aria-label="${t(title)}"></label>`;
  const min = (k, ph) => `<span class="bub-usd">$<input data-bmin="${k}" type="text" inputmode="decimal" value="${c[k] ? bubbleAmt(c[k]) : ""}" placeholder="${ph ? bubbleAmt(ph) : "auto"}" title="${tip}" aria-label="${tip}"></span>`;
  return `<div class="caps muted ind-add-h">${t("Trade grandi e liquidazioni")}</div>`
    + (chartEls.bubbles ? "" : `<p class="hint">${t("Spenti in Elementi del grafico")}</p>`)
    + `<div class="bub-cfg">`
    + `<div class="ind-row"><label class="bub-on"><input type="checkbox" data-bon="trades" ${c.trades ? "checked" : ""}>${t("Trade grandi")}</label>${min("min", auto)}${sw("buy", "Colore degli acquisti")}${sw("sell", "Colore delle vendite")}</div>`
    + `<div class="ind-row"><label class="bub-on"><input type="checkbox" data-bon="liqs" ${c.liqs ? "checked" : ""}>${t("Liquidazioni")}</label>${min("liqMin", (c.min || auto) / 4)}${sw("liq", "Colore delle liquidazioni")}<i class="bub-gap"></i></div>`
    + `<div class="ind-row"><span class="ind-name">${t("Grandezza dei cerchi")}</span><div class="seg">${BUBBLE_SIZES.map(([v, l]) => `<button type="button" data-bsize="${v}" class="${c.size === v ? "active" : ""}">${l}</button>`).join("")}</div></div>`
    + `<div class="ind-row"><label class="bub-on"><input type="checkbox" data-bon="labels" ${c.labels ? "checked" : ""}>${t("Importo accanto ai più grandi")}</label></div>`
    + `<p class="hint">${m ? t("Vuoto è automatico: {v} su {sym}, 1/20.000 del volume di 24h", { sym: esc(m.symbol), v: fcompact(auto) }) : t("Vuoto è automatico: 1/20.000 del volume di 24h")}`
    + ` <button type="button" class="bub-reset" data-breset>${t("Ripristina")}</button></p></div>`;
}

// clicks and changes in that section; true when the event was one of its
function bubbleMenuEvent(e) {
  const el = e.target;
  if (e.type === "click") {
    if (el.matches("input")) return !!el.closest(".bub-cfg"); // a checkbox or a field: its change does the work
    const size = el.closest("[data-bsize]");
    if (size) { bubbleCfg.size = +size.dataset.bsize; saveBubbleCfg(); renderIndMenu(); return true; }
    if (el.closest("[data-breset]")) { bubbleCfg = { ...BUBBLE_DEF }; saveBubbleCfg(); renderIndMenu(); return true; }
    return !!el.closest(".bub-cfg");
  }
  if (el.matches("[data-bon]")) { bubbleCfg[el.dataset.bon] = el.checked; saveBubbleCfg(); return true; }
  if (el.matches("[data-bmin]")) { bubbleCfg[el.dataset.bmin] = bubbleUsd(el.value); saveBubbleCfg(); renderIndMenu(); return true; }
  if (el.matches("[data-bc]")) {
    const k = el.dataset.bc;
    bubbleCfg[k] = el.value.toLowerCase() === hex6(bubbleDefColors()[k]).toLowerCase() ? "" : el.value;
    el.parentElement.style.background = el.value;
    saveBubbleCfg();
    return true;
  }
  return false;
}

// the markets whose trades are wanted: every Advanced chart on a market (not a spread) with the element on
function bubbleWanted() {
  const ids = new Set();
  if (chartEls.bubbles) for (const p of panels) if (p.market && !p.pair && p.adv()) ids.add(p.market.id);
  return ids;
}

function syncBubbleFeed() {
  const want = bubbleWanted();
  if (!want.size) {
    if (bubbleFeed.ws) { const ws = bubbleFeed.ws; bubbleFeed.ws = null; ws.onclose = ws.onmessage = null; try { ws.close(); } catch {} }
    bubbleFeed.subs.clear();
    return;
  }
  if (!bubbleFeed.ws) return bubbleConnect();
  const ws = bubbleFeed.ws;
  if (ws.readyState !== 1) return;
  for (const id of [...bubbleFeed.subs]) if (!want.has(id)) { ws.send(JSON.stringify({ type: "unsubscribe", channel: `trade/${id}` })); bubbleFeed.subs.delete(id); }
  for (const id of want) if (!bubbleFeed.subs.has(id)) { ws.send(JSON.stringify({ type: "subscribe", channel: `trade/${id}` })); bubbleFeed.subs.add(id); }
}

function bubbleConnect() {
  if (bubbleFeed.ws || !info.ws_url) return;
  const ws = new WebSocket(info.ws_url);
  bubbleFeed.ws = ws;
  bubbleFeed.subs.clear();
  bubbleFeed.lastMsg = Date.now();
  ws.onopen = () => syncBubbleFeed();
  ws.onmessage = (ev) => {
    bubbleFeed.lastMsg = Date.now();
    const msg = JSON.parse(ev.data);
    if (msg.type === "ping") { ws.send(JSON.stringify({ type: "pong" })); return; }
    if (msg.type && msg.type.endsWith("/trade")) bubbleTrades(msg);
  };
  ws.onclose = () => {
    if (bubbleFeed.ws !== ws) return;
    bubbleFeed.ws = null;
    bubbleFeed.subs.clear();
    setTimeout(syncBubbleFeed, 2000);
  };
}

// a quiet stream (a laptop that slept) is opened again; the wanted markets are checked as charts change
setInterval(() => {
  const ws = bubbleFeed.ws;
  if (ws && ws.readyState === 1 && Date.now() - bubbleFeed.lastMsg > 45000) { try { ws.close(); } catch {} return; }
  syncBubbleFeed();
}, 3000);

function bubbleTrades(msg) {
  const id = +String(msg.channel || "").split(":")[1], m = byId[id];
  if (!m) return;
  const k = m.multiplier || 1, now = Date.now(), recent = bubbleFeed.recent;
  const list = bubbleStore.get(id) || [];
  const liqIds = new Set((msg.liquidation_trades || []).map((x) => x.trade_id));
  const all = [...(msg.trades || []), ...(msg.liquidation_trades || []).filter((x) => !(msg.trades || []).some((y) => y.trade_id === x.trade_id))];
  let added = false;
  for (const x of all) {
    if (recent.has("id" + x.trade_id) || (bubbleIds.get(id) || new Set()).has(x.trade_id)) continue;
    recent.set("id" + x.trade_id, now);
    const liq = liqIds.has(x.trade_id) || x.type === "liquidation" || x.type === "deleverage";
    const buy = !!x.is_maker_ask, price = +x.price / k, usd = +x.usd_amount || +x.size * k * price;
    const key = `${id}|${x.timestamp}|${buy}|${liq}`;
    let e = recent.get(key);
    if (e && e.e) { // another fill of the same order: one circle at their average price
      e.e.price = (e.e.price * e.e.usd + price * usd) / (e.e.usd + usd);
      e.e.usd += usd;
      e.e.ids.push(x.trade_id);
    } else {
      e = { e: { at: +x.timestamp, price, usd, buy, liq, ids: [x.trade_id] }, t: now };
      recent.set(key, e);
    }
    if (!e.in && bubbleKept(e.e, bubbleMin(m))) { list.push(e.e); e.in = true; }
    added = true;
  }
  for (const [key, v] of recent) if (now - (v.t || v) > BUBBLE_MERGE_MS) recent.delete(key);
  if (!added) return;
  list.sort((a, b) => a.at - b.at);
  const kept = list.slice(-BUBBLE_KEEP);
  bubbleStore.set(id, kept);
  bubbleIds.set(id, new Set(kept.flatMap((b) => b.ids)));
  for (const p of panels) if (p.market && p.market.id === id && p.bubbles) p.bubbles.update();
}

class ChartBubbles {
  constructor(panel) {
    this.p = panel;
    this.hits = [];
    const renderer = { draw: (target) => this.paint(target) };
    this.view = { renderer: () => renderer, zOrder: () => "top" };
    panel.series.attachPrimitive(this);
    this.wire();
  }

  attached(param) { this.requestUpdate = param.requestUpdate; }
  detached() { this.requestUpdate = null; }
  updateAllViews() {}
  on() { return chartEls.bubbles && this.p.market && !this.p.pair && this.p.adv(); }
  paneViews() { return this.on() ? [this.view] : []; }
  update() { if (this.requestUpdate) this.requestUpdate(); }

  paint(target) {
    this.hits = [];
    const m = this.p.market, list = m && bubbleStore.get(m.id);
    if (!list || !list.length) return;
    const bars = this.p.drawings.bars();
    if (!bars.length) return;
    const min = bubbleMin(m), tf = this.p.cfg.tf, data = this.p.data;
    target.useMediaCoordinateSpace(({ context: c }) => {
      const col = bubbleColors(), k = bubbleCfg.size || 1;
      const radiusOf = (usd) => k * Math.min(22, Math.max(4, 3 + 4 * Math.sqrt(usd / min)));
      // group visible events by candle + side + kind, then cluster any that overlap vertically on screen
      const buckets = new Map();
      for (const e of list) {
        if (!bubbleShown(e, min)) continue;
        // on its own candle only: not before the loaded ones, and not past the last one or in a gap the chart
        // hasn't filled yet (after a sleep, until the candles are read again), where they all fell on one spot
        const time = barStart(tf, Math.floor(e.at / 1000));
        if (!data.has(time)) continue;
        const x = this.p.drawings.xOf(time, bars), y = this.p.series.priceToCoordinate(e.price);
        if (x === null || y === null) continue;
        const bk = `${time}|${e.liq ? 1 : 0}|${e.buy ? 1 : 0}`;
        let arr = buckets.get(bk);
        if (!arr) { arr = []; buckets.set(bk, arr); }
        arr.push({ x, y, e });
      }
      const clusters = [];
      for (const arr of buckets.values()) {
        arr.sort((a, b) => a.y - b.y);
        for (const item of arr) {
          const prev = clusters.length && clusters[clusters.length - 1]._bk === arr ? clusters[clusters.length - 1] : null;
          const rNew = radiusOf(item.e.usd);
          if (prev && Math.abs(item.y - prev.y) <= Math.max(12, (prev.r + rNew) * 0.65)) {
            const tot = prev.e.usd + item.e.usd;
            prev.e.price = (prev.e.price * prev.e.usd + item.e.price * item.e.usd) / tot;
            prev.e.usd = tot;
            prev.e.count += 1;
            prev.e.minPrice = Math.min(prev.e.minPrice, item.e.price);
            prev.e.maxPrice = Math.max(prev.e.maxPrice, item.e.price);
            prev.e.firstAt = Math.min(prev.e.firstAt, item.e.at);
            prev.e.lastAt = Math.max(prev.e.lastAt, item.e.at);
            const ny = this.p.series.priceToCoordinate(prev.e.price);
            if (ny !== null) prev.y = ny;
            prev.r = radiusOf(tot);
          } else {
            clusters.push({
              _bk: arr, x: item.x, y: item.y, r: rNew,
              e: {
                at: item.e.at, firstAt: item.e.at, lastAt: item.e.at,
                price: item.e.price, minPrice: item.e.price, maxPrice: item.e.price,
                usd: item.e.usd, buy: item.e.buy, liq: item.e.liq, count: 1,
              },
            });
          }
        }
      }

      c.save();
      c.font = "10px JetBrains Mono, monospace";
      c.textBaseline = "middle";
      const bg = cssVar("--bg") || "#0b0e14", fg = cssVar("--text") || "#e6edf3";
      const labels = [];
      for (const cl of clusters) {
        const { x, y, r, e } = cl;
        if (e.liq) {
          c.strokeStyle = col.liq;
          c.lineWidth = 1.5;
          c.fillStyle = hex6(col.liq) + "22";
          c.beginPath(); c.arc(x, y, r, 0, Math.PI * 2); c.fill(); c.stroke();
          const d = r * 0.45;
          c.beginPath(); c.moveTo(x - d, y - d); c.lineTo(x + d, y + d); c.moveTo(x + d, y - d); c.lineTo(x - d, y + d); c.stroke();
        } else {
          const cc = e.buy ? col.buy : col.sell;
          c.fillStyle = hex6(cc) + "40";
          c.strokeStyle = cc;
          c.lineWidth = 1;
          c.beginPath(); c.arc(x, y, r, 0, Math.PI * 2); c.fill(); c.stroke();
        }
        if (e.count > 1) {
          const tag = `×${e.count}`;
          c.save();
          c.font = "600 9px JetBrains Mono, monospace";
          const tw = c.measureText(tag).width, pw = tw + 6, ph = 13;
          const bx = x + r * 0.55 - pw / 2, by = y - r * 0.75 - ph / 2;
          c.fillStyle = bg;
          c.strokeStyle = e.liq ? col.liq : (e.buy ? col.buy : col.sell);
          c.lineWidth = 1;
          c.beginPath();
          if (c.roundRect) c.roundRect(bx, by, pw, ph, 4); else c.rect(bx, by, pw, ph);
          c.fill(); c.stroke();
          c.fillStyle = fg;
          c.textAlign = "center";
          c.fillText(tag, bx + pw / 2, by + ph / 2 + 0.5);
          c.restore();
        }
        if (bubbleCfg.labels && e.usd >= min * 5) labels.push({ x: x + r + 3, y, e });
        this.hits.push({ x, y, r, e });
      }
      // the amounts last, the biggest first; one that would cover another already written is left out
      c.fillStyle = cssVar("--text-2") || "#c6c6c7";
      const done = [];
      for (const l of labels.sort((a, b) => b.e.usd - a.e.usd)) {
        const text = fcompact(l.e.usd), w = c.measureText(text).width, box = { x0: l.x - 1, x1: l.x + w + 1, y0: l.y - 7, y1: l.y + 7 };
        if (done.some((d) => box.x0 < d.x1 && d.x0 < box.x1 && box.y0 < d.y1 && d.y0 < box.y1)) continue;
        done.push(box);
        c.fillText(text, l.x, l.y);
      }
      c.restore();
    });
  }

  // the circle under the pointer, its details in a small box next to it
  wire() {
    const box = $(".chart", this.p.el);
    const tip = document.createElement("div");
    tip.className = "bubble-tip hidden";
    box.appendChild(tip);
    const fmtTime = (ts) => new Date(ts).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", second: "2-digit" });
    box.addEventListener("mousemove", (ev) => {
      if (!this.on() || !this.hits.length) { tip.classList.add("hidden"); return; }
      const rc = box.getBoundingClientRect(), x = ev.clientX - rc.left, y = ev.clientY - rc.top;
      let best = null;
      for (const h of this.hits) { const d = Math.hypot(h.x - x, h.y - y); if (d <= h.r + 2 && (!best || d < best.d)) best = { ...h, d }; }
      if (!best) { tip.classList.add("hidden"); return; }
      const e = best.e, m = this.p.market, multi = e.count > 1;
      const what = multi
        ? (e.liq ? (e.buy ? t("{n} liquidazioni short", { n: e.count }) : t("{n} liquidazioni long", { n: e.count }))
          : (e.buy ? t("{n} acquisti", { n: e.count }) : t("{n} vendite", { n: e.count })))
        : (e.liq ? (e.buy ? t("Liquidazione di uno short") : t("Liquidazione di un long")) : e.buy ? t("Acquisto") : t("Vendita"));
      const p1 = fp(e.minPrice, m), p2 = fp(e.maxPrice, m);
      const priceStr = multi && p1 !== p2 ? `${p1}–${p2}` : fp(e.price, m);
      const t1 = fmtTime(e.firstAt || e.at), t2 = fmtTime(e.lastAt || e.at);
      const when = multi && t1 !== t2 ? `${t1}–${t2}` : t1;
      tip.innerHTML = `<b class="${e.liq ? "liq" : e.buy ? "up" : "down"}">${what}</b> ${fusd(e.usd)}<br><span>${priceStr} · ${when}</span>`;
      tip.classList.remove("hidden");
      tip.style.left = Math.min(best.x + best.r + 8, rc.width - tip.offsetWidth - 70) + "px";
      tip.style.top = Math.max(4, best.y - tip.offsetHeight / 2) + "px";
    });
    box.addEventListener("mouseleave", () => tip.classList.add("hidden"));
  }
}
