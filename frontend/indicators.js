"use strict";
// Indicators drawn on the charts (app.js Panel.drawIndicators): the math only, from the chart's candles
// ({ time, open, high, low, close, volume }, oldest first). Each one gives its lines as [{ time, value }] and,
// for MACD, a histogram; a bar without enough history before it has no point.

// type -> what it is: overlays sit on the candles, the others in a pane of their own under them
const IND_TYPES = {
  sma: { name: "SMA", params: [["len", 20, 1, 500]], overlay: true },
  ema: { name: "EMA", params: [["len", 21, 1, 500]], overlay: true },
  bb: { name: "Bollinger", params: [["len", 20, 2, 500], ["k", 2, 0.5, 5]], overlay: true },
  vwap: { name: "VWAP", params: [], overlay: true }, // from 00:00 UTC each day; needs volume (no spreads)
  rsi: { name: "RSI", params: [["len", 14, 2, 200]], levels: [70, 30] },
  macd: { name: "MACD", params: [["fast", 12, 1, 200], ["slow", 26, 2, 400], ["signal", 9, 1, 200]] },
  atr: { name: "ATR", params: [["len", 14, 1, 200]] },
  // not from the candles: the market's hourly funding and what you paid or received on it (Panel.fundingCalc)
  funding: { name: "Funding", params: [], levels: [0] },
  // client-side Binance Futures reference price overlay (for basis / arbitrage)
  binance: { name: "Binance", params: [], overlay: true },
};
const IND_MAX = 8;
// on a spread chart only, in Advanced, not from the menu: how far the ratio is from its mean, in standard deviations
const SPREAD_TYPES = {
  zs: { name: "Z-score", params: [["len", 50, 5, 500]], levels: [2, 0, -2] },
};
const indType = (type) => IND_TYPES[type] || SPREAD_TYPES[type];

function indLabel(c) {
  const ty = indType(c.type);
  const ps = ty.params.map(([k]) => c[k]).filter((v) => v !== undefined);
  return ps.length ? `${ty.name} ${ps.join(" ")}` : ty.name;
}

// a value from the user, kept inside the parameter's range
function indParam(type, key, v) {
  const p = IND_TYPES[type].params.find((x) => x[0] === key);
  if (!p) return undefined;
  v = +v;
  if (!isFinite(v)) return p[1];
  if (key !== "k") v = Math.round(v);
  return Math.min(p[3], Math.max(p[2], v));
}

const indSma = (vals, len) => {
  const out = new Array(vals.length).fill(null);
  let sum = 0;
  for (let i = 0; i < vals.length; i++) {
    sum += vals[i];
    if (i >= len) sum -= vals[i - len];
    if (i >= len - 1) out[i] = sum / len;
  }
  return out;
};

// seeded with the simple mean of the first len values, as the platforms do
const indEma = (vals, len, from = 0) => {
  const out = new Array(vals.length).fill(null), k = 2 / (len + 1);
  let prev = null, seed = 0, n = 0;
  for (let i = from; i < vals.length; i++) {
    const v = vals[i];
    if (v === null || v === undefined) continue;
    if (prev === null) {
      seed += v;
      if (++n === len) out[i] = prev = seed / len;
      continue;
    }
    out[i] = prev = v * k + prev * (1 - k);
  }
  return out;
};

// Wilder's smoothing (RSI, ATR): the first value is the mean of len, then (prev × (len−1) + v) / len
const indWilder = (vals, len, from = 0) => {
  const out = new Array(vals.length).fill(null);
  let prev = null, seed = 0, n = 0;
  for (let i = from; i < vals.length; i++) {
    if (prev === null) {
      seed += vals[i];
      if (++n === len) out[i] = prev = seed / len;
      continue;
    }
    out[i] = prev = (prev * (len - 1) + vals[i]) / len;
  }
  return out;
};

const indPoints = (bars, vals) => {
  const out = [];
  for (let i = 0; i < bars.length; i++) if (vals[i] !== null && isFinite(vals[i])) out.push({ time: bars[i].time, value: vals[i] });
  return out;
};

// { lines: [[{time, value}], …], hist: [{time, value}] | null }
function indCalc(c, bars) {
  const close = bars.map((b) => b.close);
  switch (c.type) {
    case "sma": return { lines: [indPoints(bars, indSma(close, c.len))] };
    case "ema": return { lines: [indPoints(bars, indEma(close, c.len))] };
    case "bb": {
      const mid = indSma(close, c.len), up = [], dn = [];
      for (let i = 0; i < bars.length; i++) {
        if (mid[i] === null) { up.push(null); dn.push(null); continue; }
        let v = 0;
        for (let j = i - c.len + 1; j <= i; j++) v += (close[j] - mid[i]) ** 2;
        const sd = Math.sqrt(v / c.len);
        up.push(mid[i] + c.k * sd);
        dn.push(mid[i] - c.k * sd);
      }
      return { lines: [indPoints(bars, mid), indPoints(bars, up), indPoints(bars, dn)] };
    }
    case "vwap": {
      if (!bars.some((b) => b.volume > 0)) return { lines: [[]] };
      const out = [];
      let day = null, pv = 0, vol = 0;
      for (const b of bars) {
        const d = Math.floor(b.time / 86400);
        if (d !== day) { day = d; pv = 0; vol = 0; }
        pv += ((b.high + b.low + b.close) / 3) * (b.volume || 0);
        vol += b.volume || 0;
        out.push(vol > 0 ? pv / vol : null);
      }
      return { lines: [indPoints(bars, out)] };
    }
    case "rsi": {
      const gain = [0], loss = [0];
      for (let i = 1; i < bars.length; i++) {
        const d = close[i] - close[i - 1];
        gain.push(Math.max(d, 0));
        loss.push(Math.max(-d, 0));
      }
      const g = indWilder(gain, c.len, 1), l = indWilder(loss, c.len, 1);
      return { lines: [indPoints(bars, g.map((x, i) => (x === null ? null : l[i] === 0 ? 100 : 100 - 100 / (1 + x / l[i]))))] };
    }
    case "macd": {
      const fast = indEma(close, c.fast), slow = indEma(close, c.slow);
      const macd = fast.map((x, i) => (x === null || slow[i] === null ? null : x - slow[i]));
      const first = macd.findIndex((x) => x !== null);
      const signal = first < 0 ? macd.map(() => null) : indEma(macd, c.signal, first);
      const hist = macd.map((x, i) => (x === null || signal[i] === null ? null : x - signal[i]));
      return { lines: [indPoints(bars, macd), indPoints(bars, signal)], hist: indPoints(bars, hist) };
    }
    case "zs": {
      const mid = indSma(close, c.len), out = [];
      for (let i = 0; i < bars.length; i++) {
        if (mid[i] === null) { out.push(null); continue; }
        let v = 0;
        for (let j = i - c.len + 1; j <= i; j++) v += (close[j] - mid[i]) ** 2;
        const sd = Math.sqrt(v / c.len);
        out.push(sd ? (close[i] - mid[i]) / sd : 0);
      }
      return { lines: [indPoints(bars, out)] };
    }
    case "atr": {
      const tr = bars.map((b, i) => (i ? Math.max(b.high - b.low, Math.abs(b.high - close[i - 1]), Math.abs(b.low - close[i - 1])) : b.high - b.low));
      return { lines: [indPoints(bars, indWilder(tr, c.len))] };
    }
  }
  return { lines: [] };
}

// A spread's two markets over their last n common bars (closes, oldest first):
// - beta: how much the first moves for 1% of the second (log returns, least squares), the hedge ratio: long $1 of
//   the first against $beta of the second leaves a position that the second's moves alone don't move
// - rho: the correlation of their returns; under ~0.3 a hedge ratio means little
// - half-life: bars the log ratio takes to come halfway back to its mean (Δs = λ·s + c, half-life = −ln 2 / ln(1+λ));
//   null when it doesn't come back (λ ≥ 0)
function pairStats(ca, cb, n = 200) {
  const other = new Map(cb.map((c) => [c.time, c.close]));
  const rows = ca.filter((c) => c.close > 0 && other.get(c.time) > 0).slice(-(n + 1)).map((c) => [Math.log(c.close), Math.log(other.get(c.time))]);
  if (rows.length < 31) return null;
  const fit = (x, y) => {
    const mx = x.reduce((s, v) => s + v, 0) / x.length, my = y.reduce((s, v) => s + v, 0) / y.length;
    let sxy = 0, sxx = 0, syy = 0;
    for (let i = 0; i < x.length; i++) { sxy += (x[i] - mx) * (y[i] - my); sxx += (x[i] - mx) ** 2; syy += (y[i] - my) ** 2; }
    return { slope: sxx ? sxy / sxx : 0, r: sxx && syy ? sxy / Math.sqrt(sxx * syy) : 0 };
  };
  const ra = [], rb = [];
  for (let i = 1; i < rows.length; i++) { ra.push(rows[i][0] - rows[i - 1][0]); rb.push(rows[i][1] - rows[i - 1][1]); }
  const ret = fit(rb, ra);
  const spread = rows.map(([a, b]) => a - b), lam = fit(spread.slice(0, -1), spread.slice(1).map((v, i) => v - spread[i])).slope;
  const hl = lam < 0 && lam > -1 ? -Math.LN2 / Math.log(1 + lam) : null;
  return { beta: ret.slope, rho: ret.r, hl, n: ra.length };
}
