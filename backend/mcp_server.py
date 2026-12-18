"""Lightweight, read-only MCP (Model Context Protocol) server mounted at /mcp.

Zero extra processes and zero third-party MCP dependencies: implements Streamable HTTP
(JSON-RPC 2.0, protocols 2025-03-26 to 2025-11-25) directly inside FastAPI, serving market/ticker/funding/
calendar/status tools straight from in-memory WebSocket caches (<1 ms, 0 Lighter REST calls)
and protecting REST-backed tools (orderbook, candles, funding history) with bounded TTL
caches, single-flight deduplication, and per-IP rate limits.
"""
import asyncio
import collections
import json
import time

from fastapi import Request
from fastapi.responses import JSONResponse, Response

# Versions this server speaks: initialize echoes the client's if listed, else offers the newest. The part
# used here (tools, plain JSON replies, no server-to-client stream) is the same in all three.
PROTOCOL_VERSIONS = ("2025-11-25", "2025-06-18", "2025-03-26")
PROTOCOL_VERSION = PROTOCOL_VERSIONS[0]
SERVER_INFO = {"name": "lighterdeck", "version": "1.0.0"}
INSTRUCTIONS = (
    "Read-only market data and economic calendar for Lighter perpetuals (LighterDeck). "
    "Live tickers, markets, funding rates, and calendar are served from in-memory WebSocket caches."
)

# Strict bounds for low RAM (1 GB VPS) and Lighter rate-limit protection.
MAX_BODY_BYTES = 16_384
MAX_TRACKED_IPS = 512
IP_RPM_LIMIT = 30          # total MCP JSON-RPC calls / min / IP
IP_REST_RPM_LIMIT = 10     # REST-backed tool calls (orderbook/candles/funding_history) / min / IP
BOOK_TTL = 2.0             # seconds
FUNDING_HIST_TTL = 300.0   # 5 minutes
MAX_CACHE_ENTRIES = 32

CORS_HEADERS = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Accept, Mcp-Session-Id, Mcp-Protocol-Version",
    "Cache-Control": "no-store",
}

_RO = {"readOnlyHint": True, "destructiveHint": False, "idempotentHint": True, "openWorldHint": False}

TOOLS = [
    {
        "name": "list_markets",
        "description": "List active Lighter perpetual markets sorted by 24h USD volume with live mark/bid/ask, funding rate, and leverage (served from memory, <1 ms).",
        "inputSchema": {
            "type": "object",
            "properties": {
                "query": {"type": "string", "description": "Optional symbol/name filter (e.g. 'BTC', 'ETH', 'NVDA')."},
                "asset_type": {"type": "string", "description": "Optional asset_type filter (e.g. 'CRYPTO', 'RWA')."},
                "limit": {"type": "integer", "minimum": 1, "maximum": 100, "default": 50},
            },
        },
        "annotations": _RO,
    },
    {
        "name": "get_ticker",
        "description": "Get live ticker stats (mark, index, bid, ask, spread bps, hourly/annualized funding, 24h volume, open interest in USD, market precision) for one perpetual market (served from memory, <1 ms).",
        "inputSchema": {
            "type": "object",
            "required": ["symbol"],
            "properties": {
                "symbol": {"type": "string", "description": "Market symbol (e.g. 'BTC', 'ETH') or numeric market_id."},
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
        "description": "Simulate/preview a perpetual order (market, limit, or scale) using Lighter's exact market precision, minimums, margin, estimated fees, liquidation price, SL/TP PnL, and R:R ratio (100% in memory, <1 ms, no order is sent).",
        "inputSchema": {
            "type": "object",
            "required": ["symbol", "side", "size"],
            "properties": {
                "symbol": {"type": "string", "description": "Market symbol (e.g. 'BTC', 'ETH') or numeric market_id."},
                "side": {"type": "string", "enum": ["buy", "sell"]},
                "kind": {"type": "string", "enum": ["market", "limit", "scale"], "default": "market"},
                "size": {"type": "number", "exclusiveMinimum": 0, "description": "Order size interpreted according to 'unit'."},
                "unit": {"type": "string", "enum": ["usd", "base", "risk_usd"], "default": "usd", "description": "'risk_usd' sizes the position so hitting sl_price loses 'size' USD (requires sl_price)."},
                "price": {"type": "number", "exclusiveMinimum": 0, "description": "Limit price (required when kind='limit')."},
                "leverage": {"type": "number", "minimum": 1, "description": "Leverage for margin & est. liquidation calc (defaults to market default)."},
                "sl_price": {"type": "number", "exclusiveMinimum": 0, "description": "Optional stop-loss price."},
                "tp_price": {"type": "number", "exclusiveMinimum": 0, "description": "Optional take-profit price."},
                "slippage_bps": {"type": "number", "minimum": 0, "maximum": 1000, "default": 50, "description": "Max slippage in bps for market orders."},
                "scale_from": {"type": "number", "exclusiveMinimum": 0, "description": "Start price for kind='scale'."},
                "scale_to": {"type": "number", "exclusiveMinimum": 0, "description": "End price for kind='scale'."},
                "scale_count": {"type": "integer", "minimum": 2, "maximum": 20, "default": 5},
                "scale_dist": {"type": "string", "enum": ["even", "low", "high"], "default": "even"},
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
                "symbol": {"type": "string", "description": "Market symbol (e.g. 'BTC') or numeric market_id."},
                "depth": {"type": "integer", "minimum": 1, "maximum": 25, "default": 10},
            },
        },
        "annotations": _RO,
    },
    {
        "name": "get_candles",
        "description": "Get OHLCV candles for a market (native: 1m, 5m, 15m, 30m, 1h, 4h, 12h, 1d; derived: 3m, 2h, 8h, 3d, 1w, 1M; cached in memory).",
        "inputSchema": {
            "type": "object",
            "required": ["symbol"],
            "properties": {
                "symbol": {"type": "string", "description": "Market symbol (e.g. 'BTC') or numeric market_id."},
                "resolution": {"type": "string", "default": "1h"},
                "count": {"type": "integer", "minimum": 1, "maximum": 200, "default": 50},
            },
        },
        "annotations": _RO,
    },
    {
        "name": "get_funding_history",
        "description": "Get hourly historical funding rates for a market (up to 168 h / 7 days, cached 5 min in memory).",
        "inputSchema": {
            "type": "object",
            "required": ["symbol"],
            "properties": {
                "symbol": {"type": "string", "description": "Market symbol (e.g. 'BTC') or numeric market_id."},
                "hours": {"type": "integer", "minimum": 1, "maximum": 168, "default": 24},
            },
        },
        "annotations": _RO,
    },
]

REST_TOOLS = {"get_orderbook", "get_candles", "get_funding_history"}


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

    def allow(self, ip: str) -> bool:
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
        if len(q) >= self.limit:
            return False
        q.append(now)
        return True


class ReadOnlyMCP:
    def __init__(self, api, feed, calendar, config):
        self.api = api
        self.feed = feed
        self.calendar = calendar
        self.config = config
        self._ip_limit = _RateLimiter(IP_RPM_LIMIT)
        self._rest_limit = _RateLimiter(IP_REST_RPM_LIMIT)
        self._book_cache: collections.OrderedDict[int, tuple[float, dict]] = collections.OrderedDict()
        self._fund_cache: collections.OrderedDict[tuple[int, int], tuple[float, list]] = collections.OrderedDict()
        self._inflight: dict[tuple, asyncio.Future] = {}

    def _network_name(self) -> str:
        u = self.config.LIGHTER_URL
        return "testnet" if "testnet" in u else "robinhood" if "api.rh.lighter" in u else "mainnet"

    def _resolve_market(self, symbol):
        s = str(symbol or "").strip()
        if not s:
            raise ValueError("symbol is required")
        if s.isdigit():
            m = self.api.markets.get(int(s))
            if m:
                return m
        up = s.upper()
        for m in self.api.markets.values():
            if m.symbol.upper() == up:
                return m
        raise ValueError(f"unknown market: {symbol}")

    async def _cached(self, cache: collections.OrderedDict, key, ttl: float, loader):
        now = time.monotonic()
        hit = cache.get(key)
        if hit and now - hit[0] < ttl:
            cache.move_to_end(key)
            return hit[1]
        fut = self._inflight.get(key)
        if fut is not None:
            return await fut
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
        if name in REST_TOOLS and not self._rest_limit.allow(ip):
            raise RuntimeError("rate limit exceeded for REST-backed tools (10/min per IP); retry shortly")

        if name == "list_markets":
            q = str(args.get("query") or "").strip().upper()
            atype = str(args.get("asset_type") or "").strip().upper()
            limit = max(1, min(100, int(args.get("limit") or 50)))
            rows = []
            for m in self.api.markets.values():
                if atype and (m.asset_type or "").upper() != atype:
                    continue
                if q and q not in m.symbol.upper() and q not in (m.name or "").upper():
                    continue
                rows.append(self._market_row(m))
            rows.sort(key=lambda r: -(r["volume_24h_usd"] or 0.0))
            return {"network": self._network_name(), "total": len(rows), "markets": rows[:limit]}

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
                out.append(e)
            return {"count": len(out), "events": out[:100]}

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
            ob = await self._cached(self._book_cache, ("book", m.id), BOOK_TTL, lambda: self.api.orderbook(m.id, depth=25))
            asks, bids = ob["asks"][:depth], ob["bids"][:depth]
            spread = round(asks[0][0] - bids[0][0], m.price_decimals) if asks and bids else None
            return {"market_id": m.id, "symbol": m.symbol, "spread": spread, "asks": asks, "bids": bids, "ts": ob["ts"]}

        if name == "get_candles":
            m = self._resolve_market(args.get("symbol"))
            res = str(args.get("resolution") or "1h")
            count = max(1, min(200, int(args.get("count") or 50)))
            # Keep api._candle_cache bounded so varied MCP queries cannot grow RAM unbounded.
            if len(self.api._candle_cache) > 64:
                oldest = sorted(self.api._candle_cache.items(), key=lambda kv: kv[1][0])[:32]
                for k, _ in oldest:
                    self.api._candle_cache.pop(k, None)
            try:
                bars = await self.api.candles(m.id, res, count=count)
            except KeyError:
                raise ValueError(f"unsupported resolution: {res}")
            return {"market_id": m.id, "symbol": m.symbol, "resolution": res, "candles": bars}

        if name == "get_funding_history":
            m = self._resolve_market(args.get("symbol"))
            hours = max(1, min(168, int(args.get("hours") or 24)))
            rows = await self._cached(self._fund_cache, ("fund", m.id, hours), FUNDING_HIST_TTL, lambda: self.api.fundings(m.id, hours))
            return {"market_id": m.id, "symbol": m.symbol, "hours": hours, "history": rows}

        raise ValueError(f"unknown tool: {name}")

    def _preview_order(self, args: dict) -> dict:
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
        if raw_size <= 0:
            raise ValueError("size must be positive")

        st = self.feed.stats.get(m.id, {})
        mark = st.get("mark") or m.last_price
        quote = (st.get("ask") if side > 0 else st.get("bid")) or mark
        if not quote or quote <= 0:
            raise ValueError(f"no live price available for {m.symbol}")

        sl = float(args["sl_price"]) if args.get("sl_price") is not None else None
        tp = float(args["tp_price"]) if args.get("tp_price") is not None else None
        slip_bps = float(args.get("slippage_bps") if args.get("slippage_bps") is not None else 50.0)
        if slip_bps < 0 or slip_bps > 1000:
            raise ValueError("slippage_bps must be between 0 and 1000")

        scale_levels = None
        if kind == "limit":
            if args.get("price") is None or float(args["price"]) <= 0:
                raise ValueError("limit orders require a positive price")
            ref = m.round_price(float(args["price"]))
        elif kind == "scale":
            s_from = float(args.get("scale_from") or 0)
            s_to = float(args.get("scale_to") or 0)
            s_count = int(args.get("scale_count") or 5)
            s_dist = str(args.get("scale_dist") or "even").lower()
            if s_from <= 0 or s_to <= 0 or s_from == s_to:
                raise ValueError("scale orders require distinct positive scale_from and scale_to")
            if not 2 <= s_count <= 20:
                raise ValueError("scale_count must be between 2 and 20")
            if s_dist not in ("even", "low", "high"):
                raise ValueError("scale_dist must be 'even', 'low', or 'high'")
            lo, hi = min(s_from, s_to), max(s_from, s_to)
            step = (hi - lo) / (s_count - 1)
            prices = [m.round_price(lo + i * step) for i in range(s_count)]
            if s_dist == "even":
                weights = [1.0] * s_count
            elif s_dist == "low":
                weights = [float(s_count - i) for i in range(s_count)]
            else:
                weights = [float(i + 1) for i in range(s_count)]
            wsum = sum(weights)
            ref = sum(p * w for p, w in zip(prices, weights)) / wsum
        else:
            ref = quote

        if unit == "risk_usd":
            if sl is None or sl <= 0:
                raise ValueError("unit='risk_usd' requires sl_price")
            dist = (ref - sl) * side
            if dist <= 0:
                raise ValueError("sl_price must be below entry for buy or above entry for sell")
            size_base = round(raw_size / dist, m.size_decimals)
        elif unit == "usd":
            size_base = round(raw_size / ref, m.size_decimals)
        else:
            size_base = round(raw_size, m.size_decimals)

        errors = []
        if kind == "scale":
            scale_levels = []
            tot_base = 0.0
            tot_usd = 0.0
            for p, w in zip(prices, weights):
                lvl_usd = (size_base * ref) * (w / wsum)
                lvl_base = round(lvl_usd / p, m.size_decimals)
                lvl_notional = round(lvl_base * p, 2)
                tot_base += lvl_base
                tot_usd += lvl_notional
                if lvl_base < m.min_base or lvl_notional < m.min_quote:
                    errors.append(f"scale level @ {p} ({lvl_base} {m.symbol}, ${lvl_notional}) is below minimum ({m.min_base} {m.symbol} / ${m.min_quote})")
                scale_levels.append({"price": p, "size_base": lvl_base, "notional_usd": lvl_notional})
            size_base = round(tot_base, m.size_decimals)
            notional = round(tot_usd, 2)
            ref = m.round_price(tot_usd / size_base) if size_base > 0 else ref
        else:
            notional = round(size_base * ref, 2)
            if size_base < m.min_base:
                errors.append(f"size {size_base} {m.symbol} is below minimum {m.min_base}")
            if notional < m.min_quote:
                errors.append(f"notional ${notional} is below minimum ${m.min_quote}")

        max_lev = m.max_leverage or 20.0
        lev = float(args["leverage"]) if args.get("leverage") is not None else (m.default_leverage or min(10.0, max_lev))
        if lev < 1 or lev > max_lev:
            errors.append(f"leverage {lev}x outside 1x..{max_lev}x for {m.symbol}")
        lev_eff = max(1.0, min(lev, max_lev))
        margin = round(notional / lev_eff, 2)
        mmf = m.mmf or (1.0 / (2.0 * max_lev))
        # Estimated isolated liquidation price: entry * (1 - side * (1/lev - mmf))
        est_liq = m.round_price(max(0.0, ref * (1.0 - side * (1.0 / lev_eff - mmf))))
        fee_rate = m.taker_fee if kind == "market" else m.maker_fee
        est_fee = round(notional * fee_rate, 4)

        out = {
            "valid": len(errors) == 0,
            "errors": errors,
            "network": self._network_name(),
            "market_id": m.id,
            "symbol": m.symbol,
            "side": side_str,
            "kind": kind,
            "entry_price": m.round_price(ref),
            "size_base": size_base,
            "notional_usd": notional,
            "leverage": round(lev_eff, 1),
            "margin_required_usd": margin,
            "est_liq_price": est_liq,
            "est_fee_usd": est_fee,
            "fee_rate_bps": round(fee_rate * 10000, 2),
        }
        if kind == "market":
            slip = slip_bps / 10000.0
            out["worst_price"] = m.round_price(ref * (1.0 + slip if side > 0 else 1.0 - slip))
            out["slippage_bps"] = slip_bps
        if scale_levels is not None:
            out["scale_levels"] = scale_levels

        risk_usd = None
        if sl is not None:
            sl_r = m.round_price(sl)
            if (side > 0 and sl_r >= ref) or (side < 0 and sl_r <= ref):
                errors.append(f"sl_price ({sl_r}) must be {'below' if side > 0 else 'above'} entry ({out['entry_price']})")
            else:
                risk_usd = round(abs(ref - sl_r) * size_base, 2)
                dist_pct = round(abs(ref - sl_r) / ref * 100, 3)
                out["sl_price"] = sl_r
                out["sl_dist_pct"] = dist_pct
                out["risk_usd"] = risk_usd
                out["sl_roe_pct"] = round(-risk_usd / margin * 100, 2) if margin > 0 else None

        reward_usd = None
        if tp is not None:
            tp_r = m.round_price(tp)
            if (side > 0 and tp_r <= ref) or (side < 0 and tp_r >= ref):
                errors.append(f"tp_price ({tp_r}) must be {'above' if side > 0 else 'below'} entry ({out['entry_price']})")
            else:
                reward_usd = round(abs(tp_r - ref) * size_base, 2)
                dist_pct = round(abs(tp_r - ref) / ref * 100, 3)
                out["tp_price"] = tp_r
                out["tp_dist_pct"] = dist_pct
                out["reward_usd"] = reward_usd
                out["tp_roe_pct"] = round(reward_usd / margin * 100, 2) if margin > 0 else None

        if risk_usd and reward_usd:
            out["rr_ratio"] = round(reward_usd / risk_usd, 2)
        out["valid"] = len(errors) == 0
        return out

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
                return {"jsonrpc": "2.0", "id": req_id, "result": {
                    "content": [{"type": "text", "text": json.dumps(data, separators=(",", ":"))}],
                    "isError": False,
                }}
            except Exception as e:
                return {"jsonrpc": "2.0", "id": req_id, "result": {
                    "content": [{"type": "text", "text": str(e)}],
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

    async def handle_post(self, request: Request):
        ip = client_ip(request)
        if not self._ip_limit.allow(ip):
            return JSONResponse(
                {"jsonrpc": "2.0", "id": None, "error": {"code": -32000, "message": "Rate limit exceeded (30/min per IP)"}},
                status_code=429, headers={**CORS_HEADERS, "Retry-After": "10"},
            )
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
            replies = [r for r in await asyncio.gather(*(self._handle_rpc(m, ip) for m in payload)) if r is not None]
            return Response(status_code=202, headers=CORS_HEADERS) if not replies else JSONResponse(replies, headers=CORS_HEADERS)
        reply = await self._handle_rpc(payload, ip)
        return Response(status_code=202, headers=CORS_HEADERS) if reply is None else JSONResponse(reply, headers=CORS_HEADERS)
