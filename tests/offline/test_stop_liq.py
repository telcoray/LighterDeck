"""A stop-loss past the liquidation price is refused when it opens a position or is put on one, and warned about on
a managed stop. Cases shared with engine/internal/risk/risk_test.go. Nothing leaves this process."""
import asyncio, json, os, sys, tempfile, time
from pathlib import Path
from types import SimpleNamespace as NS
os.environ.update(DATA_DIR=tempfile.mkdtemp(), ENGINE_GO="0", ENGINE_FAST="1")
ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "backend"))
import lighter_api, main, risk
from fastapi.testclient import TestClient

ok = []
def check(name, cond, extra=""):
    ok.append(bool(cond)); print(("PASS " if cond else "FAIL ") + name, "" if cond else extra)

def refused(guard, acc, c, stop):
    try:
        asyncio.run(guard.review(acc, 1, c["side"], c["size"], c["price"], stop))
    except risk.Blocked as e:
        return str(e)

for c in json.loads((ROOT / "engine/internal/risk/testdata/liquidation.json").read_text()):
    s = c["side"]
    api = NS(markets={1: NS(id=1, symbol="BTC", min_base=0.001, min_quote=1, mmf=c["mmf"], default_leverage=None),
                      2: NS(id=2, symbol="ETH", mmf=c.get("other_mmf", 0))})
    guard = risk.RiskGuard(api, NS(stats={1: {"mark": c["mark"]}}, updated_at=time.time()), Path(tempfile.mkdtemp()))
    acc = {"total_value": c["equity"], "available": c["equity"], "settings": {1: {"leverage": c["lev"], "cross": c["cross"]}}, "positions": []}
    if c.get("held"):
        acc["positions"].append({"market_id": 1, "size": c["held"], "entry": c["held_entry"], "margin": c["held_margin"], "value": abs(c["held"]) * c["mark"], "cross": c["cross"]})
    if c.get("other_value"):
        acc["positions"].append({"market_id": 2, "size": 1, "value": c["other_value"], "cross": True})
    if not c["liq"]:
        check(f"{c['name']}: nothing to compare with, it goes", refused(guard, acc, c, c["price"] * (1 - s * 0.9)) is None)
        continue
    inside, past = refused(guard, acc, c, c["liq"] + s * 0.01), refused(guard, acc, c, c["liq"] - s * 0.01)
    check(f"{c['name']}: just inside goes, just past is refused", inside is None and "liquid" in (past or ""), (inside, past))
    check(f"{c['name']}: no stop, no check", refused(guard, acc, c, None) is None)

# ---- on a position already open: the server's endpoints
m = lighter_api.Market({"market_id": 1, "symbol": "BTC", "size_decimals": 5, "price_decimals": 1, "min_base_amount": "0.0002", "min_quote_amount": "10", "last_trade_price": "100", "maintenance_margin_fraction": 200})
DONE, BOOK = [], []
async def cancel(mid, oi): DONE.append(("cancel", oi))
async def stop(mid, size, price, kind, limit_price=None): DONE.append(("stop", kind, price)); return 7
async def modify(mid, oi, size, price, trigger=None): DONE.append(("modify", trigger))
async def active(mid): return list(BOOK)
main.api.markets, main.api.signer = {1: m}, object()
main.api.cancel_order, main.api.stop_order, main.api.modify_order, main.api.active_orders = cancel, stop, modify, active
main.feed.mark = lambda mid: 100.0
main.feed.stats = {1: {"mark": 100.0, "bid": 99.9, "ask": 100.1}}
main.engine.account = {"positions": [{"market_id": 1, "symbol": "BTC", "size": 1.0, "entry": 100.0, "liq": 90.0}], "settings": {}}
c = TestClient(main.app)
def sltp(**b):
    DONE.clear()
    return c.post("/api/position_sltp", json={"market_id": 1, "kind": "sl", **b})
r = sltp(price=89); check("SL past the liquidation refused", r.status_code == 400 and "liquid" in r.text and not DONE, (r.text, DONE))
r = sltp(price=91); check("SL inside it goes", r.status_code == 200 and DONE == [("stop", "sl", 91)], (r.text, DONE))
r = sltp(price=89, order_index=5, replace=True); check("refused while replacing: the old stop stays", r.status_code == 400 and not DONE, (r.text, DONE))
r = sltp(price=101, order_index=5, replace=True); check("the wrong side too: the old stop stays", r.status_code == 400 and not DONE, (r.text, DONE))
r = sltp(price=92, order_index=5, replace=True); check("replaced: the old one goes, then the new one", r.status_code == 200 and DONE == [("cancel", 5), ("stop", "sl", 92)], (r.text, DONE))
r = sltp(order_index=5); check("removed", r.status_code == 200 and DONE == [("cancel", 5)], (r.text, DONE))
r = sltp(price=120, kind="tp"); check("a take-profit isn't concerned", r.status_code == 200, r.text)
BOOK[:] = [dict(order_index=5, client_order_index=9, type="stop-loss", is_ask=True, reduce_only=True, trigger_price=95.0, price=94.0, filled=0.0, remaining=1.0)]
r = sltp(price=89, order_index=5); check("moved past it: refused", r.status_code == 400 and "liquid" in r.text and not DONE, (r.text, DONE))
r = sltp(price=93, order_index=5); check("moved inside it: goes", r.status_code == 200 and DONE == [("modify", 93)], (r.text, DONE))
BOOK[0].update(is_ask=False, reduce_only=False, type="stop-loss", trigger_price=105.0, price=106.0)
r = c.post("/api/move_order", json={"market_id": 1, "order_index": 5, "price": 110}); check("a conditional buy isn't a stop-loss", r.status_code == 200, r.text)

# ---- a managed stop: placed all the same, said once
eng = main.engine
eng.rules.clear(); eng.armed = True
BOOK.clear(); DONE.clear()
rule = eng.add_rule({"type": "managed_stop", "market_id": 1, "initial_stop_pct": 20.0})
eng._price = lambda mid: 100.0
async def twice():
    await eng._managed_stop(rule); rule["state"]["checked"] = 0; await eng._managed_stop(rule)
asyncio.run(twice())
said = [l["msg"] for l in eng.logs if "past the liquidation" in l["msg"]]
check("managed stop past it: placed, with one warning", DONE and DONE[0] == ("stop", "sl", 80.0) and len(said) == 1, (DONE, said))
print("ALL PASS" if all(ok) else "SOME FAILED"); sys.exit(not all(ok))
