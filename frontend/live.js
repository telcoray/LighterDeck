"use strict";
// Live trading with the API key kept in this browser: orders are signed here by Lighter's own signer
// (signer/, WebAssembly) and sent straight to Lighter, so the key never reaches LighterDeck's server.
// It answers the same /api calls the server would (like paper.js), so the rest of the app is unchanged.
// Trailing stops, breakeven, scaled exits and event trades have to run with the page closed: they go to
// the visitor's engine on the server (backend/users.py), which signs with a second, dedicated key the
// visitor hands over when turning automations on. Pairs aren't there yet.
const Live = (() => {
  const STORE = "ld.live.key";
  // the network the server reads its data from: mainnet, or Lighter's testnet on a test instance
  const net = {
    get url() { return (info && info.lighter_url) || "https://mainnet.zklighter.elliot.ai"; },
    get chain() { return !info ? 304 : info.network === "testnet" ? 300 : info.network === "robinhood" ? 466324 : 304; },
  };
  const SLIP = 0.005;   // worst-price margin of closes and SL/TP, as the server's MAX_SLIPPAGE_PCT
  const ORDERS_TTL = 4000, ORDERS_FRESH = 1500; // a "fresh" read still reuses one this recent
  // order types and time in force, as the signer numbers them
  const LIMIT = 0, MARKET = 1, STOP_LOSS = 2, STOP_LOSS_LIMIT = 3, TAKE_PROFIT = 4, TAKE_PROFIT_LIMIT = 5, TWAP = 6;
  const IOC = 0, GTT = 1, POST_ONLY = 2;
  const OTO = 1, OTOCO = 3;

  let cred = null;          // { account_index, api_key_index, key }
  let ready = null;         // the signer, once loaded
  let acc = null, accAt = 0, timer = null, refreshTimer = null;
  let nonce = null, queue = Promise.resolve();
  let auth = { token: null, until: 0 };
  let fees = null, feesAt = 0; // this account's own rates (its plan, not the market's listing)
  let approvedInt = null, approvedIntAt = 0, intRead = false, zeroInt = { run: null, at: 0, tries: 0 }, approvalPrompt = null;
  const orders = {};        // market -> { at, list }
  const logs = [];
  let seq = 0, changed = false;
  // the visitor's automations on the server: { on, api_key_index, armed, stops, exits }
  let auto = { on: false }, autoSeq = 0, autoTimer = null;

  const err = (msg) => { throw new Error(msg); };
  const mkt = (id) => byId[id] || err(t("Mercato sconosciuto"));
  const note = (msg, level = "info") => { logs.push({ seq: ++seq, ts: Date.now() / 1000, msg, level }); if (logs.length > 200) logs.shift(); };

  // ---------- units: display <-> the integers the signer takes ----------
  const realSizeDec = (m) => m.size_decimals - (m.multiplier < 1 ? 1 : 0);
  const realPriceDec = (m) => m.price_decimals - (m.multiplier > 1 ? 1 : 0);
  const sizeInt = (m, size) => Math.round(Math.abs(size) / m.multiplier * 10 ** realSizeDec(m));
  const priceInt = (m, price) => Math.round(price * m.multiplier * 10 ** realPriceDec(m));
  const roundPrice = (m, p) => +p.toFixed(m.price_decimals);
  const dispPrice = (m, real) => +real / (m ? m.multiplier : 1);
  const dispSize = (m, real) => +real * (m ? m.multiplier : 1);
  const coi = () => Date.now() % 2 ** 47;

  // ---------- Lighter's REST API ----------
  // order indexes can pass 2^53 (trigger orders sit near 2^55), past what a JavaScript number holds exactly:
  // they are read as text, so they reach Lighter unrounded
  const parseBig = (text) => JSON.parse(text.replace(/"(order_index|parent_order_index)":(\d{16,})/g, '"$1":"$2"'));
  // Lighter limits requests per IP: after a 429 the reads pause for a while (the page keeps what it has)
  let coolUntil = 0;
  const cooling = () => Date.now() < coolUntil;
  function rateLimited(r) {
    if (r.status !== 429) return false;
    if (!cooling()) note("Lighter: too many requests from this network, reads paused for 30 s", "warning");
    coolUntil = Date.now() + 30000;
    return true;
  }
  async function get(path, params = {}, withAuth = false) {
    if (cooling()) err(t("Lighter ha limitato le richieste da questa rete: riprovo tra poco"));
    const r = await fetch(`${net.url}/api/v1/${path}?${new URLSearchParams(params)}`, withAuth ? { headers: { authorization: await token() } } : {});
    if (rateLimited(r)) err(t("Lighter ha limitato le richieste da questa rete: riprovo tra poco"));
    const body = await r.text().then(parseBig).catch(() => ({}));
    if (!r.ok || (body.code && body.code !== 200)) throw new Error(body.message || `${path}: ${r.status}`);
    return body;
  }

  async function post(path, params) {
    const r = await fetch(`${net.url}/api/v1/${path}`, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded", authorization: await token() }, body: new URLSearchParams(params) });
    const body = await r.json().catch(() => ({}));
    if (body.code === 64013) err(t("Hai già 3 RFQ aperte su questo mercato: aspetta che si chiudano"));
    if (!r.ok || (body.code && body.code !== 200)) err(body.message || `${path}: ${r.status}`);
    return body;
  }

  // RFQ: it only tells the market makers; the trade afterwards is an ordinary market order
  const rfqView = (d) => ({ id: d.id, market_id: d.market_index, side: d.direction === 1 ? "buy" : "sell", status: d.status, responses: (d.responses || []).map((x) => ({ status: x.status })), created_at: d.created_at });

  async function token() {
    if (auth.token && Date.now() < auth.until - 60000) return auth.token;
    const until = Date.now() + 10 * 60000;
    const r = sign("CreateAuthToken", Math.floor(until / 1000));
    auth = { token: r.authToken, until };
    return auth.token;
  }

  // the visitor's automations on LighterDeck's server: who is asking is proven with a Lighter auth token
  async function server(path, opts = {}) {
    const r = await fetch("/api/u" + path, { ...opts, headers: { "Content-Type": "application/json", "X-Lang": LANG, "X-Lighter-Auth": await token() } });
    const body = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(body.detail || r.statusText);
    return body;
  }

  async function pollAuto() {
    if (!info.browser_automations || !cred) return;
    const st = await server(`/status?after=${autoSeq}`);
    for (const l of st.logs || []) { autoSeq = Math.max(autoSeq, l.seq); logs.push({ seq: ++seq, ts: l.ts, msg: l.msg, level: l.level }); }
    if (logs.length > 200) logs.splice(0, logs.length - 200);
    const was = JSON.stringify(auto);
    auto = { on: !!st.on, api_key_index: st.api_key_index, schnorr: !!st.schnorr, armed: !!st.armed, stops: st.stops || {}, exits: st.exits || {}, working: st.working || {}, pairs: st.pairs || [] };
    if (JSON.stringify(auto) !== was) changed = true;
  }

  const needAuto = () => { if (!auto.on) err(t("Attiva le automazioni (pill dell'account → Automazioni) per usare trailing, TP multipli ed eventi.")); };

  // ---------- the signer ----------
  async function loadSigner() {
    if (!ready) ready = (async () => {
      await new Promise((ok, ko) => {
        if (window.Go) return ok();
        const s = document.createElement("script");
        s.src = "/signer/wasm_exec.js";
        s.onload = ok;
        s.onerror = () => ko(new Error(t("Impossibile caricare il firmatario di Lighter")));
        document.head.appendChild(s);
      });
      const res = await fetch("/signer/lighter-signer.wasm.gz");
      if (!res.ok) throw new Error(t("Impossibile caricare il firmatario di Lighter"));
      const bytes = await new Response(res.body.pipeThrough(new DecompressionStream("gzip"))).arrayBuffer();
      const go = new Go();
      const { instance } = await WebAssembly.instantiate(bytes, go.importObject);
      go.run(instance); // registers CreateClient, SignCreateOrder, … on window
    })().catch((e) => { ready = null; throw e; });
    return ready;
  }

  // every Sign* function ends with (…, nonce, apiKeyIndex, accountIndex); CreateAuthToken with the last two
  function sign(fn, ...args) {
    const r = window[fn](...args, cred.api_key_index, cred.account_index);
    if (!r || r.error) err(r ? r.error : t("Firma non riuscita"));
    return r;
  }

  // ---------- how long a real market order takes ----------
  // From the moment it leaves this browser to the news of its fill, on one clock. The news comes from Lighter's stream
  // of the account's trades (public, nothing to sign, no requests), where each trade carries the order's client index.
  const FILLS = "ld.fillMs";
  const waiting = new Map(); // client order index -> { t0, sym }
  const txPending = new Map(); // ws sendtx request id -> { resolve, reject, timer }
  let fills = null, txSeq = 0;
  function clearTxPending(reason) {
    for (const [id, p] of txPending) {
      clearTimeout(p.timer);
      txPending.delete(id);
      const e = new Error(reason);
      e.ambiguous = true;
      p.reject(e);
    }
  }
  function wsSendTx(type, data) {
    if (!fills || fills.readyState !== 1) return null;
    const id = String(++txSeq);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        txPending.delete(id);
        const e = new Error("ws sendTx timeout");
        e.ambiguous = true;
        reject(e);
      }, 10000);
      txPending.set(id, { resolve, reject, timer });
      try {
        fills.send(JSON.stringify({ type, data: { id, ...data } }));
      } catch (e) {
        clearTimeout(timer);
        txPending.delete(id);
        resolve(null); // socket just closed before write: let caller fall back to REST
      }
    });
  }
  function scheduleRefresh() {
    if (refreshTimer || cooling()) return;
    refreshTimer = setTimeout(() => {
      refreshTimer = null;
      if (Live.on && cred && !cooling()) refresh().catch(() => {});
    }, 80);
  }
  function fillSocket() {
    if (fills || !cred || !info.ws_url) return;
    const ws = (fills = new WebSocket(info.ws_url)), channel = `account_all_trades/${cred.account_index}`;
    ws.onopen = () => ws.send(JSON.stringify({ type: "subscribe", channel }));
    ws.onmessage = (ev) => {
      const at = performance.now(), msg = JSON.parse(ev.data);
      if (msg.type === "ping") return ws.send(JSON.stringify({ type: "pong" }));
      if (msg.id != null && txPending.has(String(msg.id))) {
        const id = String(msg.id), p = txPending.get(id);
        txPending.delete(id);
        clearTimeout(p.timer);
        if (msg.error) return p.reject(new Error(msg.error.message || `sendTx: ${msg.error.code || "error"}`));
        const d = msg.data && typeof msg.data === "object" ? msg.data : msg;
        const code = d.code ?? msg.code;
        if (code != null && code !== 200) return p.reject(new Error(d.message || msg.message || `sendTx: ${code}`));
        return p.resolve({ code: 200, tx_hash: d.tx_hash ?? msg.tx_hash, ...d });
      }
      if (msg.type !== "update/account_all_trades") return;
      const list = Object.values(msg.trades || {}).flat();
      if (!list.length) return;
      for (const x of list) {
        if (x.market_id != null) delete orders[x.market_id];
        if (!waiting.size) continue;
        const w = waiting.get(+x.ask_client_id) || waiting.get(+x.bid_client_id);
        if (!w) continue;
        waiting.delete(w.coi); // its first fill
        const ms = Math.round(at - w.t0);
        note(`${w.sym} filled in ${ms} ms`);
        try { localStorage.setItem(FILLS, JSON.stringify([ms, ...fillTimes()].slice(0, 20))); } catch {}
      }
      changed = true;
      scheduleRefresh();
    };
    ws.onclose = () => {
      if (fills !== ws) return;
      fills = null;
      clearTxPending("WebSocket closed before tx reply");
      if (Live.on) setTimeout(fillSocket, 5000);
    };
  }
  function fillTimes() { try { return JSON.parse(localStorage.getItem(FILLS)) || []; } catch { return []; } }
  function timeFill(coi, sym) { // only while the stream is there to tell
    if (!coi || !fills || fills.readyState !== 1) return;
    waiting.set(coi, { t0: performance.now(), sym, coi });
    setTimeout(() => waiting.delete(coi), 20000); // not filled: nothing to count
  }

  // pre-fetch the next nonce on connect/restore so the first order does not pay an extra round-trip
  function warmNonce() {
    if (!cred || nonce !== null || cooling()) return;
    const c = cred;
    queue = queue.then(async () => {
      if (nonce !== null || !cred || cred.account_index !== c.account_index || cred.api_key_index !== c.api_key_index || cooling()) return;
      nonce = (await get("nextNonce", { account_index: c.account_index, api_key_index: c.api_key_index })).nonce;
    }).catch(() => {});
  }

  // a fill's fee rate from its tick (millionths: 280 is 0.028%), 0 when missing or out of any sensible range
  const feeRateOf = (tick) => { const r = (+tick || 0) / 1e6; return r >= 0 && r < 0.01 ? r : 0; };

  // one transaction at a time, each with the next nonce; a refused cached nonce is refreshed and retried once
  // market: the client index and symbol of a market order, timed until its fill
  function send(build, market = null) {
    const run = queue.then(async () => {
      for (let attempt = 0; attempt < 2; attempt++) {
        const cached = nonce !== null;
        if (!cached) nonce = (await get("nextNonce", { account_index: cred.account_index, api_key_index: cred.api_key_index })).nonce;
        const usedNonce = nonce;
        try {
          const tx = build(usedNonce);
          if (market) timeFill(market.coi, market.sym);
          // Lighter's WS jsonapi/sendtx expects tx_info as a JSON object (REST /api/v1/sendTx takes a form string).
          const ws = wsSendTx("jsonapi/sendtx", { tx_type: tx.txType, tx_info: JSON.parse(tx.txInfo) });
          let body = ws ? await ws : null;
          if (!body) {
            const r = await fetch(`${net.url}/api/v1/sendTx`, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
              body: new URLSearchParams({ tx_type: tx.txType, tx_info: tx.txInfo }) });
            body = await r.json().catch(() => ({}));
            if (!r.ok || body.code !== 200) err(body.message || `sendTx: ${r.status}`);
          }
          nonce = usedNonce + 1;
          for (const k in orders) delete orders[k];
          changed = true;
          return body;
        } catch (e) {
          if (e && e.ambiguous) {
            const cur = await get("nextNonce", { account_index: cred.account_index, api_key_index: cred.api_key_index }).then((x) => x.nonce).catch(() => null);
            nonce = cur;
            if (cur !== null && cur > usedNonce) {
              for (const k in orders) delete orders[k];
              changed = true;
              return { code: 200, tx_hash: null };
            }
            throw e;
          }
          nonce = null;
          if (cached && attempt === 0 && /nonce/i.test(String((e && e.message) || e))) continue;
          throw e;
        }
      }
    });
    queue = run.catch(() => {});
    return run;
  }

  // several transactions in one call, with consecutive nonces (lighter_api.basket_orders)
  function sendBatch(builds) {
    const run = queue.then(async () => {
      for (let attempt = 0; attempt < 2; attempt++) {
        const cached = nonce !== null;
        if (!cached) nonce = (await get("nextNonce", { account_index: cred.account_index, api_key_index: cred.api_key_index })).nonce;
        const usedNonce = nonce;
        try {
          const txs = builds.map((build, i) => build(usedNonce + i));
          const txTypes = JSON.stringify(txs.map((x) => x.txType)), txInfos = JSON.stringify(txs.map((x) => x.txInfo));
          const ws = wsSendTx("jsonapi/sendtxbatch", { tx_types: txTypes, tx_infos: txInfos });
          let body = ws ? await ws : null;
          if (!body) {
            const r = await fetch(`${net.url}/api/v1/sendTxBatch`, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
              body: new URLSearchParams({ tx_types: txTypes, tx_infos: txInfos }) });
            body = await r.json().catch(() => ({}));
            if (!r.ok || body.code !== 200) err(body.message || `sendTxBatch: ${r.status}`);
          }
          nonce = usedNonce + txs.length;
          for (const k in orders) delete orders[k];
          changed = true;
          return body;
        } catch (e) {
          if (e && e.ambiguous) {
            const cur = await get("nextNonce", { account_index: cred.account_index, api_key_index: cred.api_key_index }).then((x) => x.nonce).catch(() => null);
            nonce = cur;
            if (cur !== null && cur >= usedNonce + builds.length) {
              for (const k in orders) delete orders[k];
              changed = true;
              return { code: 200, tx_hash: null };
            }
            throw e;
          }
          nonce = null;
          if (cached && attempt === 0 && /nonce/i.test(String((e && e.message) || e))) continue;
          throw e;
        }
      }
    });
    queue = run.catch(() => {});
    return run;
  }

  // ---------- Lighter Partner Attribution / Integrator fees ----------
  const integratorCfg = () => (info && info.integrator && info.integrator.account_index > 0 ? info.integrator : null);
  const isPaidTier = () => {
    const t = fees && fees.tier != null ? String(fees.tier).trim().toLowerCase() : "";
    return !!t && !t.startsWith("standard") && t !== "0";
  };
  const intApprovedFor = (reqTaker, reqMaker) => {
    if (!approvedInt) return false;
    if (approvedInt.expiry > 0 && approvedInt.expiry <= Date.now()) return false;
    return approvedInt.maxTaker >= reqTaker && approvedInt.maxMaker >= reqMaker;
  };
  // what an order costs here: the plan's rates plus, on paid plans, LighterDeck's own fee (deck: that part alone)
  function shownFees() {
    const cfg = integratorCfg();
    if (!fees || !cfg || !isPaidTier()) return fees;
    const taker = (cfg.taker_fee || 0) / 1e6, maker = (cfg.maker_fee || 0) / 1e6;
    return { ...fees, taker: fees.taker + taker, maker: fees.maker + maker, deck: { taker, maker } };
  }
  function integratorArgs() {
    const cfg = integratorCfg();
    if (!cfg || !intApprovedFor(0, 0)) return [0, 0, 0];
    if (!isPaidTier()) return [cfg.account_index, 0, 0]; // Standard: zero-fee volume tracking (avoids 21520)
    return [cfg.account_index, Math.min(cfg.taker_fee, approvedInt.maxTaker), Math.min(cfg.maker_fee, approvedInt.maxMaker)];
  }
  function needsIntegratorApproval() {
    const cfg = integratorCfg();
    if (!cfg || !cred || !isPaidTier()) return false;
    if (!(cfg.taker_fee > 0 || cfg.maker_fee > 0)) return false;
    return !intApprovedFor(cfg.taker_fee, cfg.maker_fee);
  }
  // zero-fee approval, signed with the API key, for every account that has none: it only counts the volume. On paid plans
  // it covers what goes out before the fee is approved (closing is never blocked); the wallet's approval replaces it.
  // Only after the account's own answer said there is none (intRead), or it would overwrite one with the fee
  async function ensureZeroFeeAttribution() {
    const cfg = integratorCfg();
    if (!cfg || !cred || !intRead || intApprovedFor(0, 0)) return;
    if (zeroInt.run) return zeroInt.run;
    if (zeroInt.tries >= 5 || Date.now() - zeroInt.at < 30000) return; // a failed one is tried again, a few times
    const mine = zeroInt, who = cred;
    mine.at = Date.now();
    mine.tries++;
    mine.run = (async () => {
      try {
        const expiry = Date.now() + 365 * 24 * 3600 * 1000;
        await send((n) => sign("SignApproveIntegrator", cfg.account_index, 0, 0, 0, 0, expiry, 0, n));
        if (cred === who) { approvedInt = { maxTaker: 0, maxMaker: 0, expiry }; approvedIntAt = Date.now(); }
      } catch (e) {
        note(`order attribution not registered: ${(e && e.message) || e}`, "warning");
      } finally { mine.run = null; }
    })();
    return mine.run;
  }
  async function approveIntegrator({ provider, step = () => {} }) {
    const cfg = integratorCfg();
    if (!cfg || !cred) err(t("Configurazione integratore non attiva"));
    if (zeroInt.run) await zeroInt.run; // its nonce first, and it must not land after this one
    const expiry = Date.now() + 365 * 24 * 3600 * 1000;
    const taker = cfg.taker_fee || 0, maker = cfg.maker_fee || 0;
    // Same account or zero-fee approval needs only an L2 signature (no wallet popup).
    if ((taker === 0 && maker === 0) || cred.account_index === cfg.account_index) {
      await send((n) => sign("SignApproveIntegrator", cfg.account_index, taker, maker, 0, 0, expiry, 0, n));
      approvedInt = { maxTaker: taker, maxMaker: maker, expiry };
      approvedIntAt = Date.now();
      return true;
    }
    if (!provider) err(t("Collega il wallet del browser per approvare la fee"));
    const addresses = await provider.request({ method: "eth_requestAccounts" });
    const owner = String((await get("account", { by: "index", value: cred.account_index })).accounts[0].l1_address || "").toLowerCase();
    const address = (addresses || []).find((a) => a.toLowerCase() === owner);
    if (!address) err(t("Nel wallet scegli {addr}: è l'indirizzo di questo conto Lighter", { addr: owner.slice(0, 6) + "…" + owner.slice(-4) }));
    const { nonce: n } = await get("nextNonce", { account_index: cred.account_index, api_key_index: cred.api_key_index });
    const tx = sign("SignApproveIntegrator", cfg.account_index, taker, maker, 0, 0, expiry, 0, n);
    if (!tx.messageToSign) err(t("Firma non riuscita"));
    step("sign");
    const msg = "0x" + [...new TextEncoder().encode(tx.messageToSign)].map((b) => b.toString(16).padStart(2, "0")).join("");
    let sig;
    try {
      sig = await provider.request({ method: "personal_sign", params: [msg, address] });
    } catch (e) {
      err(e && e.code === 4001 ? t("Firma rifiutata nel wallet") : (e && e.message) || String(e));
    }
    step("register");
    const txInfo = JSON.parse(tx.txInfo);
    txInfo.L1Sig = sig;
    const r = await fetch(`${net.url}/api/v1/sendTx`, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ tx_type: tx.txType, tx_info: JSON.stringify(txInfo) }) });
    const body = await r.json().catch(() => ({}));
    if (!r.ok || body.code !== 200) err(body.message || `sendTx: ${r.status}`);
    nonce = n + 1;
    approvedInt = { maxTaker: taker, maxMaker: maker, expiry };
    approvedIntAt = Date.now();
    note(`LighterDeck integrator approved (${cfg.taker_bps} / ${cfg.maker_bps} bps)`, "info");
    return true;
  }
  async function ensureIntegratorApproved() {
    // the first order waits for the zero-fee approval, 3 s at most: an order sent before it isn't attributed
    await Promise.race([ensureZeroFeeAttribution(), new Promise((r) => setTimeout(r, 3000))]);
    if (!needsIntegratorApproval()) return;
    if (!approvalPrompt) return;
    const ok = await approvalPrompt(integratorCfg());
    if (!ok) err(t("Approva la fee di LighterDeck nel wallet per inviare ordini su account Plus/Advanced"));
  }

  // ---------- orders, as the server's lighter_api.py builds them ----------
  const createOrder = (m, o) => send((n) => sign("SignCreateOrder", m.id, o.coi, o.base, o.price, o.isAsk ? 1 : 0, o.type, o.tif,
    o.reduce ? 1 : 0, o.trigger || 0, o.expiry, ...integratorArgs(), 0, 0, 0, n), o.type === MARKET ? { coi: o.coi, sym: m.symbol } : null);

  function marketOrder(m, size, ref, reduce = false, slip = SLIP) {
    const isAsk = size < 0, worst = roundPrice(m, ref * (isAsk ? 1 - slip : 1 + slip));
    return createOrder(m, { coi: coi(), base: sizeInt(m, size), price: priceInt(m, worst), isAsk, type: MARKET, tif: IOC, reduce, expiry: 0 });
  }

  function limitOrder(m, size, price, reduce = false, post = false) {
    return createOrder(m, { coi: coi(), base: sizeInt(m, size), price: priceInt(m, roundPrice(m, price)), isAsk: size < 0, type: LIMIT,
      tif: post ? POST_ONLY : GTT, reduce, expiry: -1 });
  }

  // the opening order with exchange-native SL/TP attached (OTO / OTOCO): position-tied, Lighter cancels
  // them when the position closes or flips
  function entry(m, size, kind, price, sl, tp, slip, post, slLimit, tpLimit) {
    const isAsk = size < 0, c = coi();
    const tif = kind === "market" ? IOC : post ? POST_ONLY : GTT;
    const list = [{ MarketIndex: m.id, ClientOrderIndex: c, BaseAmount: sizeInt(m, size), Price: priceInt(m, roundPrice(m, price)),
      IsAsk: isAsk ? 1 : 0, Type: kind === "market" ? MARKET : LIMIT, TimeInForce: tif, ReduceOnly: 0, TriggerPrice: 0, OrderExpiry: kind === "market" ? 0 : -1 }];
    for (const [trigger, limit, marketType, limitType] of [[tp, tpLimit, TAKE_PROFIT, TAKE_PROFIT_LIMIT], [sl, slLimit, STOP_LOSS, STOP_LOSS_LIMIT]]) {
      if (!trigger) continue;
      const worst = limit ?? trigger * (isAsk ? 1 + slip : 1 - slip);
      list.push({ MarketIndex: m.id, ClientOrderIndex: c + list.length, BaseAmount: 0, Price: priceInt(m, roundPrice(m, worst)),
        IsAsk: isAsk ? 0 : 1, Type: limit == null ? marketType : limitType, TimeInForce: limit == null ? IOC : GTT,
        ReduceOnly: 1, TriggerPrice: priceInt(m, roundPrice(m, trigger)), OrderExpiry: -1 });
    }
    if (list.length === 1) {
      const o = list[0];
      return createOrder(m, { coi: c, base: o.BaseAmount, price: o.Price, isAsk, type: o.Type, tif, reduce: false, expiry: o.OrderExpiry });
    }
    return send((n) => sign("SignCreateGroupedOrders", list.length === 3 ? OTOCO : OTO, list, ...integratorArgs(), 0, 0, 0, n),
      kind === "market" ? { coi: c, sym: m.symbol } : null);
  }

  // limit: once triggered it rests as a limit at that price instead of going at market
  function stopOrder(m, posSize, trigger, kind, limit = null) {
    const isAsk = posSize > 0, worst = roundPrice(m, limit ?? trigger * (isAsk ? 1 - SLIP : 1 + SLIP));
    const type = kind === "sl" ? (limit == null ? STOP_LOSS : STOP_LOSS_LIMIT) : (limit == null ? TAKE_PROFIT : TAKE_PROFIT_LIMIT);
    return createOrder(m, { coi: coi(), base: sizeInt(m, posSize), price: priceInt(m, worst), isAsk, type,
      tif: limit == null ? IOC : GTT, reduce: true, trigger: priceInt(m, roundPrice(m, trigger)), expiry: -1 });
  }

  // the index the signer can take: the signer reads it as a JavaScript number, so an order index past 2^53 would
  // be rounded ("invalid order index"); Lighter also accepts the order's client index, which always fits
  async function signIndex(m, oi) {
    if (Number.isSafeInteger(Number(oi))) return Number(oi);
    const find = (list) => (list || []).find((o) => String(o.order_index) === String(oi));
    const o = find(orders[m.id] && orders[m.id].list) || find(await activeOrders(m.id, true));
    if (o && o.client_order_index > 0) return o.client_order_index;
    err(o ? t("Questo ordine si annulla o si modifica solo dall'app di Lighter") : t("Ordine non trovato: forse è già stato eseguito o annullato"));
  }
  const modifyOrder = async (m, oi, size, price, trigger = 0) => {
    const i = await signIndex(m, oi);
    return send((n) => sign("SignModifyOrder", m.id, i, sizeInt(m, size),
      priceInt(m, roundPrice(m, price)), trigger ? priceInt(m, roundPrice(m, trigger)) : 0, ...integratorArgs(), 0, 0, 0, n, 0));
  };
  // Lighter answers "accepted" at once and applies the cancel a moment later, when it can still refuse it:
  // the outcome is read back and written to Executions, with Lighter's reason when it failed
  const cancelOrder = async (m, oi) => {
    const i = await signIndex(m, oi);
    const r = await send((n) => sign("SignCancelOrder", m.id, i, 0, n));
    txOutcome(r && r.tx_hash, `cancel ${m.symbol} order ${oi}`);
    return r;
  };
  function txOutcome(hash, what) {
    if (!hash) return;
    setTimeout(async () => {
      try {
        const x = await get("tx", { by: "hash", value: hash });
        const ev = x.event_info || "", bad = /error|fail|reject|invalid/i.test(ev + " " + (x.message || ""));
        note(`${what}: Lighter status ${x.status}${x.message ? " · " + x.message : ""}${bad && ev ? " · " + ev.slice(0, 300) : ""}`, bad ? "error" : "info");
      } catch (e) { note(`${what}: outcome not read (${e.message})`, "warning"); }
    }, 3000);
  }
  const cancelAll = () => send((n) => sign("SignCancelAllOrders", 0, 0, 255, 0, n));
  const updateLeverage = (m, lev, cross) => send((n) => sign("SignUpdateLeverage", m.id, Math.floor(10000 / lev), cross ? 0 : 1, 0, n));

  // ---------- reads ----------
  async function refresh() {
    const data = await get("account", { by: "index", value: cred.account_index });
    const a = data.accounts[0];
    const positions = [], settings = {};
    for (const p of a.positions || []) {
      const m = byId[p.market_id];
      const size = +p.position * (p.sign >= 0 ? 1 : -1), imf = +(p.initial_margin_fraction || 0);
      if (imf) settings[p.market_id] = { leverage: +(100 / imf).toFixed(1), cross: (p.margin_mode || 0) === 0 };
      if (!size) continue;
      positions.push({
        market_id: p.market_id, symbol: p.symbol, size: dispSize(m, size), entry: dispPrice(m, p.avg_entry_price),
        value: +p.position_value, upnl: +p.unrealized_pnl, rpnl: +(p.realized_pnl || 0), liq: dispPrice(m, p.liquidation_price || 0),
        margin: +(p.allocated_margin || 0), leverage: imf ? +(100 / imf).toFixed(1) : null, cross: (p.margin_mode || 0) === 0,
        funding: +(p.total_funding_paid_out || 0), // since the position opened: + received, - paid
      });
    }
    const next = { index: cred.account_index, collateral: +(a.collateral || 0), available: +(a.available_balance || 0),
      total_value: +(a.total_asset_value || 0), positions, settings, fees: shownFees(),
      cross_value: a.cross_asset_value != null ? +a.cross_asset_value : null,
      initial: a.cross_initial_margin_requirement != null ? +a.cross_initial_margin_requirement : null,
      maintenance: a.cross_maintenance_margin_requirement != null ? +a.cross_maintenance_margin_requirement : null };
    refreshFees();
    const cfg = integratorCfg();
    if (cfg) {
      const hit = (a.approved_integrators || []).find((x) => x.account_index === cfg.account_index && (!x.approval_expiry || x.approval_expiry > Date.now()));
      // Lighter's account answer can be a few seconds behind an approval just sent
      if (hit || Date.now() - approvedIntAt > 30000) approvedInt = hit ? { maxTaker: +(hit.max_perps_taker_fee || 0), maxMaker: +(hit.max_perps_maker_fee || 0), expiry: +(hit.approval_expiry || 0) } : null;
      intRead = true;
      if (!approvedInt) ensureZeroFeeAttribution();
    }
    // a change is a position opened, closed or resized (not its PnL or value, which move on every read):
    // each change makes the page read the open orders again
    const shape = (list) => JSON.stringify(list.map((p) => [p.market_id, p.size, p.entry, p.leverage, p.cross]));
    if (acc && shape(acc.positions) !== shape(positions)) changed = true;
    acc = next;
    accAt = Date.now();
    return acc;
  }

  // one fee tick is 1/1,000,000 (premium's 280 ticks are 0.028%); asked every 10 minutes
  async function refreshFees() {
    if (Date.now() - feesAt < 600000) return;
    feesAt = Date.now();
    try {
      const d = await get("accountLimits", { account_index: cred.account_index }, true);
      fees = { taker: d.current_taker_fee_tick / 1e6, maker: d.current_maker_fee_tick / 1e6, tier: d.user_tier_name || d.user_tier };
      if (acc) acc = { ...acc, fees: shownFees() };
      changed = true;
    } catch { feesAt = Date.now() - 570000; } // asked again in 30 s; until then the ticket uses the market's listed fees
  }

  const ordersInFlight = {};
  async function activeOrders(id, fresh = false) {
    const hit = orders[id];
    if (hit && Date.now() - hit.at < (fresh ? ORDERS_FRESH : ORDERS_TTL)) return hit.list;
    if (ordersInFlight[id]) return ordersInFlight[id]; // the same read already on its way
    try { return await (ordersInFlight[id] = readOrders(id)); } finally { delete ordersInFlight[id]; }
  }
  async function readOrders(id) {
    const m = byId[id];
    const data = await get("accountActiveOrders", { account_index: cred.account_index, market_id: id }, true);
    const list = (data.orders || []).map((o) => ({
      order_index: o.order_index, client_order_index: o.client_order_index, market_id: o.market_index, is_ask: o.is_ask, type: o.type,
      price: dispPrice(m, o.price), trigger_price: dispPrice(m, o.trigger_price || 0), remaining: dispSize(m, o.remaining_base_amount), filled: dispSize(m, o.filled_base_amount || 0),
      reduce_only: o.reduce_only, status: o.status, symbol: m ? m.symbol : String(id),
    }));
    orders[id] = { at: Date.now(), list };
    return list;
  }

  // [realized PnL, size closed] of each fill from the position before it (the server's realized_pnl, see lighter_api.py)
  function realizedPnl(fills, positions) {
    const after = { ...positions };
    return fills.map((f) => {
      let signed = (after[f.market_id] || 0) - f.side * f.size;
      if (Math.abs(Math.abs(signed) - f.before) > Math.max(1e-9, f.before * 1e-6)) signed = Math.sign(signed || -f.side) * f.before;
      after[f.market_id] = signed;
      if (f.self_trade || f.before <= 0 || signed * f.side > 0) return [null, 0];
      const closed = Math.min(f.size, f.before), entryPx = f.entry_quote / f.before;
      return [+((signed > 0 ? 1 : -1) * closed * (f.price - entryPx)).toFixed(6), closed];
    });
  }

  // the latest 100 fills, or (sinceMs) every fill back to that time, 100 a page, at most maxPages
  async function trades(marketId, sinceMs = null, maxPages = 20) {
    const params = { account_index: cred.account_index, sort_by: "timestamp", limit: 100 };
    if (marketId !== null) params.market_id = marketId;
    let raw = [];
    for (let i = 0, cursor = null; i < (sinceMs ? maxPages : 1); i++) {
      const page = await get("trades", cursor ? { ...params, cursor } : params, true);
      const rows = page.trades || [];
      raw = raw.concat(rows);
      cursor = page.next_cursor;
      if (!sinceMs || !rows.length || !cursor || rows[rows.length - 1].timestamp < sinceMs) break;
    }
    const fills = [];
    const out = raw.map((x) => {
      const buyer = x.bid_account_id === cred.account_index, m = byId[x.market_id];
      const role = x.is_maker_ask !== buyer ? "maker" : "taker";
      fills.push({ market_id: x.market_id, side: buyer ? 1 : -1, size: +x.size, price: +x.price, before: +(x[`${role}_position_size_before`] || 0),
        entry_quote: +(x[`${role}_entry_quote_before`] || 0), self_trade: x.bid_account_id === x.ask_account_id });
      return { ts: x.timestamp, market_id: x.market_id, symbol: m ? m.symbol : String(x.market_id), order_id: buyer ? x.bid_id : x.ask_id,
        side: buyer ? "buy" : "sell", size: dispSize(m, x.size), price: dispPrice(m, x.price), usd: +x.usd_amount, role,
        fee: +x.usd_amount * (feeRateOf(x[`${role}_fee`]) + feeRateOf(x[`integrator_${role}_fee`])) };
    });
    const real = {};
    for (const p of (acc || {}).positions || []) if (marketId === null || p.market_id === marketId) real[p.market_id] = p.size / (byId[p.market_id] || { multiplier: 1 }).multiplier;
    realizedPnl(fills, real).forEach(([pnl, closed], i) => { out[i].pnl = pnl; out[i].closed = dispSize(byId[out[i].market_id], closed); });
    return out;
  }

  // ---------- the Account page: Lighter's PnL series and the period's fills, as the server's /api/account_* ----------
  const accCache = {};
  const cachedAcc = async (key, ttl, fn) => {
    const hit = accCache[key];
    if (hit && Date.now() - hit.at < ttl) return hit.v;
    const v = await fn();
    accCache[key] = { at: Date.now(), v };
    return v;
  };
  const pnlPoints = (resolution, seconds) => cachedAcc("pnl" + resolution, 60000, async () => {
    const t = Math.floor(Date.now() / 1000);
    return (await get("pnl", { by: "index", value: cred.account_index, resolution, start_timestamp: t - seconds, end_timestamp: t, count_back: 0 }, true)).pnl || [];
  });
  async function accountStats(days) {
    const year = await pnlPoints("1d", 365 * 86400);
    return AccountStats.build(year, days <= 7 ? await pnlPoints("1h", 7 * 86400) : null, days);
  }
  const yearFills = () => cachedAcc("fills", 120000, () => trades(null, Date.now() - 365 * 86400000));
  async function fundingSince(sinceSec) {
    return cachedAcc("funding" + Math.floor(sinceSec / 3600), 300000, async () => {
      const out = [];
      let cursor = null, complete = false;
      for (let i = 0; i < 30; i++) {
        const page = await get("positionFunding", { account_index: cred.account_index, limit: 100, ...(cursor ? { cursor } : {}) }, true);
        const rows = page.position_fundings || [];
        for (const f of rows) if (f.timestamp >= sinceSec) out.push({ ts: f.timestamp * 1000, market_id: f.market_id, symbol: byId[f.market_id] ? byId[f.market_id].symbol : String(f.market_id), change: +f.change });
        cursor = page.next_cursor;
        if (!rows.length || !cursor || rows[rows.length - 1].timestamp < sinceSec) { complete = true; break; }
      }
      return { out, complete };
    });
  }
  async function accountMarkets(days) {
    const since = Date.now() - days * 86400000;
    const [fills, funding] = await Promise.all([yearFills(), fundingSince(Math.floor(since / 1000))]);
    return AccountStats.markets(fills, funding.out, since, funding.complete);
  }

  // ---------- the /api calls, as the server answers them ----------
  const position = (id) => ((acc || {}).positions || []).find((p) => p.market_id === +id);
  const quote = (id, side) => { const p = prices[id] || {}; return (side > 0 ? p.ask : p.bid) || p.mark || err(t("Nessun prezzo per questo mercato in questo momento")); };
  const plan = (o, checkSides) => Paper.plan(o, checkSides, { px: (id) => prices[id] || null, account: () => acc });
  const noPairStops = () => err(info.browser_automations ? t("Attiva le automazioni per SL e TP sul rapporto della coppia: il server segue il rapporto anche a pagina chiusa.")
    : t("Su questo sito le automazioni sul server non sono attive: SL e TP sul rapporto della coppia non ci sono. Puoi mettere SL e TP su ciascuna gamba."));

  function sideError(price, below, mark, isSl) {
    if (mark && (below ? price >= mark : price <= mark)) {
      const what = isSl ? t("Lo stop-loss") : t("Il take-profit");
      err(t(below ? "{what} deve stare sotto il prezzo mark ({mark}), altrimenti scatterebbe subito" : "{what} deve stare sopra il prezzo mark ({mark}), altrimenti scatterebbe subito", { what, mark: +mark.toPrecision(10) }));
    }
  }

  async function placeOrder(o) {
    const styledTwap = o.kind === "twap" && o.twap_style && o.twap_style !== "lighter";
    const worked = o.kind === "chase" || o.kind === "iceberg" || styledTwap;
    if (o.trail || o.tp_levels) needAuto();
    if (styledTwap && !(auto.on && auto.armed)) err(t("Il TWAP con stile lavora con Auto: attivalo prima di inviarlo"));
    if (worked && !(auto.on && auto.armed)) err(t("Chase e Iceberg lavorano con Auto: attivalo prima di inviarli"));
    const pl = plan(o, true), m = mkt(o.market_id), signed = pl.size * pl.side;
    if (!o.reduce_only) await ensureIntegratorApproved(); // every kind of opening order; closing never waits for it
    if (worked) { // it needs someone watching the book: the engine, with the dedicated key, also with this page closed
      await server("/working", { method: "POST", body: JSON.stringify({ kind: o.kind, market_id: m.id, side: pl.side, qty: pl.size, reduce_only: !!o.reduce_only,
        cap: (styledTwap ? o.price : o.chase_cap) || null, minutes: (styledTwap ? o.twap_minutes : o.chase_minutes) || null, then_market: !!o.chase_market,
        price: styledTwap ? null : o.price || null, slice_pct: (o.kind === "chase" ? o.chase_slice : o.ice_slice) || null, post_only: !!o.post_only, style: styledTwap ? o.twap_style : null }) });
      await pollAuto().catch(() => {});
      changed = true;
      return { ok: true, size: pl.size, armed: auto.armed };
    }
    const before = (position(m.id) || {}).size || 0;
    if (o.kind === "conditional") { // waits for the mark, then a market order or a limit (lighter_api.conditional_order)
      const limit = o.cond_exec === "limit";
      await createOrder(m, { coi: coi(), base: sizeInt(m, signed), price: priceInt(m, roundPrice(m, pl.worst)), isAsk: signed < 0,
        type: pl.cond_stop ? (limit ? STOP_LOSS_LIMIT : STOP_LOSS) : (limit ? TAKE_PROFIT_LIMIT : TAKE_PROFIT), tif: limit ? GTT : IOC,
        reduce: !!o.reduce_only, trigger: priceInt(m, roundPrice(m, o.trigger_price)), expiry: -1 });
      note(`conditional ${o.side} ${pl.size} ${m.symbol} @ ${o.trigger_price}`, "warning");
      return { ok: true, size: pl.size, armed: auto.armed };
    }
    if (o.kind === "twap") { // Lighter splits it over the time, never past the price
      await createOrder(m, { coi: coi(), base: sizeInt(m, signed), price: priceInt(m, roundPrice(m, pl.worst)), isAsk: signed < 0, type: TWAP, tif: GTT,
        reduce: !!o.reduce_only, expiry: Date.now() + o.twap_minutes * 60000 });
      note(`twap ${o.side} ${pl.size} ${m.symbol} over ${o.twap_minutes}m`, "warning");
      return { ok: true, size: pl.size, armed: auto.armed };
    }
    if (o.kind === "scale") { // several limits in one batch
      const base = coi(), tif = o.post_only ? POST_ONLY : GTT, isAsk = pl.side < 0 ? 1 : 0, reduce = o.reduce_only ? 1 : 0;
      await sendBatch(pl.scale_levels.map((x, i) => (n) => sign("SignCreateOrder", m.id, base + i,
        sizeInt(m, x.qty), priceInt(m, roundPrice(m, x.price)), isAsk, LIMIT, tif, reduce, 0, -1, ...integratorArgs(), 0, 0, 0, n)));
      note(`scale ${o.side} ${pl.size} ${m.symbol}, ${pl.scale_levels.length} orders`, "warning");
      return { ok: true, size: pl.size, armed: auto.armed };
    }
    if (o.reduce_only) {
      if (o.kind === "limit") await limitOrder(m, signed, o.price, true, o.post_only);
      else await marketOrder(m, signed, pl.ref, true, pl.slippage_bps / 10000);
    } else {
      await entry(m, signed, o.kind, pl.worst, o.sl_price, o.tp_price, pl.slippage_bps / 10000, o.post_only, o.sl_limit_price, o.tp_limit_price);
    }
    note(`${o.kind} ${o.side} ${pl.size} ${m.symbol} @ ~${pl.ref}` + (o.sl_price ? ` SL ${o.sl_price}` : "") + (o.tp_price ? ` TP ${o.tp_price}` : ""), "warning");
    // the order is on Lighter; the server's engine takes over what follows it
    const after = [];
    if (pl.tp_levels) after.push(server("/exit_plan", { method: "POST", body: JSON.stringify({ market_id: m.id, levels: pl.tp_levels,
      be_after_tp1: o.be_after_tp1 !== false, before, size: signed }) }));
    if (o.trail) after.push(server(`/trail/${m.id}`, { method: "PUT", body: JSON.stringify(o.trail) }));
    try { await Promise.all(after); } catch (e) { err(t("Ordine inviato, ma le automazioni non sono partite: {err}", { err: e.message })); }
    if (after.length) pollAuto().catch(() => {});
    return { ok: true, size: pl.size, armed: auto.armed };
  }

  // several markets in one send; Lighter's docs don't say all-or-nothing, so what each one filled is read back
  async function basketOrder(r) {
    const legs = r.legs || [];
    if (legs.length < 2 || legs.length > 10 || new Set(legs.map((x) => x.market_id)).size !== legs.length) err(t("Il basket vuole da 2 a {n} mercati diversi", { n: 10 }));
    const plans = legs.map((x) => {
      try { return plan({ market_id: x.market_id, side: x.side, kind: "market", size: x.size_usd, unit: "usd", slippage_bps: r.slippage_bps }, true); }
      catch (e) { err(`${mkt(x.market_id).symbol}: ${e.message}`); }
    });
    const lev = (id) => (acc && acc.settings && acc.settings[id] && acc.settings[id].leverage) || mkt(id).default_leverage || 1;
    const need = plans.reduce((s, p, i) => s + p.notional / lev(legs[i].market_id), 0);
    if (acc && need > acc.available) err(t("Margine insufficiente per il basket: servono {need}, disponibili {have}", { need: need.toFixed(2), have: acc.available.toFixed(2) }));
    await ensureIntegratorApproved();
    const before = legs.map((x) => (position(x.market_id) || {}).size || 0), base = coi();
    await sendBatch(legs.map((x, i) => {
      const m = mkt(x.market_id), pl = plans[i], signed = pl.size * pl.side;
      return (n) => sign("SignCreateOrder", m.id, base + i, sizeInt(m, signed), priceInt(m, roundPrice(m, pl.worst)), signed < 0 ? 1 : 0, MARKET, IOC, 0, 0, 0, ...integratorArgs(), 0, 0, 0, n);
    }));
    let read = false;
    for (let i = 0; i < 6; i++) {
      await new Promise((ok) => setTimeout(ok, 500));
      try { await refresh(); read = true; } catch { continue; }
      if (legs.every((x, k) => Math.abs(((position(x.market_id) || {}).size || 0) - before[k]) >= plans[k].size * 0.99)) break;
    }
    note(`basket: ${legs.map((x, i) => `${x.side} ${plans[i].size} ${mkt(x.market_id).symbol}`).join(", ")}`, "warning");
    return { ok: true, legs: legs.map((x, i) => {
      const m = mkt(x.market_id);
      return { market_id: m.id, symbol: m.symbol, side: x.side, size: plans[i].size, filled: read ? +Math.max(0, (((position(m.id) || {}).size || 0) - before[i]) * plans[i].side).toFixed(m.size_decimals) : null };
    }) };
  }

  // ---------- pairs: a long and a short followed as one, kept in this browser per account ----------
  // As the server's /api/pairs: each pair has its own quantities and entry prices, since a market's position
  // can be bigger than the pair's leg; it shrinks with its positions and ends when a leg is gone or flips.
  // SL/TP on the ratio need someone watching it with the page closed: the server does, with the automations'
  // key, for the pairs given to it (/api/u/pairs); its list comes back with the automations' status.
  const pairKey = () => `ld.live.pairs.${net.chain}.${cred.account_index}`;
  const readPairs = () => { try { return JSON.parse(localStorage.getItem(pairKey()) || "[]"); } catch { return []; } };
  const savePairs = (list) => { try { localStorage.setItem(pairKey(), JSON.stringify(list)); } catch {} };
  const pairSym = (p) => `${mkt(p.long_id).symbol}/${mkt(p.short_id).symbol}`;

  function livePairs() {
    if (!cred) return [];
    const list = readPairs();
    if (!acc) return list;
    const free = {};
    for (const p of acc.positions) free[p.market_id] = Math.abs(p.size);
    const out = list.filter((p) => {
      const l = position(p.long_id), s = position(p.short_id);
      // a pair just opened: Lighter may not show its fills yet, so it isn't cut on an account read from before them
      if (Date.now() / 1000 - p.at < 20 && !(l && l.size > 0 && s && s.size < 0)) return true;
      p.long_qty = l && l.size > 0 ? Math.min(p.long_qty, free[p.long_id] || 0) : 0;
      p.short_qty = s && s.size < 0 ? Math.min(p.short_qty, free[p.short_id] || 0) : 0;
      if (p.long_qty <= 1e-12 || p.short_qty <= 1e-12) return false;
      free[p.long_id] -= p.long_qty;
      free[p.short_id] -= p.short_qty;
      return true;
    });
    if (JSON.stringify(out) !== JSON.stringify(list)) savePairs(out);
    const watched = {};
    for (const x of (auto.on && auto.pairs) || []) watched[x.id] = x;
    return out.map((p) => (watched[p.id] ? { ...p, sl: watched[p.id].sl, tp: watched[p.id].tp } : p));
  }

  function addPair(longId, shortId, lq, sq, le, se) {
    const list = livePairs();
    list.push({ id: `${longId}-${shortId}-${Date.now()}`, long_id: longId, short_id: shortId, long_qty: lq, short_qty: sq, long_entry: le, short_entry: se, at: Date.now() / 1000 });
    savePairs(list);
    changed = true;
  }

  // both legs of a spread, half the value each or split by a hedge ratio, as market orders signed here; the second failing
  // leaves the first open and says so, so the ticket can offer to close it
  async function pairOrder(r) {
    if (r.long_id === r.short_id) err(t("Scegli due mercati diversi"));
    const share = r.long_share === undefined ? 0.5 : +r.long_share;
    if (!(share >= 0.1 && share <= 0.9)) err(t("Pesi delle gambe fuori misura"));
    const legs = [[r.long_id, "buy", share], [r.short_id, "sell", 1 - share]].map(([market_id, side, part]) =>
      ({ market_id, side, kind: "market", size: r.size_usd * part, unit: "usd", slippage_bps: r.slippage_bps }));
    const plans = legs.map((o) => plan(o, true));
    const lev = (id) => (acc && acc.settings && acc.settings[id] && acc.settings[id].leverage) || mkt(id).default_leverage || 1;
    const need = plans.reduce((s, p, i) => s + p.notional / lev(legs[i].market_id), 0);
    if (acc && need > acc.available) err(t("Margine insufficiente per le due gambe: servono {need}, disponibili {have}", { need: need.toFixed(2), have: acc.available.toFixed(2) }));
    await ensureIntegratorApproved();
    const base = coi();
    await sendBatch(legs.map((o, i) => {
      const m = mkt(o.market_id), pl = plans[i], signed = pl.size * pl.side;
      return (n) => sign("SignCreateOrder", m.id, base + i, sizeInt(m, signed), priceInt(m, roundPrice(m, pl.worst)),
        signed < 0 ? 1 : 0, MARKET, IOC, 0, 0, 0, ...integratorArgs(), 0, 0, 0, n);
    }));
    const done = legs.map((o, i) => ({ market_id: o.market_id, symbol: mkt(o.market_id).symbol, side: o.side, size: plans[i].size, price: plans[i].ref }));
    note(`pair: long ${done[0].size} ${done[0].symbol} / short ${done[1].size} ${done[1].symbol}`, "warning");
    addPair(r.long_id, r.short_id, done[0].size, done[1].size, done[0].price, done[1].price);
    return { ok: true, legs: done };
  }

  // a long and a short already open, grouped: what each has outside other pairs, at their entry prices
  function groupPair(b) {
    const l = position(b.long_id), s = position(b.short_id);
    if (!(l && l.size > 0 && s && s.size < 0)) err(t("Serve una posizione long e una short aperte"));
    const taken = {};
    for (const p of livePairs()) { taken[p.long_id] = (taken[p.long_id] || 0) + p.long_qty; taken[p.short_id] = (taken[p.short_id] || 0) + p.short_qty; }
    const lq = l.size - (taken[b.long_id] || 0), sq = -s.size - (taken[b.short_id] || 0);
    if (lq <= 1e-12 || sq <= 1e-12) err(t("Queste posizioni sono già tutte in coppia"));
    addPair(b.long_id, b.short_id, lq, sq, l.entry, s.entry);
    return livePairs();
  }

  // its SL/TP on the ratio, given to the server with the legs as they are here; none of the two takes it off
  async function setPairStops(id, b) {
    if (!auto.on) noPairStops();
    const p = livePairs().find((x) => x.id === id) || err(t("Coppia non trovata"));
    const r = await server(`/pairs/${encodeURIComponent(id)}`, { method: "PUT", body: JSON.stringify({ long_id: p.long_id, short_id: p.short_id,
      long_qty: p.long_qty, short_qty: p.short_qty, sl: b.sl || null, tp: b.tp || null }) });
    auto = { ...auto, pairs: r.pairs };
    changed = true;
    return { pairs: livePairs(), armed: r.armed };
  }

  // the server stops watching a pair that is gone here, or watches what is left of it
  function syncWatched(id, p) {
    const w = auto.on && (auto.pairs || []).find((x) => x.id === id);
    if (!w) return;
    const req = p ? server(`/pairs/${encodeURIComponent(id)}`, { method: "PUT", body: JSON.stringify({ long_id: p.long_id, short_id: p.short_id, long_qty: p.long_qty, short_qty: p.short_qty, sl: w.sl, tp: w.tp }) })
      : server(`/pairs/${encodeURIComponent(id)}`, { method: "DELETE" });
    return req.then((r) => { auto = { ...auto, pairs: r.pairs }; }).catch(() => {});
  }

  // a share of a pair: that share of each leg's own quantity, reduce-only, sent together in one batch
  async function closePair(id, fraction) {
    const list = livePairs(), p = list.find((x) => x.id === id) || err(t("Coppia non trovata"));
    const f = Math.min(Math.max(fraction, 0), 1);
    const toClose = [];
    for (const [key, mid, side] of [["long", p.long_id, 1], ["short", p.short_id, -1]]) {
      const m = mkt(mid), size = +(p[`${key}_qty`] * f).toFixed(m.size_decimals);
      if (!(size > 0)) continue;
      const signed = -side * size, ref = quote(mid, -side), isAsk = signed < 0;
      const worst = roundPrice(m, ref * (isAsk ? 1 - SLIP : 1 + SLIP));
      toClose.push({ key, m, size, signed, isAsk, worst });
    }
    if (toClose.length) {
      const base = coi();
      await sendBatch(toClose.map((x, i) => (n) => sign("SignCreateOrder", x.m.id, base + i,
        sizeInt(x.m, x.signed), priceInt(x.m, x.worst), x.isAsk ? 1 : 0, MARKET, IOC, 1, 0, 0, ...integratorArgs(), 0, 0, 0, n)));
      for (const x of toClose) p[`${x.key}_qty`] = +(p[`${x.key}_qty`] - x.size).toFixed(x.m.size_decimals);
    }
    const left = list.filter((x) => x.id !== id || (f < 0.999 && x.long_qty > 0 && x.short_qty > 0));
    savePairs(left);
    await syncWatched(id, left.find((x) => x.id === id));
    note(`close ${Math.round(f * 100)}% of pair ${pairSym(p)}`, "warning");
    return { ok: true };
  }

  async function closePosition(id, fraction) {
    const pos = position(id) || err(t("Nessuna posizione")), m = mkt(id);
    const size = fraction >= 1 ? pos.size : +(pos.size * fraction).toFixed(m.size_decimals);
    await marketOrder(m, -size, quote(id, size > 0 ? -1 : 1), true);
    note(`close ${Math.round(Math.min(fraction, 1) * 100)}% ${m.symbol} (${size})`, "warning");
    return { ok: true };
  }

  // close and open the other side in one market order; the old side's SL/TP are cancelled after
  async function reversePosition(id) {
    const pos = position(id) || err(t("Nessuna posizione")), m = mkt(id);
    const old = (await activeOrders(id, true)).filter((o) => o.reduce_only && o.trigger_price);
    await marketOrder(m, -2 * pos.size, quote(id, pos.size > 0 ? -1 : 1), false);
    for (const o of old) await cancelOrder(m, o.order_index).catch(() => {}); // position-tied ones are gone with the flip
    delete orders[id];
    note(`reverse ${m.symbol}: ${pos.size} -> ${-pos.size}`, "warning");
    return { ok: true, size: -pos.size };
  }

  async function moveOrder({ market_id, order_index, price }) {
    const m = mkt(market_id);
    const o = (await activeOrders(market_id, true)).find((x) => String(x.order_index) === String(order_index)) || err(t("Ordine non trovato: forse è già stato eseguito o annullato"));
    price = roundPrice(m, price);
    if (price <= 0) err(t("Prezzo non valido"));
    if (o.type === "twap") err(t("Un TWAP non si sposta: annullalo e inviane un altro"));
    const p = prices[market_id] || {};
    if (o.trigger_price) {
      const isSl = /stop/.test(o.type);
      sideError(price, isSl === o.is_ask, p.mark, isSl); // a reduce-only sell closes a long: its SL sits below
      await modifyOrder(m, o.order_index, o.filled + o.remaining, o.price ? o.price * price / o.trigger_price : price, price); // whole size: Lighter keeps the filled part
    } else {
      if ((!o.is_ask && p.ask && price >= p.ask) || (o.is_ask && p.bid && price <= p.bid)) err(t("Il limite attraverserebbe il prezzo e verrebbe eseguito subito"));
      await modifyOrder(m, o.order_index, o.filled + o.remaining, price);
    }
    delete orders[market_id];
    return { ok: true, price };
  }

  async function positionSltp({ market_id, kind, price, order_index, limit_price = null, replace = false }) {
    const m = mkt(market_id);
    if (order_index !== null && order_index !== undefined) {
      if (price && limit_price == null && !replace) return moveOrder({ market_id, order_index, price });
      await cancelOrder(m, order_index);
      delete orders[market_id];
      if (!price) return { ok: true };
      // a limit one, or one changing between market and limit: the old one went, a new one follows
    }
    const pos = position(market_id) || err(t("Nessuna posizione"));
    price = roundPrice(m, price || 0);
    if (price <= 0) err(t("Prezzo non valido"));
    sideError(price, (kind === "sl") === pos.size > 0, (prices[market_id] || {}).mark, kind === "sl");
    if (limit_price != null && !(roundPrice(m, limit_price) > 0)) err(t("Prezzo limite non valido"));
    await stopOrder(m, pos.size, price, kind, limit_price);
    delete orders[market_id];
    return { ok: true, price };
  }

  async function setLeverage(id, lev, cross) {
    const m = mkt(id);
    if (!(lev >= 1) || (m.max_leverage && lev > m.max_leverage)) err(t("Leva fuori dai limiti del mercato"));
    await updateLeverage(m, lev, cross);
    note(`${m.symbol} leverage ${lev}x ${cross ? "cross" : "isolated"}`, "warning");
    return { ok: true };
  }

  function route(path, opts = {}) {
    const [p, q = ""] = path.split("?");
    const qs = new URLSearchParams(q);
    const method = (opts.method || "GET").toUpperCase();
    const body = () => JSON.parse(opts.body || "{}");
    // after a write, Lighter takes a moment to apply it: the orders are read again a little later too, so a list
    // read before then (the old TP still there) doesn't stay on screen until the cache expires
    const later = () => [1500, 4000].forEach((ms) => setTimeout(() => { for (const k in orders) delete orders[k]; changed = true; }, ms));
    const run = (fn) => { try { return Promise.resolve(fn()).then((r) => { if (method !== "GET") { refresh().catch(() => {}); later(); } return r; }); } catch (e) { return Promise.reject(e); } };
    if (p === "/preview" && method === "POST") return run(() => { try { return { ok: true, ...plan(body(), qs.get("live") !== "true") }; } catch (e) { return { ok: false, error: e.message }; } });
    if (p === "/order" && method === "POST") return run(() => placeOrder(body()));
    if (p === "/basket" && method === "POST") return run(() => basketOrder(body()));
    if (p === "/rfq" && method === "POST") return run(async () => {
      const b = body(), pl = plan({ ...b, kind: "market" }, true), m = mkt(b.market_id);
      const view = rfqView(await post("rfq/create", { market_index: m.id, direction: pl.side > 0 ? 1 : 0, base_amount: String(sizeInt(m, pl.size)) }));
      note(`RFQ ${view.id}: ${b.side} ${pl.size} ${m.symbol}`, "warning");
      return { ...view, size: pl.size };
    });
    const rfqStatus = p.match(/^\/rfq\/(\d+)\/status$/);
    if (rfqStatus && method === "POST") return run(async () => rfqView(await post("rfq/update", { rfq_id: rfqStatus[1], status: qs.get("status") })));
    const rfqOne = p.match(/^\/rfq\/(\d+)$/);
    if (rfqOne) return run(async () => rfqView(await get("rfq/get", { rfq_id: rfqOne[1] }, true)));
    if (p === "/close" && method === "POST") return run(() => closePosition(+qs.get("market_id"), +qs.get("fraction") || 1));
    if (p === "/reverse" && method === "POST") return run(() => reversePosition(+qs.get("market_id")));
    if (p === "/cancel_order" && method === "POST") return run(async () => { await cancelOrder(mkt(qs.get("market_id")), qs.get("order_index")); delete orders[+qs.get("market_id")]; return { ok: true }; });
    if (p === "/cancel_all" && method === "POST") return run(async () => { await cancelAll(); for (const k in orders) delete orders[k]; note("cancelled all open orders", "warning"); return { ok: true }; });
    if (p === "/move_order" && method === "POST") return run(() => moveOrder(body()));
    if (p === "/position_sltp" && method === "POST") return run(() => positionSltp(body()));
    if (p === "/leverage" && method === "POST") return run(() => setLeverage(+qs.get("market_id"), +qs.get("leverage"), qs.get("cross") !== "false"));
    if (p === "/open_orders") return run(async () => {
      const ids = [...new Set((qs.get("market_ids") || "").split(",").filter((x) => /^\d+$/.test(x)).map(Number))];
      return (await Promise.all(ids.map((id) => activeOrders(id, ["1", "true"].includes(qs.get("fresh")))))).flat();
    });
    if (p === "/trades") return run(() => trades(qs.has("market_id") ? +qs.get("market_id") : null));
    if (p === "/fills") return run(async () => {
      const start = +qs.get("start") * 1000, end = +qs.get("end") * 1000;
      const rows = start >= Date.now() - 365 * 86400000 ? await yearFills() : await trades(null, start);
      return rows.filter((r) => r.ts >= start && r.ts < end);
    });
    if (p === "/account_stats") return run(() => accountStats(Math.max(1, Math.min(365, +qs.get("days") || 30))));
    if (p === "/account_markets") return run(() => accountMarkets(Math.max(1, Math.min(365, +qs.get("days") || 30))));
    if (p === "/funding_history") return run(async () => { // 100 at a time, as the server
      const cursor = qs.get("cursor"), d = await get("positionFunding", { account_index: cred.account_index, limit: 100, ...(cursor ? { cursor } : {}) }, true);
      const rows = (d.position_fundings || []).map((f) => {
        const change = +f.change, long = f.position_side === "long", rate = Math.abs(+f.rate || 0) * 100, m = byId[f.market_id]; // a fraction on the wire, a % per hour in the table
        return { ts: f.timestamp * 1000, market_id: f.market_id, symbol: m ? m.symbol : String(f.market_id), side: long ? "long" : "short",
          size: Math.abs(+f.position_size || 0), rate: (change < 0) === long ? rate : -rate, change }; // same rows as the server's
      });
      return { rows, next: rows.length === 100 ? d.next_cursor || null : null };
    });
    if (p === "/logs") return run(() => logs.slice());
    const auto_ = (fn) => run(async () => { needAuto(); const r = await fn(); await pollAuto().catch(() => {}); return r; });
    const trail = p.match(/^\/trail\/(\d+)$/);
    if (trail && method === "PUT") return auto_(() => server(`/trail/${trail[1]}`, { method: "PUT", body: opts.body }));
    if (trail && method === "DELETE") return auto_(() => server(`/trail/${trail[1]}`, { method: "DELETE" }));
    if (p === "/armed" && method === "POST") return auto_(() => server(`/armed?${q}`, { method: "POST" }));
    if (p === "/rules" && method === "GET") return run(() => (auto.on ? server("/rules") : []));
    if (p === "/rules" && method === "POST") return auto_(() => server("/rules", { method: "POST", body: opts.body }));
    const rule = p.match(/^\/rules\/(.+)$/);
    if (rule) return auto_(() => server(`/rules/${rule[1]}`, { method, body: opts.body }));
    if (p === "/pair_order" && method === "POST") return run(() => pairOrder(body()));
    if (p === "/pairs" && method === "GET") return run(livePairs);
    if (p === "/pairs" && method === "POST") return run(() => groupPair(body()));
    const pairStops = p.match(/^\/pairs\/(.+)\/stops$/);
    if (pairStops && method === "PUT") return run(() => setPairStops(decodeURIComponent(pairStops[1]), body()));
    const pairClose = p.match(/^\/pairs\/(.+)\/close$/);
    if (pairClose && method === "POST") return run(() => closePair(decodeURIComponent(pairClose[1]), +qs.get("fraction") || 1));
    const pairDel = p.match(/^\/pairs\/(.+)$/);
    if (pairDel && method === "DELETE") return run(async () => {
      const id = decodeURIComponent(pairDel[1]);
      savePairs(readPairs().filter((x) => x.id !== id));
      await syncWatched(id, null);
      changed = true;
      return livePairs();
    });
    return undefined; // market data: the server answers it
  }

  // ---------- a new API key, made here and registered with one wallet signature ----------
  // The key is generated in this browser by Lighter's signer and registered on the account with a
  // ChangeECDSAPubKey transaction signed by the new key itself and authorised by the account's wallet, which signs Lighter's
  // message (personal_sign: no transaction, no gas). Nothing leaves the browser but the signed transaction.
  // Returns { api_key_index, key } once Lighter lists the key; connecting it is the caller's job.
  // A key registered but not yet connected (Lighter slow to list it, the first check refused) stays pending in
  // this page: the next try picks it up instead of registering yet another one.
  let pendingKey = null;
  async function waitListed(p) {
    for (let i = 0; i < 60; i++) { // into a block, then listed on the account: usually seconds, up to a minute or so
      const list = await get("apikeys", { account_index: p.account_index, api_key_index: p.api_key_index }).catch(() => null);
      const hit = list && (list.api_keys || []).find((x) => x.api_key_index === p.api_key_index && !!x.public_key);
      if (hit) {
        // /apikeys returns the key's derived address (its domain differs between Core and Robinhood Chain) rather
        // than the raw compressed pubkey: prove this exact key is active by sending an auth token signed with it.
        const tok = window.CreateAuthToken(Math.floor((Date.now() + 10 * 60000) / 1000), p.api_key_index, p.account_index);
        const ok = tok && tok.authToken && await fetch(`${net.url}/api/v1/accountActiveOrders?account_index=${p.account_index}&market_id=0`,
          { headers: { authorization: tok.authToken } }).then((r) => r.ok).catch(() => false);
        if (!ok) { await new Promise((ok) => setTimeout(ok, 1500)); continue; }
        await new Promise((ok) => setTimeout(ok, 2000)); // a moment more before the first signed request
        return { api_key_index: p.api_key_index, key: p.key };
      }
      await new Promise((ok) => setTimeout(ok, 1500));
    }
    err(t("Lighter non ha ancora registrato la chiave: riprova tra poco"));
  }

  const keyIndexes = async (account_index) => ((await get("apikeys", { account_index, api_key_index: 255 })).api_keys || []).map((k) => k.api_key_index);

  // Lighter retires its first keys, Schnorr (40 bytes; the ECDSA ones that replace them are 32), on January 15, 2027,
  // on Core and on Robinhood Chain. The old ones in use here: the browser's and the automations' on the server.
  function oldKeys() {
    if (!cred) return {};
    return { browser: String(cred.key).trim().replace(/^0x/i, "").length === 80 ? cred.api_key_index : null,
      auto: auto.on && auto.schnorr ? auto.api_key_index : null };
  }

  async function createKey({ account_index, api_key_index, provider, address, step = () => {}, purpose = "browser" }) {
    await loadSigner();
    if (pendingKey && pendingKey.account_index === account_index && pendingKey.purpose === purpose) { step("register"); return waitListed(pendingKey); }
    const k = window.GenerateAPIKey(); // ECDSA, on every network
    if (!k || k.error) err(k ? k.error : t("Impossibile generare la chiave"));
    const hex0x = (s) => (s.startsWith("0x") ? s : "0x" + s);
    const made = window.CreateClient(net.url, k.privateKey, net.chain, api_key_index, account_index);
    if (made && made.error) err(made.error);
    const { nonce: n } = await get("nextNonce", { account_index, api_key_index });
    // registering on an index in use would replace the key there: one that has sent anything is looked up first
    if (n > 0 && (await keyIndexes(account_index)).includes(api_key_index)) err(t("Indice già usato da un'altra chiave: riprova"));
    const tx = window.SignChangeECDSAPubKey(hex0x(k.publicKey), 0, n, api_key_index, account_index);
    if (!tx || tx.error) err(tx ? tx.error : t("Firma non riuscita"));
    if (!tx.messageToSign) err(t("Firma non riuscita"));
    step("sign");
    const msg = "0x" + [...new TextEncoder().encode(tx.messageToSign)].map((b) => b.toString(16).padStart(2, "0")).join("");
    let sig;
    try {
      sig = await provider.request({ method: "personal_sign", params: [msg, address] });
    } catch (e) {
      err(e && e.code === 4001 ? t("Firma rifiutata nel wallet") : (e && e.message) || String(e));
    }
    step("register");
    const txInfo = JSON.parse(tx.txInfo);
    txInfo.L1Sig = sig;
    const r = await fetch(`${net.url}/api/v1/sendTx`, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ tx_type: tx.txType, tx_info: JSON.stringify(txInfo) }) });
    const body = await r.json().catch(() => ({}));
    if (!r.ok || body.code !== 200) err(body.message || `sendTx: ${r.status}`);
    pendingKey = { account_index, api_key_index, purpose, key: k.privateKey };
    return waitListed(pendingKey);
  }

  // ---------- connecting a key ----------
  // checked with Lighter before it is kept: the key index must be registered on the account and an
  // auth token signed with this key must be accepted
  async function connect(c, remember) {
    await loadSigner();
    const res = window.CreateClient(net.url, c.key.trim(), net.chain, c.api_key_index, c.account_index);
    if (res && res.error) err(res.error);
    const prev = cred;
    cred = { account_index: c.account_index, api_key_index: c.api_key_index, key: c.key.trim() };
    auth = { token: null, until: 0 };
    try {
      await get("apikeys", { account_index: cred.account_index, api_key_index: cred.api_key_index }).catch(() =>
        err(t("Questa API key non è registrata sull'account #{acc}", { acc: cred.account_index })));
      await get("accountActiveOrders", { account_index: cred.account_index, market_id: 0 }, true).catch(() =>
        err(t("Lighter non accetta questa chiave privata per l'API key #{idx}", { idx: cred.api_key_index })));
    } catch (e) {
      cred = prev;
      throw e;
    }
    nonce = null;
    approvedInt = null; approvedIntAt = 0; intRead = false; zeroInt = { run: null, at: 0, tries: 0 }; // another account's
    if (pendingKey && pendingKey.key === cred.key) pendingKey = null;
    try {
      localStorage.removeItem(STORE);
      sessionStorage.removeItem(STORE);
      (remember ? localStorage : sessionStorage).setItem(STORE, JSON.stringify(cred));
    } catch {}
    await start();
    note(`browser key #${cred.api_key_index} connected to account #${cred.account_index}`, "warning");
  }

  async function start() {
    Live.on = true;
    if (fills) { const old = fills; fills = null; old.close(); } // another account's
    fillSocket();
    warmNonce();
    await refresh().catch(() => {});
    clearInterval(timer);
    // every 2 s while the page is in view, every 15 s behind another tab: one IP, one request budget at Lighter
    timer = setInterval(() => { if (!document.hidden || Date.now() - accAt > 15000) refresh().catch(() => {}); }, 2000);
    auto = { on: false };
    autoSeq = 0;
    await pollAuto().catch(() => {});
    if (info.browser_automations && cred) {
      server("/devices/ping", { method: "POST", body: JSON.stringify({ agent: deviceAgent(), device_id: deviceId() }) })
        .then((res) => {
          const d = res && res.device;
          keyConflict = d && d.conflict ? (d.conflict_agents || []) : null;
          if (keyConflict && typeof toast === "function") {
            toast(t("API key #{n} usata su più dispositivi: crea una chiave per dispositivo per evitare conflitti di nonce.", { n: cred.api_key_index }));
          }
        })
        .catch(() => {});
    }
    if (typeof Sync !== "undefined" && Sync.now) Sync.now();
    clearInterval(autoTimer);
    autoTimer = setInterval(() => pollAuto().catch(() => {}), 3000);
  }

  // automations: the dedicated key goes to the server once, encrypted there; off deletes it
  async function autoOn(apiKeyIndex, key) {
    await server("/key", { method: "POST", body: JSON.stringify({ api_key_index: apiKeyIndex, private_key: key }) });
    await pollAuto();
  }

  // the same with nothing to copy: the key is made here, registered with one wallet signature and handed over
  async function autoCreate({ provider, step = () => {} }) {
    const account_index = cred.account_index;
    const addresses = await provider.request({ method: "eth_requestAccounts" });
    const owner = String((await get("account", { by: "index", value: account_index })).accounts[0].l1_address || "").toLowerCase();
    const address = (addresses || []).find((a) => a.toLowerCase() === owner);
    if (!address) err(t("Nel wallet scegli {addr}: è l'indirizzo di questo conto Lighter", { addr: owner.slice(0, 6) + "…" + owner.slice(-4) }));
    const used = [...(await keyIndexes(account_index)), cred.api_key_index];
    let api_key_index = 4; // 0-3 belong to Lighter's apps
    while (used.includes(api_key_index)) api_key_index++;
    if (api_key_index > 254) err(t("Nessun indice libero per una nuova chiave"));
    const made = await createKey({ account_index, api_key_index, provider, address, step, purpose: "auto" });
    step("auto");
    for (let i = 0; ; i++) { // the server checks it with Lighter, which may take a moment more to know it everywhere
      try { await autoOn(made.api_key_index, made.key); break; } catch (e) {
        if (i === 3) throw e;
        await new Promise((ok) => setTimeout(ok, 2500));
      }
    }
    pendingKey = null;
  }

  async function autoOff() {
    const res = await server("/key", { method: "DELETE" });
    auto = { on: false };
    changed = true;
    return res;
  }

  // a key saved on this device (or in this tab) reconnects on load, without asking Lighter again. A signer that
  // can't be loaded throws (the caller tries again); a key the signer refuses gives false.
  async function restore() {
    let saved = null;
    try { saved = JSON.parse(sessionStorage.getItem(STORE) || localStorage.getItem(STORE) || "null"); } catch {}
    if (!saved) return false;
    await loadSigner();
    try {
      const res = window.CreateClient(net.url, saved.key, net.chain, saved.api_key_index, saved.account_index);
      if (res && res.error) err(res.error);
    } catch { return false; }
    cred = saved;
    await start();
    return true;
  }

  // stops live polling/socket while keeping the saved key in storage (so switching to Paper and back restores Live)
  function pause() {
    Live.on = false;
    if (fills) { const old = fills; fills = null; old.close(); }
    clearTxPending("paused");
    clearInterval(timer);
    clearTimeout(refreshTimer);
    refreshTimer = null;
    clearInterval(autoTimer);
    auto = { on: false };
    cred = acc = null;
    fees = null;
    feesAt = 0;
    approvedInt = null;
    approvedIntAt = 0;
    intRead = false;
    zeroInt = { run: null, at: 0, tries: 0 };
    keyConflict = null;
    nonce = null;
    auth = { token: null, until: 0 };
    for (const k in orders) delete orders[k];
  }

  function disconnect() {
    pause();
    try { localStorage.removeItem(STORE); sessionStorage.removeItem(STORE); } catch {}
  }

  let keyConflict = null;
  function deviceId() {
    const K = "ld.deviceId";
    try {
      let id = localStorage.getItem(K);
      if (id && /^[a-f0-9]{16}$/.test(id)) return id;
      const b = new Uint8Array(8);
      crypto.getRandomValues(b);
      id = [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
      localStorage.setItem(K, id);
      return id;
    } catch { return ""; }
  }

  function deviceAgent() {
    const ua = navigator.userAgent || "";
    const os = /iPhone/.test(ua) ? "iPhone" : /iPad/.test(ua) ? "iPad" : /Android/.test(ua) ? "Android"
      : /Mac OS X|Macintosh/.test(ua) ? "macOS" : /Windows/.test(ua) ? "Windows" : /Linux/.test(ua) ? "Linux" : "";
    const br = /Edg\//.test(ua) ? "Edge" : /Firefox\//.test(ua) ? "Firefox"
      : /Chrome\/|CriOS\//.test(ua) ? (navigator.brave ? "Brave" : "Chrome")
      : /Safari\//.test(ua) ? "Safari" : "";
    return os && br ? `${os} · ${br}` : os || br || "Browser";
  }

  async function listKeys() {
    if (!cred) return null;
    const [ak, dev] = await Promise.all([
      get("apikeys", { account_index: cred.account_index, api_key_index: 255 }).catch(() => ({ api_keys: [] })),
      info.browser_automations ? server("/devices").catch(() => ({ devices: {} })) : Promise.resolve({ devices: {} }),
    ]);
    const active = (k) => {
      const pk = String(k.public_key || "").trim().replace(/^0x/i, "");
      return pk.length > 0 && !/^0+$/.test(pk);
    };
    const keys = (ak.api_keys || []).filter(active).sort((a, b) => a.api_key_index - b.api_key_index);
    return {
      keys,
      devices: dev.devices || {},
      auto_key: dev.auto_key != null ? dev.auto_key : (auto.on ? auto.api_key_index : null),
      current: cred.api_key_index,
      can_rename: !!info.browser_automations,
    };
  }

  async function renameDevice(apiKeyIndex, label) {
    return await server(`/devices/${apiKeyIndex}`, { method: "PATCH", body: JSON.stringify({ label }) });
  }

  return {
    on: false,
    route, connect, restore, pause, disconnect, autoOn, autoCreate, autoOff, createKey, approveIntegrator,
    listKeys, renameDevice, authToken: () => (cred ? token() : Promise.resolve(null)), conflict: () => keyConflict,
    setApprovalPrompt: (fn) => { approvalPrompt = fn; },
    needsIntegratorApproval,
    oldKeys,
    remembered: () => { try { return !!localStorage.getItem(STORE); } catch { return false; } },
    auto: () => auto,
    saved: () => { try { return !!(sessionStorage.getItem(STORE) || localStorage.getItem(STORE)); } catch { return false; } },
    info: () => (cred ? { account_index: cred.account_index, api_key_index: cred.api_key_index } : null),
    account: () => acc,
    fillTimes,
    stale: () => !acc || Date.now() - accAt > 10000,
    logs: (after) => logs.filter((l) => l.seq > after),
    tick() { const c = changed; changed = false; return c; }, // true after an order or a position change
  };
})();
