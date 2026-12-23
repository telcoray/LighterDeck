"""Dividends of the US stocks and ETFs listed on Lighter, for the calendar (Alpha Vantage's DIVIDENDS endpoint).

Off without ALPHAVANTAGE_API_KEY. The free plan allows 25 requests a day and each one reads a single symbol, so the
answers are kept in data/dividends.json and only a few symbols are read a day: the ones never read first, then the
ones read longest ago (those that pay every PAYER_DAYS, the others every QUIET_DAYS).

The key travels in the address and Alpha Vantage repeats it in its messages: neither is ever logged.
"""
import asyncio
import json
import logging
import time
from datetime import date, datetime, timedelta, timezone
from statistics import median

import aiohttp

import config

log = logging.getLogger("dividends")

URL = "https://www.alphavantage.co/query"
STORE = config.DATA_DIR / "dividends.json"
SOURCE = "Alpha Vantage"
PAYER_DAYS, QUIET_DAYS = 4, 30
PAUSE = 2  # seconds between two requests
RETRY = 60  # after a refusal: two sites sharing the key and restarted together ask in the same second
KEEP_ROWS = 12
FIRST = ("SPY", "QQQ", "IWM")
# an index pays nothing: it shows the dates of the ETF that tracks it
TRACKED_BY = {"SPY": "US500", "QQQ": "US100"}
# Lighter tags some US stocks with no category (frontend/app.js: US_EXTRA)
US_EXTRA = {"AVGO", "ARM", "QCOM", "NOK", "AAOI"}
# not US listings, or a ticker that is another company's in the US (BYD is Boyd Gaming there, WEN is Wendy's)
NOT_US = {"XIAOMI", "TENCENT", "POPMART", "BYD", "SMIC", "KIOXIA", "SHEIN", "UNITREE", "CXMT", "ZHIPU", "MINIMAX",
          "STABLECOINX", "WEN", "SPCX", "BOT", "STONK", "TUR30", "PURRDAT", "US500", "US100"}
UNUSUAL = 2.5  # a stock paying this many times its usual amount


def symbols(markets):
    """The markets to ask about: US stocks and ETFs, nothing still private or listed in Korea."""
    out = {m.symbol for m in markets if m.symbol not in NOT_US and not {"PRE_IPO", "PRE_LAUNCH", "KRW"} & set(m.categories)
           and ({"STOCK", "ETF"} & set(m.categories) or m.symbol in US_EXTRA)}
    return sorted(out, key=lambda s: (FIRST.index(s) if s in FIRST else len(FIRST), s))


def _day(text):
    try:
        return date.fromisoformat(text or "").isoformat()
    except ValueError:
        return ""  # "None" until it is announced


def parse(data):
    """[{ex, pay, amount}], latest first; None when the answer isn't a list of dividends (a limit, a wrong key)."""
    if not isinstance(data, dict) or not isinstance(data.get("data"), list):
        return None
    out = []
    for r in data["data"]:
        try:
            amount = float(r.get("amount"))
        except (TypeError, ValueError):
            continue
        ex = _day(r.get("ex_dividend_date"))
        if ex and amount > 0:
            out.append({"ex": ex, "pay": _day(r.get("payment_date")), "amount": amount})
    return sorted(out, key=lambda r: r["ex"], reverse=True)[:KEEP_ROWS]


def unusual(rows, i):
    """Far above what the four payments before it were: probably a special dividend (the source doesn't say)."""
    before = [r["amount"] for r in rows[i + 1:i + 5]]
    return len(before) == 4 and rows[i]["amount"] >= UNUSUAL * median(before)


class Dividends:
    def __init__(self):
        self.store = {"day": "", "used": 0, "symbols": {}}  # symbols: {symbol: {at, rows}}
        self.markets = lambda: []  # set by main once the markets are loaded
        try:
            self.store.update(json.loads(STORE.read_text()))
        except FileNotFoundError:
            pass
        except Exception:
            log.warning("dividends file unreadable, starting empty")

    def due(self, now=None):
        now = now or time.time()
        known, out = self.store["symbols"], []
        recent = (datetime.fromtimestamp(now, timezone.utc).date() - timedelta(days=400)).isoformat()
        for s in symbols(self.markets()):
            k = known.get(s)
            pays = k and k["rows"] and k["rows"][0]["ex"] >= recent
            if not k or now - k["at"] > (PAYER_DAYS if pays else QUIET_DAYS) * 86400:
                out.append((k["at"] if k else 0, s))
        return [s for _, s in sorted(out, key=lambda x: x[0])]

    async def refresh(self, session):
        if not config.ALPHAVANTAGE_API_KEY:
            return
        today = datetime.now(timezone.utc).date().isoformat()
        if self.store["day"] != today:
            self.store.update(day=today, used=0)
        read, refused, queue = 0, False, self.due()
        while queue:
            sym = queue[0]
            if self.store["used"] >= config.ALPHAVANTAGE_PER_DAY:
                break
            self.store["used"] += 1
            try:
                async with session.get(URL, params={"function": "DIVIDENDS", "symbol": sym, "apikey": config.ALPHAVANTAGE_API_KEY},
                                       timeout=aiohttp.ClientTimeout(total=20)) as r:
                    rows = parse(await r.json(content_type=None)) if r.status == 200 else None
            except Exception as e:
                log.warning("dividends of %s not read: %s", sym, type(e).__name__)  # the message may hold the address, with the key
                break
            if rows is None and not refused:
                refused = True
                await asyncio.sleep(RETRY)
                continue
            if rows is None:
                log.warning("dividends of %s not read: a limit or the key", sym)  # again at the calendar's next round
                break
            queue.pop(0)
            self.store["symbols"][sym] = {"at": time.time(), "rows": rows}
            read += 1
            await asyncio.sleep(PAUSE)
        STORE.write_text(json.dumps(self.store))
        if read:
            log.info("dividends: %d symbols read, %d known", read, len(self.store["symbols"]))

    def upcoming(self, since):
        """The ex-dividend dates from a day on, for the markets listed now: (symbol, row, unusual, markets it shows on)."""
        listed = {m.symbol: m for m in self.markets()}
        for sym in symbols(self.markets()):
            rows = self.store["symbols"].get(sym, {}).get("rows", [])
            index = TRACKED_BY.get(sym)
            moves = [sym, index] if index in listed else [sym]
            for i, r in enumerate(rows):
                if r["ex"] >= since:
                    # an ETF's payouts change a lot from one to the next, and a big one isn't a corporate action
                    yield sym, r, "ETF" not in listed[sym].categories and unusual(rows, i), moves
