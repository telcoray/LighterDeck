"use strict";
// Big trades and liquidations on the charts (Advanced): a circle at the trade's price on its bar, as big as its
// dollars, green for a buy and red for a sell (the taker's side); a liquidation is an amber ring with a cross.
// They come from Lighter's trade stream for each chart's market, on a websocket of their own (the book's follows
// the selected market only), so they start when the page opens: the snapshot brings the last 50 trades and the
// recent liquidations. One taker order filled against several makers is one circle.

const BUBBLE_KEEP = 400;          // per market, the newest
const BUBBLE_MERGE_MS = 5000;     // fills of one order share a timestamp; they are put together for this long
const bubbleStore = new Map();    // market id -> [{ at (ms), price, usd, buy, liq }]
const bubbleFeed = { ws: null, subs: new Set(), lastMsg: 0, recent: new Map() };

// a big trade on this market: 1/20,000 of its 24h volume, from $5k to $250k; a liquidation from a quarter of that
function bubbleMin(m) {
  const vol = (prices[m.id] && prices[m.id].volume) || m.volume_usd || 0;
  return Math.min(250000, Math.max(5000, vol / 20000));
}
const bubbleShown = (e, min) => e.usd >= (e.liq ? min / 4 : min);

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
    if (recent.has("id" + x.trade_id)) continue;
    recent.set("id" + x.trade_id, now);
    const liq = liqIds.has(x.trade_id) || x.type === "liquidation" || x.type === "deleverage";
    const buy = !!x.is_maker_ask, price = +x.price / k, usd = +x.usd_amount || +x.size * k * price;
    const key = `${id}|${x.timestamp}|${buy}|${liq}`;
    let e = recent.get(key);
    if (e && e.e) { // another fill of the same order: one circle at their average price
      e.e.price = (e.e.price * e.e.usd + price * usd) / (e.e.usd + usd);
      e.e.usd += usd;
    } else {
      e = { e: { at: +x.timestamp, price, usd, buy, liq }, t: now };
      recent.set(key, e);
    }
    if (!e.in && bubbleShown(e.e, bubbleMin(m) * 0.5)) { list.push(e.e); e.in = true; }
    added = true;
  }
  for (const [key, v] of recent) if (now - (v.t || v) > BUBBLE_MERGE_MS) recent.delete(key);
  if (!added) return;
  list.sort((a, b) => a.at - b.at);
  bubbleStore.set(id, list.slice(-BUBBLE_KEEP));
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
    const min = bubbleMin(m), first = bars[0].time, tf = this.p.cfg.tf;
    target.useMediaCoordinateSpace(({ context: c }) => {
      const green = C.green, red = C.red, amber = cssVar("--amber") || "#e8b14a";
      c.save();
      c.font = "10px JetBrains Mono, monospace";
      c.textBaseline = "middle";
      for (const e of list) {
        if (!bubbleShown(e, min)) continue;
        const time = barStart(tf, Math.floor(e.at / 1000));
        if (time < first) continue;
        const x = this.p.drawings.xOf(time, bars), y = this.p.series.priceToCoordinate(e.price);
        if (x === null || y === null) continue;
        const r = Math.min(22, Math.max(4, 3 + 4 * Math.sqrt(e.usd / min)));
        if (e.liq) {
          c.strokeStyle = amber;
          c.lineWidth = 1.5;
          c.fillStyle = amber + "22";
          c.beginPath(); c.arc(x, y, r, 0, Math.PI * 2); c.fill(); c.stroke();
          const d = r * 0.45;
          c.beginPath(); c.moveTo(x - d, y - d); c.lineTo(x + d, y + d); c.moveTo(x + d, y - d); c.lineTo(x - d, y + d); c.stroke();
        } else {
          const col = e.buy ? green : red;
          c.fillStyle = col + "40";
          c.strokeStyle = col;
          c.lineWidth = 1;
          c.beginPath(); c.arc(x, y, r, 0, Math.PI * 2); c.fill(); c.stroke();
        }
        if (e.usd >= min * 5) { c.fillStyle = cssVar("--text-2") || "#c6c6c7"; c.fillText(fcompact(e.usd), x + r + 3, y); }
        this.hits.push({ x, y, r, e });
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
    box.addEventListener("mousemove", (ev) => {
      if (!this.on() || !this.hits.length) { tip.classList.add("hidden"); return; }
      const rc = box.getBoundingClientRect(), x = ev.clientX - rc.left, y = ev.clientY - rc.top;
      let best = null;
      for (const h of this.hits) { const d = Math.hypot(h.x - x, h.y - y); if (d <= h.r + 2 && (!best || d < best.d)) best = { ...h, d }; }
      if (!best) { tip.classList.add("hidden"); return; }
      const e = best.e, m = this.p.market;
      const what = e.liq ? (e.buy ? t("Liquidazione di uno short") : t("Liquidazione di un long")) : e.buy ? t("Acquisto") : t("Vendita");
      const when = new Date(e.at).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", second: "2-digit" });
      tip.innerHTML = `<b class="${e.liq ? "liq" : e.buy ? "up" : "down"}">${what}</b> ${fusd(e.usd)}<br><span>${fp(e.price, m)} · ${when}</span>`;
      tip.classList.remove("hidden");
      tip.style.left = Math.min(best.x + best.r + 8, rc.width - tip.offsetWidth - 70) + "px";
      tip.style.top = Math.max(4, best.y - tip.offsetHeight / 2) + "px";
    });
    box.addEventListener("mouseleave", () => tip.classList.add("hidden"));
  }
}
