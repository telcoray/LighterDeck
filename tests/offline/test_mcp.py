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
})
main.api.markets = {1: m1, 2: m2}
main.feed.stats = {
    1: {"mark": 90010.0, "index": 90000.0, "bid": 90005.0, "ask": 90015.0, "funding_rate": 0.0012, "volume_24h": 5e8, "open_interest": 1200.0},
    2: {"mark": 3001.0, "index": 3000.0, "bid": 3000.5, "ask": 3001.5, "funding_rate": -0.0025, "volume_24h": 2e8, "open_interest": 5000.0},
}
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

r = rpc("initialize")
check("initialize", r.status_code == 200 and r.json()["result"]["serverInfo"]["name"] == "lighterdeck", r.text)

r = rpc("notifications/initialized", req_id=None)
check("notification returns 202", r.status_code == 202, r.status_code)

r = rpc("tools/list")
tools = r.json()["result"]["tools"]
check("tools/list all read-only", len(tools) == 8 and all(t["annotations"]["readOnlyHint"] for t in tools), tools)

r = rpc("tools/call", {"name": "list_markets", "arguments": {"query": "btc"}})
d = json.loads(r.json()["result"]["content"][0]["text"])
check("list_markets from memory", d["total"] == 1 and d["markets"][0]["symbol"] == "BTC" and calls["ob"] == 0, d)

r = rpc("tools/call", {"name": "get_ticker", "arguments": {"symbol": "ETH"}})
d = json.loads(r.json()["result"]["content"][0]["text"])
check("get_ticker from memory", d["symbol"] == "ETH" and d["mark"] == 3001.0 and d["spread_bps"] is not None, d)

r = rpc("tools/call", {"name": "get_funding_rates", "arguments": {"sort": "abs"}})
d = json.loads(r.json()["result"]["content"][0]["text"])
check("get_funding_rates sorted by abs", d["rates"][0]["symbol"] == "ETH", d)

r = rpc("tools/call", {"name": "get_economic_calendar", "arguments": {"impact": "High"}})
d = json.loads(r.json()["result"]["content"][0]["text"])
check("get_economic_calendar", d["count"] == 1 and d["events"][0]["title"] == "US CPI", d)

r = rpc("tools/call", {"name": "get_network_status"})
d = json.loads(r.json()["result"]["content"][0]["text"])
check("get_network_status", d["markets"] == 2 and d["ws_ping_ms"] == 12.5, d)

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
