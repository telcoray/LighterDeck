"""A visitor's automations key (users.py): its type, and replacing it without losing the rules. Nothing leaves this computer."""
import asyncio
import base64
import os
import shutil
import sys
import tempfile
from pathlib import Path

tmp = tempfile.mkdtemp()
os.environ.update(DATA_DIR=tmp, PUBLIC_MODE="1", BROWSER_TRADING="1", LD_VAULT_KEY=base64.b64encode(bytes(32)).decode())
sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "backend"))
import users as U  # noqa: E402

SCHNORR, ECDSA, BAD = "ab" * 40, "0x" + "cd" * 32, "ef" * 32


class FakeAPI:
    def __init__(self, *a):
        pass

    async def connect(self, key):
        if key == BAD:
            raise ValueError("refused")

    async def close(self):
        pass


class FakeEngine:
    def __init__(self, index):
        self.api = FakeAPI()
        self.api.api_key_index = index

    def note(self, *a):
        pass


class FakeGo:
    accepts = True  # whether Lighter accepts the revoke

    async def start_user(self, account, index, key, folder):
        return FakeEngine(index)

    async def stop_user(self, account, revoke=False):
        return revoke and self.accepts


def check(name, ok):
    print("PASS" if ok else "FAIL", name)


async def main():
    U.UserAPI = FakeAPI
    u = U.Users(None, None, None, go=FakeGo())
    await u.turn_on(7, 3, 4, SCHNORR)
    check("a 40-byte key is told as Schnorr", 7 in u.schnorr)
    rules = u._dir(7) / "rules.json"
    rules.write_text("[1]")
    try:
        await u.turn_on(7, 3, 5, BAD)
        check("a refused key raises", False)
    except ValueError:
        check("a refused key raises", True)
    check("after a refused key the old one still runs", u.engines[7].api.api_key_index == 4 and (u._dir(7) / "key.json").exists() and 7 in u.schnorr)
    await u.turn_on(7, 3, 5, ECDSA)
    check("an ECDSA key takes its place", u.engines[7].api.api_key_index == 5 and 7 not in u.schnorr)
    check("the rules are still there", rules.read_text() == "[1]")
    again = U.Users(None, None, None, go=FakeGo())
    await again.turn_on(8, 3, 4, SCHNORR)
    third = U.Users(None, None, None, go=FakeGo())
    await third.start()
    check("after a restart each key's type is known", third.schnorr == {8} and set(third.engines) == {7, 8})
    check("turning off says the key was revoked", await third.turn_off(7, revoke=True) is True and not third._dir(7).exists())
    third.go.accepts = False
    check("a revoke Lighter refuses is told, the key is deleted anyway", await third.turn_off(8, revoke=True) is False and not third._dir(8).exists())


try:
    asyncio.run(main())
finally:
    shutil.rmtree(tmp, ignore_errors=True)
