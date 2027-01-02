"""Orders carry the partner account (INTEGRATOR_ACCOUNT_INDEX), with a fake Lighter: nothing leaves this process."""
import asyncio
import os
import sys
import tempfile
import time
from pathlib import Path
from types import SimpleNamespace

os.environ.update(DATA_DIR=tempfile.mkdtemp(), ENGINE_GO="0", INTEGRATOR_ACCOUNT_INDEX="9999",
                  INTEGRATOR_TAKER_FEE_BPS="1", INTEGRATOR_MAKER_FEE_BPS="1")
sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "backend"))
import lighter_api

OK = SimpleNamespace(code=200, tx_hash="0x1", message="")


class Signer:
    def __init__(self):
        self.calls = []

    def create_auth_token_with_expiry(self, api_key_index):
        return "tok", None

    def __getattr__(self, name):
        if name.startswith("sign_"):
            def sign(**p):
                self.calls.append((name, p))
                return 14, "{}", "0x1", None
            return sign

        async def call(**p):
            self.calls.append((name, p))
            return None, OK, None
        return call

    async def send_tx_batch(self, types, infos):
        return SimpleNamespace(code=200, tx_hash=["0x1"] * len(types), message="")


def setup(tier="standard", approved=(), fail=False):
    api = lighter_api.UserAPI(lighter_api.LighterAPI(), 7, 6)
    api.signer = Signer()
    api.shared.markets[1] = SimpleNamespace(symbol="BTC", size_int=lambda s: round(abs(s) * 100), round_price=lambda p: p, price_int=int)

    async def get(path, params=None, headers=None):
        if path == "/api/v1/account":
            if fail:
                raise RuntimeError("502")
            return {"accounts": [{"approved_integrators": list(approved)}]}
        if path == "/api/v1/accountLimits":
            return {"current_taker_fee_tick": 0, "current_maker_fee_tick": 0, "user_tier_name": tier}
        return {"nonce": 5}
    api._get = get
    return api


def carried(p):
    return tuple(p.get(f"integrator_{k}") for k in ("account_index", "taker_fee", "maker_fee"))


def approval(taker, maker, expiry=0):
    return {"account_index": 9999, "max_perps_taker_fee": taker, "max_perps_maker_fee": maker, "approval_expiry": expiry}


async def run():
    # every way to send or move an order
    api = setup()
    await api.market_order(1, 1, 100)
    await api.limit_order(1, 1, 100)
    await api.entry(1, 1, "market", 100)
    await api.entry(1, 1, "limit", 100, sl=90, tp=110)
    await api.conditional_order(1, 1, True, 110, 111)
    await api.twap_order(1, 1, 100, 30)
    await api.stop_order(1, 1, 90)
    await api.modify_stop(1, 5, 1, 91)
    await api.modify_order(1, 5, 1, 100)
    await api.basket_orders([(1, 1, 100), (1, -1, 100)])
    await api.limit_orders_batch(1, [(1, 100), (1, 99)])
    await api.send_quote_batch([lighter_api.PlaceQuote(1, 1, 100, 77), lighter_api.ModifyQuote(1, 5, 1, 100)])
    calls = api.signer.calls
    first, rest = calls[0], calls[1:]
    assert first[0] == "approve_integrator" and first[1]["max_perps_taker_fee"] == first[1]["max_perps_maker_fee"] == 0, first
    assert [c[0] for c in calls].count("approve_integrator") == 1 and len(rest) == 15, [c[0] for c in calls]
    for name, p in rest:
        assert carried(p) == (9999, 0, 0), (name, p)
    print("PASS every order is attributed, after one zero-fee approval")

    for what, tier, approved, want in (
            ("paid plan, fee approved", "premium", [approval(100, 100)], (9999, 100, 100)),
            ("paid plan, zero-fee approval only", "premium", [approval(0, 0)], (9999, 0, 0)),
            ("standard never pays", "standard", [approval(100, 100)], (9999, 0, 0))):
        api = setup(tier, approved)
        await api.market_order(1, -1, 100, reduce_only=True)
        assert [c[0] for c in api.signer.calls] == ["create_market_order"] and carried(api.signer.calls[0][1]) == want, (what, api.signer.calls)
        print("PASS", what)

    api = setup("standard", [approval(0, 0, int(time.time() * 1000) - 1)])
    await api.market_order(1, 1, 100)
    assert api.signer.calls[0][0] == "approve_integrator"
    print("PASS an expired approval is renewed")

    api = setup(fail=True)
    await api.market_order(1, -1, 100, reduce_only=True)
    assert carried(api.signer.calls[0][1]) == (None, None, None)
    print("PASS Lighter not answering never stops an order")

    lighter_api.config.INTEGRATOR_ACCOUNT_INDEX = 0
    api = setup()
    await api.market_order(1, 1, 100)
    assert len(api.signer.calls) == 1 and carried(api.signer.calls[0][1]) == (None, None, None)
    print("PASS off when not configured")


asyncio.run(run())
print("ALL PASS")
