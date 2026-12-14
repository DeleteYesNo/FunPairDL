from funpairdl.providers.bunkr import BunkrProvider, file_url, is_bunkr_host, parse_file_page
from funpairdl.providers.registry import ProviderRegistry
from funpairdl.utils.url_parser import detect_provider, source_label

PAGE = """<html><head>
<meta property="og:title" content="Mock Clip 01.mp4">
<title>Mock Clip 01.mp4 | Bunkr</title></head><body>
<div data-file-id="90000001"></div>
<a href="https://dl.bunkr.example.cr/file/90000001">Download</a>
<script src="https://s.bunkr.example.ru/api/file/stats/${fileId}"></script>
</body></html>"""


def test_hosts_across_bunkr_domains():
    for host in ("bunkr.cr", "bunkr.si", "www.bunkr.ph", "bunkrr.su", "dl.bunkr.cr"):
        assert is_bunkr_host(host), host
    for host in ("notbunkr.example", "bunkr.cr.example.com", "example.com"):
        assert not is_bunkr_host(host), host


def test_file_pages_route_to_bunkr():
    assert BunkrProvider.can_handle("https://bunkr.cr/f/MockSlug001")
    assert BunkrProvider.can_handle("https://bunkrr.su/v/MockSlug002")
    assert not BunkrProvider.can_handle("https://bunkr.cr/a/MockAlbum")   # album: many files
    assert ProviderRegistry().get_provider("https://bunkr.si/f/MockSlug003").name == "bunkr"
    assert detect_provider("https://bunkr.cr/f/MockSlug001") == "bunkr"
    assert source_label("bunkr", "https://bunkr.cr/f/MockSlug001") == "Bunkr"


def test_file_page_gives_id_download_host_and_title():
    info = parse_file_page(PAGE, "https://bunkr.cr/f/MockSlug001")
    assert info == {"id": "90000001", "dl_host": "dl.bunkr.example.cr", "title": "Mock Clip 01.mp4"}


def test_file_page_without_a_download_link_uses_the_page_host():
    page = '<div data-file-id="90000002"></div>'
    info = parse_file_page(page, "https://bunkr.si/f/MockSlug004")
    assert info["id"] == "90000002" and info["dl_host"] == "dl.bunkr.si"


def test_signed_file_url_carries_name_token_and_expiry():
    meta = {"mediafiles": "https://cdn.example/", "path": "/storage/media/0000-mock.mp4"}
    url = file_url(meta, {"token": "abc123", "ex": 1700000000}, "Mock Clip 01.mp4")
    assert url == ("https://cdn.example/storage/media/0000-mock.mp4"
                   "?n=Mock+Clip+01.mp4&token=abc123&ex=1700000000")
