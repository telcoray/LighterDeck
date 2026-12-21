"""Automations for visitors of the public site who trade with their API key in the browser (live.js).

Trailing stops, breakeven, scaled exits and event trades have to run while the page is closed, so a
visitor who turns them on gives the server a second, dedicated API key: a different index from the
one in their browser, so the two never compete for nonces, and one they can revoke on Lighter at any
time. It is kept encrypted (AES-256-GCM, master key LD_VAULT_KEY from the server's env, never in
data/) in data/users/<account>/key.json, decrypted only in memory, never logged, and deleted with the
visitor's whole folder when they turn automations off. An API key can't send funds to other
addresses: withdrawals go to the account's own wallet only.

Each visitor gets their own Engine (rules, kill switch, managed stops) and limits in that folder,
running exactly as the deck's own. Requests are tied to an account by a Lighter auth token the
browser signs with its key: Lighter is asked whether the token is valid for that account, and the
answer is cached until the token expires.
"""
import asyncio
import base64
import json
import logging
import os
import shutil
import time

import config
from engine import Engine
from lighter_api import UserAPI
from risk import RiskGuard

log = logging.getLogger("users")

USERS_DIR = config.DATA_DIR / "users"
DEVICES_DIR = config.DATA_DIR / "devices"
TOKEN_CACHE = 2000  # tokens remembered at most (each valid for minutes)


class Users:
    def __init__(self, api, feed, calendar, book=None, go=None):
        self.api, self.feed, self.calendar, self.book = api, feed, calendar, book
        self.go = go  # engine_go.GoHost: the engines run in the Go engine
        self.engines = {}   # account -> Engine
        self.schnorr = set()  # accounts whose key is of Lighter's old type: the page asks to replace it
        self._tasks = {}    # account -> its engine's loop
        self._tokens = {}   # auth token -> (account, api key index, valid until)
        self._lock = asyncio.Lock()

    @property
    def available(self):
        return config.PUBLIC_MODE and config.BROWSER_TRADING and bool(config.VAULT_KEY)

    # ---------- the vault ----------
    @staticmethod
    def _aes():
        from cryptography.hazmat.primitives.ciphers.aead import AESGCM

        return AESGCM(base64.b64decode(config.VAULT_KEY))

    @staticmethod
    def _dir(account):
        return USERS_DIR / str(int(account))

    def _seal(self, account, key_index, private_key):
        nonce = os.urandom(12)
        # the account and key index are bound to the ciphertext: a key file can't be moved to another account
        ct = self._aes().encrypt(nonce, private_key.encode(), f"{account}:{key_index}".encode())
        return {"api_key_index": key_index, "nonce": base64.b64encode(nonce).decode(), "key": base64.b64encode(ct).decode(),
                "since": time.time()}

    def _open(self, account, sealed):
        return self._aes().decrypt(base64.b64decode(sealed["nonce"]), base64.b64decode(sealed["key"]),
                                   f"{account}:{sealed['api_key_index']}".encode()).decode()

    # ---------- engines ----------
    async def start(self):
        """At start-up: an engine for every visitor who left automations on."""
        if not self.available:
            return
        for f in USERS_DIR.glob("*/key.json"):
            account = int(f.parent.name)
            try:
                await self._run(account, json.loads(f.read_text()))
            except Exception as e:  # a key revoked on Lighter meanwhile: keep the file, show it as failing
                log.warning("#%s automations not started: %s", account, e)

    async def _run(self, account, sealed):
        # 40 bytes is a Schnorr key, 32 an ECDSA one (as Lighter's signer tells them apart)
        old = len(self._open(account, sealed).strip().removeprefix("0x")) == 80
        (self.schnorr.add if old else self.schnorr.discard)(account)
        if self.go:  # the Go engine signs with the key: it gets it decrypted, over its local connection
            engine = await self.go.start_user(account, sealed["api_key_index"], self._open(account, sealed), self._dir(account))
            self.engines[account] = engine
            return engine
        api = UserAPI(self.api, account, sealed["api_key_index"])
        await api.connect(self._open(account, sealed))
        d = self._dir(account)
        engine = Engine(api, self.feed, self.calendar, RiskGuard(api, self.feed, d), d, name=f"#{account} ", book=self.book)
        self.engines[account] = engine
        self._tasks[account] = asyncio.create_task(engine.run())
        return engine

    async def turn_on(self, account, browser_key_index, key_index, private_key):
        """Check the dedicated key with Lighter, keep it encrypted and start the visitor's engine."""
        if key_index == browser_key_index:
            raise ValueError("same key")
        async with self._lock:
            api = UserAPI(self.api, account, key_index)
            await api.connect(private_key)  # ValueError when Lighter doesn't accept it: a key already here keeps working
            await api.close()
            await self.turn_off(account, keep_rules=True)
            d = self._dir(account)
            d.mkdir(parents=True, exist_ok=True)
            sealed = self._seal(account, key_index, private_key)
            f = d / "key.json"
            f.write_text(json.dumps(sealed))
            try:
                os.chmod(f, 0o600)
            except OSError:
                pass
            engine = await self._run(account, sealed)
            engine.note(f"automations turned on with API key #{key_index}", "warning")
            return engine

    async def turn_off(self, account, keep_rules=False, revoke=False):
        """Stop the engine, optionally self-revoke the key on Lighter, and delete the key (and folder unless replacing)."""
        task = self._tasks.pop(account, None)
        if task:
            task.cancel()
        engine = self.engines.pop(account, None)
        if engine:
            await engine.api.close()
        revoked = False
        if self.go:
            if revoke:
                revoked = bool(await self.go.stop_user(account, revoke=True))
            else:
                await self.go.stop_user(account)
        d = self._dir(account)
        if keep_rules:
            (d / "key.json").unlink(missing_ok=True)
        elif d.exists():
            shutil.rmtree(d)
        return revoked

    async def close(self):
        for account in list(self.engines):
            task = self._tasks.pop(account, None)
            if task:
                task.cancel()
            await self.engines.pop(account).api.close()

    # ---------- who is asking ----------
    async def account_of(self, token):
        """(account, api key index) of a valid Lighter auth token; raises PermissionError otherwise."""
        hit = self._tokens.get(token)
        now = time.time()
        if hit and now < hit[2]:
            return hit[0], hit[1]
        try:
            deadline, account, key_index, _sig = token.split(":")
            deadline, account, key_index = int(deadline), int(account), int(key_index)
        except (AttributeError, ValueError):
            raise PermissionError("bad token")
        if deadline < now:
            raise PermissionError("token expired")
        try:  # Lighter checks the signature against the account's registered key
            await self.api._get("/api/v1/accountActiveOrders", {"account_index": account, "market_id": 0},
                                headers={"authorization": token})
        except Exception:
            raise PermissionError("token refused by Lighter")
        if len(self._tokens) >= TOKEN_CACHE:
            self._tokens = {k: v for k, v in self._tokens.items() if v[2] > now}
        self._tokens[token] = (account, key_index, min(deadline, now + 3600))
        return account, key_index

    # ---------- device labels per account (metadata only, never private keys) ----------
    @staticmethod
    def _dev_file(account):
        return DEVICES_DIR / f"{int(account)}.json"

    @staticmethod
    def _clean(s, maxlen=32):
        return " ".join(str(s or "").split())[:maxlen]

    def devices_get(self, account):
        f = self._dev_file(account)
        if not f.exists():
            return {}
        try:
            data = json.loads(f.read_text())
            return data if isinstance(data, dict) else {}
        except Exception:
            return {}

    def _devices_save(self, account, data):
        DEVICES_DIR.mkdir(parents=True, exist_ok=True)
        f = self._dev_file(account)
        tmp = f.with_suffix(".tmp")
        tmp.write_text(json.dumps(data, separators=(",", ":")))
        tmp.replace(f)

    def devices_ping(self, account, key_index, agent="", device_id=""):
        k = str(int(key_index))
        data = self.devices_get(account)
        cur = data.get(k) if isinstance(data.get(k), dict) else {}
        ag = self._clean(agent, 48)
        did = self._clean(device_id, 32)
        now = int(time.time())
        cur["last_seen"] = now
        if "first_seen" not in cur:
            cur["first_seen"] = now
        if ag:
            cur["agent"] = ag
            if not cur.get("label"):
                cur["label"] = self._clean(ag, 32)
        if did:
            seen = cur.get("seen_by") if isinstance(cur.get("seen_by"), dict) else {}
            seen[did] = {"agent": ag or cur.get("agent") or "Browser", "at": now}
            # keep active devices from the last 7 days (max 5)
            cutoff = now - 7 * 86400
            items = [(d, v) for d, v in seen.items() if isinstance(v, dict) and v.get("at", 0) >= cutoff]
            items.sort(key=lambda x: x[1].get("at", 0), reverse=True)
            cur["seen_by"] = dict(items[:5])
        data[k] = cur
        self._devices_save(account, data)
        return self._device_view(cur, now)

    @staticmethod
    def _device_view(cur, now=None):
        if not isinstance(cur, dict):
            return {}
        now = now or int(time.time())
        out = {k: v for k, v in cur.items() if k != "seen_by"}
        seen = cur.get("seen_by")
        if isinstance(seen, dict):
            recent = [v for v in seen.values() if isinstance(v, dict) and now - v.get("at", 0) <= 86400]
            if len(recent) > 1:
                out["conflict"] = True
                agents = []
                for v in recent:
                    a = v.get("agent") or "Browser"
                    if a not in agents:
                        agents.append(a)
                out["conflict_agents"] = agents
        return out

    def devices_list(self, account):
        now = int(time.time())
        return {k: self._device_view(v, now) for k, v in self.devices_get(account).items()}

    # ---------- cross-device preferences per account (encrypted with VAULT_KEY at rest) ----------
    @staticmethod
    def _prefs_file(account):
        return DEVICES_DIR / f"{int(account)}.prefs.json"

    def prefs_get(self, account):
        f = self._prefs_file(account)
        if not f.exists():
            return {}
        try:
            sealed = json.loads(f.read_text())
            plain = self._aes().decrypt(base64.b64decode(sealed["nonce"]), base64.b64decode(sealed["data"]),
                                        f"{int(account)}:prefs".encode())
            obj = json.loads(plain.decode())
            return obj.get("keys", {}) if isinstance(obj, dict) else {}
        except Exception:
            return {}

    def prefs_put(self, account, keys):
        raw = json.dumps({"v": 1, "keys": keys}, separators=(",", ":")).encode()
        if len(raw) > 256 * 1024:
            raise ValueError("too large")
        nonce = os.urandom(12)
        ct = self._aes().encrypt(nonce, raw, f"{int(account)}:prefs".encode())
        DEVICES_DIR.mkdir(parents=True, exist_ok=True)
        f = self._prefs_file(account)
        tmp = f.with_suffix(".tmp")
        tmp.write_text(json.dumps({"nonce": base64.b64encode(nonce).decode(), "data": base64.b64encode(ct).decode()}, separators=(",", ":")))
        tmp.replace(f)

    def devices_rename(self, account, key_index, label=""):
        k = str(int(key_index))
        data = self.devices_get(account)
        lbl = self._clean(label, 32)
        cur = data.get(k) if isinstance(data.get(k), dict) else {}
        if lbl:
            cur["label"] = lbl
            data[k] = cur
        elif cur.get("last_seen"):
            cur.pop("label", None)
            if cur.get("agent"):
                cur["label"] = self._clean(cur["agent"], 32)
            data[k] = cur
        else:
            data.pop(k, None)
        self._devices_save(account, data)
        return data
