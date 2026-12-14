from __future__ import annotations

"""Shared URL metadata probing.

This module owns the probe logic that used to live inline in the /probe API
handler. It is used from two places:

- ``probe_url_info()`` — the /probe endpoint (api-worker loop). Returns the
  full response dict (``success``/``provider``/``size``/``filename``/
  ``formats``/``files``/...) whose shape content.js depends on.
- ``probe_meta()`` — the off-slot metadata prober in QueueManager (dl loop).
  Returns a small ``ProbeMeta`` derived from the same result.

Results are cached with a TTL (PROBE_CACHE_TTL_SECONDS) so panel re-opens and
the off-slot prober don't re-pay network round trips. yt-dlp extraction runs
on a small dedicated executor so probe storms can never occupy the loop's
default executor (shared with disk flushes).
"""

import asyncio
import logging
import threading
import time
import weakref
from concurrent.futures import Future, ThreadPoolExecutor
from dataclasses import dataclass

import aiohttp

from funpairdl.constants import BROWSER_USER_AGENT, PROBE_CACHE_TTL_SECONDS
from funpairdl.utils.url_parser import detect_provider, extract_pixeldrain_id

logger = logging.getLogger("funpairdl.providers.probe")


@dataclass
class ProbeMeta:
    size: int = 0
    filename: str = ""
    source: str = ""  # "pixeldrain" | "gofile" | "mega" | "head" | "ytdlp" | ...


# ---------------------------------------------------------------------------
# yt-dlp executor: dedicated 2-worker pool, NOT the loop default executor.
# ---------------------------------------------------------------------------

_YTDLP_POOL = ThreadPoolExecutor(max_workers=2, thread_name_prefix="ytdlp-probe")
_YTDLP_TIMEOUT = 60  # seconds — outer cap on one yt-dlp extraction

# wait_for can't kill a running extraction thread — dedup in-flight
# extractions per URL (re-probes await the same future instead of stacking
# more work on the 2-worker pool) and negative-cache timed-out URLs briefly
# so panel re-opens don't immediately poison the pool again.
_ytdlp_inflight: dict[str, "Future"] = {}
_ytdlp_negative: dict[str, float] = {}  # url -> monotonic ts of last timeout
_ytdlp_lock = threading.Lock()
_YTDLP_NEGATIVE_TTL = 120  # seconds

# ---------------------------------------------------------------------------
# TTL cache: url -> (monotonic timestamp, result dict). Only fruitful results
# (success + size>0 or non-empty filename) are cached. Thread-safe — the
# cache is shared by the api-worker loop and the dl loop.
# ---------------------------------------------------------------------------

_CACHE_MAX_ENTRIES = 500

_cache: dict[str, tuple[float, dict]] = {}
_cache_lock = threading.Lock()


def _is_fruitful(result: dict) -> bool:
    """Only results that actually carry metadata are worth caching."""
    if not result.get("success"):
        return False
    if int(result.get("size") or 0) > 0:
        return True
    return bool(result.get("filename"))


def _cache_get(url: str, now: float | None = None) -> dict | None:
    if now is None:
        now = time.monotonic()
    with _cache_lock:
        entry = _cache.get(url)
        if entry is None:
            return None
        ts, result = entry
        if (now - ts) >= PROBE_CACHE_TTL_SECONDS:
            del _cache[url]
            return None
        return result


def _cache_put(url: str, result: dict, now: float | None = None) -> None:
    if not _is_fruitful(result):
        return
    if now is None:
        now = time.monotonic()
    with _cache_lock:
        # Drop expired entries first, then oldest-inserted until under cap.
        expired = [k for k, (ts, _) in _cache.items()
                   if (now - ts) >= PROBE_CACHE_TTL_SECONDS]
        for k in expired:
            del _cache[k]
        while len(_cache) >= _CACHE_MAX_ENTRIES:
            del _cache[next(iter(_cache))]
        _cache[url] = (now, result)


def clear_probe_cache() -> None:
    with _cache_lock:
        _cache.clear()


# ---------------------------------------------------------------------------
# Shared per-loop aiohttp session (used when the caller doesn't pass one).
# Keyed weakly by event loop: the api-worker loop and the dl loop each get
# their own long-lived pooled session instead of one throwaway per probe.
# ---------------------------------------------------------------------------

_loop_sessions: "weakref.WeakKeyDictionary[asyncio.AbstractEventLoop, aiohttp.ClientSession]" = (
    weakref.WeakKeyDictionary()
)
_sessions_lock = threading.Lock()


def _shared_session() -> aiohttp.ClientSession:
    loop = asyncio.get_running_loop()
    with _sessions_lock:
        sess = _loop_sessions.get(loop)
        if sess is None or sess.closed:
            sess = aiohttp.ClientSession(
                connector=aiohttp.TCPConnector(limit=20),
            )
            _loop_sessions[loop] = sess
        return sess


async def close_probe_session() -> None:
    """Close the shared probe session of the *current* loop (shutdown aid)."""
    loop = asyncio.get_running_loop()
    with _sessions_lock:
        sess = _loop_sessions.pop(loop, None)
    if sess is not None and not sess.closed:
        await sess.close()


# ---------------------------------------------------------------------------
# Public API
# ---------------------------------------------------------------------------


async def probe_url_info(
    url: str,
    *,
    settings,
    session: aiohttp.ClientSession | None = None,
) -> dict:
    """Probe a URL for metadata; returns the /probe response dict.

    The response shape is the contract content.js parses — do not change it:
    ``{"success": bool, "provider": str, "size": int, "filename": str,
    "formats": [...], "files": [...], "title": str, "error": str}``
    (fields present per provider branch, exactly as the old inline handler).
    """
    cached = _cache_get(url)
    if cached is not None:
        return cached

    if session is None:
        session = _shared_session()

    result = await _probe_uncached(url, settings, session)
    _cache_put(url, result)
    return result


async def probe_meta(
    url: str,
    *,
    settings,
    session: aiohttp.ClientSession | None = None,
) -> ProbeMeta:
    """Small size/filename probe for the off-slot metadata prober (W2).

    Never raises for probe failures — returns an empty ProbeMeta instead.
    """
    try:
        info = await probe_url_info(url, settings=settings, session=session)
    except Exception as e:  # defensive: prober must never crash the dl loop
        logger.debug("probe_meta failed for %s: %s", url[:80], e)
        return ProbeMeta()
    return _meta_from_info(info)


def _meta_from_info(info: dict) -> ProbeMeta:
    """Pure: derive ProbeMeta from a /probe-style result dict."""
    if not info or not info.get("success"):
        return ProbeMeta()

    size = int(info.get("size") or 0)
    if size <= 0:
        # yt-dlp / hmvmania style results: pick the best (max height) format
        # that has a known size — matches the "best" default resolution. The
        # real download resolve overwrites this later, so approximate is fine.
        best: dict | None = None
        for fmt in info.get("formats") or []:
            if not fmt.get("size"):
                continue
            if best is None or (fmt.get("height") or 0) > (best.get("height") or 0):
                best = fmt
        if best is not None:
            size = int(best.get("size") or 0)

    filename = str(info.get("filename") or "")
    # Multi-file bundles report a placeholder like "3 files" — not a filename.
    files = info.get("files")
    if files and len(files) != 1:
        filename = ""
    # probe_mega_file keeps "MEGA file" as a UI placeholder when the name
    # can't be decrypted — never let it become an item's real filename.
    if filename == "MEGA file":
        filename = ""

    source = str(info.get("provider") or "")
    # yt-dlp results carry a bare title with no file extension — persisting
    # that as item.filename yields extensionless files if the pair fails
    # before resolve. Let resolve (which knows the chosen format) name it.
    if source in ("ytdlp", "rule34", "hanime1", "iwara", "bilibili"):
        filename = ""
    if source == "direct":
        source = "head"
    return ProbeMeta(size=size, filename=filename, source=source)


# ---------------------------------------------------------------------------
# Provider branches (moved from funpairdl/api/routes.py — behavior preserved,
# except: shared session reuse, yt-dlp on _YTDLP_POOL with a 60 s cap, the
# ranged-GET fallback tightened to 8 s, and unlisted video sites routed to
# the yt-dlp branch to mirror download routing (audit [8h]).
# ---------------------------------------------------------------------------


async def _probe_uncached(
    url: str,
    settings,
    session: aiohttp.ClientSession,
) -> dict:
    provider = detect_provider(url)

    # For yt-dlp sites, extract format info
    if provider in ("rule34video", "pimpbunny"):
        return await _probe_rule34video(url, session, provider)

    if provider == "iwara":
        return await _probe_iwara(url, session)

    if provider == "bunkr":
        return await _probe_bunkr(url, session)

    if provider == "ytdlp" or provider in {"rule34", "hanime1", "bilibili"}:
        return await _probe_ytdlp(url, session)

    if provider == "gofile":
        return await _probe_gofile(url, settings, session)

    if provider == "pixeldrain":
        return await _probe_pixeldrain(url, settings, session)

    if provider == "mega":
        return await _probe_mega(url)

    if provider == "hmvmania":
        return await _probe_hmvmania(url, session)

    if provider == "socigames":
        return await _probe_socigames(url, session)

    if provider == "e621":
        return await _probe_e621(url, session)

    if provider == "r34xyz":
        return await _probe_r34xyz(url, session)

    if provider == "airscripts":
        return await _probe_airscripts(url, session)

    if provider == "joidb":
        return await _probe_joidb(url, session)

    if provider == "watchhentai":
        return await _probe_watchhentai(url, session)

    # A post page; the attachments themselves (downloads.fanbox.cc) are
    # plain files and fall through to HEAD below.
    if provider == "fanbox" and "/posts/" in url:
        return await _probe_fanbox(url, session)

    if provider == "pmvhaven":
        return await _probe_pmvhaven(url, session)

    if provider == "faptap":
        return await _probe_faptap(url, session)
    if provider == "filester":
        return await _probe_filester(url, session)

    if provider == "mediafire":
        return await _probe_mediafire(url, session)

    if provider == "gdrive":
        return await _probe_gdrive(url, session)

    if provider == "vikingfile":
        return await _probe_vikingfile(url, session)

    # EroScripts short-urls: need cookies, skip probing
    if provider == "eroscripts":
        return {"success": True, "provider": "eroscripts", "size": 0}

    # Direct file links on unlisted hosts (catbox .webm/.gif, .7z packs, …):
    # HEAD gives the right size in one RTT; sending them into yt-dlp costs a
    # multi-second generic extraction (or a permanent '?') for zero benefit —
    # the byte size is the same either way for a direct file.
    try:
        from urllib.parse import urlparse
        path = (urlparse(url).path or "").lower()
    except ValueError:
        return {"success": False, "error": "Malformed URL"}
    if any(path.endswith(ext) for ext in _DIRECT_FILE_EXTENSIONS):
        return await _probe_direct(url, provider, session)

    # Unlisted hosts: the download side routes anything YtdlpGenericProvider
    # accepts (non-direct-file URLs) through yt-dlp — probing them with a HEAD
    # reported the HTML page's Content-Length as the file size (audit [8h]).
    # Mirror the download routing so probe and resolve agree.
    try:
        from funpairdl.providers.ytdlp_generic import YtdlpGenericProvider
        route_ytdlp = YtdlpGenericProvider.can_handle(url)
    except ValueError:
        # urlparse can raise on mangled hrefs (unmatched brackets) — a bad
        # link in a post must return a probe failure, not an HTTP 500.
        return {"success": False, "error": "Malformed URL"}
    if route_ytdlp:
        return await _probe_ytdlp(url, session)

    return await _probe_direct(url, provider, session)


# File extensions that identify a URL as a direct file download — probed via
# HEAD regardless of the host. Superset of the exemptions in
# YtdlpGenericProvider.can_handle (those also affect download routing; this
# list only affects probing, where HEAD is always the right answer for a
# direct file).
_DIRECT_FILE_EXTENSIONS = (
    ".mp4", ".mkv", ".avi", ".webm", ".mov", ".wmv", ".flv", ".m4v", ".ts",
    ".gif", ".funscript", ".zip", ".rar", ".7z",
)


def _meta_fields(meta: dict) -> dict:
    """A probe response's length and frame size, when the header gave them."""
    out = {}
    if meta.get("duration"):
        out["duration"] = meta["duration"]
    if meta.get("width") and meta.get("height"):
        out["width"], out["height"] = int(meta["width"]), int(meta["height"])
    return out


async def _probe_bunkr(url: str, session: aiohttp.ClientSession) -> dict:
    """Bunkr: the signed file link its download page builds, sized with a
    1-byte ranged GET, length and frame from the file's header."""
    try:
        from funpairdl.providers.bunkr import file_size, lookup

        info = await asyncio.wait_for(asyncio.to_thread(lookup, url), timeout=90)
        headers = {"User-Agent": BROWSER_USER_AGENT, "Referer": info["page"]}
        size = await file_size(session, info["url"], headers)
        meta = await _meta_from_formats([{"url": info["url"], "http_headers": headers}], session)
        name = info["name"]
        return {
            "success": True,
            "provider": "bunkr",
            "title": name.rsplit(".", 1)[0] if "." in name else name,
            "filename": name,
            "size": size,
            "formats": [{"height": meta.get("height") or 0, "width": meta.get("width") or 0,
                         "size": size, "format_id": ""}],
            "duration": meta.get("duration"),
            **({"width": int(meta["width"]), "height": int(meta["height"])}
               if meta.get("width") and meta.get("height") else {}),
        }
    except Exception as e:
        logger.error("Bunkr probe failed for %s: %s", url[:80], e)
        return {"success": False, "error": str(e)}


async def _probe_iwara(url: str, session: aiohttp.ClientSession) -> dict:
    """Iwara (iwara.tv and iwara.ai): the API's video record carries the
    upload's size, frame and length (older uploads lack the last two: read
    from the file's header then); a deleted video is a 404 there."""
    try:
        from funpairdl.providers.iwara import lookup
        info = await asyncio.wait_for(asyncio.to_thread(lookup, url), timeout=60)
        if not (info["duration"] and info["width"] and info["height"]):
            m = await _meta_from_formats([{"url": info["url"]}], session)
            for k in ("duration", "width", "height"):
                info[k] = info[k] or m.get(k)
        fmt = {"height": info["height"] or 0, "width": info["width"] or 0, "size": info["size"], "format_id": info["format"]}
        return {
            "success": True,
            "provider": "iwara",
            "title": info["title"],
            "filename": info["title"],
            "size": info["size"],
            "formats": [fmt],
            "width": info["width"],
            "height": info["height"],
            "duration": info["duration"],
            "thumbnail": info["thumbnail"],
        }
    except Exception as e:
        logger.warning("iwara probe failed for %s: %s", url[:80], e)
        return {"success": False, "error": str(e) or type(e).__name__}


async def _duration_from_formats(formats: list[dict], session: aiohttp.ClientSession) -> float | None:
    return (await _meta_from_formats(formats, session)).get("duration")


async def _meta_from_formats(formats: list[dict], session: aiohttp.ClientSession) -> dict:
    """yt-dlp named no length or frame (rule34video, a generic page's
    player): read them from the video file's own header — a few small
    ranged GETs. The length tells a trailer from the full video and pairs a
    script with its cut; the frame tells a portrait 1080p copy from a
    landscape render of the same length."""
    from funpairdl.utils.media_duration import probe_media_meta
    direct = [f for f in formats
              if str(f.get("url") or "").startswith("http")
              and str(f.get("protocol") or "https") in ("http", "https")
              and ".m3u8" not in str(f.get("url") or "")]
    # An mp4 names its length in one box; a webm often only deep inside.
    direct.sort(key=lambda f: 0 if ".mp4" in str(f.get("url") or "").split("?")[0].lower() else 1)
    for f in direct[:2]:
        headers = dict(f.get("http_headers") or {})
        try:
            m = await asyncio.wait_for(probe_media_meta(f["url"], session, headers=headers), 25)
            if m.get("duration"):
                return m
            # A CDN with a lapsed certificate (seen on video hosts) still
            # serves the bytes: the length is read without verifying it.
            async with aiohttp.ClientSession(connector=aiohttp.TCPConnector(ssl=False)) as s2:
                m = await asyncio.wait_for(probe_media_meta(f["url"], s2, headers=headers), 25)
            if m.get("duration"):
                return m
        except Exception as e:  # noqa: BLE001 — a missing length is no probe failure
            logger.debug("duration from formats failed: %s", e)
    return {}


async def _probe_ytdlp(url: str, session: aiohttp.ClientSession) -> dict:
    """yt-dlp format extraction on the dedicated probe executor (60 s cap)."""
    from funpairdl.providers.ytdlp_generic import _normalize_url
    url = _normalize_url(url)  # what the download will fetch (hanime1 /download → /watch)
    try:
        def _extract():
            import yt_dlp
            base_opts = {
                "quiet": True,
                "no_warnings": True,
                "extract_flat": False,
                # Bound each network read — without this a stalled site can
                # occupy a pool worker long past our 60s outer cap.
                "socket_timeout": 30,
            }

            # Strategy 1: impersonation (best for Cloudflare-protected sites)
            try:
                from yt_dlp.networking.impersonate import ImpersonateTarget
                opts = {**base_opts, "impersonate": ImpersonateTarget(client="chrome")}
                with yt_dlp.YoutubeDL(opts) as ydl:
                    return ydl.extract_info(url, download=False)
            except ImportError:
                pass  # curl_cffi not installed
            except Exception as e1:
                logger.debug("Probe impersonation failed for %s: %s", url[:60], e1)

            # Strategy 2: clean extraction (no impersonation, no cookies)
            with yt_dlp.YoutubeDL(base_opts) as ydl:
                return ydl.extract_info(url, download=False)

        now = time.monotonic()
        with _ytdlp_lock:
            neg = _ytdlp_negative.get(url)
            if neg is not None and (now - neg) < _YTDLP_NEGATIVE_TTL:
                return {"success": False,
                        "error": "yt-dlp extraction recently timed out (cached)"}
            fut = _ytdlp_inflight.get(url)
            if fut is None or fut.done():
                fut = _YTDLP_POOL.submit(_extract)
                _ytdlp_inflight[url] = fut

                def _pop(_f, u=url, mine=fut):
                    with _ytdlp_lock:
                        if _ytdlp_inflight.get(u) is mine:
                            del _ytdlp_inflight[u]
                fut.add_done_callback(_pop)

        try:
            info = await asyncio.wait_for(asyncio.wrap_future(fut), _YTDLP_TIMEOUT)
        except asyncio.TimeoutError:
            with _ytdlp_lock:
                _ytdlp_negative[url] = time.monotonic()
            raise
        formats = info.get("formats", [])

        def _extract_height(fmt):
            """Get height from format metadata or parse from URL."""
            import re
            h = fmt.get("height") or 0
            if h:
                return h
            # Try to parse from URL (e.g. "1234567_720p.mp4" or "123456-1080p.mp4")
            fmt_url = fmt.get("url", "")
            m = re.search(r'[-_](\d{3,4})p?\.', fmt_url)
            if m:
                return int(m.group(1))
            return 0

        # Build format list: prefer combined (video+audio), fallback to all
        candidates = [
            f for f in formats
            if f.get("vcodec") != "none" and f.get("acodec") != "none"
        ]
        if not candidates:
            candidates = formats

        available = []
        for fmt in candidates:
            h = _extract_height(fmt)
            size = fmt.get("filesize") or fmt.get("filesize_approx") or 0
            available.append({
                "height": h, "size": size,
                "format_id": fmt.get("format_id", ""),
                "_url": fmt.get("url", ""),
            })

        # If sizes are missing, do concurrent HEAD requests to get Content-Length
        missing = [a for a in available if not a["size"] and a["_url"]]
        if missing:
            async def _head_size(entry):
                try:
                    async with session.head(
                        entry["_url"], allow_redirects=True,
                        timeout=aiohttp.ClientTimeout(total=8),
                    ) as r:
                        entry["size"] = int(r.headers.get("Content-Length", 0))
                except Exception:
                    pass

            await asyncio.gather(*[_head_size(e) for e in missing])

        # Remove internal _url field
        for a in available:
            a.pop("_url", None)

        duration = info.get("duration") or None
        sized = [f for f in formats if f.get("width") and f.get("height")]
        file_meta = {}
        if not duration or not sized:
            # The file's own header: its length, and its frame when the
            # formats name none.
            file_meta = await _meta_from_formats(candidates, session)
            duration = duration or file_meta.get("duration")
        # The largest format's frame: 2:1 is a VR render, 16:9 a 2D one.
        top = max(sized, key=lambda f: f["width"] * f["height"]) if sized else (
            {"width": file_meta["width"], "height": file_meta["height"]}
            if file_meta.get("width") and file_meta.get("height") else {})

        return {
            "success": True,
            "provider": "ytdlp",
            "title": info.get("title", ""),
            "filename": info.get("title", ""),
            "formats": available,
            "thumbnail": info.get("thumbnail") or "",
            "duration": duration,
            **({"width": int(top["width"]), "height": int(top["height"])} if top else {}),
        }
    except asyncio.TimeoutError:
        logger.error("yt-dlp probe timed out after %ds for %s", _YTDLP_TIMEOUT, url[:80])
        return {"success": False, "error": f"yt-dlp probe timed out after {_YTDLP_TIMEOUT}s"}
    except Exception as e:
        logger.error("Probe failed for %s: %s", url[:80], e)
        return {"success": False, "error": str(e)}


async def _probe_gofile(url: str, settings, session: aiohttp.ClientSession) -> dict:
    """GoFile: use API to get file info (tokens cached inside gofile.py)."""
    try:
        from urllib.parse import urlparse
        from funpairdl.providers.gofile import GoFileProvider

        gf = GoFileProvider(token=settings.gofile_token)

        path_parts = urlparse(url).path.strip("/").split("/")
        content_id = path_parts[-1] if path_parts else None
        if not content_id:
            return {"success": False, "error": "Invalid GoFile URL"}

        from funpairdl.providers.gofile import (
            CONTENTS_PARAMS, _describe_error, api_headers,
        )

        token = await gf._get_token(session)
        wt = await gf._get_website_token(session)

        async with session.get(
            f"https://api.gofile.io/contents/{content_id}",
            params=CONTENTS_PARAMS,
            headers=api_headers(token, wt),
            timeout=aiohttp.ClientTimeout(total=15),
        ) as resp:
            if resp.status == 200:
                data = await resp.json()
                if data.get("status") != "ok":
                    return {"success": False,
                            "error": _describe_error(resp.status, data.get("status"))}
                content = data.get("data", {}) or {}

                def _entry(node: dict, fallback_id: str) -> dict:
                    return {
                        "name": node.get("name", ""),
                        "size": node.get("size", 0),
                        "url": f"https://gofile.io/d/"
                               f"{node.get('code') or node.get('id') or fallback_id}",
                    }

                # A /d/ link can point straight at a file rather than a folder,
                # in which case there are no children and the metadata sits at
                # the top level. Reading only children reported "0 files" and a
                # zero size, so the UI showed no size for single-file links —
                # resolve() has always handled both shapes.
                if content.get("type") == "file" or "link" in content:
                    files = [_entry(content, content_id)]
                else:
                    children = content.get("children") or {}
                    values = (children.values() if isinstance(children, dict)
                              else children)
                    files = [_entry(c, content_id) for c in values
                             if c.get("type") == "file"]
                total_size = sum(f["size"] or 0 for f in files)
                return {
                    "success": True,
                    "provider": "gofile",
                    "size": total_size,
                    "filename": files[0]["name"] if len(files) == 1 else f"{len(files)} files",
                    "files": files if files else None,
                }
            # Non-200: the body names the real reason (error-notPremium etc.),
            # which is far more useful in the UI than a bare status code.
            try:
                api_status = (await resp.json()).get("status")
            except Exception:
                api_status = None
            return {"success": False,
                    "error": _describe_error(resp.status, api_status)}
    except Exception as e:
        logger.error("Probe failed for %s: %s", url[:80], e)
        return {"success": False, "error": str(e)}


async def _probe_pixeldrain(url: str, settings, session: aiohttp.ClientSession) -> dict:
    """Pixeldrain: use API to get file info."""
    try:
        from urllib.parse import urlparse
        path = urlparse(url).path.strip("/")

        # List URL: /l/{listId}
        if path.startswith("l/"):
            list_id = path.split("/")[1]
            async with session.get(
                f"https://pixeldrain.com/api/list/{list_id}",
                timeout=aiohttp.ClientTimeout(total=10),
            ) as resp:
                if resp.status == 200:
                    data = await resp.json()
                    files = data.get("files", [])
                    total_size = sum(f.get("size", 0) for f in files)
                    file_list = [
                        {
                            "name": f.get("name", "?"),
                            "size": f.get("size", 0),
                            "url": f"https://pixeldrain.com/u/{f.get('id', '')}",
                        }
                        for f in files
                    ]
                    return {
                        "success": True,
                        "provider": "pixeldrain",
                        "size": total_size,
                        "filename": f"{len(files)} files",
                        "files": file_list,
                    }
                return {"success": False, "error": f"Status {resp.status}"}

        # Folder URL: /d/{id} (filesystem bucket — may hold per-pack
        # subfolders). Walk it so the UI can list/expand the contents.
        if path.startswith("d/"):
            from funpairdl.providers.pixeldrain import PixeldrainProvider
            pd = PixeldrainProvider(api_key=settings.pixeldrain_api_key)
            rfs = await pd.resolve_folder_all(url)
            if rfs:
                file_list = [
                    {"name": rf.filename, "size": rf.total_size,
                     "url": rf.direct_url}
                    for rf in rfs
                ]
                return {
                    "success": True,
                    "provider": "pixeldrain",
                    "size": sum(rf.total_size for rf in rfs),
                    "filename": f"{len(file_list)} files",
                    "files": file_list,
                }
            return {"success": False, "error": "Empty Pixeldrain folder"}

        # Single file URL: /u/{fileId}
        file_id = extract_pixeldrain_id(url)
        if not file_id:
            return {"success": False, "error": "Invalid Pixeldrain URL"}
        async with session.get(
            f"https://pixeldrain.com/api/file/{file_id}/info",
            timeout=aiohttp.ClientTimeout(total=10),
        ) as resp:
            if resp.status == 200:
                data = await resp.json()
                result = {
                    "success": True,
                    "provider": "pixeldrain",
                    "size": data.get("size", 0),
                    "filename": data.get("name", ""),
                }
                # Duration from the container header — two small ranged
                # reads against the file endpoint, not a download.
                from funpairdl.utils.media_duration import (
                    looks_like_video, probe_media_meta,
                )
                name = data.get("name", "") or ""
                if looks_like_video(name):
                    result.update(_meta_fields(await probe_media_meta(
                        f"https://pixeldrain.com/api/file/{file_id}", session, {}, name)))
                return result
            return {"success": False, "error": f"Status {resp.status}"}
    except Exception as e:
        logger.error("Probe failed for %s: %s", url[:80], e)
        return {"success": False, "error": str(e)}


async def _probe_mega(url: str) -> dict:
    """MEGA: use direct API to get file/folder info (own session inside)."""
    try:
        from funpairdl.utils.mega_api import parse_mega_url, probe_mega_file, probe_mega_folder

        info = parse_mega_url(url)
        if not info:
            return {"success": False, "error": "Invalid MEGA URL"}
        if info["type"] == "folder":
            return await probe_mega_folder(url)
        # "file" and "folder_file" both probe as single file
        return await probe_mega_file(url)
    except Exception as e:
        logger.error("MEGA probe failed for %s: %s", url[:80], e)
        return {"success": False, "error": str(e)}


async def _probe_hmvmania(url: str, session: aiohttp.ClientSession) -> dict:
    """HMV Mania: scrape page for mp4 candidates and HEAD each for size + height."""
    try:
        from funpairdl.providers.hmvmania import (
            height_from_url, parse_mp4_candidates, parse_page_title,
        )

        headers = {"User-Agent": BROWSER_USER_AGENT}
        async with session.get(
            url, headers=headers, allow_redirects=True,
            timeout=aiohttp.ClientTimeout(total=30),
        ) as resp:
            resp.raise_for_status()
            html = await resp.text(errors="ignore")
            page_url = str(resp.url)

        candidates = parse_mp4_candidates(html, page_url)
        title = parse_page_title(html)
        if not candidates:
            return {"success": False, "error": "No mp4 source found on page"}

        async def _head_size(u: str) -> int:
            try:
                async with session.head(
                    u, headers=headers, allow_redirects=True,
                    timeout=aiohttp.ClientTimeout(total=10),
                ) as r:
                    return int(r.headers.get("Content-Length", 0))
            except Exception:
                return 0

        sizes = await asyncio.gather(*[_head_size(c) for c in candidates])

        formats = [
            {"height": height_from_url(c), "size": s, "format_id": ""}
            for c, s in zip(candidates, sizes)
        ]
        # UI expects ascending order (lo→hi) to render "lo p~hi p".
        formats.sort(key=lambda f: f["height"])

        filename = (title + ".mp4") if title else ""
        return {
            "success": True,
            "provider": "hmvmania",
            "title": title,
            "filename": filename,
            "formats": formats,
        }
    except Exception as e:
        logger.error("HMV Mania probe failed for %s: %s", url[:80], e)
        return {"success": False, "error": str(e)}


async def _probe_rule34video(url: str, session: aiohttp.ClientSession,
                             provider: str = "rule34video") -> dict:
    """Rule34Video and PimpBunny (both KVS): the renditions from the page's player config (sized with
    a 1-byte ranged GET each), the length from its JSON-LD, the frame from
    the largest file's header."""
    try:
        from funpairdl.providers.rule34video import (
            fetch_page, head_file, parse_duration, parse_sources, parse_title,
        )

        site = "PimpBunny" if provider == "pimpbunny" else "Rule34Video"
        html, page_url = await fetch_page(session, url, site)
        sources = parse_sources(html)
        if not sources:
            return {"success": False, "error": f"No video sources on {site} page"}
        headers = {"User-Agent": BROWSER_USER_AGENT, "Referer": page_url}

        async def _size(src: dict) -> int:
            try:
                return (await head_file(session, src["url"], headers))[1]
            except Exception:
                return 0

        sizes = await asyncio.gather(*[_size(s) for s in sources])
        formats = [{"height": s["height"], "size": z, "format_id": ""} for s, z in zip(sources, sizes)]
        live = [s for s, z in zip(sources, sizes) if z] or sources
        meta = await _meta_from_formats([{"url": live[-1]["url"], "http_headers": headers}], session)
        title = parse_title(html)
        return {
            "success": True,
            "provider": provider,
            "title": title,
            "filename": (title + ".mp4") if title else "",
            "formats": formats,
            "duration": parse_duration(html) or meta.get("duration"),
            **({"width": int(meta["width"]), "height": int(meta["height"])}
               if meta.get("width") and meta.get("height") else {}),
        }
    except Exception as e:
        logger.error("Rule34Video probe failed for %s: %s", url[:80], e)
        return {"success": False, "error": str(e)}


async def _probe_e621(url: str, session: aiohttp.ClientSession) -> dict:
    """e621: one JSON call lists the original file and every transcode with
    exact sizes — no HEAD needed."""
    try:
        from funpairdl.providers.e621 import (
            build_filename, build_formats, describe_unavailable, fetch_post,
            fetch_title, select_format,
        )

        post, title = await asyncio.gather(
            fetch_post(url, session), fetch_title(url, session))
        renditions = build_formats(post)
        best = select_format(renditions, "best")
        if best is None:
            return {"success": False, "error": describe_unavailable(post)}

        # Ascending lo→hi like the other branches; format_id carries e621's
        # rendition label so the picker can tell "480p" from "original".
        formats = [
            {"height": f["height"], "size": f["size"], "format_id": f["label"]}
            for f in renditions
        ]
        filename = build_filename(post, best, title)
        # Posts in one topic often share a title ("alpha and beta
        # (…) created by X" ×2); the general tags name the scene (shower,
        # kneeling, reverse_cowgirl_position) and the thumbnail shows it —
        # what the panel needs to tell them apart and to pair scripts named
        # after scenes. Tags are alphabetical on e621; keep a generous slice.
        tags = post.get("tags") or {}
        general = [t for t in (tags.get("general") or []) if isinstance(t, str)][:120]
        thumbnail = ((post.get("preview") or {}).get("url")
                     or (post.get("sample") or {}).get("url") or "")
        return {
            "success": True,
            "provider": "e621",
            "title": filename.rsplit(".", 1)[0],
            "filename": filename,
            "size": best["size"],
            "formats": formats,
            "tags": general,
            "thumbnail": thumbnail,
            "duration": post.get("duration") or None,
        }
    except Exception as e:
        logger.error("e621 probe failed for %s: %s", url[:80], e)
        return {"success": False, "error": str(e)}


async def _probe_airscripts(url: str, session: aiohttp.ClientSession) -> dict:
    """AIRscripts share page: the free funscript's name (so the panel files
    the link as a script) and, from a HEAD on the file, its size."""
    try:
        from funpairdl.providers.airscripts import _HEADERS, fetch_download, ssl_context

        file_url, filename = await fetch_download(url, session)
        size = 0
        try:
            async with session.head(file_url, headers=_HEADERS, allow_redirects=True, ssl=ssl_context(),
                                    timeout=aiohttp.ClientTimeout(total=15)) as resp:
                if resp.status == 200:
                    size = int(resp.headers.get("Content-Length") or 0)
        except Exception:
            pass
        return {"success": True, "provider": "airscripts", "title": filename.rsplit(".", 1)[0],
                "filename": filename, "size": size}
    except Exception as e:
        logger.error("AIRscripts probe failed for %s: %s", url[:80], e)
        return {"success": False, "error": str(e)}


async def _probe_r34xyz(url: str, session: aiohttp.ClientSession) -> dict:
    """r-34.xyz / rule34.xyz: the API gives length, size of frame and tags;
    a HEAD on the CDN file gives its size."""
    try:
        from funpairdl.providers.r34xyz import (
            build_filename, extract_post, fetch_file, fetch_post, file_frame, tag_names, thumbnail_url,
        )

        found = extract_post(url)
        if found is None:
            return {"success": False, "error": "Not a video"}
        site, post_id = found
        post = await fetch_post(post_id, session, site)
        direct, size = await fetch_file(post_id, session, site)
        filename = build_filename(post_id, site)
        width, height = file_frame(direct, int(post.get("width") or 0), int(post.get("height") or 0))
        return {
            "success": True,
            "provider": "r34xyz",
            "title": filename.rsplit(".", 1)[0],
            "filename": filename,
            "size": size,
            "formats": [{"height": height, "size": size, "format_id": "original"}],
            "width": width or None,
            "height": height or None,
            "tags": tag_names(post)[:120],
            "thumbnail": thumbnail_url(post_id, site) or None,
            "duration": post.get("duration") or None,
        }
    except Exception as e:
        logger.error("r-34.xyz / rule34.xyz probe failed for %s: %s", url[:80], e)
        return {"success": False, "error": str(e)}


async def _probe_fanbox(url: str, session: aiohttp.ClientSession) -> dict:
    """pixivFANBOX: a free post's attachments (several videos list as a
    pack); a supporter-only post or a creator page says why it can't go."""
    try:
        from funpairdl.providers.fanbox import fetch_post, file_name, video_files
        from funpairdl.utils.media_duration import probe_media_duration

        post = await fetch_post(url)
        vids = video_files(post)
        if not vids:
            return {"success": False, "error": "Not a video: no video attached to the pixivFANBOX post"}
        if len(vids) > 1:
            return {
                "success": True, "provider": "fanbox",
                "filename": f"{len(vids)} files", "size": sum(f["size"] for f in vids),
                "files": [{"name": file_name(post, f, True), "size": f["size"], "url": f["url"]}
                          for f in vids],
            }
        f = vids[0]
        duration = await probe_media_duration(
            f["url"], session, headers={"User-Agent": BROWSER_USER_AGENT,
                                        "Referer": "https://www.fanbox.cc/"})
        return {
            "success": True, "provider": "fanbox",
            "title": str(post.get("title") or ""),
            "filename": file_name(post, f, False),
            "size": f["size"],
            "duration": duration,
        }
    except Exception as e:
        logger.info("pixivFANBOX probe failed for %s: %s", url[:80], e)
        return {"success": False, "error": str(e)}


async def _probe_pmvhaven(url: str, session: aiohttp.ClientSession) -> dict:
    """PMVHaven: the original upload's size, the stream's top height and the
    mp4's own length."""
    try:
        from funpairdl.providers.pmvhaven import build_filename, fetch_video, ranged_size
        from funpairdl.utils.media_duration import probe_media_duration

        v = await fetch_video(url, session)
        size = await ranged_size(v["mp4"], session)
        duration = await probe_media_duration(v["mp4"], session,
                                              headers={"User-Agent": BROWSER_USER_AGENT})
        # The streams below the top height (sized bandwidth x length), and
        # the original upload at the top — what resolve picks per setting.
        formats = [{"height": x["height"], "size": int(x["bandwidth"] * duration / 8) if duration else 0,
                    "format_id": f"{x['height']}p"}
                   for x in v["variants"] if x["height"] < v["height"]]
        if v["height"]:
            formats.append({"height": v["height"], "size": size, "format_id": "original"})
        return {
            "success": True, "provider": "pmvhaven", "title": v["title"],
            "filename": build_filename(v["title"], v["mp4"]), "size": size,
            "formats": formats, "duration": duration,
        }
    except Exception as e:
        logger.info("PMVHaven probe failed for %s: %s", url[:80], e)
        return {"success": False, "error": str(e)}


async def _probe_filester(url: str, session: aiohttp.ClientSession) -> dict:
    """filester: the API's token names the file; size, length and frame
    from ranged reads of it."""
    try:
        from funpairdl.providers.filester import fetch_token, media_url, ranged_size
        from funpairdl.utils.media_duration import looks_like_video, probe_media_meta
        data = await fetch_token(url, session)
        direct = media_url(data)
        name = data.get("name") or ""
        result = {"success": True, "provider": "filester", "filename": name,
                  "size": await ranged_size(direct, session)}
        if looks_like_video(name):
            result.update(_meta_fields(await probe_media_meta(direct, session, {}, name)))
        return result
    except Exception as e:  # noqa: BLE001
        logger.info("filester probe failed for %s: %s", url[:80], e)
        return {"success": False, "error": str(e)}


async def _probe_faptap(url: str, session: aiohttp.ClientSession) -> dict:
    """Faptap: its proxied mp4 per quality, each sized with a ranged GET."""
    try:
        from funpairdl.providers.faptap import fetch_video, ranged_size

        v = await fetch_video(url, session)

        async def _size(u: str) -> int:
            try:
                return await ranged_size(u, session)
            except Exception:
                return 0

        sizes = await asyncio.gather(*[_size(s["url"]) for s in v["sources"]])
        return {
            "success": True, "provider": "faptap", "title": v["name"],
            "filename": (v["name"] + ".mp4") if v["name"] else "",
            "formats": [{"height": s["height"], "size": sz, "format_id": f"{s['height']}p"}
                        for s, sz in zip(v["sources"], sizes)],
            "duration": v["duration"] or None,
        }
    except Exception as e:
        logger.info("Faptap probe failed for %s: %s", url[:80], e)
        return {"success": False, "error": str(e)}


async def _probe_gdrive(url: str, session: aiohttp.ClientSession) -> dict:
    """Google Drive: a folder lists its files (a pack); a shared file gives
    its name, size, length and frame."""
    try:
        from funpairdl.providers import gdrive as gd

        if gd.is_folder_url(url):
            files = await gd.list_folder(url, session)
            if not files:
                return {"success": False, "error": "Not a video: empty Google Drive folder"}
            return {"success": True, "provider": "gdrive", "filename": f"{len(files)} files",
                    "size": sum(f["size"] for f in files), "files": files}
        fid = gd.file_id(url)
        if not fid:
            return {"success": False, "error": "Not a video: not a Google Drive file or folder link"}
        filename, size = await gd.probe_file(fid, session)
        from funpairdl.utils.media_duration import probe_media_meta
        meta = await probe_media_meta(gd.download_url(fid), session, headers=dict(gd.HEADERS),
                                      filename=filename)
        return {"success": True, "provider": "gdrive", "filename": filename, "size": size,
                "duration": meta.get("duration"),
                **({"width": meta["width"], "height": meta["height"]}
                   if meta.get("width") and meta.get("height") else {})}
    except Exception as e:
        logger.info("Google Drive probe failed for %s: %s", url[:80], e)
        return {"success": False, "error": str(e)}


async def _probe_mediafire(url: str, session: aiohttp.ClientSession) -> dict:
    """MediaFire: a folder lists its files (a pack); a file page gives its
    real link, size and length."""
    try:
        from funpairdl.providers import mediafire as mf

        if mf.is_folder_url(url):
            files = await mf.list_folder(url, session)
            if not files:
                return {"success": False, "error": "Not a video: empty MediaFire folder"}
            return {"success": True, "provider": "mediafire", "filename": f"{len(files)} files",
                    "size": sum(f["size"] for f in files), "files": files}
        link, filename, size = await mf.resolve_file(url, session)
        from funpairdl.utils.media_duration import probe_media_duration
        duration = await probe_media_duration(link, session,
                                              headers={"User-Agent": BROWSER_USER_AGENT},
                                              filename=filename)
        return {"success": True, "provider": "mediafire", "filename": filename,
                "size": size, "duration": duration}
    except Exception as e:
        logger.info("MediaFire probe failed for %s: %s", url[:80], e)
        return {"success": False, "error": str(e)}


async def _probe_vikingfile(url: str, session: aiohttp.ClientSession) -> dict:
    """ViKiNG FiLE: name and (rounded) size from the page itself; the
    download link needs the browser, so the probe never asks for it."""
    try:
        from funpairdl.providers.vikingfile import fetch_page, is_page

        if not is_page(url):
            return {"success": False, "error": "Not a video: ViKiNG FiLE page expected"}
        info = await fetch_page(url, session)
        return {"success": True, "provider": "vikingfile", "filename": info["name"],
                "size": info["size"], "browser_check": True}
    except Exception as e:
        logger.info("ViKiNG FiLE probe failed for %s: %s", url[:80], e)
        return {"success": False, "error": str(e)}


async def _probe_joidb(url: str, session: aiohttp.ClientSession) -> dict:
    """The JOI Database: the HLS master lists the heights; sizes are
    bandwidth × length (the stream has no byte count)."""
    try:
        from funpairdl.providers.joidb import estimate_size, fetch_stream_info

        info = await fetch_stream_info(url, session)
        formats = [
            {"height": v["height"], "size": estimate_size(v, info["duration"]), "format_id": str(v["height"])}
            for v in info["variants"]
        ]
        title = info["title"]
        return {
            "success": True,
            "provider": "joidb",
            "title": title,
            "filename": (title + ".mp4") if title else "",
            "formats": formats,
            "duration": info["duration"] or None,
        }
    except Exception as e:
        logger.error("The JOI Database probe failed for %s: %s", url[:80], e)
        return {"success": False, "error": str(e)}


async def _probe_watchhentai(url: str, session: aiohttp.ClientSession) -> dict:
    """WatchHentai: decode the player's sources, size each with a ranged GET."""
    try:
        from funpairdl.providers.watchhentai import build_filename, fetch_episode, ranged_size

        ep = await fetch_episode(url, session)

        async def _size(u: str) -> int:
            try:
                return await ranged_size(u, session)
            except ValueError:
                raise
            except Exception:
                return 0

        sizes = await asyncio.gather(*[_size(s["url"]) for s in ep["sources"]])
        if not any(sizes):
            return {"success": False, "error": "Video not found (404) on WatchHentai"}
        formats = [{"height": s["height"], "size": sz, "format_id": s["label"]}
                   for s, sz in zip(ep["sources"], sizes)]
        best = ep["sources"][-1]
        # The exact length from the mp4's own header (a script is checked
        # against it); the page only gives whole minutes.
        from funpairdl.utils.media_duration import probe_media_duration
        duration = await probe_media_duration(
            best["url"], session,
            headers={"User-Agent": BROWSER_USER_AGENT, "Referer": "https://watchhentai.net/"})
        return {
            "success": True,
            "provider": "watchhentai",
            "title": ep["title"],
            "filename": build_filename(ep["title"], best["url"]),
            "formats": formats,
            "duration": duration or ep["duration"] or None,
        }
    except Exception as e:
        logger.error("WatchHentai probe failed for %s: %s", url[:80], e)
        return {"success": False, "error": str(e)}


async def _probe_socigames(url: str, session: aiohttp.ClientSession) -> dict:
    """SociGames: fetch the page past Cloudflare, then size whichever player
    layout it uses — a partner-CDN mp4 (HEAD it) or a Bunny Stream embed
    (hand the embed to the yt-dlp probe, which already reports formats)."""
    try:
        from funpairdl.providers.socigames import (
            fetch_page, height_from_url, parse_bunny_embed, parse_page_title,
            parse_video_sources,
        )

        html, page_url = await fetch_page(url)
        title = parse_page_title(html)
        candidates = parse_video_sources(html, page_url)

        if not candidates:
            embed = parse_bunny_embed(html)
            if not embed:
                return {"success": False, "error": "No video source found on page"}
            result = await _probe_ytdlp(embed, session)
            # Keep the yt-dlp formats but surface the page's own naming.
            if result.get("success") and title:
                result["provider"] = "socigames"
                result["title"] = title
                result["filename"] = f"{title}.mp4"
            return result

        headers = {"User-Agent": BROWSER_USER_AGENT, "Referer": page_url}

        async def _head_size(u: str) -> int:
            try:
                async with session.head(
                    u, headers=headers, allow_redirects=True,
                    timeout=aiohttp.ClientTimeout(total=10),
                ) as r:
                    return int(r.headers.get("Content-Length", 0))
            except Exception:
                return 0

        sizes = await asyncio.gather(*[_head_size(c) for c in candidates])
        formats = [
            {"height": height_from_url(c), "size": s, "format_id": ""}
            for c, s in zip(candidates, sizes)
        ]
        # UI expects ascending order (lo→hi) to render "lo p~hi p".
        formats.sort(key=lambda f: f["height"])

        return {
            "success": True,
            "provider": "socigames",
            "title": title,
            "filename": (title + ".mp4") if title else "",
            "formats": formats,
        }
    except Exception as e:
        logger.error("SociGames probe failed for %s: %s", url[:80], e)
        return {"success": False, "error": str(e)}


async def _probe_direct(url: str, provider: str, session: aiohttp.ClientSession) -> dict:
    """Direct HTTP: HEAD for Content-Length. Send a browser User-Agent —
    some hosts (catbox.moe) close the connection on UA-less requests, and
    answer HEAD with Content-Length: 0, so fall back to a 1-byte ranged GET
    whose Content-Range reveals the true size."""
    headers = {"User-Agent": BROWSER_USER_AGENT}
    try:
        from urllib.parse import urlparse as _urlparse
        from funpairdl.utils.media_duration import (
            funscript_info, looks_like_video, probe_media_meta,
        )
        path = (_urlparse(url).path or "").lower()

        # A funscript is a few KB: read it whole. Its last action gives the
        # duration and its metadata may name the video outright — both feed
        # the pairing preview.
        if path.endswith(".funscript"):
            async with session.get(
                url, headers=headers, allow_redirects=True,
                timeout=aiohttp.ClientTimeout(total=15),
            ) as resp:
                resp.raise_for_status()
                # resp.read(): the whole body. (StreamReader.read(n) returns
                # whatever happens to be buffered — a 3 KB slice of a 13 KB
                # script — which parses as nothing.)
                data = await resp.read()
            if len(data) > 8 * 1024 * 1024:
                data = b""
            info = funscript_info(data)
            return {
                "success": True,
                "provider": provider or "direct",
                "size": len(data),
                "duration": info["duration"],
                "script_title": info["title"],
                "video_url": info["video_url"],
            }

        size = 0
        try:
            async with session.head(
                url, headers=headers, allow_redirects=True,
                timeout=aiohttp.ClientTimeout(total=10),
            ) as resp:
                if resp.status < 400:
                    size = int(resp.headers.get("Content-Length", 0) or 0)
        except Exception as e:
            logger.debug("HEAD probe failed for %s (%s); trying ranged GET", url[:80], e)

        if size <= 0:
            async with session.get(
                url, headers={**headers, "Range": "bytes=0-0"},
                allow_redirects=True,
                timeout=aiohttp.ClientTimeout(total=8),
            ) as resp:
                resp.raise_for_status()
                content_range = resp.headers.get("Content-Range", "")
                if resp.status == 206 and "/" in content_range:
                    size = int(content_range.rsplit("/", 1)[-1])
                else:
                    size = int(resp.headers.get("Content-Length", 0) or 0)

        result = {
            "success": True,
            "provider": provider or "direct",
            "size": size,
        }
        if looks_like_video(path):
            result.update(_meta_fields(await probe_media_meta(url, session, headers, path)))
        return result
    except Exception as e:
        logger.error("Probe failed for %s: %s", url[:80], e)
        return {"success": False, "error": str(e)}
