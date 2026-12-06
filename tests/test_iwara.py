"""Iwara (iwara.tv and iwara.ai): one API for both sites, which answers a
video only when asked as the site it belongs to (X-Site). Synthetic ids; no network."""
import hashlib
import sys
import types

import pytest

from funpairdl.providers import iwara
from funpairdl.providers.iwara import (
    GONE, IwaraProvider, describe_error, format_url, pick_format, site_of, video_id, x_version,
)
from funpairdl.providers.ytdlp_generic import YtdlpGenericProvider
from funpairdl.utils.url_parser import detect_provider

AI = "https://www.iwara.ai/video/AbCdEf123456/some-slug"
TV = "https://www.iwara.tv/video/ZyXwVu987654/other-slug"


def test_routing_takes_both_sites():
    for u in (AI, TV, "https://iwara.ai/video/AbCdEf123456"):
        assert IwaraProvider.can_handle(u)
        assert detect_provider(u) == "iwara"
        assert not YtdlpGenericProvider.can_handle(u)
    assert not IwaraProvider.can_handle("https://notiwara.ai/video/x")


def test_ids_and_sites():
    assert video_id(AI) == "AbCdEf123456"
    assert video_id("https://www.iwara.tv/videos/AbCdEf123456") == "AbCdEf123456"
    assert site_of(AI) == "www.iwara.ai"
    assert site_of(TV) == "www.iwara.tv"


def test_x_version_is_the_players_hash():
    u = "https://filesq.iwara.tv/file/0000-file-id?expires=1700000000000&hash=abc"
    want = hashlib.sha1(b"0000-file-id_1700000000000_" + iwara._SALT.encode()).hexdigest()
    assert x_version(u) == want


def test_source_rendition_wins():
    files = [
        {"name": "preview", "src": {"view": "//a.iwara.tv/p"}},
        {"name": "540", "src": {"download": "//a.iwara.tv/540"}},
        {"name": "Source", "src": {"download": "//a.iwara.tv/src"}},
        {"name": "360", "src": {"download": "//a.iwara.tv/360"}},
    ]
    assert format_url(pick_format(files)) == "https://a.iwara.tv/src"
    assert pick_format(files[:2])["name"] == "540"
    assert pick_format([]) is None


def test_errors_read_as_the_panel_classifies_them():
    assert "not found (404)" in describe_error({"message": "errors.notFound"}).lower()
    assert describe_error({"message": "errors.notFound"}) == GONE
    assert "login" in describe_error({"message": "errors.privateVideo"})


class _Resp:
    def __init__(self, data):
        self._d = data

    def json(self):
        return self._d


@pytest.fixture
def fake_api(monkeypatch):
    calls = []
    home = {"AbCdEf123456": "www.iwara.ai", "ZyXwVu987654": "www.iwara.tv"}
    ids = {"www.iwara.ai": "iwara_ai", "www.iwara.tv": "iwara"}

    def get(url, headers=None, **kw):
        vid = url.rsplit("/", 1)[-1]
        site = (headers or {}).get("X-Site")
        calls.append((vid, site))
        if vid not in home:
            return _Resp({"message": "errors.notFound"})
        if home[vid] != site:
            return _Resp({"message": "errors.differentSite", "siteId": ids[home[vid]]})
        return _Resp({"id": vid, "title": "t", "fileUrl": "https://f/x?expires=1"})

    monkeypatch.setitem(sys.modules, "curl_cffi", types.SimpleNamespace(requests=types.SimpleNamespace(get=get)))
    return calls


def test_a_video_linked_under_the_other_domain_is_found(fake_api):
    # An iwara.ai video posted as an iwara.tv link (and the reverse).
    v = iwara.fetch_video("https://www.iwara.tv/video/AbCdEf123456")
    assert v["fileUrl"] and v["_site"] == "www.iwara.ai"
    assert fake_api == [("AbCdEf123456", "www.iwara.tv"), ("AbCdEf123456", "www.iwara.ai")]
    assert iwara.fetch_video("https://www.iwara.ai/video/ZyXwVu987654")["_site"] == "www.iwara.tv"


def test_a_deleted_video_is_gone(fake_api):
    with pytest.raises(ValueError, match=r"not found \(404\)"):
        iwara.lookup("https://www.iwara.ai/video/Missing00000")
