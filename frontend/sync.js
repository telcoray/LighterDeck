"use strict";
// Preferences shared across your devices on the same Lighter account (favourites, indicators, drawings, alerts…).
// Loaded before every other script: it watches what the page saves in localStorage and, for the keys below, keeps
// when each changed. When connected on the public site, a copy goes to /api/u/prefs (authenticated with a Lighter
// auth token and encrypted at rest on the server with VAULT_KEY), so devices with different API keys on the same
// account stay in sync. When /api/u/prefs is unavailable, it falls back to /api/prefs/<id>, encrypted client-side
// with AES-GCM derived from the API key. Each preference is merged on its own, the latest change winning; when
// another device changed something, the page reloads with it.
// What belongs to one screen (layout, panes' sizes, the open tab) or is a secret (the key, the dashboard token)
// stays on the device. Paper or no key: nothing is shared.
const Sync = (() => {
  const KEYS = new Set(["alerts", "autoAlerts", "calFavs", "chartEls", "chartMode", "drawings", "evTrade", "favPairs",
    "favPairsInStrip", "favs", "indicators", "myEvents", "pairWeight", "recents", "sizeUnit", "slipBps", "sltpExec", "theme", "tpBe",
    "trailPrefs", "twapStyle", "bubbleCfg", "binanceCfg", "crosshair", "lang", "tradeUnit", "tradeKind", "tradeView", "tradeMin", "bookGroup", "bookUnit", "cp",
    "acc.days", "acc.mode"].map((k) => "ld." + k));
  const PREFIXES = ["ld.live.pairs."]; // the pair trades opened with the key in the browser
  const KEY = "ld.live.key", AT = "ld.sync.at", DONE = "ld.sync.done", RELOADED = "ld.sync.reloaded";
  const synced = (k) => KEYS.has(k) || PREFIXES.some((p) => k.startsWith(p));
  const raw = { set: Storage.prototype.setItem, remove: Storage.prototype.removeItem, get: Storage.prototype.getItem };
  const ls = window.localStorage;
  let applying = false, timer = null, busy = null, pulledAt = 0;

  const read = (k) => { try { return JSON.parse(raw.get.call(ls, k)); } catch { return null; } };
  const write = (k, v) => { try { raw.set.call(ls, k, JSON.stringify(v)); } catch {} };
  const times = () => read(AT) || {};

  function touched(k) {
    const at = times();
    at[k] = Date.now();
    write(AT, at);
    schedule();
  }
  Storage.prototype.setItem = function (k, v) {
    raw.set.call(this, k, v);
    if (k === KEY) setTimeout(start, 0); // a key just connected: this device joins the others
    else if (this === ls && !applying && synced(k)) touched(k);
  };
  Storage.prototype.removeItem = function (k) {
    raw.remove.call(this, k);
    if (this === ls && !applying && synced(k)) touched(k);
  };

  // ---------- the id and the AES key, from the API key ----------
  async function secret() {
    let c = null;
    try { c = JSON.parse(sessionStorage.getItem(KEY) || raw.get.call(ls, KEY) || "null"); } catch {}
    if (!c || !c.key || !window.crypto || !crypto.subtle) return null;
    const seed = `${c.account_index}\n${c.api_key_index}\n${String(c.key).trim()}`;
    const sha = async (s) => new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
    const id = [...(await sha("lighterdeck-prefs-id\n" + seed))].map((b) => b.toString(16).padStart(2, "0")).join("");
    const key = await crypto.subtle.importKey("raw", await sha("lighterdeck-prefs-key\n" + seed), "AES-GCM", false, ["encrypt", "decrypt"]);
    return { id, key };
  }
  const b64 = (u8) => btoa(String.fromCharCode(...u8));
  const unb64 = (s) => Uint8Array.from(atob(s), (ch) => ch.charCodeAt(0));
  const headers = () => { const t = read("ld.token"); return t ? { "x-token": t } : {}; };

  // the server's copy as { key: { at, v } } ({} when there is none yet)
  async function pullLegacy(s) {
    const r = await fetch(`/api/prefs/${s.id}`, { headers: headers(), cache: "no-store" });
    pulledAt = Date.now();
    if (r.status === 404) return {};
    if (!r.ok) throw new Error(`prefs: ${r.status}`);
    const b = await r.json();
    const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64(b.iv) }, s.key, unb64(b.data));
    return JSON.parse(new TextDecoder().decode(plain)).keys || {};
  }
  async function pushLegacy(s, entries) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const data = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, s.key, new TextEncoder().encode(JSON.stringify({ v: 1, keys: entries }))));
    const r = await fetch(`/api/prefs/${s.id}`, { method: "PUT", headers: { ...headers(), "Content-Type": "application/json" },
      body: JSON.stringify({ iv: b64(iv), data: b64(data) }), keepalive: data.length < 60000 });
    if (!r.ok) throw new Error(`prefs: ${r.status}`);
  }
  async function liveAuth() {
    try { return typeof Live !== "undefined" && Live.on && Live.authToken ? await Live.authToken() : null; } catch { return null; }
  }
  async function pullAccount(tok) {
    const r = await fetch("/api/u/prefs", { headers: { ...headers(), "X-Lighter-Auth": tok }, cache: "no-store" });
    pulledAt = Date.now();
    if (r.status === 404 || r.status === 401) return null; // unavailable: fall back to per-key prefs
    if (!r.ok) throw new Error(`u/prefs: ${r.status}`);
    const b = await r.json();
    return (b && b.keys) || {};
  }
  async function pushAccount(tok, entries) {
    const body = JSON.stringify({ keys: entries });
    const r = await fetch("/api/u/prefs", { method: "PUT", headers: { ...headers(), "Content-Type": "application/json", "X-Lighter-Auth": tok },
      body, keepalive: body.length < 60000 });
    if (!r.ok) throw new Error(`u/prefs: ${r.status}`);
  }

  // this device's synced keys as { key: { at, v } }; a key removed here is { at, v: null }
  function local() {
    const at = times(), out = {};
    for (let i = 0; i < ls.length; i++) {
      const k = ls.key(i);
      if (synced(k)) out[k] = { at: at[k] || 0, v: raw.get.call(ls, k) };
    }
    for (const k in at) if (!(k in out)) out[k] = { at: at[k], v: null };
    return out;
  }
  // the server's newer values written here; how many actually changed
  function merge(remote) {
    const mine = local(), at = times();
    let changed = 0;
    applying = true;
    try {
      for (const [k, r] of Object.entries(remote)) {
        if (!synced(k) || !r || !(r.at > ((mine[k] && mine[k].at) || 0))) continue;
        const now = mine[k] ? mine[k].v : null;
        if (r.v === null) raw.remove.call(ls, k); else raw.set.call(ls, k, r.v);
        at[k] = r.at;
        if (now !== r.v) changed++;
      }
    } finally { applying = false; }
    write(AT, at);
    return changed;
  }

  // read the server's copy, take what is newer, send back the whole; reload when something changed here
  function run(reloadOnChange) {
    if (busy) return busy;
    busy = (async () => {
      const s = await secret();
      if (!s) return;
      const tok = await liveAuth();
      let useAcc = false, remote = null;
      if (tok) {
        remote = await pullAccount(tok);
        if (remote !== null) {
          useAcc = true;
          if (!Object.keys(remote).length) { // first migration from per-key prefs to account-wide prefs
            const legacy = await pullLegacy(s).catch(() => ({}));
            if (Object.keys(legacy).length) remote = legacy;
          }
        }
      }
      if (!useAcc) remote = await pullLegacy(s);
      if (!read(DONE)) {
        // the first time on this device: what the others shared wins over what was here before; anything only
        // here is new for them
        // (the page saves some of its defaults as it opens: they don't count as changes)
        const at = times(), now = Date.now();
        for (const k of Object.keys(local())) {
          if (k in remote) delete at[k];
          else if (!at[k]) at[k] = now;
        }
        write(AT, at);
        write(DONE, true);
      }
      const changed = merge(remote);
      const mine = local();
      if (Object.keys(mine).some((k) => !remote[k] || mine[k].at > remote[k].at || (mine[k].at === remote[k].at && mine[k].v !== remote[k].v))) {
        if (useAcc) await pushAccount(tok, mine); else await pushLegacy(s, mine);
      }
      if (changed && reloadOnChange) {
        const last = +sessionStorage.getItem(RELOADED) || 0;
        if (Date.now() - last > 15000) { sessionStorage.setItem(RELOADED, String(Date.now())); location.reload(); }
      }
    })().catch(() => { if (timer === null) timer = setTimeout(() => { timer = null; run(false); }, 30000); }) // offline: again later
      .finally(() => { busy = null; });
    return busy;
  }
  function schedule() {
    clearTimeout(timer);
    timer = setTimeout(() => { timer = null; if (busy) busy.then(schedule); else run(false); }, 2000); // after one under way
  }
  function start() { return run(true); }

  start();
  // back to the page after a while: another device may have changed something
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && Date.now() - pulledAt > 30000 && timer === null) run(true);
  });
  window.addEventListener("pagehide", () => { if (timer !== null) { clearTimeout(timer); timer = null; run(false); } });

  return { now: () => run(true) };
})();
