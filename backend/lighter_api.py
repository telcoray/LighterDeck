"""Thin layer over Lighter: public REST, authenticated reads and signed orders.

Prices and sizes travel as floats inside the deck and are scaled to Lighter's
integers here only (size * 10^size_decimals, price * 10^price_decimals).

Markets can have a `multiplier`: values on the wire are "real" units, what people
see are "display" units (display size = real size x multiplier, display price =
real price / multiplier). Everything above this module works in display units;
conversion happens here, as in Lighter's own frontend (lighter-ts, utils/multiplier.ts).
Today every perp has multiplier 1, so both are the same number.
"""
import asyncio
import collections
import logging
import math
import time
from dataclasses import dataclass

import aiohttp

import candles as candles_mod
import config

log = logging.getLogger("lighter")

QUOTE_BATCH_SIZE = 15


@dataclass(frozen=True)
class PlaceQuote:
    market_id: int
    client_order_index: int
    size: float  # positive for buys, negative for sells
    price: float
    order_expiry: int | None = None


@dataclass(frozen=True)
class ModifyQuote:
    market_id: int
    order_index: int
    size: float
    price: float


@dataclass(frozen=True)
class CancelQuote:
    market_id: int
    order_index: int


class QuoteBatchOutcomeUnknown(RuntimeError):
    """Reconcile the signed transactions and live orders before submitting again."""

    def __init__(self, tx_hashes):
        super().__init__("quote batch outcome unknown")
        self.tx_hashes = tuple(tx_hashes)


def _fee_rate(tick):
    """A fill's fee rate from its tick (millionths: 280 is 0.028%); 0 when missing or out of any sensible range."""
    try:
        r = float(tick or 0) / 1e6
    except (TypeError, ValueError):
        return 0.0
    return r if 0 <= r < 0.01 else 0.0


def realized_pnl(fills, positions):
    """(realized PnL, size closed) of each fill: the PnL in USD, before fees and funding, None for fills that only
    open or add; the size is the part of the fill that closed a position (a flip closes less than its size).

    Lighter's fills stopped carrying their PnL, but each still has the position size and entry
    value (avg entry x size) just before it. The size has no sign, so the direction is found by
    walking back from the current positions: newest fill first, position before = after - side x size.
    `fills` are newest first in real units; `positions` maps market id -> signed real size now."""
    after = dict(positions)
    out = []
    for f in fills:
        side, size, before = f["side"], f["size"], f["before"]
        signed = after.get(f["market_id"], 0.0) - side * size
        if abs(abs(signed) - before) > max(1e-9, before * 1e-6):  # chain broken (page edge, fill racing the account)
            signed = math.copysign(before, signed or -side)
        after[f["market_id"]] = signed
        if f["self_trade"] or before <= 0 or signed * side > 0:  # opens or adds to the position
            out.append((None, 0.0))
            continue
        closed = min(size, before)  # a flip closes the old position, the rest opens a new one
        entry = f["entry_quote"] / before
        out.append((round((1 if signed > 0 else -1) * closed * (f["price"] - entry), 6), closed))
    return out



def funding_row(f, m):
    """One funding payment as the tables show it: ms, side and size, the market's rate (% per hour, positive when
    longs pay, read from who paid so it doesn't hang on Lighter's sign convention) and the money (+ received)."""
    change, long = float(f["change"]), f.get("position_side") == "long"
    rate = abs(float(f.get("rate") or 0)) * 100  # Lighter sends a fraction here (checked on its testnet against a payment)
    return {
        "ts": int(f["timestamp"]) * 1000, "market_id": f["market_id"], "symbol": m.symbol if m else str(f["market_id"]),
        "side": "long" if long else "short", "size": abs(float(f.get("position_size") or 0)),
        "rate": rate if (change < 0) == long else -rate, "change": change,
    }

class Market:
    def __init__(self, d):
        self.id = d["market_id"]
        self.symbol = d["symbol"]
        self.multiplier = float(d.get("multiplier") or 1) or 1.0
        self.real_size_decimals = d["size_decimals"]
        self.real_price_decimals = d["price_decimals"]
        # display precision gains a digit when the multiplier shifts values (lighter-ts getDisplayDecimals)
        self.size_decimals = self.real_size_decimals + (1 if self.multiplier < 1 else 0)
        self.price_decimals = self.real_price_decimals + (1 if self.multiplier > 1 else 0)
        self.min_base = self.disp_size(float(d["min_base_amount"]))
        self.min_quote = float(d["min_quote_amount"])
        # margin fractions arrive in basis points (500 = 5%); fees as percent strings
        self.imf = float(d.get("default_initial_margin_fraction") or 0) / 10000
        self.mmf = float(d.get("maintenance_margin_fraction") or 0) / 10000
        self.taker_fee = float(d.get("taker_fee") or 0) / 100
        self.maker_fee = float(d.get("maker_fee") or 0) / 100
        self.last_price = float(d.get("last_trade_price") or 0)
        self.volume_usd = float(d.get("daily_quote_token_volume") or 0)
        imf_bps = float(d.get("default_initial_margin_fraction") or 0)  # basis points
        self.default_leverage = round(10000 / imf_bps, 1) if imf_bps else None
        min_imf = float(d.get("min_initial_margin_fraction") or 0)
        self.max_leverage = round(10000 / min_imf, 1) if min_imf else None
        self.created_at = int(d.get("created_at") or 0)
        self.name = self.symbol
        self.asset_type = "CRYPTO"
        self.categories = []
        self.logo = ""
        self.logo_ext = ""

    def apply_token(self, t):
        """Display metadata from Lighter's tokenlist (name, crypto/RWA, categories)."""
        self.name = t.get("name") or self.symbol
        self.asset_type = t.get("asset_type") or "CRYPTO"
        self.categories = t.get("categories") or []
        self.logo = t.get("logo") or ""
        self.logo_ext = t.get("logo_extension") or ""

    # ---- unit conversion: real (wire) <-> display ----
    def disp_price(self, real):
        return float(real) / self.multiplier

    def disp_size(self, real):
        return float(real) * self.multiplier

    def size_int(self, size):
        """Display size -> signed-less integer base amount for the signer."""
        return int(round(abs(size) / self.multiplier * 10 ** self.real_size_decimals))

    def price_int(self, price):
        """Display price -> integer price for the signer."""
        return int(round(price * self.multiplier * 10 ** self.real_price_decimals))

    def round_price(self, price):
        return round(price, self.price_decimals)

    def to_dict(self):
        return {
            "id": self.id,
            "symbol": self.symbol,
            "size_decimals": self.size_decimals,
            "price_decimals": self.price_decimals,
            "min_base": self.min_base,
            "min_quote": self.min_quote,
            "multiplier": self.multiplier,
            "imf": self.imf,
            "mmf": self.mmf,
            "taker_fee": self.taker_fee,
            "maker_fee": self.maker_fee,
            "volume_usd": self.volume_usd,
            "default_leverage": self.default_leverage,
            "max_leverage": self.max_leverage,
            "name": self.name,
            "asset_type": self.asset_type,
            "categories": self.categories,
            "has_logo": bool(self.logo),
            "created_at": self.created_at,
        }


class LighterAPI:
    def __init__(self):
        self.timings = collections.deque(maxlen=40)  # Lighter's answer times, in ms, for /api/latency
        self.http = None
        self.markets = {}  # market_id -> Market
        self.signer = None
        self._auth = (None, 0)  # (token, expires_at)
        self._fees = (None, 0)  # (the account's fee rates, fetched at)
        self._int_app, self._int_at, self._int_task = None, 0, None  # the partner approval (_attribution), read at, reading
        self._orders_today = (time.strftime("%Y-%m-%d"), 0)
        self._send_lock = asyncio.Lock()
        self._candle_cache = {}  # (market, timeframe, count) -> (fetched_at, bars)

    async def start(self):
        self.http = aiohttp.ClientSession(base_url=config.LIGHTER_URL, timeout=aiohttp.ClientTimeout(total=15))
        await self.load_markets()
        if config.TRADING_ENABLED:
            try:
                await self.connect(config.ACCOUNT_INDEX, config.API_KEY_INDEX, config.API_PRIVATE_KEY)
            except ValueError as e:
                if config.CREDENTIALS_SOURCE == "env":
                    raise RuntimeError(f"API key check failed: {e}")
                log.error("saved API key rejected, running read-only: %s", e)

    # the account this API trades for: the deck's own (config); a visitor's on the public site (UserAPI)
    @property
    def account_index(self):
        return config.ACCOUNT_INDEX

    @property
    def api_key_index(self):
        return config.API_KEY_INDEX

    @staticmethod
    async def make_signer(account_index, api_key_index, private_key):
        """A signer for this key, checked against the key registered on Lighter.
        Raises ValueError when Lighter does not accept it."""
        import lighter  # heavy import (signer .so), only when trading

        try:
            signer = lighter.SignerClient(url=config.LIGHTER_URL, account_index=account_index,
                                          api_private_keys={api_key_index: private_key})
        except Exception as e:
            raise ValueError(str(e))
        err = await asyncio.to_thread(signer.check_client)
        if err:
            await signer.close()
            raise ValueError(err)
        return signer

    async def connect(self, account_index, api_key_index, private_key):
        """Build a signer for this key and check it against the key registered on Lighter.
        Raises ValueError (and keeps the current signer) when Lighter does not accept it."""
        signer = await self.make_signer(account_index, api_key_index, private_key)
        await self.disconnect()
        self._fees = (None, 0)
        self.signer = signer
        config.ACCOUNT_INDEX, config.API_KEY_INDEX, config.API_PRIVATE_KEY = account_index, api_key_index, private_key
        log.info("trading enabled for account %s (api key %s)", account_index, api_key_index)

    async def disconnect(self):
        if self.signer:
            await self.signer.close()
        self.signer = None
        self._auth = (None, 0)
        self._int_app, self._int_at, self._int_task = None, 0, None
        config.ACCOUNT_INDEX = config.API_KEY_INDEX = config.API_PRIVATE_KEY = None

    async def accounts_for_address(self, address):
        """Account indexes (main and sub-accounts) owned by an L1 wallet address."""
        data = await self._get("/api/v1/accountsByL1Address", {"l1_address": address})
        return [{"index": a["index"], "collateral": float(a.get("collateral") or 0)} for a in data.get("sub_accounts", [])]

    async def api_keys(self, account_index):
        """API key indexes registered on an account, the most recently registered first."""
        data = await self._get("/api/v1/apikeys", {"account_index": account_index, "api_key_index": 255})
        keys = sorted(data.get("api_keys", []), key=lambda k: -(k.get("transaction_time") or 0))
        return [k["api_key_index"] for k in keys]

    async def close(self):
        if self.signer:
            await self.signer.close()
        if self.http:
            await self.http.close()

    # ---------- public data ----------
    async def _get(self, path, params=None, headers=None):
        t0 = time.perf_counter()
        async with self.http.get(path, params=params, headers=headers) as r:
            data = await r.json(content_type=None)
            if r.status != 200 or data.get("code", 200) != 200:
                raise RuntimeError(f"{path}: {r.status} {data}")
            self.timings.append((time.perf_counter() - t0) * 1000)  # how long Lighter takes to answer, for /api/latency
            return data

    async def load_markets(self):
        """Lighter's perps: at start, then every few minutes for the ones it lists meanwhile (main.py). One it stops
        trading stays known until the next start: there may still be a position or a rule on it."""
        data = await self._get("/api/v1/orderBookDetails")
        markets = {}
        for d in data["order_book_details"]:
            if d.get("market_type") == "perp" and d.get("status") == "active":
                markets[d["market_id"]] = Market(d)
        try:
            tokens = (await self._get("/api/v1/tokenlist")).get("tokens", [])
            by_symbol = {}
            for t in tokens:
                if t.get("market") == "PERPS":
                    by_symbol[t["symbol"]] = t
                    if t.get("backend_symbol"):
                        by_symbol[t["backend_symbol"]] = t
            for m in markets.values():
                if m.symbol in by_symbol:
                    m.apply_token(by_symbol[m.symbol])
        except Exception as e:  # metadata is cosmetic; trading works without it
            log.warning("tokenlist unavailable: %s", e)
            markets.update(self.markets)  # the ones already known keep their names and categories
        new = [m.symbol for mid, m in markets.items() if mid not in self.markets]
        if not self.markets:
            log.info("loaded %d markets", len(new))
        elif new:
            log.info("new markets: %s", ", ".join(new))
        self.markets = {**self.markets, **markets}

    async def _native_candles(self, market_id, resolution, count):
        """Up to `count` most recent candles of a timeframe Lighter serves, paging back 500 at a time."""
        secs = candles_mod.NATIVE[resolution]
        m = self.markets.get(market_id)
        dp = m.disp_price if m else float
        ds = m.disp_size if m else float
        end = int(time.time())
        out = []
        for _ in range(min(8, -(-count // candles_mod.PAGE))):
            n = min(candles_mod.PAGE, count - len(out))
            data = await self._get("/api/v1/candles", {
                "market_id": market_id, "resolution": resolution,
                "start_timestamp": end - secs * n, "end_timestamp": end, "count_back": n,
                # bars without trades take the mark price's moves, as Lighter's own chart: on a thin
                # market most minutes have no trade and would be flat dashes at the last trade
                "merge_mark_price": "true",
            })
            page = [{"time": c["t"] // 1000, "open": dp(c["o"]), "high": dp(c["h"]), "low": dp(c["l"]),
                     "close": dp(c["c"]), "volume": ds(c["v"])} for c in data.get("c", [])]
            page = [c for c in page if not out or c["time"] < out[0]["time"]]
            if not page:
                break  # reached the start of the market's history
            out = page + out
            if len(out) >= count:
                break
            end = out[0]["time"] - 1
        return out[-count:]

    async def candles(self, market_id, resolution, count=500):
        """OHLCV bars; merged timeframes (3m, 2h, 8h, 3d, 1w, 1M) are built from smaller ones."""
        key = (market_id, resolution, count)
        hit = self._candle_cache.get(key)
        if resolution in candles_mod.NATIVE:  # a few seconds: the live bar comes from the price stream
            if hit and time.time() - hit[0] < 5:
                return hit[1]
            bars = await self._native_candles(market_id, resolution, count)
            self._candle_cache[key] = (time.time(), bars)
            return bars
        src, bucket = candles_mod.DERIVED[resolution]  # KeyError -> unknown timeframe
        if hit and time.time() - hit[0] < 30:
            return hit[1]
        _, need = candles_mod.source_needed(resolution, count)
        rows = await self._native_candles(market_id, src, min(need, 4000))
        bars = candles_mod.merge(rows, bucket)[-count:]
        self._candle_cache[key] = (time.time(), bars)
        return bars

    async def fundings(self, market_id, hours):
        """Hourly funding of a market, oldest first: unix seconds and % per hour, positive when longs pay."""
        now, step = int(time.time()), 720 * 3600  # Lighter returns at most 750 hours at a time
        starts = range(now - hours * 3600, now, step) if hours > 744 else [now - hours * 3600]
        pages = await asyncio.gather(*(self._get("/api/v1/fundings", {
            "market_id": market_id, "resolution": "1h", "start_timestamp": s,
            "end_timestamp": min(s + step + 4 * 3600, now) if hours > 744 else now, "count_back": 0}) for s in starts))
        rates = {f["timestamp"]: float(f["rate"]) * (1 if f["direction"] == "long" else -1)
                 for p in pages for f in p.get("fundings", [])}  # the pages overlap: an hour on an edge can be left out
        return [{"t": t, "rate": rates[t]} for t in sorted(rates)]

    async def account(self):
        if self.account_index is None:
            return None
        data = await self._get("/api/v1/account", {"by": "index", "value": self.account_index})
        acc = data["accounts"][0]
        positions = []
        settings = {}  # market_id -> leverage/margin mode, also for markets without a position
        for p in acc.get("positions", []):
            size = float(p["position"]) * (1 if p["sign"] >= 0 else -1)
            imf = float(p.get("initial_margin_fraction") or 0)  # percent
            if imf:
                settings[p["market_id"]] = {"leverage": round(100 / imf, 1), "cross": p.get("margin_mode", 0) == 0}
            if size == 0:
                continue
            m = self.markets.get(p["market_id"])
            dp = m.disp_price if m else float
            positions.append({
                "market_id": p["market_id"], "symbol": p["symbol"], "size": m.disp_size(size) if m else size,
                "entry": dp(p["avg_entry_price"]), "value": float(p["position_value"]),
                "upnl": float(p["unrealized_pnl"]), "rpnl": float(p.get("realized_pnl") or 0),
                "liq": dp(p["liquidation_price"] or 0), "margin": float(p.get("allocated_margin") or 0),
                "leverage": round(100 / imf, 1) if imf else None,
                "cross": p.get("margin_mode", 0) == 0,
                # funding since the position opened, for the account: + received, - paid (despite the name)
                "funding": float(p.get("total_funding_paid_out") or 0),
            })
        return {
            "index": self.account_index,
            "collateral": float(acc.get("collateral") or 0),
            "available": float(acc.get("available_balance") or 0),
            "total_value": float(acc.get("total_asset_value") or 0),
            # Lighter's own margin figures for the cross side of the account (isolated positions stand apart)
            "cross_value": float(acc["cross_asset_value"]) if acc.get("cross_asset_value") is not None else None,
            "initial": float(acc["cross_initial_margin_requirement"]) if acc.get("cross_initial_margin_requirement") is not None else None,
            "maintenance": float(acc["cross_maintenance_margin_requirement"]) if acc.get("cross_maintenance_margin_requirement") is not None else None,
            "positions": positions,
            "settings": settings,
            "fees": await self.fee_rates(),
        }

    async def fee_rates(self):
        """This account's taker and maker fees as fractions (its plan, not the market's listing: one fee tick is
        1/1,000,000, premium's 280 ticks are 0.028%). None until known; asked every 10 minutes."""
        fees, at = self._fees
        if not self.signer or time.time() - at < 600:
            return fees
        self._fees = (fees, time.time())
        try:
            data = await self._get("/api/v1/accountLimits", {"account_index": self.account_index},
                                   headers={"authorization": await self._auth_token()})
            fees = {"taker": data["current_taker_fee_tick"] / 1e6, "maker": data["current_maker_fee_tick"] / 1e6,
                    "tier": data.get("user_tier_name") or data.get("user_tier")}
            self._fees = (fees, time.time())
        except Exception as e:  # the ticket falls back on the market's listed fees
            log.info("account fees not read: %s", e)
        return fees

    async def orderbook(self, market_id, depth=14):
        data = await self._get("/api/v1/orderBookOrders", {"market_id": market_id, "limit": 100})
        m = self.markets[market_id]

        def levels(orders, reverse):
            agg = {}
            for o in orders:
                p = m.disp_price(o["price"])
                agg[p] = agg.get(p, 0) + m.disp_size(o["remaining_base_amount"])
            return [[p, s] for p, s in sorted(agg.items(), reverse=reverse)][:depth]

        return {"asks": levels(data.get("asks", []), False), "bids": levels(data.get("bids", []), True),
                "ts": time.time()}

    async def trades(self, limit=100, positions=None, since_ms=None, max_pages=40, market_id=None):
        """Fills, newest first: the latest `limit`, or (since_ms) every fill back to that time, 100 a page.
        `positions` ({market_id: signed display size}) anchors the realized PnL worked out by realized_pnl()."""
        if not self.signer:
            return []
        raw, cursor = [], None
        for _ in range(max_pages if since_ms else 1):
            params = {"account_index": self.account_index, "sort_by": "timestamp", "limit": 100 if since_ms else limit}
            if market_id is not None:
                params["market_id"] = market_id
            if cursor:
                params["cursor"] = cursor
            data = await self._get("/api/v1/trades", params, headers={"authorization": await self._auth_token()})
            page = data.get("trades", [])
            raw += page
            cursor = data.get("next_cursor")
            if not since_ms or not page or not cursor or page[-1]["timestamp"] < since_ms:
                break
        out, fills = [], []
        for t in raw:
            is_buyer = t["bid_account_id"] == self.account_index
            m = self.markets.get(t["market_id"])
            maker = t["is_maker_ask"] != is_buyer  # we were the ask and the ask was maker, or vice versa
            role = "maker" if maker else "taker"
            out.append({
                "ts": t["timestamp"], "market_id": t["market_id"], "symbol": m.symbol if m else str(t["market_id"]),
                "order_id": t["bid_id"] if is_buyer else t["ask_id"],
                "side": "buy" if is_buyer else "sell",
                "size": m.disp_size(t["size"]) if m else float(t["size"]),
                "price": m.disp_price(t["price"]) if m else float(t["price"]),
                "usd": float(t["usd_amount"]), "role": role,
                # the fee this fill paid: Lighter gives each side's rate in millionths, as the account's fee ticks
                "fee": float(t["usd_amount"]) * (_fee_rate(t.get(f"{role}_fee")) + _fee_rate(t.get(f"integrator_{role}_fee"))),
            })
            fills.append({
                "market_id": t["market_id"], "side": 1 if is_buyer else -1, "size": float(t["size"]),
                "price": float(t["price"]), "before": float(t.get(f"{role}_position_size_before") or 0),
                "entry_quote": float(t.get(f"{role}_entry_quote_before") or 0),
                "self_trade": t["bid_account_id"] == t["ask_account_id"],
            })
        real_positions = {mid: size / self.markets[mid].multiplier if mid in self.markets else size
                          for mid, size in (positions or {}).items()}
        for row, (pnl, closed) in zip(out, realized_pnl(fills, real_positions)):
            m = self.markets.get(row["market_id"])
            row["pnl"], row["closed"] = pnl, m.disp_size(closed) if m else closed
        return [r for r in out if not since_ms or r["ts"] >= since_ms]

    async def pnl_points(self, start, end, resolution="1d"):
        """Account PnL series (cumulative trade PnL, deposits and withdrawals); the last point is live."""
        data = await self._get("/api/v1/pnl", {
            "by": "index", "value": self.account_index, "resolution": resolution,
            "start_timestamp": int(start), "end_timestamp": int(end), "count_back": 0,
        }, headers={"authorization": await self._auth_token()})
        return data.get("pnl") or []

    async def funding_paid(self, since, max_pages=30):
        """Funding the account received (+) or paid (-) since `since` (unix s), per market id."""
        out, cursor = {}, None
        complete = False
        for _ in range(max_pages):
            params = {"account_index": self.account_index, "limit": 100}
            if cursor:
                params["cursor"] = cursor
            data = await self._get("/api/v1/positionFunding", params, headers={"authorization": await self._auth_token()})
            rows = data.get("position_fundings", [])
            for f in rows:
                if f["timestamp"] >= since:
                    out[f["market_id"]] = out.get(f["market_id"], 0.0) + float(f["change"])
            cursor = data.get("next_cursor")
            if not rows or not cursor or rows[-1]["timestamp"] < since:
                complete = True
                break
        return out, complete

    async def funding_history(self, limit=100):
        """The account's latest funding payments, newest first (one row per market and hour)."""
        return (await self.funding_page(limit=limit))["rows"]

    async def funding_page(self, cursor=None, limit=100):
        """One page of them, and the cursor of the older one (None at the end)."""
        params = {"account_index": self.account_index, "limit": limit}
        if cursor:
            params["cursor"] = cursor
        data = await self._get("/api/v1/positionFunding", params, headers={"authorization": await self._auth_token()})
        rows = data.get("position_fundings", [])
        return {"rows": [funding_row(f, self.markets.get(f["market_id"])) for f in rows],
                "next": data.get("next_cursor") or None if len(rows) == limit else None}

    async def daily_pnl(self):
        """PnL since 00:00 UTC, closed trades and open positions together (fees and funding included).

        Read from Lighter's account PnL series: hourly points plus a live last point. Fills no longer
        carry their own PnL, so they can't be summed. None when the midnight point is missing."""
        if not self.signer:
            return 0.0
        now = int(time.time())
        midnight = now // 86400 * 86400
        data = await self._get("/api/v1/pnl", {
            "by": "index", "value": self.account_index, "resolution": "1h",
            "start_timestamp": midnight, "end_timestamp": now, "count_back": 0,
        }, headers={"authorization": await self._auth_token()})
        points = data.get("pnl") or []
        start = next((p for p in points if p["timestamp"] == midnight), None)
        if start is None:
            return None
        return float(points[-1]["trade_pnl"]) - float(start["trade_pnl"])

    async def _auth_token(self):
        token, exp = self._auth
        if token and time.time() < exp - 60:
            return token
        token, err = self.signer.create_auth_token_with_expiry(api_key_index=self.api_key_index)
        if err:
            raise RuntimeError(f"auth token: {err}")
        self._auth = (token, time.time() + 600)
        return token

    async def active_orders(self, market_id):
        if not self.signer:
            return []
        data = await self._get("/api/v1/accountActiveOrders",
                               {"account_index": self.account_index, "market_id": market_id},
                               headers={"authorization": await self._auth_token()})
        m = self.markets[market_id]
        out = []
        for o in data.get("orders", []):
            out.append({
                "order_index": o["order_index"], "client_order_index": o["client_order_index"],
                "market_id": o["market_index"], "is_ask": o["is_ask"], "type": o["type"],
                "price": m.disp_price(o["price"]), "trigger_price": m.disp_price(o.get("trigger_price") or 0),
                "remaining": m.disp_size(o["remaining_base_amount"]), "filled": m.disp_size(o.get("filled_base_amount") or 0),
                "reduce_only": o["reduce_only"],
                "status": o["status"],
            })
        return out

    async def order_outcome(self, market_id, coi):
        """How an order that left the book ended: its status and how much of it filled. None if not listed (yet)."""
        data = await self._get("/api/v1/accountInactiveOrders",
                               {"account_index": self.account_index, "market_id": market_id, "limit": 50},
                               headers={"authorization": await self._auth_token()})
        m = self.markets[market_id]
        for o in data.get("orders", []):
            if o["client_order_index"] == coi:
                return {"status": o["status"], "filled": m.disp_size(o.get("filled_base_amount") or 0)}
        return None

    # ---------- RFQ: it only tells the market makers. No price is locked and nothing settles here:
    # they add ordinary orders to the book, and the trade is an ordinary market order against it ----------
    async def _post(self, path, data):
        async with self.http.post(path, data=data, headers={"authorization": await self._auth_token()}) as r:
            body = await r.json(content_type=None)
            if r.status != 200 or body.get("code", 200) != 200:
                raise RuntimeError(f"{body.get('code', r.status)} {body.get('message', '')}".strip())
            return body

    @staticmethod
    def _rfq_view(d):
        return {"id": d["id"], "market_id": d["market_index"], "side": "buy" if d["direction"] == 1 else "sell", "status": d["status"],
                "responses": [{"status": x["status"]} for x in d.get("responses") or []], "created_at": d.get("created_at")}

    async def rfq_create(self, market_id, is_buy, size):
        if not self.signer:
            raise RuntimeError("trading disabled: no API key configured")
        m = self.markets[market_id]
        return self._rfq_view(await self._post("/api/v1/rfq/create", {"market_index": market_id, "direction": 1 if is_buy else 0, "base_amount": str(abs(m.size_int(size)))}))

    async def rfq_get(self, rfq_id):
        if not self.signer:
            raise RuntimeError("trading disabled: no API key configured")
        return self._rfq_view(await self._get("/api/v1/rfq/get", {"rfq_id": rfq_id}, headers={"authorization": await self._auth_token()}))

    async def rfq_update(self, rfq_id, status):
        if not self.signer:
            raise RuntimeError("trading disabled: no API key configured")
        return self._rfq_view(await self._post("/api/v1/rfq/update", {"rfq_id": rfq_id, "status": status}))

    # ---------- signed actions ----------
    def _check_limits(self, notional):
        if not self.signer:
            raise RuntimeError("trading disabled: no API key configured")
        if config.MAX_NOTIONAL_USD and notional > config.MAX_NOTIONAL_USD:
            raise RuntimeError(f"order ${notional:.0f} exceeds MAX_NOTIONAL_USD ${config.MAX_NOTIONAL_USD:.0f}")
        day, n = self._orders_today
        today = time.strftime("%Y-%m-%d")
        if day != today:
            day, n = today, 0
        if config.MAX_ORDERS_PER_DAY and n >= config.MAX_ORDERS_PER_DAY:
            raise RuntimeError(f"MAX_ORDERS_PER_DAY ({config.MAX_ORDERS_PER_DAY}) reached")
        self._orders_today = (day, n + 1)

    @staticmethod
    def _coi():
        # client order index: unique-ish 48-bit integer
        return int(time.time() * 1000) % (2 ** 47)

    async def _attribution(self):
        """The partner account an order carries (config.INTEGRATOR_ACCOUNT_INDEX), as the signer's arguments; {} when
        it isn't set or the account has no approval for it. A missing one is registered at zero fee with the API key:
        it only counts the volume. Never stops an order: at worst it goes out uncounted."""
        idx = config.INTEGRATOR_ACCOUNT_INDEX
        if not idx or not self.signer:
            return {}
        if time.time() - self._int_at > 60 and not (self._int_task and not self._int_task.done()):
            self._int_at = time.time()
            self._int_task = asyncio.create_task(self._refresh_approval(idx))
        if self._int_task and not self._int_task.done():  # a short wait; the task goes on if it takes longer
            await asyncio.wait({self._int_task}, timeout=1 if self._int_app else 3)
        app = self._int_app
        if not app or 0 < app["expiry"] <= time.time() * 1000:
            log.warning("order sent without attribution: the account has no approval")
            return {}
        tier = str((self._fees[0] or {}).get("tier") or "").strip().lower()
        paid = bool(tier) and not tier.startswith("standard") and tier != "0"  # Lighter refuses a fee on Standard
        return {"integrator_account_index": idx,
                "integrator_taker_fee": min(config.INTEGRATOR_TAKER_FEE_TICKS, app["taker"]) if paid else 0,
                "integrator_maker_fee": min(config.INTEGRATOR_MAKER_FEE_TICKS, app["maker"]) if paid else 0}

    async def _refresh_approval(self, idx):
        try:
            await self._read_approval(idx)
        except Exception as e:
            log.warning("order attribution not checked: %s", str(e) or type(e).__name__)

    async def _read_approval(self, idx):
        signer = self.signer
        data = await self._get("/api/v1/account", {"by": "index", "value": self.account_index})
        now = time.time() * 1000
        hit = next((a for a in data["accounts"][0].get("approved_integrators") or []
                    if a["account_index"] == idx and (not a.get("approval_expiry") or a["approval_expiry"] > now)), None)
        if hit:
            app = {"taker": int(hit.get("max_perps_taker_fee") or 0), "maker": int(hit.get("max_perps_maker_fee") or 0),
                   "expiry": int(hit.get("approval_expiry") or 0)}
        else:
            self._int_app = None
            expiry = int(now) + 365 * 24 * 3600 * 1000
            await self._send(lambda: signer.approve_integrator(
                integrator_account_index=idx, max_perps_taker_fee=0, max_perps_maker_fee=0, max_spot_taker_fee=0,
                max_spot_maker_fee=0, approval_expiry=expiry, api_key_index=self.api_key_index), "zero-fee order attribution")
            app = {"taker": 0, "maker": 0, "expiry": expiry}
        await self.fee_rates()
        if self.signer is signer:  # not if the key changed meanwhile
            self._int_app = app

    async def _send(self, coro_fn, what):
        async with self._send_lock:
            tx, resp, err = await coro_fn()
            if err and "nonce" in str(err).lower():  # the Go engine (ENGINE_GO) took that nonce: a fresh one, once
                tx, resp, err = await coro_fn()
        if err:
            raise RuntimeError(f"{what}: {err}")
        log.info("%s ok: %s", what, getattr(resp, "tx_hash", resp))
        return tx, resp

    async def market_order(self, market_id, size, ref_price, reduce_only=False, slippage_pct=None):
        """size > 0 buys, size < 0 sells. ref_price = current mark; worst price = ref +/- slippage."""
        m = self.markets[market_id]
        slip = (slippage_pct if slippage_pct is not None else config.MAX_SLIPPAGE_PCT) / 100
        is_ask = size < 0
        worst = m.round_price(ref_price * (1 - slip if is_ask else 1 + slip))
        if not reduce_only:
            self._check_limits(abs(size) * ref_price)
        elif not self.signer:
            raise RuntimeError("trading disabled")
        coi = self._coi()
        attrs = await self._attribution()
        await self._send(lambda: self.signer.create_market_order(
            **attrs,
            market_index=market_id, client_order_index=coi, base_amount=m.size_int(size),
            avg_execution_price=m.price_int(worst), is_ask=is_ask, reduce_only=reduce_only,
            api_key_index=self.api_key_index,
        ), f"market {'sell' if is_ask else 'buy'} {abs(size)} {m.symbol}")
        return coi

    async def limit_order(self, market_id, size, price, reduce_only=False, post_only=False, coi=None):
        """Good-till-time limit order; size > 0 buys, size < 0 sells. coi: the caller's own client order index."""
        import lighter

        m = self.markets[market_id]
        if not reduce_only:
            self._check_limits(abs(size) * price)
        elif not self.signer:
            raise RuntimeError("trading disabled")
        tif = (lighter.SignerClient.ORDER_TIME_IN_FORCE_POST_ONLY if post_only
               else lighter.SignerClient.ORDER_TIME_IN_FORCE_GOOD_TILL_TIME)
        coi = coi or self._coi()
        attrs = await self._attribution()
        await self._send(lambda: self.signer.create_order(
            **attrs,
            market_index=market_id, client_order_index=coi, base_amount=m.size_int(size),
            price=m.price_int(m.round_price(price)), is_ask=size < 0,
            order_type=lighter.SignerClient.ORDER_TYPE_LIMIT, time_in_force=tif, reduce_only=reduce_only,
            api_key_index=self.api_key_index,
        ), f"limit {'sell' if size < 0 else 'buy'} {abs(size)} {m.symbol} @ {price}")
        return coi

    async def entry(self, market_id, size, kind, price, sl=None, tp=None, slippage_pct=None, post_only=False,
                    *, sl_limit_price=None, tp_limit_price=None):
        """Opening order with exchange-native protection attached (OTO / OTOCO).

        size > 0 buys. For market orders `price` is the worst acceptable fill price;
        for limit orders the limit price. SL/TP are position-tied (BaseAmount 0) and
        are cancelled by the exchange when the position closes or flips.
        """
        import lighter
        from lighter.signer_client import CreateOrderTxReq

        S = lighter.SignerClient
        m = self.markets[market_id]
        self._check_limits(abs(size) * price)
        is_ask = size < 0
        tif = (S.ORDER_TIME_IN_FORCE_IMMEDIATE_OR_CANCEL if kind == "market"
               else S.ORDER_TIME_IN_FORCE_POST_ONLY if post_only else S.ORDER_TIME_IN_FORCE_GOOD_TILL_TIME)
        coi = self._coi()
        orders = [CreateOrderTxReq(
            MarketIndex=market_id, ClientOrderIndex=coi, BaseAmount=m.size_int(size),
            Price=m.price_int(m.round_price(price)), IsAsk=int(is_ask),
            Type=S.ORDER_TYPE_MARKET if kind == "market" else S.ORDER_TYPE_LIMIT, TimeInForce=tif,
            ReduceOnly=0, TriggerPrice=0, OrderExpiry=0 if kind == "market" else -1,
        )]
        slip = (slippage_pct if slippage_pct is not None else config.MAX_SLIPPAGE_PCT) / 100
        for trigger, limit, market_type, limit_type in (
            (tp, tp_limit_price, S.ORDER_TYPE_TAKE_PROFIT, S.ORDER_TYPE_TAKE_PROFIT_LIMIT),
            (sl, sl_limit_price, S.ORDER_TYPE_STOP_LOSS, S.ORDER_TYPE_STOP_LOSS_LIMIT),
        ):
            if not trigger:
                continue
            # closing side: a long exits by selling, so accept down to trigger*(1-slip)
            worst = limit if limit is not None else trigger * (1 + slip if is_ask else 1 - slip)
            orders.append(CreateOrderTxReq(
                MarketIndex=market_id, ClientOrderIndex=coi + len(orders), BaseAmount=0,
                Price=m.price_int(m.round_price(worst)), IsAsk=int(not is_ask),
                Type=limit_type if limit is not None else market_type,
                TimeInForce=S.ORDER_TIME_IN_FORCE_GOOD_TILL_TIME if limit is not None else S.ORDER_TIME_IN_FORCE_IMMEDIATE_OR_CANCEL,
                ReduceOnly=1,
                TriggerPrice=m.price_int(m.round_price(trigger)), OrderExpiry=-1,
            ))
        label = f"{kind} {'sell' if is_ask else 'buy'} {abs(size)} {m.symbol} @ {price}" + (
            f" sl {sl}" if sl else "") + (f" tp {tp}" if tp else "")
        if len(orders) == 1:
            o = orders[0]
            attrs = await self._attribution()
            await self._send(lambda: self.signer.create_order(
                **attrs,
                market_index=market_id, client_order_index=coi, base_amount=o.BaseAmount, price=o.Price,
                is_ask=is_ask, order_type=o.Type, time_in_force=tif, reduce_only=False,
                order_expiry=0 if kind == "market" else S.DEFAULT_28_DAY_ORDER_EXPIRY,
                api_key_index=self.api_key_index,
            ), label)
        else:
            grouping = (S.GROUPING_TYPE_ONE_TRIGGERS_A_ONE_CANCELS_THE_OTHER if len(orders) == 3
                        else S.GROUPING_TYPE_ONE_TRIGGERS_THE_OTHER)
            attrs = await self._attribution()
            await self._send(lambda: self.signer.create_grouped_orders(
                **attrs,
                grouping_type=grouping, orders=orders, api_key_index=self.api_key_index,
            ), label)
        return coi

    async def conditional_order(self, market_id, size, stop, trigger, price, limit=False, reduce_only=False):
        """An order that waits for the mark to reach `trigger`, then goes at market (`price` is the worst fill)
        or as a limit at `price`. stop: Lighter's stop types (a buy above the mark, a sell below it), otherwise
        its take-profit types (a buy below, a sell above)."""
        import lighter

        S = lighter.SignerClient
        m = self.markets[market_id]
        if not reduce_only:
            self._check_limits(abs(size) * price)
        elif not self.signer:
            raise RuntimeError("trading disabled")
        order_type = ((S.ORDER_TYPE_STOP_LOSS_LIMIT if limit else S.ORDER_TYPE_STOP_LOSS) if stop
                      else (S.ORDER_TYPE_TAKE_PROFIT_LIMIT if limit else S.ORDER_TYPE_TAKE_PROFIT))
        coi = self._coi()
        attrs = await self._attribution()
        await self._send(lambda: self.signer.create_order(
            **attrs,
            market_index=market_id, client_order_index=coi, base_amount=m.size_int(size),
            price=m.price_int(m.round_price(price)), is_ask=size < 0, order_type=order_type,
            time_in_force=S.ORDER_TIME_IN_FORCE_GOOD_TILL_TIME if limit else S.ORDER_TIME_IN_FORCE_IMMEDIATE_OR_CANCEL,
            reduce_only=reduce_only, trigger_price=m.price_int(m.round_price(trigger)),
            api_key_index=self.api_key_index,
        ), f"conditional {'sell' if size < 0 else 'buy'} {abs(size)} {m.symbol} @ {trigger}")
        return coi

    async def twap_order(self, market_id, size, price, minutes, reduce_only=False):
        """Lighter's own TWAP: it splits `size` over `minutes`, never past `price`."""
        import lighter

        S = lighter.SignerClient
        m = self.markets[market_id]
        if not reduce_only:
            self._check_limits(abs(size) * price)
        elif not self.signer:
            raise RuntimeError("trading disabled")
        coi = self._coi()
        attrs = await self._attribution()
        await self._send(lambda: self.signer.create_order(
            **attrs,
            market_index=market_id, client_order_index=coi, base_amount=m.size_int(size),
            price=m.price_int(m.round_price(price)), is_ask=size < 0, order_type=S.ORDER_TYPE_TWAP,
            time_in_force=S.ORDER_TIME_IN_FORCE_GOOD_TILL_TIME, reduce_only=reduce_only,
            order_expiry=int(time.time() * 1000) + minutes * 60000, api_key_index=self.api_key_index,
        ), f"twap {'sell' if size < 0 else 'buy'} {abs(size)} {m.symbol} over {minutes}m")
        return coi

    async def send_quote_batch(self, actions):
        """Submit ordered quote actions on this key in one request.

        Returns submission hashes in action order. The caller tracks execution
        and order state separately, and reconciles ambiguous submissions.
        """
        import lighter

        actions = tuple(actions)
        if not 1 <= len(actions) <= QUOTE_BATCH_SIZE:
            raise ValueError(f"quote batch size must be 1–{QUOTE_BATCH_SIZE}")
        attrs = await self._attribution()
        async with self._send_lock:
            signer = self.signer
            if not signer:
                raise RuntimeError("trading disabled")
            api_key_index = self.api_key_index
            prepared = []
            for action in actions:
                params = {"market_index": action.market_id}
                if isinstance(action, CancelQuote):
                    prepared.append((signer.sign_cancel_order, dict(params, order_index=action.order_index)))
                    continue
                market = self.markets[action.market_id]
                base_amount = market.size_int(action.size)
                price = market.price_int(market.round_price(action.price))
                if base_amount <= 0 or price <= 0:
                    raise ValueError("quote size and price must be positive in exchange units")
                params.update(base_amount=base_amount, price=price, **attrs)
                if isinstance(action, PlaceQuote):
                    self._check_limits(abs(action.size) * action.price)
                    params.update(client_order_index=action.client_order_index, is_ask=action.size < 0,
                                  order_type=lighter.SignerClient.ORDER_TYPE_LIMIT,
                                  time_in_force=lighter.SignerClient.ORDER_TIME_IN_FORCE_POST_ONLY)
                    if action.order_expiry is not None:
                        params["order_expiry"] = action.order_expiry
                    prepared.append((signer.sign_create_order, params))
                elif isinstance(action, ModifyQuote):
                    params.update(order_index=action.order_index)
                    prepared.append((signer.sign_modify_order, params))
                else:
                    raise TypeError("unsupported quote action")

            nonce = (await self._get("/api/v1/nextNonce", {
                "account_index": self.account_index, "api_key_index": api_key_index,
            }))["nonce"]
            if self.signer is not signer:
                raise RuntimeError("trading signer changed while preparing quote batch")
            types, infos, signed_hashes = [], [], []
            for offset, (sign, params) in enumerate(prepared):
                tx_type, tx_info, tx_hash, err = sign(**params, nonce=nonce + offset, api_key_index=api_key_index)
                if err:
                    raise RuntimeError(f"quote batch action {offset + 1}: {err}")
                types.append(tx_type)
                infos.append(tx_info)
                signed_hashes.append(tx_hash)
            try:
                response = await signer.send_tx_batch(types, infos)
            except Exception as exc:
                raise QuoteBatchOutcomeUnknown(signed_hashes) from exc
            if response.code != 200 or len(response.tx_hash or ()) != len(actions):
                raise QuoteBatchOutcomeUnknown(signed_hashes)
            return tuple(response.tx_hash)

    async def basket_orders(self, orders, reduce_only=False):
        """Market orders on several markets, signed one after the other and sent in one sendTxBatch call.
        orders: [(market_id, signed size, worst price)]. Lighter's docs don't say a batch is all-or-nothing, and it
        skips Lighter's own price protection, so every order carries its worst price and the caller checks the fills."""
        import lighter

        S = lighter.SignerClient
        if not reduce_only:
            for market_id, size, worst in orders:
                self._check_limits(abs(size) * worst)
        elif not self.signer:
            raise RuntimeError("trading disabled")
        attrs = await self._attribution()
        async with self._send_lock:
            nonce = (await self._get("/api/v1/nextNonce", {"account_index": self.account_index, "api_key_index": self.api_key_index}))["nonce"]
            types, infos, base = [], [], self._coi()
            for i, (market_id, size, worst) in enumerate(orders):
                m = self.markets[market_id]
                tx_type, tx_info, _, err = self.signer.sign_create_order(
                    **attrs,
                    market_index=market_id, client_order_index=base + i, base_amount=m.size_int(size), price=m.price_int(m.round_price(worst)),
                    is_ask=size < 0, order_type=S.ORDER_TYPE_MARKET, time_in_force=S.ORDER_TIME_IN_FORCE_IMMEDIATE_OR_CANCEL,
                    reduce_only=reduce_only, order_expiry=S.DEFAULT_IOC_EXPIRY, nonce=nonce + i, api_key_index=self.api_key_index)
                if err:
                    raise RuntimeError(f"basket {m.symbol}: {err}")
                types.append(tx_type)
                infos.append(tx_info)
            resp = await self.signer.send_tx_batch(types, infos)
        if resp.code != 200:
            raise RuntimeError(f"basket: {resp.message or resp.code}")
        log.info("basket of %d orders ok: %s", len(orders), resp.tx_hash)
        return resp.tx_hash

    async def limit_orders_batch(self, market_id, levels, reduce_only=False, post_only=False):
        """Several limit orders on one market, signed with consecutive nonces and sent in one sendTxBatch call.
        levels: [(signed size, price)]."""
        import lighter

        S = lighter.SignerClient
        m = self.markets[market_id]
        if not reduce_only:
            for size, price in levels:
                self._check_limits(abs(size) * price)
        elif not self.signer:
            raise RuntimeError("trading disabled")
        tif = S.ORDER_TIME_IN_FORCE_POST_ONLY if post_only else S.ORDER_TIME_IN_FORCE_GOOD_TILL_TIME
        attrs = await self._attribution()
        async with self._send_lock:
            nonce = (await self._get("/api/v1/nextNonce", {"account_index": self.account_index, "api_key_index": self.api_key_index}))["nonce"]
            types, infos, base = [], [], self._coi()
            for i, (size, price) in enumerate(levels):
                tx_type, tx_info, _, err = self.signer.sign_create_order(
                    **attrs,
                    market_index=market_id, client_order_index=base + i, base_amount=m.size_int(size),
                    price=m.price_int(m.round_price(price)), is_ask=size < 0,
                    order_type=S.ORDER_TYPE_LIMIT, time_in_force=tif, reduce_only=reduce_only,
                    nonce=nonce + i, api_key_index=self.api_key_index)
                if err:
                    raise RuntimeError(f"scale {m.symbol}: {err}")
                types.append(tx_type)
                infos.append(tx_info)
            resp = await self.signer.send_tx_batch(types, infos)
        if resp.code != 200:
            raise RuntimeError(f"scale: {resp.message or resp.code}")
        log.info("scale batch of %d %s orders ok: %s", len(levels), m.symbol, resp.tx_hash)
        return resp.tx_hash

    async def set_leverage(self, market_id, leverage, cross=True):
        import lighter

        S = lighter.SignerClient
        await self._send(lambda: self.signer.update_leverage(
            market_index=market_id, margin_mode=S.CROSS_MARGIN_MODE if cross else S.ISOLATED_MARGIN_MODE,
            leverage=leverage, api_key_index=self.api_key_index,
        ), f"leverage {self.markets[market_id].symbol} {leverage}x {'cross' if cross else 'isolated'}")

    async def stop_order(self, market_id, position_size, trigger, kind="sl", slippage_pct=None, limit_price=None):
        """Reduce-only trigger order that closes `position_size` (signed position) at `trigger`: at market,
        or with `limit_price` as a limit order resting at that price once triggered."""
        import lighter

        S = lighter.SignerClient
        m = self.markets[market_id]
        slip = (slippage_pct if slippage_pct is not None else config.MAX_SLIPPAGE_PCT) / 100
        is_ask = position_size > 0  # closing a long sells
        limit = limit_price is not None
        worst = m.round_price(limit_price if limit else trigger * (1 - slip if is_ask else 1 + slip))
        order_type = ((S.ORDER_TYPE_STOP_LOSS_LIMIT if limit else S.ORDER_TYPE_STOP_LOSS) if kind == "sl"
                      else (S.ORDER_TYPE_TAKE_PROFIT_LIMIT if limit else S.ORDER_TYPE_TAKE_PROFIT))
        if not self.signer:
            raise RuntimeError("trading disabled")
        coi = self._coi()
        attrs = await self._attribution()
        await self._send(lambda: self.signer.create_order(
            **attrs,
            market_index=market_id, client_order_index=coi, base_amount=m.size_int(position_size),
            price=m.price_int(worst), is_ask=is_ask, order_type=order_type,
            time_in_force=S.ORDER_TIME_IN_FORCE_GOOD_TILL_TIME if limit else S.ORDER_TIME_IN_FORCE_IMMEDIATE_OR_CANCEL,
            reduce_only=True, trigger_price=m.price_int(m.round_price(trigger)),
            api_key_index=self.api_key_index,
        ), f"{kind} {m.symbol} @ {trigger}")
        return coi

    async def modify_stop(self, market_id, order_index, position_size, trigger, slippage_pct=None):
        m = self.markets[market_id]
        slip = (slippage_pct if slippage_pct is not None else config.MAX_SLIPPAGE_PCT) / 100
        is_ask = position_size > 0
        worst = m.round_price(trigger * (1 - slip if is_ask else 1 + slip))
        attrs = await self._attribution()
        await self._send(lambda: self.signer.modify_order(
            **attrs,
            market_index=market_id, order_index=order_index, base_amount=m.size_int(position_size),
            price=m.price_int(worst), trigger_price=m.price_int(m.round_price(trigger)),
            api_key_index=self.api_key_index,
        ), f"move stop {m.symbol} -> {trigger}")

    async def modify_order(self, market_id, order_index, size, price, trigger=0.0):
        """Move an open order: new limit/worst price and, for SL/TP, new trigger. Size in display units, the order's
        whole size with what already filled: Lighter keeps the filled part, so only what is left would shrink it."""
        m = self.markets[market_id]
        attrs = await self._attribution()
        await self._send(lambda: self.signer.modify_order(
            **attrs,
            market_index=market_id, order_index=order_index, base_amount=m.size_int(size),
            price=m.price_int(m.round_price(price)),
            trigger_price=m.price_int(m.round_price(trigger)) if trigger else 0,
            api_key_index=self.api_key_index,
        ), f"move {m.symbol} order {order_index} -> {trigger or price}")

    async def cancel_order(self, market_id, order_index):
        await self._send(lambda: self.signer.cancel_order(
            market_index=market_id, order_index=order_index, api_key_index=self.api_key_index,
        ), f"cancel {market_id}/{order_index}")

    async def cancel_all(self):
        import lighter

        await self._send(lambda: self.signer.cancel_all_orders(
            time_in_force=lighter.SignerClient.CANCEL_ALL_TIF_IMMEDIATE, timestamp_ms=0,
            api_key_index=self.api_key_index,
        ), "cancel all")


class UserAPI(LighterAPI):
    """A visitor's account on the public site, for the automations they turned on: its own signer and
    indexes; markets, HTTP session and candles come from the deck's API. No env caps: those are the
    deck owner's own limits."""

    def __init__(self, shared, account_index, api_key_index):
        self.shared = shared
        super().__init__()
        self._account, self._key_index = account_index, api_key_index

    # shared with the deck's API (load_markets replaces its dict, so always read through it)
    http = property(lambda self: self.shared.http, lambda self, v: None)
    markets = property(lambda self: self.shared.markets, lambda self, v: None)
    _candle_cache = property(lambda self: self.shared._candle_cache, lambda self, v: None)

    @property
    def account_index(self):
        return self._account

    @property
    def api_key_index(self):
        return self._key_index

    async def connect(self, private_key):
        self.signer = await self.make_signer(self._account, self._key_index, private_key)

    async def disconnect(self):
        if self.signer:
            await self.signer.close()
        self.signer = None
        self._auth = (None, 0)
        self._int_app, self._int_at, self._int_task = None, 0, None

    async def close(self):
        await self.disconnect()

    def _check_limits(self, notional):
        if not self.signer:
            raise RuntimeError("automations are off: no API key on the server")
