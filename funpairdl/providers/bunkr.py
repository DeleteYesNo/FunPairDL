from __future__ import annotations

import asyncio
import logging
import re
from html import unescape
from urllib.parse import unquote, urlencode, urlparse

import aiohttp

from funpairdl.constants import BROWSER_USER_AGENT
from funpairdl.providers.base import BaseProvider, ResolvedFile
from funpairdl.utils.filename import sanitize_filename

logger = logging.getLogger("funpairdl.providers.bunkr")

# Bunkr (bunkr.cr, .si, .ph, .ru, bunkrr.su, ... — the domain moves often).
# A file page (/f/<slug>, /v/<slug>) names the file's numeric id; its
# download page's own script does three calls:
#   POST https://dl.<host>/api/_001_v2 {"id": <id>} -> {mediafiles, path, original}
#   GET  https://glb-apisign.cdn.cr/sign?path=<path> -> {token, ex}
#   the file: <mediafiles><path>?n=<name>&token=..&ex=..   (a plain ranged file)
# The pages sit behind Cloudflare, so they are read through curl_cffi as a
# browser; the signed file downloads through aiohttp like any other.
_HOST_RE = re.compile(r"(?:^|\.)bunkrr?\.[a-z]{2,6}$")
_PAGE_RE = re.compile(r"^/(?:f|v)/[A-Za-z0-9_-]+/?$")
_FILE_ID_RE = re.compile(r'data-file-id="(\d+)"')
_DL_LINK_RE = re.compile(r"https://(dl\.[a-z0-9.-]+)/file/(\d+)")
_OG_TITLE_RE = re.compile(r'<meta[^>]+og:title"\s+content="([^"]+)"')
SIGN_URL = "https://glb-apisign.cdn.cr/sign"

GONE = "Bunkr file not found (404) — deleted"


def is_bunkr_host(host: str) -> bool:
    return bool(_HOST_RE.search((host or "").lower()))


def parse_file_page(html: str, page_url: str) -> dict:
    """{id, dl_host, title} from a file page. The download page lives on the
    dl. subdomain the page links to (dl.bunkr.cr), else dl.<page host>."""
    m = _DL_LINK_RE.search(html)
    fid = m.group(2) if m else ""
    if not fid:
        f = _FILE_ID_RE.search(html)
        fid = f.group(1) if f else ""
    host = (urlparse(page_url).hostname or "").lower().removeprefix("www.")
    dl_host = m.group(1) if m else f"dl.{host}"
    t = _OG_TITLE_RE.search(html)
    return {"id": fid, "dl_host": dl_host, "title": unescape(t.group(1)).strip() if t else ""}


def file_url(meta: dict, sign: dict, name: str) -> str:
    raw = str(meta.get("mediafiles") or "").rstrip("/") + str(meta.get("path") or "")
    query = {"n": name} if name else {}
    query.update({"token": sign["token"], "ex": sign["ex"]})
    return raw + "?" + urlencode(query)


def lookup(url: str) -> dict:
    """{url, name, page} for a file page (blocking). A missing file raises
    'not found (404)' so the panel files the post's video as gone."""
    from curl_cffi import requests as creq

    if not _PAGE_RE.match(urlparse(url).path):
        # An album (/a/<slug>) lists many files; only single files are read.
        raise ValueError(f"Unsupported URL: {url} (only Bunkr file pages, /f/ or /v/)")
    page = creq.get(url, impersonate="chrome", timeout=30, allow_redirects=True)
    if page.status_code == 404:
        raise ValueError(GONE)
    if page.status_code >= 400:
        raise ValueError(f"Bunkr page answered {page.status_code}: {url}")
    info = parse_file_page(page.text, str(page.url))
    if not info["id"]:
        raise ValueError(f"No file on Bunkr page: {url}")
    dl = f"https://{info['dl_host']}"
    r = creq.post(f"{dl}/api/_001_v2", json={"id": info["id"]}, impersonate="chrome", timeout=30,
                  headers={"Referer": f"{dl}/file/{info['id']}", "Origin": dl})
    if r.status_code == 404:
        raise ValueError(GONE)
    r.raise_for_status()
    meta = r.json()
    if not meta.get("path"):
        raise ValueError(f"Bunkr gave no file for {url}")
    path = unquote(urlparse(str(meta.get("mediafiles") or "") + meta["path"]).path)
    s = creq.get(SIGN_URL, params={"path": path}, impersonate="chrome", timeout=30)
    s.raise_for_status()
    name = str(meta.get("original") or info["title"] or path.rsplit("/", 1)[-1])
    return {"url": file_url(meta, s.json(), name), "name": name, "page": str(page.url)}


async def file_size(session: aiohttp.ClientSession, url: str, headers: dict) -> int:
    async with session.get(url, headers={**headers, "Range": "bytes=0-0"},
                           timeout=aiohttp.ClientTimeout(total=30)) as r:
        r.raise_for_status()
        rng = r.headers.get("Content-Range", "")
        return int(rng.rsplit("/", 1)[-1]) if "/" in rng else int(r.headers.get("Content-Length") or 0)


class BunkrProvider(BaseProvider):
    """Bunkr file pages: the signed file link the download page builds."""

    @staticmethod
    def can_handle(url: str) -> bool:
        u = urlparse(url)
        return is_bunkr_host(u.hostname or "") and bool(_PAGE_RE.match(u.path))

    @property
    def name(self) -> str:
        return "bunkr"

    async def resolve(self, url: str, **kwargs) -> ResolvedFile:
        info = await asyncio.wait_for(asyncio.to_thread(lookup, url), timeout=90)
        headers = {"User-Agent": BROWSER_USER_AGENT, "Referer": info["page"]}
        async with aiohttp.ClientSession() as session:
            size = await file_size(session, info["url"], headers)
        logger.info("Bunkr resolved: %s -> %s, %d bytes", url[:70], info["name"][:60], size)
        return ResolvedFile(
            direct_url=info["url"],
            filename=sanitize_filename(info["name"]),
            total_size=size,
            supports_range=True,
            headers=headers,
        )
