from __future__ import annotations

import asyncio
import logging
from urllib.parse import urlparse

from funpairdl.providers.base import BaseProvider, ResolvedFile
from funpairdl.utils.filename import sanitize_filename

logger = logging.getLogger("funpairdl.providers.ytdlp_generic")

# Domains NOT to handle with yt-dlp (handled by specialized providers)
_SKIP_DOMAINS = [
    "pixeldrain.com",
    "mega.nz",
    "mega.co.nz",
    "gofile.io",
    "iwara.tv",
    "iwara.ai",
    "discuss.eroscripts.com",
    "eroscripts-discourse.eroscripts.com",
    "hmvmania.com",
    "rule34video.com",
    "pimpbunny.com",
    "bunkr",  # every bunkr domain (bunkr.cr, bunkrr.su, ...); matched as a substring
    "drive.google.com",
    "drive.usercontent.google.com",
    "socigames.com",
    "e621.net",
    "e926.net",
    "r-34.xyz",
    "rule34.xyz",
    "airscripts.fun",
    "the-joi-database.com",
    "watchhentai.net",
    "fanbox.cc",
    "pmvhaven.com",
    "faptap.net",
    "filester.gg",
    "filester.me",
    "mediafire.com",
    "vik1ngfile.site",
    "vikingfile.com",
]


class YtdlpGenericProvider(BaseProvider):
    """Generic provider using yt-dlp for video site extraction.

    Acts as a broad catch-all for any video hosting site that yt-dlp supports
    (PornHub, XVideos, xHamster, Rule34, Hanime1, etc.).
    Only URLs handled by specialized providers (Pixeldrain, MEGA, etc.) are skipped.
    """

    @staticmethod
    def can_handle(url: str) -> bool:
        host = (urlparse(url).hostname or "").lower().removeprefix("www.")
        # Skip domains handled by specialized providers
        if any(domain in host for domain in _SKIP_DOMAINS):
            return False
        # Skip direct file downloads (e.g. CDN URLs ending in .mp4/.funscript)
        path = urlparse(url).path.lower()
        if any(path.endswith(ext) for ext in (".mp4", ".mkv", ".avi", ".funscript", ".zip", ".rar")):
            return False
        # Handle everything else — yt-dlp supports 1000+ sites
        return True

    @property
    def name(self) -> str:
        return "ytdlp"

    # Hosts that sign CDN URLs against the extraction client's fingerprint
    # (VK stamps srcAg=... into the signed query). The aiohttp downloader
    # cannot replay curl_cffi's impersonated fingerprint, so an impersonated
    # extraction yields URLs that answer 400 to every segment request —
    # extract with plain headers instead.
    IMPERSONATION_UNSAFE = ("vk.com", "vkvideo.ru", "vk.ru")

    async def resolve(self, url: str, **kwargs) -> ResolvedFile:
        url = _normalize_url(url)
        preferred_resolution = kwargs.get("preferred_resolution", "best")
        source_host = (urlparse(url).hostname or "").lower()
        allow_impersonation = not any(
            d in source_host for d in self.IMPERSONATION_UNSAFE)

        def _extract():
            import yt_dlp
            base_opts = {
                "quiet": True,
                "no_warnings": True,
                "extract_flat": False,
            }

            # Strategy 1: impersonation (best for Cloudflare-protected sites)
            if allow_impersonation:
                try:
                    from yt_dlp.networking.impersonate import ImpersonateTarget
                    opts = {**base_opts, "impersonate": ImpersonateTarget(client="chrome")}
                    with yt_dlp.YoutubeDL(opts) as ydl:
                        return ydl.extract_info(url, download=False)
                except ImportError:
                    pass  # curl_cffi not installed
                except Exception as e1:
                    logger.debug("yt-dlp impersonation failed for %s: %s", url[:60], e1)

            # Strategy 2: clean extraction (no impersonation, no cookies)
            with yt_dlp.YoutubeDL(base_opts) as ydl:
                return ydl.extract_info(url, download=False)

        try:
            info = await asyncio.wait_for(asyncio.to_thread(_extract), timeout=120)
        except asyncio.TimeoutError:
            raise TimeoutError(f"yt-dlp extraction timed out after 120s for: {url[:80]}")

        if not info:
            raise ValueError(f"yt-dlp could not extract info from: {url}")

        # Get direct video URL
        video_url = info.get("url", "")
        selected_format = None
        formats = info.get("formats") or []
        if not video_url:
            if formats:
                selected_format = _select_format(formats, preferred_resolution)
                video_url = selected_format.get("url", "")
        elif formats:
            # Some extractors (BunnyCdn among them) pre-select their own best
            # format into info["url"], which silently overrode the requested
            # resolution — a 480p request still downloaded 1080p. Divert only
            # when the request can actually be honoured, so the "best" path
            # stays exactly the format yt-dlp chose.
            try:
                target = int(preferred_resolution)
            except (ValueError, TypeError):
                target = 0
            if target:
                picked = _select_format(formats, preferred_resolution)
                if picked.get("url") and _get_height(picked) == target:
                    selected_format = picked
                    video_url = picked["url"]
            if selected_format is None and not any(f.get("height") for f in formats):
                # yt-dlp had no heights to rank by (the generic extractor on
                # tnaflix lists 720p..144p), so its "best" is merely the last
                # entry — 144p. Heights read from the format URLs rank them.
                picked = _select_format(formats, preferred_resolution)
                pre = next((f for f in formats if f.get("url") == video_url), {"url": video_url})
                if picked.get("url") and _get_height(picked) > _get_height(pre):
                    selected_format = picked
                    video_url = picked["url"]

        if not video_url:
            raise ValueError(f"No video URL found for: {url}")

        title = info.get("title", "video")
        ext = (selected_format or info).get("ext", info.get("ext", "mp4"))
        height = _get_height(selected_format) if selected_format else 0
        if height:
            filename = sanitize_filename(f"{title} [{height}p].{ext}")
        else:
            filename = sanitize_filename(f"{title}.{ext}")

        filesize = 0
        if selected_format:
            filesize = selected_format.get("filesize") or selected_format.get("filesize_approx") or 0
        if not filesize:
            filesize = info.get("filesize") or info.get("filesize_approx") or 0

        is_hls = video_url.endswith(".m3u8") or ".m3u8?" in video_url

        # Sites that require yt-dlp for download (not just extraction):
        # Bilibili uses DASH with authenticated CDN URLs that reject direct HTTP.
        YTDLP_DOWNLOAD_REQUIRED = ["bilibili.com", "b23.tv"]
        if any(d in source_host for d in YTDLP_DOWNLOAD_REQUIRED):
            is_hls = True  # Forces yt-dlp download path (handles DASH merge + auth)

        # Per-format headers, not just top-level: when the URL comes from a
        # picked formats[] entry, its http_headers live on that entry (VK's
        # CDN answers 400 without the User-Agent yt-dlp negotiated).
        http_headers = ((selected_format or {}).get("http_headers")
                        or info.get("http_headers", {}))

        logger.info(
            "yt-dlp resolved: %s -> %sp (%d bytes, hls=%s)",
            url[:60], height or "best", filesize, is_hls,
        )

        return ResolvedFile(
            direct_url=video_url,
            filename=filename,
            total_size=filesize,
            supports_range=not is_hls,
            is_hls=is_hls,
            headers=http_headers,
        )


def _normalize_url(url: str) -> str:
    """Fix known URL patterns that yt-dlp doesn't support directly."""
    parsed = urlparse(url)
    host = (parsed.hostname or "").lower().removeprefix("www.")
    # hanime1.me/download?v=ID → hanime1.me/watch?v=ID
    if "hanime1.me" in host and parsed.path.rstrip("/") == "/download":
        url = url.replace("/download?", "/watch?", 1)
        logger.info("Normalized hanime1 URL: download → watch")
    return url


def _get_height(fmt: dict) -> int:
    """Get height from format metadata or parse from URL."""
    import re
    h = fmt.get("height") or 0
    if h:
        return h
    url = fmt.get("url", "")
    m = (re.search(r'[-_/](\d{3,4})p(?![a-z0-9])', url.split("?")[0], re.I)
         or re.search(r'[-_](\d{3,4})p?\.', url))
    if m:
        return int(m.group(1))
    return 0


def _select_format(formats: list[dict], preferred_resolution: str) -> dict:
    """Select format: exact match if available, otherwise best (highest) quality."""
    # Filter for formats with both video and audio
    candidates = [
        f for f in formats
        if f.get("vcodec") != "none" and f.get("acodec") != "none"
    ]
    if not candidates:
        candidates = formats

    if not preferred_resolution or preferred_resolution == "best":
        return _highest(candidates)

    try:
        target = int(preferred_resolution)
    except (ValueError, TypeError):
        return _highest(candidates)

    # Exact match → use it; otherwise → best quality
    exact = [f for f in candidates if _get_height(f) == target]
    if exact:
        return exact[-1]

    return _highest(candidates)


def _highest(candidates: list[dict]) -> dict:
    """The tallest format; the last one when no height is known (yt-dlp
    lists formats worst-to-best when it can rank them)."""
    if any(_get_height(f) for f in candidates):
        return max(reversed(candidates), key=_get_height)
    return candidates[-1]
