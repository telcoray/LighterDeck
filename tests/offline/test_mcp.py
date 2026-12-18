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
    1: {"mark": 90010.0, "index": 90000.0, "bid": 90005.0, "ask": 90015.0, "funding": 0.0012, "volume": 5e8, "oi": 1.2e8},
    2: {"mark": 3001.0, "index": 3000.0, "bid": 3000.5, "ask": 3001.5, "funding": -0.0025, "volume": 2e8, "oi": 1.5e7},
}
# the stats must carry the keys PriceFeed really writes, or the tests prove nothing about live data
_probe = main.feed.__class__()
_probe._merge({"1": {"market_id": 1, "current_funding_rate": "0.001", "daily_quote_token_volume": "1", "open_interest_usd": "2"}})
assert {"funding", "volume", "oi"} <= set(_probe.stats[1]), _probe.stats[1]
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
    return [{"t": 1700000000, "rate": 0.001}]

main.api.orderbook = fake_ob
main.api.candles = fake_candles
main.api.fundings = fake_fundings

c = TestClient(main.app)
ok = []
def check(name, cond, extra=""):
    ok.append(bool(cond))
    print(("PASS " if cond else "FAIL ") + name, "" if cond else extra)

def rpc(method, params=None, req_id=1, headers=None):
    body = {"jsonrpc": "2.0", "method": method}
    if req_id is not None:
        body["id"] = req_id
    if params is not None:
        body["params"] = params
    return c.post("/mcp", json=body, headers=headers or {"cf-connecting-ip": "1.2.3.4"})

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
check("get_economic_calendar", d["count"] == 1 and d["events"][0]["title"] == "US CPI", d)

r = rpc("tools/call", {"name": "get_network_status"})
d = json.loads(r.json()["result"]["content"][0]["text"])
check("get_network_status", d["markets"] == 2 and d["ws_ping_ms"] == 12.5, d)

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

r = rpc("tools/call", {"name": "get_ticker", "arguments": {"symbol": "NOPE"}})
check("unknown symbol returns isError", r.json()["result"]["isError"] is True, r.text)

# The rate limit keys on X-Real-IP (set by nginx), never on X-Forwarded-For (the client writes its first entry)
from starlette.requests import Request as _Req
def _ip(headers):
    return main.client_ip(_Req({"type": "http", "headers": [(k.lower().encode(), v.encode()) for k, v in headers.items()], "client": ("127.0.0.1", 1)}))
check("client_ip prefers X-Real-IP", _ip({"X-Real-IP": "5.5.5.5", "CF-Connecting-IP": "6.6.6.6", "X-Forwarded-For": "7.7.7.7"}) == "5.5.5.5")
check("client_ip ignores X-Forwarded-For", _ip({"X-Forwarded-For": "7.7.7.7"}) == "127.0.0.1")
hit429 = False
for i in range(35):  # a new forged X-Forwarded-For each time must not dodge the limit
    rr = rpc("ping", headers={"x-real-ip": "8.8.8.8", "x-forwarded-for": f"10.0.0.{i}"})
    if rr.status_code == 429:
        hit429 = True
        break
check("forged X-Forwarded-For can't dodge the limit", hit429)

# Per-IP rate limit triggers 429
hit429 = False
for _ in range(35):
    rr = rpc("ping", headers={"cf-connecting-ip": "9.9.9.9"})
    if rr.status_code == 429:
        hit429 = True
        break
check("per-IP rate limit returns 429", hit429)

print("ALL PASS" if all(ok) else f"{ok.count(False)} FAILED")
sys.exit(0 if all(ok) else 1)
