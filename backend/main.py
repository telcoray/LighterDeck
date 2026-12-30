"""LighterDeck backend: serves the UI, market data, calendar, trading and automations."""
import asyncio
import base64
import hashlib
import json
import logging
import math
import os
import re
import time
from contextlib import asynccontextmanager
from pathlib import Path
from urllib.parse import quote
from xml.sax.saxutils import escape as xml_escape

from fastapi import FastAPI, HTTPException, Request, WebSocket
from fastapi.responses import FileResponse, JSONResponse, Response
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

import config
import og
from econ import Calendar, follow_events
from engine import Engine
from engine_go import GoHost
from feed import BookWatch, PriceFeed
from lighter_api import LighterAPI
from logos import Logos
from mcp_server import CORS_HEADERS as MCP_CORS, ReadOnlyMCP, client_ip
from risk import Blocked, RiskGuard, past_liquidation, past_liquidation_text, sltp_trigger_error
from users import Users
from i18n import L, set_lang

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(name)s %(levelname)s %(message)s")
log = logging.getLogger("main")

FRONTEND = Path(__file__).resolve().parent.parent / "frontend"

api = LighterAPI()
feed = PriceFeed()
calendar = Calendar()
risk = RiskGuard(api, feed)
logos = Logos()
book = BookWatch()  # the order book's best prices, for the fast engine (config.ENGINE_FAST)
# the automations run in the Go engine; here in Python when it isn't built or is turned off (ENGINE_GO=0)
go = GoHost(api, calendar) if config.ENGINE_GO else None
if not go:
    log.warning("automations run in the spare Python engine: ldengine isn't built (see engine/ in the README) or ENGINE_GO=0")
engine = go.deck if go else Engine(api, feed, calendar, risk, book=book)
users = Users(api, feed, calendar, book, go=go)  # public site: visitors' automations
mcp = ReadOnlyMCP(api, feed, calendar, config)  # read-only MCP endpoint (/mcp), zero extra processes
clients = {}  # open UI sockets -> their TickOut
SEND_TIMEOUT = 15  # a socket that takes longer than this to take one tick (a laptop asleep, a phone gone) is closed


def tick_message(logs):
    """What the UI gets every second: prices, account, automation state and the new log lines."""
    return {
        "type": "tick", "prices": feed.stats, "account": engine.account,
        "armed": engine.armed, "logs": logs, "stops": engine.market_stops(), "exits": engine.exit_plans(), "working": engine.working(),
    }


class TickOut:
    """One UI socket's outgoing ticks. The broadcast only leaves the newest tick here and never waits on a socket:
    each one is sent by its own task, so a client that stopped reading holds up nobody else. A slow one skips to the
    newest tick, keeping the log lines of the ones it skipped."""

    def __init__(self, ws):
        self.ws = ws
        self.tick = None   # (message dict, its JSON) waiting to go out
        self.logs = []     # log lines of the ticks not sent yet
        self.ready = asyncio.Event()

    def put(self, tick, text):
        self.logs += tick["logs"]
        self.tick = (tick, text)
        self.ready.set()

    async def run(self):
        while True:
            await self.ready.wait()
            self.ready.clear()
            (tick, text), logs = self.tick, self.logs
            self.tick, self.logs = None, []
            if len(logs) != len(tick["logs"]):  # ticks were skipped: their log lines go with this one
                text = json.dumps({**tick, "logs": logs})
            await asyncio.wait_for(self.ws.send_text(text), SEND_TIMEOUT)


async def broadcast_loop():
    """Push prices, account and automation log to every open UI once per second."""
    sent = 0
    while True:
        await asyncio.sleep(1)
        if not clients:
            continue
        new_logs = [l for l in engine.logs if l["seq"] > sent]
        sent = engine.log_seq
        tick = tick_message(new_logs)
        text = json.dumps(tick)
        for out in list(clients.values()):
            out.put(tick, text)


MARKETS_EVERY = 600


def share_multipliers():
    feed.multipliers = book.multipliers = {mid: m.multiplier for mid, m in api.markets.items()}


async def markets_loop():
    """A market Lighter adds shows up within minutes, without a restart (ldengine does the same)."""
    while True:
        await asyncio.sleep(MARKETS_EVERY)
        try:
            await api.load_markets()
            share_multipliers()
        except Exception as e:
            log.warning("markets not read again: %s", e)


async def follow_events_loop():
    """Event trades follow the calendar when a release is moved, the deck's and the visitors'."""
    while True:
        await asyncio.sleep(30)
        for eng in [engine, *users.engines.values()]:
            try:
                follow_events(eng, calendar)
            except Exception as e:
                log.warning("event trades not checked against the calendar: %s", type(e).__name__)


@asynccontextmanager
async def lifespan(app):
    await api.start()
    share_multipliers()
    calendar.stock_symbols = lambda: {m.symbol for m in api.markets.values() if "STOCK" in m.categories}
    calendar.dividends.markets = lambda: list(api.markets.values())
    if go:
        await go.start()
        if api.signer:
            go.set_deck_key(config.ACCOUNT_INDEX, config.API_KEY_INDEX, config.API_PRIVATE_KEY)
    tasks = [asyncio.create_task(t) for t in (markets_loop(), feed.run(), calendar.run(), calendar.run_dividends(), follow_events_loop(), engine.run(), broadcast_loop(), pair_watch_loop(), visitor_pair_watch_loop(), recent_funding_loop())]
    if config.ENGINE_FAST and not go:
        tasks.append(asyncio.create_task(book.run()))
    await users.start()
    yield
    for t in tasks:
        t.cancel()
    await users.close()
    if go:
        await go.close()
    await api.close()


app = FastAPI(lifespan=lifespan, docs_url=None, redoc_url=None)


def check_token(token):
    if config.DASH_TOKEN and token != config.DASH_TOKEN:
        raise HTTPException(401, "bad token")


def _inline_script_hashes():
    """sha256 of every inline <script> in the pages, for the CSP: only these and the site's own files run."""
    found = set()
    for page in FRONTEND.rglob("*.html"):
        for body in re.findall(r"<script>(.*?)</script>", page.read_text(encoding="utf-8"), re.S):
            found.add("'sha256-" + base64.b64encode(hashlib.sha256(body.encode("utf-8")).digest()).decode() + "'")
    return " ".join(sorted(found))


def _security_headers():
    lighter = config.LIGHTER_URL.rstrip("/")
    csp = "; ".join((
        "default-src 'self'",
        # the site's own scripts, its inline bootstrap scripts by hash, and the WebAssembly signer
        f"script-src 'self' 'wasm-unsafe-eval' {_inline_script_hashes()}",
        "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
        "font-src 'self' https://fonts.gstatic.com data:",
        "img-src 'self' data: blob:",
        # this site (API, price websocket), Lighter (signed orders), and Binance Futures (optional chart overlay)
        f"connect-src 'self' {lighter} {lighter.replace('https://', 'wss://')} https://fapi.binance.com wss://fstream.binance.com",
        "worker-src 'self'",
        "manifest-src 'self'",
        "object-src 'none'",
        "base-uri 'self'",  # index.html has <base href="/">: pages like /trade/BTC load the same relative files
        "form-action 'self'",
        "frame-ancestors 'none'",
    ))
    headers = {
        "Content-Security-Policy": csp,
        "X-Content-Type-Options": "nosniff",
        "X-Frame-Options": "DENY",
        "Referrer-Policy": "strict-origin-when-cross-origin",
        "Permissions-Policy": "camera=(), microphone=(), geolocation=(), payment=(), usb=()",
        # wallets may open their own pop-ups
        "Cross-Origin-Opener-Policy": "same-origin-allow-popups",
    }
    if config.SITE_URL.startswith("https://"):
        headers["Strict-Transport-Security"] = "max-age=31536000"
    return headers


SECURITY_HEADERS = _security_headers()


@app.middleware("http")
async def auth(request: Request, call_next):
    if request.headers.get("x-lang"):
        set_lang(request.headers["x-lang"])
    if request.url.path.startswith("/api/"):
        try:
            check_token(request.headers.get("x-token"))
        except HTTPException as e:
            return JSONResponse({"detail": e.detail}, status_code=e.status_code)
        # the public site writes nothing of its own; a visitor's automations (/api/u/) are theirs
        # nor a visitor's preferences (/api/prefs/), which only their own key can read
        if (config.PUBLIC_MODE and request.method not in ("GET", "HEAD") and not request.url.path.startswith("/api/prefs/")
                and not (users.available and request.url.path.startswith("/api/u/"))):
            return JSONResponse({"detail": L("Questa è la versione pubblica in sola lettura di LighterDeck",
                                             "This is the public read-only version of LighterDeck")}, status_code=403)
    response = await call_next(request)
    # the scripts and styles the page names with a version (app.js?v=413) and the vendored libraries never
    # change under the same address: the browser and Cloudflare keep them, so a reload, or the first visit
    # after a deploy once anyone has loaded it, doesn't wait on this server for them. Everything else, the
    # page itself and its data files included, is revalidated, so an update shows up on the next reload.
    path = request.url.path
    if (response.status_code == 200 and not path.startswith("/api/") and path.endswith((".js", ".css", ".json"))
            and ("v" in request.query_params or path.startswith("/vendor/"))):
        response.headers["Cache-Control"] = "public, max-age=31536000, immutable"
        # Cloudflare keeps its copy only an hour: a copy it got wrong (cut short while the server restarted
        # during a deploy) mends itself instead of breaking the page for a year
        response.headers["Cloudflare-CDN-Cache-Control"] = "public, max-age=3600"
    elif response.status_code == 200 and config.PUBLIC_MODE and not config.DASH_TOKEN and request.method == "GET":
        # the public site: what is the same for every visitor is kept by Cloudflare for a short while, so the
        # first load is answered near the visitor instead of from Tokyo. Browsers still revalidate it.
        edge = (
            "public, max-age=604800, stale-while-revalidate=86400" if path.startswith("/logos/") else
            "public, max-age=600, stale-while-revalidate=1800" if path.startswith("/og/") else
            "public, max-age=300, stale-while-revalidate=600" if path in ("/robots.txt", "/sitemap.xml", "/api/calendar", "/guides") or path.startswith("/guides/") else
            "public, max-age=120, stale-while-revalidate=300" if path == "/api/funding" else
            "public, max-age=60, stale-while-revalidate=300" if path in ("/", "/about", "/security", "/terms") or path.startswith("/trade/") else
            "public, max-age=30, stale-while-revalidate=60" if path == "/api/info" else
            "public, max-age=10, stale-while-revalidate=20" if path == "/api/candles" else
            "public, max-age=2, stale-while-revalidate=5" if path == "/api/tick" else ""
        )
        if edge:
            response.headers["Cloudflare-CDN-Cache-Control"] = edge
    response.headers.setdefault("Cache-Control", "no-cache")
    # pages: revalidated by their ETag only. A date isn't enough: a copy the browser got between a commit and
    # its deploy looked newer than the deployed file, and the browser kept the old page on reload.
    if response.headers.get("content-type", "").startswith("text/html") and "last-modified" in response.headers:
        del response.headers["last-modified"]
    for k, v in SECURITY_HEADERS.items():  # a response that sets its own (the logos) keeps it
        response.headers.setdefault(k, v)
    return response


# ---------- read ----------
@app.get("/api/latency")
async def latency():
    """How far this server is from Lighter: the price feed's ping round trip and the API's recent answer times."""
    t = sorted(api.timings)
    return {"ws_ms": feed.latency_ms, "api_ms": round(t[len(t) // 2], 1) if t else None, "api_samples": len(t),
            "location": config.SERVER_LOCATION, "engine_fast": config.ENGINE_FAST or config.ENGINE_GO,
            "engine": "go" if config.ENGINE_GO else "python"}


def _commits_since_release():
    """Commits on HEAD since the latest v* release tag (when running from a git checkout)."""
    import subprocess
    try:
        root = Path(__file__).resolve().parent.parent
        tag = subprocess.check_output(["git", "describe", "--tags", "--abbrev=0", "--match", "v*"],
                                      cwd=root, text=True, stderr=subprocess.DEVNULL, timeout=3).strip()
        n = subprocess.check_output(["git", "rev-list", "--count", f"{tag}..HEAD"],
                                    cwd=root, text=True, stderr=subprocess.DEVNULL, timeout=3).strip()
        return int(n)
    except Exception:
        return None


COMMITS_SINCE_RELEASE = _commits_since_release()
_gh_commits = {"n": COMMITS_SINCE_RELEASE, "at": 0.0, "busy": False}


def _latest_changelog_tag():
    try:
        data = json.loads((Path(__file__).resolve().parent.parent / "frontend" / "changelog.json").read_text(encoding="utf-8"))
        for r in data.get("releases") or []:
            if r.get("v"):
                return "v" + str(r["v"])
    except Exception:
        pass
    return None


async def _refresh_gh_commits():
    if _gh_commits["busy"]:
        return
    _gh_commits["busy"] = True
    try:
        tag = _latest_changelog_tag()
        repo = (config.GITHUB_URL or "").rstrip("/").split("github.com/")[-1]
        if not tag or "/" not in repo:
            return
        import urllib.request
        url = f"https://api.github.com/repos/{repo}/compare/{tag}...main?per_page=1"
        req = urllib.request.Request(url, headers={"User-Agent": "LighterDeck", "Accept": "application/vnd.github+json"})
        def _fetch():
            with urllib.request.urlopen(req, timeout=5) as resp:
                return json.loads(resp.read().decode())
        body = await asyncio.to_thread(_fetch)
        ahead = body.get("ahead_by")
        if isinstance(ahead, int):
            _gh_commits["n"] = ahead
    except Exception:
        pass
    finally:
        _gh_commits["at"] = time.time()
        _gh_commits["busy"] = False


@app.get("/api/info")
async def info(request: Request):
    if COMMITS_SINCE_RELEASE is None and time.time() - _gh_commits["at"] > 900 and not _gh_commits["busy"]:
        asyncio.create_task(_refresh_gh_commits())
    return {
        "public": config.PUBLIC_MODE,
        "commits_since_release": _gh_commits["n"],
        "browser_trading": config.PUBLIC_MODE and config.BROWSER_TRADING,
        "browser_automations": users.available,
        "referral_url": config.REFERRAL_URL, "github_url": config.GITHUB_URL,
        # the excluded countries: the page asks Cloudflare for the visitor's (/cdn-cgi/trace), so this answer is
        # the same for everyone and Cloudflare can keep it
        "blocked_countries": sorted(config.BLOCKED_COUNTRIES) if config.PUBLIC_MODE else [],
        "trading": bool(api.signer), "account_index": config.ACCOUNT_INDEX, "armed": engine.armed,
        "credentials": config.CREDENTIALS_SOURCE if api.signer else None,
        "api_key_index": config.API_KEY_INDEX if api.signer else None,
        # Lighter Core (mainnet), Lighter on Robinhood Chain (its own exchange: markets, accounts, keys), testnet
        "network": "testnet" if "testnet" in config.LIGHTER_URL else "robinhood" if "api.rh.lighter" in config.LIGHTER_URL else "mainnet",
        "network_sites": config.NETWORK_SITES,
        "ws_url": config.LIGHTER_WS, "lighter_url": config.LIGHTER_URL,
        "integrator": {
            "account_index": config.INTEGRATOR_ACCOUNT_INDEX,
            "taker_fee": config.INTEGRATOR_TAKER_FEE_TICKS,
            "maker_fee": config.INTEGRATOR_MAKER_FEE_TICKS,
            "taker_bps": config.INTEGRATOR_TAKER_FEE_BPS,
            "maker_bps": config.INTEGRATOR_MAKER_FEE_BPS,
        } if config.INTEGRATOR_ACCOUNT_INDEX else None,
        "limits": {**risk.limits, "hard_cap_usd": config.MAX_NOTIONAL_USD,
                   "max_orders_per_day": config.MAX_ORDERS_PER_DAY},
        "markets": sorted((m.to_dict() for m in api.markets.values()), key=lambda m: -m["volume_usd"]),
    }


@app.get("/api/tick")
async def tick_now():
    """The latest tick, for the page to show prices before its live socket is open."""
    return tick_message([])


@app.get("/api/candles")
async def candles(market_id: int, resolution: str = "15m", count: int = 500):
    try:
        return await api.candles(market_id, resolution, min(count, 1000))
    except KeyError:
        raise HTTPException(400, "bad resolution")


class CustomEventReq(BaseModel):
    title: str
    ts: int                   # unix seconds
    markets: list[str]        # Lighter symbols the event moves
    impact: str = "High"


@app.post("/api/custom_events")
async def add_custom_event(r: CustomEventReq):
    unknown = [s for s in r.markets if s.strip().upper() not in {m.symbol for m in api.markets.values()}]
    if unknown or not r.markets:
        raise HTTPException(400, L(f"Mercato sconosciuto: {', '.join(unknown) or '—'}", f"Unknown market: {', '.join(unknown) or '—'}"))
    if not time.time() - 86400 * 35 <= r.ts <= time.time() + 86400 * 800:
        raise HTTPException(400, L("Data fuori dall'intervallo", "Date out of range"))
    try:
        return calendar.add_custom(r.title, r.ts, r.markets, r.impact)
    except ValueError:
        raise HTTPException(400, L("Titolo da 1 a 80 caratteri e impatto alto, medio o basso",
                                   "Title of 1 to 80 characters and impact high, medium or low"))


@app.delete("/api/custom_events/{event_id}")
async def delete_custom_event(event_id: str):
    try:
        calendar.delete_custom(event_id)
    except KeyError:
        raise HTTPException(404, L("Evento non trovato", "Event not found"))
    return {"ok": True}


# ---------- account page ----------
_account_cache = {}  # (kind, args) -> (fetched at, result)


async def _cached(key, ttl, fn):
    hit = _account_cache.get(key)
    if hit and time.time() - hit[0] < ttl:
        return hit[1]
    value = await fn()
    _account_cache[key] = (time.time(), value)
    return value


def _pnl_of(p):     # cumulative trading PnL (perpetuals + spot)
    return float(p["trade_pnl"]) + float(p.get("trade_spot_pnl") or 0)


def _flows_of(p):   # cumulative deposits minus withdrawals
    return (float(p["inflow"]) - float(p["outflow"]) + float(p.get("spot_inflow") or 0)
            - float(p.get("spot_outflow") or 0))


def _need_key():
    if not api.signer:
        raise HTTPException(400, L("Collega un'API key per vedere l'account", "Connect an API key to see the account"))


async def _year_fills():
    """The year's fills with realized PnL, shared by every period and by the calendar's days (2 min)."""
    async def fetch():
        positions = {p["market_id"]: p["size"] for p in (engine.account or {}).get("positions", [])}
        return await api.trades(positions=positions, since_ms=(int(time.time()) - 365 * 86400) * 1000)
    return await _cached(("fills",), 120, fetch)


@app.get("/api/account_stats")
async def account_stats(days: int = 30):
    """Equity and PnL over a period, daily PnL for the calendar and the period's stats: from Lighter's
    PnL series alone (two fast requests). PnL excludes deposits and withdrawals, so the curve shows
    trading alone. The per-market figures come from /api/account_markets, which is slower."""
    _need_key()
    days = max(1, min(days, 365))
    now = int(time.time())
    start = now - days * 86400
    try:
        year = await _cached(("pnl", "1d"), 60, lambda: api.pnl_points(now - 365 * 86400, now, "1d"))
        pts = (await _cached(("pnl", "1h"), 60, lambda: api.pnl_points(now - 7 * 86400, now, "1h")) if days <= 7
               else [p for p in year if p["timestamp"] >= start - 86400])
    except RuntimeError as e:
        raise HTTPException(502, str(e))
    pts = [p for p in pts if p["timestamp"] >= start - 3600] if days <= 7 else pts
    if not pts:
        return {"series": [], "flows": [], "days": [], "stats": None}
    p0, f0 = _pnl_of(pts[0]), _flows_of(pts[0])
    series = [{"t": p["timestamp"], "equity": _pnl_of(p) + _flows_of(p), "pnl": _pnl_of(p) - p0} for p in pts]
    # a deposit or withdrawal shows on the point after it; "at" is the start of the interval it happened in
    flows = [{"t": b["timestamp"], "at": a["timestamp"], "usd": _flows_of(b) - _flows_of(a)}
             for a, b in zip(pts, pts[1:]) if abs(_flows_of(b) - _flows_of(a)) >= 1]
    # daily PnL (UTC days, as Lighter's calendar): each 00:00 point to the next one (the last is live)
    daily = [{"day": time.strftime("%Y-%m-%d", time.gmtime(a["timestamp"])), "pnl": _pnl_of(b) - _pnl_of(a)}
             for a, b in zip(year, year[1:])]
    in_period = [d for d in daily if d["day"] >= time.strftime("%Y-%m-%d", time.gmtime(start))]
    peak, drawdown = float("-inf"), 0.0
    for x in series:
        peak = max(peak, x["pnl"])
        drawdown = max(drawdown, peak - x["pnl"])
    e0, net_flows = series[0]["equity"], _flows_of(pts[-1]) - f0
    # return on the average capital in the account (the points where it held money), so deposits and
    # withdrawals during the period, or an empty account at its start, don't distort it
    funded = [x["equity"] for x in series if x["equity"] >= 50]
    base = sum(funded) / len(funded) if funded else 0
    stats = {
        "pnl": series[-1]["pnl"], "return_pct": series[-1]["pnl"] / base * 100 if base > 0 else None,
        "max_drawdown": drawdown, "net_flows": net_flows, "start_equity": e0,
        "best_day": max(in_period, key=lambda d: d["pnl"], default=None),
        "worst_day": min(in_period, key=lambda d: d["pnl"], default=None),
        "green_days": sum(d["pnl"] > 0.005 for d in in_period), "red_days": sum(d["pnl"] < -0.005 for d in in_period),
    }
    return {"series": series, "flows": flows, "days": daily, "stats": stats}


@app.get("/api/account_markets")
async def account_markets(days: int = 30):
    """Realized PnL, funding received/paid, fills and volume per market over a period. The year's fills
    are cached and shared; funding is fetched alongside them."""
    _need_key()
    days = max(1, min(days, 365))
    start = int(time.time()) - days * 86400
    try:
        fills, (funding, complete) = await asyncio.gather(
            _year_fills(), _cached(("funding", days), 300, lambda: api.funding_paid(start)))
    except RuntimeError as e:
        raise HTTPException(502, str(e))
    per = {}

    def row(mid, symbol):
        return per.setdefault(mid, {"market_id": mid, "symbol": symbol, "realized": 0.0, "fills": 0, "volume": 0.0, "funding": 0.0})
    for f in fills:
        if f["ts"] < start * 1000:
            continue
        r = row(f["market_id"], f["symbol"])
        r["fills"] += 1
        r["volume"] += f["usd"]
        r["realized"] += f["pnl"] or 0.0
    for mid, usd in funding.items():
        m = api.markets.get(mid)
        row(mid, m.symbol if m else str(mid))["funding"] += usd
    markets = sorted(per.values(), key=lambda r: -abs(r["realized"] + r["funding"]))
    return {"markets": markets, "volume": sum(r["volume"] for r in markets), "funding_complete": complete}


@app.get("/api/fills")
async def fills_between(start: int, end: int):
    """Fills between two unix times (s), newest first, with realized PnL: one day of the PnL calendar."""
    if not api.signer:
        return []
    if start >= time.time() - 365 * 86400:
        rows = await _year_fills()
    else:
        positions = {p["market_id"]: p["size"] for p in (engine.account or {}).get("positions", [])}
        rows = await _cached(("fills", start), 120, lambda: api.trades(positions=positions, since_ms=start * 1000))
    return [r for r in rows if start * 1000 <= r["ts"] < end * 1000]


_funding_cache = {}  # (market, days) -> (fetched at, rows); funding changes once an hour

# The Markets page's funding history: the last RECENT_HOURS hourly fundings of every market (% per hour, positive when
# longs pay), oldest first. Funding changes once an hour, so a new round starts a few minutes past each hour and
# reads the markets one at a time, one every RECENT_PACE seconds (about half an hour for all of them): a burst of
# a couple of hundred requests gets the server's IP challenged by the firewall in front of Lighter's API. A market
# that fails is tried again on the next pass, a minute later; old values stay until replaced.
RECENT_HOURS = 6
RECENT_PACE = 10  # seconds between two requests
_recent_funding = {"hour": None, "at": 0, "rates": {}, "done": set()}


async def recent_funding_loop():
    while True:
        hour = int(time.time() // 3600)
        if _recent_funding["hour"] is None or (_recent_funding["hour"] != hour and time.time() % 3600 > 120):
            _recent_funding.update(hour=hour, done=set())
        for mid in [m for m in list(api.markets) if m not in _recent_funding["done"]]:
            try:
                rows = await api.fundings(mid, RECENT_HOURS + 1)
                if rows:
                    _recent_funding["rates"][mid] = [r["rate"] for r in rows][-RECENT_HOURS:]
                    _recent_funding["at"] = time.time()
                _recent_funding["done"].add(mid)
            except Exception:
                pass
            await asyncio.sleep(RECENT_PACE)
        await asyncio.sleep(60)


@app.get("/api/funding_recent")
async def funding_recent():
    """The last hourly fundings of every market, for the Markets page: {at, hours, rates: {market id: [% per hour]}}."""
    return {"at": _recent_funding["at"], "hours": RECENT_HOURS, "rates": _recent_funding["rates"]}


@app.get("/api/funding")
async def funding(market_id: int, days: int = 7):
    days = max(1, min(days, 90))
    hit = _funding_cache.get((market_id, days))
    if hit and time.time() - hit[0] < 300:
        return hit[1]
    try:
        rows = await api.fundings(market_id, days * 24)
    except Exception as e:
        raise HTTPException(502, str(e))
    _funding_cache[(market_id, days)] = (time.time(), rows)
    return rows


# Preferences shared by a visitor's devices (frontend/sync.js): one blob per Lighter API key, encrypted in the
# browser with a key made from the API key, under a name made from it too. This server can neither read a blob nor
# tell whose it is; it only keeps the latest one, small, and forgets those nobody has used for half a year.
PREFS_DIR = config.DATA_DIR / "prefs"
PREFS_MAX = 256 * 1024       # bytes of one blob
PREFS_FILES = 20000          # blobs in all
PREFS_IDLE = 183 * 86400     # seconds unused before one is dropped
_prefs_writes = {}           # ip -> times of its latest writes


def _prefs_file(pid: str) -> Path:
    if not re.fullmatch(r"[0-9a-f]{64}", pid):
        raise HTTPException(404, "not found")
    return PREFS_DIR / f"{pid}.json"


@app.get("/api/prefs/{pid}")
async def get_prefs(pid: str):
    f = _prefs_file(pid)
    try:
        body = f.read_text()
    except OSError:
        raise HTTPException(404, "not found")
    os.utime(f)  # still in use
    return Response(body, media_type="application/json", headers={"Cache-Control": "no-store"})


@app.put("/api/prefs/{pid}")
async def put_prefs(pid: str, request: Request):
    f = _prefs_file(pid)
    ip = client_ip(request)
    now = time.time()
    recent = [t for t in _prefs_writes.get(ip, []) if now - t < 60]
    if len(recent) >= 30:
        raise HTTPException(429, "too many writes")
    _prefs_writes[ip] = recent + [now]
    body = await request.body()
    if len(body) > PREFS_MAX:
        raise HTTPException(413, "too large")
    try:
        d = json.loads(body)
        assert isinstance(d, dict) and isinstance(d.get("iv"), str) and isinstance(d.get("data"), str)
    except (ValueError, AssertionError):
        raise HTTPException(400, "expected {iv, data}")
    PREFS_DIR.mkdir(parents=True, exist_ok=True)
    if not f.exists():
        files = sorted(PREFS_DIR.glob("*.json"), key=lambda x: x.stat().st_mtime)
        for old in files:
            if now - old.stat().st_mtime > PREFS_IDLE:
                old.unlink(missing_ok=True)
        if len(list(PREFS_DIR.glob("*.json"))) >= PREFS_FILES:
            raise HTTPException(507, "no room")
    tmp = f.with_suffix(".tmp")
    tmp.write_text(json.dumps({"iv": d["iv"], "data": d["data"], "at": now}))
    tmp.replace(f)
    return {"ok": True, "at": now}


@app.get("/api/calendar")
async def get_calendar():
    return calendar.listing(days_back=35)  # past weeks too, for the event dots on the charts


ORDERS_TTL = 4  # seconds: chart lines and the Orders tab poll together without hammering Lighter
_orders_cache = {}


@app.get("/api/open_orders")
async def open_orders(market_ids: str = "", fresh: bool = False):
    out = []
    now = asyncio.get_running_loop().time()
    for mid in {int(x) for x in market_ids.split(",") if x.strip().isdigit()}:
        hit = _orders_cache.get(mid)
        if fresh or not hit or now - hit[0] > ORDERS_TTL:
            hit = _orders_cache[mid] = (now, await api.active_orders(mid))
        for o in hit[1]:
            row = dict(o, symbol=api.markets[mid].symbol if mid in api.markets else str(mid))
            if isinstance(row.get("order_index"), int) and row["order_index"] >= 2**53:
                row["order_index"] = str(row["order_index"])  # the browser would round it; it comes back as an int
            out.append(row)
    return out


_tiers_cache = (0, {})


@app.get("/api/twap_fees")
async def twap_fees():
    """TWAP's fee per plan, as a fraction: it has its own, even on the plan with no other fees."""
    global _tiers_cache
    if time.time() - _tiers_cache[0] > 3600:
        data = await api._get("/api/v1/feeTiers")
        _tiers_cache = (time.time(), {t["name"]: t.get("twap_fee_ticks", 0) / 1e6 for t in data.get("user_tiers", [])})
    return _tiers_cache[1]


_book_cache = {}  # market -> (fetched at, book): many visitors, one request a second to Lighter


@app.get("/api/orderbook")
async def orderbook(market_id: int):
    hit = _book_cache.get(market_id)
    if hit and time.time() - hit[0] < 1:
        return hit[1]
    book = await api.orderbook(market_id)
    _book_cache[market_id] = (time.time(), book)
    return book


@app.get("/api/funding_history")
async def funding_history(cursor: str = ""):
    """The account's funding payments, 100 at a time (the Funding history tab)."""
    _need_key()
    try:
        return await api.funding_page(cursor)
    except RuntimeError as e:
        raise HTTPException(502, str(e))


@app.get("/api/trades")
async def trades(market_id: int | None = None):
    """Latest fills: all markets, or one market's (the chart's fill marks)."""
    positions = {p["market_id"]: p["size"] for p in (engine.account or {}).get("positions", [])}
    if market_id is not None:
        positions = {k: v for k, v in positions.items() if k == market_id}
    return await api.trades(positions=positions, market_id=market_id)


# ---------- manual trading ----------
class TrailReq(BaseModel):
    mode: str = "pnl"                 # "pnl" (PnL % on margin) | "pct" (price %) | "price" | "atr"
    value: float                      # % of the best price, price distance, or ATR multiple
    activate_pct: float = 0           # start trailing once the position's PnL % (on margin) reaches this
    breakeven_at_pct: float | None = None


TRAIL_RANGES = {"pnl": (0.1, 1000), "pct": (0.05, 50), "price": (1e-9, 1e12), "atr": (0.1, 20)}


def trail_fields(t: TrailReq):
    """Validated managed-stop settings from the UI's trailing options."""
    if t.mode not in TRAIL_RANGES:
        raise Blocked(L("Tipo di trailing sconosciuto", "Unknown trailing type"))
    lo, hi = TRAIL_RANGES[t.mode]
    if not lo <= t.value <= hi:
        raise Blocked(L(f"Distanza del trailing fuori dai limiti ({lo:g}–{hi:g})", f"Trailing distance out of range ({lo:g}–{hi:g})")
                      if t.mode != "price" else L("La distanza del trailing deve essere maggiore di zero",
                                                    "The trailing distance must be above zero"))
    if not 0 <= t.activate_pct <= 1000 or (t.breakeven_at_pct is not None and not 0 < t.breakeven_at_pct <= 1000):
        raise Blocked(L("Attivazione e breakeven vanno tra 0 e 1000% di PnL", "Activation and breakeven must be between 0 and 1000% PnL"))
    return {f"trail_{t.mode}": t.value, "trail_activate_pct": t.activate_pct, "breakeven_at_pct": t.breakeven_at_pct}


class TpLevel(BaseModel):
    price: float | None = None
    pct: float                  # share of the order's size this level closes


class OrderReq(BaseModel):
    market_id: int
    side: str                   # "buy" | "sell"
    kind: str = "market"        # "market" | "limit"
    size: float                 # interpreted by `unit`
    unit: str = "usd"           # "usd" | "base" | "equity_pct" | "risk_usd"
    price: float | None = None  # limit price
    reduce_only: bool = False
    post_only: bool = False
    sl_price: float | None = None
    tp_price: float | None = None
    sl_limit_price: float | None = None
    tp_limit_price: float | None = None
    slippage_bps: float | None = None
    trail: TrailReq | None = None     # managed stop to start once the order fills
    tp_levels: list[TpLevel] | None = None   # scaled exits instead of tp_price: 2 to 5 levels
    be_after_tp1: bool = True                # with tp_levels: stop to breakeven once TP1 fills
    # kind "conditional": waits for the mark to reach trigger_price, then a market order or a limit at `price`
    trigger_price: float | None = None
    cond_exec: str = "market"                # "market" | "limit"
    # kind "twap": over twap_minutes, never past `price` (3% from the quote if not given). twap_style "lighter" is
    # Lighter's own TWAP; "passive", "mid" or "aggressive" is worked by the engine with limit orders (Auto on)
    twap_minutes: int | None = None
    twap_style: str = "lighter"
    # kind "scale": scale_count limit orders from scale_from to scale_to
    scale_from: float | None = None
    scale_to: float | None = None
    scale_count: int = 5
    scale_dist: str = "even"                 # "even" | "low" (more size at the lower prices) | "high"
    # kind "chase": a maker limit that follows the best price, never past chase_cap, for chase_minutes at most
    chase_cap: float | None = None
    chase_minutes: float | None = None
    chase_market: bool = False               # time up: what's left goes at market instead of being cancelled
    chase_slice: float | None = None         # shows this % of the size at a time (none: all of it)
    # kind "iceberg": a limit at `price` shown one slice at a time, ice_slice % of the size each
    ice_slice: float | None = None


def exit_levels(o: OrderReq, m, size, side, ref, mark, check_sides):
    """Scaled exits: each level's price and size. The last one takes what is left when they add up to 100%."""
    lv = o.tp_levels
    if not 2 <= len(lv) <= 5:
        raise Blocked(L("Da 2 a 5 livelli di take-profit", "From 2 to 5 take-profit levels"))
    total = sum(l.pct for l in lv)
    if any(l.pct <= 0 for l in lv) or total > 100.0001:
        raise Blocked(L("Le quote dei TP vanno sopra lo 0% e in totale fino al 100%",
                        "TP shares must be above 0% and add up to 100% at most"))
    out = []
    for i, l in enumerate(lv):
        name = f"TP{i + 1}"
        if not l.price and check_sides:
            raise Blocked(L(f"{name}: inserisci il prezzo", f"{name}: enter the price"))
        price = m.round_price(l.price) if l.price else ref
        if l.price and check_sides:
            err = sltp_trigger_error(side, ref, mark, None, price)
            if err:
                raise Blocked(f"{name}: {err}")
        last = i == len(lv) - 1 and total > 99.9999
        qty = round(size - sum(x["qty"] for x in out) if last else size * l.pct / 100, m.size_decimals)
        if qty < m.min_base or qty * price < m.min_quote:
            q, mb = f"{qty:.{m.size_decimals}f}", f"{m.min_base:.{m.size_decimals}f}"
            raise Blocked(L(f"{name}: {q} {m.symbol} è sotto il minimo dell'exchange ({mb} {m.symbol} o {m.min_quote:g} USD). Usa meno livelli o una size più grande.",
                            f"{name}: {q} {m.symbol} is below the exchange minimum ({mb} {m.symbol} or {m.min_quote:g} USD). Use fewer levels or a larger size."))
        out.append({"price": price, "qty": qty})
    return out


TWAP_MINUTES = (5, 1440)  # Lighter's docs: from 5 minutes to 24 hours
TWAP_STYLED_MINUTES = (1, 1440)  # worked by the engine: from 1 minute
TWAP_STYLES = ("lighter", "passive", "mid", "aggressive")
TWAP_AUTO = ("Il TWAP con stile lavora con Auto: attivalo prima di inviarlo", "A styled TWAP works through Auto: turn it on first")
TWAP_DEFAULT_BOUND = 0.03  # no price given: Lighter's 3% maximum slippage for a TWAP
ICE_SLICE = (1, 50)  # % of the order shown at a time
CHASE_SLICE = (1, 100)
BASKET_LEGS = 10
BASKET_CHECKS = 6  # looks at the account after a basket, half a second apart


def scale_prices(o: OrderReq, m):
    """A scale order's prices and each one's share of the size."""
    n = o.scale_count
    if not 2 <= n <= 20:
        raise Blocked(L("Scale: da 2 a 20 ordini", "Scale: from 2 to 20 orders"))
    if not (o.scale_from and o.scale_to) or o.scale_from == o.scale_to or o.scale_from < 0 or o.scale_to < 0:
        raise Blocked(L("Scale: inserisci i due prezzi", "Scale: enter the two prices"))
    if o.unit == "risk_usd":
        raise Blocked(L("Scale: usa USD, quantità o % capitale", "Scale: use USD, quantity or % of equity"))
    lo, hi = sorted((o.scale_from, o.scale_to))
    prices = [m.round_price(lo + (hi - lo) * i / (n - 1)) for i in range(n)]
    weights = {"low": list(range(n, 0, -1)), "high": list(range(1, n + 1))}.get(o.scale_dist, [1] * n)
    total = sum(weights)
    return prices, [w / total for w in weights]


async def plan_order(o: OrderReq, check_sides=True):
    for trigger, limit in ((o.sl_price, o.sl_limit_price), (o.tp_price, o.tp_limit_price)):
        if limit is not None and (not trigger or not trigger > 0 or not math.isfinite(trigger)
                                  or not limit > 0 or not math.isfinite(limit)):
            raise Blocked(L("Il prezzo limite dell'uscita richiede un trigger e un prezzo valido",
                            "An exit limit requires a trigger and a valid price"))
    """Size, prices and risk checks for a ticket. Raises Blocked / ValueError."""
    m = api.markets.get(o.market_id)
    if not m:
        raise Blocked(L("Mercato sconosciuto", "Unknown market"))
    side = 1 if o.side == "buy" else -1
    advanced = o.kind in ("conditional", "twap", "scale", "chase", "iceberg")
    if advanced and (o.sl_price or o.tp_price or o.trail or o.tp_levels):
        raise Blocked(L("SL, TP e trailing si aggiungono alla posizione dopo l'ordine",
                        "SL, TP and trailing are added to the position after the order"))
    scale = scale_prices(o, m) if o.kind == "scale" else None
    if o.kind in ("chase", "iceberg") and not engine.armed:
        raise Blocked(L("Chase e Iceberg lavorano con Auto: attivalo prima di inviarli", "Chase and Iceberg work through Auto: turn it on first"))
    if o.kind == "twap" and o.twap_style not in TWAP_STYLES:
        raise Blocked(L("Stile del TWAP sconosciuto", "Unknown TWAP style"))
    if o.kind == "twap" and o.twap_style != "lighter" and not engine.armed:
        raise Blocked(L(*TWAP_AUTO))
    if o.kind in ("limit", "iceberg"):
        if not o.price:
            raise Blocked(L("Gli ordini limit richiedono un prezzo", "Limit orders need a price"))
        ref = o.price
    elif o.kind == "conditional":
        if not o.trigger_price or o.trigger_price <= 0:
            raise Blocked(L("Inserisci il prezzo di attivazione", "Enter the trigger price"))
        if o.cond_exec == "limit" and not o.price:
            raise Blocked(L("Gli ordini limit richiedono un prezzo", "Limit orders need a price"))
        ref = o.price if o.cond_exec == "limit" else o.trigger_price
    elif scale:
        ref = sum(p * w for p, w in zip(*scale))
    else:
        ref = risk.quote(o.market_id, side)
    acc = engine.account
    if o.unit == "base":
        size = o.size
    elif o.unit == "risk_usd":
        if not o.sl_price or o.sl_price == ref:
            raise Blocked(L("La size a rischio fisso richiede uno stop-loss lontano dall'entrata",
                            "Risk sizing needs a stop-loss away from entry"))
        size = o.size / abs(ref - o.sl_price)
    elif o.unit == "equity_pct":
        if not acc or not 0 < o.size <= 100:
            raise Blocked(L("La % del capitale richiede l'account caricato e un valore tra 0 e 100",
                            "Equity % needs a loaded account and a value between 0 and 100"))
        size = acc["total_value"] * o.size / 100 / ref
    else:
        size = o.size / ref
    size = round(size, m.size_decimals)
    if size <= 0:
        raise Blocked(L("Size sotto la precisione del mercato", "Size is below market precision"))
    slip_bps = o.slippage_bps if o.slippage_bps is not None else risk.limits["slippage_bps_cap"]
    worst = ref if o.kind in ("limit", "iceberg") or (o.kind == "conditional" and o.cond_exec == "limit") else ref * (1 + side * slip_bps / 10000)
    extra = {}
    if o.kind == "chase" and o.chase_minutes is not None and not 0 < o.chase_minutes <= 1440:
        raise Blocked(L("Il tempo del chase va fino a 24 ore", "A chase's time goes up to 24 hours"))
    if o.kind == "chase" and o.chase_slice is not None:
        if not CHASE_SLICE[0] <= o.chase_slice <= CHASE_SLICE[1]:
            raise Blocked(L("La parte visibile del chase va dall'1% al 100%", "A chase's visible part goes from 1% to 100%"))
        small = size * o.chase_slice / 100 * 0.8
        if small < m.min_base or small * ref < m.min_quote:
            raise Blocked(L(f"Chase: un pezzo è sotto il minimo dell'exchange ({m.min_base:g} {m.symbol} o {m.min_quote:g} USD). Mostrane di più o usa una size più grande.",
                            f"Chase: a piece is below the exchange minimum ({m.min_base:g} {m.symbol} or {m.min_quote:g} USD). Show more of it or use a bigger size."))
    if o.kind == "iceberg":
        if not o.ice_slice or not ICE_SLICE[0] <= o.ice_slice <= ICE_SLICE[1]:
            raise Blocked(L("La fetta dell'iceberg va dall'1% al 50%", "An iceberg's slice goes from 1% to 50%"))
        small = size * o.ice_slice / 100 * 0.8
        if small < m.min_base or small * ref < m.min_quote:
            raise Blocked(L(f"Iceberg: una fetta è sotto il minimo dell'exchange ({m.min_base:g} {m.symbol} o {m.min_quote:g} USD). Usa una fetta o una size più grande.",
                            f"Iceberg: a slice is below the exchange minimum ({m.min_base:g} {m.symbol} or {m.min_quote:g} USD). Use a bigger slice or size."))
    if o.kind == "twap":
        if o.twap_style != "lighter":
            if not o.twap_minutes or not TWAP_STYLED_MINUTES[0] <= o.twap_minutes <= TWAP_STYLED_MINUTES[1]:
                raise Blocked(L("La durata del TWAP va da 1 minuto a 24 ore", "A TWAP lasts from 1 minute to 24 hours"))
        elif not o.twap_minutes or not TWAP_MINUTES[0] <= o.twap_minutes <= TWAP_MINUTES[1]:
            raise Blocked(L("La durata del TWAP va da 5 minuti a 24 ore", "A TWAP lasts from 5 minutes to 24 hours"))
        worst = o.price or ref * (1 + side * TWAP_DEFAULT_BOUND)
    elif o.kind == "conditional":
        at = feed.mark(o.market_id) or ref
        extra["cond_stop"] = o.trigger_price > at if side > 0 else o.trigger_price < at
    elif scale:
        levels_, left = [], size
        for i, (price, share) in enumerate(zip(*scale)):
            qty = round(left if i == len(scale[0]) - 1 else size * share, m.size_decimals)
            left -= qty
            if qty < m.min_base or qty * price < m.min_quote:
                raise Blocked(L(f"Scale: {qty:g} {m.symbol} a {price:g} è sotto il minimo dell'exchange ({m.min_base:g} {m.symbol} o {m.min_quote:g} USD). Usa meno ordini o una size più grande.",
                                f"Scale: {qty:g} {m.symbol} at {price:g} is below the exchange minimum ({m.min_base:g} {m.symbol} or {m.min_quote:g} USD). Use fewer orders or a larger size."))
            levels_.append({"price": price, "qty": qty})
        if check_sides:  # a price on the other side of the market would fill at once
            stats = feed.stats.get(o.market_id) or {}
            ask, bid = stats.get("ask"), stats.get("bid")
            for x in levels_:
                if (side > 0 and ask and x["price"] >= ask) or (side < 0 and bid and x["price"] <= bid):
                    raise Blocked(L(f"Scale: {x['price']:g} attraverserebbe il prezzo e verrebbe eseguito subito",
                                    f"Scale: {x['price']:g} would cross the price and fill at once"))
        extra["scale_levels"] = levels_
    if o.reduce_only and (o.sl_price or o.tp_price or o.trail or o.tp_levels):
        raise Blocked(L("Le chiusure reduce-only non possono avere SL/TP", "Reduce-only closes cannot attach SL/TP"))
    if o.trail:
        trail_fields(o.trail)
    mark = feed.mark(o.market_id) if o.kind == "market" else None
    if o.tp_levels and o.tp_price:
        raise Blocked(L("Usa un solo take-profit o i livelli, non entrambi", "Use one take-profit or the levels, not both"))
    levels = exit_levels(o, m, size, side, ref, mark, check_sides) if o.tp_levels else None
    await risk.review(acc, o.market_id, side, size, ref, o.sl_price, o.tp_price, slip_bps, o.reduce_only, mark,
                      check_sides=check_sides)
    return {"size": size, "side": side, "ref": ref, "worst": m.round_price(worst), "notional": size * ref,
            "slippage_bps": slip_bps, **({"tp_levels": levels} if levels else {}), **extra}


@app.post("/api/preview")
async def preview(o: OrderReq, live: bool = False):
    """live: the ticket while it is being filled in, so a half-typed SL/TP isn't flagged yet."""
    try:
        plan = await plan_order(o, check_sides=not live)
        return {"ok": True, **plan}
    except (Blocked, ValueError) as e:
        return {"ok": False, "error": str(e)}


@app.post("/api/order")
async def place_order(o: OrderReq):
    try:
        plan = await plan_order(o)
    except (Blocked, ValueError) as e:
        raise HTTPException(400, str(e))
    m = api.markets[o.market_id]
    signed = plan["size"] * plan["side"]
    try:
        if o.kind == "conditional":
            await api.conditional_order(o.market_id, signed, plan["cond_stop"], o.trigger_price, plan["worst"],
                                        o.cond_exec == "limit", o.reduce_only)
        elif o.kind == "twap" and o.twap_style != "lighter":
            engine.start_working("twap", o.market_id, plan["side"], plan["size"], reduce_only=o.reduce_only, cap=o.price or None,
                                 minutes=o.twap_minutes, style=o.twap_style)
        elif o.kind == "twap":
            await api.twap_order(o.market_id, signed, plan["worst"], o.twap_minutes, o.reduce_only)
        elif o.kind == "chase":
            engine.start_working("chase", o.market_id, plan["side"], plan["size"], reduce_only=o.reduce_only, cap=o.chase_cap,
                                 until=time.time() + o.chase_minutes * 60 if o.chase_minutes else None, then_market=o.chase_market,
                                 slice_pct=o.chase_slice if o.chase_slice and o.chase_slice < 100 else None)
        elif o.kind == "iceberg":
            engine.start_working("iceberg", o.market_id, plan["side"], plan["size"], reduce_only=o.reduce_only, price=m.round_price(o.price),
                                 slice_pct=o.ice_slice, post_only=o.post_only)
        elif o.kind == "scale":
            await api.limit_orders_batch(
                o.market_id, [(x["qty"] * plan["side"], x["price"]) for x in plan["scale_levels"]],
                reduce_only=o.reduce_only, post_only=o.post_only,
            )
        elif o.reduce_only:
            if o.kind == "limit":
                await api.limit_order(o.market_id, signed, o.price, reduce_only=True, post_only=o.post_only)
            else:
                await api.market_order(o.market_id, signed, plan["ref"], reduce_only=True,
                                       slippage_pct=plan["slippage_bps"] / 100)
        else:
            await api.entry(o.market_id, signed, o.kind, plan["worst"], o.sl_price, o.tp_price,
                            slippage_pct=plan["slippage_bps"] / 100, post_only=o.post_only,
                            **{k: v for k, v in (("sl_limit_price", o.sl_limit_price), ("tp_limit_price", o.tp_limit_price)) if v is not None})
    except Exception as e:
        engine.note(f"manual order failed: {e}", "error")
        raise HTTPException(400, str(e))
    engine.note(f"manual {o.kind} {o.side} {plan['size']} {m.symbol} @ ~{plan['ref']}"
                + (f" SL {o.sl_price}" if o.sl_price else "") + (f" TP {o.tp_price}" if o.tp_price else ""), "warning")
    if o.trail:
        rule = engine.set_market_stop(o.market_id, trail_fields(o.trail))
        engine.note(f"{engine.describe(rule)} (from the ticket)", "warning")
    if plan.get("tp_levels"):
        held = (engine._position(o.market_id) or {}).get("size", 0.0)
        rule = engine.set_exit_plan(o.market_id, plan["tp_levels"], o.be_after_tp1, before=held, size=signed)
        if o.kind == "market":  # filled already: the take-profits go now, Auto or not
            try:
                await engine.place_exits(rule, held + signed)
            except Exception as e:
                engine.note(f"{m.symbol} scaled TPs not all placed: {e} (Auto retries)", "error", rule)
            engine.save()
    return {"ok": True, "size": plan["size"], "armed": engine.armed}


# ---------- pair trade: both legs of a spread ----------
class PairReq(BaseModel):
    long_id: int
    short_id: int
    size_usd: float                   # total value
    long_share: float = 0.5           # the long leg's part of it (a hedge ratio), the short leg gets the rest
    slippage_bps: float | None = None


@app.post("/api/pair_order")
async def pair_order(r: PairReq):
    """Buy one market and sell the other (half the value each, or split by a hedge ratio), each with a market order. Both legs are
    planned and checked first (margin for the two together too); if the second one fails, the first stays
    open and the answer says so, so the UI can offer to close it."""
    if r.long_id == r.short_id:
        raise HTTPException(400, L("Scegli due mercati diversi", "Pick two different markets"))
    if not 0.1 <= r.long_share <= 0.9:
        raise HTTPException(400, L("Pesi delle gambe fuori misura", "Leg weights out of range"))
    legs = [OrderReq(market_id=mid, side=side, kind="market", size=r.size_usd * share, unit="usd", slippage_bps=r.slippage_bps)
            for mid, side, share in ((r.long_id, "buy", r.long_share), (r.short_id, "sell", 1 - r.long_share))]
    try:
        plans = [await plan_order(o) for o in legs]
    except (Blocked, ValueError) as e:
        raise HTTPException(400, str(e))
    acc = engine.account
    if acc:
        lev = lambda mid: (acc.get("settings", {}).get(mid, {}).get("leverage") or api.markets[mid].default_leverage or 1)
        need = sum(p["notional"] / lev(o.market_id) for o, p in zip(legs, plans))
        if need > acc["available"]:
            raise HTTPException(400, L(f"Margine insufficiente per le due gambe: servono {need:,.2f} USD, disponibili {acc['available']:,.2f}",
                                       f"Not enough margin for both legs: {need:,.2f} USD needed, {acc['available']:,.2f} available"))
    try:
        await api.basket_orders([(o.market_id, plan["size"] * plan["side"], plan["worst"]) for o, plan in zip(legs, plans)])
    except Exception as e:
        engine.note(f"pair order failed: {e}", "error")
        raise HTTPException(400, str(e))
    done = [{"market_id": o.market_id, "symbol": api.markets[o.market_id].symbol, "side": o.side, "size": plan["size"], "price": plan["ref"]}
            for o, plan in zip(legs, plans)]
    engine.note(f"manual pair: long {done[0]['size']} {done[0]['symbol']} / short {done[1]['size']} {done[1]['symbol']}", "warning")
    _add_pair(r.long_id, r.short_id, done[0]["size"], done[1]["size"], done[0]["price"], done[1]["price"])
    return {"ok": True, "legs": done}


# ---------- RFQ: ask the market makers for liquidity, then trade against the book as usual ----------
class RfqReq(BaseModel):
    market_id: int
    side: str
    size: float
    unit: str = "usd"
    reduce_only: bool = False


def rfq_error(e):
    return L("Hai già 3 RFQ aperte su questo mercato: aspetta che si chiudano", "You already have 3 RFQs open on this market: wait for them to close") if "64013" in str(e) else str(e)


@app.post("/api/rfq")
async def rfq_create(r: RfqReq):
    try:
        plan = await plan_order(OrderReq(market_id=r.market_id, side=r.side, kind="market", size=r.size, unit=r.unit, reduce_only=r.reduce_only))
        view = await api.rfq_create(r.market_id, plan["side"] > 0, plan["size"])
    except Exception as e:
        raise HTTPException(400, rfq_error(e))
    engine.note(f"RFQ {view['id']}: {r.side} {plan['size']} {api.markets[r.market_id].symbol}", "warning")
    return {**view, "size": plan["size"]}


@app.get("/api/rfq/{rfq_id}")
async def rfq_get(rfq_id: int):
    try:
        return await api.rfq_get(rfq_id)
    except Exception as e:
        raise HTTPException(400, rfq_error(e))


@app.post("/api/rfq/{rfq_id}/status")
async def rfq_status(rfq_id: int, status: str):
    if status not in ("order_created", "closed"):
        raise HTTPException(400, L("Stato non valido", "Invalid status"))
    try:
        return await api.rfq_update(rfq_id, status)
    except Exception as e:
        raise HTTPException(400, rfq_error(e))


# ---------- basket: several markets in one send ----------
class BasketLeg(BaseModel):
    market_id: int
    side: str
    size_usd: float


class BasketReq(BaseModel):
    legs: list[BasketLeg]
    slippage_bps: float | None = None


@app.post("/api/basket")
async def basket_order(r: BasketReq):
    """Market orders on 2 to 10 markets, all checked first and sent in one batch. Lighter's API docs don't say a batch is
    all-or-nothing, so the answer reports what each market really filled and the UI offers to close the rest."""
    if not 2 <= len(r.legs) <= BASKET_LEGS or len({x.market_id for x in r.legs}) != len(r.legs):
        raise HTTPException(400, L(f"Il basket vuole da 2 a {BASKET_LEGS} mercati diversi", f"A basket takes 2 to {BASKET_LEGS} different markets"))
    orders = [OrderReq(market_id=x.market_id, side=x.side, kind="market", size=x.size_usd, unit="usd", slippage_bps=r.slippage_bps) for x in r.legs]
    plans = []
    for o in orders:
        try:
            plans.append(await plan_order(o))
        except (Blocked, ValueError) as e:
            sym = api.markets[o.market_id].symbol if o.market_id in api.markets else o.market_id
            raise HTTPException(400, f"{sym}: {e}")
    acc = engine.account
    if acc:
        lev = lambda mid: (acc.get("settings", {}).get(mid, {}).get("leverage") or api.markets[mid].default_leverage or 1)
        need = sum(p["notional"] / lev(o.market_id) for o, p in zip(orders, plans))
        if need > acc["available"]:
            raise HTTPException(400, L(f"Margine insufficiente per il basket: servono {need:,.2f} USD, disponibili {acc['available']:,.2f}",
                                       f"Not enough margin for the basket: {need:,.2f} USD needed, {acc['available']:,.2f} available"))
    held = lambda a, mid: next((p["size"] for p in (a or {}).get("positions", []) if p["market_id"] == mid), 0.0)
    try:  # read now: what filled is worked out from this, and the engine's copy can be seconds old
        acc = await api.account() or acc
    except Exception as e:
        log.info("basket: account not read: %s", e)
    before = {o.market_id: held(acc, o.market_id) for o in orders}
    try:
        await api.basket_orders([(o.market_id, p["size"] * p["side"], p["worst"]) for o, p in zip(orders, plans)])
    except Exception as e:
        engine.note(f"basket failed: {e}", "error")
        raise HTTPException(400, str(e))
    legs, now = [], None
    for _ in range(BASKET_CHECKS):  # market orders settle within moments: read what each one did
        await asyncio.sleep(0.5)
        try:
            now = await api.account()
        except Exception as e:
            log.info("basket: account not read: %s", e)
            continue
        if all(abs(held(now, o.market_id) - before[o.market_id]) >= p["size"] * 0.99 for o, p in zip(orders, plans)):
            break
    if now:
        engine.account = now
    for o, p in zip(orders, plans):
        m = api.markets[o.market_id]
        filled = max(0.0, (held(now, o.market_id) - before[o.market_id]) * p["side"]) if now else None
        legs.append({"market_id": o.market_id, "symbol": m.symbol, "side": o.side, "size": p["size"], "filled": round(filled, m.size_decimals) if filled is not None else None})
    engine.note("manual basket: " + ", ".join(f"{x['side']} {x['size']} {x['symbol']}" for x in legs), "warning")
    return {"ok": True, "legs": legs}


# Pairs: Lighter keeps one position per market, so a pair's leg can be part of a bigger position (a WTI
# long already open, plus the pair's WTI). LighterDeck records each pair's own quantities and entry prices;
# a pair shrinks when its market's position gets smaller than its leg, and ends when a leg is gone or flips.
PAIRS_FILE = config.DATA_DIR / "pairs.json"


def _pairs():
    try:
        return json.loads(PAIRS_FILE.read_text())
    except (OSError, ValueError):
        return []


def _save_pairs(pairs):
    PAIRS_FILE.write_text(json.dumps(pairs, indent=1))


def _add_pair(long_id, short_id, long_qty, short_qty, long_entry, short_entry):
    pairs = _pairs()
    pairs.append({"id": f"{long_id}-{short_id}-{int(time.time() * 1000)}", "long_id": long_id, "short_id": short_id,
                  "long_qty": long_qty, "short_qty": short_qty, "long_entry": long_entry, "short_entry": short_entry,
                  "at": time.time()})
    _save_pairs(pairs)


async def _legs_from_fills(p, positions):
    """A pair recorded without its quantities (before they were kept): its legs are the fills on each market
    in the 20 seconds before it was recorded (both legs go out within a second or two); without them, the whole position."""
    for key, mid, side in (("long", p["long_id"], "buy"), ("short", p["short_id"], "sell")):
        qty = cost = 0.0
        try:
            for f in await api.trades(market_id=mid):
                if f["side"] == side and p["at"] * 1000 - 20000 <= f["ts"] <= p["at"] * 1000 + 5000:
                    qty += f["size"]
                    cost += f["size"] * f["price"]
        except Exception as e:
            log.info("pair %s: fills not read: %s", p["id"], e)
        pos = positions.get(mid) or {}
        p[f"{key}_qty"] = qty or abs(pos.get("size", 0))
        p[f"{key}_entry"] = cost / qty if qty else pos.get("entry", 0)


@app.get("/api/pairs")
async def get_pairs():
    pairs = _pairs()
    if engine.account is None:
        return pairs
    positions = {p["market_id"]: p for p in engine.account.get("positions", [])}
    # what each position still has for the pairs, oldest pair first: two pairs never count the same units
    free = {mid: abs(p["size"]) for mid, p in positions.items()}
    out, changed = [], False
    for p in pairs:
        if "long_qty" not in p:
            await _legs_from_fills(p, positions)
            changed = True
        lp, sp = positions.get(p["long_id"]), positions.get(p["short_id"])
        lq = min(p["long_qty"], free.get(p["long_id"], 0)) if lp and lp["size"] > 0 else 0
        sq = min(p["short_qty"], free.get(p["short_id"], 0)) if sp and sp["size"] < 0 else 0
        if lq <= 1e-12 or sq <= 1e-12:
            changed = True
            continue
        if (lq, sq) != (p["long_qty"], p["short_qty"]):
            p["long_qty"], p["short_qty"] = lq, sq
            changed = True
        free[p["long_id"]] -= lq
        free[p["short_id"]] -= sq
        out.append(p)
    if changed:
        _save_pairs(out)
    return out


class PairGroupReq(BaseModel):
    long_id: int
    short_id: int


@app.post("/api/pairs")
async def group_pair(r: PairGroupReq):
    """Group a long and a short position already open into a pair: what each has outside other pairs, at
    their entry prices."""
    positions = {p["market_id"]: p for p in (engine.account or {}).get("positions", [])}
    lp, sp = positions.get(r.long_id), positions.get(r.short_id)
    if not (lp and lp["size"] > 0 and sp and sp["size"] < 0):
        raise HTTPException(400, L("Serve una posizione long e una short aperte", "It needs an open long and an open short position"))
    taken = {}
    for p in await get_pairs():
        taken[p["long_id"]] = taken.get(p["long_id"], 0) + p["long_qty"]
        taken[p["short_id"]] = taken.get(p["short_id"], 0) + p["short_qty"]
    lq, sq = lp["size"] - taken.get(r.long_id, 0), -sp["size"] - taken.get(r.short_id, 0)
    if lq <= 1e-12 or sq <= 1e-12:
        raise HTTPException(400, L("Queste posizioni sono già tutte in coppia", "These positions are already all in pairs"))
    _add_pair(r.long_id, r.short_id, lq, sq, lp["entry"], sp["entry"])
    return await get_pairs()


@app.delete("/api/pairs/{pair_id}")
async def ungroup_pair(pair_id: str):
    _save_pairs([p for p in _pairs() if p["id"] != pair_id])
    return await get_pairs()


@app.post("/api/pairs/{pair_id}/close")
async def close_pair(pair_id: str, fraction: float = 1.0):
    """Close a share of the pair: a reduce-only market order on each leg for that share of the pair's own
    quantity, so the rest of a bigger position on the same market stays open."""
    pairs = await get_pairs()
    p = next((x for x in pairs if x["id"] == pair_id), None)
    if not p:
        raise HTTPException(400, L("Coppia non trovata", "Pair not found"))
    f = min(max(fraction, 0.0), 1.0)
    to_close = []
    slip = config.MAX_SLIPPAGE_PCT / 100
    for key, mid, sign in (("long", p["long_id"], 1), ("short", p["short_id"], -1)):
        m = api.markets[mid]
        size = round(p[f"{key}_qty"] * f, m.size_decimals)
        if size <= 0:
            continue
        try:
            ref = risk.quote(mid, -sign)
        except Blocked:
            ref = feed.mark(mid)
        signed = -sign * size
        worst = m.round_price(ref * (1 - slip if signed < 0 else 1 + slip))
        to_close.append((key, m, size, (mid, signed, worst)))
    if to_close:
        try:
            await api.basket_orders([x[3] for x in to_close], reduce_only=True)
        except Exception as e:
            engine.note(f"manual close {int(f * 100)}% of pair {api.markets[p['long_id']].symbol}/{api.markets[p['short_id']].symbol} failed: {e}", "error")
            raise HTTPException(400, str(e))
        for key, m, size, _ in to_close:
            p[f"{key}_qty"] = round(p[f"{key}_qty"] - size, m.size_decimals)
    keep = [x for x in pairs if x["id"] != pair_id] + ([p] if p["long_qty"] > 0 and p["short_qty"] > 0 and f < 0.999 else [])
    _save_pairs(keep)
    engine.note(f"manual close {int(f * 100)}% of pair {api.markets[p['long_id']].symbol}/{api.markets[p['short_id']].symbol}", "warning")
    return {"ok": True}


# ---------- pair SL/TP on the ratio ----------
# The ratio is the long leg's mark over the short leg's: the pair gains when it rises, so its SL sits below
# the ratio and its TP above. Lighter can't trigger on a ratio, so LighterDeck watches it while Auto is ON.
class PairStopsReq(BaseModel):
    sl: float | None = None
    tp: float | None = None


def _pair_ratio(p):
    a, b = feed.mark(p["long_id"]), feed.mark(p["short_id"])
    return a / b if a and b else None


@app.put("/api/pairs/{pair_id}/stops")
async def set_pair_stops(pair_id: str, r: PairStopsReq):
    await get_pairs()
    pairs = _pairs()
    p = next((x for x in pairs if x["id"] == pair_id), None)
    if not p:
        raise HTTPException(400, L("Coppia non trovata", "Pair not found"))
    ratio = _pair_ratio(p)
    if ratio and r.sl and r.sl >= ratio:
        raise HTTPException(400, L(f"Lo SL della coppia deve stare sotto il rapporto attuale ({ratio:.6g}), altrimenti scatterebbe subito",
                                   f"The pair's SL must be below the current ratio ({ratio:.6g}), or it would trigger at once"))
    if ratio and r.tp and r.tp <= ratio:
        raise HTTPException(400, L(f"Il TP della coppia deve stare sopra il rapporto attuale ({ratio:.6g}), altrimenti scatterebbe subito",
                                   f"The pair's TP must be above the current ratio ({ratio:.6g}), or it would trigger at once"))
    p["sl"], p["tp"] = r.sl or None, r.tp or None
    _save_pairs(pairs)
    sym = f"{api.markets[p['long_id']].symbol}/{api.markets[p['short_id']].symbol}"
    engine.note(f"pair {sym}: SL {p['sl'] or '-'} / TP {p['tp'] or '-'} on the ratio", "warning")
    return {"pairs": await get_pairs(), "armed": engine.armed}


_pair_retry = {}  # pair id -> time of the last failed close, so a failing leg isn't retried every tick


async def pair_watch_loop():
    while True:
        await asyncio.sleep(2)
        if not engine.armed or not api.signer:
            continue
        for p in _pairs():
            if not (p.get("sl") or p.get("tp")) or time.time() - _pair_retry.get(p["id"], 0) < 30:
                continue
            ratio = _pair_ratio(p)
            if not ratio:
                continue
            hit = "sl" if p.get("sl") and ratio <= p["sl"] else "tp" if p.get("tp") and ratio >= p["tp"] else None
            if not hit:
                continue
            sym = f"{api.markets[p['long_id']].symbol}/{api.markets[p['short_id']].symbol}"
            engine.note(f"pair {sym} {hit.upper()} {p[hit]:g} reached (ratio {ratio:.6g}): closing both legs", "warning")
            try:
                await close_pair(p["id"], 1.0)
            except Exception as e:
                _pair_retry[p["id"]] = time.time()
                engine.note(f"pair {sym}: close failed, retrying in 30 s: {getattr(e, 'detail', e)}", "error")


# ---------- trailing stop on an open position ----------
@app.put("/api/trail/{market_id}")
async def set_trail(market_id: int, t: TrailReq):
    if market_id not in api.markets:
        raise HTTPException(400, L("Mercato sconosciuto", "Unknown market"))
    try:
        rule = engine.set_market_stop(market_id, trail_fields(t))
    except Blocked as e:
        raise HTTPException(400, str(e))
    engine.note(f"{engine.describe(rule)} (from the position)", "warning")
    return {"stops": engine.market_stops(), "armed": engine.armed}


@app.delete("/api/trail/{market_id}")
async def delete_trail(market_id: int):
    engine.set_market_stop(market_id, None)
    return {"stops": engine.market_stops()}


@app.get("/api/limits")
async def get_limits():
    risk.convert_usd_limits(engine.account)
    equity = (engine.account or {}).get("total_value")
    daily = await risk.daily_pnl() if risk.limits["on"].get("daily_loss_pct") else None
    # what each % is worth right now (the daily loss is measured on the equity at 00:00 UTC)
    return {"limits": risk.limits, "hard_cap_usd": config.MAX_NOTIONAL_USD, "daily_pnl": daily,
            "equity": equity, "day_start_equity": equity - daily if equity and daily is not None else equity}


@app.patch("/api/limits")
async def patch_limits(patch: dict):
    try:
        limits = risk.update(patch)
    except (Blocked, ValueError) as e:
        raise HTTPException(400, str(e))
    engine.note(f"risk limits updated: {patch}", "warning")
    return limits


# ---------- API key added from the UI ----------
class CredentialsReq(BaseModel):
    account_index: int
    api_key_index: int
    private_key: str


@app.get("/api/accounts_for_address")
async def accounts_for_address(address: str):
    if not re.fullmatch(r"0x[0-9a-fA-F]{40}", address.strip()):
        raise HTTPException(400, L("Indirizzo non valido: deve essere 0x seguito da 40 caratteri", "Invalid address: it must be 0x followed by 40 characters"))
    try:
        return await api.accounts_for_address(address.strip())
    except RuntimeError:
        raise HTTPException(404, L("Nessun account Lighter per questo indirizzo", "No Lighter account for this address"))


@app.get("/api/api_keys")
async def api_keys(account_index: int):
    """The key indexes registered on an account, newest first: the key dialog finds which one a private key is."""
    if account_index < 0:
        raise HTTPException(400, L("Indice account non valido", "Invalid account index"))
    try:
        return await api.api_keys(account_index)
    except RuntimeError:
        raise HTTPException(404, L("Nessuna API key su questo account", "No API key on this account"))


@app.post("/api/credentials")
async def set_credentials(req: CredentialsReq):
    if config.CREDENTIALS_SOURCE == "env":
        raise HTTPException(409, L("L'API key è impostata nel file env del server: cambiala lì", "The API key is set in the server env file: change it there"))
    key = req.private_key.strip().removeprefix("0x")
    if not re.fullmatch(r"[0-9a-fA-F]{40,128}", key):
        raise HTTPException(400, L("La chiave privata deve essere in esadecimale", "The private key must be hexadecimal"))
    if not 0 <= req.api_key_index <= 254 or req.account_index < 0:
        raise HTTPException(400, L("Indice account o API key non valido", "Invalid account or API key index"))
    try:
        await api.connect(req.account_index, req.api_key_index, key)
    except ValueError as e:
        raise HTTPException(400, L(f"Lighter non accetta questa chiave: {e}", f"Lighter does not accept this key: {e}"))
    # owner-only file in data/ (git-ignored); never sent back to the browser
    fd = os.open(config.CREDENTIALS_FILE, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as f:
        json.dump({"account_index": req.account_index, "api_key_index": req.api_key_index, "private_key": key}, f)
    config.CREDENTIALS_SOURCE = "ui"
    if go:
        go.set_deck_key(req.account_index, req.api_key_index, key)
    engine.note(f"API key {req.api_key_index} added for account {req.account_index}", "warning")
    return await info()


@app.delete("/api/credentials")
async def delete_credentials():
    if config.CREDENTIALS_SOURCE == "env":
        raise HTTPException(409, L("L'API key è impostata nel file env del server: rimuovila lì", "The API key is set in the server env file: remove it there"))
    engine.set_armed(False)
    await api.disconnect()
    if go:
        go.set_deck_key(None, None, None)
    engine.account = None
    config.CREDENTIALS_FILE.unlink(missing_ok=True)
    config.CREDENTIALS_SOURCE = None
    engine.note("API key removed: read-only", "warning")
    return await info()


@app.post("/api/leverage")
async def set_leverage(market_id: int, leverage: float, cross: bool = True):
    m = api.markets.get(market_id)
    if not m or leverage < 1 or (m.max_leverage and leverage > m.max_leverage):
        raise HTTPException(400, L("Leva fuori dai limiti del mercato", "Leverage outside the market's range"))
    if risk.limits["on"].get("leverage_cap") and leverage > risk.limits["leverage_cap"]:
        raise HTTPException(400, L(f"Leva oltre il tuo limite ({risk.limits['leverage_cap']}x)",
                                   f"Leverage above your limit ({risk.limits['leverage_cap']}x)"))
    try:
        await api.set_leverage(market_id, leverage, cross)
    except Exception as e:
        raise HTTPException(400, str(e))
    engine.note(f"{m.symbol} leverage set to {leverage}x {'cross' if cross else 'isolated'}", "warning")
    return {"ok": True}


@app.post("/api/close")
async def close_position(market_id: int, fraction: float = 1.0):
    pos = engine._position(market_id)
    if not pos:
        raise HTTPException(400, L("Nessuna posizione", "No position"))
    m = api.markets[market_id]
    size = pos["size"] if fraction >= 1 else round(pos["size"] * fraction, m.size_decimals)
    try:
        try:
            ref = risk.quote(market_id, -1 if size > 0 else 1)
        except Blocked:
            ref = feed.mark(market_id)
        await api.market_order(market_id, -size, ref, reduce_only=True)
    except Exception as e:
        raise HTTPException(400, str(e))
    engine.note(f"manual close {int(fraction * 100)}% {pos['symbol']} ({size})", "warning")
    return {"ok": True}


@app.post("/api/reverse")
async def reverse_position(market_id: int):
    """Close the position and open the opposite one of the same size in one market order, like Lighter's
    Reverse. The old SL/TP and managed stop end with it: the new position starts without protection."""
    pos = engine._position(market_id)
    if not pos:
        raise HTTPException(400, L("Nessuna posizione", "No position"))
    m = api.markets[market_id]
    size = pos["size"]
    # the reduce-only triggers that close the old side would sit on the wrong side after the flip
    old = [o for o in await api.active_orders(market_id) if o["reduce_only"] and o["trigger_price"]]
    try:
        try:
            ref = risk.quote(market_id, -1 if size > 0 else 1)
        except Blocked:
            ref = feed.mark(market_id)
        await api.market_order(market_id, -2 * size, ref, reduce_only=False)
    except Exception as e:
        raise HTTPException(400, str(e))
    engine.set_market_stop(market_id, None)
    for o in old:
        try:
            await api.cancel_order(market_id, o["order_index"])
        except Exception as e:  # position-tied SL/TP are already gone with the flip
            log.info("reverse: order %s not cancelled: %s", o["order_index"], e)
    _orders_cache.pop(market_id, None)
    engine.note(f"manual reverse {pos['symbol']}: {size} -> {-size}", "warning")
    return {"ok": True, "size": -size}


class MoveReq(BaseModel):
    market_id: int
    order_index: int
    price: float  # new level: the trigger of a SL/TP, the price of a limit order


@app.post("/api/move_order")
async def move_order(r: MoveReq):
    """Drag an order line on the chart: checked here so a drop can't fire or fill the order by mistake."""
    if not api.signer or r.market_id not in api.markets:
        raise HTTPException(400, L("Trading non attivo", "Trading is not enabled"))
    m = api.markets[r.market_id]
    order = next((o for o in await api.active_orders(r.market_id) if o["order_index"] == r.order_index), None)
    if not order:
        raise HTTPException(400, L("Ordine non trovato: forse è già stato eseguito o annullato",
                                   "Order not found: it may have filled or been cancelled"))
    if order["type"] == "twap":
        raise HTTPException(400, L("Un TWAP non si sposta: annullalo e inviane un altro", "A TWAP can't be moved: cancel it and send another"))
    managed = (engine.market_stop(r.market_id) or {}).get("state", {})
    if managed.get("coi") and managed["coi"] == order["client_order_index"]:
        raise HTTPException(400, L("È lo stop del trailing: cambialo dal bottone Trailing della posizione",
                                   "This is the trailing stop: change it from the position's Trailing button"))
    stats = feed.stats.get(r.market_id) or {}
    price = m.round_price(r.price)
    if price <= 0:
        raise HTTPException(400, L("Prezzo non valido", "Invalid price"))
    if order["trigger_price"]:
        is_sl = "stop" in order["type"]
        closes_long = order["is_ask"]  # a reduce-only sell closes a long
        below = is_sl == closes_long    # a long's SL and a short's TP sit below the price
        mark = stats.get("mark")
        if mark and ((price >= mark) if below else (price <= mark)):
            what = L("Lo stop-loss", "The stop-loss") if is_sl else L("Il take-profit", "The take-profit")
            raise HTTPException(400, L(f"{what} deve stare {'sotto' if below else 'sopra'} il prezzo mark ({mark:g}), altrimenti scatterebbe subito",
                                       f"{what} must be {'below' if below else 'above'} the mark price ({mark:g}), or it would trigger at once"))
        pos = engine._position(r.market_id)
        if is_sl and order["reduce_only"] and pos and (pos["size"] > 0) == closes_long and past_liquidation(pos["size"], price, pos.get("liq")):
            raise HTTPException(400, past_liquidation_text(pos["liq"]))
        # keep the order's own gap between trigger and worst fill price
        worst = order["price"] * price / order["trigger_price"] if order["price"] else price
        await api.modify_order(r.market_id, r.order_index, order["filled"] + order["remaining"], worst, price)
    else:
        bid, ask = stats.get("bid"), stats.get("ask")
        if (not order["is_ask"] and ask and price >= ask) or (order["is_ask"] and bid and price <= bid):
            raise HTTPException(400, L("Il limite attraverserebbe il prezzo e verrebbe eseguito subito",
                                       "The limit would cross the price and fill at once"))
        await api.modify_order(r.market_id, r.order_index, order["filled"] + order["remaining"], price)
    _orders_cache.pop(r.market_id, None)
    engine.note(f"{m.symbol} order {r.order_index} moved to {price:g}")
    return {"ok": True, "price": price}


class PositionStopReq(BaseModel):
    market_id: int
    kind: str                        # "sl" | "tp"
    price: float | None = None       # new trigger; empty removes the order
    order_index: int | None = None   # the position's current SL/TP, if it has one
    limit_price: float | None = None # executed as a limit at this price once triggered; empty: at market
    replace: bool = False            # cancel the current one and send a new one instead of moving it


@app.post("/api/position_sltp")
async def position_sltp(r: PositionStopReq):
    """Set, move or remove a position's SL/TP from the positions table."""
    async def drop_old():
        try:
            await api.cancel_order(r.market_id, r.order_index)
        except Exception as e:
            raise HTTPException(400, str(e))
        _orders_cache.pop(r.market_id, None)
    if not api.signer or r.market_id not in api.markets:
        raise HTTPException(400, L("Trading non attivo", "Trading is not enabled"))
    if r.order_index is not None:
        if r.price and r.limit_price is None and not r.replace:
            return await move_order(MoveReq(market_id=r.market_id, order_index=r.order_index, price=r.price))
        if not r.price:
            await drop_old()
            return {"ok": True}
    pos = engine._position(r.market_id)
    if not pos:
        raise HTTPException(400, L("Nessuna posizione", "No position"))
    m = api.markets[r.market_id]
    price = m.round_price(r.price or 0)
    if price <= 0:
        raise HTTPException(400, L("Prezzo non valido", "Invalid price"))
    is_sl = r.kind == "sl"
    below = is_sl == (pos["size"] > 0)  # a long's SL and a short's TP sit below the price
    mark = feed.mark(r.market_id)
    if mark and ((price >= mark) if below else (price <= mark)):
        what = L("Lo stop-loss", "The stop-loss") if is_sl else L("Il take-profit", "The take-profit")
        raise HTTPException(400, L(f"{what} deve stare {'sotto' if below else 'sopra'} il prezzo mark ({mark:g}), altrimenti scatterebbe subito",
                                   f"{what} must be {'below' if below else 'above'} the mark price ({mark:g}), or it would trigger at once"))
    limit = m.round_price(r.limit_price) if r.limit_price is not None else None
    if limit is not None and limit <= 0:
        raise HTTPException(400, L("Prezzo limite non valido", "Invalid limit price"))
    if is_sl and past_liquidation(pos["size"], price, pos.get("liq")):
        raise HTTPException(400, past_liquidation_text(pos["liq"]))
    # a limit TP/SL (or one changing between market and limit) is replaced: the old one goes only now that the
    # new one has passed every check, so a refusal leaves the position as protected as it was
    if r.order_index is not None:
        await drop_old()
    try:
        # reduce-only trigger order for the position's current size
        await api.stop_order(r.market_id, pos["size"], price, "sl" if is_sl else "tp", limit_price=limit)
    except Exception as e:
        raise HTTPException(400, str(e))
    _orders_cache.pop(r.market_id, None)
    engine.note(f"{m.symbol} {r.kind.upper()} set at {price:g}" + (f" (limit {limit:g})" if limit is not None else "") + " from the positions table")
    return {"ok": True, "price": price}


@app.post("/api/cancel_order")
async def cancel_order(market_id: int, order_index: int):
    try:
        await api.cancel_order(market_id, order_index)
    except Exception as e:
        raise HTTPException(400, str(e))
    return {"ok": True}


@app.post("/api/cancel_all")
async def cancel_all():
    try:
        await api.cancel_all()
    except Exception as e:
        raise HTTPException(400, str(e))
    engine.note("cancelled all open orders", "warning")
    return {"ok": True}


# ---------- automations ----------
@app.get("/api/rules")
async def list_rules():
    return [dict(r, description=engine.describe(r)) for r in engine.rules.values()]


@app.post("/api/rules")
async def add_rule(rule: dict):
    try:
        return engine.add_rule(rule)
    except (ValueError, KeyError) as e:
        raise HTTPException(400, str(e))


@app.patch("/api/rules/{rule_id}")
async def patch_rule(rule_id: str, patch: dict):
    if rule_id not in engine.rules:
        raise HTTPException(404)
    return engine.update_rule(rule_id, patch)


@app.delete("/api/rules/{rule_id}")
async def delete_rule(rule_id: str):
    engine.delete_rule(rule_id)
    return {"ok": True}


@app.post("/api/armed")
async def set_armed(armed: bool):
    engine.set_armed(armed)
    return {"armed": engine.armed}


@app.get("/api/logs")
async def logs():
    return list(engine.logs)


# ---------- a visitor's automations (public site, key in the browser: users.py) ----------
async def visitor(request: Request):
    """The account behind a request: the browser sends a Lighter auth token signed with its key."""
    if not users.available:
        raise HTTPException(404, L("Automazioni non disponibili su questo sito", "Automations aren't available on this site"))
    try:
        return await users.account_of(request.headers.get("x-lighter-auth", ""))
    except PermissionError:
        raise HTTPException(401, L("Lighter non ha riconosciuto la chiave di questo browser: ricollegala",
                                   "Lighter didn't accept this browser's key: connect it again"))


async def visitor_engine(request: Request):
    account, _ = await visitor(request)
    eng = users.engines.get(account)
    if not eng:
        raise HTTPException(400, L("Attiva le automazioni per usare trailing, TP multipli ed eventi",
                                   "Turn automations on to use trailing, scaled exits and event trades"))
    return eng


@app.get("/api/u/status")
async def visitor_status(request: Request, after: int = 0):
    account, _ = await visitor(request)
    eng = users.engines.get(account)
    if not eng:
        return {"on": False}
    return {"on": True, "api_key_index": eng.api.api_key_index, "schnorr": account in users.schnorr, "armed": eng.armed, "stops": eng.market_stops(),
            "exits": eng.exit_plans(), "working": eng.working(), "pairs": _visitor_pairs(account),
            "logs": [l for l in eng.logs if l["seq"] > after]}


class VisitorKeyReq(BaseModel):
    api_key_index: int
    private_key: str


@app.post("/api/u/key")
async def visitor_key(request: Request, k: VisitorKeyReq):
    account, browser_key = await visitor(request)
    if not 0 <= k.api_key_index <= 254:
        raise HTTPException(400, L("Indice API key non valido", "Invalid API key index"))
    try:
        eng = await users.turn_on(account, browser_key, k.api_key_index, k.private_key.strip())
    except ValueError as e:
        if str(e) == "same key":
            raise HTTPException(400, L(f"Serve una chiave diversa da quella del browser (#{browser_key}): crea un'altra API key su Lighter",
                                       f"It must be another key than the browser's (#{browser_key}): create a second API key on Lighter"))
        raise HTTPException(400, L(f"Lighter non accetta questa chiave: {e}", f"Lighter doesn't accept this key: {e}"))
    return {"on": True, "api_key_index": eng.api.api_key_index, "armed": eng.armed}


@app.delete("/api/u/key")
async def visitor_key_off(request: Request):
    account, _ = await visitor(request)
    eng = users.engines.get(account)
    index = eng.api.api_key_index if eng else None
    revoked = await users.turn_off(account, revoke=True)
    return {"on": False, "revoked": revoked, "api_key_index": index}


class DevicePingReq(BaseModel):
    agent: str = ""
    device_id: str = ""


class DeviceLabelReq(BaseModel):
    label: str = ""


@app.get("/api/u/devices")
async def visitor_devices(request: Request):
    account, _ = await visitor(request)
    eng = users.engines.get(account)
    return {"devices": users.devices_list(account), "auto_key": eng.api.api_key_index if eng else None}


@app.post("/api/u/devices/ping")
async def visitor_devices_ping(request: Request, req: DevicePingReq):
    account, key_index = await visitor(request)
    return {"ok": True, "device": users.devices_ping(account, key_index, req.agent, req.device_id)}


@app.patch("/api/u/devices/{key_index}")
async def visitor_devices_rename(request: Request, key_index: int, req: DeviceLabelReq):
    account, _ = await visitor(request)
    if not 0 <= key_index <= 254:
        raise HTTPException(400, L("Indice API key non valido", "Invalid API key index"))
    users.devices_rename(account, key_index, req.label)
    return {"devices": users.devices_list(account)}


class AccountPrefsReq(BaseModel):
    keys: dict = {}


@app.get("/api/u/prefs")
async def visitor_prefs_get(request: Request):
    account, _ = await visitor(request)
    return {"keys": users.prefs_get(account)}


@app.put("/api/u/prefs")
async def visitor_prefs_put(request: Request, req: AccountPrefsReq):
    account, _ = await visitor(request)
    try:
        users.prefs_put(account, req.keys)
    except ValueError:
        raise HTTPException(413, L("Preferenze troppo grandi", "Preferences too large"))
    return {"ok": True}


@app.post("/api/u/armed")
async def visitor_armed(request: Request, armed: bool):
    eng = await visitor_engine(request)
    eng.set_armed(armed)
    return {"armed": eng.armed}


@app.put("/api/u/trail/{market_id}")
async def visitor_trail(request: Request, market_id: int, t: TrailReq):
    eng = await visitor_engine(request)
    if market_id not in api.markets:
        raise HTTPException(400, L("Mercato sconosciuto", "Unknown market"))
    try:
        rule = eng.set_market_stop(market_id, trail_fields(t))
    except Blocked as e:
        raise HTTPException(400, str(e))
    eng.note(f"{eng.describe(rule)} (from the browser)", "warning")
    return {"stops": eng.market_stops(), "armed": eng.armed}


@app.delete("/api/u/trail/{market_id}")
async def visitor_trail_off(request: Request, market_id: int):
    eng = await visitor_engine(request)
    eng.set_market_stop(market_id, None)
    return {"stops": eng.market_stops(), "armed": eng.armed}


class ExitLevel(BaseModel):
    price: float
    qty: float


class ExitPlanReq(BaseModel):
    market_id: int
    levels: list[ExitLevel]
    be_after_tp1: bool = True
    before: float = 0.0   # signed position when the entry was sent
    size: float           # the entry's signed size


@app.post("/api/u/exit_plan")
async def visitor_exit_plan(request: Request, r: ExitPlanReq):
    """Scaled exits of an order the browser just sent: the engine places the TPs once it has filled."""
    eng = await visitor_engine(request)
    if r.market_id not in api.markets or not 2 <= len(r.levels) <= 5 or not r.size:
        raise HTTPException(400, L("Uscite scalari non valide", "Invalid scaled exits"))
    rule = eng.set_exit_plan(r.market_id, [l.model_dump() for l in r.levels], r.be_after_tp1, before=r.before, size=r.size)
    eng.note(f"{eng.describe(rule)} (from the browser)", "warning")
    return {"exits": eng.exit_plans()}


EVENT_RULE_FIELDS = ("size_usd", "stop_pct", "tp_pct", "delay_s", "range_minutes", "buffer_pct", "window_minutes", "max_spread_pct",
                     "trail_pct", "trail_activate_pct", "breakeven_at_pct")


class WorkingReq(BaseModel):
    kind: str
    market_id: int
    side: int
    qty: float
    reduce_only: bool = False
    cap: float | None = None
    minutes: float | None = None
    then_market: bool = False
    price: float | None = None
    slice_pct: float | None = None
    post_only: bool = False
    style: str | None = None  # TWAP: passive, mid or aggressive; minutes is its time


@app.post("/api/u/working")
async def visitor_working(request: Request, r: WorkingReq):
    """A chase or iceberg from the browser: the ticket has checked it, this engine works it with the dedicated key."""
    eng = await visitor_engine(request)
    m = eng.api.markets.get(r.market_id)
    if not m or r.side not in (1, -1) or r.qty <= 0 or r.kind not in ("chase", "iceberg", "twap"):
        raise HTTPException(400, L("Ordine non valido", "Invalid order"))
    try:
        if r.kind == "twap":
            if r.style not in TWAP_STYLES[1:] or not r.minutes or not TWAP_STYLED_MINUTES[0] <= r.minutes <= TWAP_STYLED_MINUTES[1]:
                raise ValueError(L("TWAP non valido", "Invalid TWAP"))
            eng.start_working("twap", r.market_id, r.side, r.qty, reduce_only=r.reduce_only, cap=r.cap if r.cap and r.cap > 0 else None,
                              minutes=r.minutes, style=r.style)
        elif r.kind == "chase":
            if r.minutes is not None and not 0 < r.minutes <= 1440:
                raise ValueError(L("Il tempo del chase va fino a 24 ore", "A chase's time goes up to 24 hours"))
            if r.slice_pct is not None and not CHASE_SLICE[0] <= r.slice_pct <= CHASE_SLICE[1]:
                raise ValueError(L("La parte visibile del chase va dall'1% al 100%", "A chase's visible part goes from 1% to 100%"))
            eng.start_working("chase", r.market_id, r.side, r.qty, reduce_only=r.reduce_only, cap=r.cap if r.cap and r.cap > 0 else None,
                              until=time.time() + r.minutes * 60 if r.minutes else None, then_market=r.then_market,
                              slice_pct=r.slice_pct if r.slice_pct and r.slice_pct < 100 else None)
        else:
            if not r.price or r.price <= 0 or not r.slice_pct or not ICE_SLICE[0] <= r.slice_pct <= ICE_SLICE[1]:
                raise ValueError(L("Iceberg non valido", "Invalid iceberg"))
            eng.start_working("iceberg", r.market_id, r.side, r.qty, reduce_only=r.reduce_only, price=m.round_price(r.price), slice_pct=r.slice_pct, post_only=r.post_only)
    except ValueError as e:
        raise HTTPException(400, str(e))
    return {"ok": True, "working": eng.working()}


@app.get("/api/u/rules")
async def visitor_rules(request: Request):
    account, _ = await visitor(request)
    eng = users.engines.get(account)
    return [dict(r, description=eng.describe(r)) for r in eng.rules.values()] if eng else []


@app.post("/api/u/rules")
async def visitor_add_rule(request: Request, rule: dict):
    """Event trades only (stops and exits have their own calls), with known fields only."""
    eng = await visitor_engine(request)
    if rule.get("type") != "event_trade" or rule.get("mode") not in ("long", "short", "breakout"):
        raise HTTPException(400, L("Regola non valida", "Invalid rule"))
    try:
        clean = {"type": "event_trade", "market_id": int(rule["market_id"]), "event_id": str(rule["event_id"]), "mode": rule["mode"],
                 **{k: float(rule[k]) for k in EVENT_RULE_FIELDS if rule.get(k) is not None}}
        if not clean.get("size_usd", 0) > 0:
            raise ValueError("size")
        return eng.add_rule(clean)
    except (ValueError, KeyError, TypeError) as e:
        raise HTTPException(400, L(f"Regola non valida: {e}", f"Invalid rule: {e}"))


@app.patch("/api/u/rules/{rule_id}")
async def visitor_patch_rule(request: Request, rule_id: str, patch: dict):
    eng = await visitor_engine(request)
    if rule_id not in eng.rules:
        raise HTTPException(404)
    return eng.update_rule(rule_id, {k: bool(v) for k, v in patch.items() if k == "enabled"})


@app.delete("/api/u/rules/{rule_id}")
async def visitor_delete_rule(request: Request, rule_id: str):
    eng = await visitor_engine(request)
    eng.delete_rule(rule_id)
    return {"ok": True}


# ---------- a visitor's pairs: SL/TP on the ratio ----------
# The pairs themselves live in the visitor's browser (live.js); one with an SL or TP on its ratio is given to
# the server too, which watches the ratio while automations are armed and closes both legs with the dedicated
# key, as pair_watch_loop does for the deck. Kept in the visitor's folder, gone with it when automations go off.
def _visitor_pairs_file(account):
    return users._dir(account) / "pairs.json"


def _visitor_pairs(account):
    try:
        return json.loads(_visitor_pairs_file(account).read_text())
    except (OSError, ValueError):
        return []


def _save_visitor_pairs(account, pairs):
    f = _visitor_pairs_file(account)
    f.parent.mkdir(parents=True, exist_ok=True)
    f.write_text(json.dumps(pairs, indent=1))


class VisitorPairReq(BaseModel):
    long_id: int
    short_id: int
    long_qty: float
    short_qty: float
    sl: float | None = None
    tp: float | None = None


@app.put("/api/u/pairs/{pair_id}")
async def visitor_pair_stops(request: Request, pair_id: str, r: VisitorPairReq):
    """A pair's SL/TP on the ratio, with its legs as the browser has them; none of the two removes it here."""
    account, _ = await visitor(request)
    eng = await visitor_engine(request)
    if (len(pair_id) > 80 or r.long_id == r.short_id or r.long_id not in api.markets or r.short_id not in api.markets
            or not (r.long_qty > 0 and r.short_qty > 0)):
        raise HTTPException(400, L("Coppia non valida", "Invalid pair"))
    p = {"id": pair_id, "long_id": r.long_id, "short_id": r.short_id, "long_qty": r.long_qty, "short_qty": r.short_qty,
         "sl": r.sl or None, "tp": r.tp or None, "at": time.time()}
    ratio = _pair_ratio(p)
    if ratio and p["sl"] and p["sl"] >= ratio:
        raise HTTPException(400, L(f"Lo SL della coppia deve stare sotto il rapporto attuale ({ratio:.6g}), altrimenti scatterebbe subito",
                                   f"The pair's SL must be below the current ratio ({ratio:.6g}), or it would trigger at once"))
    if ratio and p["tp"] and p["tp"] <= ratio:
        raise HTTPException(400, L(f"Il TP della coppia deve stare sopra il rapporto attuale ({ratio:.6g}), altrimenti scatterebbe subito",
                                   f"The pair's TP must be above the current ratio ({ratio:.6g}), or it would trigger at once"))
    pairs = [x for x in _visitor_pairs(account) if x["id"] != pair_id]
    if p["sl"] or p["tp"]:
        pairs.append(p)
        eng.note(f"pair {api.markets[p['long_id']].symbol}/{api.markets[p['short_id']].symbol}: SL {p['sl'] or '-'} / TP {p['tp'] or '-'} on the ratio (from the browser)", "warning")
    _save_visitor_pairs(account, pairs)
    return {"pairs": pairs, "armed": eng.armed}


@app.delete("/api/u/pairs/{pair_id}")
async def visitor_pair_off(request: Request, pair_id: str):
    account, _ = await visitor(request)
    pairs = [x for x in _visitor_pairs(account) if x["id"] != pair_id]
    if users._dir(account).exists():
        _save_visitor_pairs(account, pairs)
    return {"pairs": pairs}


async def _close_visitor_pair(eng, p):
    """Both legs, reduce-only, at most what the position still has on that side: the rest of a bigger
    position on the same market stays open."""
    positions = {x["market_id"]: x for x in (eng.account or {}).get("positions", [])}
    errors = []
    for key, mid, sign in (("long", p["long_id"], 1), ("short", p["short_id"], -1)):
        m = api.markets[mid]
        pos = positions.get(mid)
        have = abs(pos["size"]) if pos and pos["size"] * sign > 0 else 0
        size = round(min(p[f"{key}_qty"], have), m.size_decimals)
        if size <= 0:
            continue
        try:
            try:
                ref = risk.quote(mid, -sign)
            except Blocked:
                ref = feed.mark(mid)
            await eng.market_order(mid, -sign * size, ref, reduce_only=True)
        except Exception as e:
            errors.append(f"{m.symbol}: {getattr(e, 'detail', e)}")
    if errors:
        raise RuntimeError("; ".join(errors))


_visitor_pair_retry = {}  # (account, pair id) -> time of the last failed close


async def visitor_pair_watch_loop():
    while True:
        await asyncio.sleep(2)
        for account, eng in list(users.engines.items()):
            if not eng.armed:
                continue
            pairs = _visitor_pairs(account)
            if not pairs:
                continue
            acc, keep = eng.account, []
            positions = {x["market_id"]: x["size"] for x in (acc or {}).get("positions", [])}
            for p in pairs:
                # a leg gone or flipped (closed by hand, by its own SL): the pair is over; not in its first
                # minute, when the account the engine read may be from before the legs filled
                if acc is not None and time.time() - p.get("at", 0) > 60 and not (positions.get(p["long_id"], 0) > 0 and positions.get(p["short_id"], 0) < 0):
                    continue
                keep.append(p)
                ratio = _pair_ratio(p)
                if not ratio or time.time() - _visitor_pair_retry.get((account, p["id"]), 0) < 30:
                    continue
                hit = "sl" if p.get("sl") and ratio <= p["sl"] else "tp" if p.get("tp") and ratio >= p["tp"] else None
                if not hit:
                    continue
                sym = f"{api.markets[p['long_id']].symbol}/{api.markets[p['short_id']].symbol}"
                eng.note(f"pair {sym} {hit.upper()} {p[hit]:g} reached (ratio {ratio:.6g}): closing both legs", "warning")
                try:
                    await _close_visitor_pair(eng, p)
                    keep.pop()
                except Exception as e:
                    _visitor_pair_retry[(account, p["id"])] = time.time()
                    eng.note(f"pair {sym}: close failed, retrying in 30 s: {e}", "error")
            if keep != pairs and account in users.engines:
                _save_visitor_pairs(account, keep)


# ---------- live push ----------
@app.websocket("/ws")
async def ws_endpoint(ws: WebSocket, token: str = ""):
    if config.DASH_TOKEN and token != config.DASH_TOKEN:
        await ws.close(code=4401)
        return
    await ws.accept()
    out = TickOut(ws)
    first = tick_message([])
    out.put(first, json.dumps(first))  # prices at once, not at the next second's broadcast
    clients[ws] = out
    sender = asyncio.create_task(out.run())

    async def receive():
        while True:
            await ws.receive_text()

    receiver = asyncio.create_task(receive())
    try:
        # whichever ends first: the client went away, or a tick could not be sent in time
        await asyncio.wait({sender, receiver}, return_when=asyncio.FIRST_COMPLETED)
    finally:
        clients.pop(ws, None)
        stuck = sender.done() and not sender.cancelled() and sender.exception() is not None
        if receiver.done() and not receiver.cancelled():
            receiver.exception()  # the disconnect, read so it isn't reported as lost
        for t in (sender, receiver):
            t.cancel()
        if stuck:
            try:
                await asyncio.wait_for(ws.close(code=1011), 2)
            except Exception:
                pass


@app.get("/logo/{symbol}")
async def logo(symbol: str):
    m = next((m for m in api.markets.values() if m.symbol == symbol), None)
    found = await logos.get(m) if m else None
    if not found:
        return Response(status_code=404, headers={"Cache-Control": "max-age=86400"})
    body, ctype = found
    return Response(body, media_type=ctype, headers={
        "Cache-Control": "max-age=604800",
        # logos are images only: an SVG opened directly must not run scripts on our origin
        "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox",
        "X-Content-Type-Options": "nosniff",
    })


@app.get("/mcp")
async def mcp_get(request: Request):
    return await mcp.handle_get(request)


@app.post("/mcp")
async def mcp_post(request: Request):
    return await mcp.handle_post(request)


@app.options("/mcp")
async def mcp_options():
    return Response(status_code=204, headers=MCP_CORS)


@app.get("/")
async def index():
    return FileResponse(FRONTEND / "index.html")


GUIDES = (
    "lighter-trailing-stop",
    "lighter-paper-trading",
    "lighter-pair-trading",
    "lighter-api-key-security",
    "lighter-twap-iceberg-chase",
    "lighter-funding-rates",
)


@app.get("/about", include_in_schema=False)
async def about():
    return FileResponse(FRONTEND / "about.html")


@app.get("/guides", include_in_schema=False)
async def guides_index():
    return FileResponse(FRONTEND / "guides" / "index.html")


@app.get("/guides/{slug}", include_in_schema=False)
async def guide_page(slug: str):
    if slug not in GUIDES:
        raise HTTPException(404, "unknown guide")
    return FileResponse(FRONTEND / "guides" / f"{slug}.html")


@app.get("/robots.txt", include_in_schema=False)
async def robots_txt():
    base = config.SITE_URL.rstrip("/")
    body = f"User-agent: *\nAllow: /\nDisallow: /api/\nSitemap: {base}/sitemap.xml\n"
    return Response(body, media_type="text/plain; charset=utf-8")


@app.get("/sitemap.xml", include_in_schema=False)
async def sitemap_xml():
    base = config.SITE_URL.rstrip("/")
    static_urls = [
        (f"{base}/", "1.0"),
        (f"{base}/about", "0.9"),
        (f"{base}/guides", "0.85"),
        *((f"{base}/guides/{slug}", "0.85") for slug in GUIDES),
        (f"{base}/markets", "0.8"),
        (f"{base}/calendar", "0.7"),
        (f"{base}/automations", "0.7"),
        (f"{base}/security", "0.6"),
        (f"{base}/terms", "0.4"),
    ]
    market_urls = [
        (f"{base}/trade/{quote(m.symbol, safe='')}", "0.7")
        for m in sorted(api.markets.values(), key=lambda x: -x.volume_usd)
    ]
    rows = "\n".join(
        f"  <url><loc>{xml_escape(u)}</loc><priority>{p}</priority></url>"
        for u, p in static_urls + market_urls
    )
    body = '<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' + rows + "\n</urlset>\n"
    return Response(body, media_type="application/xml; charset=utf-8")


@app.get("/terms", include_in_schema=False)
async def terms():
    return FileResponse(FRONTEND / "terms.html")


@app.get("/security", include_in_schema=False)
async def security():
    return FileResponse(FRONTEND / "security.html")


# Pages have their own addresses (lighterdeck.xyz/trade/WTI, /calendar, /account…): they all load the
# same page, which reads the path and opens that view and market.
PAGES = ("trade", "markets", "calendar", "farming", "changelog", "account", "automations", "activity")  # farming: old links, open Markets


def _market_by_symbol(symbol):
    return next((m for m in api.markets.values() if m.symbol.upper() == symbol.upper()), None)


def _market_quote(m):
    """Display price and 24h change of a market, from the price feed."""
    st = feed.stats.get(m.id) or {}
    price = st.get("last") or st.get("mark")
    return (f"{price:,.{m.price_decimals}f}" if price else None), st.get("change")


def _set_meta(html, key, value):
    """Replace the content of <meta property|name="key"> in the page."""
    value = value.replace("&", "&amp;").replace('"', "&quot;").replace("<", "&lt;")
    return re.sub(rf'(<meta (?:property|name)="{re.escape(key)}" content=")[^"]*(")', lambda mo: mo.group(1) + value + mo.group(2), html, count=1)


@app.get("/trade/{symbol}", include_in_schema=False)
async def trade_page(symbol: str):
    """The app, with a link preview of its own for the market (title, price, change, chart image)."""
    html = (FRONTEND / "index.html").read_text(encoding="utf-8")
    m = _market_by_symbol(symbol)
    if not m:
        return _html(html)
    price, change = _market_quote(m)
    title = f"{m.symbol} · LighterDeck"
    quote = ", ".join(x for x in (price, f"{change:+.2f}% in 24h" if change is not None else None) if x)
    desc = f"{m.name if m.name != m.symbol else m.symbol} · {quote}." if quote else f"{m.name} on Lighter."
    nxt = calendar.next_for(m.symbol, m.categories)
    if nxt:  # the next event that moves it, from the calendar (UTC, for readers anywhere)
        when = time.strftime("%a %d %b", time.gmtime(nxt["ts"]))
        if nxt.get("when"):  # earnings: only the session is known
            when += f", {nxt['when']}"
        elif nxt.get("approx"):
            when += time.strftime(" around %H:%M UTC", time.gmtime(nxt["ts"]))
        elif nxt["ts"] % 300 == 0:  # a real release time (all-day items come with odd minutes)
            when += time.strftime(" %H:%M UTC", time.gmtime(nxt["ts"]))
        desc += f" Next: {(nxt['country'] + ' ') if nxt['country'] and (not nxt.get('assets') or nxt['country'] != 'USD') else ''}{nxt['title']}, {when}."
    url = f"{config.SITE_URL}/trade/{m.symbol}"
    html = html.replace("<title>LighterDeck</title>", f"<title>{title}</title>", 1)
    html = html.replace('<link rel="canonical" href="https://lighterdeck.xyz/">', f'<link rel="canonical" href="{url}">', 1)
    for key, value in (("og:title", title), ("twitter:title", title), ("og:description", desc), ("twitter:description", desc),
                       ("description", desc), ("og:url", url), ("og:image", f"{config.SITE_URL}/og/{m.symbol}.png?v=3"),
                       ("twitter:image", f"{config.SITE_URL}/og/{m.symbol}.png?v=3"), ("og:image:alt", f"{m.symbol} on LighterDeck: price, 24h change and its last nine days")):
        html = _set_meta(html, key, value)
    return _html(html)


def _html(html: str) -> Response:
    """A page built here: its ETag is its content, so a revalidation says "not modified" only when it isn't."""
    return Response(html, media_type="text/html", headers={"ETag": '"' + hashlib.sha1(html.encode()).hexdigest()[:20] + '"'})


_og_cache = {}  # symbol -> (made at, png)


@app.get("/og/{symbol}.png", include_in_schema=False)
async def og_image(symbol: str):
    """Link preview image of a market, redrawn at most every 10 minutes."""
    m = _market_by_symbol(symbol)
    if not m:
        raise HTTPException(404, "unknown market")
    hit = _og_cache.get(m.symbol)
    if not hit or time.time() - hit[0] > 600:
        try:
            bars = await api.candles(m.id, "4h", 56)
        except Exception:
            bars = []
        price, change = _market_quote(m)
        png = await asyncio.to_thread(og.card, m.symbol, m.name, price, change, bars,
                                      f"{config.SITE_URL.split('//')[-1]}/trade/{m.symbol}")
        hit = _og_cache[m.symbol] = (time.time(), png)
    return Response(hit[1], media_type="image/png", headers={"Cache-Control": "public, max-age=600"})


for _page in PAGES:
    app.add_api_route(f"/{_page}", lambda: FileResponse(FRONTEND / "index.html"), methods=["GET"], include_in_schema=False)

if "testnet" in config.LIGHTER_URL:  # a test instance also serves the browser's testnet scenarios (tests/browser_testnet.js)
    app.mount("/tests", StaticFiles(directory=FRONTEND.parent / "tests"), name="tests")
app.mount("/", StaticFiles(directory=FRONTEND), name="static")


if __name__ == "__main__":
    import uvicorn

    uvicorn.run(app, host=config.HOST, port=config.PORT, workers=1, log_level="info")
