"""Automation engine, the Python spare of the Go one (engine/): managed stops (initial / breakeven / trailing) and event-driven entries.

Every rule lives in data/rules.json. The engine only sends orders while `armed` is true;
disarming is the kill switch for all automations (manual orders from the UI still work).
"""
import asyncio
import json
import logging
import random
import time
import uuid
from collections import deque

import config
from i18n import L as tr
from risk import past_liquidation

log = logging.getLogger("engine")

RULES_FILE = config.DATA_DIR / "rules.json"
STATE_FILE = config.DATA_DIR / "state.json"
TICK_SECONDS = 3
WORKING_KINDS = ("chase", "iceberg")
WORKING_CHECK = 3  # seconds between looks at a worked order
MISSING_LIMIT = 10  # looks without finding it, then it stops rather than send more
MIN_STOP_STEP_PCT = 0.05   # don't send a modify for moves smaller than this
VERIFY_EVERY = 60          # re-check that each stop order still exists
ATR_TF, ATR_LEN, ATR_TTL = "15m", 14, 300  # trailing by volatility: ATR(14) on 15m candles, refreshed every 5 min
# fast engine (config.ENGINE_FAST): it wakes on every best bid/ask change of a watched market
FAST_IDLE = 0.25           # seconds it waits for a price before looking at the clock-driven rules anyway
FAST_MAX_SPREAD = 0.003    # the book's mid stands in for the mark only while the spread is under 0.3%
# A chase or an iceberg never buys above the index price + 3% nor sells below it - 3%, so a thin book or a wick
# can't walk it away; without an index (or a mark) price it waits. Any worked order past 10% is refused.
INDEX_BOUND = 0.03
PRICE_GUARD = 0.10
FAST_MODIFY_EVERY = 1.0    # a stop or a chased order moves at most once a second (Lighter's rate limits)
STOP_FIELDS = ("initial_stop_pct", "breakeven_at_pct", "trail_pnl", "trail_pct", "trail_price", "trail_atr", "trail_activate_pct",
               "be_now")  # be_now: stop at breakeven right away (set when TP1 of a scaled exit fills)


# A breakout is traded only while it happens: an engine off, paused or without prices for longer than this around the
# release has missed it, and entering then would chase a move already made (as engine/internal/engine/event.go)
BREAKOUT_GAP_S = 60
SPREAD_WAIT_S = 10  # with a widest spread set, how long an event trade's entry waits for it to narrow


class Engine:
    def __init__(self, api, feed, calendar, risk, data_dir=None, name="", book=None):
        self.api, self.feed, self.calendar, self.risk = api, feed, calendar, risk
        self.book = book  # feed.BookWatch: the order book's best prices, for the fast engine
        self.fast = bool(config.ENGINE_FAST and book)
        self._wake = None  # asyncio.Event, set by a new best price of a watched market
        self._dirty = set()
        # the deck's rules in data/; a visitor's (public site) in their own folder
        self.rules_file = (data_dir / "rules.json") if data_dir else RULES_FILE
        self.state_file = (data_dir / "state.json") if data_dir else STATE_FILE
        self.name = name  # in the server log: whose engine it is
        self.rules = {}
        self.armed = False
        self.account = None
        self.logs = deque(maxlen=300)
        self.log_seq = 0
        self._liq_said = {}  # managed stops past the liquidation: rule id -> the entry price already warned about
        self._ev_seen = {}  # event breakouts: rule id -> when it last looked at the price (not kept across restarts)
        self._atr_cache = {}  # market_id -> (fetched_at, atr)
        self._load()

    # ---------- persistence ----------
    def _load(self):
        if self.rules_file.exists():
            self.rules = {r["id"]: r for r in json.loads(self.rules_file.read_text())}
        if self.state_file.exists():
            self.armed = json.loads(self.state_file.read_text()).get("armed", False)

    def save(self):
        self.rules_file.write_text(json.dumps(list(self.rules.values()), indent=1))
        self.state_file.write_text(json.dumps({"armed": self.armed}))

    def note(self, msg, level="info", rule=None):
        if rule is not None:
            rule["note"] = msg
        self.log_seq += 1
        self.logs.append({"seq": self.log_seq, "ts": time.time(), "level": level, "msg": msg})
        getattr(log, "warning" if level == "error" else level)(f"{self.name}{msg}")

    async def market_order(self, market_id, size, ref, reduce_only=False):
        """One market order with this engine's key, for the site: a visitor's pair leg closed on its ratio SL/TP."""
        await self.api.market_order(market_id, size, ref, reduce_only=reduce_only)

    # ---------- public API used by main.py ----------
    def set_armed(self, armed):
        self.armed = bool(armed)
        self.save()
        self.note("automations ARMED" if armed else "automations DISARMED (kill switch)", "warning")

    def add_rule(self, rule):
        rule = dict(rule)
        rule["id"] = uuid.uuid4().hex[:8]
        rule.setdefault("enabled", True)
        rule["created"] = time.time()
        rule["state"] = {}
        if rule["type"] == "event_trade":
            ev = self.calendar.get(rule["event_id"])
            if not ev:
                raise ValueError("unknown event")
            rule["event_title"] = f"{ev['country']} {ev['title']}"
            rule["event_ts"] = ev["ts"]
            rule["status"] = "waiting"
        elif rule["type"] not in ("managed_stop", "exit_plan", *WORKING_KINDS):
            raise ValueError("unknown rule type")
        if int(rule["market_id"]) not in self.api.markets:
            raise ValueError("unknown market")
        rule["market_id"] = int(rule["market_id"])
        self.rules[rule["id"]] = rule
        self.save()
        self.note(f"rule {rule['id']} added: {self.describe(rule)}")
        return rule

    def update_rule(self, rule_id, patch):
        r = self.rules[rule_id]
        for k, v in patch.items():
            if k not in ("id", "type", "state", "created"):
                r[k] = v
        self.save()
        return r

    def delete_rule(self, rule_id):
        self.rules.pop(rule_id, None)
        self.save()

    # ---------- one managed stop per market, set from the ticket or the position row ----------
    def market_stop(self, market_id):
        return next((r for r in self.rules.values() if r["type"] == "managed_stop" and r["market_id"] == market_id), None)

    def set_market_stop(self, market_id, fields):
        """Replace the market's managed stops with these settings (None removes them). The tracking
        state and the stop order already on Lighter carry over, so the order is modified, not doubled."""
        old = [r for r in self.rules.values() if r["type"] == "managed_stop" and r["market_id"] == market_id]
        state = next((dict(r["state"]) for r in old if r.get("state", {}).get("coi")), {})
        if fields is not None and any(r.get("be_now") for r in old):
            fields = {**fields, "be_now": True}  # a breakeven already reached by TP1 stays when the trailing changes
        for r in old:
            self.rules.pop(r["id"], None)
        if fields is None:
            self.save()
            if old:
                self.note(f"{self.api.markets[market_id].symbol} managed stop removed (the stop already placed stays on Lighter)")
            return None
        rule = self.add_rule({"type": "managed_stop", "market_id": market_id, "auto_remove": True,
                              **{k: v for k, v in fields.items() if k in STOP_FIELDS and v}})
        if state:
            state["stop"] = None  # new settings: recompute the level, keep modifying the same order
            rule["state"] = state
            self.save()
        return rule

    def market_stops(self):
        """Managed stop per market for the UI: settings plus the level currently on Lighter."""
        return {r["market_id"]: {"id": r["id"], "enabled": r.get("enabled", True), "stop": r["state"].get("stop"),
                                 "best": r["state"].get("best"), "coi": r["state"].get("coi"), "note": r.get("note"),
                                 **{k: r[k] for k in STOP_FIELDS if r.get(k)}}
                for r in self.rules.values() if r["type"] == "managed_stop"}

    def describe(self, r):
        sym = self.api.markets[r["market_id"]].symbol
        if r["type"] in WORKING_KINDS:
            side = "buy" if r["side"] > 0 else "sell"
            done = f" ({r['state'].get('filled', 0):g} filled)" if r["state"].get("filled") else ""
            if r["type"] == "iceberg":
                return f"{sym} iceberg {side} {r['qty']:g} @ {r['price']:g}, {r['slice_pct']:g}% at a time{done}"
            return f"{sym} chase {side} {r['qty']:g}" + (f" up to {r['cap']:g}" if r.get("cap") else "") + done
        if r["type"] == "managed_stop":
            parts = []
            if r.get("initial_stop_pct"):
                parts.append(f"SL {r['initial_stop_pct']}%")
            if r.get("breakeven_at_pct"):
                parts.append(f"BE at PnL +{r['breakeven_at_pct']}%")
            if r.get("be_now"):
                parts.append("BE after TP1")
            trail = (f"{r['trail_pnl']:g}% PnL" if r.get("trail_pnl") else f"{r['trail_pct']}%" if r.get("trail_pct") else f"${r['trail_price']:g}" if r.get("trail_price")
                     else f"{r['trail_atr']:g}x ATR" if r.get("trail_atr") else None)
            if trail:
                parts.append(f"trail {trail} from PnL +{r.get('trail_activate_pct', 0)}%")
            return f"{sym} managed stop: " + ", ".join(parts or ["(empty)"])
        if r["type"] == "exit_plan":
            return (f"{sym} scaled exits: " + ", ".join(f"TP{i + 1} {l['qty']:g} @ {l['price']:g}" for i, l in enumerate(r["levels"]))
                    + (", BE after TP1" if r.get("be_after_tp1") else ""))
        return f"{sym} {r['mode']} on {r['event_title']} ${r['size_usd']}"

    # ---------- main loop ----------
    async def run(self):
        if self.fast:
            return await self.run_fast()
        while True:
            try:
                await self.tick()
            except Exception as e:
                self.note(f"engine tick error: {e}", "error")
            for _ in range(TICK_SECONDS):  # the orders being worked follow the market more closely than the rest
                await asyncio.sleep(1)
                await self.work()

    async def tick(self):
        if self.api.account_index is not None:
            try:
                self.account = await self.api.account()
            except Exception as e:
                self.note(f"account fetch failed: {e}", "error")
                return
        if not self.armed or not self.api.signer:
            return
        changed = False
        for r in list(self.rules.values()):
            if not r.get("enabled") or r["type"] in WORKING_KINDS:
                continue
            try:
                if r["type"] == "managed_stop":
                    changed |= await self._managed_stop(r)
                elif r["type"] == "exit_plan":
                    changed |= await self._exit_plan(r)
                else:
                    changed |= await self._event_trade(r)
            except Exception as e:
                self.note(f"rule {r['id']}: {e}", "error", r)
                changed = True
        if changed:
            self.save()

    # ---------- fast loop: woken by the order book ----------
    # The rules that follow the price (managed stops, breakouts, chase) run on every change of their market's
    # best bid or ask; the rest keeps its clock: the account and every rule each TICK_SECONDS, worked orders'
    # checks each second. One pass at a time, so a new price waits for the orders of the last one.
    async def run_fast(self):
        self._wake = asyncio.Event()
        self.book.listen(self._on_quote)
        last_tick = last_work = 0.0
        try:
            while True:
                try:
                    await asyncio.wait_for(self._wake.wait(), FAST_IDLE)
                except asyncio.TimeoutError:
                    pass
                self._wake.clear()
                dirty, self._dirty = self._dirty, set()
                now = time.time()
                try:
                    if now - last_tick >= TICK_SECONDS:
                        last_tick = now
                        await self.tick()
                    elif self.armed and self.api.signer:
                        await self.react(dirty, now)
                    if now - last_work >= 1 or dirty & self._worked_markets():
                        last_work = now
                        await self.work()
                except Exception as e:
                    self.note(f"engine error: {e}", "error")
                self.book.want(id(self), self._watched())
        finally:
            self.book.unlisten(self._on_quote)
            self.book.want(id(self), ())

    def _on_quote(self, market_id):
        if self._wake is not None and market_id in self.book._wants.get(id(self), ()):
            self._dirty.add(market_id)
            self._wake.set()

    def _worked_markets(self):
        return {r["market_id"] for r in self.rules.values() if r["type"] == "chase" and r.get("enabled")}

    def _watched(self):
        """The markets whose order book this engine follows: those of the rules that act on the price."""
        if not self.armed or not self.api.signer:
            return set()
        now, out = time.time(), set()
        for r in self.rules.values():
            if not r.get("enabled"):
                continue
            if r["type"] in ("managed_stop", "chase"):
                out.add(r["market_id"])
            elif r["type"] == "event_trade" and (r.get("status") == "window" or (r.get("status") == "waiting" and now >= r["event_ts"] - 120)):
                out.add(r["market_id"])
        return out

    async def react(self, dirty, now):
        """Between two ticks: the rules of the markets whose price just moved, and event trades at their time."""
        changed = False
        for r in list(self.rules.values()):
            if not r.get("enabled"):
                continue
            try:
                if r["type"] == "managed_stop" and r["market_id"] in dirty:
                    changed |= await self._managed_stop(r)
                elif r["type"] == "event_trade" and r.get("status") in ("waiting", "window") and now >= r["event_ts"]:
                    changed |= await self._event_trade(r)
            except Exception as e:
                self.note(f"rule {r['id']}: {e}", "error", r)
                changed = True
        if changed:
            self.save()

    def _price(self, market_id):
        """The price the rules follow: the order book's mid while it is fresh and tight (fast engine), the mark otherwise."""
        if self.fast:
            q = self.book.quote(market_id)
            if q and 0 < q[0] < q[1] and (q[1] - q[0]) / q[1] < FAST_MAX_SPREAD:
                return (q[0] + q[1]) / 2
        return self.feed.mark(market_id)

    def _best(self, market_id, side):
        """Best bid (side > 0) or ask: the order book's when fresh (fast engine), the price feed's otherwise."""
        if self.fast:
            q = self.book.quote(market_id)
            if q:
                return q[0] if side > 0 else q[1]
        return (self.feed.stats.get(market_id) or {}).get("bid" if side > 0 else "ask")

    def _index_ref(self, market_id):
        """The price worked orders are bounded by: the index, or the mark when Lighter gives no index."""
        s = self.feed.stats.get(market_id) or {}
        return s.get("index") or s.get("mark") or 0

    def _index_cap(self, market_id, side, price):
        """price held within INDEX_BOUND of the index on the side that costs the user; None without an index."""
        ref = self._index_ref(market_id)
        if not ref:
            return None
        return min(price, ref * (1 + INDEX_BOUND)) if side > 0 else max(price, ref * (1 - INDEX_BOUND))

    def _price_guard(self, market_id, side, price):
        """Refuses a worked order priced more than PRICE_GUARD past the index: the caps keep it far inside that."""
        ref = self._index_ref(market_id)
        if not ref:
            raise ValueError("no index price to check the order against")
        if (side > 0 and price > ref * (1 + PRICE_GUARD)) or (side < 0 and price < ref * (1 - PRICE_GUARD)):
            raise ValueError(f"price {price:g} is more than 10% from the index {ref:g}: order not sent")

    def _position(self, market_id):
        for p in (self.account or {}).get("positions", []):
            if p["market_id"] == market_id:
                return p
        return None

    # ---------- managed stop ----------
    async def _atr(self, market_id):
        at, value = self._atr_cache.get(market_id, (0, None))
        if time.time() - at < ATR_TTL and value:
            return value
        bars = (await self.api.candles(market_id, ATR_TF, ATR_LEN + 2))[-(ATR_LEN + 1):]
        ranges = [max(b["high"], a["close"]) - min(b["low"], a["close"]) for a, b in zip(bars, bars[1:])]
        if not ranges:
            raise RuntimeError("no candles for ATR")
        value = sum(ranges) / len(ranges)
        self._atr_cache[market_id] = (time.time(), value)
        return value

    async def _trail_distance(self, r, best, leverage=1):
        """Price distance the trailing stop keeps from the best price: a PnL % (on margin), a price %,
        a fixed amount or N x ATR."""
        if r.get("trail_pnl"):
            return best * r["trail_pnl"] / 100 / (leverage or 1)
        if r.get("trail_pct"):
            return best * r["trail_pct"] / 100
        if r.get("trail_price"):
            return r["trail_price"]
        if r.get("trail_atr"):
            return r["trail_atr"] * await self._atr(r["market_id"])
        return None

    async def _managed_stop(self, r):
        st = r["state"]
        mid = r["market_id"]
        pos = self._position(mid)
        mark = self._price(mid)
        if pos and not mark:
            return False  # no price yet (a restart, the feed down): the position is still there, so is its stop
        if not pos:
            if st.get("size"):
                self.note(f"{self.describe(r)}: position closed", rule=r)
                r["state"] = {}
                if r.get("auto_remove"):
                    self.rules.pop(r["id"], None)
                return True
            return False

        side = 1 if pos["size"] > 0 else -1
        entry = pos["entry"]
        if st.get("side") != side or st.get("entry") != entry:
            # new position (or flipped): restart tracking, keep the old order to be re-used/modified
            st.update({"side": side, "entry": entry, "best": mark, "stop": None})
        st["best"] = max(st["best"], mark) if side > 0 else min(st["best"], mark)
        # activation and breakeven are PnL % on margin, as the positions table shows it: price move x leverage
        best_profit = (st["best"] - entry) / entry * 100 * side * (pos.get("leverage") or 1)

        candidates = []
        if r.get("initial_stop_pct"):
            candidates.append(entry * (1 - side * r["initial_stop_pct"] / 100))
        if r.get("be_now") or (r.get("breakeven_at_pct") and best_profit >= r["breakeven_at_pct"]):
            candidates.append(entry * (1 + side * r.get("breakeven_offset_pct", 0.05) / 100))
        if best_profit >= r.get("trail_activate_pct", 0):
            dist = await self._trail_distance(r, st["best"], pos.get("leverage") or 1)
            if dist:
                candidates.append(st["best"] - side * dist)
        if not candidates:
            return False
        desired = max(candidates) if side > 0 else min(candidates)
        if st.get("stop") is not None:  # never loosen
            desired = max(desired, st["stop"]) if side > 0 else min(desired, st["stop"])
        desired = self.api.markets[mid].round_price(desired)
        # placed all the same: without it there would be no stop at all, and it tightens as the price moves
        if self._liq_said.get(r["id"]) != entry and past_liquidation(side, desired, pos.get("liq")):
            self._liq_said[r["id"]] = entry
            self.note(f"{self.describe(r)}: stop {desired:g} is past the liquidation price ({pos['liq']:g}), the position would be liquidated first", "warning", r)

        size_changed = st.get("size") != pos["size"]
        moved = st.get("stop") is None or abs(desired - st["stop"]) / st["stop"] * 100 >= MIN_STOP_STEP_PCT
        due_check = time.time() - st.get("checked", 0) > VERIFY_EVERY
        if not (size_changed or moved or due_check):
            return False

        if self.fast and moved and not size_changed and not due_check and st.get("oi") and st.get("stop") is not None:
            # the order is known and was checked lately: move it straight away, at most once a second
            if time.time() - st.get("sent", 0) < FAST_MODIFY_EVERY:
                return False
            try:
                await self.api.modify_stop(mid, st["oi"], pos["size"], desired)
            except Exception:
                st["oi"] = None  # gone or changed on Lighter: the next pass looks it up
                raise
            st["sent"] = time.time()
            self.note(f"{self.api.markets[mid].symbol} stop -> {desired} (best {st['best']})", rule=r)
            st["stop"] = desired
            return True

        order = None
        if st.get("coi"):
            orders = await self.api.active_orders(mid)
            order = next((o for o in orders if o["client_order_index"] == st["coi"]), None)
        st["checked"] = time.time()

        if order and not size_changed:
            st["oi"] = order["order_index"]
            if moved:
                await self.api.modify_stop(mid, order["order_index"], pos["size"], desired)
                st["sent"] = time.time()
                self.note(f"{self.api.markets[mid].symbol} stop -> {desired} (best {st['best']})", rule=r)
        else:
            if order:
                await self.api.cancel_order(mid, order["order_index"])
            st["coi"] = await self.api.stop_order(mid, pos["size"], desired, "sl")
            st["oi"], st["sent"] = None, time.time()  # its order index comes from the next look-up
            self.note(f"{self.api.markets[mid].symbol} stop placed @ {desired} for {pos['size']}", rule=r)
        st["stop"] = desired
        st["size"] = pos["size"]
        return True

    # ---------- scaled exits: TP1, TP2... each a reduce-only order for part of the position ----------
    def set_exit_plan(self, market_id, levels, be_after_tp1, before=0.0, size=0.0):
        """One plan per market. levels: [{price, qty}]; before: signed position when the order was sent;
        size: the order's signed size. The TP orders go out once the order has filled."""
        for r in [r for r in self.rules.values() if r["type"] == "exit_plan" and r["market_id"] == market_id]:
            self.rules.pop(r["id"], None)
        if not levels:
            self.save()
            return None
        rule = self.add_rule({"type": "exit_plan", "market_id": market_id, "levels": [dict(l) for l in levels],
                              "be_after_tp1": bool(be_after_tp1), "before": before, "size": size})
        return rule

    def exit_plans(self):
        """Scaled exits per market for the UI: each level and whether it has filled."""
        return {r["market_id"]: {"levels": [{"price": l["price"], "qty": l["qty"], "done": bool(l.get("done"))} for l in r["levels"]],
                                 "be_after_tp1": r.get("be_after_tp1", False), "placed": bool(r["state"].get("placed"))}
                for r in self.rules.values() if r["type"] == "exit_plan"}

    async def place_exits(self, r, pos_size):
        """Send the take-profit order of every level not placed yet; pos_size is the signed position."""
        mid, sign = r["market_id"], (1 if pos_size > 0 else -1)
        sym = self.api.markets[mid].symbol
        for i, l in enumerate(r["levels"]):
            if l.get("coi"):
                continue
            l["coi"] = await self.api.stop_order(mid, sign * l["qty"], l["price"], "tp")
            self.note(f"{sym} TP{i + 1} placed @ {l['price']:g} for {l['qty']:g}", rule=r)
        if not r["state"].get("placed"):
            r["state"].update({"placed": True, "side": sign, "start": abs(pos_size), "size": abs(pos_size), "checked": time.time()})

    def _breakeven_now(self, market_id):
        r = self.market_stop(market_id)
        if r:
            r["be_now"] = True
            r["state"]["checked"] = 0
        else:
            self.add_rule({"type": "managed_stop", "market_id": market_id, "auto_remove": True, "be_now": True})
        self.note(f"{self.api.markets[market_id].symbol} TP1 filled: stop to breakeven", "warning")

    async def _exit_plan(self, r):
        st, mid = r["state"], r["market_id"]
        pos = self._position(mid)
        now = time.time()
        if not st.get("placed"):
            # waiting for the entry to fill (a limit): the position has to grow by the whole order
            held = pos["size"] if pos else 0.0
            if r.get("size") and (held - r.get("before", 0)) * (1 if r["size"] > 0 else -1) >= abs(r["size"]) * 0.999:
                await self.place_exits(r, held)
                return True
            if now - st.get("checked", 0) < VERIFY_EVERY:
                return False
            st["checked"] = now
            side_ask = r.get("size", 0) < 0
            if not any(not o["reduce_only"] and o["is_ask"] == side_ask for o in await self.api.active_orders(mid)):
                self.note(f"{self.describe(r)}: the entry order is gone, plan removed", rule=r)
                self.rules.pop(r["id"], None)
                return True
            return False

        if not pos or (1 if pos["size"] > 0 else -1) != st["side"]:
            # position closed or flipped: the take-profits left over go with it
            for l in r["levels"]:
                if l.get("coi") and not l.get("done"):
                    try:
                        order = next((o for o in await self.api.active_orders(mid) if o["client_order_index"] == l["coi"]), None)
                        if order:
                            await self.api.cancel_order(mid, order["order_index"])
                    except Exception as e:
                        log.info("exit plan: TP not cancelled: %s", e)
            self.note(f"{self.describe(r)}: position closed", rule=r)
            self.rules.pop(r["id"], None)
            return True

        if any(not l.get("coi") for l in r["levels"]):  # a take-profit that failed to go out at entry
            await self.place_exits(r, pos["size"])
            return True
        size = abs(pos["size"])
        if size == st.get("size") and now - st.get("checked", 0) < VERIFY_EVERY:
            return False
        st["size"], st["checked"] = size, now
        active = {o["client_order_index"] for o in await self.api.active_orders(mid)}
        changed = False
        for l in r["levels"]:
            if l.get("done") or l["coi"] in active:
                continue
            l["done"] = True  # gone: filled if the position shrank, cancelled by hand otherwise
            l["filled"] = size < st["start"] - 1e-12
            changed = True
        first = r["levels"][0]
        if r.get("be_after_tp1") and first.get("filled") and not st.get("be_done"):
            st["be_done"] = True
            self._breakeven_now(mid)
            changed = True
        return changed

    # ---------- orders worked on the book: chase and iceberg ----------
    # One limit order at a time. When it leaves the book Lighter says how it ended, and only that decides what
    # comes next: never another order on a guess, so the total can't be sent twice. Cancelling the order by hand
    # ends the rule. With Auto off they wait, and the order on the book stays where it is.
    def start_working(self, kind, market_id, side, qty, **fields):
        if kind == "twap":  # only the Go engine works a TWAP
            raise ValueError(tr("Il TWAP con stile richiede il motore Go: usa lo stile Lighter", "A styled TWAP needs the Go engine: use the Lighter style"))
        if not self.armed:
            raise ValueError(tr("Chase e Iceberg lavorano con Auto: attivalo prima di inviarli", "Chase and Iceberg work through Auto: turn it on first"))
        rule = self.add_rule({"type": kind, "market_id": market_id, "side": side, "qty": qty, **fields})
        rule["state"]["filled"] = 0.0
        self.save()
        return rule

    def working(self):
        """For the UI: the order on the book of each worked rule, by its client order index."""
        return {str(r["state"]["coi"]): {"kind": r["type"], "qty": r["qty"], "filled": r["state"].get("filled", 0.0), "rule": r["id"]}
                for r in self.rules.values() if r["type"] in WORKING_KINDS and r["state"].get("coi")}

    async def work(self):
        if not self.armed or not self.api.signer:
            return
        changed = False
        for r in list(self.rules.values()):
            if r["type"] not in WORKING_KINDS or not r.get("enabled"):
                continue
            try:
                changed |= await (self._chase(r) if r["type"] == "chase" else self._iceberg(r))
                r["state"].pop("errors", None)
            except Exception as e:
                st = r["state"]
                st["errors"] = st.get("errors", 0) + 1
                changed = True
                if st["errors"] == 1:
                    self.note(f"{self.describe(r)}: {e}", "error", r)
                if st["errors"] >= 5:
                    self._end_working(r, f"stopped after repeated errors: {e}", "error")
        if changed:
            self.save()

    def book_fresh(self, market_id):
        return bool(self.fast and self.book.quote(market_id))

    def _end_working(self, r, why, level="warning"):
        self.note(f"{self.describe(r)}: {why}", level)
        self.rules.pop(r["id"], None)

    def _left(self, r):
        return round(r["qty"] - r["state"].get("filled", 0.0), self.api.markets[r["market_id"]].size_decimals)

    async def _send_working(self, r, qty, price, post_only):
        self._price_guard(r["market_id"], r["side"], price)
        st, coi = r["state"], self.api._coi()
        # kept before sending: if the answer is lost, the order is looked for instead of sent again
        st.update(coi=coi, order_index=None, price=price, remaining=qty, done=0.0, checked=time.time(), missing=0)
        self.save()
        await self.api.limit_order(r["market_id"], r["side"] * qty, price, reduce_only=r.get("reduce_only", False), post_only=post_only, coi=coi)

    async def _read_working(self, r):
        """(order on the book, how it ended): one of them, or neither while Lighter hasn't listed it."""
        st, mid = r["state"], r["market_id"]
        st["checked"] = time.time()
        act = next((o for o in await self.api.active_orders(mid) if o["client_order_index"] == st["coi"]), None)
        if act:
            st.update(order_index=act["order_index"], remaining=act["remaining"], done=act.get("filled", 0.0), price=act["price"], missing=0)
            return act, None
        out = await self.api.order_outcome(mid, st["coi"])
        if out:
            st["filled"] = round(st.get("filled", 0.0) + out["filled"], self.api.markets[mid].size_decimals)
            st.update(coi=None, order_index=None, missing=0)
            return None, out
        st["missing"] = st.get("missing", 0) + 1
        if st["missing"] >= MISSING_LIMIT:
            self._end_working(r, "its order isn't on Lighter's lists, stopped: check the open orders", "error")
        return None, None

    async def _chase(self, r):
        st, mid, side = r["state"], r["market_id"], r["side"]
        m, now = self.api.markets[mid], time.time()
        best = self._best(mid, side)
        if not best or (not self.book_fresh(mid) and now - self.feed.updated_at > 15):
            return False
        cap = r.get("cap")
        target = self._index_cap(mid, side, (min(best, cap) if side > 0 else max(best, cap)) if cap else best)
        if target is None:
            return False
        target = m.round_price(target)
        if not st.get("coi"):
            left = self._left(r)
            if left <= 0:
                self._end_working(r, "filled")
                return True
            await self._send_working(r, left, target, True)
            self.note(f"{self.describe(r)}: at {target:g}", rule=r)
            return True
        expired = r.get("until") and now >= r["until"]
        if st.get("order_index") is None or expired or now - st.get("checked", 0) >= WORKING_CHECK:
            act, out = await self._read_working(r)
            if out:
                left = self._left(r)
                if left <= 0 or out["status"] == "filled":
                    self._end_working(r, "filled")
                elif st.get("expiring"):
                    if r.get("then_market") and left > 0:
                        ref = self._index_cap(mid, side, (self.feed.stats.get(mid) or {}).get("ask" if side > 0 else "bid") or best)
                        if ref is None:
                            self._end_working(r, f"time up: {left:g} not sent at market, no index price")
                            return True
                        await self.api.market_order(mid, side * left, ref, reduce_only=r.get("reduce_only", False))
                        self._end_working(r, f"time up: {left:g} sent at market")
                    else:
                        self._end_working(r, f"time up: {left:g} not filled")
                elif out["status"] != "canceled-post-only":  # the price moved under it: it goes again, otherwise it's over
                    self._end_working(r, f"order {out['status']}, {left:g} not filled")
                return True
            if not act:
                return r["id"] not in self.rules
        if expired and not st.get("expiring"):
            st["expiring"] = True
            st["checked"] = 0
            await self.api.cancel_order(mid, st["order_index"])
            return True
        if not st.get("expiring") and target != st["price"] and now - st.get("moved", 0) >= (FAST_MODIFY_EVERY if self.fast else 2):
            self._price_guard(mid, side, target)
            st["moved"] = now
            # the whole order: Lighter keeps what already filled
            await self.api.modify_order(mid, st["order_index"], st.get("done", 0.0) + st["remaining"], target)
            st["price"] = target
            return True
        return False

    async def _iceberg(self, r):
        st, mid = r["state"], r["market_id"]
        m, now = self.api.markets[mid], time.time()
        if not st.get("coi"):
            left = self._left(r)
            if left <= 0:
                self._end_working(r, "filled")
                return True
            if now < st.get("retry", 0):
                return False
            price = self._index_cap(mid, r["side"], r["price"])
            if price is None:
                return False
            price = m.round_price(price)
            least = max(m.min_base, m.min_quote / price)
            # each slice a little different, so the book doesn't show the same size over and over
            qty = round(r["qty"] * r["slice_pct"] / 100 * random.uniform(0.8, 1.2), m.size_decimals)
            qty = max(qty, round(least + 10 ** -m.size_decimals, m.size_decimals))
            if left - qty < least:
                qty = left
            await self._send_working(r, qty, price, bool(r.get("post_only")))
            st["slices"] = st.get("slices", 0) + 1
            self.note(f"{self.describe(r)}: slice {st['slices']}, {qty:g}", rule=r)
            return True
        if now - st.get("checked", 0) < WORKING_CHECK:
            return False
        act, out = await self._read_working(r)
        if not out:
            return bool(not act and r["id"] not in self.rules)
        if out["status"] == "canceled-post-only":
            st["retry"] = now + 5  # it would have crossed: it tries again when the price has moved
        elif out["status"] != "filled":
            self._end_working(r, f"order {out['status']}, {self._left(r):g} not sent")
        elif self._left(r) <= 0:
            self._end_working(r, "filled")
        return True

    # ---------- event trade ----------
    async def _event_trade(self, r):
        if r["status"] not in ("waiting", "window"):
            return False
        now = time.time()
        ts = r["event_ts"]
        mid = r["market_id"]
        m = self.api.markets[mid]
        mark = self._price(mid)

        if r["mode"] in ("long", "short"):
            if now < ts + r.get("delay_s", 0):
                return False
            if now > ts + r.get("delay_s", 0) + 120:
                r["status"] = "expired"
                self.note(f"{self.describe(r)}: missed entry window", "warning", r)
                return True
            return await self._enter(r, 1 if r["mode"] == "long" else -1, mark)

        # breakout: range of the last N minutes before the event, then wait for a break
        if now < ts:
            return False
        st = r["state"]
        if "high" not in st:
            if now > ts + BREAKOUT_GAP_S:
                r["status"] = "expired"
                self.note(f"{self.describe(r)}: missed the release, expired", "warning", r)
                return True
            minutes = int(r.get("range_minutes", 15))
            candles = await self.api.candles(mid, "1m", minutes + 5)
            pre = [c for c in candles if ts - minutes * 60 <= c["time"] < ts]
            if not pre:
                raise RuntimeError("no candles for pre-event range")
            st["high"] = max(c["high"] for c in pre)
            st["low"] = min(c["low"] for c in pre)
            r["status"] = "window"
            self._ev_seen[r["id"]] = now
            self.note(f"{m.symbol} pre-event range {st['low']} - {st['high']}", rule=r)
            return True
        if now > ts + r.get("window_minutes", 30) * 60:
            r["status"] = "expired"
            self.note(f"{self.describe(r)}: no breakout, expired", rule=r)
            return True
        if not mark:
            return False
        watched = now - self._ev_seen.get(r["id"], 0) <= BREAKOUT_GAP_S
        self._ev_seen[r["id"]] = now
        buf = r.get("buffer_pct", 0.05) / 100
        side = 1 if mark > st["high"] * (1 + buf) else -1 if mark < st["low"] * (1 - buf) else 0
        if not side:
            st.pop("wide_at", None)  # back inside while waiting for the spread: the next break gets its own wait
            return False
        if not watched:  # already outside at the first look after a gap: it broke out meanwhile
            r["status"] = "expired"
            self.note(f"{self.describe(r)}: broke out while the engine wasn't watching, expired", "warning", r)
            return True
        return await self._enter(r, side, mark)

    def _wait_spread(self, r):
        """Holds an entry back while the spread is wider than the rule allows: None to go, else whether the rule changed."""
        most, st, now = r.get("max_spread_pct") or 0, r["state"], time.time()
        if most <= 0:
            return None
        if st.get("wide_at") and now - st["wide_at"] > SPREAD_WAIT_S:
            r["status"] = "expired"
            self.note(f"{self.describe(r)}: the spread stayed over {most:g}% for {SPREAD_WAIT_S} s, not entered", "warning", r)
            return True
        bid, ask = self._best(r["market_id"], 1), self._best(r["market_id"], -1)
        pct = (ask - bid) / ((ask + bid) / 2) * 100 if bid and ask else None
        if pct is not None and pct <= most:
            return None
        if st.get("wide_at"):
            return False
        st["wide_at"] = now
        what = "no bid or ask" if pct is None else f"spread {pct:.2f}%, over {most:g}%"
        self.note(f"{self.describe(r)}: {what}, waiting up to {SPREAD_WAIT_S} s", rule=r)
        return True

    async def _enter(self, r, side, mark):
        mid = r["market_id"]
        m = self.api.markets[mid]
        if self._position(mid):
            r["status"] = "skipped"
            self.note(f"{self.describe(r)}: position already open, skipped", "warning", r)
            return True
        held_back = self._wait_spread(r)
        if held_back is not None:
            return held_back
        try:
            ref = self.risk.quote(mid, side)
            size = round(r["size_usd"] / ref, m.size_decimals)
            sl = m.round_price(ref * (1 - side * r["stop_pct"] / 100)) if r.get("stop_pct") else None
            tp = m.round_price(ref * (1 + side * r["tp_pct"] / 100)) if r.get("tp_pct") else None
            await self.risk.review(self.account, mid, side, size, ref, sl, tp)
        except ValueError as e:  # risk.Blocked: refused by the risk guard, never retried
            r["status"] = "blocked"
            self.note(f"{self.describe(r)}: blocked by risk check: {e}", "error", r)
            return True
        r["status"] = "done"  # set before sending: never fire twice
        self.save()
        slip = self.risk.limits["slippage_bps_cap"] / 10000
        worst = m.round_price(ref * (1 + side * slip))
        await self.api.entry(mid, size * side, "market", worst, sl, tp, slippage_pct=slip * 100)
        self.note(f"{m.symbol} {'LONG' if side > 0 else 'SHORT'} {size} @ ~{ref} ({r['event_title']})"
                  + (f" SL {sl}" if sl else "") + (f" TP {tp}" if tp else ""), "warning", r)

        # the native SL protects the position; trailing / breakeven tighten it from here
        if r.get("trail_pct") or r.get("breakeven_at_pct"):
            self.add_rule({
                "type": "managed_stop", "market_id": mid, "auto_remove": True,
                "trail_pct": r.get("trail_pct"), "trail_activate_pct": r.get("trail_activate_pct", 0),
                "breakeven_at_pct": r.get("breakeven_at_pct"),
            })
        return True
