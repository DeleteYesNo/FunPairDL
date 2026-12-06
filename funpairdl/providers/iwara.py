from __future__ import annotations

import asyncio
import hashlib
import logging
import re
from urllib.parse import parse_qs, urlparse

from funpairdl.providers.base import BaseProvider, ResolvedFile
from funpairdl.utils.filename import sanitize_filename

logger = logging.getLogger("funpairdl.providers.iwara")

# Iwara runs two sites on one API (api.iwara.tv): iwara.tv and iwara.ai
# (since 2026-11). The API answers a video only for the site it belongs to,
# told by the X-Site header; asked for the other one it says
# {"message": "errors.differentSite", "siteId": "iwara_ai"}. yt-dlp sends no
# X-Site and knows no iwara.ai URLs, so neither site goes through it now.
_API = "https://api.iwara.tv"
_SITES = {"iwara": "www.iwara.tv", "iwara_ai": "www.iwara.ai"}
# The salt Iwara's player mixes into X-Version (same as yt-dlp's extractor).
_SALT = "mSvL05GfEmeEmsEYfGCnVpEjYgTJraJN"
_ID_RE = re.compile(r"/videos?/([A-Za-z0-9]+)")
_QUALITY = {"preview": 0, "360": 1, "540": 2, "Source": 9}

GONE = "Video not found (404) on iwara — deleted or made private"


def is_iwara_host(host: str) -> bool:
    host = (host or "").lower()
    return any(host == d or host.endswith("." + d) for d in ("iwara.tv", "iwara.ai"))


def video_id(url: str) -> str:
    m = _ID_RE.search(urlparse(url).path)
    return m.group(1) if m else ""


def site_of(url: str) -> str:
    """The X-Site a page URL's own site sends."""
    host = (urlparse(url).hostname or "").lower()
    return _SITES["iwara_ai"] if host.endswith("iwara.ai") else _SITES["iwara"]


def x_version(file_url: str) -> str:
    up = urlparse(file_url)
    expires = parse_qs(up.query).get("expires", [""])[0]
    file_id = up.path.rstrip("/").split("/")[-1]
    return hashlib.sha1(f"{file_id}_{expires}_{_SALT}".encode()).hexdigest()


def pick_format(files: list[dict]) -> dict | None:
    """The best rendition: Source, else the tallest numbered one."""
    def rank(f):
        name = str(f.get("name") or "")
        return _QUALITY.get(name, int(name) / 1000 if name.isdigit() else -1)
    usable = [f for f in files if (f.get("src") or {}).get("download") or (f.get("src") or {}).get("view")]
    return max(usable, key=rank) if usable else None


def format_url(fmt: dict) -> str:
    src = fmt.get("src") or {}
    u = src.get("download") or src.get("view") or ""
    return "https:" + u if u.startswith("//") else u


def describe_error(video: dict) -> str:
    msg = str(video.get("message") or "")
    if msg == "errors.notFound":
        return GONE
    if msg == "errors.privateVideo":
        return "Private video on iwara — needs login"
    return f"Iwara says: {msg}" if msg else "Iwara gave no video file"


def fetch_video(url: str) -> dict:
    """The API's video record (blocking). Follows a differentSite answer to
    the site the API names, so a video linked under the other domain works."""
    from curl_cffi import requests as creq

    vid = video_id(url)
    if not vid:
        raise ValueError(f"Not a video: {url}")
    site = site_of(url)
    for _ in range(2):
        r = creq.get(f"{_API}/video/{vid}", headers={"X-Site": site},
                     impersonate="chrome", timeout=20)
        data = r.json()
        other = _SITES.get(str(data.get("siteId") or ""))
        if data.get("message") == "errors.differentSite" and other and other != site:
            site = other
            continue
        break
    data["_site"] = site
    return data


def fetch_files(file_url: str) -> list[dict]:
    from curl_cffi import requests as creq

    r = creq.get(file_url, headers={"X-Version": x_version(file_url)}, impersonate="chrome", timeout=20)
    r.raise_for_status()
    return r.json()


def lookup(url: str) -> dict:
    """Video record + best rendition (blocking). Raises ValueError with a
    message the panel can classify (404 = gone) when there is no file."""
    video = fetch_video(url)
    if video.get("message") or not video.get("fileUrl"):
        raise ValueError(describe_error(video))
    fmt = pick_format(fetch_files(video["fileUrl"]))
    if not fmt:
        raise ValueError("Iwara gave no video file")
    f = video.get("file") or {}
    return {
        "title": str(video.get("title") or video_id(url) or "iwara_video"),
        "url": format_url(fmt),
        "format": str(fmt.get("name") or ""),
        # The record's file is the upload, i.e. the Source rendition.
        "size": int(f.get("size") or 0) if fmt.get("name") == "Source" else 0,
        "width": f.get("width"), "height": f.get("height"),
        "duration": f.get("duration"),
        "site": video["_site"],
        "thumbnail": f"https://files.iwara.tv/image/thumbnail/{f['id']}/thumbnail-00.jpg" if f.get("id") else "",
    }


class IwaraProvider(BaseProvider):
    """Iwara (iwara.tv and iwara.ai) through its own API: the video record
    names the file list, whose Source rendition is a plain ranged mp4."""

    @staticmethod
    def can_handle(url: str) -> bool:
        return is_iwara_host(urlparse(url).hostname or "")

    @property
    def name(self) -> str:
        return "iwara"

    async def resolve(self, url: str, **kwargs) -> ResolvedFile:
        info = await asyncio.wait_for(asyncio.to_thread(lookup, url), timeout=90)
        return ResolvedFile(
            direct_url=info["url"],
            filename=sanitize_filename(f"{info['title']}.mp4"),
            total_size=info["size"],
            supports_range=True,
            headers={"Referer": f"https://{info['site']}/", "Origin": f"https://{info['site']}"},
        )
