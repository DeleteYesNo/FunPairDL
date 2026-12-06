"""Which of a post's video links to download.

A post (and its comments) often carries several links to what is one work:
the same file on two hosts (mirror), the same video re-encoded smaller
(re-encode), the same animation with another character or outfit
(variant), and links to something else entirely. Downloading every link
wasted bandwidth and disk and left the user to untick by hand; this module
decides for them:

- mirrors and re-encodes of one video are ONE download — the pick follows
  the user's preference (smallest file that meets the resolution floor, or
  the best quality); the rest become fallback URLs tried only when the
  chosen one fails;
- variants are their own downloads (they land as ``<work> (<tag>).mp4``);
- a name that differs only by a version-ish word ("v2", "final", "(1)") is
  ambiguous — re-encode or variant? — and is returned for the user to
  decide, unless a preference settles it;
- comment links whose name matches no OP video are left alone;
- a link whose probe failed (unsupported site, 404) is never the pick while
  a live link to the same video exists, and a video with no live link at
  all is "dead" — nothing to download, the panel says so.

Everything is name- and probe-driven (filename, size, height, duration);
nothing is downloaded here.
"""
from __future__ import annotations

import re
from dataclasses import dataclass, field
from pathlib import Path

# Words that describe an encode, not the content. Two names that differ
# only in these are the same video twice.
_ENCODE_TOKEN_RE = re.compile(
    r"^(?:\d{3,4}p|[248]k|[248]k\d{2}(?:fps)?|\d{3,4}p\d{2}|uhd|fhd|qhd|hd|sd|h\.?26[45]|x26[45]|hevc|avc|av1|vp9|"
    r"small(?:er)?|(?:un)?compressed|comp|re-?encoded?|reenc|lite|low|mini|tiny|web|rf\d{1,2}|"
    r"\d+(?:\.\d+)?[mg]b|\d{2,3}fps|hq|lq|mq|high|medium|med|original|orig|source|src|"
    r"bitrate|crf\d*|q\d{1,2}|\d{3,4}x\d{3,4}|mp4|mkv|webm|mov|sound|with[-_]?sound)$",
    re.IGNORECASE,
)
# Version-ish words: they tell two files apart but not HOW they differ.
_OPAQUE_TOKEN_RE = re.compile(
    r"^(?:\d{1,2}|v\d+|ver\d*|version\d*|final|fix(?:ed)?|new|old|updated?|upd|alt|"
    r"copy|edit(?:ed)?|re-?up(?:load)?|mirror|alternate|alternative|link|video|file|download|dl)$",
    re.IGNORECASE,
)
# Random ids (a pixeldrain/iwara token in brackets) say nothing either way.
_ID_TOKEN_RE = re.compile(r"^(?=.*\d)[a-z0-9_-]{8,}$", re.IGNORECASE)


def _is_id(t: str) -> bool:
    """A random id ("gu6L8LWb", "a1b2c3d4"), not a word with a digit in it
    ("FortyTwo3D", "Studio2025"): ids are unpronounceable or digit-riddled."""
    if t.isdigit() and len(t) >= 5:
        return True  # a post / file number ("7194008_alternate_334950")
    if not _ID_TOKEN_RE.match(t):
        return False
    letters = re.sub(r"[^a-z]", "", t.lower())
    runs = len(re.findall(r"\d+", t))
    digits = sum(c.isdigit() for c in t)
    if runs >= 2 or not letters:
        return True
    if digits >= 3 and not re.search(r"\d$", t):
        return True  # "abc123de"; a year or number at the end is a word's ("Studio2025")
    return sum(c in "aeiouy" for c in letters) / len(letters) < 0.25
_SITE_PREFIX_RE = re.compile(
    r"^\s*(?:iwara|source(?:\s*video)?|mirror|video|rule34video|pixeldrain|mega)\s*[-—–:]\s*",
    re.IGNORECASE,
)
_RES_IN_NAME_RE = re.compile(r"(?<![a-z0-9])(\d{3,4})p(?![a-z0-9])|(?<![a-z0-9])([248])k(?![a-z0-9])", re.IGNORECASE)

_RES_ORDER = {"best": 10 ** 6, "2160": 2160, "1080": 1080, "720": 720, "480": 480, "360": 360}


@dataclass
class VideoSpec:
    url: str
    name: str = ""
    source: str = "OP"           # "OP" | "comment"
    size: int = 0
    height: int = 0              # best known height (yt-dlp formats) or 0
    duration: float = 0.0
    priority: float = 99.0       # host priority from the panel (lower = better)
    failed: bool = False         # its probe failed: unsupported site, gone
    pack: str = ""               # the folder/list link this file came in ("" = a plain link)
    width: int = 0               # frame size when a probe read it (0 = unknown)
    fmt: str = ""                # filled in: "flat" | "vr" | "passthrough" | "" (unknown)
    crowded: bool = False        # filled in: its length is shared by several scripts' works
    stray: bool = False          # filled in: matches none of the post's works (another work)
    key: str = ""                # filled in: mirror key
    stem: str = ""               # filled in: comparison stem
    tokens: set[str] = field(default_factory=set)


@dataclass
class Prefs:
    pick_mode: str = "smallest"        # "smallest" | "best_quality"
    min_resolution: str = "1080"       # floor; "best" = only the top height qualifies
    encode_vs_variant: str = "ask"     # "ask" | "reencode" | "variant"
    vr_versions: str = "flat"          # one video in 2D and VR: "flat" | "vr" | "all"


_VR_NAME_RE = re.compile(
    r"(?<![a-z0-9])(?:vr|vr180|vr360|sbs|3dh|fisheye\d*|mkx\d+|180x180|lr[-_ ]?180|180[-_ ]?(?:lr|sbs))(?![a-z0-9])",
    re.IGNORECASE)
_PASSTHROUGH_RE = re.compile(r"pass[-_ ]?through", re.IGNORECASE)
FORMAT_LABEL = {"flat": "2D", "vr": "VR", "passthrough": "Passthrough"}


def video_format(width: int, height: int, name: str = "") -> str:
    """How a video is meant to be watched: "flat" (2D), "vr" (180° side by
    side or over-under), "passthrough" (VR with a keyed background for
    mixed reality), "" when nothing tells. The frame decides when known —
    a 2:1 or square frame of VR size; a name only when it is not."""
    name = name or ""
    if width and height:
        r = width / height
        vr = (1.95 <= r <= 2.05 and height >= 1440) or (0.98 <= r <= 1.02 and width >= 2880)
    elif _VR_NAME_RE.search(name) or _PASSTHROUGH_RE.search(name):
        vr = True
    else:
        return ""
    if not vr:
        return "flat"
    return "passthrough" if _PASSTHROUGH_RE.search(name) else "vr"


def _stem_of(spec: VideoSpec) -> str:
    """The name to compare: the probed filename, else the URL's descriptive
    slug (rule34video/iwara), else the URL's last segment."""
    from funpairdl.core.queue_manager import QueueManager
    from funpairdl.core.pair import FileType, PairItem
    name = (spec.name or "").strip()
    bare = Path(name).stem if re.search(r"\.[a-z0-9]{2,4}$", name, re.IGNORECASE) else name
    segs = {x.lower() for x in re.split(r"[/?&=#]", spec.url or "") if x}
    if name and (not _core_tokens(_SITE_PREFIX_RE.sub("", bare)) or bare.lower() in segs):
        name = ""  # the host titled it by its id ("7abcd"): the URL's slug says more
    if name:
        # The probed title/filename keeps its brackets ("(4K/Nude) Work
        # [Auth]"), which is what tells a variant tag from the work's name;
        # a URL slug flattens them ("4k-nude-work-auth").
        ident = name
    else:
        item = PairItem(url=spec.url, filename=QueueManager._guess_filename(spec.url, "video"),
                        file_type=FileType.VIDEO)
        ident = QueueManager._video_identity(item)
    s = Path(ident).stem if re.search(r"\.[a-z0-9]{2,4}$", ident, re.IGNORECASE) else ident
    return _SITE_PREFIX_RE.sub("", s).strip()


# Spellings of one word, folded so "NO WM" and "no watermark" agree.
_SYNONYMS = {"watermark": "wm", "watermarks": "wm", "watermarked": "wm", "watermarkless": "wm"}


_GLUED_ENCODE_RE = re.compile(r"(?<=[a-z])(\d{2,3}fps|\d{3,4}p)(?![a-z0-9])")


# A run of kana/CJK/hangul is one word: a Japanese or Chinese title
# names its work as surely as Latin letters do (it used to read as no words).
_WORD_RE = re.compile(r"[a-z0-9]+|[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\uff66-\uff9f]+")
# Words glued in CamelCase are words ("SongHMVBeatbar" is Song, HMV,
# Beatbar): read as one, the Beatbar render shared no word with the
# plain one and passed for a copy of it. Two lowercase letters before the
# capital, so "VaM" and "McMom" stay whole.
_CAMEL_RE = re.compile(r"(?<=[a-z]{2})(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z]{2,})")


def _tokens(stem: str) -> set[str]:
    low = _GLUED_ENCODE_RE.sub(r" \1", _CAMEL_RE.sub(" ", stem or "").lower())
    return {_SYNONYMS.get(t, t) for t in _WORD_RE.findall(low)}


def _pipe_tail(stem: str) -> set[str]:
    """The words after " | " in a host's page title ("<Work> | Beach Day
    Special", "<Song> | <Game> HMV"): the uploader's subtitle, not a
    render's name."""
    parts = re.split(r"\s+[|\uff5c]\s+", stem or "", maxsplit=1)
    return _tokens(parts[1]) if len(parts) == 2 else set()


_SEQUEL_RE = re.compile(r"^(?:part|pt|ep|episode|vol|chapter|ch|scene)\d+$")


def _sequel_marks(tokens: set[str]) -> set[str]:
    """"part2", "ep3": what tells a sequel from its first part. (Bare
    numbers are no sign: hosts append "(1)" and post ids to titles.)"""
    return {t for t in tokens if _SEQUEL_RE.match(t)}


def _script_stem(name: str) -> str:
    return re.sub(r"(\.[A-Za-z]+)?\.funscript$", "", name or "", flags=re.IGNORECASE)


# A release year ("Work 2020") dates a work; one host keeps it, the next drops it.
_YEAR_RE = re.compile(r"^(?:19|20)\d\d$")
_BRACKET_RE = re.compile(r"[\[\(【][^\]\)】]*[\]\)】]")


def _words(tokens: set[str]) -> frozenset[str]:
    """Tokens that are words: encode, version and id tokens and years dropped."""
    return frozenset(t for t in tokens
                     if not _ENCODE_TOKEN_RE.match(t) and not _OPAQUE_TOKEN_RE.match(t)
                     and not _is_id(t) and not _YEAR_RE.match(t))


def _core_tokens(stem: str) -> frozenset[str]:
    """The words that name the work: bracketed tags (an outfit, an id), encode
    words and version words dropped. "Work Title (nude) [1080p] v2" and
    "Work Title" agree on {"work", "title"}."""
    return _words(_tokens(_BOORU_HOST_RE.sub(" ", _BRACKET_RE.sub(" ", stem or ""))))


# A booru's host in a file name ("<tags> - R-34.XYZ.mp4", the probe's
# "r-34.xyz 754950") names no work: two clips of one site shared "r xyz"
# and a request filler's folder file took the post's own r-34.xyz link,
# which then got that file's script.
_BOORU_HOST_RE = re.compile(r"(?<![a-z0-9])(?:r-?34|rule-?34)\.(?:xyz|xxx)(?![a-z0-9])", re.IGNORECASE)


_SQUARE_RE = re.compile(r"[\[【]([^\]】]*)[\]】]")
# Genre/format tags that sit in square brackets but name no creator.
_TAG_WORDS = frozenset({"hmv", "pmv", "sfm", "vr", "3d", "2d", "sound", "audio", "voice",
                        "remake", "free", "full", "ai", "loop", "joi", "cei", "fap", "hero",
                        "fh", "multi", "axis", "script", "funscript", "no", "wm", "eng", "sub",
                        "subs", "uncensored", "censored"})


def _creators(stem: str) -> frozenset[str]:
    """Who made it: the words in a name's square brackets ("[AB12] Work",
    "Work [FortyTwo3D]") that are not format tags or encode words."""
    out = set()
    for inner in _SQUARE_RE.findall(stem or ""):
        for t in _tokens(inner):
            if (t in _TAG_WORDS or _ENCODE_TOKEN_RE.match(t) or _OPAQUE_TOKEN_RE.match(t)
                    or _is_id(t)):
                continue
            out.add(t)
    return frozenset(out)


def _pack_key(v: "VideoSpec", core: frozenset[str]) -> str:
    """One pack file's work: its name's core words, its creators, its
    numbers and parenthesised tags — so "Work (1-3) uncompressed.mp4" and
    "Work (1-3).mp4" are one video, while "[AB12] Heroine Nova" and
    "[FortyTwo3D] Heroine Nova", "Diary 01" and "Diary 02", "Work (nude)" and
    "Work (stockings)" are not."""
    nums = {t for t in v.tokens if re.fullmatch(r"\d{1,3}", t)}
    tags = {t for inner in _PAREN_RE.findall(v.stem or "") for t in _tokens(inner)
            if not _ENCODE_TOKEN_RE.match(t) and not _is_id(t)}
    return "pack:" + " ".join(sorted(set(core) | _creators(v.stem) | nums | tags))


def _pack_anchor(v: "VideoSpec", anchors: list["VideoSpec"], cores: dict) -> "VideoSpec | None":
    """The pack file a plain link is another copy of: their core names
    contain one another (2+ shared words) and their creators don't
    conflict; the anchor whose creator the link names wins, then the
    closest name. None when nothing fits or two fit equally."""
    vcr = _creators(v.stem)
    best: list[tuple[float, VideoSpec]] = []
    for a in anchors:
        ac, vc, acr = cores[a.url], cores[v.url], _creators(a.stem)
        if len(ac) < 2 or len(vc) < 2:
            # A title that is nearly all bracket ("【Maker MMD R18】Wife")
            # leaves one core word: the whole names decide.
            ac, vc = _words(a.tokens), _words(v.tokens)
        shared = ac & vc
        # Two shared words — or one long kana/CJK run, which names a work
        # as surely ("<Japanese title>.mp4" beside its iwara page).
        if (not ac or not vc or not (ac <= vc or vc <= ac)
                or (len(shared) < 2 and not any(len(t) >= 4 and not t.isascii() for t in shared))):
            continue
        if _sequel_marks(a.tokens) != _sequel_marks(v.tokens):
            continue  # part 1's page is no copy of the part2 file
        if acr and vcr and not (acr & vcr):
            continue  # "[AB12] Heroine Nova" is not "[FortyTwo3D] Heroine Nova"
        # The link names the anchor's creator (or the anchor, a slug with
        # no brackets, carries the link's): that settles a tie.
        named = (acr and acr <= v.tokens) or (vcr and vcr <= a.tokens)
        score = len(ac & vc) / len(ac | vc) + (1.0 if named else 0.0)
        best.append((score, a))
    if not best:
        return None
    best.sort(key=lambda x: -x[0])
    if len(best) > 1 and abs(best[0][0] - best[1][0]) < 1e-9 and best[0][1].key != best[1][1].key:
        return None
    return best[0][1]


def _height_from_name(stem: str) -> int:
    m = _RES_IN_NAME_RE.search(stem or "")
    if not m:
        return 0
    if m.group(1):
        return int(m.group(1))
    return {"2": 1440, "4": 2160, "8": 4320}.get(m.group(2), 0)


def _duration_differs(a: float, b: float) -> bool:
    if not a or not b:
        return False
    return abs(a - b) > max(3.0, 0.02 * max(a, b))


def _one_sided(a_only: set[str], b_only: set[str], title_words: frozenset[str]) -> set[str]:
    """The words that set two names apart. A slug's author digits are no
    difference ("studio3" beside "studio"); a word only ONE name adds is none
    either when the post's title has it ("(Winterfall)", "Progress") — the
    host copied the title. Words both sides add (Aria / Seed) stay."""
    a_only, b_only = set(a_only), set(b_only)
    # A lone letter glued to a name ("<name>h") is noise unless the other
    # side answers with one ("Work A" / "Work B").
    one_a = {t for t in a_only if len(t) == 1 and t.isascii() and t.isalpha()}
    one_b = {t for t in b_only if len(t) == 1 and t.isascii() and t.isalpha()}
    if not one_a or not one_b:
        a_only -= one_a
        b_only -= one_b
    for t in list(a_only):
        for u in list(b_only):
            if t != u and (t.rstrip("0123456789") == u or u.rstrip("0123456789") == t):
                a_only.discard(t)
                b_only.discard(u)
    if not a_only or not b_only:
        a_only -= title_words
        b_only -= title_words
    return a_only | b_only


def _classify(spec: VideoSpec, ref: VideoSpec,
              credits: frozenset[str] = frozenset(),
              title_words: frozenset[str] = frozenset()) -> tuple[str, frozenset[str], str]:
    """(kind, cluster key, tag) of `spec` relative to `ref`:
    kind = "mirror" | "reencode" | "ambiguous" | "variant".
    `credits` are the post's creator words: a host title that adds
    "[Creator]" to the file's name is the same video, not a variant."""
    from funpairdl.core.queue_manager import QueueManager
    if spec.fmt and ref.fmt and spec.fmt != ref.fmt:
        # The same video rendered for another way of watching: its own
        # download, kept or left per the vr_versions setting.
        return "variant", frozenset({"__fmt__", spec.fmt}), FORMAT_LABEL[spec.fmt]
    if _duration_differs(spec.duration, ref.duration):
        tag = QueueManager._variant_tag(spec.stem + ".mp4", ref.stem + ".mp4") or f"{int(round(spec.duration))}s"
        return "variant", frozenset({"__dur__", str(int(round(spec.duration)))}), tag
    if (spec.duration >= 20 and ref.duration >= 20 and abs(spec.duration - ref.duration) <= 0.5
            and not (spec.crowded or ref.crowded)
            and _sequel_marks(spec.tokens) == _sequel_marks(ref.tokens)):
        # All the names' words, bracketed ones too: a slug keeps a
        # "[Studio] … (Full)" name's words unbracketed.
        word = lambda t: not (_ENCODE_TOKEN_RE.match(t) or _OPAQUE_TOKEN_RE.match(t) or _is_id(t))  # noqa: E731
        a, b = {t for t in spec.tokens if word(t)}, {t for t in ref.tokens if word(t)}
        if a | b and len(a & b) / len(a | b) < 0.34:
            # One exact length under two unrelated host titles ("Booru - If
            # it exists…" / "Clip (Sound) Booru Video #…"): one video.
            # (Character alts share most of their name and stay variants.)
            return "mirror", frozenset(), ""
    keep = lambda t: not _is_id(t) and t not in credits and not _ENCODE_TOKEN_RE.match(t)  # noqa: E731
    a_only = {t for t in spec.tokens - ref.tokens if keep(t)}
    b_only = {t for t in ref.tokens - spec.tokens if keep(t)}
    for x, y, st in ((a_only, b_only, spec.stem), (b_only, a_only, ref.stem)):
        tail = _pipe_tail(st)
        if x and not y and len(tail) >= 2 and x <= tail:
            # "<Work> | Beach Day Special" beside "<Work>.mp4": a reply's
            # "alternate source" downloaded twice, as a variant.
            x.clear()
    diff = _one_sided(a_only, b_only, title_words)
    if any(re.fullmatch(r"c?rf\d*", t) for t in diff):
        # HandBrake's "-P4-RF35": the preset number rides with the quality.
        diff = {t for t in diff if not re.fullmatch(r"p\d", t)}
    if not diff:
        return "mirror", frozenset(), ""
    variant = {t for t in diff if not _ENCODE_TOKEN_RE.match(t) and not _OPAQUE_TOKEN_RE.match(t)}
    if variant:
        tag = QueueManager._variant_tag(spec.stem + ".mp4", ref.stem + ".mp4")
        if not tag:
            tag = " ".join(sorted(t for t in (spec.tokens - ref.tokens) if t in variant)) or " ".join(sorted(variant))
        return "variant", frozenset(sorted(variant)), tag
    if all(_ENCODE_TOKEN_RE.match(t) for t in diff):
        return "reencode", frozenset(), ""
    tag = QueueManager._variant_tag(spec.stem + ".mp4", ref.stem + ".mp4") or " ".join(sorted(diff))
    return "ambiguous", frozenset(), tag


_PAREN_RE = re.compile(r"[\(（]([^\)）]*)[\)）]")


def _paren_diff(spec: VideoSpec, ref: VideoSpec, credits: frozenset[str] = frozenset(),
                title_words: frozenset[str] = frozenset()) -> set[str]:
    """Words of a parenthesised tag ("(nude)", "(Pip alt)") one name has
    and the other lacks entirely."""
    tags = lambda st: {t for inner in _PAREN_RE.findall(st or "") for t in _tokens(inner)}  # noqa: E731
    keep = lambda t: (t not in credits and not _ENCODE_TOKEN_RE.match(t)  # noqa: E731
                      and not _OPAQUE_TOKEN_RE.match(t) and not _is_id(t))
    return _one_sided({t for t in tags(spec.stem) - ref.tokens if keep(t)},
                      {t for t in tags(ref.stem) - spec.tokens if keep(t)}, title_words)


def _classify_in_pack(spec: VideoSpec, ref: VideoSpec,
                      credits: frozenset[str] = frozenset(),
                      title_words: frozenset[str] = frozenset()) -> tuple[str, frozenset[str], str]:
    """A plain link matched to a pack file is another copy of it — hosts
    retitle freely ("[Studio][4K] Work Full Animation" for "[Studio] Work.mp4")
    — unless its length differs or a parenthesised tag sets it apart
    ("Work (nude)")."""
    from funpairdl.core.queue_manager import QueueManager
    if _duration_differs(spec.duration, ref.duration) or (spec.fmt and ref.fmt and spec.fmt != ref.fmt):
        return _classify(spec, ref, credits, title_words)
    # A tag the other name carries anywhere is no difference: a slug
    # ("work-ember-alt-scene-3.mp4") keeps the words, not the brackets.
    diff = _paren_diff(spec, ref, credits, title_words)
    if diff:
        tag = QueueManager._variant_tag(spec.stem + ".mp4", ref.stem + ".mp4") or " ".join(sorted(diff))
        return "variant", frozenset(sorted(diff)), tag
    return "mirror", frozenset(), ""


def _qualifies(spec: VideoSpec, floor: str, top_height: int) -> bool:
    h = spec.height or _height_from_name(spec.stem)
    if floor == "best":
        return not h or not top_height or h >= top_height
    need = _RES_ORDER.get(str(floor), 0)
    return not h or h >= need


def _order(cands: list[VideoSpec], prefs: Prefs, pending: set[str] | None = None,
           script_lens: tuple[float, ...] = (),
           title_core: frozenset[str] = frozenset()) -> list[VideoSpec]:
    """Best pick first. A dead link (failed probe) is never the pick while a
    live one exists; an unanswered ambiguity (`pending`) is never the pick —
    it rides last as a fallback until the user says what it is. A copy of
    the script's exact length goes before one a few seconds off (a trimmed
    re-upload plays the script out of sync). A link named with every word
    of the post's title goes before one that is not: one length under
    other names may be another character's render, not a copy."""
    pending = pending or set()

    def fits(s: VideoSpec) -> bool:
        return any(abs(s.duration - sl) <= 1.0 for sl in script_lens)
    sync = {id(s): 0 for s in cands}
    if any(s.duration and fits(s) for s in cands):
        for s in cands:
            if s.duration and not fits(s):
                sync[id(s)] = 2
            elif not s.duration:
                # Unknown length is a guess beside a link known to fit: a
                # reply's folder file "(Maker) Work.mp4" turned out to be
                # the three scenes back to back.
                sync[id(s)] = 1
    heights = [s.height or _height_from_name(s.stem) for s in cands]
    top = max(heights) if heights else 0

    def h_of(s: VideoSpec) -> int:
        return s.height or _height_from_name(s.stem)

    def unnamed(s: VideoSpec) -> int:
        return 0 if not title_core or title_core <= s.tokens else 1

    if prefs.pick_mode == "best_quality":
        def k(s: VideoSpec):
            return (1 if s.failed else 0, 1 if s.url in pending else 0, sync[id(s)],
                    0 if _qualifies(s, prefs.min_resolution, top) else 1, unnamed(s),
                    -h_of(s), -(s.size or 0), 0 if s.source == "OP" else 1, s.priority)
    else:
        def k(s: VideoSpec):
            return (1 if s.failed else 0, 1 if s.url in pending else 0, sync[id(s)],
                    0 if _qualifies(s, prefs.min_resolution, top) else 1, unnamed(s),
                    0 if s.size else 1, s.size or 0, 0 if s.source == "OP" else 1, s.priority)
    return sorted(cands, key=k)


def plan_videos(videos: list[VideoSpec], prefs: Prefs | None = None,
                decisions: dict[str, str] | None = None,
                credits: list[str] | None = None,
                title: str = "", scripts: list[dict] | None = None) -> dict:
    """Group a post's video links and pick what to download.

    Returns::

        {"groups": [{"key", "kind": "primary"|"variant"|"unrelated", "tag",
                     "chosen": url, "alternates": [url], "members": {url: role},
                     "reason": str}],
         "ambiguous": [{"url", "ref", "tag", "default": "reencode"}],
         "roles": {url: "chosen"|"alternate"|"variant"|"ambiguous"|"unrelated"|"dead"}}

    `decisions` = {url: "reencode" | "variant"} answers a previous call's
    ambiguities. With ``encode_vs_variant`` set, they are answered that way.
    `credits` = the post's creator names (the title's "[Creator]" prefix, the
    OP): words a host adds to a title that don't make another video.
    A video whose every link failed its probe is "dead": its group has no
    chosen link and every member's role is "dead".
    """
    from funpairdl.core.queue_manager import QueueManager
    prefs = prefs or Prefs()
    decisions = decisions or {}
    credit_words = frozenset(t for c in (credits or []) for t in _tokens(c) if len(t) >= 3)
    title_words = frozenset(t for t in _tokens(title or "") if len(t) >= 2 and not _ENCODE_TOKEN_RE.match(t))
    for v in videos:
        v.stem = _stem_of(v)
        v.tokens = _tokens(v.stem)
        v.fmt = video_format(v.width, v.height, v.name or v.stem)

    # OP links name the post's work(s); a comment link belongs to the work
    # whose name its own name contains ("Work Title Mockgan" -> "Work Title").
    cores = {v.url: _core_tokens(v.stem) for v in videos}
    own_cores = dict(cores)  # before aliasing folds "Heroine Nova" into every "... Heroine Nova"
    raw_cores: list[frozenset[str]] = []
    for v in videos:
        if v.source == "OP" and cores[v.url] not in raw_cores:
            raw_cores.append(cores[v.url])
    if not raw_cores:  # comment-only post: each distinct name is a work
        for v in videos:
            if cores[v.url] not in raw_cores:
                raw_cores.append(cores[v.url])
    # A core that contains another (2+ words) names the same work with a
    # word more — a slug keeps the "[HMV]" tag a title drops. Fold it in.
    op_cores: list[frozenset[str]] = []
    alias: dict[frozenset[str], frozenset[str]] = {}
    for core in sorted(raw_cores, key=len):
        base = next((k for k in op_cores if len(k) >= 2 and k <= core), None)
        if base is not None:
            alias[core] = base
        else:
            op_cores.append(core)
    for u, core in cores.items():
        cores[u] = alias.get(core, core)

    # A numbered series ("Diary 01" … "04") is several works that share
    # a name: when the OP links under one core carry different numbers, the
    # number is part of the key. A lone number ("Work" vs "Work 2") stays an
    # open question below.
    def _num_sig(v: VideoSpec) -> str:
        return " ".join(sorted(t for t in v.tokens if re.fullmatch(r"\d{1,2}", t)))

    series: set[frozenset[str]] = set()
    for core in op_cores:
        sigs = {_num_sig(v) for v in videos if v.source == "OP" and cores[v.url] == core}
        if not any(v.source == "OP" for v in videos):
            sigs = {_num_sig(v) for v in videos if cores[v.url] == core}
        if len(sigs - {""}) >= 2:
            series.add(core)

    def _key_of(v: VideoSpec) -> str:
        core = cores[v.url]
        if core in op_cores:
            key = " ".join(sorted(core))
        else:
            fits = [k for k in op_cores if k and k <= core]
            if not fits:
                # Or the other way round: "Garden Party [Artist]" under
                # "Stream-Vid: Garden Party" (half the OP's words at least).
                fits = [k for k in op_cores if len(core) >= 2 and core <= k and 2 * len(core) >= len(k)]
            if not fits:
                return "?" + " ".join(sorted(core))
            core = max(fits, key=len)
            key = " ".join(sorted(core))
        if core in series and _num_sig(v):
            key += " #" + _num_sig(v)
        return key

    for v in videos:
        v.key = _key_of(v)
    # Scripts that name their videos by post number (a collection of 182
    # clips, "2054889.funscript" each) say which link is which video: the
    # number is the key, whatever the hosts' tag-list titles share. (Read by
    # name and length, clips of a few seconds folded together — 72 were
    # taken for copies of others and never downloaded.)
    early_named = _script_named_ids(videos, scripts or [])
    if len(set(early_named.values())) >= 2:
        for v in videos:
            if v.url in early_named:
                v.key += " #id:" + early_named[v.url]

    # A pack (folder/list) holds the post's files by their real names: each
    # distinct file is its own video, and a plain link is another copy of
    # the pack file it names. Name cores alone merged a scripter's
    # collection of eleven "Heroine Nova" animations by eleven creators into
    # one work.
    anchors = [v for v in videos if v.pack]
    for a in anchors:
        a.key = _pack_key(a, own_cores[a.url])
    # Files of one folder named alike but for a number — a booru's post ids
    # ("<Artist>-1203344_loop", "<Artist>-1209955_loop") — are that many
    # videos: the number is their name. (Read as ids, six loops of one
    # length passed for copies of a seventh and were never downloaded.)
    alike: dict[tuple[str, str], list[VideoSpec]] = {}
    for a in anchors:
        alike.setdefault((a.pack, a.key), []).append(a)
    for group in alike.values():
        nums = [frozenset(t for t in a.tokens if t.isdigit() and len(t) >= 4) for a in group]
        if len(group) >= 2 and all(nums) and len(set(nums)) == len(nums):
            for a, n in zip(group, nums):
                a.key += " #" + " #".join(sorted(n))
    for v in videos:
        if not v.pack and anchors:
            # A link whose site id is the "[<id>]" of a pack file's name is
            # that file's other copy, whatever the host titles it ("<Dancer>"
            # on iwara beside "Iwara - <Song> <Dancer> [<id>] [Source].mp4").
            vid = set(_SITE_ID_RE.findall(v.url or ""))
            a = next((x for x in anchors if vid & set(_BRACKET_ID_RE.findall(x.name or ""))), None) if vid else None
            a = a or _pack_anchor(v, anchors, own_cores)
            if a is not None:
                v.key = a.key

    # Two links of one exact length (a minute or more, within half a
    # second) are one video, whatever the hosts call them.
    by_len: dict[str, float] = {}
    for v in videos:
        if v.duration and v.duration >= 60 and not v.failed:
            by_len.setdefault(v.key, v.duration)
    _mark_crowded_and_strays(videos, scripts or [], title)
    for k in [k for k in by_len if any(v.key == k and v.crowded for v in videos)]:
        by_len.pop(k)  # renders of several characters share one length
    marks = {}
    for v in videos:
        if v.key in by_len and v.key not in marks:
            marks[v.key] = _sequel_marks(v.tokens)

    def _same_len(a: float, b: float) -> bool:
        # A host that rounds to whole seconds (iwara, MEGA) is a second off.
        tol = 1.0 if float(a).is_integer() or float(b).is_integer() else 0.5
        return abs(a - b) <= tol
    named = _script_named_ids(videos, scripts or [])
    # Scripts naming two or more videos by site id are the scripts of
    # those videos (a reply resyncing the post's scripts to two other
    # renders of one motion): a named video then joins only a link named
    # by the same id, never an unnamed link of its length — it is not a
    # mirror of the post's own render.
    several_named = len(set(named.values())) >= 2

    def _named_apart(k1: str, k2: str) -> bool:
        n1 = {named[v.url] for v in videos if v.key == k1 and v.url in named}
        n2 = {named[v.url] for v in videos if v.key == k2 and v.url in named}
        if n1 and n2 and not (n1 & n2):
            # Each is the video of its own script set (the scripts carry
            # each one's site id): two dances to one song, a second apart,
            # not one video on two hosts.
            return True
        return several_named and n1 != n2

    def _stray_key(k: str) -> bool:
        live = [v for v in videos if v.key == k and not v.failed]
        return bool(live) and all(v.stray for v in live)

    for k1 in list(by_len):
        for k2 in list(by_len):
            if k1 < k2 and k1 in by_len and k2 in by_len and _same_len(by_len[k1], by_len[k2]):
                if k1.startswith("pack:") and k2.startswith("pack:") and not _same_pack_twins(k1, k2):
                    continue  # two files in packs are two videos
                if marks.get(k1, set()) != marks.get(k2, set()):
                    continue  # "part2" is the sequel, not a copy (a series keeps one length)
                if _named_apart(k1, k2):
                    continue
                if _stray_key(k1) != _stray_key(k2):
                    continue  # an archive's other work is no copy of the post's video
                keep, drop = (k2, k1) if k2.startswith("pack:") else (k1, k2)
                for v in videos:
                    if v.key == drop:
                        v.key = keep
                by_len.pop(drop, None)

    # A post of comment links only: each of them names a work.
    # One script length and several links of it — the post's own links
    # under unrelated names ("<name>h.mp4" in a folder, "Lynae" on a
    # host that rounds the length), or a reply's two copies — are one
    # video's links; the names still decide mirror or variant below.
    # Pack files stay apart (a folder's files are its works), and so do
    # sequels and renders.
    s_lens = [float(s.get("duration") or 0) for s in (scripts or []) if float(s.get("duration") or 0) > 0]
    if s_lens:
        rep: dict[str, VideoSpec] = {}
        for v in videos:
            if v.duration and not v.failed and not v.crowded and v.key not in rep:
                rep[v.key] = v
        for sl in sorted(set(round(x, 1) for x in s_lens)):
            ks = [k for k, v in rep.items() if not _duration_differs(v.duration, sl)]
            packs = [k for k in ks if k.startswith("pack:")]
            if len(packs) > 1:
                # A folder's files are its works; a link of this length
                # joins the one file of its frame shape (a portrait 1080p
                # copy of the portrait 4K render), else stays apart.
                for k in [k for k in ks if not k.startswith("pack:")]:
                    ar = _aspect(rep[k])
                    same = [p for p in packs if ar and _aspect(rep[p]) and abs(_aspect(rep[p]) - ar) <= 0.02 * ar]
                    if len(same) == 1 and _sequel_marks(rep[k].tokens) == _sequel_marks(rep[same[0]].tokens):
                        for v in videos:
                            if v.key == k:
                                v.key = same[0]
                        rep.pop(k, None)
                continue
            target = packs[0] if packs else next((k for k in ks if any(
                v.key == k and v.source == "OP" for v in videos)), ks[0] if ks else None)
            if target is None:
                continue
            for k in ks:
                if k == target:
                    continue
                if (_sequel_marks(rep[k].tokens) != _sequel_marks(rep[target].tokens)
                        or (rep[k].fmt and rep[target].fmt and rep[k].fmt != rep[target].fmt)
                        or _named_apart(k, target)):
                    continue
                for v in videos:
                    if v.key == k:
                        v.key = target
                rep.pop(k, None)

    op_keys = [v.key for v in videos if v.source == "OP"] or [v.key for v in videos]
    by_key: dict[str, list[VideoSpec]] = {}
    for v in videos:
        by_key.setdefault(v.key, []).append(v)

    # The post's scripts name its works and give their lengths. A comment
    # link is the video of a script no live OP link covers — the post's
    # own links died, or a script's video was never linked — when it is
    # named like that script (or the post) or runs its length: the rescue
    # a later reply brings (a mirror for a dead video, the handjob clip of
    # a three-video post).
    script_list = [(_script_stem(str(s.get("name") or "")), float(s.get("duration") or 0))
                   for s in (scripts or [])]
    work_cores = [c for c in (_core_tokens(n) for n, _ in script_list) if len(c) >= 2]
    tc = _core_tokens(_SITE_PREFIX_RE.sub("", title or ""))
    if len(tc) >= 2:
        work_cores.append(tc)
    live_op = [v for v in videos if v.source == "OP" and not v.failed]
    op_lens_known = all(v.duration for v in live_op)

    def _uncovered(length: float) -> bool:
        return op_lens_known and not any(not _duration_differs(v.duration, length) for v in live_op)

    def _post_work(members: list[VideoSpec]) -> bool:
        for m in (m for m in members if not m.failed):
            if m.url in named:
                return True  # a script of the post carries its site id
            c = _core_tokens(m.stem)
            # "<OP work> part2" by a reply: the next part, played with the
            # post's script — a variant of the work, not someone else's.
            if any(k and len(k) + len(c - k) >= 2 and k <= c and _sequel_marks(c - k) for k in op_cores):
                return True
            if not live_op and len(c) >= 2 and any(w <= c or c <= w for w in work_cores):
                return True
            if m.duration and any(sl and not _duration_differs(m.duration, sl) and _uncovered(sl)
                                  for _n, sl in script_list):
                return True
        return False

    groups: list[dict] = []
    ambiguous: list[dict] = []
    roles: dict[str, str] = {}

    for key, members in by_key.items():
        related = (not op_keys) or (key in op_keys) or _post_work(members)
        if all(m.stray for m in members if not m.failed) and any(not m.failed for m in members):
            related = False  # another work: a folder's other files, a character no script names
        if not related:
            for v in members:
                roles[v.url] = "unrelated"
            groups.append({"key": key, "kind": "unrelated", "tag": "", "chosen": "",
                           "alternates": [], "members": {v.url: "unrelated" for v in members},
                           "reason": "留言的影片與帖子的作品名稱對不上"})
            continue
        # Reference: the live OP link with the shortest name (fewest qualifiers);
        # in a pack's group, the pack file.
        live = [v for v in members if not v.failed] or members
        in_pack = key.startswith("pack:")
        fmt_rank = _FORMAT_ORDER.get(prefs.vr_versions, _FORMAT_ORDER["flat"])
        # The render the setting prefers is the work's own; then the pack
        # file (in a pack's group) or an OP link; then one that carries
        # every word of the post's title (a scripter's post links each
        # character render of one animation — Cissia, Sunna, Trigger — and
        # the plainest name, "Trigger [Studio] 4K", was taken for the
        # Cissia post's video); then the plainest name.
        ref = min(live, key=lambda v: (
            fmt_rank.index(v.fmt or "flat"),
            0 if ((v.pack if in_pack else v.source == "OP") or
                  not any((o.pack if in_pack else o.source == "OP") for o in live)) else 1,
            0 if tc and tc <= v.tokens else 1, len(v.tokens), v.priority))
        # A reference of unknown length (a folder file, a host that gives
        # none) can't vouch that links of DIFFERENT lengths are all copies
        # of it: the one named most like it stands for its length, and a
        # link of another length is another video ("<Work> Cowgirl" 33 s,
        # "<Work> Doggy" 30 s beside "(<Creator>) <Work>.mp4").
        len_ref = None
        if not ref.duration:
            known = [m for m in live if m is not ref and m.duration]
            if len(known) >= 2:
                def _likeness(m: VideoSpec) -> float:
                    u = m.tokens | ref.tokens
                    return len(m.tokens & ref.tokens) / len(u) if u else 0.0
                len_ref = max(known, key=lambda m: (_likeness(m), m.source == "OP", -len(m.tokens)))
        clusters: dict[frozenset, dict] = {}
        for v in members:
            if v is ref:
                kind, ckey, tag = "mirror", frozenset(), ""
            elif key.startswith("pack:") and not (v.pack and ref.pack):
                # A host retitles a folder file freely; two files of the
                # folder carry their real names, which decide.
                kind, ckey, tag = _classify_in_pack(v, ref, credit_words, title_words)
            else:
                kind, ckey, tag = _classify(v, ref, credit_words, title_words)
            if (len_ref is not None and v is not len_ref and kind in ("mirror", "reencode")
                    and not ckey and v.duration and _duration_differs(v.duration, len_ref.duration)):
                kind, ckey, tag = _classify(v, len_ref, credit_words, title_words)
            if (kind == "variant" and v.failed and not ref.failed and "__dur__" not in ckey
                    and not _paren_diff(v, ref, credit_words, title_words)):
                # A dead link titled a little differently ("Stream-Vid: Work"
                # beside the live "Work [Artist]") is a dead copy, not a lost
                # version — only a bracketed tag or another length says so.
                kind, ckey, tag = "reencode", frozenset(), ""
            if kind == "ambiguous" and (v.failed or ref.failed):
                # Nothing to ask about a link that can't be downloaded: it
                # only ever serves as a fallback.
                kind, ckey = "reencode", frozenset()
            if kind == "ambiguous":
                choice = decisions.get(v.url) or (
                    prefs.encode_vs_variant if prefs.encode_vs_variant in ("reencode", "variant") else "")
                if choice == "variant":
                    kind, ckey = "variant", frozenset({"__ask__", v.url})
                elif choice == "reencode":
                    kind, ckey = "reencode", frozenset()
                else:
                    ambiguous.append({"url": v.url, "ref": ref.url, "tag": tag, "default": "reencode"})
                    kind, ckey = "reencode", frozenset()
                    roles[v.url] = "ambiguous"
            c = clusters.setdefault(ckey, {"members": [], "tag": tag, "kinds": {}})
            c["members"].append(v)
            c["kinds"][v.url] = kind
            if tag and not c["tag"]:
                c["tag"] = tag

        for ckey, c in clusters.items():
            ordered = _order(c["members"], prefs,
                             {u for u, r in roles.items() if r == "ambiguous"},
                             tuple(float(s.get("duration") or 0) for s in (scripts or []) if s.get("duration")),
                             tc if any(tc <= m.tokens for m in c["members"]) else frozenset())
            chosen, rest = ordered[0], ordered[1:]
            is_primary = ckey == frozenset()
            if chosen.failed:
                # The best link is dead only when every link is.
                for v in c["members"]:
                    roles[v.url] = "dead"
                groups.append({
                    "key": key, "kind": "primary" if is_primary else "variant",
                    "tag": "" if is_primary else c["tag"], "dead": True,
                    "chosen": "", "alternates": [],
                    "members": {v.url: "dead" for v in c["members"]},
                    "reason": "所有連結都無法下載",
                })
                continue
            member_roles = {}
            for v in c["members"]:
                if v is chosen:
                    member_roles[v.url] = "chosen"
                else:
                    member_roles[v.url] = c["kinds"].get(v.url, "mirror")
                    if member_roles[v.url] == "variant":
                        member_roles[v.url] = "mirror"  # a mirror of this variant
            for v in c["members"]:
                if roles.get(v.url) == "ambiguous":
                    continue
                if v is chosen:
                    roles[v.url] = "chosen" if is_primary else "variant"
                else:
                    roles[v.url] = "alternate"
            if is_primary:
                reason = _pick_reason(chosen, rest, prefs)
            else:
                reason = f"同一作品的變體 ({c['tag']})" if c["tag"] else "同一作品的變體"
            groups.append({
                "key": key, "kind": "primary" if is_primary else "variant",
                "tag": "" if is_primary else c["tag"],
                "chosen": chosen.url, "alternates": [v.url for v in rest],
                "members": member_roles, "reason": reason,
            })

    _merge_same_bytes(groups, roles, {v.url: v for v in videos})
    _apply_format_pref(groups, roles, {v.url: v for v in videos}, cores, prefs, scripts)
    return {"groups": groups, "ambiguous": ambiguous, "roles": roles}


def _merge_same_bytes(groups: list[dict], roles: dict, specs: dict) -> None:
    """Two groups whose chosen links have one exact byte count (a megabyte
    or more) chose one file uploaded twice: a reply's re-upload under the
    uploader's name ("Evooo" beside the OP's file), or a folder file and its
    copy on a video site. The later group's links become alternates of the
    earlier (a primary wins over a variant) — planned apart, the video was
    downloaded twice and the copy left alone in a folder of its own."""
    first: dict[int, dict] = {}
    for g in list(groups):
        spec = specs.get(g.get("chosen") or "")
        if g.get("dead") or not spec or spec.failed or not spec.size or spec.size < 1_000_000:
            continue
        keep = first.setdefault(spec.size, g)
        if keep is g:
            continue
        if keep["kind"] != "primary" and g["kind"] == "primary":
            keep, g = g, keep
            first[spec.size] = keep
        moved = [g["chosen"]] + list(g["alternates"])
        keep["alternates"] = list(keep["alternates"]) + moved
        for u in moved:
            keep["members"][u] = "mirror"
            if roles.get(u) != "ambiguous":
                roles[u] = "alternate"
        groups.remove(g)


_FORMAT_ORDER = {"flat": ("flat", "vr", "passthrough"), "vr": ("vr", "passthrough", "flat")}


def _apply_format_pref(groups: list[dict], roles: dict, specs: dict, cores: dict, prefs: Prefs,
                       scripts: list[dict] | None = None) -> None:
    """One video offered as 2D and as VR (and passthrough) — the same work,
    the same length — keeps one way of watching: the 2D render by default,
    the VR one, or all of them (``vr_versions``). The others become role
    "format": left out, a click away."""
    order = _FORMAT_ORDER.get(prefs.vr_versions) or _FORMAT_ORDER["flat"]
    keep_all = prefs.vr_versions not in _FORMAT_ORDER
    live = [g for g in groups if g.get("chosen") and g["kind"] in ("primary", "variant")]
    fmt = {id(g): specs[g["chosen"]].fmt or "flat" for g in live}
    if len({fmt[id(g)] for g in live}) < 2:
        return

    s_lens = [float(s.get("duration") or 0) for s in (scripts or []) if s.get("duration")]

    def same_media(a: dict, b: dict) -> bool:
        sa, sb = specs[a["chosen"]], specs[b["chosen"]]
        if sa.duration and sb.duration:
            if abs(sa.duration - sb.duration) > 1.0:
                return False
            ca, cb = cores.get(sa.url, frozenset()), cores.get(sb.url, frozenset())
            # Named alike — or both the length of one script: a folder's
            # "<Work>VR8K60FPS.mp4" beside the post's 2D link.
            return (a["key"] == b["key"] or len(ca & cb) >= 2
                    or any(not _duration_differs(sa.duration, sl) and not _duration_differs(sb.duration, sl)
                           for sl in s_lens))
        return a["key"] == b["key"]

    parent = {id(g): id(g) for g in live}

    def find(x):
        while parent[x] != x:
            parent[x] = parent[parent[x]]
            x = parent[x]
        return x
    for i, a in enumerate(live):
        for b in live[i + 1:]:
            if fmt[id(a)] != fmt[id(b)] and same_media(a, b):
                parent[find(id(a))] = find(id(b))
    sets: dict[int, list[dict]] = {}
    for g in live:
        sets.setdefault(find(id(g)), []).append(g)
    for members in sets.values():
        present = {fmt[id(g)] for g in members}
        if len(present) < 2:
            continue
        keep = next(f for f in order if f in present)
        if keep_all:
            # Every render goes; the preferred one is the work, the others
            # its "(VR)" / "(Passthrough)" variants.
            for g in members:
                if fmt[id(g)] != keep and g["kind"] == "primary":
                    g.update(kind="variant", tag=FORMAT_LABEL[fmt[id(g)]],
                             reason=f"同一影片的 {FORMAT_LABEL[fmt[id(g)]]} 版")
                    roles[g["chosen"]] = "variant"
            continue
        lost_primary = any(g["kind"] == "primary" and fmt[id(g)] != keep for g in members)
        for g in members:
            if fmt[id(g)] == keep:
                if lost_primary and g["kind"] == "variant" and g["tag"] == FORMAT_LABEL[keep]:
                    # The kept render IS the work now, not a "2D variant" of it.
                    g.update(kind="primary", tag="", reason="")
                    roles[g["chosen"]] = "chosen"
                    g["members"][g["chosen"]] = "chosen"
                continue
            label = FORMAT_LABEL[fmt[id(g)]]
            g.update(kind="format", tag=label, chosen="", alternates=[],
                     members={u: "format" for u in g["members"]},
                     reason=f"同一影片的 {label} 版；設定只下載 {FORMAT_LABEL[keep]} 版")
            for u in g["members"]:
                roles[u] = "format"


def _aspect(v: VideoSpec) -> float:
    return v.width / v.height if v.width and v.height else 0.0


_STOP_WORDS = frozenset({"the", "and", "of", "a", "an", "in", "on", "with", "to", "no", "x", "vs", "ft",
                         "by", "for", "full", "free", "flat", "vr", "2d", "3d"})


def _same_pack_twins(k1: str, k2: str) -> bool:
    """Two keys of files in one folder whose names are one render's
    ("<Work> - Nude.mp4" / "4k-full-nude-<work>_1080p.mp4"): most words
    shared. Different renders ("Nude" / "Clothed") share most too — the
    classification below keeps those apart; this only lets them meet."""
    a, b = set(k1[5:].split()), set(k2[5:].split())
    na, nb = {t for t in a if t.startswith("#")}, {t for t in b if t.startswith("#")}
    if na and nb and na != nb:
        return False  # numbered files of one folder
    return bool(a | b) and len(a & b) / len(a | b) >= 0.6


_SITE_ID_RE = re.compile(r"(?:iwara\.(?:tv|ai)|rule34video\.com)/videos?/([A-Za-z0-9]{6,})", re.IGNORECASE)
_BRACKET_ID_RE = re.compile(r"\[([A-Za-z0-9]{10,24})\]")
# A booru's post number: "rule34.xyz/post/2054889", "e621.net/posts/123456",
# "rule34.xxx/index.php?page=post&s=view&id=9876543".
_POST_NUM_RE = re.compile(
    r"(?:(?:rule34\.xyz|r-34\.xyz)/post/|e(?:621|926)\.net/posts/|rule34\.xxx/index\.php\?[^#\s]*?\bid=)(\d{5,})",
    re.IGNORECASE)


def site_ids(url: str, name: str = "") -> list[str]:
    """The ids a video goes by: its site's id from the link, a booru post
    number, a "[<id>]" in its file name."""
    return [*_SITE_ID_RE.findall(url or ""), *_POST_NUM_RE.findall(url or ""),
            *_BRACKET_ID_RE.findall(name or "")]


def names_id(script_name: str, vid: str) -> bool:
    """A script's name carries the id: a post number as a whole number
    ("(Husk) 2976724.funscript" is post 2976724's, not 297672's), any other
    id as it is."""
    if vid.isdigit():
        return re.search(rf"(?<!\d){vid}(?!\d)", script_name) is not None
    return len(vid) >= 8 and vid in script_name


def _script_named_ids(videos: list[VideoSpec], scripts: list[dict]) -> dict[str, str]:
    """video url → its site id, for videos a script's name carries the id of
    ("Iwara - <Song> [<id>] [Source].funscript", a collection's
    "2054889.funscript" beside "rule34.xyz/post/2054889"). The id comes from
    the video's link or a "[<id>]" in its file name."""
    s_names = "\n".join(str(s.get("name") or "") for s in scripts)
    if not s_names:
        return {}
    out: dict[str, str] = {}
    for v in videos:
        for vid in site_ids(v.url, v.name):
            if names_id(s_names, vid):
                out[v.url] = vid
                break
    return out


def _mark_crowded_and_strays(videos: list[VideoSpec], scripts: list[dict], title: str) -> None:
    """Fill in `crowded` and `stray`.

    Crowded: a length several scripts share under different names (a
    post of four characters rendered from one animation, a script each).
    Videos of that length are one character each — never copies of one
    another by length — and one no script names ("Guardsman (Series…"
    beside Hana/Mira scripts) is a stray.

    Stray also: a file of a folder holding several videos that matches
    nothing of the post — not its title's or scripts' words, not a
    script's length, not the length of a file that does (a creator's
    whole archive linked from one work's post)."""
    s_items = [(_core_tokens(_script_stem(str(s.get("name") or ""))), float(s.get("duration") or 0))
               for s in scripts]
    s_items = [(c, d) for c, d in s_items if c]
    common = frozenset.intersection(*[c for c, _ in s_items]) if len(s_items) >= 2 else frozenset()
    by_len: list[tuple[float, list[frozenset]]] = []
    for c, d in s_items:
        if not d:
            continue
        slot = next((x for x in by_len if abs(x[0] - d) <= 0.6), None)
        if slot is None:
            slot = (d, [])
            by_len.append(slot)
        own = c - common - _STOP_WORDS
        if own and own not in slot[1]:
            slot[1].append(own)
    for d, works in by_len:
        if len(works) < 2:
            continue
        near = [v for v in videos if v.duration and abs(v.duration - d) <= 1.0]
        # Characters, not script flavours ("SMOOTH …" / "… maxinterval"):
        # the videos of that length carry the scripts' distinguishing words.
        if sum(1 for w in works if any(v.tokens & w for v in near)) < 2:
            continue
        names = frozenset().union(*works)
        for v in near:
            v.crowded = True
            if not (v.tokens & names):
                v.stray = True

    per_pack: dict[str, int] = {}
    for v in videos:
        if v.pack:
            per_pack[v.pack] = per_pack.get(v.pack, 0) + 1
    in_big = [v for v in videos if v.pack and per_pack[v.pack] >= 2 and not v.stray]
    if not in_big or not (s_items or title):
        return

    def _belongs(items):
        words = (_core_tokens(title or "") | frozenset().union(*[c for c, _ in items] or [frozenset()])) - _STOP_WORDS
        lens = [d for _c, d in items if d]
        return [v for v in in_big
                if ((_core_tokens(v.stem) - _STOP_WORDS) & words)
                or (v.duration and any(not _duration_differs(v.duration, sl) for sl in lens))]
    # The folder's own scripts name its works, not the post's: an archive
    # holds a script for each of its videos. When the title or the post's
    # own scripts already name a file of the folder, only they decide.
    own = [(_core_tokens(_script_stem(str(s.get("name") or ""))), float(s.get("duration") or 0))
           for s in scripts if not s.get("pack")]
    own = [(c, d) for c, d in own if c]
    anchored = _belongs(own)
    related = [v for v in videos if not v.pack or per_pack[v.pack] < 2]
    # Nor do they when the post's own scripts have their video outside the
    # folder (a work's own link, beside the scripter's whole archive): the
    # archive's other works are not this post's. (Their scripts made three
    # files of the archive "the post's video", and the post's scripts were
    # merged into the library work one of them matched.)
    own_words = frozenset().union(*[c for c, _ in own] or [frozenset()]) - _STOP_WORDS
    own_lens = [d for _c, d in own if d]
    covered = bool(own) and any(
        not v.failed and not (v.pack and per_pack[v.pack] >= 2)
        and (((_core_tokens(v.stem) - _STOP_WORDS) & own_words)
             or (v.duration and any(not _duration_differs(v.duration, sl) for sl in own_lens)))
        for v in videos)
    if covered:
        # With its video already found and a copy of it in the folder (a
        # scripter's backup list: the post's work beside their earlier
        # ones), another file of the folder is the post's by two words of
        # one of its scripts, or a script's length. One shared word is a
        # sibling work ("Full Double Paizuri" beside the list's "Gyaru
        # No-hand Paizuri" — in the library, so the post was merged into
        # it and its own 45-minute video never fetched).
        #
        # Nor does a length alone make a folder file the post's: the post's
        # video is found, and an archive of a hundred works has others of
        # about its length (S094's 181 s video beside the archive's 178 s
        # and 180 s works; the 178 s one was a library work by its bytes,
        # and the post was merged into it). A byte-for-byte copy of the
        # found video still is one, whatever it is called.
        own_sets = [w for w in (c - _STOP_WORDS for c, _ in own) if w]
        words_of = {v.url: _core_tokens(v.stem) - _STOP_WORDS for v in in_big}
        outside_sizes = {v.size for v in videos
                         if v.size and not v.failed and not (v.pack and per_pack[v.pack] >= 2)}
        named_words = (_core_tokens(title or "") | own_words) - _STOP_WORDS

        def _copy(v: VideoSpec) -> bool:
            return bool(v.size) and v.size in outside_sizes
        if any(_copy(v) or any(w <= words_of[v.url] for w in own_sets) for v in in_big):
            anchored = [v for v in in_big if _copy(v) or any(
                len(w & words_of[v.url]) >= 2 or w <= words_of[v.url] for w in own_sets)]
        else:
            anchored = [v for v in in_big if words_of[v.url] & named_words]
    if anchored or covered:
        related += anchored
    else:
        # Only the folder names the post's works: its files and their
        # scripts. A file with a script of its very name is one of them,
        # even a name with no words ("2.mp4" + "2.funscript" beside "Remote
        # Control.mp4": without words "2" was another work, and its script
        # went to Remote Control's video).
        stems = {_script_stem(str(s.get("name") or "")).strip().lower() for s in scripts} - {""}
        related += _belongs(s_items) + [
            v for v in in_big
            if v.name and Path(v.name).stem.strip().lower() in stems]
    # A folder whose videos nearly all come with a script of their very
    # name is the scripted collection the post shares, not a scripter's
    # video archive (S092's: ~60 videos, 2 scripted). A reply's compilation
    # of those clips read as "the post's video, found outside the folder",
    # and 19 of a 20-clip collection were left out.
    pack_stems = {_script_stem(str(s.get("name") or "")).strip().lower()
                  for s in scripts if s.get("pack")} - {""}
    by_folder: dict[str, list[VideoSpec]] = {}
    for v in in_big:
        by_folder.setdefault(v.pack, []).append(v)
    for vs in by_folder.values():
        paired = sum(1 for v in vs if v.name and Path(v.name).stem.strip().lower() in pack_stems)
        if len(vs) >= 3 and paired >= 0.8 * len(vs):
            related += [v for v in vs if v not in related]
    rel = [r for r in related if r.duration and not r.failed]
    for v in in_big:
        if v in related:
            continue
        # A render of a video that belongs (character alt, VR copy). Beside
        # a scripter's archive whose post already has its video, a length a
        # second off is chance unless the names meet too (the archive's
        # "animationextend.mp4", 243 s, by the post's 244 s video).
        if v.duration and any(
                abs(v.duration - r.duration) <= 1.0
                and (not covered or ((v.tokens & r.tokens) - _STOP_WORDS))
                for r in rel):
            continue
        v.stray = True


def _pick_reason(chosen: VideoSpec, rest: list[VideoSpec], prefs: Prefs) -> str:
    if not rest:
        return ""
    how = "最小的檔" if prefs.pick_mode != "best_quality" else "畫質最高的"
    floor = "" if prefs.min_resolution == "best" else f"，至少 {prefs.min_resolution}p"
    return f"{len(rest) + 1} 個來源是同一影片：選{how}{floor}，其餘做失敗備援"
