"""Lightweight, read-only MCP (Model Context Protocol) server mounted at /mcp.

Zero extra processes and zero third-party MCP dependencies: implements Streamable HTTP
(JSON-RPC 2.0, protocols 2025-03-26 to 2025-11-25) directly inside FastAPI, serving market/ticker/funding/
calendar/status tools straight from in-memory WebSocket caches (<1 ms, 0 Lighter REST calls)
and protecting REST-backed tools (orderbook, candles, funding history) with bounded TTL
caches, single-flight deduplication, a per-IP limit and one budget of Lighter requests for everybody.
"""
import asyncio
import collections
import difflib
import json
import logging
import time
import urllib.parse

from fastapi import Request
from fastapi.responses import JSONResponse, Response

import candles as candles_mod

log = logging.getLogger("mcp")

# Versions this server speaks: initialize echoes the client's if listed, else offers the newest. The part
# used here (tools, plain JSON replies, no server-to-client stream) is the same in all three.
PROTOCOL_VERSIONS = ("2025-11-25", "2025-06-18", "2025-03-26")
PROTOCOL_VERSION = PROTOCOL_VERSIONS[0]
SERVER_INFO = {"name": "lighterdeck", "version": "1.2.0"}
INSTRUCTIONS = (
    "Read-only market data and economic calendar for Lighter perpetuals (LighterDeck). "
    "Live tickers, markets, funding rates, and calendar are served from in-memory WebSocket caches. "
    "Markets are named by symbol; common names work too (gold, bitcoin, S&P 500), so check the symbol in the reply. "
    "Percentages are in percent (1.5 is 1.5%), funding is % per hour and positive when longs pay, times are UTC."
)

# Strict bounds for low RAM (1 GB VPS) and Lighter rate-limit protection.
MAX_BODY_BYTES = 16_384
MAX_TRACKED_IPS = 512
# Hosted agents may reach us from a few addresses shared by many people, so an address gets room for several of
# them. What must stay low is the requests to Lighter, which limits this server's own address: they have a budget
# for everybody together, and only a reply that isn't in a cache spends it.
IP_RPM_LIMIT = 120         # MCP JSON-RPC messages / min / IP; each message of a batch counts
IP_REST_RPM_LIMIT = 20     # requests to Lighter / min / IP
REST_RPM_LIMIT = 40        # requests to Lighter / min, all visitors together
BOOK_TTL = 2.0             # seconds
CANDLES_TTL = 10.0         # seconds
FUNDING_HIST_TTL = 300.0   # 5 minutes
MAX_CACHE_ENTRIES = 32

CORS_HEADERS = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Accept, Mcp-Session-Id, Mcp-Protocol-Version",
    "Cache-Control": "no-store",
}

_RO = {"readOnlyHint": True, "destructiveHint": False, "idempotentHint": True, "openWorldHint": False}

# Names people use that are neither the symbol nor the name Lighter gives the market. Compared without case, spaces
# and punctuation; one whose market isn't listed on this network is ignored.
ALIASES = {
    "GOLD": "XAU", "SILVER": "XAG", "PLATINUM": "XPT", "PALLADIUM": "XPD", "COPPER": "XCU",
    "WTIOIL": "WTI", "USOIL": "WTI", "CRUDE": "WTI", "CRUDEOIL": "WTI", "BRENT": "BRENTOIL", "UKOIL": "BRENTOIL",
    "NATURALGAS": "NATGAS", "SP500": "US500", "SANDP500": "US500", "NASDAQ": "US100", "NASDAQ100": "US100", "NDX": "US100",
    "GOOG": "GOOGL", "ALPHABET": "GOOGL", "FACEBOOK": "META", "MICROSTRATEGY": "MSTR",
}


def _norm(s) -> str:
    return "".join(ch for ch in str(s or "").upper() if ch.isalnum())


def _obj(required="", **props) -> dict:
    return {"type": "object", "properties": props, "required": required.split()}


def _list(item) -> dict:
    return {"type": "array", "items": item}


_NUM, _INT, _STR, _BOOL = {"type": "number"}, {"type": "integer"}, {"type": "string"}, {"type": "boolean"}
_NUM0, _STR0 = {"type": ["number", "null"]}, {"type": ["string", "null"]}  # null: not known right now


def _table(columns) -> dict:
    """Rows as arrays under one list of column names: about half the text of an object per row."""
    return {"columns": {**_list(_STR), "description": "always " + ", ".join(columns)}, "rows": _list(_list(_NUM0))}


CANDLE_COLUMNS = ["time", "open", "high", "low", "close", "volume"]
FUNDING_COLUMNS = ["time", "rate_1h_pct"]
_BRIEF_ROW = dict(symbol=_STR, name=_STR, mark=_NUM0, change_24h_pct=_NUM0, funding_rate_1h_pct=_NUM0, volume_24h_usd=_NUM0,
                  open_interest_usd=_NUM0, max_leverage=_NUM0)
_FULL_ROW = dict(_BRIEF_ROW, market_id=_INT, asset_type=_STR, index=_NUM0, bid=_NUM0, ask=_NUM0, spread_bps=_NUM0,
                 high_24h=_NUM0, low_24h=_NUM0, funding_rate_apr_pct=_NUM0, min_base=_NUM, min_quote=_NUM,
                 price_decimals=_INT, size_decimals=_INT)
OUTPUT_SCHEMAS = {
    "list_markets": _obj("network total returned markets", network=_STR, total=_INT, returned=_INT,
                         markets=_list(_obj("symbol", **_FULL_ROW))),
    "get_ticker": _obj("network symbol mark", network=_STR, updated_at=_NUM0, **_FULL_ROW),
    "get_funding_rates": _obj("network rates", network=_STR, rates=_list(_obj(
        "symbol funding_rate_1h_pct", market_id=_INT, symbol=_STR, funding_rate_1h_pct=_NUM, funding_rate_apr_pct=_NUM, mark=_NUM0))),
    "get_economic_calendar": _obj("total returned events", total=_INT, returned=_INT, events=_list(_obj(
        "time_utc title", time_utc=_STR, title=_STR, country=_STR, impact=_STR, forecast=_STR, previous=_STR, actual=_STR,
        assets=_list(_STR), when=_STR, approx=_BOOL, amount=_NUM, pays=_STR))),
    "get_network_status": _obj("network markets", network=_STR, lighter_url=_STR, location=_STR0, ws_ping_ms=_NUM0,
                               api_median_ms=_NUM0, markets=_INT, feed_age_sec=_NUM0),
    "preview_order": _obj(
        "network symbol side kind entry_price size_base notional_usd valid errors warnings", network=_STR, market_id=_INT,
        symbol=_STR, side=_STR, kind=_STR, entry_price=_NUM, size_base=_NUM, notional_usd=_NUM, leverage=_NUM,
        margin_required_usd=_NUM, est_liq_price=_NUM0, liq_basis=_STR, fee_usd=_NUM, fee_rate_pct=_NUM, fee_basis=_STR,
        slippage_bps=_NUM, worst_price=_NUM,
        scale_levels=_list(_obj("price size_base notional_usd", price=_NUM, size_base=_NUM, notional_usd=_NUM)),
        sl_price=_NUM, sl_dist_pct=_NUM, risk_usd=_NUM, sl_margin_pct=_NUM, tp_price=_NUM, tp_dist_pct=_NUM, reward_usd=_NUM,
        tp_margin_pct=_NUM, rr_ratio=_NUM, valid=_BOOL, errors=_list(_STR), warnings=_list(_STR),
        ticket_url={**_STR, "description": "opens LighterDeck with this order in the ticket; the user confirms it there"}),
    "get_orderbook": _obj("symbol asks bids", market_id=_INT, symbol=_STR, spread=_NUM0, asks=_list(_list(_NUM)),
                          bids=_list(_list(_NUM)), ts=_NUM),
    "get_candles": _obj("symbol resolution columns rows", market_id=_INT, symbol=_STR, resolution=_STR, change_pct=_NUM0,
                        high=_NUM0, low=_NUM0, **_table(CANDLE_COLUMNS)),
    "get_funding_history": _obj("symbol hours columns rows", market_id=_INT, symbol=_STR, hours=_INT, avg_rate_1h_pct=_NUM0,
                                sum_pct=_NUM0, **_table(FUNDING_COLUMNS)),
}

TOOLS = [
    {
        "name": "list_markets",
        "description": "List Lighter perpetual markets with mark, 24h change, funding, 24h volume, open interest and max leverage. Sort by gainers or losers for what is moving today; min_volume_usd leaves out thin markets. Served from memory.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "query": {"type": "string", "description": "Optional symbol/name filter (e.g. 'BTC', 'gold', 'NVDA')."},
                "asset_type": {"type": "string", "description": "Optional asset_type filter (e.g. 'CRYPTO', 'RWA')."},
                "sort": {"type": "string", "enum": ["volume", "gainers", "losers", "open_interest"], "default": "volume"},
                "min_volume_usd": {"type": "number", "minimum": 0, "description": "Only markets with at least this 24h volume in USD."},
                "limit": {"type": "integer", "minimum": 1, "maximum": 100, "default": 20},
                "detail": {"type": "string", "enum": ["brief", "full"], "default": "brief", "description": "'full' adds what get_ticker returns: index, bid/ask, spread, 24h high/low, minimums and decimals."},
            },
        },
        "annotations": _RO,
    },
    {
        "name": "get_ticker",
        "description": "Get live ticker stats (mark, 24h change, high and low, index, bid, ask, spread bps, hourly/annualized funding, 24h volume, open interest in USD, market precision) for one perpetual market (served from memory, <1 ms).",
        "inputSchema": {
            "type": "object",
            "required": ["symbol"],
            "properties": {
                "symbol": {"type": "string", "description": "Market symbol (e.g. 'BTC', 'XAU'), common name ('bitcoin', 'gold') or numeric market_id."},
            },
        },
        "annotations": _RO,
    },
    {
        "name": "get_funding_rates",
        "description": "Get current hourly and annualized funding rates across active Lighter perpetuals (served from memory, <1 ms).",
        "inputSchema": {
            "type": "object",
            "properties": {
                "sort": {"type": "string", "enum": ["abs", "highest", "lowest"], "default": "abs"},
                "limit": {"type": "integer", "minimum": 1, "maximum": 100, "default": 20},
            },
        },
        "annotations": _RO,
    },
    {
        "name": "get_economic_calendar",
        "description": "Get upcoming and recent macro economic events (CPI, FOMC, NFP, etc.) from LighterDeck's cached calendar (served from memory).",
        "inputSchema": {
            "type": "object",
            "properties": {
                "days_back": {"type": "integer", "minimum": 0, "maximum": 35, "default": 1},
                "days_ahead": {"type": "integer", "minimum": 1, "maximum": 30, "default": 7},
                "impact": {"type": "string", "description": "Optional impact filter (e.g. 'High', 'Medium')."},
                "limit": {"type": "integer", "minimum": 1, "maximum": 100, "default": 40, "description": "Events returned, oldest first; when there are more ('total'), the low-impact ones are left out first."},
            },
        },
        "annotations": _RO,
    },
    {
        "name": "get_network_status",
        "description": "Get LighterDeck server network (mainnet/robinhood/testnet), WebSocket ping latency, median Lighter API latency, market count, and feed freshness.",
        "inputSchema": {"type": "object", "properties": {}},
        "annotations": _RO,
    },
    {
        "name": "preview_order",
        "description": "Preview an order without sending it, with the same numbers as LighterDeck's order ticket: size (in USD, base, or sized to risk a USD amount at the stop), the market's precision and minimums, margin, fee, estimated liquidation, worst price after slippage, SL/TP result in USD and % of margin, and R:R. Scale orders show each level. A valid order comes with ticket_url: give it to the user as a link; it opens LighterDeck with the ticket filled in, and nothing is sent until they check it and confirm there. The link never changes their leverage or max slippage. In memory, no account, no request to Lighter.",
        "inputSchema": {
            "type": "object",
            "required": ["symbol", "side", "size"],
            "properties": {
                "symbol": {"type": "string", "description": "Market symbol (e.g. 'BTC', 'XAU'), common name ('bitcoin', 'gold') or numeric market_id."},
                "side": {"type": "string", "enum": ["buy", "sell"]},
                "kind": {"type": "string", "enum": ["market", "limit", "scale"], "default": "market"},
                "size": {"type": "number", "exclusiveMinimum": 0, "description": "Order size interpreted according to 'unit'."},
                "unit": {"type": "string", "enum": ["usd", "base", "risk_usd"], "default": "usd", "description": "'risk_usd' sizes the position so hitting sl_price loses 'size' USD (requires sl_price; not for scale)."},
                "price": {"type": "number", "exclusiveMinimum": 0, "description": "Limit price (required when kind='limit')."},
                "post_only": {"type": "boolean", "default": False, "description": "A post-only limit pays the maker fee; any other order the taker fee."},
                "leverage": {"type": "number", "minimum": 1, "description": "Leverage for the margin and the estimated liquidation (default: the market's default leverage)."},
                "sl_price": {"type": "number", "exclusiveMinimum": 0, "description": "Optional stop-loss price (market and limit only)."},
                "tp_price": {"type": "number", "exclusiveMinimum": 0, "description": "Optional take-profit price (market and limit only)."},
                "slippage_bps": {"type": "number", "minimum": 0, "maximum": 1000, "default": 50, "description": "Max slippage in bps for market orders."},
                "scale_from": {"type": "number", "exclusiveMinimum": 0, "description": "Start price for kind='scale'."},
                "scale_to": {"type": "number", "exclusiveMinimum": 0, "description": "End price for kind='scale'."},
                "scale_count": {"type": "integer", "minimum": 2, "maximum": 20, "default": 5},
                "scale_dist": {"type": "string", "enum": ["even", "low", "high"], "default": "even", "description": "How the quantity is split: evenly, more at the lower prices, or more at the higher ones."},
            },
        },
        "annotations": _RO,
    },
    {
        "name": "get_orderbook",
        "description": "Get top orderbook bids/asks and spread for a market (cached 2 s in memory to avoid Lighter rate limits).",
        "inputSchema": {
            "type": "object",
            "required": ["symbol"],
            "properties": {
                "symbol": {"type": "string", "description": "Market symbol (e.g. 'BTC', 'XAU'), common name ('bitcoin', 'gold') or numeric market_id."},
                "depth": {"type": "integer", "minimum": 1, "maximum": 25, "default": 10},
            },
        },
        "annotations": _RO,
    },
    {
        "name": "get_candles",
        "description": "Get OHLCV candles for a market, oldest first, as rows under one list of columns (time in unix seconds, volume in base units; the last candle is still open), with the change, high and low over them (native: 1m, 5m, 15m, 30m, 1h, 4h, 12h, 1d; derived: 3m, 2h, 8h, 3d, 1w, 1M; cached in memory).",
        "inputSchema": {
            "type": "object",
            "required": ["symbol"],
            "properties": {
                "symbol": {"type": "string", "description": "Market symbol (e.g. 'BTC', 'XAU'), common name ('bitcoin', 'gold') or numeric market_id."},
                "resolution": {"type": "string", "default": "1h"},
                "count": {"type": "integer", "minimum": 1, "maximum": 200, "default": 50},
            },
        },
        "annotations": _RO,
    },
    {
        "name": "get_funding_history",
        "description": "Get hourly historical funding rates for a market, oldest first, as rows under one list of columns, with their average and sum (up to 168 h / 7 days, cached 5 min in memory).",
        "inputSchema": {
            "type": "object",
            "required": ["symbol"],
            "properties": {
                "symbol": {"type": "string", "description": "Market symbol (e.g. 'BTC', 'XAU'), common name ('bitcoin', 'gold') or numeric market_id."},
                "hours": {"type": "integer", "minimum": 1, "maximum": 168, "default": 24},
            },
        },
        "annotations": _RO,
    },
]

for _t in TOOLS:
    _t["outputSchema"] = OUTPUT_SCHEMAS[_t["name"]]


def client_ip(request: Request) -> str:
    """The visitor's address, for rate limits. X-Real-IP is set by nginx from $remote_addr, which its realip
    module takes from CF-Connecting-IP only for requests that really come from Cloudflare's addresses (see
    deploy/nginx-cloudflare-realip.conf), so it can't be forged; uvicorn listens on 127.0.0.1, so nothing but
    nginx can send it. CF-Connecting-IP alone is the fallback while a server's nginx doesn't set X-Real-IP yet:
    forgeable by whoever reaches the origin directly. Never X-Forwarded-For: its first entry is the client's."""
    for h in ("x-real-ip", "cf-connecting-ip"):
        v = (request.headers.get(h) or "").strip()
        if v:
            return v
    return request.client.host if request.client else "unknown"


class _RateLimiter:
    """Bounded per-IP sliding-window rate limiter (fixed memory ceiling)."""

    def __init__(self, limit: int, window: float = 60.0):
        self.limit = limit
        self.window = window
        self._hits: collections.OrderedDict[str, collections.deque[float]] = collections.OrderedDict()

    def allow(self, ip: str, cost: int = 1) -> bool:
        now = time.monotonic()
        cutoff = now - self.window
        q = self._hits.get(ip)
        if q is None:
            if len(self._hits) >= MAX_TRACKED_IPS:
                self._hits.popitem(last=False)
            q = collections.deque()
            self._hits[ip] = q
        else:
            self._hits.move_to_end(ip)
        while q and q[0] <= cutoff:
            q.popleft()
        if len(q) + cost > self.limit:
            return False
        q.extend([now] * cost)
        return True


class RateLimited(Exception):
    """Told to the agent as it is, like a ValueError; other errors only go to the log."""


class ReadOnlyMCP:
    def __init__(self, api, feed, calendar, config):
        self.api = api
        self.feed = feed
        self.calendar = calendar
        self.config = config
        self._ip_limit = _RateLimiter(IP_RPM_LIMIT)
        self._rest_limit = _RateLimiter(IP_REST_RPM_LIMIT)
        self._rest_total = _RateLimiter(REST_RPM_LIMIT)
        self._candle_cache: collections.OrderedDict[tuple, tuple[float, list]] = collections.OrderedDict()
        self._book_cache: collections.OrderedDict[int, tuple[float, dict]] = collections.OrderedDict()
        self._fund_cache: collections.OrderedDict[tuple, tuple[float, list]] = collections.OrderedDict()
        self._inflight: dict[tuple, asyncio.Future] = {}

    def _network_name(self) -> str:
        u = self.config.LIGHTER_URL
        return "testnet" if "testnet" in u else "robinhood" if "api.rh.lighter" in u else "mainnet"

    def _resolve_market(self, symbol):
        """A market by id, symbol, common name or full name. Never a guess: a name that fits none or several is
        refused with the symbols it may mean, so an agent can't quote the wrong market."""
        s = str(symbol or "").strip()
        if not s:
            raise ValueError("symbol is required")
        if s.isdecimal() and int(s) in self.api.markets:
            return self.api.markets[int(s)]
        markets = list(self.api.markets.values())
        by_symbol = {_norm(m.symbol): m for m in markets}
        up = _norm(s)
        base = up.removesuffix("PERP")
        tries = [up, ALIASES.get(up), base]
        tries += [base.removesuffix(q) for q in ("USDT", "USDC", "USD") if base.endswith(q)]  # BTC-USD, BTC/USDT
        tries += [base + "USD", "1000" + base]  # SAMSUNG is listed as SAMSUNGUSD, PEPE as 1000PEPE
        for t in tries:
            if t and t in by_symbol:
                return by_symbol[t]
        named = [m for m in markets if up and _norm(m.name) == up]
        if len(named) == 1:
            return named[0]
        near = named or [m for m in markets if len(up) >= 3 and (up in _norm(m.symbol) or up in _norm(m.name))]
        near = near or [by_symbol[k] for k in difflib.get_close_matches(up, list(by_symbol), n=3, cutoff=0.7)]
        near = sorted(near, key=lambda m: -(self.feed.stats.get(m.id, {}).get("volume") or m.volume_usd or 0))[:5]
        if near:
            hint = "did you mean " + ", ".join(m.symbol if m.name == m.symbol else f"{m.symbol} ({m.name})" for m in near) + "?"
        else:
            hint = "list_markets finds markets by name"
        raise ValueError(f"unknown market: {s[:40]}; {hint}")

    def _spend(self, ip: str, cost: int):
        """Counts requests about to go to Lighter, against the visitor's share and then everybody's."""
        what = "order book, candle and funding history requests"
        if not self._rest_limit.allow(ip, cost):
            raise RateLimited(f"rate limit: too many {what} from this address ({IP_REST_RPM_LIMIT} a minute); retry in a minute")
        if not self._rest_total.allow("*", cost):
            raise RateLimited(f"rate limit: too many {what} from everybody right now; retry in a minute")

    async def _cached(self, cache: collections.OrderedDict, key, ttl: float, loader, ip: str, cost: int = 1):
        now = time.monotonic()
        hit = cache.get(key)
        if hit and now - hit[0] < ttl:
            cache.move_to_end(key)
            return hit[1]
        fut = self._inflight.get(key)
        if fut is not None:
            return await asyncio.shield(fut)  # one caller going away must not cancel it for the others
        self._spend(ip, cost)
        fut = asyncio.get_running_loop().create_future()
        self._inflight[key] = fut
        try:
            val = await loader()
            if len(cache) >= MAX_CACHE_ENTRIES:
                cache.popitem(last=False)
            cache[key] = (time.monotonic(), val)
            fut.set_result(val)
            return val
        except Exception as e:
            fut.set_exception(e)
            fut.exception()  # marks it retrieved: no "never retrieved" warning when nobody else was waiting
            raise
        except asyncio.CancelledError:  # or whoever waits for this answer would wait forever
            fut.set_exception(RuntimeError("the request was cancelled"))
            fut.exception()
            raise
        finally:
            self._inflight.pop(key, None)

    def _market_row(self, m) -> dict:
        st = self.feed.stats.get(m.id, {})
        bid, ask = st.get("bid") or 0.0, st.get("ask") or 0.0
        mark = st.get("mark") or m.last_price
        mid = (bid + ask) / 2 if bid > 0 and ask > 0 else mark
        spread_bps = round((ask - bid) / mid * 10000, 2) if bid > 0 and ask > 0 and mid > 0 else None
        fr = st.get("funding")  # PriceFeed's keys: funding (% per hour), volume (24h, USD), oi (open interest, USD)
        return {
            "market_id": m.id,
            "symbol": m.symbol,
            "name": m.name,
            "asset_type": m.asset_type,
            "mark": mark,
            "change_24h_pct": round(st["change"], 2) if st.get("change") is not None else None,
            "high_24h": st.get("high") or None,
            "low_24h": st.get("low") or None,
            "index": st.get("index") or None,
            "bid": bid or None,
            "ask": ask or None,
            "spread_bps": spread_bps,
            "funding_rate_1h_pct": fr,
            "funding_rate_apr_pct": round(fr * 24 * 365, 2) if fr is not None else None,
            "volume_24h_usd": round(st.get("volume") or m.volume_usd or 0.0, 2),
            "open_interest_usd": round(st["oi"], 2) if st.get("oi") else None,
            "max_leverage": m.max_leverage,
            "min_base": m.min_base,
            "min_quote": m.min_quote,
            "price_decimals": m.price_decimals,
            "size_decimals": m.size_decimals,
        }

    async def _call_tool(self, name: str, args: dict, ip: str):
        args = args or {}
        if name == "list_markets":
            q = _norm(args.get("query"))
            atype = str(args.get("asset_type") or "").strip().upper()
            sort_by = str(args.get("sort") or "volume").lower()
            if sort_by not in ("volume", "gainers", "losers", "open_interest"):
                raise ValueError("sort must be 'volume', 'gainers', 'losers', or 'open_interest'")
            min_volume = float(args.get("min_volume_usd") or 0)
            limit = max(1, min(100, int(args.get("limit") or 20)))
            rows = []
            for m in self.api.markets.values():
                if atype and (m.asset_type or "").upper() != atype:
                    continue
                if q and q not in _norm(m.symbol) and q not in _norm(m.name) and ALIASES.get(q) != m.symbol.upper():
                    continue
                row = self._market_row(m)
                if row["volume_24h_usd"] >= min_volume:
                    rows.append(row)
            if sort_by in ("gainers", "losers"):
                sign = 1 if sort_by == "gainers" else -1
                rows = [r for r in rows if (r["change_24h_pct"] or 0) * sign > 0]
                rows.sort(key=lambda r: -abs(r["change_24h_pct"]))
            else:
                rows.sort(key=lambda r: -(r["volume_24h_usd" if sort_by == "volume" else "open_interest_usd"] or 0.0))
            total, rows = len(rows), rows[:limit]
            if str(args.get("detail") or "brief").lower() != "full":
                rows = [{k: r[k] for k in _BRIEF_ROW if k != "name" or r["name"] != r["symbol"]} for r in rows]
            return {"network": self._network_name(), "total": total, "returned": len(rows), "markets": rows}

        if name == "get_ticker":
            m = self._resolve_market(args.get("symbol"))
            return {"network": self._network_name(), "updated_at": self.feed.updated_at, **self._market_row(m)}

        if name == "get_funding_rates":
            sort_by = str(args.get("sort") or "abs").lower()
            limit = max(1, min(100, int(args.get("limit") or 20)))
            rows = []
            for m in self.api.markets.values():
                fr = self.feed.stats.get(m.id, {}).get("funding")
                if fr is None:
                    continue
                rows.append({
                    "market_id": m.id, "symbol": m.symbol,
                    "funding_rate_1h_pct": fr, "funding_rate_apr_pct": round(fr * 24 * 365, 2),
                    "mark": self.feed.stats.get(m.id, {}).get("mark") or m.last_price,
                })
            if sort_by == "highest":
                rows.sort(key=lambda r: -r["funding_rate_1h_pct"])
            elif sort_by == "lowest":
                rows.sort(key=lambda r: r["funding_rate_1h_pct"])
            else:
                rows.sort(key=lambda r: -abs(r["funding_rate_1h_pct"]))
            return {"network": self._network_name(), "rates": rows[:limit]}

        if name == "get_economic_calendar":
            days_back = max(0, min(35, int(args.get("days_back") if args.get("days_back") is not None else 1)))
            days_ahead = max(1, min(30, int(args.get("days_ahead") or 7)))
            impact = str(args.get("impact") or "").strip().lower()
            now = time.time()
            lo, hi = now - days_back * 86400, now + days_ahead * 86400
            listing = self.calendar.listing(days_back=days_back)
            events = listing.get("events", []) if isinstance(listing, dict) else listing
            out = []
            for e in events:
                ts = e.get("ts") or 0
                if ts and (ts < lo or ts > hi):
                    continue
                if impact and str(e.get("impact") or "").lower() != impact:
                    continue
                # what an agent reads, without the ids and the empty fields
                row = {"time_utc": time.strftime("%Y-%m-%dT%H:%MZ", time.gmtime(ts))}
                row.update({k: e[k] for k in ("title", "country", "impact", "forecast", "previous", "actual", "assets", "when", "approx", "amount", "pays") if e.get(k)})
                out.append(row)
            limit = max(1, min(100, int(args.get("limit") or 40)))
            total = len(out)
            if total > limit:  # the least important go first, whatever their day
                rank = {"high": 0, "medium": 1}
                out = sorted(sorted(out, key=lambda e: rank.get(str(e.get("impact")).lower(), 2))[:limit], key=lambda e: e["time_utc"])
            return {"total": total, "returned": len(out), "events": out}

        if name == "get_network_status":
            t = sorted(self.api.timings)
            return {
                "network": self._network_name(),
                "lighter_url": self.config.LIGHTER_URL,
                "location": self.config.SERVER_LOCATION or None,
                "ws_ping_ms": self.feed.latency_ms,
                "api_median_ms": round(t[len(t) // 2], 1) if t else None,
                "markets": len(self.api.markets),
                "feed_age_sec": round(max(0.0, time.time() - self.feed.updated_at), 2) if self.feed.updated_at else None,
            }

        if name == "preview_order":
            return self._preview_order(args)

        if name == "get_orderbook":
            m = self._resolve_market(args.get("symbol"))
            depth = max(1, min(25, int(args.get("depth") or 10)))
            ob = await self._cached(self._book_cache, ("book", m.id), BOOK_TTL, lambda: self.api.orderbook(m.id, depth=25), ip)
            asks, bids = ([[p, round(q, m.size_decimals)] for p, q in ob[k][:depth]] for k in ("asks", "bids"))
            spread = round(asks[0][0] - bids[0][0], m.price_decimals) if asks and bids else None
            return {"market_id": m.id, "symbol": m.symbol, "spread": spread, "asks": asks, "bids": bids, "ts": ob["ts"]}

        if name == "get_candles":
            m = self._resolve_market(args.get("symbol"))
            res = str(args.get("resolution") or "1h")
            count = max(1, min(200, int(args.get("count") or 50)))
            if res not in candles_mod.APPROX_SECS:
                raise ValueError(f"unsupported resolution: {res}; use one of {', '.join(candles_mod.TIMEFRAMES)}")
            size = 50 if count <= 50 else 200  # one of two lengths, so that different counts share a cached answer

            async def load():
                # Keep api._candle_cache bounded so varied MCP queries cannot grow RAM unbounded.
                if len(self.api._candle_cache) > 64:
                    for k, _ in sorted(self.api._candle_cache.items(), key=lambda kv: kv[1][0])[:32]:
                        self.api._candle_cache.pop(k, None)
                return await self.api.candles(m.id, res, count=size)

            pages = -(-min(candles_mod.source_needed(res, size)[1], 4000) // candles_mod.PAGE)  # requests it takes
            bars = (await self._cached(self._candle_cache, ("candles", m.id, res, size), CANDLES_TTL, load, ip, pages))[-count:]
            first = bars[0]["open"] if bars else 0
            return {
                "market_id": m.id, "symbol": m.symbol, "resolution": res,
                "change_pct": round((bars[-1]["close"] / first - 1) * 100, 2) if first else None,
                "high": max((b["high"] for b in bars), default=None),
                "low": min((b["low"] for b in bars), default=None),
                "columns": CANDLE_COLUMNS,
                "rows": [[b["time"], b["open"], b["high"], b["low"], b["close"], float(f"{b.get('volume') or 0:.6g}")] for b in bars],
            }

        if name == "get_funding_history":
            m = self._resolve_market(args.get("symbol"))
            hours = max(1, min(168, int(args.get("hours") or 24)))
            week = await self._cached(self._fund_cache, ("fund", m.id), FUNDING_HIST_TTL, lambda: self.api.fundings(m.id, 168), ip)
            rows = [[r["t"], r["rate"]] for r in week if r["t"] >= time.time() - hours * 3600]
            total = sum(r[1] for r in rows)
            return {
                "market_id": m.id, "symbol": m.symbol, "hours": hours,
                "avg_rate_1h_pct": round(total / len(rows), 6) if rows else None,
                "sum_pct": round(total, 6) if rows else None,
                "columns": FUNDING_COLUMNS, "rows": rows,
            }

        raise ValueError(f"unknown tool: {name}")

    def _preview_order(self, args: dict) -> dict:
        """The order ticket's numbers for an order nobody sends: the same sizing as plan_order in main.py and the
        same margin, fee, liquidation and SL/TP formulas as the ticket (frontend/formulas.js). There's no account
        here, so the fees are the market's listing (what a Standard account pays) and the liquidation is the
        isolated one: the order on its own margin, no other position."""
        m = self._resolve_market(args.get("symbol"))
        side_str = str(args.get("side") or "").lower()
        if side_str not in ("buy", "sell"):
            raise ValueError("side must be 'buy' or 'sell'")
        side = 1 if side_str == "buy" else -1
        kind = str(args.get("kind") or "market").lower()
        if kind not in ("market", "limit", "scale"):
            raise ValueError("kind must be 'market', 'limit', or 'scale'")
        unit = str(args.get("unit") or "usd").lower()
        if unit not in ("usd", "base", "risk_usd"):
            raise ValueError("unit must be 'usd', 'base', or 'risk_usd'")
        raw_size = float(args.get("size") or 0)
        if not raw_size > 0:
            raise ValueError("size must be positive")
        post_only = bool(args.get("post_only"))
        sl = float(args["sl_price"]) if args.get("sl_price") is not None else None
        tp = float(args["tp_price"]) if args.get("tp_price") is not None else None
        slip_bps = float(args.get("slippage_bps") if args.get("slippage_bps") is not None else 50.0)
        if not 0 <= slip_bps <= 1000:
            raise ValueError("slippage_bps must be between 0 and 1000")

        st = self.feed.stats.get(m.id, {})
        quote = (st.get("ask") if side > 0 else st.get("bid")) or st.get("mark") or m.last_price
        if not quote or quote <= 0:
            raise ValueError(f"no live price available for {m.symbol}")

        errors, warnings = [], []
        prices = shares = None
        if kind == "limit":
            if not float(args.get("price") or 0) > 0:
                raise ValueError("limit orders require a positive price")
            ref = m.round_price(float(args["price"]))
        elif kind == "scale":  # main.py scale_prices: even steps, each level a share of the quantity
            if unit == "risk_usd":
                raise ValueError("scale orders take unit 'usd' or 'base', not 'risk_usd'")
            if sl is not None or tp is not None:
                raise ValueError("scale orders can't carry SL/TP: add them once the levels fill")
            s_from, s_to = float(args.get("scale_from") or 0), float(args.get("scale_to") or 0)
            n = int(args.get("scale_count") or 5)
            dist = str(args.get("scale_dist") or "even").lower()
            if s_from <= 0 or s_to <= 0 or s_from == s_to:
                raise ValueError("scale orders require distinct positive scale_from and scale_to")
            if not 2 <= n <= 20:
                raise ValueError("scale_count must be between 2 and 20")
            if dist not in ("even", "low", "high"):
                raise ValueError("scale_dist must be 'even', 'low', or 'high'")
            lo, hi = sorted((s_from, s_to))
            prices = [m.round_price(lo + (hi - lo) * i / (n - 1)) for i in range(n)]
            weights = {"low": list(range(n, 0, -1)), "high": list(range(1, n + 1))}.get(dist, [1] * n)
            shares = [w / sum(weights) for w in weights]
            ref = sum(p * w for p, w in zip(prices, shares))
        else:
            ref = quote

        # sizing, as plan_order
        if unit == "base":
            size = raw_size
        elif unit == "risk_usd":
            if sl is None or sl == ref:
                raise ValueError("unit='risk_usd' requires an sl_price away from the entry")
            size = raw_size / abs(ref - sl)
        else:
            size = raw_size / ref
        size = round(size, m.size_decimals)
        if size <= 0:
            raise ValueError("size is below the market's precision")

        levels = None
        if prices:
            levels, left = [], size
            for i, (p, share) in enumerate(zip(prices, shares)):
                qty = round(left if i == len(prices) - 1 else size * share, m.size_decimals)
                left -= qty
                if qty < m.min_base or qty * p < m.min_quote:
                    errors.append(f"scale level {qty:g} {m.symbol} at {p:g} is below the exchange minimum "
                                  f"({m.min_base:g} {m.symbol} or {m.min_quote:g} USD): use fewer orders or a larger size")
                levels.append({"price": p, "size_base": qty, "notional_usd": round(qty * p, 2)})
            if (side > 0 and hi >= quote) or (side < 0 and lo <= quote):
                warnings.append("part of the range is on the other side of the market: those levels would fill at once")
        elif size < m.min_base or size * ref < m.min_quote:
            errors.append(f"{size:g} {m.symbol} (${size * ref:,.2f}) is below the exchange minimum "
                          f"({m.min_base:g} {m.symbol} or {m.min_quote:g} USD)")

        notional = size * ref
        max_lev = m.max_leverage or 0
        lev = float(args["leverage"]) if args.get("leverage") is not None else (m.default_leverage or 1.0)
        if lev < 1 or (max_lev and lev > max_lev):
            errors.append(f"leverage {lev:g}x is outside 1x..{max_lev:g}x for {m.symbol}")
            lev = max(1.0, min(lev, max_lev or lev))
        margin = notional / lev  # Formulas.orderMargin
        # Formulas.isolatedLiquidation: margin + (liq - entry) x size = mmf x |size| x liq
        signed = side * size
        liq = (ref * signed - margin) / (signed - m.mmf * size) if size else None
        liq = m.round_price(liq) if liq and liq > 0 else None
        # the ticket's fee: maker only for a post-only limit, taker otherwise (scale included)
        maker = kind == "limit" and post_only
        rate = m.maker_fee if maker else m.taker_fee

        out = {
            "network": self._network_name(),
            "market_id": m.id,
            "symbol": m.symbol,
            "side": side_str,
            "kind": kind,
            "entry_price": m.round_price(ref),
            "size_base": size,
            "notional_usd": round(notional, 2),
            "leverage": lev,
            "margin_required_usd": round(margin, 2),
            "est_liq_price": liq,
            "liq_basis": "isolated: this order on its own margin, no other position",
            "fee_usd": round(notional * rate, 4),
            "fee_rate_pct": round(rate * 100, 4),
            "fee_basis": "the market's listed fee, what a Standard account pays; Premium plans pay their own rates",
        }
        if kind == "market":
            out["slippage_bps"] = slip_bps
            out["worst_price"] = m.round_price(ref * (1 + side * slip_bps / 10000))
        if levels:
            out["scale_levels"] = levels

        def outcome(is_sl, trigger):  # Formulas.sltpOutcome: USD and % of margin at the trigger
            sign = side * (1 if is_sl else -1)
            return round(sign * (ref - trigger) * size, 2), round((1 - trigger / ref) * 100 * sign * lev, 2)

        risk_usd = reward_usd = None
        if sl is not None:
            sl_r = m.round_price(sl)
            if (side > 0 and sl_r >= ref) or (side < 0 and sl_r <= ref):
                errors.append(f"sl_price {sl_r:g} must be {'below' if side > 0 else 'above'} the entry ({out['entry_price']:g})")
            else:
                risk_usd, pct = outcome(True, sl_r)
                out.update(sl_price=sl_r, sl_dist_pct=round(abs(ref - sl_r) / ref * 100, 3), risk_usd=risk_usd, sl_margin_pct=-pct)
                # Formulas.slBeyondLiquidation: a stop past the liquidation price never fires in time
                if liq and (sl_r < liq if side > 0 else sl_r > liq):
                    warnings.append(f"the stop {sl_r:g} is beyond the estimated liquidation {liq:g}: the position would be liquidated first")
        if tp is not None:
            tp_r = m.round_price(tp)
            if (side > 0 and tp_r <= ref) or (side < 0 and tp_r >= ref):
                errors.append(f"tp_price {tp_r:g} must be {'above' if side > 0 else 'below'} the entry ({out['entry_price']:g})")
            else:
                reward_usd, pct = outcome(False, tp_r)
                out.update(tp_price=tp_r, tp_dist_pct=round(abs(tp_r - ref) / ref * 100, 3), reward_usd=reward_usd, tp_margin_pct=pct)
        if risk_usd and reward_usd:
            out["rr_ratio"] = round(reward_usd / risk_usd, 2)
        out.update(valid=not errors, errors=errors, warnings=warnings)
        if not errors:
            fields = {"side": side_str, "kind": kind, "size": raw_size, "unit": unit}
            if kind == "limit":
                fields.update(price=ref, post=int(post_only))
            if kind == "scale":
                fields.update({"from": m.round_price(s_from), "to": m.round_price(s_to), "n": n, "dist": dist})
            fields.update(sl=out.get("sl_price"), tp=out.get("tp_price"), lev=lev if args.get("leverage") is not None else None)
            url = self._ticket_url(m, fields)
            if url:
                out["ticket_url"] = url
        return out

    def _ticket_url(self, m, fields: dict):
        """This site's page of the market with an order for its ticket (openOrderLink in app.js). The order is after the
        #, which browsers keep to themselves: it's in no server's log. None on a network whose own address isn't
        set: the default one is mainnet's, another market with the same name."""
        site = self.config.SITE_URL
        if self._network_name() != "mainnet" and site == "https://lighterdeck.xyz":
            return None
        q = urllib.parse.urlencode({k: f"{v:.12g}" if isinstance(v, (int, float)) else v for k, v in fields.items() if v is not None})
        return f"{site}/trade/{urllib.parse.quote(m.symbol, safe='')}#order?{q}"

    async def _handle_rpc(self, msg: dict, ip: str):
        if not isinstance(msg, dict) or msg.get("jsonrpc") != "2.0" or not isinstance(msg.get("method"), str):
            return {"jsonrpc": "2.0", "id": msg.get("id") if isinstance(msg, dict) else None,
                    "error": {"code": -32600, "message": "Invalid Request"}}
        req_id = msg.get("id")
        method = msg["method"]
        params = msg.get("params") or {}
        if not isinstance(params, dict):
            return {"jsonrpc": "2.0", "id": req_id, "error": {"code": -32602, "message": "Invalid params"}}

        # Notifications (no id) get no JSON-RPC response body.
        if req_id is None and method.startswith("notifications/"):
            return None

        if method == "initialize":
            return {"jsonrpc": "2.0", "id": req_id, "result": {
                "protocolVersion": asked if (asked := params.get("protocolVersion")) in PROTOCOL_VERSIONS else PROTOCOL_VERSION,
                "capabilities": {"tools": {}},
                "serverInfo": SERVER_INFO,
                "instructions": INSTRUCTIONS,
            }}
        if method == "ping":
            return {"jsonrpc": "2.0", "id": req_id, "result": {}}
        if method == "tools/list":
            return {"jsonrpc": "2.0", "id": req_id, "result": {"tools": TOOLS}}
        if method == "tools/call":
            name = params.get("name")
            arguments = params.get("arguments") or {}
            try:
                data = await self._call_tool(name, arguments, ip)
                # the same answer twice: as text for every client, structured for the ones that read outputSchema
                return {"jsonrpc": "2.0", "id": req_id, "result": {
                    "content": [{"type": "text", "text": json.dumps(data, separators=(",", ":"), allow_nan=False)}],
                    "structuredContent": data,
                    "isError": False,
                }}
            except Exception as e:
                told = isinstance(e, (ValueError, TypeError, OverflowError, RateLimited))
                if not told:  # Lighter not answering, or a bug: the details stay in our log
                    log.warning("mcp %s failed: %s", name, e)
                return {"jsonrpc": "2.0", "id": req_id, "result": {
                    "content": [{"type": "text", "text": str(e) if told else "this data isn't available right now, try again shortly"}],
                    "isError": True,
                }}
        return {"jsonrpc": "2.0", "id": req_id, "error": {"code": -32601, "message": f"Method not found: {method}"}}

    async def handle_get(self, request: Request):
        # Streamable HTTP: a GET that asks for a server-to-client SSE stream gets 405, as this server never opens
        # one. A plain GET (a browser, someone curious) gets a short description instead.
        if "text/event-stream" in request.headers.get("accept", ""):
            return Response(status_code=405, headers={**CORS_HEADERS, "Allow": "POST, OPTIONS"})
        return JSONResponse({
            "name": SERVER_INFO["name"],
            "version": SERVER_INFO["version"],
            "protocol": "mcp-streamable-http",
            "protocolVersion": PROTOCOL_VERSION,
            "read_only": True,
            "network": self._network_name(),
            "tools": [t["name"] for t in TOOLS],
        }, headers=CORS_HEADERS)

    @staticmethod
    def _too_many():
        return JSONResponse(
            {"jsonrpc": "2.0", "id": None, "error": {"code": -32000, "message": f"Rate limit exceeded ({IP_RPM_LIMIT}/min per IP)"}},
            status_code=429, headers={**CORS_HEADERS, "Retry-After": "10"},
        )

    async def handle_post(self, request: Request):
        ip = client_ip(request)
        if not self._ip_limit.allow(ip):
            return self._too_many()
        raw = await request.body()
        if len(raw) > MAX_BODY_BYTES:
            return JSONResponse(
                {"jsonrpc": "2.0", "id": None, "error": {"code": -32600, "message": "Payload too large"}},
                status_code=413, headers=CORS_HEADERS,
            )
        try:
            payload = json.loads(raw)
        except Exception:
            return JSONResponse(
                {"jsonrpc": "2.0", "id": None, "error": {"code": -32700, "message": "Parse error"}},
                status_code=400, headers=CORS_HEADERS,
            )
        if isinstance(payload, list):
            if not payload or len(payload) > 10:
                return JSONResponse(
                    {"jsonrpc": "2.0", "id": None, "error": {"code": -32600, "message": "Batch size must be 1..10"}},
                    status_code=400, headers=CORS_HEADERS,
                )
            if len(payload) > 1 and not self._ip_limit.allow(ip, len(payload) - 1):  # the first is already counted
                return self._too_many()
            replies = [r for r in await asyncio.gather(*(self._handle_rpc(m, ip) for m in payload)) if r is not None]
            return Response(status_code=202, headers=CORS_HEADERS) if not replies else JSONResponse(replies, headers=CORS_HEADERS)
        reply = await self._handle_rpc(payload, ip)
        return Response(status_code=202, headers=CORS_HEADERS) if reply is None else JSONResponse(reply, headers=CORS_HEADERS)
