"""Settings read from environment (on the VPS: /etc/lighterdeck/lighterdeck.env)."""
import json
import os
import sys
from pathlib import Path


def _env(name, default=None, cast=str):
    v = os.environ.get(name)
    if v is None or v == "":
        return default
    return cast(v)


LIGHTER_URL = _env("LIGHTER_URL", "https://mainnet.zklighter.elliot.ai")
LIGHTER_WS = LIGHTER_URL.replace("https://", "wss://") + "/stream"

# Trading credentials. Without them the deck runs read-only (charts, calendar, positions off).
# The environment wins; otherwise the key added from the UI (data/credentials.json) is used.
ACCOUNT_INDEX = _env("LIGHTER_ACCOUNT_INDEX", None, int)
API_KEY_INDEX = _env("LIGHTER_API_KEY_INDEX", None, int)
API_PRIVATE_KEY = _env("LIGHTER_API_PRIVATE_KEY", None)
CREDENTIALS_SOURCE = "env" if API_PRIVATE_KEY else None

# Token required by the browser UI (header X-Token / ?token=).
DASH_TOKEN = _env("DASH_TOKEN", None)

# Optional hard caps on every opening order the backend sends; unset means no cap.
MAX_NOTIONAL_USD = _env("MAX_NOTIONAL_USD", None, float)
MAX_ORDERS_PER_DAY = _env("MAX_ORDERS_PER_DAY", None, int)
MAX_SLIPPAGE_PCT = _env("MAX_SLIPPAGE_PCT", 0.5, float)  # worst-price margin for stop orders

# Optional Lighter Partner Attribution / Integrator fee (1 bp = 100 ticks; 1e6 = 100%; perp max 10 bps = 1000).
# Unset or 0 disables integrator attribution. Non-zero fees apply only to paid tiers (Plus / Advanced);
# Standard accounts are attributed with 0 fee so Lighter never rejects with 21520.
INTEGRATOR_ACCOUNT_INDEX = _env("INTEGRATOR_ACCOUNT_INDEX", 0, int) or 0
INTEGRATOR_TAKER_FEE_BPS = max(0.0, min(10.0, _env("INTEGRATOR_TAKER_FEE_BPS", 1.0, float))) if INTEGRATOR_ACCOUNT_INDEX else 0.0
INTEGRATOR_MAKER_FEE_BPS = max(0.0, min(10.0, _env("INTEGRATOR_MAKER_FEE_BPS", 1.0, float))) if INTEGRATOR_ACCOUNT_INDEX else 0.0
INTEGRATOR_TAKER_FEE_TICKS = int(round(INTEGRATOR_TAKER_FEE_BPS * 100))
INTEGRATOR_MAKER_FEE_TICKS = int(round(INTEGRATOR_MAKER_FEE_BPS * 100))

DATA_DIR = Path(_env("DATA_DIR", str(Path(__file__).resolve().parent.parent / "data")))
DATA_DIR.mkdir(parents=True, exist_ok=True)
CREDENTIALS_FILE = DATA_DIR / "credentials.json"

# Public read-only site (lighterdeck.xyz): never loads a key, refuses every write, and the UI
# shows the welcome bar. The personal deck runs without it, behind the SSH tunnel.
PUBLIC_MODE = _env("PUBLIC_MODE", "").lower() in ("1", "true", "yes")
# public site: live trading with the visitor's API key kept in their browser (frontend/live.js); off until launch
BROWSER_TRADING = _env("BROWSER_TRADING", "").lower() in ("1", "true", "yes")
# master key (base64, 32 bytes) that encrypts the visitors' automation keys in data/users/ (users.py);
# without it the public site offers no automations. Make one with:
#   python -c "import os, base64; print(base64.b64encode(os.urandom(32)).decode())"
VAULT_KEY = _env("LD_VAULT_KEY", None)
# where the server runs, for the Automations page ("Tokyo"); empty leaves the place unnamed
SERVER_LOCATION = _env("SERVER_LOCATION", "")
# the order engine is the Go one (engine/, built as engine/bin/ldengine): it runs every automation, reacting to the
# order book, and signs its orders itself. This server starts it (engine_go.py). The Python engine (engine.py) is the
# spare: it runs when ldengine isn't built, or with ENGINE_GO=0.
ENGINE_GO_BIN = _env("ENGINE_GO_BIN", str(Path(__file__).resolve().parent.parent / "engine" / "bin"
                                          / ("ldengine.exe" if sys.platform == "win32" else "ldengine")))
_engine_go = _env("ENGINE_GO", "").lower()
ENGINE_GO = _engine_go in ("1", "true", "yes") or (_engine_go not in ("0", "false", "no") and os.access(ENGINE_GO_BIN, os.X_OK))
# the Python engine only: it reacts to every best bid/ask change of the markets with an active rule (Lighter's order
# book channel, an update every few ms) instead of looking every 3 seconds; off keeps the classic loop
ENGINE_FAST = _env("ENGINE_FAST", "").lower() in ("1", "true", "yes")
REFERRAL_URL = _env("REFERRAL_URL", "https://app.lighter.xyz/?referral=7658993U&source=none")  # "open a Lighter account": the project's referral
GITHUB_URL = "https://github.com/telcoray/LighterDeck"
SITE_URL = _env("SITE_URL", "https://lighterdeck.xyz").rstrip("/")
# the same LighterDeck on Lighter's other networks, one site each (the badge at the top right switches between
# them): "mainnet=https://lighterdeck.xyz,testnet=https://testnet.lighterdeck.xyz". Empty: no switch.
NETWORK_SITES = {k.strip(): v.strip().rstrip("/") for k, v in
                 (x.split("=", 1) for x in _env("NETWORK_SITES", "").split(",") if "=" in x)}  # absolute links in link previews
# dividends in the calendar (dividends.py): a free key from alphavantage.co. Its free plan allows 25 requests a day for
# the key, so two sites sharing one keep to 12 each
ALPHAVANTAGE_API_KEY = _env("ALPHAVANTAGE_API_KEY", None)
ALPHAVANTAGE_PER_DAY = _env("ALPHAVANTAGE_PER_DAY", 12, int)
BLOCKED_COUNTRIES = {"US", "GB", "CA"}  # where Lighter isn't available
if PUBLIC_MODE:
    ACCOUNT_INDEX = API_KEY_INDEX = API_PRIVATE_KEY = CREDENTIALS_SOURCE = None

if CREDENTIALS_SOURCE is None and CREDENTIALS_FILE.exists() and not PUBLIC_MODE:
    _saved = json.loads(CREDENTIALS_FILE.read_text())
    ACCOUNT_INDEX, API_KEY_INDEX, API_PRIVATE_KEY = _saved["account_index"], _saved["api_key_index"], _saved["private_key"]
    CREDENTIALS_SOURCE = "ui"

HOST = _env("HOST", "127.0.0.1")
PORT = _env("PORT", 8200, int)

TRADING_ENABLED = ACCOUNT_INDEX is not None and API_KEY_INDEX is not None and bool(API_PRIVATE_KEY)
