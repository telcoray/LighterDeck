"""Read-only MCP endpoint (/mcp) offline tests: zero network, zero Lighter calls."""
import json
import os
import sys
import tempfile
import time
from pathlib import Path
from types import SimpleNamespace

os.environ.update(DATA_DIR=tempfile.mkdtemp(), ENGINE_GO="0", PUBLIC_MODE="1")
sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "backend"))
import lighter_api
import main
from fastapi.testclient import TestClient

m1 = lighter_api.Market({
    "market_id": 1, "symbol": "BTC", "size_decimals": 5, "price_decimals": 1,
    "min_base_amount": "0.0002", "min_quote_amount": "10", "last_trade_price": "90000",
    "daily_quote_token_volume": "500000000", "min_initial_margin_fraction": "200",
})
m2 = lighter_api.Market({
    "market_id": 2, "symbol": "ETH", "size_decimals": 4, "price_decimals": 2,
    "min_base_amount": "0.005", "min_quote_amount": "10", "last_trade_price": "3000",
    "daily_quote_token_volume": "200000000", "min_initial_margin_fraction": "250",
    "default_initial_margin_fraction": "500", "maintenance_margin_fraction": "120", "taker_fee": "0.0200", "maker_fee": "0.0020",
})
main.api.markets = {1: m1, 2: m2}
main.feed.stats = {
    1: {"mark": 90010.0, "index": 90000.0, "bid": 90005.0, "ask": 90015.0, "funding": 0.0012, "change": -3.456, "high": 93000.0, "low": 89000.0, "volume": 5e8, "oi": 1.2e8},
    2: {"mark": 3001.0, "index": 3000.0, "bid": 3000.5, "ask": 3001.5, "funding": -0.0025, "change": 2.0, "high": 3050.0, "low": 2900.0, "volume": 2e8, "oi": 1.5e7},
}
# the stats must carry the keys PriceFeed really writes, or the tests prove nothing about live data
_probe = main.feed.__class__()
_probe._merge({"1": {"market_id": 1, "current_funding_rate": "0.001", "daily_quote_token_volume": "1", "open_interest_usd": "2"}})
assert {"funding", "volume", "oi", "change", "high", "low"} <= set(_probe.stats[1]), _probe.stats[1]
main.feed.updated_at = time.time()
main.feed.ws = SimpleNamespace(latency=0.0125)
main.calendar.listing = lambda days_back=1: {"events": [{"title": "US CPI", "impact": "High", "ts": time.time() + 3600}]}

calls = {"ob": 0, "candles": 0, "fund": 0}
async def fake_ob(mid, depth=14):
    calls["ob"] += 1
    return {"asks": [[90015.0, 2.0]], "bids": [[90005.0, 3.0]], "ts": time.time()}
async def fake_candles(mid, res, count=50):
    calls["candles"] += 1
    return [{"time": 1700000000, "open": 90000, "high": 90100, "low": 89900, "close": 90010, "volume": 10.0}]
async def fake_fundings(mid, hours):
    calls["fund"] += 1
    now = int(time.time()) // 3600 * 3600
    return [{"t": now - 3600 * h, "rate": 0.001} for h in range(hours - 1, -1, -1)]

main.api.orderbook = fake_ob
main.api.candles = fake_candles
main.api.fundings = fake_fundings

import mcp_server
c = TestClient(main.app)
ok = []
def check(name, cond, extra=""):
    ok.append(bool(cond))
    print(("PASS " if cond else "FAIL ") + name, "" if cond else extra)

def fits(v, sch, at="$"):
    """The first place where a reply doesn't match its declared outputSchema, or None (strict clients refuse it)."""
    kinds = sch["type"] if isinstance(sch["type"], list) else [sch["type"]]
    num = isinstance(v, (int, float)) and not isinstance(v, bool)
    okay = {"object": isinstance(v, dict), "array": isinstance(v, list), "string": isinstance(v, str), "boolean": isinstance(v, bool),
            "null": v is None, "number": num, "integer": num and v == int(v)}
    if not any(okay[k] for k in kinds):
        return f"{at}: {v!r} is not {kinds}"
    if isinstance(v, dict):
        odd = [k for k in sch["required"] if k not in v] + [k for k in v if k not in sch["properties"]]
        return f"{at}: {odd}" if odd else next((e for k in v if (e := fits(v[k], sch["properties"][k], f"{at}.{k}"))), None)
    if isinstance(v, list):
        return next((e for i, x in enumerate(v) if (e := fits(x, sch["items"], f"{at}[{i}]"))), None)

misfits, seen = [], set()
def rpc(method, params=None, req_id=1, headers=None):
    body = {"jsonrpc": "2.0", "method": method}
    if req_id is not None:
        body["id"] = req_id
    if params is not None:
        body["params"] = params
    r = c.post("/mcp", json=body, headers=headers or {"cf-connecting-ip": "1.2.3.4"})
    if method == "tools/call" and r.status_code == 200 and not r.json()["result"]["isError"]:  # every reply in this file
        res, name = r.json()["result"], params["name"]
        seen.add(name)
        bad = fits(res["structuredContent"], mcp_server.OUTPUT_SCHEMAS[name])
        if bad or json.loads(res["content"][0]["text"]) != res["structuredContent"]:
            misfits.append((name, bad))
    return r

r = c.get("/mcp")
check("GET /mcp discovery", r.status_code == 200 and r.json()["read_only"] is True and "get_ticker" in r.json()["tools"], r.text)

r = c.get("/mcp", headers={"Accept": "text/event-stream"})
check("GET asking for SSE gets 405", r.status_code == 405, r.status_code)

r = rpc("initialize")
check("initialize", r.status_code == 200 and r.json()["result"]["serverInfo"]["name"] == "lighterdeck", r.text)
r = rpc("initialize", {"protocolVersion": "2025-06-18"})
check("initialize echoes a supported version", r.json()["result"]["protocolVersion"] == "2025-06-18", r.text)
r = rpc("initialize", {"protocolVersion": "1999-01-01"})
check("initialize offers the newest for an unknown version", r.json()["result"]["protocolVersion"] == "2025-11-25", r.text)
r = rpc("tools/list", ["not", "a", "dict"])
check("params that aren't an object -> -32602", r.json()["error"]["code"] == -32602, r.text)

r = rpc("notifications/initialized", req_id=None)
check("notification returns 202", r.status_code == 202, r.status_code)

r = rpc("tools/list")
tools = r.json()["result"]["tools"]
check("tools/list all read-only", len(tools) == 9 and all(t["annotations"]["readOnlyHint"] for t in tools), tools)

r = rpc("tools/call", {"name": "list_markets", "arguments": {"query": "btc"}})
d = json.loads(r.json()["result"]["content"][0]["text"])
check("list_markets from memory", d["total"] == 1 and d["markets"][0]["symbol"] == "BTC" and calls["ob"] == 0, d)

r = rpc("tools/call", {"name": "get_ticker", "arguments": {"symbol": "ETH"}})
d = json.loads(r.json()["result"]["content"][0]["text"])
check("get_ticker from memory", d["symbol"] == "ETH" and d["mark"] == 3001.0 and d["spread_bps"] is not None, d)
check("get_ticker funding, volume, OI", d["funding_rate_1h_pct"] == -0.0025 and d["volume_24h_usd"] == 2e8 and d["open_interest_usd"] == 1.5e7, d)

r = rpc("tools/call", {"name": "get_funding_rates", "arguments": {"sort": "abs"}})
d = json.loads(r.json()["result"]["content"][0]["text"])
check("get_funding_rates sorted by abs", len(d["rates"]) == 2 and d["rates"][0]["symbol"] == "ETH", d)

r = rpc("tools/call", {"name": "get_economic_calendar", "arguments": {"impact": "High"}})
d = json.loads(r.json()["result"]["content"][0]["text"])
check("get_economic_calendar", d["total"] == 1 and d["events"][0]["title"] == "US CPI" and d["events"][0]["time_utc"].endswith("Z"), d)

r = rpc("tools/call", {"name": "get_network_status"})
d = json.loads(r.json()["result"]["content"][0]["text"])
check("get_network_status", d["markets"] == 2 and d["ws_ping_ms"] == 12.5, d)

def tool(name, **kw):
    res = rpc("tools/call", {"name": name, "arguments": kw}).json()["result"]
    return ("ERR " + res["content"][0]["text"]) if res["isError"] else res["structuredContent"]

# 24h change, sorting, short rows
d = tool("get_ticker", symbol="BTC")
check("get_ticker 24h change, high, low", (d["change_24h_pct"], d["high_24h"], d["low_24h"]) == (-3.46, 93000.0, 89000.0), d)
d = tool("list_markets", sort="gainers")
check("list_markets gainers", [m["symbol"] for m in d["markets"]] == ["ETH"] and "bid" not in d["markets"][0], d)
check("list_markets losers", [m["symbol"] for m in tool("list_markets", sort="losers")["markets"]] == ["BTC"])
check("list_markets minimum volume", tool("list_markets", min_volume_usd=3e8)["total"] == 1)
check("list_markets full detail", "bid" in tool("list_markets", detail="full")["markets"][0])

_listing = main.calendar.listing
main.calendar.listing = lambda days_back=1: {"events": [{"title": f"e{i}", "impact": "High" if i == 5 else "Low", "ts": time.time() + 600 * (i + 1)} for i in range(6)]}
d = tool("get_economic_calendar", limit=2)
check("a cut calendar keeps the important events", d["total"] == 6 and [e["title"] for e in d["events"]] == ["e0", "e5"], d)
main.calendar.listing = _listing

# names: common ones resolve, an ambiguous or unknown one is refused with suggestions
def named(i, sym, name):
    m = lighter_api.Market({"market_id": i, "symbol": sym, "size_decimals": 2, "price_decimals": 2, "min_base_amount": "1", "min_quote_amount": "10"})
    m.name = name
    return m
m1.name, m2.name = "Bitcoin", "Ethereum"
main.api.markets = {1: m1, 2: m2, **{i: named(i, s, n) for i, (s, n) in enumerate([
    ("XAU", "XAU"), ("WTI", "Oil - US Crude"), ("BRENTOIL", "Brent Oil"), ("US500", "US500"), ("SPX", "SPX6900"), ("1000PEPE", "Pepe"),
    ("MSTR", "Strategy Inc"), ("STRC", "Strategy Inc."), ("EURUSD", "EUR vs USD"), ("SAMSUNGUSD", "Samsung Electronics")], 10)}}
want = {"bitcoin": "BTC", "btc-usd": "BTC", "BTC/USDT": "BTC", "BTC-PERP": "BTC", "GOLD": "XAU", "S&P 500": "US500", "SPX": "SPX", "pepe": "1000PEPE",
        "EUR/USD": "EURUSD", "samsung": "SAMSUNGUSD", "crude oil": "WTI", "1": "BTC"}
got = {k: (r if isinstance(r := tool("get_ticker", symbol=k), str) else r["symbol"]) for k in want}
check("common names find their market", got == want, got)
d = tool("get_ticker", symbol="oil")
check("an ambiguous name is refused with its candidates", d[:3] == "ERR" and "WTI" in d and "BRENTOIL" in d, d)
d = tool("get_ticker", symbol="Strategy Inc")
check("two markets with one name: refused", d[:3] == "ERR" and "MSTR" in d and "STRC" in d, d)
check("a typo gets a suggestion", "BRENTOIL" in tool("get_ticker", symbol="BRENTOIK"))
check("list_markets finds gold", [m["symbol"] for m in tool("list_markets", query="gold")["markets"]] == ["XAU"])
main.api.markets = {1: m1, 2: m2}

def preview(**kw):
    r = rpc("tools/call", {"name": "preview_order", "arguments": kw})
    res = r.json()["result"]
    return ("ERR " + res["content"][0]["text"]) if res["isError"] else json.loads(res["content"][0]["text"])

# market buy with SL/TP: margin, fee, isolated liquidation and SL/TP as the ticket (formulas.js) works them out
d = preview(symbol="ETH", side="buy", size=1000, unit="usd", leverage=5, sl_price=2940, tp_price=3180)
size = round(1000 / 3001.5, 4)
liq = round((3001.5 * size - size * 3001.5 / 5) / (size - 0.012 * size), 2)
check("preview_order market + SL/TP + R:R", d["valid"] and d["entry_price"] == 3001.5 and d["size_base"] == size
      and d["margin_required_usd"] == round(size * 3001.5 / 5, 2) and d["est_liq_price"] == liq and d["rr_ratio"] > 2.5, d)
check("preview_order SL/TP in % of margin", d["sl_margin_pct"] == round(-(1 - 2940 / 3001.5) * 100 * 5, 2)
      and d["tp_margin_pct"] == round((3180 / 3001.5 - 1) * 100 * 5, 2), d)
check("preview_order taker fee for a market order", d["fee_rate_pct"] == 0.02 and d["fee_usd"] == round(size * 3001.5 * 0.0002, 4), d)
d = preview(symbol="ETH", side="sell", kind="limit", price=3100, size=1000, post_only=True)
check("preview_order maker fee for a post-only limit", d["fee_rate_pct"] == 0.002, d)
d = preview(symbol="ETH", side="buy", size=1000, leverage=10, sl_price=2600)
check("preview_order warns of a stop beyond liquidation", d["valid"] and any("liquidat" in w for w in d["warnings"]), d)

# the link that fills the ticket: only for a valid order, and never mainnet's address for another network
from urllib.parse import parse_qs
def link(**kw):
    u = preview(**kw).get("ticket_url")
    return u and (u.split("#order?")[0], {k: v[0] for k, v in parse_qs(u.split("#order?")[1]).items()})
got = link(symbol="ethereum", side="buy", kind="limit", price=2950.123, size=1000, post_only=True, leverage=5, sl_price=2900, tp_price=3100)
check("ticket_url carries the order", got == (main.config.SITE_URL + "/trade/ETH", {"side": "buy", "kind": "limit", "size": "1000", "unit": "usd",
      "price": "2950.12", "post": "1", "sl": "2900", "tp": "3100", "lev": "5"}), got)
got = link(symbol="ETH", side="sell", kind="scale", size=2, unit="base", scale_from=3100, scale_to=3200, scale_count=4, scale_dist="high")
check("ticket_url of a scale order", got[1] == {"side": "sell", "kind": "scale", "size": "2", "unit": "base", "from": "3100", "to": "3200", "n": "4", "dist": "high"}, got)
check("no ticket_url for an order that isn't valid", link(symbol="ETH", side="buy", size=1) is None)
_url = main.config.LIGHTER_URL
main.config.LIGHTER_URL = "https://testnet.zklighter.elliot.ai"
check("no ticket_url to mainnet from another network", link(symbol="ETH", side="buy", size=1000) is None)
main.config.LIGHTER_URL = _url

# risk_usd sizing
d = preview(symbol="BTC", side="buy", kind="limit", price=90000, size=100, unit="risk_usd", sl_price=89000)
check("preview_order risk_usd sizes to 0.1 BTC", d["valid"] and d["size_base"] == 0.1 and d["risk_usd"] == 100.0, d)

# scale: each level a share of the quantity, the last takes what's left, as main.scale_prices / plan_order
d = preview(symbol="ETH", side="buy", kind="scale", size=1000, scale_from=2800, scale_to=2960, scale_count=5, scale_dist="low")
lvls = d.get("scale_levels") or []
o = main.OrderReq(market_id=2, side="buy", kind="scale", size=1000, scale_from=2800, scale_to=2960, scale_count=5, scale_dist="low")
prices, shares = main.scale_prices(o, m2)
total = round(1000 / sum(p * w for p, w in zip(prices, shares)), 4)
want = [round(total * w, 4) for w in shares[:-1]]
want.append(round(total - sum(want), 4))
check("preview_order scale levels as the ticket", d["valid"] and [l["price"] for l in lvls] == prices
      and [l["size_base"] for l in lvls] == want and d["size_base"] == total, d)
check("preview_order scale refuses SL/TP and risk sizing",
      preview(symbol="ETH", side="buy", kind="scale", size=1000, scale_from=2800, scale_to=2960, sl_price=2700).startswith("ERR")
      and preview(symbol="ETH", side="buy", kind="scale", size=10, unit="risk_usd", scale_from=2800, scale_to=2960).startswith("ERR"))

# invalid SL side and below the minimum size, flagged cleanly
d = preview(symbol="BTC", side="buy", size=5, unit="usd", sl_price=95000)
check("preview_order catches invalid SL and min size", not d["valid"] and len(d["errors"]) >= 2, d)

# REST-backed orderbook is cached for 2 s: 2 calls -> 1 Lighter call
r1 = rpc("tools/call", {"name": "get_orderbook", "arguments": {"symbol": "BTC", "depth": 5}})
r2 = rpc("tools/call", {"name": "get_orderbook", "arguments": {"symbol": "BTC", "depth": 5}})
check("get_orderbook cached (1 upstream call)", r1.status_code == 200 and r2.status_code == 200 and calls["ob"] == 1, calls)

# REST-backed funding history is cached for 5 min: 2 calls -> 1 Lighter call
rpc("tools/call", {"name": "get_funding_history", "arguments": {"symbol": "BTC", "hours": 24}})
rpc("tools/call", {"name": "get_funding_history", "arguments": {"symbol": "BTC", "hours": 24}})
check("get_funding_history cached (1 upstream call)", calls["fund"] == 1, calls)

d = tool("get_funding_history", symbol="BTC", hours=3)
check("get_funding_history: another length from the same cache", calls["fund"] == 1 and len(d["rows"]) == 3 and abs(d["sum_pct"] - 0.003) < 1e-9, (calls, d))
d = tool("get_candles", symbol="BTC", count=10)
check("get_candles as rows", d["columns"][0] == "time" and d["rows"] == [[1700000000, 90000, 90100, 89900, 90010, 10.0]] and d["high"] == 90100, d)
tool("get_candles", symbol="BTC", count=30)
check("get_candles cached across lengths", calls["candles"] == 1, calls)
check("get_candles unknown timeframe", "1h" in tool("get_candles", symbol="BTC", resolution="7m"))
r = c.post("/mcp", content='{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"preview_order","arguments":{"symbol":"ETH","side":"buy","size":1e999}}}')
check("an infinite size is an error, not a crash", r.status_code == 200 and r.json()["result"]["isError"], r.text)

# an unexpected failure isn't told in detail
async def broken(mid, depth=14):
    raise RuntimeError("/api/v1/secret-path: 500")
main.api.orderbook = broken
d = tool("get_orderbook", symbol="ETH")
check("Lighter's errors stay in the log", d[:3] == "ERR" and "secret" not in d, d)
main.api.orderbook = fake_ob

# requests to Lighter: a share per address and a budget for everybody
lim = mcp_server.ReadOnlyMCP(main.api, main.feed, main.calendar, main.config)
def spend(ip, n=1):
    try:
        lim._spend(ip, n)
        return True
    except mcp_server.RateLimited:
        return False
check("a share of Lighter requests per address", spend("a", 20) and not spend("a"))
check("a budget for everybody", spend("b", 20) and not spend("c"))

check("every tool's reply fits its outputSchema", not misfits and seen == {t["name"] for t in tools}, (misfits, {t["name"] for t in tools} - seen))

r = rpc("tools/call", {"name": "get_ticker", "arguments": {"symbol": "NOPE"}})
check("unknown symbol returns isError", r.json()["result"]["isError"] is True, r.text)

# The rate limit keys on X-Real-IP (set by nginx), never on X-Forwarded-For (the client writes its first entry)
from starlette.requests import Request as _Req
def _ip(headers):
    return main.client_ip(_Req({"type": "http", "headers": [(k.lower().encode(), v.encode()) for k, v in headers.items()], "client": ("127.0.0.1", 1)}))
check("client_ip prefers X-Real-IP", _ip({"X-Real-IP": "5.5.5.5", "CF-Connecting-IP": "6.6.6.6", "X-Forwarded-For": "7.7.7.7"}) == "5.5.5.5")
check("client_ip ignores X-Forwarded-For", _ip({"X-Forwarded-For": "7.7.7.7"}) == "127.0.0.1")
hit429 = False
for i in range(125):  # a new forged X-Forwarded-For each time must not dodge the limit
    rr = rpc("ping", headers={"x-real-ip": "8.8.8.8", "x-forwarded-for": f"10.0.0.{i}"})
    if rr.status_code == 429:
        hit429 = True
        break
check("forged X-Forwarded-For can't dodge the limit", hit429)

# Per-IP rate limit triggers 429
hit429 = False
for _ in range(125):
    rr = rpc("ping", headers={"cf-connecting-ip": "9.9.9.9"})
    if rr.status_code == 429:
        hit429 = True
        break
check("per-IP rate limit returns 429", hit429)
batch = [{"jsonrpc": "2.0", "id": i, "method": "ping"} for i in range(10)]
codes = [c.post("/mcp", json=batch, headers={"x-real-ip": "7.1.1.1"}).status_code for _ in range(13)]
check("each message of a batch counts", codes == [200] * 12 + [429], codes)

print("ALL PASS" if all(ok) else f"{ok.count(False)} FAILED")
sys.exit(0 if all(ok) else 1)
