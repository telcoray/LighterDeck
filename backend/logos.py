"""Market logos from Lighter's asset CDN, downloaded once and served from data/logos.

The file name comes from the tokenlist (`logo` + `logo_extension`), never from the URL,
so a request can only ever read one of the known logos.
"""
import asyncio
import io
import logging
import re
import time

import aiohttp

import config

log = logging.getLogger("logos")

CDN = "https://assets.lighter.xyz/fe/token/"
DIR = config.DATA_DIR / "logos"
DIR.mkdir(parents=True, exist_ok=True)
RETRY_MISSING = 7 * 86400  # Lighter adds logos over time; look again after a week
TYPES = {"svg": "image/svg+xml", "png": "image/png", "webp": "image/webp", "jpg": "image/jpeg"}
SAFE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")
MAX_FETCH = 8_000_000  # what is downloaded at most
MAX_KEEP = 512_000     # what is served: a larger picture is scaled down (SPCX's is a 516 KB PNG)
SIDE = 128             # px: the logos show at 16-32 px, twice that for sharp screens with room to spare


def shrink(body):
    """A large raster logo as a SIDE x SIDE PNG, or None when it can't be read."""
    from PIL import Image
    try:
        with Image.open(io.BytesIO(body)) as im:
            im = im.convert("RGBA")
            im.thumbnail((SIDE, SIDE), Image.LANCZOS)
            out = io.BytesIO()
            im.save(out, "PNG", optimize=True)
            return out.getvalue()
    except Exception as e:
        log.info("logo not shrunk: %s", e)
        return None


class Logos:
    def __init__(self):
        self._locks = {}

    async def get(self, market):
        """(bytes, content_type) for a market, or None when Lighter has no logo for it."""
        name, ext = market.logo, market.logo_ext
        if not name or not SAFE.match(name) or ext not in TYPES:
            return None
        path = DIR / f"{name}.{ext}"
        small = DIR / f"{name}.{ext}.png"  # a picture too large to serve, scaled down
        # ".none", not the old ".missing": a logo dropped before large ones were scaled down is looked at again
        missing = DIR / f"{name}.none"

        def cached():
            if path.exists():
                return path.read_bytes(), TYPES[ext]
            if small.exists():
                return small.read_bytes(), "image/png"
            return None

        if (hit := cached()):
            return hit
        if missing.exists() and time.time() - missing.stat().st_mtime < RETRY_MISSING:
            return None
        async with self._locks.setdefault(name, asyncio.Lock()):
            if (hit := cached()):  # another request fetched it meanwhile
                return hit
            try:
                async with aiohttp.ClientSession(headers={"User-Agent": "LighterDeck/1.0"}) as s:
                    async with s.get(f"{CDN}{name}.{ext}", timeout=aiohttp.ClientTimeout(total=20)) as r:
                        ok = r.status == 200 and (r.content_length or 0) <= MAX_FETCH
                        body = await r.read() if ok else None
            except Exception as e:
                log.info("logo %s not fetched: %s", name, e)
                return None  # network error: try again on the next request
            if body and len(body) > MAX_KEEP:
                body = await asyncio.to_thread(shrink, body) if ext != "svg" and len(body) <= MAX_FETCH else None
                if body:
                    small.write_bytes(body)
                    missing.unlink(missing_ok=True)
                    return body, "image/png"
            if not body:
                missing.touch()
                return None
            path.write_bytes(body)
            missing.unlink(missing_ok=True)
            return body, TYPES[ext]
